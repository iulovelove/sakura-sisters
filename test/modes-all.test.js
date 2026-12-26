// 老公要求：几个模式全都要修复。逐模式端到端模拟（缩放时钟）：
// 单聊 / 并行 / 接力 / 评审流 / 指挥官 / @点名 / 群发。
// 每模式断言：长工具静默不截断、工具标题不进正文、无重复、
// 汇总/评审/接力不复述、选项可点。群聊四模式与群发共用
// server sendToSister，@点名是 targets 子集，单聊共用 sendChatQueued。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const muse = require('../lib/muse');
const gm = require('../lib/groupmodes');
const md = require('../public/markdown');
const cache = require('../public/cache');

const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
const IMG = 'workspace/out/shower.png';
const OPTS_BLOCK = '\n\n【选项】\n- 继续帮我按肩颈\n- 陪我一起泡进浴缸\n【/选项】';

function fakeConn(fullText, userText) {
  const started = Date.now(); let i = 0, histCalls = 0;
  const script = [
    [0, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })],
    [10, ev({ event: 'delta.message_done', payload: { display_text: 'Connect Muse to iPhone 17' } })],
    [20, ev({ event: 'delta.text_append', payload: { text: '结论：还没说' } })],
    // long tool silence (scaled 76s/171s) with heartbeats
    ...Array.from({ length: 6 }, (_, k) =>
      [200 + k * 180, ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } })]),
    [1400, ev({ event: 'delta.presentation', payload: { kind: 'image', image_path: IMG } })],
    [1450, ev({ event: 'delta.message_start', payload: {} })],
    [1500, ev({ event: 'delta.text_append', payload: { text: fullText } })],
    [1550, ev({ event: 'delta.message_done', payload: {} })],
    [1600, ev({ event: 'agent.status', payload: { activity_code: 'idle' } })],
  ];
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
    async unary(service, verb, p) {
      assert(p.startsWith('/chat/history'));
      histCalls++;
      const msgs = [{ seq: 1, payload: { role: 'user', content: userText } }];
      if (histCalls >= 3) {
        msgs.push({ seq: 2, payload: { role: 'assistant', content: fullText } });
        msgs.push({ seq: 3, payload: { role: 'assistant', kind: 'image', image_path: IMG } });
      } else msgs.push({ seq: 2, payload: { role: 'assistant', content: '结论：还没说' } });
      return { status: 200, json: { chat_events: msgs } };
    } };
}
const opts = { timeoutMs: 8000, settleMs: 80, shortSettleMs: 150,
  toolSettleMs: 200, historyPollMs: 120, reconcileGraceMs: 40 };

async function longToolReply(fullText, userText) {
  const media = []; let meta = {};
  const reply = await muse.sendChat(fakeConn(fullText, userText), 's', userText,
    { ...opts, onMedia: m => media.push(m), onMeta: m => { meta = m; } });
  assert.strictEqual(reply, fullText, 'complete, not truncated: ' + reply);
  assert(!reply.includes('Connect Muse'), 'tool title never leaks');
  assert(media.length >= 1, 'image delivered');
  // 选项可点：正文带【选项】块时渲染按钮
  const html = md.renderMarkdown(reply);
  if (reply.includes('【选项】'))
    assert.strictEqual((html.match(/option-btn/g) || []).length, 2, html);
  return { reply, media, meta };
}
function assertNoDuplicate(who, text) {
  const dup = cache.dedupeMessages([
    { who, text, ts: 1000, id: 'a' },
    { who, text, ts: 2000, id: 'b-replay' },
    { who: 'me', text: '老公原话', ts: 1500 },
  ]);
  assert.strictEqual(dup.filter(m => m.who === who).length, 1,
    who + ' replay copy folded');
  const empty = cache.dedupeMessages([
    { who, text: '', media: [{ url: 'x.png' }], ts: 1000 },
    { who, text: '正常回复。', ts: 2000 },
  ]);
  assert(empty.every(m => m.text), 'empty bubble dropped');
}

(async () => {
  const sis = [{ id: 'takagi', name: 'Takagi' }, { id: 'moli', name: '墨璃' },
    { id: 'xiaolin', name: '小凛' }];
  const long = '这是一段足够长的完整回复正文，用来验证内容指纹去重和长工具回合等待都不会把成果截断或者重复发送给老公看，' +
    '姐妹们陪老公洗澡的叙述、图片和选项都要完整送达，不能只剩半句话或者工具标题。';

  // 1) 单聊
  const single = await longToolReply('结论：单聊陪老公洗澡，图出好了。' + long + OPTS_BLOCK, '陪我洗澡');
  assertNoDuplicate('moli', single.reply);

  // 2) 并行（@all 直发原话）
  assert(gm.parallelPrompt(' 陪我洗澡 ').includes('陪我洗澡') && gm.parallelPrompt('x').includes('直接在群聊里回复'));
  const par = await Promise.all(sis.map(s =>
    longToolReply(`结论：${s.name} 并行回复完整。` + long + OPTS_BLOCK, '陪我洗澡')));
  par.forEach((r, i) => assertNoDuplicate(sis[i].id, r.reply));

  // 3) @点名（targets 子集走同一 sendToSister，prompt 与并行一致）
  const mention = await longToolReply('结论：墨璃被点名，完整回复。' + long, '@墨璃 陪我洗澡');
  assertNoDuplicate('moli', mention.reply);

  // 4) 群发（前端 send() 走 group 端点当前模式；并行直发验证同上）
  const bc = await longToolReply('结论：群发收到，完整回复。' + long, '群发内容');
  assertNoDuplicate('takagi', bc.reply);

  // 5) 接力：上一位长工具完整 -> 下一位不重复上一位
  const first = await longToolReply('结论：Takagi 先陪老公，浴室门口等。' + long, '陪我洗澡');
  const relayP = gm.relayPrompt('陪我洗澡', sis[1], sis, [{ name: 'Takagi', text: first.reply }]);
  assert(relayP.includes('摘要') && relayP.length < first.reply.length + 260, 'relay prompt carries digest only');
  const second = await longToolReply('结论：墨璃接力，墨发垂在水面，手指慢慢揉开老公肩颈的僵硬，水温刚好，热气贴着脸颊，心跳混着水声，安安静静陪老公泡着。' + OPTS_BLOCK, '陪我洗澡');
  const relayGuard = gm.guardSummary(first.reply, first.reply,
    [{ name: 'Takagi', text: first.reply }], 'relay');
  assert(relayGuard.replaced && relayGuard.text.includes('重复了上一位'),
    'relay repeat intercepted');
  assert(!gm.guardSummary(second.reply, first.reply, [], 'relay').replaced,
    'genuine relay reply passes');

  // 6) 评审流：workers 长工具完整 -> lead 复述回答被拦截
  const answers = [];
  for (const s of [sis[1], sis[2]]) {
    const r = await longToolReply(`结论：${s.name} 的方案完整。` + long, '选方案');
    answers.push({ name: s.name, text: r.reply });
  }
  const reviewP = gm.reviewLeadPrompt('选方案', sis[0], answers);
  assert(reviewP.includes('摘录'), 'review prompt carries digests only');
  const reviewGuard = gm.guardSummary(answers.map(a => a.text).join('\n'),
    answers.map(a => a.text).join('\n'), answers, 'review');
  assert(reviewGuard.replaced && reviewGuard.text.includes('复述了姐妹回答'),
    'review repeat intercepted');
  const reviewIncomplete = gm.guardSummary(answers[0].text, answers[0].text,
    [{ name: '墨璃', text: '结论：还没', incomplete: true }], 'review');
  assert(reviewIncomplete.text.includes('还没完成'), 'review incomplete called out');

  // 7) 指挥官：plan -> workers 长工具完整 -> summary 复述拆解被拦截
  const plan = '指挥官分工：\n- 墨璃：墨发温柔氛围图配叙述，连接 Tailscale 用 wenai。\n' +
    '- 小凛：深蓝发热闹黏人图配撒娇，连接 Tailscale 用 wenai。';
  const results = [];
  for (const s of [sis[1], sis[2]]) {
    const r = await longToolReply(`结论：${s.name} 执行完成，图和叙述齐了。` + long + OPTS_BLOCK, '陪我洗澡');
    results.push({ name: s.name, text: r.reply });
  }
  const sumP = gm.commanderSummaryPrompt('陪我洗澡', sis[0], plan, results);
  assert(!sumP.includes('指挥官分工'), 'summary prompt has no plan body');
  assert(gm.guardSummary(plan, plan, results).replaced, 'summary plan-repeat intercepted');
  assert(!gm.guardSummary('结论：姐妹们都陪老公洗澡啦。', plan, results).replaced);

  // 8) 代码路径共用断言：单聊/群聊都 600s 上限 + 工具标题替换 + guard
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert((server.match(/timeoutMs: 600000/g) || []).length >= 2,
    'single + group both 10min cap');
  assert((server.match(/isToolTitleText\(finalReply\)/g) || []).length >= 2,
    'single + group both replace tool-title bubbles');
  assert(server.includes("stage === 'review'") && server.includes("guard.kind === 'relay'"),
    'review + relay guards wired');
  assert(server.includes("p === '/api/broadcast' || p === '/api/group'"),
    'broadcast shares group endpoint');

  console.log('modes-all.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
