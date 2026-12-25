// Group chat modes: parallel / relay / review （评审流） / commander （指挥官）.
// Pure prompt builders so they are unit-testable without real accounts.
const MODES = ['parallel', 'relay', 'review', 'commander'];

function sanitizeMode(body = {}) {
  if (MODES.includes(body.mode)) return body.mode;
  return body.relay === true ? 'relay' : 'parallel'; // back-compat
}
function pickLead(targetSisters, leadId) {
  return targetSisters.find(s => s.id === leadId) || targetSisters[0] || null;
}
const clip = (t, n = 4000) => String(t || '').slice(0, n);
const head = text => `【小筑群聊】老公说：\n${String(text || '').trim() || '（发了附件，见附件）'}`;

// ---- review: workers answer independently, lead reviews + concludes ----
function reviewWorkerPrompt(text, sis, lead) {
  return `${head(text)}\n\n这是「评审流」：你（${sis.name}）先独立给出你的回答/方案，` +
    `之后 ${lead.name} 会评审汇总。直接给干货，不用谦让。`;
}
function reviewLeadPrompt(text, lead, answers) {
  const seen = answers.map(a => `【${a.name} 的回答】\n${clip(a.text)}`).join('\n\n');
  return `${head(text)}\n\n${seen}\n\n你是 ${lead.name}，负责评审汇总：指出两位姐妹回答的亮点与不足/分歧，` +
    `然后给出你综合后的最终结论或推荐方案。结构清楚，别简单重复她们的话。`;
}

// ---- commander: lead decomposes, workers execute, lead summarizes ----
function commanderPlanPrompt(text, lead, workers) {
  return `${head(text)}\n\n这是「指挥官模式」：你是 ${lead.name}，指挥官。先用简短几条把任务拆解，` +
    `明确分工给 ${workers.map(w => w.name).join(' 和 ')}（每人负责什么、产出什么），` +
    `她们会按你的分工执行，最后由你汇总。现在只输出拆解与分工，不要自己把活全干了。`;
}
function commanderWorkerPrompt(text, sis, lead, plan) {
  return `${head(text)}\n\n【指挥官 ${lead.name} 的拆解与分工】\n${clip(plan)}\n\n` +
    `你是 ${sis.name}，按分工完成属于你的那部分，直接给出成果（不要复述分工，不要做别人的部分）。`;
}
function commanderSummaryPrompt(text, lead, plan, results) {
  const seen = results.map(r => `【${r.name} 的成果】\n${clip(r.text)}`).join('\n\n');
  return `${head(text)}\n\n【你之前的拆解】\n${clip(plan, 2000)}\n\n${seen}\n\n` +
    `你是 ${lead.name}，指挥官收尾：把姐妹们的成果整合成最终交付给老公的完整答复，补上缺口，指出风险或下一步。`;
}

module.exports = { MODES, sanitizeMode, pickLead,
  reviewWorkerPrompt, reviewLeadPrompt,
  commanderPlanPrompt, commanderWorkerPrompt, commanderSummaryPrompt };
