// Extras store: prompt library （快捷指令）, favorite messages （收藏）,
// scheduled messages （定时消息）, usage counters （用量统计）.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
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
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('bad shape');
        this.data = { ...this.data, ...parsed };
      } catch {
        // Quarantine the corrupt file; never silently overwrite it
        // with seeded defaults.
        quarantineFile(this.file);
        this.data = { prompts: null, favorites: [], scheduled: [], usage: {} };
      }
    }
    const dedupe = list => { const seen = new Set();
      return list.filter(x => x && !seen.has(x.id) && seen.add(x.id)); };
    this.data.favorites = dedupe((Array.isArray(this.data.favorites)
      ? this.data.favorites : []).map(normalizeFavorite));
    this.data.scheduled = dedupe((Array.isArray(this.data.scheduled)
      ? this.data.scheduled : []).map(normalizeScheduled));
    this.data.usage = normalizeUsage(this.data.usage);
    if (!Array.isArray(this.data.prompts)) {
      this.data.prompts = DEFAULT_PROMPTS.map(p => ({ id: crypto.randomUUID(), ...p,
        createdAt: new Date().toISOString() }));
      this.save();
    } else {
      this.data.prompts = dedupe(this.data.prompts.map(normalizePrompt));
    }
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
    // Validate before mutating: an empty text/title must not blank a
    // prompt (create already rejects empty text).
    let title = p.title, text = p.text;
    if (patch.title !== undefined) {
      title = String(patch.title).trim().slice(0, 60);
      if (!title) throw new Error('指令标题为空');
    }
    if (patch.text !== undefined) {
      text = String(patch.text).slice(0, 10000);
      if (!text.trim()) throw new Error('指令内容为空');
    }
    p.title = title; p.text = text;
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
  addFavorite({ sisterId, name, text, sessionId, sessionTitle, mediaTypes,
    media, mediaKey, messageId } = {}) {
    const clean = String(text || '').trim().slice(0, 20000);
    const types = [...new Set((Array.isArray(mediaTypes) ? mediaTypes : [])
      .filter(t => ['image', 'audio', 'file'].includes(t)))];
    const cleanMedia = cleanFavoriteMedia(media);
    for (const m of cleanMedia) {
      const t = m.kind === 'image' ? 'image' : m.kind === 'audio' ? 'audio' : 'file';
      if (!types.includes(t)) types.push(t);
    }
    // Pure image / pure voice messages are favoritable with no caption.
    if (!clean && !types.length && !cleanMedia.length)
      throw new Error('收藏内容为空');
    const sid = SISTER_IDS.includes(sisterId) ? sisterId : null;
    const sess = sessionId ? String(sessionId).slice(0, 120) : null;
    const msgId = messageId ? String(messageId).slice(0, 160) : null;
    const mKey = mediaKey ? String(mediaKey).slice(0, 300)
      : cleanMedia.length ? cleanMedia.map(favoriteMediaKey).join('|') : null;
    // Dedupe identity: message id > media fingerprint > caption text >
    // (pure-media fallback) sister+session+types. Empty-text favorites
    // must not all collapse into one per sister.
    const dup = this.data.favorites.find(f => {
      if (f.sisterId !== sid) return false;
      if (msgId && f.messageId) return f.messageId === msgId;
      if (mKey && f.mediaKey) return f.mediaKey === mKey;
      if (clean && f.text) return f.text === clean;
      if (!clean && !f.text)
        return (f.sessionId || null) === sess &&
          JSON.stringify([...(f.mediaTypes || [])].sort()) ===
            JSON.stringify([...types].sort()) &&
          (f.name || '') === String(name || '').slice(0, 40);
      return false;
    });
    if (dup) {
      // Merge-update the existing favorite instead of a second copy.
      if (clean) dup.text = clean;
      if (name) dup.name = String(name).slice(0, 40);
      if (sess) dup.sessionId = sess;
      if (sessionTitle) dup.sessionTitle = String(sessionTitle).slice(0, 120);
      if (msgId) dup.messageId = msgId;
      if (mKey) dup.mediaKey = mKey;
      const mergedTypes = [...new Set([...(dup.mediaTypes || []), ...types])];
      dup.mediaTypes = dup.text && !mergedTypes.includes('text')
        ? [...mergedTypes, 'text'] : mergedTypes.filter(t => t !== 'text' || dup.text);
      if (!dup.mediaTypes.length) dup.mediaTypes = ['text'];
      if (cleanMedia.length) {
        const seen = new Set((dup.media || []).map(favoriteMediaKey));
        dup.media = [...(dup.media || []),
          ...cleanMedia.filter(m => !seen.has(favoriteMediaKey(m)))];
      }
      dup.updatedAt = new Date().toISOString();
      this.save();
      return dup;
    }
    const fav = { id: crypto.randomUUID(), sisterId: sid,
      name: String(name || '').slice(0, 40), text: clean,
      sessionId: sess,
      sessionTitle: String(sessionTitle || '').slice(0, 120),
      mediaTypes: types.length
        ? (clean ? [...types, 'text'] : types) : ['text'],
      media: cleanMedia, mediaKey: mKey, messageId: msgId,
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
  updateScheduled(id, patch = {}, now = Date.now()) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return null;
    // Validate everything before mutating.
    let text = item.text, at = item.at, repeat = item.repeat,
      target = item.target, enabled = item.enabled;
    if (patch.text !== undefined) {
      text = String(patch.text).trim().slice(0, 10000);
      if (!text) throw new Error('定时消息内容为空');
    }
    if (patch.at !== undefined) {
      const when = new Date(patch.at);
      if (isNaN(when)) throw new Error('时间不对，要选未来的时间');
      at = when.toISOString();
    }
    if (patch.repeat !== undefined) {
      if (!['once', 'daily', 'weekly'].includes(patch.repeat))
        throw new Error('定时消息重复方式不对');
      repeat = patch.repeat;
    }
    if (patch.target !== undefined) {
      if (patch.target !== 'group' && !SISTER_IDS.includes(patch.target))
        throw new Error('定时消息目标不对');
      target = patch.target;
    }
    if (typeof patch.enabled === 'boolean') enabled = patch.enabled;
    // Enabling an expired once must not fire immediately: the user has
    // to move it to a future time first. Mark it expired so the UI can
    // show why, and refuse the enable.
    if (enabled && repeat === 'once' && new Date(at).getTime() <= now) {
      item.expired = true;
      item.enabled = false;
      item.lastResult = '已过期，未发送，请改到未来时间再启用';
      this.save();
      throw new Error('定时消息已过期，请先改到未来时间再启用');
    }
    Object.assign(item, { text, at, repeat, target, enabled });
    if (new Date(at).getTime() > now) item.expired = false;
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
  // Claim heartbeat/renewal: a long send (group round, tool turn) must
  // not let the 10-minute claim lapse and invite a second runner.
  renewClaimScheduled(id, claimId, now = Date.now(), ttlMs = 10 * 60e3) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item || !item.claim) return null;
    if (claimId && item.claim.id !== claimId) return null;
    item.claim.expiresAt = new Date(now + ttlMs).toISOString();
    item.claim.heartbeatAt = new Date(now).toISOString();
    this.save();
    return item;
  }
  heartbeatScheduled(id, claimId, now = Date.now()) {
    return this.renewClaimScheduled(id, claimId, now);
  }
  markScheduledTarget(id, sisterId, status, error, now = Date.now()) {
    const item = this.data.scheduled.find(x => x.id === id);
    if (!item) return null;
    item.progress ||= {};
    item.progress[sisterId] = { status, at: new Date(now).toISOString(),
      ...(error ? { error: String(error).slice(0, 300) } : {}) };
    // Progress is a heartbeat: renew the claim alongside it.
    if (item.claim) {
      item.claim.expiresAt = new Date(now + 10 * 60e3).toISOString();
      item.claim.heartbeatAt = new Date(now).toISOString();
    }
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
    const day = shanghaiDay(now);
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
    const today = shanghaiDay(now);
    for (let i = days - 1; i >= 0; i--) {
      const d = shiftDay(today, -i);
      out.push({ day: d, ...(this.data.usage[d] || {}) });
    }
    return out;
  }
}

// Usage days are Asia/Shanghai calendar days (the user's day), not UTC:
// a 01:00 Shanghai send used to land in yesterday's bucket.
const SHANGHAI_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
function shanghaiDay(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return SHANGHAI_FMT.format(d); // en-CA => yyyy-mm-dd
}
function shiftDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}
function quarantineFile(file) {
  try {
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, dest);
    return dest;
  } catch { return null; }
}
const dateStr = v => (typeof v === 'string' && v ? v : new Date(0).toISOString());
function normalizePrompt(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  if (typeof p.id !== 'string' || !p.id) return null;
  const text = String(p.text ?? '').slice(0, 10000);
  if (!text.trim()) return null;
  return { id: p.id, title: String(p.title || '').trim().slice(0, 60) || '未命名指令',
    text, createdAt: dateStr(p.createdAt) };
}
function favoriteMediaKey(m) {
  const src = m?.source || {};
  return src.type === 'daemon' && src.path ? 'daemon:' + src.path
    : src.url ? 'url:' + String(src.url).split(/[?#]/)[0]
    : `${m?.kind || 'file'}:${m?.name || ''}:${m?.size || ''}`;
}
function cleanFavoriteMedia(media) {
  if (!Array.isArray(media)) return [];
  const out = [];
  for (const m of media.slice(0, 10)) {
    if (!m || typeof m !== 'object') continue;
    const src = m.source && typeof m.source === 'object' ? m.source : {};
    const source = src.type === 'daemon' && typeof src.path === 'string'
      ? { type: 'daemon', path: src.path.slice(0, 500) }
      : typeof (src.url || m.url) === 'string' && /^https?:\/\//.test(src.url || m.url)
        ? { type: 'http', url: String(src.url || m.url).slice(0, 2000) }
        : typeof m.path === 'string' ? { type: 'daemon', path: m.path.slice(0, 500) }
        : null;
    if (!source && !m.name) continue;
    out.push({ kind: String(m.kind || 'file').slice(0, 20),
      name: String(m.name || '').slice(0, 200) || null,
      mime: typeof m.mime === 'string' ? m.mime.split(';')[0].trim().toLowerCase() : null,
      size: Number.isFinite(Number(m.size)) && Number(m.size) > 0 ? Number(m.size) : null,
      source });
  }
  return out;
}
function normalizeFavorite(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  if (typeof f.id !== 'string' || !f.id) return null;
  const text = String(f.text ?? '').trim().slice(0, 20000);
  const media = cleanFavoriteMedia(f.media);
  const types = [...new Set((Array.isArray(f.mediaTypes) ? f.mediaTypes : [])
    .filter(t => ['image', 'audio', 'file', 'text'].includes(t)))];
  if (!text && !types.some(t => t !== 'text') && !media.length) return null;
  return { id: f.id,
    sisterId: SISTER_IDS.includes(f.sisterId) ? f.sisterId : null,
    name: String(f.name || '').slice(0, 40), text,
    sessionId: f.sessionId ? String(f.sessionId).slice(0, 120) : null,
    sessionTitle: String(f.sessionTitle || '').slice(0, 120),
    mediaTypes: types.length ? types : (text ? ['text'] : ['file']),
    media,
    mediaKey: f.mediaKey ? String(f.mediaKey).slice(0, 300)
      : media.length ? media.map(favoriteMediaKey).join('|') : null,
    messageId: f.messageId ? String(f.messageId).slice(0, 160) : null,
    createdAt: dateStr(f.createdAt),
    ...(f.updatedAt ? { updatedAt: dateStr(f.updatedAt) } : {}) };
}
function normalizeScheduled(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  if (typeof x.id !== 'string' || !x.id) return null;
  const text = String(x.text ?? '').trim().slice(0, 10000);
  const at = new Date(x.at);
  if (!text || isNaN(at)) return null;
  if (x.target !== 'group' && !SISTER_IDS.includes(x.target)) return null;
  return { id: x.id, text, target: x.target, at: at.toISOString(),
    repeat: ['daily', 'weekly'].includes(x.repeat) ? x.repeat : 'once',
    enabled: x.enabled === true,
    lastRunAt: typeof x.lastRunAt === 'string' ? x.lastRunAt : null,
    lastResult: typeof x.lastResult === 'string' ? x.lastResult.slice(0, 300) : null,
    claim: x.claim && typeof x.claim === 'object' && x.claim.id && x.claim.expiresAt
      ? x.claim : null,
    progress: x.progress && typeof x.progress === 'object' && !Array.isArray(x.progress)
      ? x.progress : {},
    attempts: Number.isInteger(x.attempts) && x.attempts > 0 ? x.attempts : 0,
    nextRetryAt: typeof x.nextRetryAt === 'string' ? x.nextRetryAt : null,
    expired: !!x.expired,
    createdAt: dateStr(x.createdAt) };
}
function normalizeUsage(u) {
  const out = {};
  if (!u || typeof u !== 'object' || Array.isArray(u)) return out;
  for (const [day, bucket] of Object.entries(u)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !bucket || typeof bucket !== 'object') continue;
    out[day] = {};
    for (const [sid, e] of Object.entries(bucket)) {
      if (!e || typeof e !== 'object') continue;
      out[day][sid] = { sends: Math.max(0, Math.round(Number(e.sends) || 0)),
        chars: Math.max(0, Math.round(Number(e.chars) || 0)) };
    }
  }
  return out;
}

module.exports = { ExtrasStore, SISTER_IDS, shanghaiDay };
