// 记忆同步中心: structured memory cards shared across the three sisters.
// Honest boundary: a sister's native long-term memory lives in her own
// Muse account and cannot be written directly. Sync = (1) send her a
// "please remember this" message, (2) auto-inject cards into new chats.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin'];
const CATEGORIES = ['偏好', '事实', '约定', '项目', '其他'];
const MAX_CONTENT = 20000;
// 气泡钉选: a message pinned as decision/fact/open_question lives in the
// same card store (kind/trust/pinnedFrom + superseded_by version chain),
// so it flows into the memory sync center instead of a second入口.
// Plain cards keep kind 'note'. Editing a pinned card never overwrites:
// revise() mints a new version and marks the old one superseded.
const KINDS = ['note', 'decision', 'fact', 'open_question'];
const PINNED_KINDS = ['decision', 'fact', 'open_question'];
const KIND_LABELS = { note: '记忆', decision: '决定', fact: '事实',
  open_question: '待定问题' };
const KIND_CATEGORY = { decision: '约定', fact: '事实', open_question: '其他' };
const TRUST_LEVELS = ['high', 'medium', 'low'];
const TRUST_LABELS = { high: '高', medium: '中', low: '低' };

class MemoryStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'memory-cards.json');
    this.dataDir = dataDir;
    this.cards = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(parsed.cards)) this.cards = parsed.cards.map(normalizeCard);
    } catch {}
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ cards: this.cards }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  // Superseded versions stay queryable but never inject/sync/classify:
  // default list is active cards only.
  list({ includeSuperseded = false } = {}) {
    return this.cards
      .filter(c => includeSuperseded || !c.superseded_by)
      .sort((a, b) =>
        CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) ||
        String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  get(id) { return this.cards.find(c => c.id === id) || null; }
  create({ category, title, content, source, injectFor,
    kind, trust, pinnedFrom, supersedes, version } = {}) {
    const now = new Date().toISOString();
    const cleanKind = KINDS.includes(kind) ? kind : 'note';
    const card = { id: crypto.randomUUID(),
      category: CATEGORIES.includes(category) ? category
        : (KIND_CATEGORY[cleanKind] || '其他'),
      title: cleanTitle(title, content), content: String(content ?? '').trim().slice(0, MAX_CONTENT),
      source: String(source ?? '').slice(0, 60),
      injectFor: cleanIds(injectFor, SISTER_IDS), synced: {},
      kind: cleanKind,
      trust: TRUST_LEVELS.includes(trust) ? trust
        : (PINNED_KINDS.includes(cleanKind) ? 'medium' : null),
      pinnedFrom: cleanPinnedFrom(pinnedFrom),
      supersedes: supersedes || null, superseded_by: null,
      version: Number.isInteger(version) && version > 0 ? version : 1,
      createdAt: now, updatedAt: now };
    if (!card.content) throw new Error('记忆内容为空');
    this.cards.push(card); this.save(); return card;
  }
  // Pin a chat bubble. pinnedFrom carries 来源： message id / channel /
  // speaker / time, kept verbatim (sliced) for later audit.
  pin({ kind, trust, title, content, category, injectFor, pinnedFrom } = {}) {
    if (!PINNED_KINDS.includes(kind)) throw new Error('钉选类型不对');
    const from = cleanPinnedFrom(pinnedFrom);
    const where = from?.channel === 'group' ? '群聊'
      : from?.channel ? '单聊' : '聊天';
    return this.create({ kind, trust, title, content, category, injectFor,
      pinnedFrom: from,
      source: `钉选 · ${where}${from?.speakerName ? ' · ' + from.speakerName : ''}` });
  }
  // Edit a pinned card = new version. The old card stays, marked
  // superseded_by the new id; the new card points back via supersedes.
  // Revising an already-superseded id follows the chain to the latest.
  revise(id, patch = {}) {
    let card = this.get(id);
    if (!card) return null;
    while (card.superseded_by && this.get(card.superseded_by))
      card = this.get(card.superseded_by);
    const next = {
      category: CATEGORIES.includes(patch.category) ? patch.category : card.category,
      title: patch.title !== undefined ? cleanTitle(patch.title, card.content) : card.title,
      content: patch.content !== undefined
        ? String(patch.content).trim().slice(0, MAX_CONTENT) : card.content,
      kind: PINNED_KINDS.includes(patch.kind) ? patch.kind : card.kind,
      trust: TRUST_LEVELS.includes(patch.trust) ? patch.trust : card.trust,
    };
    if (!next.content) throw new Error('记忆内容为空');
    const changed = ['category', 'title', 'content', 'kind', 'trust']
      .some(k => next[k] !== card[k]);
    if (!changed) {
      if (patch.injectFor !== undefined) {
        card.injectFor = cleanIds(patch.injectFor, []);
        card.updatedAt = new Date().toISOString(); this.save();
      }
      return card;
    }
    const fresh = this.create({ ...next, source: card.source,
      pinnedFrom: card.pinnedFrom, supersedes: card.id,
      version: (card.version || 1) + 1,
      injectFor: patch.injectFor !== undefined ? patch.injectFor : card.injectFor });
    card.superseded_by = fresh.id;
    card.updatedAt = new Date().toISOString();
    this.save();
    return fresh;
  }
  // Full version chain for a card, oldest first.
  chain(id) {
    let card = this.get(id);
    if (!card) return [];
    while (card.supersedes && this.get(card.supersedes))
      card = this.get(card.supersedes);
    const out = [card];
    while (card.superseded_by && this.get(card.superseded_by)) {
      card = this.get(card.superseded_by);
      out.push(card);
    }
    return out;
  }
  update(id, patch = {}) {
    const card = this.get(id);
    if (!card) return null;
    // Pinned cards: substantive edits go through the version chain;
    // injectFor toggles alone must not mint a version.
    if (PINNED_KINDS.includes(card.kind) &&
        ['category', 'title', 'content', 'kind', 'trust']
          .some(k => patch[k] !== undefined))
      return this.revise(id, patch);
    if (patch.category !== undefined && CATEGORIES.includes(patch.category)) card.category = patch.category;
    if (patch.title !== undefined) card.title = cleanTitle(patch.title, card.content);
    if (patch.content !== undefined) {
      const next = String(patch.content).trim().slice(0, MAX_CONTENT);
      if (!next) throw new Error('记忆内容为空');
      if (next !== card.content) { card.content = next; card.synced = {}; }
    }
    if (patch.injectFor !== undefined) card.injectFor = cleanIds(patch.injectFor, []);
    card.updatedAt = new Date().toISOString(); this.save(); return card;
  }
  delete(id) {
    const card = this.get(id);
    // A card inside a version chain is history; deleting one link would
    // strand the rest. A lone mistaken pin (no chain) can still go.
    if (card && (card.superseded_by || card.supersedes)) return false;
    const before = this.cards.length;
    this.cards = this.cards.filter(c => c.id !== id);
    if (this.cards.length !== before) this.save();
    return this.cards.length !== before;
  }
  markSynced(ids, sisterId) {
    const now = new Date().toISOString();
    for (const id of ids) { const c = this.get(id); if (c) { c.synced ||= {}; c.synced[sisterId] = now; } }
    this.save();
  }
  importCards(list, source = '粘贴导入') {
    let added = 0;
    for (const item of (list || []).slice(0, 300)) {
      try { this.create({ ...item, source: item.source || source }); added++; } catch {}
    }
    return added;
  }
}
function cleanTitle(v, content) {
  const s = String(v ?? '').trim().slice(0, 80);
  if (s) return s;
  const first = String(content ?? '').trim().split('\n')[0].slice(0, 40);
  return first || '未命名记忆';
}
// Cards written before pinning existed have no kind/trust/chain fields.
function normalizeCard(c) {
  if (!c || typeof c !== 'object') return c;
  return { kind: 'note', trust: null, pinnedFrom: null,
    supersedes: null, superseded_by: null, version: 1, ...c };
}
function cleanPinnedFrom(v) {
  if (!v || typeof v !== 'object') return null;
  const s = (x, n) => String(x ?? '').trim().slice(0, n) || null;
  const out = { messageId: s(v.messageId, 128), channel: s(v.channel, 40),
    sessionId: s(v.sessionId, 128), speaker: s(v.speaker, 40),
    speakerName: s(v.speakerName, 40),
    ts: Number.isFinite(Number(v.ts)) && v.ts != null ? Number(v.ts) : s(v.ts, 40) };
  return Object.values(out).some(x => x != null) ? out : null;
}
function cleanIds(v, fallback) {
  if (!Array.isArray(v)) return [...fallback];
  return [...new Set(v.filter(id => SISTER_IDS.includes(id)))];
}

// Parse pasted text into cards. Understands:
//   ## 偏好 / # 分类 headings, - bullet lines, 【偏好】title：content,
//   blank-line separated paragraphs, "标题：内容" lines.
function parseMemoryText(text) {
  const cards = [];
  let category = '其他';
  const push = (title, content) => {
    content = String(content || '').trim();
    if (content) cards.push({ category, title: title || '', content });
  };
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let buf = [];
  const flush = () => { if (buf.length) { push('', buf.join('\n')); buf = []; } };
  for (const raw of lines) {
    const line = raw.trim();
    const head = /^#{1,3}\s*(.+)$/.exec(line);
    if (head) {
      flush();
      const name = head[1].trim();
      const cat = CATEGORIES.find(c => name.includes(c));
      if (cat && name.length <= 12) { category = cat; continue; }
      buf.push(name); continue;
    }
    const tagged = /^【(偏好|事实|约定|项目|其他)】\s*(.*)$/.exec(line);
    if (tagged) { flush(); category = tagged[1]; if (tagged[2]) buf.push(tagged[2]); continue; }
    const bullet = /^[-*•·]\s+(.+)$/.exec(line) || /^\d+[.、)]\s*(.+)$/.exec(line);
    if (bullet) { flush(); push('', bullet[1]); continue; }
    if (!line) { flush(); continue; }
    buf.push(line);
  }
  flush();
  // "标题：内容" split for nicer titles
  for (const c of cards) {
    if (!c.title) {
      const m = /^([^：:\n]{2,30})[：:]\s*([\s\S]+)$/.exec(c.content);
      if (m && !c.content.includes('\n')) { c.title = m[1].trim(); c.content = m[2].trim(); }
      else c.title = c.content.split('\n')[0].slice(0, 40);
    }
  }
  return cards.filter(c => c.content);
}

// Prefix injected for cards enabled for this sister and not yet sent to
// her. Delta-only per SISTER (not per session): sisters keep long-term
// memory natively, so re-injecting every card into every new session
// burned thousands of tokens per group round (老公 2026-12-25 截图).
// Only a card she has never seen, or one edited since, is sent — once.
// Title is dropped when the content already starts with it (the common
// parsed-card shape duplicated every line), and long cards are capped.
const MEMORY_CARD_CAP = 400;
function buildMemoryPrefix({ sisterId, cards = [], sentKeys = new Set() }) {
  const parts = []; const newlySent = [];
  for (const card of cards) {
    if (card.superseded_by) continue; // old version: history, not context
    if (!card.injectFor?.includes(sisterId)) continue;
    const key = `mem|${card.id}|${card.updatedAt}`;
    // Legacy ledger keys were mem|<session>|<id>|<updatedAt>: a card sent
    // under any old session key counts as sent, so deploying this does
    // not trigger one last full-volume re-injection.
    if (sentKeys.has(key) ||
        [...sentKeys].some(k => k.startsWith('mem|') && k.endsWith(`|${card.id}|${card.updatedAt}`)))
      continue;
    newlySent.push(key);
    let content = String(card.content || '').trim();
    if (content.length > MEMORY_CARD_CAP) content = content.slice(0, MEMORY_CARD_CAP) + '…';
    const title = String(card.title || '').trim();
    const line = !title || content.startsWith(title) ? content : `${title}：${content}`;
    parts.push(`- [${card.category}] ${line}`);
  }
  if (!parts.length) return { prefix: '', newlySent };
  return { prefix: `[共享记忆]\n${parts.join('\n')}\n[/共享记忆]\n\n`, newlySent };
}

// ---- import dedup preview: 新增 / 重复 / 已过期 ----
// Normalized comparison text: drop punctuation/space/case so trivially
// reworded copies of the same memory still match.
function normalizeMemoryText(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s，。、；：！？·…—\-_~～,.!?;:'"“”‘’()（）【】[\]{}<>《》/\\|@#*+=\`]/g, '');
}
function bigrams(s) {
  const out = new Map();
  for (let i = 0; i + 1 < s.length; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}
// Dice coefficient over character bigrams (works well for Chinese text).
function textSimilarity(a, b) {
  const x = normalizeMemoryText(a), y = normalizeMemoryText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 8 && long.includes(short))
    return Math.max(0.85, short.length / long.length);
  if (x.length < 2 || y.length < 2) return 0;
  const gx = bigrams(x), gy = bigrams(y);
  let hit = 0, total = 0;
  for (const [g, n] of gx) { total += n; hit += Math.min(n, gy.get(g) || 0); }
  for (const n of gy.values()) total += n;
  return total ? (2 * hit) / total : 0;
}
const EXPIRED_MARKERS = /已过期|过期了|已失效|失效了|不再适用|不再使用|已取消|取消了|已被替代|被取代|已被取代|superseded|deprecated|作废|已停用|旧规则|旧版规则|不要再用|别再用/i;
// Explicit validity dates in the past: 有效期至/到期/截止 2026-01-01 etc.
function expiredReason(card, now = new Date()) {
  const text = `${card.title || ''} ${card.content || ''}`;
  const m = EXPIRED_MARKERS.exec(text);
  if (m) return `带「${m[0]}」标记，看起来已经过期`;
  const dateM = /(?:有效期至|到期日?|截止(?:日期)?|过期时间)\s*[:：]?\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/.exec(text);
  if (dateM) {
    const until = new Date(Number(dateM[1]), Number(dateM[2]) - 1, Number(dateM[3]), 23, 59, 59);
    if (!isNaN(until) && until < now) return `有效期到 ${dateM[1]}-${dateM[2]}-${dateM[3]}，已经过了`;
  }
  return null;
}
// Preview-only flagging (user can re-check a row), so bias toward
// catching reworded duplicates over avoiding false positives.
const DUPLICATE_THRESHOLD = 0.6;
// Classify parsed import candidates against existing cards (and against
// earlier candidates in the same batch). Returns annotated copies:
// {category,title,content,status:'new'|'duplicate'|'expired',reason,
//  duplicateOf:{id,title,similarity}|null, selected:boolean}
function cardText(c) {
  // Parsed rows often carry title === content (or a prefix of it);
  // counting it twice would halve the similarity.
  const title = normalizeMemoryText(c.title || '');
  const content = normalizeMemoryText(c.content || '');
  return title && !content.includes(title) ? `${c.title} ${c.content}` : (c.content || '');
}
function classifyImport(parsed, existing = [], { now = new Date() } = {}) {
  const pool = (existing || []).map(c => ({ id: c.id || null, title: c.title || '',
    text: cardText(c), content: c.content || '' }));
  return (parsed || []).map((card, index) => {
    const text = cardText(card);
    let best = null;
    for (const other of pool) {
      const sim = Math.max(textSimilarity(text, other.text),
        textSimilarity(card.content || '', other.content));
      if (!best || sim > best.similarity) best = { ...other, similarity: sim };
    }
    const expired = expiredReason(card, now);
    let status = 'new', reason = '新记忆，可以导入', duplicateOf = null;
    if (best && best.similarity >= DUPLICATE_THRESHOLD) {
      status = 'duplicate';
      duplicateOf = { id: best.id, title: best.title,
        similarity: Math.round(best.similarity * 100) / 100 };
      reason = best.id
        ? `与已有卡片「${best.title}」重复（相似度 ${Math.round(best.similarity * 100)}%）`
        : `与本批第 ${best.batchIndex + 1} 条重复（相似度 ${Math.round(best.similarity * 100)}%）`;
    } else if (expired) {
      status = 'expired'; reason = expired;
    }
    // Later rows in the same paste can duplicate this one.
    pool.push({ id: null, batchIndex: index, title: card.title || '',
      text, content: card.content || '' });
    return { category: card.category || '其他', title: card.title || '',
      content: card.content || '', status, reason, duplicateOf,
      selected: status === 'new' };
  });
}

function memorySyncText(cards) {
  const body = cards.filter(c => !c.superseded_by).map(c =>
    `- [${c.category}${PINNED_KINDS.includes(c.kind) ? '·' + KIND_LABELS[c.kind] : ''}] ${c.title}：${c.content}`).join('\n');
  return `老公让我把下面这些共享记忆同步给你，请记进你的长期记忆，以后跟老公聊天时自然用上（不用逐条复述）。记好后简单回复确认即可。\n\n${body}`;
}

// Ask a sister to dump what she remembers, in a parseable format.
function harvestPrompt() {
  return '老公想把你记住的关于他的事情同步给墨璃和小凛。请把你长期记忆里关于老公的重要信息整理成清单输出，' +
    '只输出清单本身，不要寒暄。格式：先用「## 偏好」「## 事实」「## 约定」「## 项目」分段（没有的段落跳过），' +
    '每条一行、以「- 」开头，一条只写一件事，写清具体内容（称呼、习惯、目标、项目进展、约定等）。' +
    '不要写你不确定的事，不要写密码、密钥、Cookie 之类敏感信息。';
}

module.exports = { MemoryStore, parseMemoryText, buildMemoryPrefix,
  memorySyncText, harvestPrompt, CATEGORIES, SISTER_IDS,
  KINDS, PINNED_KINDS, KIND_LABELS, TRUST_LEVELS, TRUST_LABELS,
  normalizeMemoryText, textSimilarity, expiredReason, classifyImport,
  DUPLICATE_THRESHOLD };
