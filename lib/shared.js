// Shared notebook + shared skills store (server-side JSON, atomic-ish writes).
// NOTE: each Muse's native memory/skills live in her own account and cannot be
// merged directly; this store is shared context injected into outgoing
// messages plus "remember this" sync requests. See README.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin'];
const MAX_NOTE_CHARS = 100000;
const MAX_SKILL_CHARS = 50000;

class SharedStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'shared.json');
    this.dataDir = dataDir;
    this.data = { notes: [], skills: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(parsed.notes)) this.data.notes = parsed.notes;
      if (Array.isArray(parsed.skills)) this.data.skills = parsed.skills;
    } catch {}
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
    if (!payload || typeof payload !== 'object') throw new Error('导入数据格式不对');
    const notes = Array.isArray(payload.notes) ? payload.notes : [];
    const skills = Array.isArray(payload.skills) ? payload.skills : [];
    if (!notes.length && !skills.length) throw new Error('导入数据里没有笔记或技能');
    if (replace) { this.data.notes = []; this.data.skills = []; }
    let addedNotes = 0, addedSkills = 0;
    for (const n of notes.slice(0, 500)) {
      if (!n || typeof n !== 'object') continue;
      this.createNote({ title: n.title, content: n.content, tags: n.tags }); addedNotes++;
    }
    for (const s of skills.slice(0, 200)) {
      if (!s || typeof s !== 'object') continue;
      this.createSkill({ name: s.name, content: s.content, enabledFor: s.enabledFor }); addedSkills++;
    }
    return { addedNotes, addedSkills };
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
function cleanTitle(v, fallback) {
  const s = String(v ?? '').trim().slice(0, 120);
  return s || fallback;
}
function cleanContent(v, max) { return String(v ?? '').slice(0, max); }
function cleanTags(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(t => String(t).trim().slice(0, 32)).filter(Boolean))].slice(0, 12);
}
function cleanEnabled(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter(id => SISTER_IDS.includes(id)))];
}

// Build the shared-context prefix injected before a user message.
// skills/notes/memory: hidden context, injected ONCE per session only
// (caller tracks sentKeys server-side); never repeated per message.
function buildContextPrefix({ sisterId, skills = [], notes = [], sentSkillKeys = new Set(), sessionKey = '' }) {
  const parts = [];
  const newlySent = [];
  for (const skill of skills) {
    if (!skill.enabledFor?.includes(sisterId)) continue;
    const key = `${sessionKey}|${skill.id}|${skill.updatedAt}`;
    if (sentSkillKeys.has(key)) continue;
    newlySent.push(key);
    parts.push(`[共享技能：${skill.name}]\n${skill.content}\n[/共享技能]`);
  }
  for (const note of notes) {
    const key = `note|${sessionKey}|${note.id}|${note.updatedAt || ''}`;
    if (sentSkillKeys.has(key)) continue; // attached notes: once per session, not every message
    newlySent.push(key);
    parts.push(`[共享知识：${note.title}]\n${note.content}\n[/共享知识]`);
  }
  return { prefix: parts.length ? parts.join('\n\n') + '\n\n' : '', newlySent };
}
function rememberRequestText(note) {
  return `请把下面这条共享知识记进你的长期记忆，以后跟老公聊天时用得上。记好后简单回复确认即可。\n\n[共享知识：${note.title}]\n${note.content}\n[/共享知识]`;
}

module.exports = { SharedStore, buildContextPrefix, rememberRequestText, SISTER_IDS };
