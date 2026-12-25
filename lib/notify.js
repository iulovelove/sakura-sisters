// Bark push notifications for proactive sister messages: pure decision
// logic (dedupe / suppression / rate limit) + Bark URL building.
// The Bark key is a secret: it is only ever placed in the request URL to
// api.day.app, never logged or returned to the browser.
const crypto = require('crypto');

function messageKey(sisterId, sessionId, msg) {
  if (msg.id) return `${sisterId}:${sessionId}:${msg.id}`;
  if (msg.seq != null) return `${sisterId}:${sessionId}:seq${msg.seq}`;
  const h = crypto.createHash('sha256')
    .update(String(msg.ts || '') + '\n' + String(msg.text || '')).digest('hex').slice(0, 16);
  return `${sisterId}:${sessionId}:h${h}`;
}
function textHash(text) {
  return crypto.createHash('sha256')
    .update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}
function snippet(text, max = 90) {
  const clean = String(text || '')
    .replace(/\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:[^\]]*\]\]/gi, '')
    .replace(/[#>*`~_-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!clean) return '发来一条新消息';
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}
function barkUrl(key, title, body, openUrl) {
  const q = new URLSearchParams({ group: 'Sakura' });
  if (openUrl) q.set('url', openUrl);
  return `https://api.day.app/${encodeURIComponent(key)}/` +
    `${encodeURIComponent(title)}/${encodeURIComponent(body)}?${q}`;
}

// Decides whether a newly-seen assistant message should push.
// State is plain JSON so the server can persist it across restarts:
// { seen: {key: ts}, lastPushAt: {sisterId: ts}, pushLog: [ts] }
function createDecider(state, opts = {}) {
  const perSisterGapMs = opts.perSisterGapMs ?? 2 * 60e3;   // 1 push / sister / 2min
  const globalPerHour = opts.globalPerHour ?? 12;
  const seenCap = opts.seenCap ?? 2000;
  // Tolerate a corrupt/legacy persisted state shape instead of crashing.
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  if (!state.seen || typeof state.seen !== 'object' || Array.isArray(state.seen)) state.seen = {};
  if (!state.lastPushAt || typeof state.lastPushAt !== 'object' || Array.isArray(state.lastPushAt)) state.lastPushAt = {};
  if (!Array.isArray(state.pushLog)) state.pushLog = [];
  state.pushLog = state.pushLog.filter(t => Number.isFinite(t));

  function prune(now) {
    const keys = Object.keys(state.seen);
    if (keys.length > seenCap) {
      keys.sort((a, b) => state.seen[a] - state.seen[b]);
      for (const k of keys.slice(0, keys.length - seenCap)) delete state.seen[k];
    }
    state.pushLog = state.pushLog.filter(t => now - t < 3600e3);
  }
  // Mark without notifying (baseline on first sight, own-send replies,
  // messages seen while the tab is open in front of the user).
  function markSeen(key, now = Date.now()) { state.seen[key] = now; prune(now); }
  function isSeen(key) { return key in state.seen; }

  // Returns {push:true} or {push:false, reason}. Marks seen either way so a
  // suppressed message never re-fires later.
  function consider({ key, sisterId, now = Date.now(), present = false, ownReply = false }) {
    if (isSeen(key)) return { push: false, reason: 'duplicate' };
    markSeen(key, now);
    if (ownReply) return { push: false, reason: 'own-reply' };
    if (present) return { push: false, reason: 'tab-open' };
    if (now - (state.lastPushAt[sisterId] || 0) < perSisterGapMs)
      return { push: false, reason: 'rate-sister' };
    prune(now);
    if (state.pushLog.length >= globalPerHour)
      return { push: false, reason: 'rate-global' };
    state.lastPushAt[sisterId] = now;
    state.pushLog.push(now);
    return { push: true };
  }
  return { consider, markSeen, isSeen, state };
}

async function sendBark(key, title, body, openUrl, fetchImpl = fetch) {
  const res = await fetchImpl(barkUrl(key, title, body, openUrl),
    { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('Bark HTTP ' + res.status);
  const data = await res.json().catch(() => ({}));
  if (data.code && data.code !== 200) throw new Error('Bark code ' + data.code);
  return true;
}

module.exports = { messageKey, textHash, snippet, barkUrl, createDecider, sendBark };
