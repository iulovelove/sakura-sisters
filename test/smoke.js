// Smoke test: boots server on a temp port/data dir, checks auth lock,
// login, state, cookie import validation path (fake cookie -> expired/error,
// never ok), static page. Does NOT use real credentials.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = 18787;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-test-'));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, BARK_KEY: '', NOTIFY_POLL_MS: '0', SISTERS_MUSE_TIMEOUT_MS: '1000', CODEX_BIN: '/nonexistent-codex-bin', DEEPSEEK_API_KEY: '',
  SISTERS_PASSWORD: 'test-password-123', SISTERS_SECRET: 'test-secret-0123456789abcdef' };
fs.writeFileSync(path.join(dataDir, 'round-claims.json'), JSON.stringify({
  'chat:lingshuang:restart-dev-task': { at: Date.now(), done: false,
    events: [{ event: 'dev-receipt', data: { text: '开发回执 abc1234' } }] },
}));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env });
let out = '';
srv.stdout.on('data', d => out += d);
srv.stderr.on('data', d => out += d);
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await sleep(100);
    assert(out.includes('listening'), 'server did not start: ' + out);

    const home = await fetch(base + '/');
    assert.strictEqual(home.status, 200);
    assert((await home.text()).includes('樱璃小筑'), 'index missing title');

    const locked = await fetch(base + '/api/state');
    assert.strictEqual(locked.status, 401, 'state should be locked');

    const bad = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong-password' }) });
    assert.strictEqual(bad.status, 401);

    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-password-123' }) });
    assert.strictEqual(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const auth = { cookie, 'content-type': 'application/json' };

    const profile = base + '/api/moments/profiles/';
    const put = body => ({ method: 'PUT', headers: auth, body });
    assert.equal((await fetch(profile + 'me', put(JSON.stringify({signature:'初雪'})))).status, 200);
    assert.equal((await (await fetch(profile + 'me', {headers:auth})).json()).signature, '初雪');
    assert.equal((await (await fetch(profile + 'moli', {headers:auth})).json()).signature, '');
    const cover = profile + 'moli/cover';
    assert.equal((await fetch(cover, put('<svg/>'))).status, 400);
    const image = fs.readFileSync(path.join(__dirname, '../public/icon-192.png'));
    assert.equal((await fetch(cover, put(image))).status, 200);
    assert.deepStrictEqual(Buffer.from(await (await fetch(cover, {headers:auth})).arrayBuffer()), image);
    assert.equal((await fetch(profile + 'me/cover', {headers:auth})).status, 404);
    assert.equal((await fetch(profile + 'me/avatar', {headers:auth})).status, 404);
    assert.equal((await fetch(profile + 'me/avatar', put(image))).status, 200);
    assert.deepStrictEqual(Buffer.from(await (await fetch(profile + 'me/avatar', {headers:auth})).arrayBuffer()), image);
    assert((await (await fetch(profile + 'me', {headers:auth})).json()).avatarVersion > 0);

    const state = await (await fetch(base + '/api/state', { headers: auth })).json();
    assert.strictEqual(state.accounts.length, 5);
    assert(state.accounts.every(a => !a.hasCookie));

    // per-account auth failure must NOT look like site logout (401):
    // clicking a sister without cookie -> 409 account_auth, session stays valid
    const noCookie = await fetch(base + '/api/accounts/moli/sessions', { headers: auth });
    assert.strictEqual(noCookie.status, 409, 'no-cookie sister should be 409, got ' + noCookie.status);
    assert.strictEqual((await noCookie.json()).code, 'account_auth');
    const stillIn = await fetch(base + '/api/state', { headers: auth });
    assert.strictEqual(stillIn.status, 200, 'site session must survive per-account auth failure');

    // session token is stateless-signed: verifies with only the secret
    // (i.e. after a container restart), tampered token rejected
    const sessionLib = require('../lib/session');
    const token = cookie.split('=')[1];
    assert.strictEqual(sessionLib.verifyToken(env.SISTERS_SECRET, token), true, 'token must verify statelessly');
    const tampered = await fetch(base + '/api/state', { headers: { cookie: 'sisters_session=' + token.slice(0, -2) + 'xx' } });
    assert.strictEqual(tampered.status, 401, 'tampered token must be rejected');

    // group relay mode with no cookies: sequential results in sister order + done
    const relayRes = await fetch(base + '/api/group', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: '大家好', relay: true, sessionIds: {}, attachmentIds: [] }) });
    assert.strictEqual(relayRes.status, 200);
    const relayBody = await relayRes.text();
    const relayIds = [...relayBody.matchAll(/event: result\ndata: \{"id":"(\w+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(relayIds, ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'], 'relay order wrong: ' + relayBody);
    assert(relayBody.includes('event: done'), 'relay missing done event');

    // fake cookie: must be stored encrypted and validation must not claim ok
    const imp = await (await fetch(base + '/api/accounts/takagi/cookie', { method: 'POST', headers: auth,
      body: JSON.stringify({ cookie: 'session=fake-value-for-test; other=1' }) })).json();
    assert.strictEqual(imp.hasCookie, true);
    assert.notStrictEqual(imp.status, 'ok', 'fake cookie must not validate ok, got ' + JSON.stringify(imp));
    const stored = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
    assert(!stored.includes('fake-value-for-test'), 'cookie stored in plaintext!');
    console.log('fake-cookie validation status:', imp.status, '-', imp.error || '');

    const del = await (await fetch(base + '/api/accounts/takagi/cookie', { method: 'DELETE', headers: auth })).json();
    assert.strictEqual(del.hasCookie, false);

    // uploads: unauthenticated rejected, authenticated stored + deletable
    const unauthUp = await fetch(base + '/api/uploads?name=a.txt&type=text/plain',
      { method: 'POST', body: 'hello' });
    assert.strictEqual(unauthUp.status, 401, 'upload must require auth');
    const up = await (await fetch(base + '/api/uploads?name=voice.webm&type=audio/webm',
      { method: 'POST', headers: { cookie }, body: Buffer.from('fake-audio-bytes') })).json();
    assert(up.id && up.kind === 'audio' && up.size === 16, 'upload meta wrong: ' + JSON.stringify(up));
    assert(fs.existsSync(path.join(dataDir, 'uploads', up.id)), 'upload file missing');
    const upDel = await fetch(base + '/api/uploads/' + up.id, { method: 'DELETE', headers: auth });
    assert.strictEqual(upDel.status, 200);
    assert(!fs.existsSync(path.join(dataDir, 'uploads', up.id)), 'upload not cleaned');

    // shared notebook + skills CRUD + export/import
    const note = (await (await fetch(base + '/api/shared/notes', { method: 'POST', headers: auth,
      body: JSON.stringify({ title: '测试笔记', content: '共享内容' }) })).json()).note;
    assert(note.id);
    const skill = (await (await fetch(base + '/api/shared/skills', { method: 'POST', headers: auth,
      body: JSON.stringify({ name: '测试技能', content: '温柔回复', enabledFor: ['takagi'] }) })).json()).skill;
    assert.deepStrictEqual(skill.enabledFor, ['takagi']);
    const shared = await (await fetch(base + '/api/shared', { headers: auth })).json();
    assert.strictEqual(shared.notes.length, 1); assert.strictEqual(shared.skills.length, 1);
    const exported = await (await fetch(base + '/api/shared/export?format=json', { headers: auth })).json();
    assert.strictEqual(exported.notes[0].title, '测试笔记');
    const exportedMd = await (await fetch(base + '/api/shared/export?format=md', { headers: auth })).text();
    assert(exportedMd.includes('## 测试笔记'));
    const imported = await (await fetch(base + '/api/shared/import', { method: 'POST', headers: auth,
      body: JSON.stringify({ markdown: '## 导入的笔记\n\n内容在此' }) })).json();
    assert.strictEqual(imported.addedNotes, 1);
    const unauthShared = await fetch(base + '/api/shared');
    assert.strictEqual(unauthShared.status, 401);

    // approvals endpoint without cookie -> empty, media without params -> 400
    const approvals = await (await fetch(base + '/api/accounts/takagi/approvals', { headers: auth })).json();
    assert.deepStrictEqual(approvals.approvals, []);
    const mediaBad = await fetch(base + '/api/accounts/takagi/media', { headers: auth });
    assert.strictEqual(mediaBad.status, 400);


    // truncated cookie (Firefox ellipsis) -> friendly 400, not ByteString
    const trunc = await fetch(base + '/api/accounts/takagi/cookie', { method: 'POST', headers: auth,
      body: JSON.stringify({ cookie: 'session=' + 'x'.repeat(512) + '\u2026; other=1' }) });
    assert.strictEqual(trunc.status, 400);
    const truncBody = await trunc.json();
    assert(truncBody.error.includes('截断') && !/ByteString/.test(truncBody.error), truncBody.error);

    // extension import: wrong password 401, right password stores encrypted, fake cookie not ok
    const extBad = await fetch(base + '/api/extension/import', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'moz-extension://test' },
      body: JSON.stringify({ password: 'wrong-password', sister: 'moli', cookies: [{ name: 'session', value: 'fake-ext-value' }] }) });
    assert.strictEqual(extBad.status, 401);
    assert.strictEqual(extBad.headers.get('access-control-allow-origin'), 'moz-extension://test');
    const extOkRes = await fetch(base + '/api/extension/import', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'chrome-extension://test' },
      body: JSON.stringify({ password: 'test-password-123', sister: 'moli',
        cookies: [{ name: 'session', value: 'fake-ext-value' }, { name: 'other', value: '1' }] }) });
    assert.strictEqual(extOkRes.status, 200);
    const extOk = await extOkRes.json();
    assert.strictEqual(extOk.id, 'moli');
    assert.notStrictEqual(extOk.status, 'ok', 'fake ext cookie must not validate ok');
    const stored2 = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
    assert(!stored2.includes('fake-ext-value'), 'ext cookie stored in plaintext!');
    const extPre = await fetch(base + '/api/extension/import', { method: 'OPTIONS',
      headers: { origin: 'moz-extension://test' } });
    assert.strictEqual(extPre.status, 204);
    const zipRes = await fetch(base + '/yingli-extension.zip');
    assert.strictEqual(zipRes.status, 200, 'extension zip must be served');

    // avatar endpoint: unauthenticated 401, authenticated serves static fallback image
    const avLocked = await fetch(base + '/api/accounts/takagi/avatar');
    assert.strictEqual(avLocked.status, 401);
    const av = await fetch(base + '/api/accounts/takagi/avatar', { headers: auth });
    assert.strictEqual(av.status, 200);
    assert((av.headers.get('content-type') || '').startsWith('image/'));
    assert((await av.arrayBuffer()).byteLength > 1000);

    // @mention routing: targets limits group replies to mentioned sisters
    const mentionRes = await fetch(base + '/api/group', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: '@墨璃 你在吗', relay: true, targets: ['moli'], sessionIds: {}, attachmentIds: [] }) });
    const mentionBody = await mentionRes.text();
    const mentionIds = [...mentionBody.matchAll(/event: result\ndata: \{"id":"(\w+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(mentionIds, ['moli'], 'mention targets wrong: ' + mentionBody);
    const badTargets = await fetch(base + '/api/group', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: 'hi', targets: ['bogus'], sessionIds: {}, attachmentIds: [] }) });
    const badIds = [...(await badTargets.text()).matchAll(/event: result\ndata: \{"id":"(\w+)"/g)].map(m => m[1]);
    assert.strictEqual(badIds.length, 5, 'invalid targets fall back to everyone');

    // PWA: manifest + service worker + icons served with right types
    const manifest = await fetch(base + '/manifest.webmanifest');
    assert.strictEqual(manifest.status, 200);
    assert((manifest.headers.get('content-type') || '').includes('manifest'));
    const manifestJson = await manifest.json();
    assert.strictEqual(manifestJson.name.includes('樱璃小筑'), true);
    assert.strictEqual(manifestJson.display, 'standalone');
    assert(manifestJson.icons.length >= 2);
    const sw = await fetch(base + '/sw.js');
    assert.strictEqual(sw.status, 200);
    assert((await sw.text()).includes("/api/"), 'sw must special-case API');
    for (const icon of ['/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']) {
      const r = await fetch(base + icon);
      assert.strictEqual(r.status, 200, icon);
      assert((r.headers.get('content-type') || '').startsWith('image/png'), icon);
    }
    const homeHtml = await (await fetch(base + '/')).text();
    assert(homeHtml.includes('rel="manifest"') && homeHtml.includes('apple-touch-icon')
      && homeHtml.includes('/mention.js'), 'index missing PWA/mention wiring');

    // Bark notify settings: default off without key, save key encrypted, toggle
    const notify0 = await (await fetch(base + '/api/notify', { headers: auth })).json();
    assert.strictEqual(notify0.enabled, false);
    assert.strictEqual(notify0.hasKey, false);
    assert.strictEqual(notify0.keySource, null);
    assert.strictEqual(notify0.webPush.enabled, true);
    assert.strictEqual(notify0.webPush.subscriptions, 0);
    assert.strictEqual(Buffer.from(notify0.webPush.publicKey, 'base64url').length, 65);
    const notifyTestNoKey = await fetch(base + '/api/notify/test', { method: 'POST', headers: auth, body: '{}' });
    assert.strictEqual(notifyTestNoKey.status, 400, 'test push without key must 400');
    const notify1 = await (await fetch(base + '/api/notify', { method: 'POST', headers: auth,
      body: JSON.stringify({ barkKey: 'fake-bark-key-for-test', enabled: true }) })).json();
    assert.strictEqual(notify1.enabled, true);
    assert.strictEqual(notify1.hasKey, true);
    assert.strictEqual(notify1.keySource, 'saved');
    const storedNotify = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
    assert(!storedNotify.includes('fake-bark-key-for-test'), 'bark key stored in plaintext!');
    const notify2 = await (await fetch(base + '/api/notify', { method: 'POST', headers: auth,
      body: JSON.stringify({ enabled: false }) })).json();
    assert.strictEqual(notify2.enabled, false);
    const stateNotify = await (await fetch(base + '/api/state', { headers: auth })).json();
    assert.strictEqual(stateNotify.notify.hasKey, true, 'state carries notify settings');
    const presence = await fetch(base + '/api/presence', { method: 'POST', headers: auth,
      body: JSON.stringify({ visible: true }) });
    assert.strictEqual(presence.status, 200);
    const notifyLocked = await fetch(base + '/api/notify');
    assert.strictEqual(notifyLocked.status, 401);

    // Web Push: vapid public key, subscribe/unsubscribe dedupe, sw handler
    const vapid = await (await fetch(base + '/api/push/vapid-public-key', { headers: auth })).json();
    assert.strictEqual(Buffer.from(vapid.publicKey, 'base64url').length, 65);
    assert.strictEqual((await fetch(base + '/api/push/vapid-public-key')).status, 401);
    const crypto = require('crypto');
    const uaJwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'jwk' });
    const uaPub = Buffer.concat([Buffer.from([4]),
      Buffer.from(uaJwk.x, 'base64url'), Buffer.from(uaJwk.y, 'base64url')]);
    const fakeSub = { endpoint: 'https://push.example.test/abc',
      keys: { p256dh: uaPub.toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url') } };
    const sub1 = await (await fetch(base + '/api/push/subscribe', { method: 'POST', headers: auth,
      body: JSON.stringify({ subscription: fakeSub }) })).json();
    assert.strictEqual(sub1.webPush.subscriptions, 1);
    const sub2 = await (await fetch(base + '/api/push/subscribe', { method: 'POST', headers: auth,
      body: JSON.stringify({ subscription: fakeSub }) })).json();
    assert.strictEqual(sub2.webPush.subscriptions, 1, 'same endpoint must dedupe');
    const badSub = await fetch(base + '/api/push/subscribe', { method: 'POST', headers: auth,
      body: JSON.stringify({ subscription: { endpoint: 'http://x.test/', keys: fakeSub.keys } }) });
    assert.strictEqual(badSub.status, 400);
    const vapidFile = fs.readFileSync(path.join(dataDir, 'vapid-keys.json'), 'utf8');
    assert(!vapidFile.includes('fake'), 'vapid file sanity');
    assert.strictEqual(fs.statSync(path.join(dataDir, 'vapid-keys.json')).mode & 0o777, 0o600);
    const unsub = await (await fetch(base + '/api/push/unsubscribe', { method: 'POST', headers: auth,
      body: JSON.stringify({ endpoint: fakeSub.endpoint }) })).json();
    assert.strictEqual(unsub.webPush.subscriptions, 0);
    const pushTestNone = await fetch(base + '/api/push/test', { method: 'POST', headers: auth, body: '{}' });
    assert.strictEqual(pushTestNone.status, 400, 'push test with no subs must 400');
    const swText = await (await fetch(base + '/sw.js')).text();
    assert(swText.includes("addEventListener('push'"), 'sw missing push handler');
    assert(swText.includes('notificationclick'), 'sw missing notificationclick');

    // Stale-shell guard: versioned assets + no-cache entry points, so a
    // phone with an old service worker still gets the new layout.
    const homeRes = await fetch(base + '/');
    assert((homeRes.headers.get('cache-control') || '').includes('no-cache'),
      'index must be no-cache');
    const home2 = await homeRes.text();
    assert(!home2.includes('__BUILD__'), 'build placeholder must be stamped');
    const vMatch = home2.match(/\/style\.css\?v=([0-9a-f]{12})/);
    assert(vMatch, 'style.css must carry ?v=<build>: ' + home2.slice(0, 400));
    for (const asset of ['app.js', 'markdown.js', 'cache.js', 'mention.js']) {
      assert(home2.includes(`/${asset}?v=${vMatch[1]}`), asset + ' must be versioned');
    }
    const cssRes = await fetch(base + '/style.css?v=' + vMatch[1]);
    assert.strictEqual(cssRes.status, 200);
    assert((cssRes.headers.get('cache-control') || '').includes('immutable'),
      'versioned asset should be immutable-cached');
    const cssBare = await fetch(base + '/style.css');
    assert((cssBare.headers.get('cache-control') || '').includes('no-cache'),
      'unversioned css must revalidate');
    const swRes = await fetch(base + '/sw.js');
    assert((swRes.headers.get('cache-control') || '').includes('no-cache'),
      'sw.js must be no-cache');
    const swBody = await swRes.text();
    assert(swBody.includes(`sakura-shell-v6-`) && swBody.includes(vMatch[1]),
      'sw cache name must carry the build id');
    assert(swBody.includes('skipWaiting') && swBody.includes('clients.claim'),
      'sw must take over immediately');
    assert(!swBody.includes('__BUILD__'), 'sw build placeholder must be stamped');


    // ---- 大功能轮: memory sync center / prompts / favorites / scheduled /
    // search / status board (no real accounts: search scans 0 sisters) ----
    const memCreate = await fetch(base + '/api/memory/cards', { method: 'POST', headers: auth,
      body: JSON.stringify({ category: '偏好', title: '称呼', content: '叫他老公' }) });
    assert.strictEqual(memCreate.status, 200);
    const memCard = (await memCreate.json()).card;
    assert.strictEqual(memCard.injectFor.length, 5);
    const memImport = await fetch(base + '/api/memory/import-text', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: '## 项目\n- 樱璃小筑：三姐妹网页版\n- 血糖目标 5.5' }) });
    assert.strictEqual((await memImport.json()).added, 2);
    const memList = await (await fetch(base + '/api/memory', { headers: auth })).json();
    assert.strictEqual(memList.cards.length, 3);
    const memPut = await fetch(base + '/api/memory/cards/' + memCard.id, { method: 'PUT', headers: auth,
      body: JSON.stringify({ injectFor: ['moli', 'xiaolin'] }) });
    assert.deepStrictEqual((await memPut.json()).card.injectFor, ['moli', 'xiaolin']);
    const harvestNoCookie = await fetch(base + '/api/memory/harvest', { method: 'POST', headers: auth, body: '{}' });
    assert.strictEqual(harvestNoCookie.status, 409, 'harvest without cookie must 409, not send');

    const prompts = await (await fetch(base + '/api/prompts', { headers: auth })).json();
    assert(prompts.prompts.length >= 3, 'default prompts');
    const fav = await fetch(base + '/api/favorites', { method: 'POST', headers: auth,
      body: JSON.stringify({ sisterId: 'moli', name: '墨璃', text: '陪着。' }) });
    assert.strictEqual(fav.status, 200);
    const schedBad = await fetch(base + '/api/scheduled', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: 'x', target: 'group', at: new Date(Date.now() - 3600e3).toISOString() }) });
    assert.strictEqual(schedBad.status, 500, 'past scheduled rejected');
    const sched = await fetch(base + '/api/scheduled', { method: 'POST', headers: auth,
      body: JSON.stringify({ text: '早安', target: 'group',
        at: new Date(Date.now() + 86400e3).toISOString(), repeat: 'daily' }) });
    assert.strictEqual(sched.status, 200);
    const searchRes = await (await fetch(base + '/api/search?q=' +
      encodeURIComponent('水饺'), { headers: auth })).json();
    assert(searchRes.scannedSisters <= 3, 'only fake-cookie sister scanned, no real sends');
    assert.deepStrictEqual(searchRes.results, []);
    const board = await (await fetch(base + '/api/status-board', { headers: auth })).json();
    assert.strictEqual(board.board.length, 5);
    assert.strictEqual(board.usage.length, 14);
    assert.strictEqual(board.memoryCards, 3);
    const exportNoCookie = await fetch(base + '/api/accounts/xiaolin/export?format=md', { headers: auth });
    assert.strictEqual(exportNoCookie.status, 409, 'export without cookie 409');
    const home3 = await (await fetch(base + '/')).text();
    assert(home3.includes('group-mode') && home3.includes('评审流') && home3.includes('指挥官'),
      'index must carry group mode picker');

    const recovered = await (await fetch(base +
      '/api/accounts/lingshuang/history?session_id=default', { headers: auth })).json();
    assert(recovered.messages.some(m => m.text === '开发回执 abc1234'));
    // Simulate a usage write failure after a successful provider response.
    const usage = path.join(dataDir, 'extras.json');
    fs.renameSync(usage, usage + '.saved');
    fs.mkdirSync(usage);
    const postChat = (url, body) => fetch(base + url, {
      method: 'POST', headers: auth, body: JSON.stringify(body) });
    const delivered = await (await postChat('/api/accounts/mingyue/chat', {
      sessionId: 'default', clientMsgId: 'clear-test-mingyue', text: '测试溟月记录' })).text();
    assert(delivered.includes('event: done') && !/event: error|ENOENT|EISDIR/.test(delivered), delivered);
    const readChat = async () => (await (await fetch(base +
      '/api/accounts/mingyue/history?session_id=default', { headers: auth })).json()).messages;
    assert((await readChat()).length >= 2);
    const clear = scope => postChat('/api/chat/clear', { scope, sessionId: 'default' });
    assert.equal((await clear('invalid')).status, 400);
    assert.equal((await clear('group')).status, 200);
    assert((await readChat()).length >= 2);
    assert.equal((await clear('mingyue')).status, 200);
    assert.deepStrictEqual(await readChat(), []);
    for (const file of ['external-chats.json', 'round-claims.json'])
      assert(!fs.readFileSync(path.join(dataDir, file), 'utf8').includes('测试溟月记录'));
    assert.equal((await clear('all')).status, 200);
    assert(JSON.parse(fs.readFileSync(path.join(dataDir, 'chat-cleared.json'))).all);
    assert.equal((await (await fetch(base + '/api/status-board', { headers: auth })).json()).memoryCards, 3);

    console.log('smoke test OK: lock, login, state, encrypted cookie store, fake-cookie rejection, uploads, shared CRUD/export/import, approvals/media guards, mention routing, PWA shell, bark settings');
  } finally {
    srv.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); srv.kill(); process.exit(1); });
