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
const GROUP_REPLY_RULE = '你现在在 Sakura 群聊里，直接在群聊里回复老公和姐妹们；不要说去主聊天/单聊安排或回复，不要把成果挪到别处。';
const head = text => `【Sakura群聊】老公在群聊里说：\n${String(text || '').trim() || '（发了附件，见附件）'}\n\n${GROUP_REPLY_RULE}`;
const FULL_TEXT_ESCAPE = '以上是姐妹回答的结论+要点摘录，全文在小筑群聊里；' +
  '若摘录不足以判断，明确说需要哪位姐妹补发全文，不要凭摘录臆测细节。';
const CONCLUSION_FIRST = '回复第一行先写「结论：…」概括你的核心结论/成果，要点用列表行，方便汇总摘录。';

// 规则提取摘要：优先「结论：」段（可不在开头），否则首段；再带要点行
// （列表行或 要点/风险/下一步 等标签行）。短回答原样返回不丢信息。
const CONCLUSION_RE = /^\s*(?:#{1,6}\s*)?(?:[-*•]\s*)?\*{0,2}(?:结论|总结|推荐|最终方案|成果)\*{0,2}\s*[:：]/;
const KEYPOINT_RE = /^\s*(?:[-*•]|\d+[.、)])\s+\S|^\s*\*{0,2}(?:要点|风险|注意|下一步|建议|分工|验收|缺口)\*{0,2}\s*[:：]/;
const SISTER_NAMES = ['Takagi', '墨璃', '小凛', '凌霜', '溟月'];
// Commander plan digest for one worker: keep HER assignment section
// (heading/list lines naming her + continuations), not a generic
// conclusion+first-6-keypoints cut that could drop her task entirely.
function extractPlanForSister(plan, sisterName, maxChars = 800) {
  const raw = String(plan || '').trim();
  if (!raw || !sisterName) return extractDigest(raw, maxChars);
  const lines = raw.split(/\r?\n/);
  const others = SISTER_NAMES.filter(n => n !== sisterName);
  const mentions = (line, name) => line.includes(name);
  const picked = [];
  const used = new Set();
  const pick = i => { if (!used.has(i) && lines[i].trim()) { used.add(i); picked.push(lines[i].trim()); } };
  // Overall goal/conclusion line first (context), if it is not someone
  // else's assignment.
  const ci = lines.findIndex(l => CONCLUSION_RE.test(l) && !others.some(n => mentions(l, n)));
  if (ci >= 0) pick(ci);
  for (let i = 0; i < lines.length; i++) {
    if (!mentions(lines[i], sisterName)) continue;
    // A line naming several sisters (one-line 分工）: keep only her segment.
    if (others.some(n => mentions(lines[i], n)) && /[；;]/.test(lines[i])) {
      const seg = lines[i].split(/[；;]/).find(x => x.includes(sisterName));
      if (seg && !used.has(i)) { used.add(i); picked.push(seg.trim()); }
      continue;
    }
    pick(i);
    // Continuation lines under her heading/list item, until a blank
    // line, a heading, or another sister's assignment.
    for (let j = i + 1, extra = 0; j < lines.length && extra < 6; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#{1,6}\s/.test(l)) break;
      if (others.some(n => mentions(l, n)) && !mentions(l, sisterName)) break;
      if (KEYPOINT_RE.test(l) && !/^\s{2,}/.test(l) && !mentions(l, sisterName)) break;
      pick(j); extra++;
    }
  }
  if (picked.length > (ci >= 0 ? 1 : 0)) {
    let digest = picked.join('\n');
    if (raw.length <= maxChars) return digest;
    const marker = '\n…（已摘录你的分工，全文见群聊）';
    if (digest.length + marker.length > maxChars)
      digest = digest.slice(0, Math.max(0, maxChars - marker.length));
    return digest + marker;
  }
  // No sister-named section: fall through to the generic digest, which
  // now retains every list line so no executor's task is dropped.
  return extractDigest(raw, maxChars);
}
function extractDigest(text, maxChars = 900, opts = {}) {
  const raw = String(text || '').trim();
  if (opts.forSister) return extractPlanForSister(raw, opts.forSister, maxChars);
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
  // Retain EVERY list/keypoint line (commander 分工 must not lose the
  // last executor): when there are many, shrink each line's cap to fit
  // the budget instead of dropping whole lines.
  const keyIdx = lines.map((l, i) => i)
    .filter(i => !used.has(i) && KEYPOINT_RE.test(lines[i]));
  const marker = '\n…（已摘录结论与要点，全文见群聊）';
  if (keyIdx.length) {
    const headLen = parts.join('\n').length;
    const room = Math.max(0, maxChars - marker.length - headLen - keyIdx.length);
    const perLine = keyIdx.length <= 6 ? 180
      : Math.max(24, Math.min(180, Math.floor(room / keyIdx.length)));
    for (const i of keyIdx) take(i, perLine);
  }
  let digest = parts.join('\n');
  if (digest.length + marker.length > maxChars) {
    // Trim the head part, never the tail list lines.
    const overflow = digest.length + marker.length - maxChars;
    const firstNl = digest.indexOf('\n');
    if (firstNl > overflow) digest = digest.slice(0, firstNl - overflow) + '…' + digest.slice(firstNl);
    else digest = digest.slice(0, Math.max(0, maxChars - marker.length));
  }
  return digest + marker;
}

// ---- parallel (@all / 无点名): 直发原话，不套接力/圆桌模板 ----
function parallelPrompt(text) {
  // 并行也要带群聊标记：直发原话时姐妹以为在主聊天，会说「主聊天安排」
  // （老公 2026-12-26 截图）。只带标记+规则，不套接力/评审模板。
  return head(text);
}

// ---- relay: 只带上一位的摘要，不带全部前文 ----
function relayPrompt(text, sis, targetSisters, priorReplies) {
  const relayHead = `【Sakura群聊 · 接力聊天】老公在群聊里说：\n${String(text || '').trim() || '（发了附件，见附件）'}\n\n${GROUP_REPLY_RULE}`;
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
  return `${head(text)}\n\n【指挥官 ${lead.name} 的拆解与分工（摘要）】\n${extractPlanForSister(plan, sis.name, 800)}\n\n` +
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

module.exports = { MODES, sanitizeMode, pickLead, extractDigest, extractPlanForSister, parallelPrompt, relayPrompt,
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
  if (a === b) return 1;
  // Summary is a verbatim excerpt of the plan: not a summary.
  if (b.includes(a)) return 0.95;
  // Summary quotes the whole plan but adds substantial own content:
  // similarity is the quoted share, not an automatic repeat verdict
  // (normal citation must not be intercepted).
  if (a.includes(b)) return b.length / a.length;
  const lines = String(summary).split(/\r?\n/).map(l => norm(l).replace(/^[-*•]\s*/, ''))
    .filter(l => l.length >= 8);
  if (lines.length >= 2) {
    const hit = lines.filter(l => b.includes(l)).length;
    if (hit / lines.length >= 0.75) return hit / lines.length;
  }
  const grams = t => { const set = new Set();
    for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2)); return set; };
  const ga = grams(a), gb = grams(b);
  let inter = 0; for (const g of ga) if (gb.has(g)) inter++;
  return ga.size ? inter / ga.size : 0;
}
function guardSummary(summary, plan, results, kind = 'summary') {
  // 0.75: quoting/echoing part of the source while adding own synthesis
  // is normal; only a near-verbatim repeat is intercepted.
  if (summarySimilarity(summary, plan) < 0.75) return { text: summary, replaced: false };
  if (kind === 'relay') {
    // Never paste the previous sister's digest as the fallback: that
    // re-posts her words under this sister's name.
    return { replaced: true, text:
      '结论：接力刚才重复了上一位姐妹的话，已拦截。这位姐妹还没给出自己的回复，老公可以让她再说一次。' };
  }
  const lines = (results || []).map(r => r.incomplete || !String(r.text || '').trim()
    ? `- ${r.name}：还没完成（成果未完整返回，不能拿分工凑数）`
    : `- ${r.name}：${extractDigest(r.text, 300).replace(/\n/g, ' ')}`);
  const what = kind === 'review' ? '评审刚才复述了姐妹回答'
    : '汇总刚才复述了拆解分工';
  return { replaced: true, text:
    `结论：${what}，已拦截，改按姐妹实际成果列出。\n` + lines.join('\n') };
}
