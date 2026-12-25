// Shared notebook + shared skills store (server-side JSON, atomic-ish writes).
// NOTE: each Muse's native memory/skills live in her own account and cannot be
// merged directly; this store is shared context injected into outgoing
// messages plus "remember this" sync requests. See README.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const MAX_NOTE_CHARS = 100000;
const MAX_SKILL_CHARS = 50000;

class SharedStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'shared.json');
    this.dataDir = dataDir;
    this.data = { notes: [], skills: [] };
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            (parsed.notes !== undefined && !Array.isArray(parsed.notes)) ||
            (parsed.skills !== undefined && !Array.isArray(parsed.skills)))
          throw new Error('bad shape');
        const dedupe = list => { const seen = new Set();
          return list.filter(x => x && !seen.has(x.id) && seen.add(x.id)); };
        this.data.notes = dedupe((parsed.notes || []).map(normalizeNote));
        this.data.skills = dedupe((parsed.skills || []).map(normalizeSkill));
      } catch { quarantineFile(this.file); this.data = { notes: [], skills: [] }; }
    }
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  // ---- notes ----
  listNotes() { return [...this.data.notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  getNote(id) { return this.data.notes.find(n => n.id === id) || null; }
  createNote({ title, content, tags } = {}) {
    const now = new Date().toISOString();
    const note = { id: crypto.randomUUID(), title: cleanTitle(title, '未命名笔记'),
      content: cleanContent(content, MAX_NOTE_CHARS), tags: cleanTags(tags),
      createdAt: now, updatedAt: now };
    this.data.notes.push(note); this.save(); return note;
  }
  updateNote(id, patch = {}) {
    const note = this.getNote(id);
    if (!note) return null;
    if (patch.title !== undefined) note.title = cleanTitle(patch.title, note.title);
    if (patch.content !== undefined) note.content = cleanContent(patch.content, MAX_NOTE_CHARS);
    if (patch.tags !== undefined) note.tags = cleanTags(patch.tags);
    note.updatedAt = new Date().toISOString(); this.save(); return note;
  }
  deleteNote(id) {
    const before = this.data.notes.length;
    this.data.notes = this.data.notes.filter(n => n.id !== id);
    if (this.data.notes.length !== before) this.save();
    return this.data.notes.length !== before;
  }
  // ---- skills ----
  listSkills() { return [...this.data.skills].sort((a, b) => a.createdAt.localeCompare(b.createdAt)); }
  getSkill(id) { return this.data.skills.find(s => s.id === id) || null; }
  createSkill({ name, content, enabledFor } = {}) {
    const now = new Date().toISOString();
    const skill = { id: crypto.randomUUID(), name: cleanTitle(name, '未命名技能'),
      content: cleanContent(content, MAX_SKILL_CHARS), enabledFor: cleanEnabled(enabledFor),
      createdAt: now, updatedAt: now };
    this.data.skills.push(skill); this.save(); return skill;
  }
  updateSkill(id, patch = {}) {
    const skill = this.getSkill(id);
    if (!skill) return null;
    if (patch.name !== undefined) skill.name = cleanTitle(patch.name, skill.name);
    if (patch.content !== undefined) skill.content = cleanContent(patch.content, MAX_SKILL_CHARS);
    if (patch.enabledFor !== undefined) skill.enabledFor = cleanEnabled(patch.enabledFor);
    skill.updatedAt = new Date().toISOString(); this.save(); return skill;
  }
  deleteSkill(id) {
    const before = this.data.skills.length;
    this.data.skills = this.data.skills.filter(s => s.id !== id);
    if (this.data.skills.length !== before) this.save();
    return this.data.skills.length !== before;
  }
  // ---- export / import ----
  exportJson() {
    return { app: 'sisters-web', version: 1, exportedAt: new Date().toISOString(),
      notes: this.data.notes, skills: this.data.skills };
  }
  exportMarkdown() {
    const parts = ['# 三姐妹共享知识库', '', `导出时间：${new Date().toISOString()}`, ''];
    for (const n of this.listNotes()) {
      parts.push(`## ${n.title}`, '');
      if (n.tags?.length) parts.push(`标签：${n.tags.join('、')}`, '');
      parts.push(n.content || '', '', '---', '');
    }
    if (this.data.skills.length) {
      parts.push('# 共享技能', '');
      for (const s of this.listSkills()) {
        parts.push(`## 技能：${s.name}`, '', `启用：${s.enabledFor.join('、') || '无'}`, '', s.content || '', '', '---', '');
      }
    }
    return parts.join('\n');
  }
  importData(payload, { replace = false } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('导入数据格式不对');
    if (payload.notes !== undefined && !Array.isArray(payload.notes))
      throw new Error('导入数据格式不对：notes 不是数组');
    if (payload.skills !== undefined && !Array.isArray(payload.skills))
      throw new Error('导入数据格式不对：skills 不是数组');
    const notes = payload.notes || [];
    const skills = payload.skills || [];
    // Validate + build the ENTIRE import before touching live data:
    // a replace import that fails validation must leave the old
    // notebook intact (the old code wiped first, then skipped bad rows).
    const validEntry = e => e && typeof e === 'object' && !Array.isArray(e) &&
      (e.content === undefined || typeof e.content === 'string') &&
      (e.title === undefined || typeof e.title === 'string') &&
      (e.name === undefined || typeof e.name === 'string');
    const badNotes = notes.filter(n => !validEntry(n)).length;
    const badSkills = skills.filter(x => !validEntry(x)).length;
    if (replace && (badNotes || badSkills))
      throw new Error('导入数据里有格式不对的条目，已取消替换，原数据未动');
    const now = new Date().toISOString();
    const newNotes = notes.slice(0, 500).filter(validEntry).map(n => ({
      id: crypto.randomUUID(), title: cleanTitle(n.title, '未命名笔记'),
      content: cleanContent(n.content, MAX_NOTE_CHARS), tags: cleanTags(n.tags),
      createdAt: now, updatedAt: now }));
    const newSkills = skills.slice(0, 200).filter(validEntry).map(x => ({
      id: crypto.randomUUID(), name: cleanTitle(x.name, '未命名技能'),
      content: cleanContent(x.content, MAX_SKILL_CHARS),
      enabledFor: cleanEnabled(x.enabledFor), createdAt: now, updatedAt: now }));
    if (!newNotes.length && !newSkills.length)
      throw new Error('导入数据里没有笔记或技能');
    const prev = this.data;
    this.data = replace
      ? { notes: newNotes, skills: newSkills }
      : { notes: [...prev.notes, ...newNotes], skills: [...prev.skills, ...newSkills] };
    try { this.save(); } catch (e) { this.data = prev; throw e; }
    return { addedNotes: newNotes.length, addedSkills: newSkills.length };
  }
  importMarkdown(text) {
    // Split on ## headings; each section becomes a note.
    const sections = String(text || '').split(/^##\s+/m).map(s => s.trim()).filter(Boolean);
    let added = 0;
    for (const sec of sections.slice(0, 500)) {
      const nl = sec.indexOf('\n');
      const title = (nl < 0 ? sec : sec.slice(0, nl)).trim().replace(/^技能：/, '');
      const content = (nl < 0 ? '' : sec.slice(nl + 1)).replace(/\n---\s*$/, '').trim();
      if (!title || title.startsWith('#')) continue;
      this.createNote({ title, content }); added++;
    }
    if (!added) throw new Error('Markdown 里没找到 ## 标题的笔记');
    return { addedNotes: added, addedSkills: 0 };
  }
}
function quarantineFile(file) {
  try {
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, dest);
    return dest;
  } catch { return null; }
}
function normalizeNote(n) {
  if (!n || typeof n !== 'object' || Array.isArray(n)) return null;
  if (typeof n.id !== 'string' || !n.id) return null;
  const dateStr = v => (typeof v === 'string' && v ? v : new Date(0).toISOString());
  return { id: n.id, title: cleanTitle(n.title, '未命名笔记'),
    content: cleanContent(n.content, MAX_NOTE_CHARS), tags: cleanTags(n.tags),
    createdAt: dateStr(n.createdAt), updatedAt: dateStr(n.updatedAt) };
}
function normalizeSkill(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  if (typeof x.id !== 'string' || !x.id) return null;
  const dateStr = v => (typeof v === 'string' && v ? v : new Date(0).toISOString());
  return { id: x.id, name: cleanTitle(x.name, '未命名技能'),
    content: cleanContent(x.content, MAX_SKILL_CHARS),
    enabledFor: expandLegacyAll(cleanEnabled(x.enabledFor)),
    createdAt: dateStr(x.createdAt), updatedAt: dateStr(x.updatedAt) };
}
function cleanTitle(v, fallback) {
  const s = String(v ?? '').trim().slice(0, 120);
  return s || fallback;
}
function cleanContent(v, max) { return String(v ?? '').slice(0, max); }
function cleanTags(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(t => String(t).trim().slice(0, 32)).filter(Boolean))].slice(0, 12);
}
// Skills saved before 凌霜/溟月 joined list exactly the original three
// when they meant "all sisters"; widen those to everyone on load.
function expandLegacyAll(ids) {
  const legacy = ['takagi', 'moli', 'xiaolin'];
  return legacy.every(id => ids.includes(id)) &&
    !ids.includes('lingshuang') && !ids.includes('mingyue')
    ? [...SISTER_IDS] : ids;
}
function cleanEnabled(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter(id => SISTER_IDS.includes(id)))];
}

// Build the shared-context prefix injected before a user message.
// skills/notes/memory: hidden context, injected ONCE per session only
// (caller tracks sentKeys server-side); never repeated per message.
const CONTEXT_PREFIX_BUDGET = 16000;
const contentHash = (...fields) => crypto.createHash('sha256')
  .update(fields.map(f => String(f || '')).join('\n')).digest('hex').slice(0, 16);
function buildContextPrefix({ sisterId, skills = [], notes = [], sentSkillKeys = new Set(), sessionKey = '', maxChars = CONTEXT_PREFIX_BUDGET }) {
  const parts = [];
  const newlySent = [];
  let usedChars = 0;
  // Total injection budget: one huge skill/note must not blow up every
  // prompt. Oversized single items are truncated with a marker; items
  // that no longer fit are deferred WITHOUT marking sent, so a later
  // message (once earlier items are in the ledger) can still carry them.
  const offer = (key, legacyKey, body) => {
    if (sentSkillKeys.has(key)) return;
    if (legacyKey && sentSkillKeys.has(legacyKey)) { newlySent.push(key); return; }
    const room = maxChars - usedChars;
    if (room <= 0 && parts.length) return;
    let text = body;
    if (text.length > room) {
      if (room < 200 && parts.length) return; // defer whole item
      text = text.slice(0, Math.max(0, room - 20)) + '\n…（已截断）';
    }
    usedChars += text.length;
    newlySent.push(key);
    parts.push(text);
  };
  for (const skill of skills) {
    if (!skill.enabledFor?.includes(sisterId)) continue;
    // Version = content hash: toggling enabledFor (updatedAt bump)
    // does not re-inject; editing name/content does.
    offer(`${sessionKey}|${skill.id}|${contentHash(skill.name, skill.content)}`,
      `${sessionKey}|${skill.id}|${skill.updatedAt}`,
      `[共享技能：${skill.name}]\n${skill.content}\n[/共享技能]`);
  }
  for (const note of notes) {
    offer(`note|${sessionKey}|${note.id}|${contentHash(note.title, note.content)}`,
      `note|${sessionKey}|${note.id}|${note.updatedAt || ''}`,
      `[共享知识：${note.title}]\n${note.content}\n[/共享知识]`);
  }
  return { prefix: parts.length ? parts.join('\n\n') + '\n\n' : '', newlySent };
}
function rememberRequestText(note) {
  return `请把下面这条共享知识记进你的长期记忆，以后跟老公聊天时用得上。记好后简单回复确认即可。\n\n[共享知识：${note.title}]\n${note.content}\n[/共享知识]`;
}

module.exports = { SharedStore, buildContextPrefix, rememberRequestText, SISTER_IDS };
