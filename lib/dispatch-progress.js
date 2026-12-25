// 派活进度落单聊：when a sister is dispatched a fix, her single chat
// shows visible progress bubbles （收到任务 / 正在修 / 完成回执 / 卡住了）
// instead of a后台黑盒. Works for external members （凌霜/溟月） and Muse
// sisters alike: progress rows live in their own store and merge into
// the single-chat history payload by timestamp (dedupe by id/key).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STAGES = {
  received: { label: '收到任务', icon: '📋' },
  working: { label: '正在修', icon: '🛠' },
  done: { label: '完成回执', icon: '✅' },
  blocked: { label: '卡住了', icon: '⚠️' },
};
const CAP = 200; // per sister

function formatProgress({ stage, title, detail } = {}) {
  const s = STAGES[stage] || STAGES.working;
  const lines = [`${s.icon} 派活进度 · ${s.label}`];
  if (title) lines.push(`「${String(title).trim().slice(0, 120)}」`);
  if (detail) lines.push(String(detail).trim().slice(0, 1000));
  return lines.join('\n');
}

class DispatchProgressStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'dispatch-progress.json');
    this.bySister = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, rows] of Object.entries(parsed)) {
          if (!Array.isArray(rows)) continue;
          this.bySister[id] = rows
            .filter(m => m && typeof m.text === 'string' && typeof m.id === 'string')
            .slice(-CAP);
        }
      }
    } catch {}
  }
  save() {
    require('./storage').atomicWrite(this.file, JSON.stringify(this.bySister));
  }
  // Idempotent by key: re-seeding / retrying a dispatch never duplicates
  // the bubble. Returns {message, duplicate}.
  append(sisterId, { stage, title, detail, taskId, key, ts } = {}) {
    const id = String(sisterId || '').trim();
    if (!id || !STAGES[stage]) return null;
    const rows = this.bySister[id] || (this.bySister[id] = []);
    const dedupeKey = String(key || '').trim().slice(0, 200) || null;
    if (dedupeKey) {
      const existing = rows.find(m => m.dispatch?.key === dedupeKey);
      if (existing) return { message: existing, duplicate: true };
    }
    const msg = {
      role: 'assistant',
      text: formatProgress({ stage, title, detail }),
      media: [],
      id: 'dispatch-' + crypto.randomUUID(),
      ts: Number.isFinite(ts) ? ts : Date.now(),
      dispatch: { stage, taskId: taskId || null, key: dedupeKey },
    };
    rows.push(msg);
    if (rows.length > CAP) rows.splice(0, rows.length - CAP);
    this.save();
    return { message: msg, duplicate: false };
  }
  list(sisterId) { return [...(this.bySister[sisterId] || [])]; }
  clear(scope) {
    if (scope === 'all') this.bySister = {};
    else delete this.bySister[scope];
    this.save();
  }
  // Merge progress bubbles into a history payload: chronological,
  // deduped by message id, upstream messages untouched.
  mergeInto(sisterId, messages) {
    const progress = this.list(sisterId);
    if (!progress.length) return messages || [];
    const seen = new Set((messages || []).map(m => m && m.id).filter(Boolean));
    const extra = progress.filter(m => !seen.has(m.id));
    return [...(messages || []), ...extra]
      .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }
}

module.exports = { DispatchProgressStore, formatProgress, STAGES };
