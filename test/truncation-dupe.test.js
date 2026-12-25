// Group truncation+duplicates after 21c49d0 (老公 2026-12-25 晚):
// punctuated preamble bubble + tool gap settled in 2.5s (silent cut),
// residue frames on shared stream 1 polluted the next turn, and the
// content fingerprint's speaker segment (who='moli' vs role='assistant')
// let healed long replies duplicate.
const assert = require('assert');
const muse = require('../lib/muse');
const cache = require('../public/cache.js');

const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
function fakeConn(script, historyText) {
  const started = Date.now(); let i = 0;
  return {
    nextStreamId: 2, send() {}, clearStreamQueue() {}, dropStream() {},
    async nextEvent(ms) {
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
}
const opts = { timeoutMs: 20000, settleMs: 120, shortSettleMs: 900, reconcileGraceMs: 60 };

(async () => {
  // 1. Punctuated preamble + silent tool gap + real second bubble.
  const tail = '查完啦老公，这是完整的第二段回复，刚才那句只是前导，不要只看到一半哦。';
  const conn = fakeConn([
    [10, ev({ event: 'delta.message_start', payload: {} })],
    [30, ev({ event: 'delta.text_append', payload: { text: '好，我先去查一下。' } })],
    [50, ev({ event: 'delta.message_done', payload: {} })],
    [500, ev({ event: 'delta.tool_call', payload: {} })], // unknown event = working
    [650, ev({ event: 'delta.message_start', payload: {} })],
    [680, ev({ event: 'delta.text_append', payload: { text: tail } })],
    [720, ev({ event: 'delta.message_done', payload: {} })],
    [760, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], '好，我先去查一下。\n\n' + tail);
  let meta = null;
  const reply = await muse.sendChat(conn, 's', '群聊问题', { ...opts, onMeta: m => { meta = m; } });
  assert(reply.includes('完整的第二段回复'), 'second bubble not cut: ' + reply);
  assert(!meta?.incomplete, 'complete reply not flagged incomplete');

  // Repeated history snapshots and intermediate idle must not settle a fragment.
  const fragment = fakeConn([
    [0, ev({ event: 'delta.message_done', payload: { text: '对，要' } })],
    [5, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
    [350, ev({ event: 'delta.message_start', payload: {} })],
    [380, ev({ event: 'delta.message_done', payload: { text: '对，要等完整结果回来。' } })],
  ], '对，要');
  const completed = await muse.sendChat(fragment, 's', '群聊问题', {
    ...opts, timeoutMs: 2000, shortSettleMs: 60, settleMs: 50, historyPollMs: 30, softSettleMs: 800 });
  assert(completed.includes('完整结果回来'), completed);

  // 2. Residue isolation on the real conn demux.
  const real = new muse.MuseConn({ addEventListener() {} }, {});
  real.dispatchEvent({ type: 'chunk', streamId: 1, data: Buffer.from('stale\n') });
  real.clearStreamQueue(1);
  await assert.rejects(real.nextEvent(30, [2, 1]), /timeout/,
    'stale stream-1 frame discarded, not consumed by next turn');

  // 3. Healed group bubble (who + adopted id/seq) vs history copy
  // (role only, fresh id/seq): one copy, not two.
  const now = Date.now();
  const long = '老公，这是一段足够长的回复，用来验证指纹去重在 heal 之后仍然有效，不会重复出现两次。'.repeat(2);
  const healed = [{ who: 'moli', role: 'assistant', text: long, id: 'a1', seq: 10, turnId: 't1', ts: now }];
  const hist = [{ role: 'assistant', text: long, id: 'a2', seq: 11, ts: now + 5000 }];
  assert.strictEqual(cache.mergeMessages(healed, hist).length, 1,
    'healed long reply + history copy fold to one');

  // 4. Truncated copy absorbed by complete copy.
  const short = '老公，我先把结论说一半，剩下的在后面慢慢讲给你听哦。';
  const full = short + '这是后半段完整内容，补齐之后就不应该再留一条截断版了。';
  const merged = cache.mergeMessages(
    [{ who: 'xiaolin', role: 'assistant', text: short, id: 'b1', seq: 20, ts: now }],
    [{ role: 'assistant', text: full, id: 'b2', seq: 21, ts: now + 4000 }]);
  assert.strictEqual(merged.length, 1, 'truncated+complete coexist -> one');
  assert(merged[0].text.includes('后半段完整内容'));

  // 5. Heal completes truncated group text from history.
  const group = [{ who: 'moli', text: short, ts: now }];
  const healedGroup = cache.healGroupMediaMessages(group, 'moli',
    [{ role: 'assistant', text: full, ts: now + 3000 }]);
  assert(healedGroup.messages[0].text.includes('后半段完整内容'),
    'heal updates truncated text');
  assert(healedGroup.changed.includes(0));

  console.log('truncation-dupe ok');
})().catch(e => { console.error(e); process.exit(1); });
