// Extras store: prompt library （快捷指令）, favorite messages （收藏）,
// scheduled messages （定时消息）, usage counters （用量统计）.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin'];
const DEFAULT_PROMPTS = [
  { title: '今日小结', text: '帮我把今天聊过的事情小结一下，列出待办和值得记住的点。' },
  { title: '评审一下', text: '请评审我下面这个想法：指出风险、盲点，并给出改进版。' },
  { title: '写成清单', text: '把下面这段话整理成清晰的清单/步骤。' },
  { title: '记下来', text: '请把这件事记进你的长期记忆：' },
];

class ExtrasStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'extras.json');
    this.dataDir = dataDir;
    this.data = { prompts: null, favorites: [], scheduled: [], usage: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object') this.data = { ...this.data, ...parsed };
    } catch {}
    if (!Array.isArray(this.data.prompts)) {
      this.data.prompts = DEFAULT_PROMPTS.map(p => ({ id: crypto.randomUUID(), ...p,
        createdAt: new Date().toISOString() }));
      this.save();
    }
    if (!Array.isArray(this.data.favorites)) this.data.favorites = [];
    if (!Array.isArray(this.data.scheduled)) this.data.scheduled = [];
    if (!this.data.usage || typeof this.data.usage !== 'object') this.data.usage = {};
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  // ---- prompts ----
  listPrompts() { return this.data.prompts; }
  createPrompt({ title, text } = {}) {
    const p = { id: crypto.randomUUID(), title: String(title || '').trim().slice(0, 60) || '未命名指令',
      text: String(text || '').slice(0, 10000), createdAt: new Date().toISOString() };
    if (!p.text.trim()) throw new Error('指令内容为空');
    this.data.prompts.push(p); this.save(); return p;
  }
  updatePrompt(id, patch = {}) {
    const p = this.data.prompts.find(x => x.id === id);
    if (!p) return null;
    if (patch.title !== undefined) p.title = String(patch.title).trim().slice(0, 60) || p.title;
    if (patch.text !== undefined) p.text = String(patch.text).slice(0, 10000);
    this.save(); return p;
  }
  deletePrompt(id) {
    const n = this.data.prompts.length;
    this.data.prompts = this.data.prompts.filter(x => x.id !== id);
    if (this.data.prompts.length !== n) this.save();
    return this.data.prompts.length !== n;
  }
  // ---- favorites ----
  listFavorites() { return [...this.data.favorites].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  addFavorite({ sisterId, name, text, sessionId, sessionTitle, mediaTypes } = {}) {
    const clean = String(text || '').trim().slice(0, 20000);
    if (!clean) throw new Error('收藏内容为空');
    const dup = this.data.favorites.find(f => f.text === clean && f.sisterId === sisterId);
    if (dup) return dup;
    const types = [...new Set((Array.isArray(mediaTypes) ? mediaTypes : [])
      .filter(t => ['image', 'audio', 'file'].includes(t)))];
    const fav = { id: crypto.randomUUID(), sisterId: SISTER_IDS.includes(sisterId) ? sisterId : null,
      name: String(name || '').slice(0, 40), text: clean,
      sessionId: sessionId ? String(sessionId).slice(0, 120) : null,
      sessionTitle: String(sessionTitle || '').slice(0, 120),
      mediaTypes: types.length ? types : ['text'],
      createdAt: new Date().toISOString() };
    this.data.favorites.push(fav); this.save(); return fav;
  }
  deleteFavorite(id) {
    const n = this.data.favorites.length;
    this.data.favorites = this.data.favorites.filter(x => x.id !== id);
    if (this.data.favorites.length !== n) this.save();
    return this.data.favorites.length !== n;
  }
  // ---- scheduled messages ----
  listScheduled() { return [...this.data.scheduled].sort((a, b) => String(a.at||'').localeCompare(String(b.at||''))); }
  createScheduled({ text, target, at, repeat } = {}) {
    const when = new Date(at);
    if (!String(text || '').trim()) throw new Error('定时消息内容为空');
    if (isNaN(when) || when.getTime() < Date.now() - 60e3) throw new Error('时间不对，要选未来的时间');
    const item = { id: crypto.randomUUID(), text: String(text).trim().slice(0, 10000),
      target: (() => { if (target !== 'group' && !SISTER_IDS.includes(target)) throw new Error('定时消息目标不对'); return target; })(),
      at: when.toISOString(), repeat: ['daily', 'weekly'].includes(repeat) ? repeat : 'once',
      enabled: true, lastRunAt: null, lastResult: null, claim: null, progress: {},
      attempts: 0, nextRetryAt: null, createdAt: new Date().toISOString() };
    this.data.scheduled.push(item); this.save(); return item;
  }
  updateScheduled(id, patch = {}) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return null;
    if (typeof patch.enabled === 'boolean') item.enabled = patch.enabled;
    if (patch.text !== undefined) { const t = String(patch.text).trim().slice(0, 10000); if (!t) throw new Error('定时消息内容为空'); item.text = t; }
    this.save(); return item;
  }
  deleteScheduled(id) {
    const n = this.data.scheduled.length;
    this.data.scheduled = this.data.scheduled.filter(x => x.id !== id);
    if (this.data.scheduled.length !== n) this.save();
    return this.data.scheduled.length !== n;
  }
  // ---- scheduled reliability (G) ----
  // Claim is persisted BEFORE any send; per-target progress is persisted
  // before/after each target. A crash mid-send leaves a claimed target
  // whose delivery is ambiguous: it is marked unknown and never resent
  // (no double-send), while other targets can still proceed. Failures
  // retry with backoff up to MAX_ATTEMPTS, then complete as failed.
  dueScheduled(now = Date.now()) {
    return this.data.scheduled.filter(s => s.enabled &&
      new Date(s.at).getTime() <= now &&
      (!s.nextRetryAt || new Date(s.nextRetryAt).getTime() <= now) &&
      (!s.claim || new Date(s.claim.expiresAt).getTime() <= now));
  }
  claimScheduled(id, now = Date.now(), claimId = crypto.randomUUID()) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item || !item.enabled) return null;                 // recheck
    if (new Date(item.at).getTime() > now) return null;       // recheck
    if (item.nextRetryAt && new Date(item.nextRetryAt).getTime() > now) return null;
    if (item.claim && new Date(item.claim.expiresAt).getTime() > now) return null;
    item.claim = { id: claimId, at: new Date(now).toISOString(),
      expiresAt: new Date(now + 10 * 60e3).toISOString() };
    item.progress ||= {};
    // Targets left 'claimed' by a dead runner: delivery ambiguous.
    for (const [sid, pr] of Object.entries(item.progress))
      if (pr.status === 'claimed')
        item.progress[sid] = { status: 'unknown', at: new Date(now).toISOString(),
          error: '上次发送中断，结果未知，为避免重复发送不再重发' };
    this.save();
    return item;
  }
  markScheduledTarget(id, sisterId, status, error, now = Date.now()) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return null;
    item.progress ||= {};
    item.progress[sisterId] = { status, at: new Date(now).toISOString(),
      ...(error ? { error: String(error).slice(0, 300) } : {}) };
    this.save(); return item;
  }
  // Returns {done:boolean, retryAt?:string}. done=true when the item was
  // completed (success or attempts exhausted) and advanced/disabled.
  settleScheduled(id, result, { success, now = Date.now(), maxAttempts = 5 } = {}) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return { done: true };
    item.lastResult = String(result || '').slice(0, 300);
    item.claim = null;
    if (!success) {
      item.attempts = (item.attempts || 0) + 1;
      if (item.attempts < maxAttempts) {
        const backoff = Math.min(3600e3, 60e3 * 2 ** (item.attempts - 1));
        item.nextRetryAt = new Date(now + backoff).toISOString();
        this.save();
        return { done: false, retryAt: item.nextRetryAt, attempts: item.attempts };
      }
    }
    return { done: true, item: this.completeScheduled(id, result, now) };
  }
  // After a run: once -> disable; daily/weekly -> advance to next slot.
  completeScheduled(id, result, now = Date.now()) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return null;
    item.lastRunAt = new Date(now).toISOString();
    item.lastResult = String(result || '').slice(0, 300);
    item.claim = null; item.progress = {}; item.attempts = 0; item.nextRetryAt = null;
    if (item.repeat === 'once') item.enabled = false;
    else {
      const step = item.repeat === 'daily' ? 86400e3 : 7 * 86400e3;
      let next = new Date(item.at).getTime();
      while (next <= now) next += step;
      item.at = new Date(next).toISOString();
    }
    this.save(); return item;
  }
  // ---- usage counters: usage[yyyy-mm-dd][sisterId] = {sends, chars} ----
  recordUsage(sisterId, chars = 0, now = new Date()) {
    const day = now.toISOString().slice(0, 10);
    const bucket = (this.data.usage[day] ||= {});
    const entry = (bucket[sisterId] ||= { sends: 0, chars: 0 });
    entry.sends++; entry.chars += Math.max(0, Math.round(chars) || 0);
    // keep ~60 days
    const days = Object.keys(this.data.usage).sort();
    for (const d of days.slice(0, Math.max(0, days.length - 60))) delete this.data.usage[d];
    this.save();
  }
  usageSummary(days = 14, now = new Date()) {
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400e3).toISOString().slice(0, 10);
      out.push({ day: d, ...(this.data.usage[d] || {}) });
    }
    return out;
  }
}

module.exports = { ExtrasStore, SISTER_IDS };
