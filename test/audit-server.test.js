// Audit regression tests for server.js hardening (items 1-15).
// Behavior tests boot the real server on temp data dirs; the rest are
// source assertions for paths that need a live Muse cookie to exercise.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
assert(fs.readFileSync(path.join(ROOT, 'lib/storage.js'), 'utf8').includes("file + '.bak'"));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- source assertions ----------
const must = [
  // 1 SVG/MIME
  [/function normalizeMime/, 'mime normalization'],
  [/INLINE_MIMES\.has\(mime\) && !isSvg/, 'inline whitelist exact mime'],
  [/'content-security-policy': "sandbox; default-src 'none'"/, 'media CSP sandbox'],
  // 2 atomic writes / corrupt isolation / shape validation
  [/function atomicWriteFile/, 'atomicWrite'],
  [/\.corrupt-/, 'corrupt isolation'],
  [/function readDataJson/, 'shape-validated data load'],
  // 3 login rate limit / proxy / password compare
  [/x-forwarded-for/, 'XFF behind trusted proxy'],
  [/function pruneLoginAttempts/, 'loginAttempts prune'],
  [/function passwordMatches/, 'byte-safe password compare'],
  // 4 injection ledger
  [/commit\(\) \{/, 'context commit'],
  [/rollback\(\) \{/, 'context rollback'],
  [/startsWith\(sisterId \+ '\|'\)/, 'sister-scoped client keys only'],
  [/async function resolveSessionKey/, 'real session key resolution'],
  [/pendingInjected/, 'in-flight injection reservation'],
  // 5 search
  [/searchInflight/, 'search coalescing'],
  [/SEARCH_CONCURRENCY/, 'search bounded concurrency'],
  [/SEARCH_DEADLINE_MS/, 'search total deadline'],
  [/job\.cancelled/, 'search client-disconnect stop'],
  // 6 media fallback/deadline/preview/avatar
  [/primaryError = e/, 'media fallback on throw'],
  [/maxBytes: 30 \* 1024 \* 1024/, 'preview maxBytes 30MB'],
  [/fetchHttpMedia\(null, url, 5 \* 1024 \* 1024\)/, 'avatar SSRF+stream cap'],
  // 7 conn fingerprint
  [/__cookieFp/, 'conn cookie fingerprint'],
  [/quotaCache\.delete\(id\)/, 'quota cache cleared on cookie change'],
  // 8 retry opt-in
  [/withConn\(id, fn, \{ retry = false \}/, 'withConn retry opt-in default off'],
  [/decideApproval\(c, approvalId.*\{ retry: false \}/, 'approval decision no retry'],
  [/startSession\(c, title.*\{ retry: false \}/, 'new-session no retry'],
  // 9 upload quota / queue caps / disconnect / deadline
  [/MAX_UPLOAD_TOTAL_BYTES/, 'upload total quota'],
  [/MAX_QUEUE_PER_SISTER/, 'queue length cap'],
  [/MAX_QUEUE_WAIT_MS/, 'queue wait cap'],
  [/waitExpired/, 'queue wait expiry prevents delivery'],
  // 10 SSE
  [/res\.on\('close', stop\)/, 'SSE close clears ping'],
  [/writableLength > 1024 \* 1024/, 'SSE backpressure delta drop'],
  [/const critical = event === 'result'/, 'replay critical events uncapped'],
  // 11 group stages / retry payload
  [/stage === 'summary' \|\| stage === 'review'\) \? \[\] : atts/, 'summary/review no attachments'],
  [/降级为接力/, 'degrade phase explanation'],
  [/options: parseOptionsBlock\(reply\)/, 'retry returns options'],
  [/incomplete: looksIncompleteReply\(reply\)/, 'retry half-sentence judgement'],
  [/media: turn\.media/, 'retry returns media'],
  // 12 rounds meta hashes only
  [/needleHash: sha256hex\(muse\.turnNeedle/, 'rounds meta needle hash only'],
  [/ROUNDS_MAX_BYTES/, 'rounds byte cap'],
  // 13 push/quota/approvals/onApproval
  [/MAX_PUSH_SUBS/, 'push subscription cap'],
  [/\[401, 403, 404, 410\]/, 'push 401/403 prune'],
  [/quotaStale/, 'quota stale marking'],
  [/APPROVALS_FETCH_FAILED/, 'approvals GET surfaces failure'],
  [/notifyApprovalNeeded\(sis\)/, 'sync/scheduled approval push'],
  // 14 misc http hardening
  [/BODY_TOO_LARGE/, 'readBody 413'],
  [/BAD_JSON/, 'malformed JSON 400'],
  [/uncaughtException/, 'uncaught guard'],
  [/unhandledRejection/, 'unhandled rejection guard'],
  [/validClaimId/, 'claim id length/charset validation'],
  [/CLAIM_CONFLICT/, 'claim content-hash conflict'],
  [/publicDir \+ path\.sep/, 'static separator containment'],
  [/x-forwarded-proto/, 'cookie Secure from forwarded proto'],
  [/maybeRenewSession/, 'session sliding renewal'],
  // 15 scheduled/notify/presence
  [/extras\.listScheduled\(\)\.find/, 'scheduled per-target recheck'],
  [/notifyRetryQueue/, 'notify failure retry queue'],
  [/presenceByDevice/, 'presence per device'],
  [/notifyCursor/, 'proactive scan cursor'],
];
for (const [re, label] of must) assert(re.test(src), 'missing: ' + label);
assert(!/prompt: ctx\.prefix/.test(src), 'rounds meta must not store prompt plaintext');
assert(!/meta = \{[^}]*text: text\.trim\(\)/.test(src), 'rounds meta must not store text plaintext');

// ---------- behavior tests ----------
function boot(port, dataDir, extraEnv = {}) {
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', SCHEDULED_MS: '0',
    SISTERS_PASSWORD: 'test-password-123', SISTERS_SECRET: 'test-secret-1234567890',
    ...extraEnv };
  const srv = spawn('node', ['server.js'], { cwd: ROOT, env });
  let out = '';
  srv.stdout.on('data', d => out += d);
  srv.stderr.on('data', d => out += d);
  return { srv, base: `http://127.0.0.1:${port}`, out: () => out };
}
async function waitUp(h) {
  for (let i = 0; i < 60 && !h.out().includes('listening'); i++) await sleep(100);
  assert(h.out().includes('listening'), 'server did not start: ' + h.out());
}
const post = (base, p, body, headers = {}) => fetch(base + p, { method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body) });

(async () => {
  // --- main instance ---
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-audit-'));
  const a = boot(18931, dir1, { MAX_UPLOAD_TOTAL_MB: '1' });
  try {
    await waitUp(a);
    // healthz exposes nothing but ok
    const hz = await (await fetch(a.base + '/healthz')).json();
    assert.deepStrictEqual(Object.keys(hz), ['ok'], 'healthz minimal');
    // malformed JSON -> 400 Chinese, not 500
    const badJson = await post(a.base, '/api/login', '{oops', { 'x-forwarded-for': '9.9.9.1' });
    assert.strictEqual(badJson.status, 400, 'malformed JSON 400');
    assert(/格式不对/.test((await badJson.json()).error));
    // oversized body -> 413
    const huge = await post(a.base, '/api/login',
      JSON.stringify({ password: 'x'.repeat(2 << 20) }), { 'x-forwarded-for': '9.9.9.2' });
    assert.strictEqual(huge.status, 413, 'oversized body 413');
    // multi-byte password, same char length as real one -> 401, never 500
    const mb = await post(a.base, '/api/login',
      { password: '密码密码密码密码密码密码密码密' }, { 'x-forwarded-for': '9.9.9.3' });
    assert.strictEqual(mb.status, 401, 'multibyte password 401 not 500');
    // per-client rate-limit bucket behind proxy: 10 fails from one XFF
    // locks that client only, another client still logs in.
    for (let i = 0; i < 10; i++)
      await post(a.base, '/api/login', { password: 'wrong-password' },
        { 'x-forwarded-for': '5.6.7.8' });
    const locked = await post(a.base, '/api/login', { password: 'test-password-123' },
      { 'x-forwarded-for': '5.6.7.8' });
    assert.strictEqual(locked.status, 429, 'rate limited client bucket');
    const login = await post(a.base, '/api/login', { password: 'test-password-123' },
      { 'x-forwarded-for': '5.6.7.9', 'x-forwarded-proto': 'https' });
    assert.strictEqual(login.status, 200, 'other client unaffected');
    const setCookie = login.headers.get('set-cookie');
    assert(/; Secure/.test(setCookie), 'Secure from x-forwarded-proto: ' + setCookie);
    const cookie = setCookie.split(';')[0];
    const auth = { cookie, 'content-type': 'application/json' };
    // logout clears with same attributes
    const login2 = await post(a.base, '/api/login', { password: 'test-password-123' },
      { 'x-forwarded-for': '5.6.7.10', 'x-forwarded-proto': 'https' });
    const cookie2 = login2.headers.get('set-cookie').split(';')[0];
    const logout = await post(a.base, '/api/logout', {},
      { cookie: cookie2, 'x-forwarded-proto': 'https' });
    const cleared = logout.headers.get('set-cookie');
    assert(/Max-Age=0/.test(cleared) && /SameSite=Lax/.test(cleared) && /Secure/.test(cleared),
      'logout cookie attrs consistent: ' + cleared);
    // sliding renewal: token with <2d left gets reissued
    const exp = Date.now() + 86400e3;
    const payload = `v1.${exp}.${'a'.repeat(32)}`;
    const key = crypto.createHash('sha256').update('sisters-session:test-secret-1234567890').digest();
    const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
    const oldToken = `${payload}.${sig}`;
    const renewed = await fetch(a.base + '/api/state',
      { headers: { cookie: 'sisters_session=' + oldToken } });
    assert.strictEqual(renewed.status, 200);
    const reissued = renewed.headers.get('set-cookie') || '';
    assert(reissued.includes('sisters_session=v1.') && !reissued.includes(oldToken),
      'sliding renewal reissues token');
    // static traversal + svg CSP
    const trav = await fetch(a.base + '/%2e%2e/server.js');
    assert.strictEqual(trav.status, 404, 'static traversal blocked');
    const svg = await fetch(a.base + '/favicon.svg');
    assert.strictEqual(svg.status, 200);
    assert(/sandbox/.test(svg.headers.get('content-security-policy') || ''), 'static svg CSP');
    // upload total quota (1MB): first 600KB ok, second exceeds total
    const chunk = Buffer.alloc(600 * 1024, 1);
    const up1 = await fetch(a.base + '/api/uploads?name=a.bin', { method: 'POST',
      headers: { cookie }, body: chunk });
    assert.strictEqual(up1.status, 200, 'first upload ok');
    const up2 = await fetch(a.base + '/api/uploads?name=b.bin', { method: 'POST',
      headers: { cookie }, body: chunk });
    assert.strictEqual(up2.status, 413, 'upload total quota 413');
    // push subscription cap
    const p256dh = Buffer.alloc(65, 4).toString('base64url');
    const authKey = Buffer.alloc(16, 5).toString('base64url');
    let lastSub = null;
    for (let i = 0; i < 25; i++) {
      const r = await post(a.base, '/api/push/subscribe',
        { subscription: { endpoint: `https://push.example.com/${i}`,
          keys: { p256dh, auth: authKey } } }, auth);
      assert.strictEqual(r.status, 200);
      lastSub = await r.json();
    }
    assert.strictEqual(lastSub.webPush.subscriptions, 20, 'push subs capped at 20');
    // search with no cookies: coalesced path returns cleanly
    const search = await fetch(a.base + '/api/search?q=hello', { headers: auth });
    assert.strictEqual(search.status, 200);
    assert.deepStrictEqual((await search.json()).results, []);
    // chat claim: same id + different content -> conflict; same content replays
    const chat1 = await post(a.base, '/api/accounts/takagi/chat',
      { text: 'unique-prompt-xyz', clientMsgId: 'audit-1' }, auth);
    const chat1Text = await chat1.text();
    assert(/event: error/.test(chat1Text), 'no-cookie chat errors via SSE');
    const conflict = await post(a.base, '/api/accounts/takagi/chat',
      { text: 'different text', clientMsgId: 'audit-1' }, auth);
    assert(/CLAIM_CONFLICT/.test(await conflict.text()), 'claim content conflict');
    const replay = await post(a.base, '/api/accounts/takagi/chat',
      { text: 'unique-prompt-xyz', clientMsgId: 'audit-1' }, auth);
    assert(/event: error/.test(await replay.text()), 'same claim replays');
    const longId = await post(a.base, '/api/accounts/takagi/chat',
      { text: 'hi', clientMsgId: 'x'.repeat(200) }, auth);
    assert.strictEqual(longId.status, 400, 'claim id length validated');
    // group review with <3 targets degrades with phase explanation
    const group = await post(a.base, '/api/group',
      { text: 'unique-group-prompt-xyz', mode: 'review',
        targets: ['takagi', 'moli'], roundId: 'audit-g1' }, auth);
    const groupText = await group.text();
    assert(/降级为接力/.test(groupText), 'degrade phase sent: ' + groupText.slice(0, 300));
    assert(/event: done/.test(groupText), 'group round finishes');
    // rounds file: hashes only, no prompt plaintext
    const roundsRaw = fs.readFileSync(path.join(dir1, 'round-claims.json'), 'utf8');
    assert(!roundsRaw.includes('unique-group-prompt-xyz'), 'no prompt plaintext on disk');
    assert(!roundsRaw.includes('unique-prompt-xyz'), 'no chat text plaintext on disk');
    assert(roundsRaw.includes('contentHash'), 'content hash persisted');
    // retry without cookie -> 409, shape fields present in source path
    const retry = await post(a.base, '/api/group/retry',
      { sisterId: 'takagi', turnId: 'audit-g1' }, auth);
    assert.strictEqual(retry.status, 409);
  } finally { a.srv.kill('SIGKILL'); }

  // --- corrupt data files are isolated, startup migration cannot eat them ---
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-audit-corrupt-'));
  fs.writeFileSync(path.join(dir2, 'accounts.json'), '{corrupt-accounts');
  fs.writeFileSync(path.join(dir2, 'revoked-sessions.json'), '[]');
  fs.writeFileSync(path.join(dir2, 'push-subscriptions.json'), '{"not":"array"}');
  fs.writeFileSync(path.join(dir2, 'notify-state.json'), '{"seen":"oops"}');
  const b = boot(18932, dir2);
  try {
    await waitUp(b);
    const login = await post(b.base, '/api/login', { password: 'test-password-123' });
    assert.strictEqual(login.status, 200, 'login works despite corrupt data');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const state = await fetch(b.base + '/api/state', { headers: { cookie } });
    assert.strictEqual(state.status, 200, 'state not 500 on corrupt/shape-broken data');
    assert.strictEqual((await state.json()).accounts.length, 5);
    const files = fs.readdirSync(dir2);
    const corrupt = files.filter(f => f.includes('.corrupt-'));
    assert(corrupt.length >= 3, 'corrupt files isolated: ' + files.join(','));
    const preserved = corrupt.map(f => fs.readFileSync(path.join(dir2, f), 'utf8'));
    assert(preserved.some(c => c.includes('corrupt-accounts')),
      'original corrupt accounts preserved, not overwritten');
    // fresh accounts.json written by migration is valid JSON
    JSON.parse(fs.readFileSync(path.join(dir2, 'accounts.json'), 'utf8'));
  } finally { b.srv.kill('SIGKILL'); }

  // --- atomic write keeps .bak of previous version ---
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-audit-bak-'));
  fs.writeFileSync(path.join(dir3, 'accounts.json'),
    JSON.stringify({ accounts: {}, marker: 'previous' }));
  const c = boot(18933, dir3);
  try {
    await waitUp(c);
    await sleep(300);
    const bak = fs.readFileSync(path.join(dir3, 'accounts.json.bak'), 'utf8');
    assert(bak.includes('previous'), '.bak holds previous accounts version');
  } finally { c.srv.kill('SIGKILL'); }

  console.log('audit-server.test.js: all assertions passed');
})().catch(e => { console.error(e); process.exit(1); });
