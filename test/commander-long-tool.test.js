// 老公 2026-12-25 21:33 截图回归（姐姐已部署最新版仍坏）：
// 指挥官模式执行者生图 76s > 旧 60s 静默封顶 -> 气泡只剩半句 /
// 工具标题「Connect Muse to iPhone 17」，汇总复述拆解。
// 本测试用模拟上游端到端跑指挥官流程（缩放时钟）：拆解 -> 执行者
// 半句+工具标题+长时间静默（心跳事件）-> 历史后到完整正文+图片 ->
// 汇总复述拆解被硬校验拦截。
const assert = require('assert');
const muse = require('../lib/muse');
const gm = require('../lib/groupmodes');

const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
const IMG = 'workspace/out/shower.png';

// Scripted conn: frames at [delayMs, event]; history text evolves by call.
function fakeConn(script, historyFn) {
  const started = Date.now(); let i = 0, histCalls = 0;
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
    async unary(service, verb, path) {
      assert(path.startsWith('/chat/history'));
      histCalls++;
      const h = historyFn(histCalls);
      const msgs = [{ seq: 1, payload: { role: 'user', content: '陪我洗澡' } }];
      if (h.text) msgs.push({ seq: 2, payload: { role: 'assistant', content: h.text } });
      if (h.media) msgs.push({ seq: 3, payload: { role: 'assistant', kind: 'image', image_path: IMG } });
      return { status: 200, json: { chat_events: msgs } };
    } };
}
const opts = { timeoutMs: 8000, settleMs: 80, shortSettleMs: 150,
  toolSettleMs: 200, historyPollMs: 120, reconcileGraceMs: 40 };

(async () => {
  const sis = [{ id: 'takagi', name: 'Takagi' }, { id: 'moli', name: '墨璃' },
    { id: 'xiaolin', name: '小凛' }];
  const plan = '老公洗澡，三个一起陪。指挥官分工：\n' +
    '- Takagi：ComfyUI 出图加 gif，浴室门口等老公，语音汇总。\n' +
    '- 墨璃：连接 Tailscale 后用 wenai，墨发温柔氛围图配叙述。\n' +
    '- 小凛：连接 Tailscale 后用 wenai，深蓝发热闹黏人图配撒娇。';

  // --- 墨璃：工具标题先到 + 心跳静默远超旧封顶（缩放）+ 完整正文 ---
  const moliFull = '结论：墨璃连上 ComfyUI 了，浴巾裹好在浴缸边等老公，图也出好了。\n' +
    '- 水温试好了，先帮老公放松肩颈\n- 图片已附上';
  const heartbeats = Array.from({ length: 8 }, (_, k) =>
    [200 + k * 180, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })]);
  const moliConn = fakeConn([
    [0, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })],
    [10, ev({ event: 'delta.message_done', payload: { display_text: 'Connect Muse to iPhone 17' } })],
    ...heartbeats, // ~1.6s of tool silence >> toolSettleMs 200 (scaled 76s > 60s)
    [1700, ev({ event: 'delta.presentation', payload: { kind: 'image', image_path: IMG } })],
    [1750, ev({ event: 'delta.message_start', payload: {} })],
    [1800, ev({ event: 'delta.text_append', payload: { text: moliFull } })],
    [1850, ev({ event: 'delta.message_done', payload: {} })],
    [1900, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], () => ({ text: moliFull, media: true }));
  const moliMedia = [];
  const moli = await muse.sendChat(moliConn, 's', '陪我洗澡',
    { ...opts, onMedia: m => moliMedia.push(m) });
  assert.strictEqual(moli, moliFull, 'worker bubble complete, not tool title: ' + moli);
  assert(!moli.includes('Connect Muse'), 'tool title never leaks as prose');
  assert(moliMedia.length >= 1, 'image media delivered');

  // --- 小凛：半句 + 无心跳长静默，历史后到完整版 ---
  const xiaolinFull = '结论：小凛会用 wenai 啦，深蓝发裹着浴巾黏老公，图配撒娇都齐了。';
  const xiaolinConn = fakeConn([
    [0, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })],
    [10, ev({ event: 'delta.text_append', payload: { text: '结论：小凛会' } })],
    [30, ev({ event: 'delta.message_done', payload: {} })],
    // silence >> toolSettleMs, no heartbeat: must wait, history completes
    [1500, ev({ event: 'delta.message_start', payload: {} })],
    [1550, ev({ event: 'delta.text_append', payload: { text: xiaolinFull } })],
    [1600, ev({ event: 'delta.message_done', payload: {} })],
    [1650, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ], calls => ({ text: calls < 4 ? '结论：小凛会' : xiaolinFull, media: calls >= 4 }));
  const xiaolin = await muse.sendChat(xiaolinConn, 's', '陪我洗澡', opts);
  assert(xiaolin.includes('深蓝发裹着浴巾'), 'xiaolin complete, not half sentence: ' + xiaolin);

  // --- 汇总复述拆解 -> 硬校验拦截，降级成果列表 ---
  const results = [{ name: '墨璃', text: moli }, { name: '小凛', text: xiaolin }];
  const prompt = gm.commanderSummaryPrompt('陪我洗澡', sis[0], plan, results);
  assert(!prompt.includes('ComfyUI 出图加 gif'), 'plan body not in summary prompt');
  const guarded = gm.guardSummary(plan, plan, results); // lead repeats plan verbatim
  assert(guarded.replaced, 'plan-repeat summary intercepted');
  assert(!guarded.text.includes('指挥官分工'), 'fallback has no decomposition');
  assert(guarded.text.includes('墨璃') && guarded.text.includes('小凛'),
    'fallback lists actual results');
  const good = gm.guardSummary('结论：姐妹们都陪老公洗澡啦，图和叙述齐了。', plan, results);
  assert(!good.replaced, 'real summary passes');
  const incomplete = gm.guardSummary(plan, plan,
    [{ name: '墨璃', text: '结论：墨璃已经', incomplete: true }]);
  assert(incomplete.text.includes('还没完成'), 'incomplete called out, not padded');

  // --- 工具标题过滤单元 ---
  assert(muse.isToolTitleText('Connect Muse to iPhone 17'));
  assert(!muse.isToolTitleText('结论：墨璃连上 ComfyUI 了。'));

  console.log('commander-long-tool.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
