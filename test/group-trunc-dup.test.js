// 老公 2026-12-25 22:48：群聊仍有消息截断和重复（21c49d0 之后）。
// 复现并锁定剩余入口：
// 截断A 带句号前置气泡 done 后 responding 状态，工具静默后完整版才到
//       （旧 waiting 正则不含 responding/thinking，2.5s settle 切掉后段）
// 截断B 无流式文本、工具运行中，历史轮询见稳定半句就提前返回
// 重复C 40-79 字气泡被历史重放（新 id/seq）不折叠（指纹门槛 80）
// 重复D 半句 cache + 历史完整版（前缀关系）两条并排；heal 不回填文本
// 重复E SSE 回放 phase 系统行不去重；seenKey slice(200) 吞完整版 result
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const muse = require('../lib/muse');
const cache = require('../public/cache.js');

const ev = o => ({ type: 'chunk', streamId: 2, data: Buffer.from(JSON.stringify(o) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
function fakeConn(script, historyFn) {
  const started = Date.now(); let i = 0, hist = 0;
  return { nextStreamId: 2, send() {},
    async nextEvent(ms) {
      if (i < script.length) {
        const [at, frame] = script[i];
        const wait = started + at - Date.now();
        if (wait > ms) { await new Promise(r => setTimeout(r, ms)); throw timeoutErr(); }
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        i++; return frame;
      }
      await new Promise(r => setTimeout(r, Math.min(ms, 25))); throw timeoutErr();
    },
    async unary(s, v, p) {
      assert(p.startsWith('/chat/history'));
      hist++;
      const h = historyFn(hist, Date.now() - started);
      const msgs = [{ seq: 1, payload: { role: 'user', content: '陪我洗澡' } }];
      if (h.text) msgs.push({ seq: 2, payload: { role: 'assistant', content: h.text } });
      return { status: 200, json: { chat_events: msgs } };
    } };
}
const opts = { timeoutMs: 8000, settleMs: 80, shortSettleMs: 150,
  toolSettleMs: 200, historyPollMs: 120, reconcileGraceMs: 40, softSettleMs: 2000 };

(async () => {
  // --- 截断A：带句号前置气泡 + responding + 静默 + 完整版 ---
  const pre = '结论：墨璃的图正在出，老公稍等。';
  const tail = '图出好了，三个人都在，语音也配好了，老公快看。';
  const connA = fakeConn([
    [0, ev({ event: 'agent.status', payload: { activity_code: 'responding' } })],
    [10, ev({ event: 'delta.text_append', payload: { text: pre } })],
    [30, ev({ event: 'delta.message_done', payload: {} })],
    [1500, ev({ event: 'delta.message_start', payload: {} })],
    [1550, ev({ event: 'delta.text_append', payload: { text: tail } })],
    [1600, ev({ event: 'delta.message_done', payload: {} })],
    [1650, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], (n, elapsed) => ({ text: elapsed > 1500 ? pre + '\n' + tail : pre }));
  let metaA = null;
  const rA = await muse.sendChat(connA, 's', '陪我洗澡', { ...opts, onMeta: m => metaA = m });
  assert(rA.includes(pre) && rA.includes(tail), 'A punctuated preamble not final: ' + rA);
  assert(!metaA?.incomplete, 'A complete not flagged');

  // --- 截断B：无流式文本 + tool_working + 历史稳定半句 ---
  const preB = '结论：小凛会';
  const fullB = '结论：小凛会用 wenai 啦，图和语音都齐了，老公快看。';
  const connB = fakeConn([
    [0, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })],
    [2500, ev({ event: 'delta.message_start', payload: {} })],
    [2550, ev({ event: 'delta.text_append', payload: { text: fullB } })],
    [2600, ev({ event: 'delta.message_done', payload: {} })],
    [2650, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], (n, elapsed) => ({ text: elapsed > 2500 ? fullB : preB }));
  const rB = await muse.sendChat(connB, 's', '陪我洗澡', opts);
  assert.strictEqual(rB, fullB, 'B history stable preamble must not return early: ' + rB);

  // --- 重复C：47 字气泡新 id/seq 重放折叠（前端 + 服务端） ---
  const now = Date.now();
  const t = '结论：小凛的语音撒娇备好了，三人同框图里我占老公正前方的位置，不挡姐姐们镜头，洗完一起钻被窝。';
  assert(t.length >= 40 && t.length < 80);
  assert.strictEqual(cache.dedupeMessages([
    { who: 'xiaolin', text: t, ts: now, id: 'a', seq: 1 },
    { who: 'xiaolin', text: t, ts: now + 60000, id: 'b', seq: 2 }]).length, 1,
    'C frontend medium replay folds');
  assert.strictEqual(muse.dedupeHistoryMessages([
    { role: 'assistant', text: t, ts: now, id: 'a' },
    { role: 'assistant', text: t, ts: now + 60000, id: 'b' }]).length, 1,
    'C server medium replay folds');
  // 短确认不误杀
  assert.strictEqual(cache.dedupeMessages([
    { who: 'xiaolin', text: '好的老公', ts: now, id: 'a', seq: 1 },
    { who: 'xiaolin', text: '好的老公', ts: now + 60000, id: 'b', seq: 2 }]).length, 2,
    'C short ack kept');

  // --- 重复D：半句 + 前缀完整版折叠；heal 回填文本+媒体 ---
  const half = '结论：小凛的语音撒娇备好了，三人同框图里我占老公正前方';
  const full = half + '的位置，不挡姐姐们镜头，洗完一起钻被窝蹭老公脖子撒娇，闹到困了再睡。';
  const merged = cache.mergeMessages(
    [{ who: 'xiaolin', text: half, ts: now, turnId: 'r1', stage: 'work' }],
    [{ who: 'xiaolin', text: full, ts: now + 60000, id: 'm9', seq: 9 }]);
  assert.strictEqual(merged.length, 1, 'D prefix merge folds');
  assert.strictEqual(merged[0].text, full, 'D longest wins');
  assert.strictEqual(cache.dedupeMessages([
    { who: 'xiaolin', text: half, ts: now, stage: 'work' },
    { who: 'xiaolin', text: full, ts: now + 60000, stage: 'summary' }]).length, 2,
    'D different stages stay distinct');
  const heal = cache.healGroupMediaMessages(
    [{ who: 'xiaolin', text: half, ts: now, turnId: 'r1', stage: 'work' }], 'xiaolin',
    [{ role: 'assistant', text: full, ts: now + 60000, id: 'm9', seq: 9,
       media: [{ kind: 'image', mime: 'image/png', name: 'a.png',
                 source: { type: 'daemon', path: 'workspace/a.png' } }] }]);
  assert.strictEqual(heal.messages[0].text, full, 'D heal backfills text');
  assert.strictEqual(heal.messages[0].media.length, 1, 'D heal attaches media');
  // replaced 修正版覆盖更长旧文本
  assert.strictEqual(cache.mergeMessages(
    [{ who: 'takagi', text: 'x'.repeat(240), ts: now, turnId: 'r1', stage: 'summary' }],
    [{ who: 'takagi', text: '汇总结论好了。', ts: now + 1000, turnId: 'r1', stage: 'summary', replaced: true }])[0].text,
    '汇总结论好了。', 'D replaced correction wins');
  // 跨姐妹 seq 不搅乱群聊顺序
  assert.deepStrictEqual(cache.dedupeMessages([
    { who: 'takagi', text: '拆解分工内容在这里啦老公', ts: now, stage: 'plan', seq: 900 },
    { who: 'moli', text: '执行成果内容在这里啦老公', ts: now + 500, stage: 'work', seq: 12 },
    { who: 'takagi', text: '汇总成果内容在这里啦老公', ts: now + 900, stage: 'summary', seq: 901 },
  ]).map(m => m.stage), ['plan', 'work', 'summary'], 'D cross-sister seq order');

  // --- 重复E：app.js 回放去重含 phase、seenKey 全量哈希 ---
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert(app.includes("'done', 'error', 'result', 'media', 'phase'"),
    'E phase replay deduped');
  assert(!app.includes('JSON.stringify(d).slice(0, 200)'),
    'E seenKey not truncated to 200 chars');
  assert(app.includes('isConnected'), 'E detached bubble rebind');

  // --- 服务端审计补充：累加器双结论/截断副本、历史媒体去重 ---
  const acc = muse.createReplyAccumulator();
  acc.appendFull('结论：我去生成 gif，稍等一下。');
  acc.appendFull('结论：gif 生成好了，老公看附件，还有语音。');
  assert(!acc.current().includes('稍等一下'), '双结论前导 supersede: ' + acc.current());
  acc.appendFull('结论：gif 生成好了，老公看附件');
  assert.strictEqual(acc.current().split('gif 生成好了').length, 2,
    '截断副本不重复: ' + acc.current());
  const turn = muse.findTurnInHistory([
    { role: 'user', text: '陪我洗澡', ts: now },
    { role: 'assistant', text: '结论：图好了。', ts: now + 1000,
      media: [{ key: 'daemon:workspace/a.png', name: 'a.png' }] },
    { role: 'assistant', text: '', ts: now + 2000,
      media: [{ key: 'daemon:workspace/a.png', name: 'a.png' }] },
  ], '陪我洗澡', { afterTs: now });
  assert.strictEqual(turn.media.length, 1, 'history turn media deduped');
  const museSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'muse.js'), 'utf8');
  assert(museSrc.includes('conn.drainStream?.(1)'), 'stale stream-1 frames drained');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert(serverSrc.includes('Deadline starts at DISPATCH'), 'queue wait not in deadline');

  console.log('group-trunc-dup ok');
})().catch(e => { console.error(e); process.exit(1); });
