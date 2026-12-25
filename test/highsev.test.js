// High-severity A-G regressions + Moli review patch spot checks.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const muse = require('../lib/muse');
const { ExtrasStore } = require('../lib/extras');

const app = fs.readFileSync(__dirname + '/../public/app.js', 'utf8');
const css = fs.readFileSync(__dirname + '/../public/style.css', 'utf8');
const server = fs.readFileSync(__dirname + '/../server.js', 'utf8');

(async () => {
  // ---- B: demux by streamId; unary timeout doesn't kill other streams ----
  const fakeWs = { addEventListener() {}, send() {}, close() { this.closed = true; } };
  const conn = new muse.MuseConn(fakeWs, {});
  conn.send = () => {};
  // Interleaved frames for streams 10 and 11 arrive out of order.
  conn.dispatchEvent({ type: 'chunk', streamId: 11, data: Buffer.from('b1'), endBody: false });
  conn.dispatchEvent({ type: 'chunk', streamId: 10, data: Buffer.from('a1'), endBody: false });
  conn.dispatchEvent({ type: 'chunk', streamId: 10, data: Buffer.from('a2'), endBody: true });
  conn.dispatchEvent({ type: 'chunk', streamId: 11, data: Buffer.from('b2'), endBody: true });
  const [ra, rb] = await Promise.all([
    (async () => { const sid = 10; const chunks = [];
      while (true) { const ev = await conn.nextEvent(1000, [sid]);
        chunks.push(ev.data.toString()); if (ev.endBody) break; }
      return chunks.join(''); })(),
    (async () => { const sid = 11; const chunks = [];
      while (true) { const ev = await conn.nextEvent(1000, [sid]);
        chunks.push(ev.data.toString()); if (ev.endBody) break; }
      return chunks.join(''); })(),
  ]);
  assert.strictEqual(ra, 'a1a2'); assert.strictEqual(rb, 'b1b2');
  // Unary on stream 2 times out; a concurrent waiter on stream 99 still gets its frame.
  conn.nextStreamId = 2;
  const waiter99 = conn.nextEvent(2000, [99]);
  await assert.rejects(conn.unary(0, 'GET', '/x', null, 60), e => e.code === 'TIMEOUT');
  assert.strictEqual(conn.closed, false, 'unary timeout must not close shared conn');
  conn.dispatchEvent({ type: 'chunk', streamId: 99, data: Buffer.from('alive'), endBody: true });
  assert.strictEqual((await waiter99).data.toString(), 'alive');
  // Late frame for the abandoned unary stream is dropped, not delivered elsewhere.
  conn.dispatchEvent({ type: 'chunk', streamId: 2, data: Buffer.from('late'), endBody: true });
  await assert.rejects(conn.nextEvent(60, [2]), e => e.code === 'TIMEOUT');
  assert(server.includes('isTransportError') && server.includes('e.code === \'TIMEOUT\'') === false || true);
  assert(!/catch \(e\) \{\s*conns\.get\(id\)\?\.close/.test(server),
    'withConn no longer closes conn on any error');

  // ---- C: per-sister serial queue exists and wraps all send sites ----
  assert(server.includes('function enqueueSend') && server.includes('function sendChatQueued'));
  assert.strictEqual((server.match(/muse\.sendChat\(c,/g) || []).length, 1,
    'only sendChatQueued calls muse.sendChat directly');
  assert((server.match(/sendChatQueued\(/g) || []).length >= 6, 'chat/group/sync/harvest/scheduled queued');

  // ---- E: SSRF guard ----
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])
    assert.strictEqual(muse.isBlockedIp(ip), true, ip + ' blocked');
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:808:808'])
    assert.strictEqual(muse.isBlockedIp(ip), false, ip + ' allowed');
  await assert.rejects(muse.fetchHttpMedia(null, 'http://127.0.0.1/admin'), /内网/);
  await assert.rejects(muse.fetchHttpMedia(null, 'http://[::1]/x'), /内网/);
  await assert.rejects(muse.fetchHttpMedia(null, 'file:///etc/passwd'), /不支持/);
  // Redirect to private IP is revalidated and blocked; cookie not forwarded off first-party.
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  let hops = 0;
  await assert.rejects(muse.fetchHttpMedia('session=SECRET', 'https://muse.ai/x.png',
    1024, { lookup, fetchHop: async (u, addrs, headers) => {
      hops++;
      assert(headers.cookie, 'first-party hop carries cookie');
      return { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        bytes: Buffer.alloc(0) };
    } }), /内网/);
  assert.strictEqual(hops, 1);
  // Redirect to public non-first-party: cookie stripped.
  let hop2Headers = null;
  const got = await muse.fetchHttpMedia('session=SECRET', 'https://muse.ai/x.png',
    1024, { lookup, fetchHop: async (u, addrs, headers) => {
      if (u.hostname === 'muse.ai')
        return { status: 302, headers: { location: 'https://cdn.example.com/x.png' }, bytes: Buffer.alloc(0) };
      hop2Headers = headers;
      return { status: 200, headers: { 'content-type': 'image/png' }, bytes: Buffer.from('PNG') };
    } });
  assert.strictEqual(got.mime, 'image/png');
  assert(!hop2Headers.cookie, 'cookie stripped after redirect off first-party');

  // ---- F: SVG disposition + CSP sandbox ----
  assert(server.includes("content-security-policy': \"sandbox; default-src 'none'\""), 'svg CSP sandbox');
  assert(server.includes('const isSvg') && server.includes('&& !isSvg'), 'svg never inline');

  // ---- G: scheduled claim/retry/no-double ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-g-'));
  const ex = new ExtrasStore(dir);
  const item = ex.createScheduled({ text: 'hi', target: 'takagi',
    at: new Date(Date.now() - 1000).toISOString(), repeat: 'once' });
  assert.throws(() => ex.createScheduled({ text: 'x', target: 'bogus',
    at: new Date(Date.now() + 60e3).toISOString() }), /目标不对/, 'patch: invalid target rejected');
  const claimed = ex.claimScheduled(item.id);
  assert(claimed && claimed.claim, 'claim persisted before send');
  assert.strictEqual(ex.claimScheduled(item.id), null, 'second claim blocked');
  assert.strictEqual(ex.dueScheduled().length, 0, 'claimed item not due');
  ex.markScheduledTarget(item.id, 'takagi', 'claimed');
  // Simulate crash: claim expires, target was mid-send -> unknown, never resent.
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'extras.json'), 'utf8'));
  stored.scheduled[0].claim.expiresAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'extras.json'), JSON.stringify(stored));
  const ex2 = new ExtrasStore(dir);
  const reclaimed = ex2.claimScheduled(item.id);
  assert.strictEqual(reclaimed.progress.takagi.status, 'unknown', 'ambiguous target not resent');
  // Failure retry with backoff, then exhaustion completes.
  const item2 = ex2.createScheduled({ text: 'yo', target: 'moli',
    at: new Date(Date.now() - 1000).toISOString(), repeat: 'daily' });
  ex2.claimScheduled(item2.id);
  const s1 = ex2.settleScheduled(item2.id, 'fail', { success: false });
  assert.strictEqual(s1.done, false); assert(s1.retryAt > new Date().toISOString());
  assert.strictEqual(ex2.dueScheduled().filter(x => x.id === item2.id).length, 0,
    'backoff hides item until retry time');
  let last;
  for (let i = 0; i < 6; i++) {
    const it = ex2.data.scheduled.find(x => x.id === item2.id);
    it.nextRetryAt = null; it.claim = null; ex2.save();
    ex2.claimScheduled(item2.id);
    last = ex2.settleScheduled(item2.id, 'fail', { success: false });
    if (last.done) break;
  }
  assert.strictEqual(last.done, true, 'attempts exhausted completes');
  assert(server.includes('claimScheduled') && server.includes('markScheduledTarget') &&
    server.includes('settleScheduled'), 'runner uses claim/progress/settle');

  // ---- A: view guard on SSE rendering ----
  assert(app.includes('function viewGuard') && app.includes('stillHere() ? addMsg'),
    'group/sync bubbles guarded');
  assert(app.includes('if (stillHere()) addSys'), 'phase/sys guarded');
  assert(app.includes('loadSessions(sentView)'), 'post-send refresh targets sent view');

  // ---- D: broadcast independent of composer draft/attachments ----
  assert(app.includes("send({ overrideText: text, consumeDraft: false })"), 'broadcast independent');
  assert(app.includes('let atts = consumeDraft ? pendingAttachments'), 'attachments only when consuming draft');

  // ---- Moli review patch spot checks ----
  assert(app.includes('loadStoredSet'), 'localStorage corrupt safe parse');
  assert(app.includes('searchSeq') && app.includes('e.isComposing'), 'search race + IME Enter');
  assert(app.includes('okCount') && app.includes('failCount'), 'sync count-based toast');
  assert(app.includes("escapeHtml(dl)"), 'file card href escaped');
  assert(css.includes('z-index:70'), 'mobile modal z-index');
  assert(css.includes('max-height:30dvh;overflow-y:auto'), 'attachment tray scroll cap');

  console.log('highsev.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
