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

class MemoryStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'memory-cards.json');
    this.dataDir = dataDir;
    this.cards = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(parsed.cards)) this.cards = parsed.cards;
    } catch {}
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ cards: this.cards }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  list() {
    return [...this.cards].sort((a, b) =>
      CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) ||
      b.updatedAt.localeCompare(a.updatedAt));
  }
  get(id) { return this.cards.find(c => c.id === id) || null; }
  create({ category, title, content, source, injectFor } = {}) {
    const now = new Date().toISOString();
    const card = { id: crypto.randomUUID(),
      category: CATEGORIES.includes(category) ? category : '其他',
      title: cleanTitle(title, content), content: String(content ?? '').trim().slice(0, MAX_CONTENT),
      source: String(source ?? '').slice(0, 60),
      injectFor: cleanIds(injectFor, SISTER_IDS), synced: {},
      createdAt: now, updatedAt: now };
    if (!card.content) throw new Error('记忆内容为空');
    this.cards.push(card); this.save(); return card;
  }
  update(id, patch = {}) {
    const card = this.get(id);
    if (!card) return null;
    if (patch.category !== undefined && CATEGORIES.includes(patch.category)) card.category = patch.category;
    if (patch.title !== undefined) card.title = cleanTitle(patch.title, card.content);
    if (patch.content !== undefined) {
      card.content = String(patch.content).trim().slice(0, MAX_CONTENT);
      card.synced = {}; // content changed: sisters have the old version
    }
    if (patch.injectFor !== undefined) card.injectFor = cleanIds(patch.injectFor, []);
    card.updatedAt = new Date().toISOString(); this.save(); return card;
  }
  delete(id) {
    const before = this.cards.length;
    this.cards = this.cards.filter(c => c.id !== id);
    if (this.cards.length !== before) this.save();
    return this.cards.length !== before;
  }
  markSynced(ids, sisterId) {
    const now = new Date().toISOString();
    for (const id of ids) { const c = this.get(id); if (c) c.synced[sisterId] = now; }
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

// Prefix injected into a new chat for cards enabled for this sister and not
// yet sent in this session (caller tracks sentKeys, like shared skills).
function buildMemoryPrefix({ sisterId, cards = [], sentKeys = new Set(), sessionKey = '' }) {
  const parts = []; const newlySent = [];
  for (const card of cards) {
    if (!card.injectFor?.includes(sisterId)) continue;
    const key = `mem|${sessionKey}|${card.id}|${card.updatedAt}`;
    if (sentKeys.has(key)) continue;
    newlySent.push(key);
    parts.push(`- [${card.category}] ${card.title}：${card.content}`);
  }
  if (!parts.length) return { prefix: '', newlySent };
  return { prefix: `[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n${parts.join('\n')}\n[/共享记忆]\n\n`,
    newlySent };
}

function memorySyncText(cards) {
  const body = cards.map(c => `- [${c.category}] ${c.title}：${c.content}`).join('\n');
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
  memorySyncText, harvestPrompt, CATEGORIES, SISTER_IDS };
