// 群聊提示瘦身：汇总只带结论+要点摘录、接力只带上一位摘要、@all 与接力解耦。
const assert = require('assert');
const gm = require('../lib/groupmodes');
const mention = require('../public/mention');

const sis = [{ id: 'takagi', name: 'Takagi' }, { id: 'moli', name: '墨璃' }, { id: 'xiaolin', name: '小凛' }];
const filler = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}填充行${i}：这段细节不该进汇总提示。`).join('\n');

// --- extractDigest ---
assert.strictEqual(gm.extractDigest('短回答原样保留'), '短回答原样保留', 'short text unchanged');
{
  // 结论在长文末尾也要被捞出来，填充细节被丢掉
  const long = filler('甲', 120) + '\n结论：采用方案二，先修同步再谈新功能。\n- 要点一：额度省一半\n- 风险：摘录可能丢细节';
  const d = gm.extractDigest(long);
  assert(d.includes('结论：采用方案二'), 'conclusion kept even at the end');
  assert(d.includes('要点一') && d.includes('风险'), 'keypoints kept');
  assert(!d.includes('甲填充行60'), 'filler dropped');
  assert(d.length <= 900, `digest capped: ${d.length}`);
}
{
  // 没有「结论：」时用首段 + 要点行
  const long = '首段观点：先把消息重复治好。\n\n' + filler('乙', 120) + '\n- 下一步：跑真机验收\n1. 验收标准：不再三连发';
  const d = gm.extractDigest(long);
  assert(d.includes('首段观点'), 'first paragraph kept');
  assert(d.includes('下一步') && d.includes('验收标准'), 'keypoint lines kept');
  assert(!d.includes('乙填充行60'), 'middle filler dropped');
  assert(d.length <= 900);
}
{
  // 一整段无换行的长文也要封顶
  const d = gm.extractDigest('长'.repeat(5000));
  assert(d.length <= 900, `single-paragraph capped: ${d.length}`);
}

// --- 评审/指挥官汇总提示显著变短且结论保留 + 逃生口 ---
{
  const answers = [
    { name: '墨璃', text: filler('墨', 100) + '\n结论：墨璃选方案二。\n- 理由：改动最小' },
    { name: '小凛', text: filler('凛', 100) + '\n结论：小凛选方案一。\n- 理由：体验最好' },
  ];
  const prompt = gm.reviewLeadPrompt('选哪个方案？', sis[0], answers);
  const oldWay = answers.reduce((n, a) => n + Math.min(a.text.length, 4000), 0);
  assert(prompt.includes('墨璃选方案二') && prompt.includes('小凛选方案一'), 'both conclusions kept');
  assert(!prompt.includes('墨填充行50') && !prompt.includes('凛填充行50'), 'full text not stuffed');
  assert(prompt.length < oldWay * 0.4, `review prompt slimmed: ${prompt.length} vs old ~${oldWay}`);
  assert(prompt.includes('补发全文'), 'escape hatch present');
}
{
  const results = [
    { name: '墨璃', text: filler('墨', 100) + '\n结论：防环已落地。\n- 测试全绿' },
    { name: '小凛', text: filler('凛', 100) + '\n结论：CI 已落地。' },
  ];
  const prompt = gm.commanderSummaryPrompt('完善小筑', sis[0], filler('计划', 60), results);
  assert(prompt.includes('防环已落地') && prompt.includes('CI 已落地'), 'results conclusions kept');
  assert(!prompt.includes('计划填充行30'), 'plan digested too');
  assert(prompt.length < 3000, `commander summary slimmed: ${prompt.length}`);
  assert(prompt.includes('补发全文'), 'escape hatch present');
}
// 执行者被要求结论首行，方便下次摘录
assert(gm.reviewWorkerPrompt('q', sis[1], sis[0]).includes('结论：'));
assert(gm.commanderWorkerPrompt('q', sis[1], sis[0], '分工').includes('结论：'));

// --- 接力只带上一位摘要 ---
{
  const first = gm.relayPrompt('今晚吃什么', sis[0], sis, []);
  assert(first.includes('第一个回复'));
  const third = gm.relayPrompt('今晚吃什么', sis[2], sis, [
    { name: 'Takagi', text: '结论：吃水饺。' + filler('姐', 80) },
    { name: '墨璃', text: '结论：水饺配醋，再加凉拌黄瓜。' + filler('墨', 80) },
  ]);
  assert(third.includes('水饺配醋'), 'last sister digest kept');
  assert(!third.includes('结论：吃水饺'), 'earlier sister full text not carried');
  assert(!third.includes('墨填充行40'), 'last sister digested, not full');
  assert(third.includes('补发全文'), 'escape hatch present');
  assert(third.length < 1500, `relay prompt slimmed: ${third.length}`);
}

// --- @all 与圆桌/接力解耦：并行直发原话，不套模板 ---
{
  assert.strictEqual(mention.parseMentions('@所有人 开会啦').targets, null, '@all = everyone');
  assert.strictEqual(gm.sanitizeMode({}), 'parallel', 'default mode is parallel');
  const prompt = gm.parallelPrompt('  @所有人 开会啦  ');
  assert(prompt.includes('@所有人 开会啦'), 'parallel carries the human text');
  assert(prompt.includes('Sakura群聊') && prompt.includes('直接在群聊里回复'),
    'parallel tells sisters to reply in the group, not main chat');
  for (const marker of ['接力', '评审', '指挥官', '轮到你了'])
    assert(!prompt.includes(marker), `parallel prompt has no ${marker} template`);
}

console.log('groupmodes.test.js OK');
