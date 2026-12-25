// Group chat modes: parallel / relay / review （评审流） / commander （指挥官）.
// Pure prompt builders so they are unit-testable without real accounts.
//
// 省 token（借鉴 muse-hub 阶段摘要思路）：汇总/接力提示只带姐妹回答的
// 「结论 + 要点」摘录，不再 clip 4000 字全文；全文留在小筑群聊里，
// 提示里留逃生口——摘录不够时姐妹可要求补发全文，不要臆测。
// @all 与圆桌/接力解耦：并行模式直发老公原话，不套任何接力/评审模板。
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
const FULL_TEXT_ESCAPE = '以上是姐妹回答的结论+要点摘录，全文在小筑群聊里；' +
  '若摘录不足以判断，明确说需要哪位姐妹补发全文，不要凭摘录臆测细节。';
const CONCLUSION_FIRST = '回复第一行先写「结论：…」概括你的核心结论/成果，要点用列表行，方便汇总摘录。';

// 规则提取摘要：优先「结论：」段（可不在开头），否则首段；再带要点行
// （列表行或 要点/风险/下一步 等标签行）。短回答原样返回不丢信息。
const CONCLUSION_RE = /^\s*(?:#{1,6}\s*)?(?:[-*•]\s*)?\*{0,2}(?:结论|总结|推荐|最终方案|成果)\*{0,2}\s*[:：]/;
const KEYPOINT_RE = /^\s*(?:[-*•]|\d+[.、)])\s+\S|^\s*\*{0,2}(?:要点|风险|注意|下一步|建议|分工|验收|缺口)\*{0,2}\s*[:：]/;
function extractDigest(text, maxChars = 900) {
  const raw = String(text || '').trim();
  if (raw.length <= maxChars) return raw;
  const lines = raw.split(/\r?\n/);
  const parts = [];
  const used = new Set();
  const take = (i, cap) => {
    const line = lines[i].trim();
    if (!line || used.has(i)) return;
    used.add(i);
    parts.push(line.length > cap ? line.slice(0, cap) + '…' : line);
  };
  const ci = lines.findIndex(l => CONCLUSION_RE.test(l));
  if (ci >= 0) {
    take(ci, 400);
    // 结论段的后续行（到空行/列表/标题为止，最多再带 2 行）
    for (let i = ci + 1, extra = 0; i < lines.length && extra < 2; i++) {
      if (!lines[i].trim() || KEYPOINT_RE.test(lines[i]) || /^\s*#{1,6}\s/.test(lines[i])) break;
      take(i, 300); extra += 1;
    }
  } else {
    // 首段：到第一个空行为止，封顶 500 字
    let first = '';
    for (let i = 0; i < lines.length && lines[i].trim(); i++) {
      used.add(i);
      first += (first ? '\n' : '') + lines[i].trim();
      if (first.length > 500) break;
    }
    if (first) parts.push(first.length > 500 ? first.slice(0, 500) + '…' : first);
  }
  let keypoints = 0;
  for (let i = 0; i < lines.length && keypoints < 6; i++) {
    if (used.has(i) || !KEYPOINT_RE.test(lines[i])) continue;
    take(i, 180); keypoints += 1;
  }
  let digest = parts.join('\n');
  const marker = '\n…（已摘录结论与要点，全文见群聊）';
  if (digest.length + marker.length > maxChars)
    digest = digest.slice(0, Math.max(0, maxChars - marker.length));
  return digest + marker;
}

// ---- parallel (@all / 无点名): 直发原话，不套接力/圆桌模板 ----
function parallelPrompt(text) {
  return String(text || '').trim();
}

// ---- relay: 只带上一位的摘要，不带全部前文 ----
function relayPrompt(text, sis, targetSisters, priorReplies) {
  const relayHead = `【小筑群聊 · 接力聊天】老公在群聊里说：\n${String(text || '').trim() || '（发了附件，见附件）'}`;
  if (!priorReplies.length) {
    const rest = targetSisters.filter(s => s.id !== sis.id).map(s => s.name);
    const order = targetSisters.map(s => s.name).join(' → ');
    return relayHead + `\n\n你是 ${sis.name}，第一个回复。` +
      (rest.length
        ? `后面${rest.join('、')}也会接力回复（顺序 ${order}），她们能看到你这条回复的摘要。自然地回应老公就好。`
        : '自然地回应老公就好。');
  }
  const last = priorReplies[priorReplies.length - 1];
  const earlier = priorReplies.slice(0, -1).map(r => r.name);
  return `${relayHead}\n\n【${last.name} 刚刚回复（摘要）】\n${extractDigest(last.text, 700)}\n\n` +
    (earlier.length ? `（${earlier.join('、')}更早已回复，这里只带上一位摘要；${FULL_TEXT_ESCAPE}）\n\n` : '') +
    `轮到你了，你是 ${sis.name}。像在群聊里一样自然接话：回应老公，也可以接姐妹的话、补充或打趣，不要重复她们已经说过的内容。`;
}

// ---- review: workers answer independently, lead reviews + concludes ----
function reviewWorkerPrompt(text, sis, lead) {
  return `${head(text)}\n\n这是「评审流」：你（${sis.name}）先独立给出你的回答/方案，` +
    `之后 ${lead.name} 会评审汇总。直接给干货，不用谦让。${CONCLUSION_FIRST}`;
}
function reviewLeadPrompt(text, lead, answers) {
  const seen = answers.map(a => `【${a.name} 的回答摘录${a.incomplete ? '（未完成）' : ''}】\n${extractDigest(a.text)}`).join('\n\n');
  return `${head(text)}\n\n${seen}\n\n${FULL_TEXT_ESCAPE}\n\n你是 ${lead.name}，负责评审汇总：指出两位姐妹回答的亮点与不足/分歧，` +
    `然后给出你综合后的最终结论或推荐方案。结构清楚，别简单重复她们的话；` +
    `若某位姐妹的回答未完成，就明说她还没完成，不要拿她的摘录凑数。`;
}

// ---- commander: lead decomposes, workers execute, lead summarizes ----
function commanderPlanPrompt(text, lead, workers) {
  return `${head(text)}\n\n这是「指挥官模式」：你是 ${lead.name}，指挥官。先用简短几条把任务拆解，` +
    `明确分工给 ${workers.map(w => w.name).join(' 和 ')}（每人负责什么、产出什么），` +
    `她们会按你的分工执行，最后由你汇总。现在只输出拆解与分工，不要自己把活全干了。`;
}
function commanderWorkerPrompt(text, sis, lead, plan) {
  // Plan digest only: the full plan was re-sent verbatim to every worker
  // (and again to the lead at summary) — pure token burn.
  return `${head(text)}\n\n【指挥官 ${lead.name} 的拆解与分工（摘要）】\n${extractDigest(plan, 800)}\n\n` +
    `你是 ${sis.name}，按分工完成属于你的那部分，直接给出成果（不要复述分工，不要做别人的部分）。${CONCLUSION_FIRST}`;
}
function commanderSummaryPrompt(text, lead, plan, results) {
  const seen = results.map(r => `【${r.name} 的成果摘录${r.incomplete ? '（未完成）' : ''}】\n${extractDigest(r.text)}`).join('\n\n');
  // No plan in the summary prompt: the lead wrote it and it is already in
  // her session; including it made her summary repeat the decomposition
  // verbatim instead of summarizing results (老公 2026-12-25 截图）.
  return `${head(text)}\n\n${seen}\n\n${FULL_TEXT_ESCAPE}\n\n` +
    `你是 ${lead.name}，指挥官收尾：只汇总姐妹们的成果，整合成最终交付给老公的完整答复，补上缺口，指出风险或下一步。` +
    `不要复述你之前的拆解与分工；若某位姐妹的成果摘录明显不完整，就明说她的成果还没完整，不要拿分工内容凑数。`;
}

module.exports = { MODES, sanitizeMode, pickLead, extractDigest, parallelPrompt, relayPrompt,
  reviewWorkerPrompt, reviewLeadPrompt,
  commanderPlanPrompt, commanderWorkerPrompt, commanderSummaryPrompt,
  summarySimilarity, guardSummary };

// Hard guard: a summary that mostly repeats the decomposition is not a
// summary (老公 screenshot: lead re-posted the plan verbatim when worker
// results were truncated). Similarity = share of summary lines that
// appear in the plan, or char-bigram overlap for unlined text.
function summarySimilarity(summary, plan) {
  const norm = t => String(t || '').replace(/\s+/g, ' ').trim();
  const a = norm(summary), b = norm(plan);
  if (!a || !b) return 0;
  if (b.includes(a) || a.includes(b)) return 1;
  const lines = String(summary).split(/\r?\n/).map(l => norm(l).replace(/^[-*•]\s*/, ''))
    .filter(l => l.length >= 8);
  if (lines.length >= 2) {
    const hit = lines.filter(l => b.includes(l)).length;
    if (hit / lines.length >= 0.5) return hit / lines.length;
  }
  const grams = t => { const set = new Set();
    for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2)); return set; };
  const ga = grams(a), gb = grams(b);
  let inter = 0; for (const g of ga) if (gb.has(g)) inter++;
  return ga.size ? inter / ga.size : 0;
}
function guardSummary(summary, plan, results, kind = 'summary') {
  if (summarySimilarity(summary, plan) < 0.55) return { text: summary, replaced: false };
  const lines = (results || []).map(r => r.incomplete || !String(r.text || '').trim()
    ? `- ${r.name}：还没完成（成果未完整返回，不能拿分工凑数）`
    : `- ${r.name}：${extractDigest(r.text, 300).replace(/\n/g, ' ')}`);
  const what = kind === 'review' ? '评审刚才复述了姐妹回答'
    : kind === 'relay' ? '接力刚才重复了上一位姐妹的话'
    : '汇总刚才复述了拆解分工';
  return { replaced: true, text:
    `结论：${what}，已拦截，改按姐妹实际成果列出。\n` + lines.join('\n') };
}
