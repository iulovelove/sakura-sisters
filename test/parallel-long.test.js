// Parallel group long-reply truncation regression:
// 小凛 sent a short preamble bubble (「我们在」) + message_done, then the
// real long bubble arrived late; the 2.5s settle cut her reply silently.
// Also: history reconcile must adopt the longest copy and flag incomplete
// instead of silently returning a short cut.
const assert = require('assert');
const muse = require('../lib/muse');

const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };

// Fake conn delivering scripted [delayMs, event] frames; history = given text.
function fakeConn(script, historyText) {
  const started = Date.now();
  let i = 0;
  const conn = {
    nextStreamId: 2, eventQueue: [], send() {}, nextEventIds: null,
    async nextEvent(ms, ids) {
      conn.nextEventIds = ids;
      if (i < script.length) {
        const [at, frame] = script[i];
        const wait = started + at - Date.now();
        if (wait > ms) { await new Promise(r => setTimeout(r, ms)); throw timeoutErr(); }
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        i++; return frame;
      }
      await new Promise(r => setTimeout(r, Math.min(ms, 30))); throw timeoutErr();
    },
    async unary(service, verb, path) {
      assert(path.startsWith('/chat/history'));
      const msgs = [{ role: 'user', content: '群聊问题', seq: 1 }];
      if (historyText) msgs.push({ role: 'assistant', content: historyText, seq: 2 });
      return { status: 200, json: { chat_events: msgs.map(m => ({ seq: m.seq, payload: m })) } };
    },
  };
  return conn;
}
const opts = { timeoutMs: 20000, settleMs: 120, shortSettleMs: 4000, reconcileGraceMs: 60 };

(async () => {
  const longTail = '群聊里一起陪老公聊天呀，今天也要开开心心的，有什么想聊的尽管说，我们三个都在呢。'.repeat(6);
  const xiaolinScript = [
    [0, ev({ event: 'agent.status', payload: { activity_code: 'responding' } })],
    [10, ev({ event: 'delta.message_start', payload: {} })],
    [20, ev({ event: 'delta.text_append', payload: { text: '我们在' } })],
    [40, ev({ event: 'delta.message_done', payload: {} })],
    // gap >> normal settle (120ms): tool work before the real bubble
    [700, ev({ event: 'agent.status', payload: { activity_code: 'working' } })],
    [760, ev({ event: 'delta.message_start', payload: {} })],
    ...Array.from({ length: 30 }, (_, k) =>
      [800 + k * 30, ev({ event: 'delta.text_append', payload: { text: longTail.slice(k * 20, k * 20 + 20) } })]),
    [1800, ev({ event: 'delta.message_done', payload: {} })],
    [1850, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ];
  const normal = name => fakeConn([
    [10, ev({ event: 'delta.message_start', payload: {} })],
    [30, ev({ event: 'delta.text_append', payload: { text: name + '回复完整啦，老公放心。' } })],
    [60, ev({ event: 'delta.message_done', payload: {} })],
    [80, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], name + '回复完整啦，老公放心。');
  const xiaolinConn = fakeConn(xiaolinScript, '我们在\n\n' + longTail.slice(0, 600));
  let xiaolinMeta = null;
  const [takagi, moli, xiaolin] = await Promise.all([
    muse.sendChat(normal('Takagi'), 's', '群聊问题', opts),
    muse.sendChat(normal('墨璃'), 's', '群聊问题', opts),
    muse.sendChat(xiaolinConn, 's', '群聊问题',
      { ...opts, onMeta: m => { xiaolinMeta = m; } }),
  ]);
  assert(takagi.includes('完整') && moli.includes('完整'));
  assert(xiaolin.length > 200, 'xiaolin long reply not cut: ' + xiaolin.length);
  assert(xiaolin.includes('我们在') && xiaolin.includes('我们三个都在呢'));
  assert(!xiaolinMeta?.incomplete, 'complete reply not flagged incomplete');
  assert.deepStrictEqual(xiaolinConn.nextEventIds, [2, 1],
    'sendChat demuxes by streamId, never steals other streams');

  // Stream ends right after a short done bubble, history has the full
  // reply -> adopt longest from history, no silent cut.
  const cutConn = fakeConn([
    [10, ev({ event: 'delta.message_start', payload: {} })],
    [30, ev({ event: 'delta.text_append', payload: { text: '我们在' } })],
    [50, ev({ event: 'delta.message_done', payload: {} })],
    [70, { type: 'chunk', streamId: 2, data: Buffer.alloc(0), endBody: true }],
  ], '我们在群聊里陪老公呢，这才是完整的一长段回复，老公别担心。');
  const adopted = await muse.sendChat(cutConn, 's', '群聊问题', opts);
  assert(adopted.includes('完整的一长段回复'), 'history longest adopted: ' + adopted);

  // Short unfinished bubble, nothing more ever, no terminal idle ->
  // returned WITH incomplete flag (retry entry), never silently cut.
  const stuckConn = fakeConn([
    [10, ev({ event: 'delta.message_start', payload: {} })],
    [30, ev({ event: 'delta.text_append', payload: { text: '我们在' } })],
    [50, ev({ event: 'delta.message_done', payload: {} })],
  ], '我们在');
  let meta = null;
  const stuck = await muse.sendChat(stuckConn, 's', '群聊问题',
    { ...opts, shortSettleMs: 500, onMeta: m => { meta = m; } });
  assert.strictEqual(stuck, '我们在');
  assert(meta?.incomplete, 'short cut flagged incomplete');

  // Old messages re-pop alternating A B A B in single-chat history sync:
  // one copy carries only turnId, the sync copy only server id/seq.
  const cache = require('../public/cache.js');
  const now = Date.now();
  const A = '老公，墨璃妹妹把补丁做好啦，她发现图片单独发其实代码是允许的。';
  const B = '老公，墨璃妹妹把小筑六块都查完啦，还做了一版补丁，测试全部通过。';
  const live = [
    { role: 'assistant', who: 'takagi', text: A, turnId: 't1', ts: now },
    { role: 'assistant', who: 'takagi', text: B, turnId: 't2', ts: now + 60000 },
  ];
  const sync = [
    { role: 'assistant', text: A, id: 'm1', seq: 11, ts: now + 5000 },
    { role: 'assistant', text: B, id: 'm2', seq: 12, ts: now + 65000 },
  ];
  const merged = cache.mergeMessages(live, sync);
  assert.strictEqual(merged.length, 2, 'A B sync copies fold, no A B A B: ' + merged.length);
  assert.strictEqual(merged[0].id, 'm1', 'sync copy adopts server id');
  assert.strictEqual(cache.dedupeMessages([...live, ...sync]).length, 2,
    'dedupeMessages folds alternating copies');
  assert.strictEqual(cache.mergeMessages(merged, sync).length, 2,
    're-sync / reopen does not re-pop old messages');
  // Legit repeat with distinct ids is kept.
  const legit = cache.mergeMessages(
    [{ role: 'assistant', who: 'takagi', text: A, id: 'm1', seq: 11, ts: now }],
    [{ role: 'assistant', who: 'takagi', text: A, id: 'm9', seq: 99, ts: now + 60000 }]);
  assert.strictEqual(legit.length, 2, 'distinct-id repeat kept');
  // Far-apart same text is kept.
  const far = cache.mergeMessages(live,
    [{ role: 'assistant', text: A, id: 'm7', seq: 77, ts: now + 24 * 3600e3 }]);
  assert.strictEqual(far.length, 3, 'far-apart repeat kept');

  console.log('parallel-long.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
