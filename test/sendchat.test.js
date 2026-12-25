// sendChat: idle stream must not abort early; late reply via history poll.
const assert = require('assert');
const muse = require('../lib/muse');

function mockConn(historyReplies) {
  let polls = 0;
  return {
    nextStreamId: 2, eventQueue: [],
    send() {},
    async nextEvent() { await new Promise(r => setTimeout(r, 20)); const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
    async unary(service, verb, path) {
      assert(path.startsWith('/chat/history'));
      polls++;
      const msgs = [
        { role: 'user', content: '圣诞快乐 relay prompt', seq: 1 },
      ];
      if (polls >= historyReplies) msgs.push({ role: 'assistant', content: '圣诞快乐老公', seq: 2 });
      return { status: 200, json: { chat_events: msgs.map(m => ({ seq: m.seq, payload: m })) } };
    },
    get polls() { return polls; },
  };
}
(async () => {
  // Reply lands in history after a few idle polls -> captured, no timeout error.
  const conn = mockConn(3);
  const reply = await muse.sendChat(conn, 'sess1', '圣诞快乐 relay prompt',
    { timeoutMs: 5000, historyPollMs: 50 });
  assert.strictEqual(reply, '圣诞快乐老公');
  assert(conn.polls >= 3, 'polled history repeatedly');

  // No reply ever -> REPLY_TIMEOUT with sent=true (caller must not retry).
  const conn2 = mockConn(9999);
  await assert.rejects(
    muse.sendChat(conn2, 'sess1', '圣诞快乐 relay prompt', { timeoutMs: 600, historyPollMs: 50 }),
    e => e.code === 'REPLY_TIMEOUT' && e.sent === true);
  console.log('sendchat.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });

// Realtime delta streaming: text_append chunks accumulate, cumulative
// resends dedupe, subagent lane ignored, message_done settles fast.
(async () => {
  const lines = [
    { event: 'agent.status', payload: { activity_code: 'responding' } },
    { event: 'delta.message_start', payload: {} },
    { event: 'delta.text_append', payload: { text: '圣诞' } },
    { event: 'delta.text_append', payload: { text: '快乐' } },
    { event: 'delta.text_append', payload: { text: '圣诞快乐老公' } }, // cumulative
    { event: 'delta.text_append', stream_lane: 'subagent', payload: { text: '子代理噪声' } },
    { event: 'delta.message_done', payload: {} },
  ];
  const queue = lines.map(l => ({ type: 'chunk', streamId: 2, data: Buffer.from(JSON.stringify(l) + '\n'), endBody: false }));
  const conn = { nextStreamId: 2, eventQueue: [], send() {},
    async nextEvent() { if (queue.length) return queue.shift();
      await new Promise(r => setTimeout(r, 20)); const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
    async unary() { throw new Error('history should not be polled mid-stream'); } };
  const deltas = []; const statuses = [];
  const t0 = Date.now();
  const reply = await muse.sendChat(conn, 'sess1', 'hi', {
    timeoutMs: 20000, shortSettleMs: 300, onDelta: t => deltas.push(t), onStatus: s => statuses.push(s) });
  assert.strictEqual(reply, '圣诞快乐老公');
  assert(deltas.includes('圣诞'), 'first chunk emitted immediately: ' + JSON.stringify(deltas));
  assert.strictEqual(deltas[deltas.length - 1], '圣诞快乐老公');
  assert(statuses.includes('responding'));
  assert(Date.now() - t0 < 6000, 'settle after message_done, not full timeout');
  console.log('sendchat streaming ok');
})().catch(e => { console.error(e); process.exit(1); });

// A live transport can keep sending heartbeats even after the reply lands.
(async () => {
  for (const streamed of [true, false]) {
    const conn = mockConn(1);
    let frames = 0;
    conn.nextEvent = async () => {
      await new Promise(r => setTimeout(r, 10));
      assert(++frames < 40, 'keepalives blocked completion or history polling');
      const event = streamed && frames === 1
        ? { event: 'delta.message_done', payload: { text: '圣诞快乐老公。' } }
        : { event: 'heartbeat' };
      return { type: 'chunk', streamId: 2, data: Buffer.from(JSON.stringify(event) + '\n') };
    };
    const result = await muse.sendChat(conn, 'sess1', '圣诞快乐 relay prompt',
      { timeoutMs: 2000, historyPollMs: 60, settleMs: 50, shortSettleMs: 50, reconcileGraceMs: 5 });
    assert.strictEqual(result, streamed ? '圣诞快乐老公。' : '圣诞快乐老公');
  }
})().catch(e => { console.error(e); process.exit(1); });
