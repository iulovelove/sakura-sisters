// 老公 2026-12-25 截图三问题回归：
// 1) 转发塞整段选项约定+共享记忆浪费词元 -> 记忆增量注入（按姐妹，
//    不是按会话）、标题去重、长卡封顶、约定文案压缩。
// 2) 执行者消息只剩「结论：墨璃已经」 -> 工具回合未完文本延长等待，
//    历史对账轮询到完整版再返回。
// 3) 汇总复述拆解 -> 汇总提示不带拆解、明令只汇总成果。
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const { buildMemoryPrefix } = require('../lib/memory');
const gm = require('../lib/groupmodes');
const muse = require('../lib/muse');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ---- 1) memory delta injection ----
const cards = [
  { id: 'm1', category: '其他', title: '樱璃小筑功能已上线',
    content: '樱璃小筑功能已上线：单聊、群聊四模式、附件、搜索、导出。',
    injectFor: ['moli'], updatedAt: '2026-12-25T01:00:00Z' },
  { id: 'm2', category: '项目', title: '部署地址',
    content: 'sisters.sssuper.xyz', injectFor: ['moli'],
    updatedAt: '2026-12-25T01:00:00Z' },
  { id: 'm3', category: '其他', title: '长卡', content: '长'.repeat(900),
    injectFor: ['moli'], updatedAt: '2026-12-25T01:00:00Z' },
];
const first = buildMemoryPrefix({ sisterId: 'moli', cards, sentKeys: new Set() });
assert(first.prefix.startsWith('[共享记忆]'), 'short header');
assert.strictEqual(first.prefix.split('樱璃小筑功能已上线').length - 1, 1,
  'title not duplicated when content starts with it');
assert(first.prefix.length < 700, 'long card capped: ' + first.prefix.length);
// New session, same sister: nothing re-injected (delta per sister).
const second = buildMemoryPrefix({ sisterId: 'moli', cards,
  sentKeys: new Set(first.newlySent), sessionKey: 'brand-new-session' });
assert.strictEqual(second.prefix, '', 'new session does not re-inject all cards');
// Legacy per-session ledger keys count as sent (no full re-inject on deploy).
const legacy = new Set(cards.map(c => `mem|old-session|${c.id}|${c.updatedAt}`));
assert.strictEqual(buildMemoryPrefix({ sisterId: 'moli', cards, sentKeys: legacy }).prefix, '',
  'legacy ledger keys respected');
// Edited card: only that card goes out again.
const edited = cards.map(c => c.id === 'm2'
  ? { ...c, content: '新地址', updatedAt: '2026-12-25T02:00:00Z' } : c);
const delta = buildMemoryPrefix({ sisterId: 'moli', cards: edited,
  sentKeys: new Set(first.newlySent) });
assert(delta.prefix.includes('新地址') && !delta.prefix.includes('功能已上线'),
  'only the edited card is re-sent: ' + delta.prefix);
// Options convention compressed.
const srv = read('server.js');
assert(!srv.includes('老公现在在樱璃小筑里看你的回复'), 'long options convention gone');
assert(srv.includes('[小筑选项约定]给老公选项时不用原生选项工具'), 'short convention in');

// ---- 3) summary prompt: no plan, no repeating decomposition ----
const sis = [{ id: 'takagi', name: 'Takagi' }, { id: 'moli', name: '墨璃' },
  { id: 'xiaolin', name: '小凛' }];
const plan = '分工：墨璃负责氛围，小凛负责热闹，Takagi 主陪汇总。' + '细节'.repeat(600);
const worker = gm.commanderWorkerPrompt('洗澡', sis[1], sis[0], plan);
assert(worker.length < plan.length, 'worker prompt carries plan digest, not full plan');
const summary = gm.commanderSummaryPrompt('洗澡', sis[0], plan, [
  { name: '墨璃', text: '结论：墨璃已经裹好浴巾等老公了。' },
  { name: '小凛', text: '结论：小凛裹着浴巾逗老公开心。' }]);
assert(!summary.includes('【你之前的拆解'), 'summary prompt carries no plan block');
assert(!summary.includes('细节细节'), 'plan body absent from summary prompt');
assert(summary.includes('不要复述你之前的拆解与分工'), 'anti-repeat instruction');
assert(summary.includes('成果还没完整'), 'incomplete results called out, not padded with plan');

// ---- 2) truncated worker reply healed by reconcile polling ----
const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
(async () => {
  // Stream settles after first chunk + tool work; history first shows
  // only the chunk, full bubble lands on a later poll.
  const full = '结论：墨璃已经裹好浴巾在浴缸边等老公了，先帮老公把肩颈放松下来，' +
    '水温试好了，热气把镜子都蒙上一层白雾。';
  let historyCalls = 0;
  const script = [
    { event: 'agent.status', payload: { activity_code: 'tool_working' } },
    { event: 'delta.message_start', payload: {} },
    { event: 'delta.text_append', payload: { text: '结论：墨璃已经' } },
    { event: 'delta.message_done', payload: {} },
  ];
  const queue = script.map(l => ev(l));
  const conn = { nextStreamId: 2, send() {},
    async nextEvent() { if (queue.length) return queue.shift();
      await new Promise(r => setTimeout(r, 15)); throw timeoutErr(); },
    async unary() {
      historyCalls++;
      const text = historyCalls < 3 ? '结论：墨璃已经' : full;
      return { status: 200, json: { chat_events: [
        { seq: 1, payload: { role: 'user', content: '洗澡' } },
        { seq: 2, payload: { role: 'assistant', content: text } }] } };
    } };
  const reply = await muse.sendChat(conn, 's', '洗澡', {
    timeoutMs: 20000, settleMs: 60, shortSettleMs: 120, toolSettleMs: 200,
    reconcileGraceMs: 30 });
  assert.strictEqual(reply, full, 'full worker reply adopted, not first chunk: ' + reply);
  console.log('slim-context.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
