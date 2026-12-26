// Sakura · 樱璃小筑 — self-hosted web app. Single-user, password locked.
// Cookies are stored AES-256-GCM encrypted; never logged.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const muse = require('./lib/muse');
const mediaLib = require('./lib/media');
const { sanitizeCookie } = require('./lib/cookie');
const { SharedStore, buildContextPrefix, rememberRequestText } = require('./lib/shared');
const { sanitizeInternalMarkers } = require('./public/markdown');
const sessionLib = require('./lib/session');
const mentionLib = require('./public/mention');
const sakuraLib = require('./public/sakura');
const notifyLib = require('./lib/notify');
const webpushLib = require('./lib/webpush');
const { MemoryStore, buildMemoryPrefix, memorySyncText, harvestPrompt, parseMemoryText, classifyImport } = require('./lib/memory');
const groupModes = require('./lib/groupmodes');
const { RouterGuard } = require('./lib/router-guard');
const { TaskStore } = require('./lib/tasks');
const { DispatchProgressStore } = require('./lib/dispatch-progress');
const { ExtrasStore } = require('./lib/extras');
const { MomentsStore } = require('./lib/moments');
const { PrefsStore } = require('./lib/prefs');
const { StickerStore } = require('./lib/stickers');
const momentActions = require('./lib/moment-actions');
const { createAutoMoments } = require('./lib/automoments');
const searchLib = require('./lib/search');
const providers = require('./lib/providers');
const asrLib = require('./lib/asr');
const rangeLib = require('./lib/range');
let docPreview = null;
try { docPreview = require('./lib/docpreview'); } catch {}

const PORT = Number(process.env.PORT || 8787);
const PASSWORD = process.env.SISTERS_PASSWORD || '';
const SECRET = process.env.SISTERS_SECRET || '';
const { dataDirectory, atomicWrite } = require('./lib/storage');
const DATA_DIR = dataDirectory();
const STORE_FILE = path.join(DATA_DIR, 'accounts.json');
if (!PASSWORD || PASSWORD.length < 8) { console.error('SISTERS_PASSWORD 未设置或太短（至少 8 位）'); process.exit(1); }
if (!SECRET || SECRET.length < 16) { console.error('SISTERS_SECRET 未设置或太短（至少 16 位）'); process.exit(1); }
const ENC_KEY = crypto.createHash('sha256').update(SECRET).digest();

const SISTERS = [
  { id: 'takagi', name: 'Takagi', desc: '银白发姐姐', kind: 'muse' },
  { id: 'moli', name: '墨璃', desc: '墨色长发 · 琥珀眼', kind: 'muse' },
  { id: 'xiaolin', name: '小凛', desc: '深蓝中发 · 黄蝴蝶结', kind: 'muse' },
  // External members (no Muse cookie): 凌霜 via server Muse,
  // 溟月 via DeepSeek API. See lib/providers.js + COLLABORATING.md.
  { id: 'lingshuang', name: '凌霜', desc: 'Codex 前辈 · 银蓝长发黑西装', kind: 'codex' },
  { id: 'mingyue', name: '溟月', desc: 'DeepSeek 鲸鱼娘 · 蓝渐变长发', kind: 'deepseek' },
];
const isExternal = id => providers.isExternal(id);
// A sister can receive messages when she has a Muse cookie OR is an
// external provider member (Codex login / DeepSeek key on the server).
const canReceive = id => isExternal(id) || !!getCookie(id);

// ---- audit hardening helpers ----
// Atomic JSON persistence: write tmp + fsync + rename, previous version
// kept as .bak. A corrupt data file is isolated to <file>.corrupt-<ts>
// (never overwritten in place) so startup migration cannot destroy it.
const blockedWrites = new Set();
function atomicWriteFile(file, data) {
  if (blockedWrites.has(file)) {
    console.error('[data] refusing to overwrite un-isolatable corrupt file:', path.basename(file));
    return false;
  }
  return atomicWrite(file, data, true);
}
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
function isolateCorrupt(file) {
  try {
    const dest = file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(file, dest);
    console.error('[data] corrupt file isolated:', path.basename(dest));
  } catch { blockedWrites.add(file); console.error('[data] corrupt file could not be isolated:', path.basename(file)); }
}
// validate(parsed) returns the normalized value, or null when the shape
// is wrong (missing/wrong-typed fields must never 500 later).
function readDataJson(file, fallback, validate) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { isolateCorrupt(file); return fallback; }
  const normalized = validate ? validate(parsed) : parsed;
  if (normalized == null) { isolateCorrupt(file); return fallback; }
  return normalized;
}
const sha256hex = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const cookieFingerprint = cookie => cookie ? sha256hex(cookie).slice(0, 16) : null;
// Trusted local reverse proxy (loopback / private docker bridge): only
// then may X-Forwarded-For / X-Forwarded-Proto be believed.
function isTrustedProxy(req) {
  const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return !!net.isIP(ip) && muse.isBlockedIp(ip);
}
function clientIp(req) {
  const remote = req.socket?.remoteAddress || '?';
  if (isTrustedProxy(req)) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff && xff.length <= 64 && net.isIP(xff.replace(/^::ffff:/, ''))) return xff;
  }
  return remote;
}
// Byte-length-safe constant-time compare (hash both sides first, so a
// multi-byte password of equal char length cannot throw / 500).
function passwordMatches(input) {
  if (typeof input !== 'string') return false;
  const a = crypto.createHash('sha256').update(Buffer.from(input, 'utf8')).digest();
  const b = crypto.createHash('sha256').update(Buffer.from(PASSWORD, 'utf8')).digest();
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cookieSecureAttr(req) {
  if (process.env.COOKIE_SECURE === '1') return '; Secure';
  if (process.env.COOKIE_SECURE === '0') return '';
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if ((proto === 'https' && req && isTrustedProxy(req)) || req?.socket?.encrypted) return '; Secure';
  return '';
}
// Media MIME normalization + exact inline whitelist: variants like
// 'IMAGE/SVG+XML; charset=x' or 'image/svg+xml ' must not bypass, and
// only known-safe types render inline (SVG never does).
const INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'image/avif', 'image/bmp', 'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/webm',
  'application/pdf']);
function normalizeMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m) ? m : 'application/octet-stream';
}
function withDeadline(promise, ms, makeError) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms); timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const validClaimId = v => typeof v === 'string' && v.length >= 1 && v.length <= 128 &&
  /^[A-Za-z0-9._:-]+$/.test(v);
function parseOptionsBlock(text) {
  const m = /【选项】([\s\S]*?)【\/选项】/.exec(String(text || ''));
  if (!m) return [];
  return m[1].split(/\r?\n/).map(l => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(l => l && l.length <= 80).slice(0, 6);
}
// Half-sentence judgement for retry: trailing connective punctuation,
// dangling option block, or a very short reply with no terminal mark.
function looksIncompleteReply(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/【选项】/.test(t) && !/【\/选项】/.test(t)) return true;
  if (/[,，、;；:：]$/.test(t)) return true;
  if (!/[。！？…~」』）.!?】]$/.test(t)) return true; // no 30-char cap: long half-sentence is incomplete too
  return false;
}
// Last-resort guards: log, never crash the whole site on a stray rejection.
process.on('uncaughtException', e => console.error('[uncaughtException]', e?.stack || e));
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e?.stack || e));

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function decrypt(enc) {
  const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(enc.iv, 'base64'));
  d.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc.ct, 'base64')), d.final()]).toString('utf8');
}

let store = readDataJson(STORE_FILE, { accounts: {} }, v => {
  if (!isPlainObject(v)) return null;
  if (v.accounts != null && !isPlainObject(v.accounts)) return null;
  if (v.notify != null && !isPlainObject(v.notify)) return null;
  v.accounts ||= {};
  for (const [id, a] of Object.entries(v.accounts))
    if (!isPlainObject(a)) v.accounts[id] = {};
  return v;
});
function saveStore() {
  atomicWriteFile(STORE_FILE, JSON.stringify(store, null, 2));
}
function getCookie(id) {
  const a = isPlainObject(store.accounts) ? store.accounts[id] : null;
  if (!isPlainObject(a) || !isPlainObject(a.cookieEnc)) return null;
  try { return decrypt(a.cookieEnc); } catch { return null; }
}

// ---- external members' single-chat record (local, no upstream) ----
// Shape mirrors muse.fetchHistory messages ({role,text,media,id,seq,ts})
// so history/export/search reuse the same rendering. Cap 500/sister.
const EXTERNAL_CHATS_FILE = path.join(DATA_DIR, 'external-chats.json');
const EXTERNAL_CHAT_CAP = 500;
let externalChats = readDataJson(EXTERNAL_CHATS_FILE, {}, v => {
  if (!isPlainObject(v)) return null;
  const out = {};
  for (const id of providers.EXTERNAL_IDS) {
    const rows = Array.isArray(v[id]) ? v[id] : [];
    out[id] = rows.filter(m => isPlainObject(m) &&
      (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
      .map((m, i) => ({ role: m.role, text: m.text.slice(0, 100000),
        media: Array.isArray(m.media) ? m.media : [],
        ...(Array.isArray(m.options) && m.options.length ? { options: m.options } : {}),
        id: typeof m.id === 'string' ? m.id : id + '-' + i,
        seq: Number.isFinite(m.seq) ? m.seq : i + 1,
        ts: Number.isFinite(m.ts) ? m.ts : null }))
      .slice(-EXTERNAL_CHAT_CAP);
  }
  return out;
});
for (const id of providers.EXTERNAL_IDS) externalChats[id] ||= [];
function saveExternalChats() {
  atomicWriteFile(EXTERNAL_CHATS_FILE, JSON.stringify(externalChats));
}
function appendExternalChat(id, role, text, extra = {}) {
  const rows = externalChats[id] || (externalChats[id] = []);
  const seq = (rows.length ? Math.max(...rows.map(m => m.seq || 0)) : 0) + 1;
  const msg = { role, text: String(text || ''), media: [],
    ...(extra.options?.length ? { options: extra.options } : {}),
    id: id + '-' + seq, seq, ts: Date.now() };
  rows.push(msg);
  if (rows.length > EXTERNAL_CHAT_CAP) rows.splice(0, rows.length - EXTERNAL_CHAT_CAP);
  saveExternalChats();
  return msg;
}
function externalSessions(id) {
  const rows = externalChats[id] || [];
  const last = rows[rows.length - 1];
  return [{ id: 'default', title: '主聊天',
    updatedAt: last?.ts || null, isPrimary: true, isThread: false,
    pinned: false, archived: false, unread: 0,
    snippet: last ? last.text.slice(0, 120) : '' }];
}

// ---- auth sessions ----
// Stateless HMAC-signed tokens (lib/session.js) so deploys/container
// restarts don't log the user out. Logout revokes via a persisted denylist.
const loginAttempts = new Map();
const REVOKE_FILE = path.join(DATA_DIR, 'revoked-sessions.json');
let revoked = readDataJson(REVOKE_FILE, {}, v => {
  if (!isPlainObject(v)) return null;
  for (const [h, exp] of Object.entries(v)) if (!Number.isFinite(exp)) delete v[h];
  return v;
});
function saveRevoked() {
  const now = Date.now();
  for (const [h, exp] of Object.entries(revoked)) if (exp <= now) delete revoked[h];
  try { atomicWriteFile(REVOKE_FILE, JSON.stringify(revoked)); } catch {}
}
function pruneLoginAttempts(now = Date.now()) {
  for (const [ip, arr] of loginAttempts) {
    const kept = arr.filter(t => now - t < 10 * 60e3);
    if (kept.length) loginAttempts.set(ip, kept); else loginAttempts.delete(ip);
  }
}
setInterval(() => pruneLoginAttempts(), 5 * 60e3).unref?.();
function sessionCookieHeader(req, token, maxAge) {
  return `sisters_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}` +
    cookieSecureAttr(req);
}
function newSession(req, res) {
  const token = sessionLib.createToken(SECRET);
  res.setHeader('set-cookie', sessionCookieHeader(req, token, 7 * 86400));
}
// Sliding renewal: <2 days left -> reissue a fresh 7-day token.
function maybeRenewSession(req, res) {
  const token = sessionToken(req);
  const m = token && /^v1\.(\d{10,16})\./.exec(token);
  if (m && Number(m[1]) - Date.now() < 2 * 86400e3 && !res.headersSent)
    newSession(req, res);
}
function sessionToken(req) {
  const m = /(?:^|;\s*)sisters_session=([A-Za-z0-9._-]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function authed(req) {
  const token = sessionToken(req);
  if (!token || !sessionLib.verifyToken(SECRET, token)) return false;
  return !(revoked[sessionLib.tokenHash(token)] > Date.now());
}

// Short-TTL session-list cache: background sync, notify poller, search
// and view switches all ask for the same list; collapse to one Noise
// unary per sister per 10s (concurrent callers share the promise).
const sessionsCacheSrv = new Map(); // id -> {at, promise}
function listSessionsCached(id, ttlMs = 10000) {
  if (isExternal(id)) return Promise.resolve(externalSessions(id));
  const hit = sessionsCacheSrv.get(id);
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
  const promise = withConn(id, c => muse.listSessions(c), { retry: true })
    .catch(e => { sessionsCacheSrv.delete(id); throw e; });
  sessionsCacheSrv.set(id, { at: Date.now(), promise });
  return promise;
}
// ---- muse conn cache ----
const conns = new Map(); const connPending = new Map(); // id -> {fp, promise}
// Connection cache is bound to the cookie fingerprint: a deleted or
// replaced cookie must never keep serving through the old connection.
function dropConn(id) {
  try { conns.get(id)?.close(); } catch {}
  conns.delete(id);
  sessionsCacheSrv.delete(id);
  quotaCache.delete(id); // quotaCache is initialized before any call
}
async function getConn(id) {
  const cookie = getCookie(id);
  if (!cookie) { dropConn(id); throw new muse.NeedsAuth('尚未导入 Cookie'); }
  const fp = cookieFingerprint(cookie);
  const existing = conns.get(id);
  if (existing && !existing.closed && existing.__cookieFp === fp) return existing;
  if (existing) dropConn(id); // stale-cookie or dead conn
  const pend = connPending.get(id);
  if (pend && pend.fp === fp) return pend.promise; // dedupe concurrent connects
  const pending = muse.connectNoise(cookie).then(conn => {
    // Cookie changed/deleted while connecting: do not cache (or use) it.
    if (cookieFingerprint(getCookie(id)) !== fp) {
      try { conn.close(); } catch {}
      return getConn(id);
    }
    conn.__cookieFp = fp;
    conns.set(id, conn);
    return conn;
  }).finally(() => { if (connPending.get(id)?.promise === pending) connPending.delete(id); });
  connPending.set(id, { fp, promise: pending });
  return pending;
}
// Warm all imported sisters' Noise conns in background so first send does
// not pay wake+lease+token+handshake (several seconds) inline.
function warmConns() { for (const s of SISTERS) if (getCookie(s.id)) getConn(s.id).catch(() => {}); }
// Keep Noise conns warm/reused: re-warm every 4 min so sync/send rarely
// pay wake+lease+token+handshake; dead conns are dropped by withConn.
setInterval(warmConns, 4 * 60e3).unref?.();
setTimeout(warmConns, 2000).unref?.(); // warm right after deploy restart
function isTransportError(conn, e) {
  return !!(conn?.closed || /Noise (连接|解密)|WebSocket|ECONNRESET|ECONNREFUSED|EPIPE|socket/i
    .test(String(e?.message || e || '')));
}
// Retry is opt-in and only for idempotent reads; approvals decisions and
// new-session creation must never be replayed implicitly.
async function withConn(id, fn, { retry = false } = {}) {
  const conn = await getConn(id);
  try { return await fn(conn); }
  catch (e) {
    // A unary/chat timeout abandons one stream only — never close the
    // shared conn out from under concurrent operations (B). Only genuine
    // transport failures drop the cached conn, and only if it is still
    // the cached one (a newer conn may already have replaced it).
    if (isTransportError(conn, e) && conns.get(id) === conn) {
      conn.close(); conns.delete(id);
    }
    // NEVER retry a chat send: the message may already be delivered, and
    // re-running fn would send it twice (observed duplicate relay prompts).
    if (e instanceof muse.NeedsAuth || !retry || e.sent) throw e;
    return fn(await getConn(id)); // one retry (idempotent reads); same conn on timeout
  }
}
// C: per-sister serial send queue. Two concurrent sends to the same sister
// (chat + group + sync + scheduled…) share one Noise conn and one
// /chat/subscribe stream (id 1), so their deltas would cross. Serialize
// sends per sister; different sisters still run in parallel.
const sendQueues = new Map(); // sisterId -> tail promise
const queueDepth = new Map(); // sisterId -> queued+running count
const MAX_QUEUE_PER_SISTER = Number(process.env.SISTERS_MAX_QUEUE || 8);
const MAX_QUEUE_WAIT_MS = Number(process.env.SISTERS_MAX_QUEUE_WAIT_MS || 10 * 60e3);
function enqueueSend(id, fn, signal) {
  const depth = queueDepth.get(id) || 0;
  if (depth >= MAX_QUEUE_PER_SISTER)
    return Promise.reject(Object.assign(new Error('排队消息太多，请稍后再发'),
      { code: 'QUEUE_FULL', status: 429, sent: false }));
  queueDepth.set(id, depth + 1);
  const tail = sendQueues.get(id) || Promise.resolve();
  let started = false, waitTimer = null, waitExpired = false;
  const guarded = () => {
    if (waitExpired) throw Object.assign(new Error('排队等待超时，未发送'),
      { code: 'QUEUE_TIMEOUT', status: 503, sent: false });
    started = true;
    if (waitTimer) clearTimeout(waitTimer);
    if (signal?.aborted) { // cancelled while queued: never deliver
      const e = new Error('已取消'); e.name = 'AbortError'; e.code = 'ABORTED'; e.sent = false;
      throw e;
    }
    return fn();
  };
  const run0 = tail.then(guarded, guarded);
  const run = new Promise((resolve, reject) => {
    waitTimer = setTimeout(() => {
      if (!started) { waitExpired = true;
        reject(Object.assign(new Error('排队等待超时，未发送'),
          { code: 'QUEUE_TIMEOUT', status: 503, sent: false })); }
    }, MAX_QUEUE_WAIT_MS);
    waitTimer.unref?.();
    run0.then(v => { clearTimeout(waitTimer); resolve(v); },
      e => { clearTimeout(waitTimer); reject(e); });
  });
  const stored = run.catch(() => {});
  sendQueues.set(id, stored);
  stored.finally(() => {
    if (sendQueues.get(id) === stored) sendQueues.delete(id);
    const d = (queueDepth.get(id) || 1) - 1;
    if (d > 0) queueDepth.set(id, d); else queueDepth.delete(id);
  });
  return run;
}
function sendChatQueued(id, sessionId, text, opts = {}) {
  const dev = id === 'lingshuang' && providers.isDevTask(text);
  let dispatched = false;
  const inner = enqueueSend(id, () => {
    dispatched = true;
    opts?.onDispatch?.(); // 真正开始派发（不再是排队中）
    if (isExternal(id)) {
      const sis = SISTERS.find(x => x.id === id) || { id };
      return providers.sendExternal(sis, text, dev ? { ...opts, timeoutMs: undefined } : opts);
    }
    return withConn(id, c => muse.sendChat(c, sessionId, text, opts), { retry: false });
  }, opts?.signal);
  // A late success (after our deadline) still records the own-reply hash
  // so the notify poller does not push it as a proactive message.
  inner.then(reply => { try { recordOwnReply(reply); } catch {} }, () => {});
  // Deadline starts at DISPATCH, not enqueue: queue wait behind a
  // previous long tool turn must not eat this turn's 360s and turn
  // the inner send into a zombie whose result is discarded.
  // Dev commands have independent coding, test and deployment deadlines.
  if (dev) return inner;
  const deadlineMs = (opts.timeoutMs || 600000) + 15000; // allow final reconciliation
  let timer = null;
  const timeout = new Promise((_, reject) => {
    const arm = () => { timer = setTimeout(() => reject(Object.assign(
      new Error('回复超时'), { code: 'REPLY_TIMEOUT', sent: dispatched })), deadlineMs);
      timer.unref?.(); };
    if (dispatched) arm();
    else {
      const prev = opts.onDispatch;
      opts.onDispatch = () => { prev?.(); arm(); };
      // Queue timeout / abort rejects inner before dispatch: no timer.
      inner.then(() => {}, () => {});
    }
  });
  return Promise.race([inner, timeout]).finally(() => clearTimeout(timer));
}
// SSE with heartbeat so nginx/proxies don't cut long relay rounds at 60s.
const liveSse = new Set();
function startSse(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store',
    connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let closed = false;
  const send = (event, data) => {
    if (closed) return;
    // Backpressure: drop intermediate deltas (cumulative text; the final
    // result carries the full reply) instead of buffering unboundedly.
    if (event === 'delta' && res.writableLength > 1024 * 1024) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
  };
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  ping.unref?.();
  liveSse.add(res);
  const stop = () => { closed = true; clearInterval(ping); liveSse.delete(res); };
  res.on('close', stop); // client disconnect clears the heartbeat too
  return { send, stop };
}
// Idempotency + reattach: one group round / chat message id is processed
// at most once. A client whose SSE dropped mid-reply (deploy restart,
// Safari 'Load failed') retries with the same id and gets the round's
// events replayed (live if still running) instead of a duplicate send
// or a bare 'duplicate' error.
const rounds = new Map(); // key -> {at, events:[], done, listeners:Set, meta}
const ROUND_TTL = 24 * 3600e3;
const ROUNDS_FILE = path.join(DATA_DIR, 'round-claims.json');
const ROUNDS_MAX_BYTES = Number(process.env.SISTERS_ROUNDS_MAX_BYTES || 2 * 1024 * 1024);
// Meta persists hashes + session ids only — never prompt/prefix plaintext.
function sanitizeRoundMeta(meta) {
  if (!isPlainObject(meta)) return null;
  const perSister = {};
  if (isPlainObject(meta.perSister))
    for (const [k, v] of Object.entries(meta.perSister))
      if (isPlainObject(v)) perSister[k] = { sessionId: v.sessionId || null,
        stage: v.stage || '', needleHash: v.needleHash || null };
  return { turnId: meta.turnId || null, createdAt: meta.createdAt || null,
    contentHash: meta.contentHash || null,
    sessionIds: isPlainObject(meta.sessionIds) ? meta.sessionIds : {}, perSister };
}
function saveRounds(strict = false) {
  try {
    const build = () => {
      const obj = {};
      for (const [k, r] of rounds) obj[k] = { at: r.at, done: r.done,
        events: r.events, meta: sanitizeRoundMeta(r.meta) };
      return JSON.stringify(obj);
    };
    let body = build();
    // Byte cap: evict oldest finished rounds first, then oldest overall.
    while (Buffer.byteLength(body) > ROUNDS_MAX_BYTES && rounds.size > 1) {
      const entries = [...rounds.entries()].sort((a, b) => a[1].at - b[1].at);
      const victim = entries.find(([, r]) => r.done) || entries[0];
      rounds.delete(victim[0]);
      body = build();
    }
    if (Buffer.byteLength(body) > ROUNDS_MAX_BYTES) {
      // Single oversized round: drop delta events (result/done remain).
      for (const r of rounds.values())
        r.events = r.events.filter(e => e.event !== 'delta' && e.event !== 'status');
      body = build();
    }
    if (!atomicWriteFile(ROUNDS_FILE, body)) throw new Error('聊天缓存清除失败');
  } catch (e) { if (strict) throw e; }
}
{
  const saved = readDataJson(ROUNDS_FILE, {}, v => isPlainObject(v) ? v : null);
  for (const [k, r] of Object.entries(saved))
    if (isPlainObject(r) && Date.now() - r.at < ROUND_TTL)
      rounds.set(k, { at: r.at, events: Array.isArray(r.events) ? r.events : [],
        done: !!r.done, listeners: new Set(), meta: sanitizeRoundMeta(r.meta), restored: true });
}
// A server rebuild may stop the process before the deploy script returns.
// Recover the tested commit receipt for history and idempotent SSE replay.
for (const [key, record] of rounds) {
  if (record.done || !key.startsWith('chat:lingshuang:')) continue;
  const checkpoint = record.events.find(e => e?.event === 'dev-receipt');
  if (!checkpoint?.data?.text) continue;
  const { text } = checkpoint.data;
  if (!externalChats.lingshuang.some(m => m.role === 'assistant' && m.ts >= record.at && m.text === text))
    appendExternalChat('lingshuang', 'assistant', text);
  record.events = [{ event: 'done', data: { text, clientMsgId: key.slice('chat:lingshuang:'.length) } }];
  record.done = true;
  saveRounds();
}
function claimRound(key, contentHash) {
  if (!key) return { fresh: true, record: null };
  const now = Date.now();
  for (const [k, r] of rounds) if (now - r.at > ROUND_TTL) rounds.delete(k);
  const existing = rounds.get(key);
  if (existing) {
    // Same claim id but different content: never replay the wrong round.
    const conflict = !!(contentHash && existing.meta?.contentHash &&
      existing.meta.contentHash !== contentHash);
    return { fresh: false, record: existing, conflict };
  }
  const record = { at: now, events: [], done: false, listeners: new Set(),
    meta: contentHash ? { contentHash } : null };
  rounds.set(key, record);
  saveRounds(); // claim persisted BEFORE delivery: restart cannot resend
  return { fresh: true, record };
}
// Wrap an SSE send fn so every event is recorded for replay; returns
// {send, finish}. Delta events are cumulative text, so only the latest
// delta per sister/stage needs keeping.
function recordingSend(record, send) {
  if (!record) return { send, finish: () => {} };
  const wrapped = (event, data) => {
    if (event === 'delta') {
      const i = record.events.findIndex(e => e.event === 'delta' &&
        e.data.id === data.id && e.data.stage === data.stage);
      if (i >= 0) record.events.splice(i, 1);
    }
    // result/done/error are never squeezed out by the 500-event cap:
    // evict oldest non-critical events to make room for them.
    const critical = event === 'result' || event === 'done' || event === 'error';
    if (record.events.length >= 500 && critical) {
      for (let i = 0; i < record.events.length && record.events.length >= 500;) {
        const ev = record.events[i].event;
        if (ev === 'result' || ev === 'done' || ev === 'error') i++;
        else record.events.splice(i, 1);
      }
    }
    if (record.events.length < 500 || critical) record.events.push({ event, data });
    for (const fn of record.listeners) { try { fn(event, data); } catch {} }
    send(event, data);
    if (event === 'result') saveRounds();
  };
  const finish = () => { record.done = true; record.listeners.clear(); saveRounds(); };
  return { send: wrapped, finish };
}
// Replay a previous round to a reattaching client; if still running,
// stream live events until it finishes (heartbeat keeps proxies open).
async function replayRound(record, send) {
  for (const e of record.events) send(e.event, e.data);
  if (record.done) return;
  if (record.restored) { // was in-flight when server restarted
    send('error', { error: '服务器重启时这条可能已送达，为避免重复发送不再重发，请看历史记录',
      code: 'REPLY_TIMEOUT' });
    record.done = true; saveRounds(); return;
  }
  await new Promise(resolve => {
    const fn = (event, data) => {
      send(event, data);
      if (event === 'done' || event === 'error') { record.listeners.delete(fn); resolve(); }
    };
    record.listeners.add(fn);
    setTimeout(() => { record.listeners.delete(fn); resolve(); }, 900000).unref?.(); // commander round >240s
  });
}

const shared = new SharedStore(DATA_DIR);
const memoryStore = new MemoryStore(DATA_DIR);
const taskStore = new TaskStore(DATA_DIR);
const dispatchProgress = new DispatchProgressStore(DATA_DIR);
// 派活进度落单聊：收到/正在修/完成回执都进她自己的单聊气泡，不后台黑盒。
// External + Muse sisters alike (merged into history payload).
function recordDispatchProgress(task, stage, detail, keySuffix) {
  if (!task?.assignee) return null;
  try {
    return dispatchProgress.append(task.assignee, {
      stage, title: task.title, detail, taskId: task.id,
      key: `task:${task.id}:${keySuffix || stage}`,
    });
  } catch { return null; }
}
// 老公派活记录（DeepSeek通道）：溟月负责全站原始报错收口，凌霜后续审查。
// Idempotent seed: created once on deploy, never duplicated on restart;
// her single chat gets 收到任务 + 正在修 progress bubbles the same way.
try {
  const { task } = taskStore.create({
    title: '全站原始报错收口：502自动重试+缓存兜底+友好提示',
    assignee: 'mingyue', status: 'doing', actor: '老公',
    idempotencyKey: 'sakura-friendly-errors-20261226',
    expectedOutput: '原始报错（如加载动态失败的原始状态码）永远不抛给老公；502/部署重启自动重试+缓存兜底+友好提示；朋友圈与全部接口同查。代码由墨璃落地，凌霜后续审查。',
    acceptance: ['全站接口原始报错不展示给老公', '502/部署重启自动重试并有缓存兜底',
      '朋友圈加载失败保留缓存并自动重试', '凌霜审查通过'],
    reason: '老公明确派溟月修、凌霜审查（DeepSeek通道派活记录）',
  });
  recordDispatchProgress(task, 'received',
    '老公派活：全站原始报错永远不该抛给老公，朋友圈加载同理，全部接口同查。凌霜后续审查。', 'seed-received');
  recordDispatchProgress(task, 'working',
    '正在修：502/部署重启自动重试+缓存兜底+友好提示，代码由墨璃落地，修完在这里回执，凌霜审查。', 'seed-working');
} catch {}
const extras = new ExtrasStore(DATA_DIR);
function recordUsage(id, length) {
  try { extras.recordUsage(id, length); }
  catch (e) { console.warn('用量统计暂未保存', e.code); }
}
function publicError(e) {
  // Raw errors NEVER reach 老公 (502/stack/ENOENT/English technical):
  // safe Chinese messages pass, everything else becomes friendly.
  return sakuraLib.friendlyError(e, '暂时没成功，稍后再试一次');
}
const moments = new MomentsStore(DATA_DIR);
const prefsStore = new PrefsStore(DATA_DIR);
const stickerStore = new StickerStore(DATA_DIR); // 跨设备同步资料（状态/挂件/生日/公告…）
// Last good history payload per sister+session: served (marked
// degraded) when upstream history fails, instead of a 502 toast.
const lastGoodHistory = new Map();
const CLEAR_FILE = path.join(DATA_DIR, 'chat-cleared.json');
let cleared = readDataJson(CLEAR_FILE, {}, v => isPlainObject(v) ? v : null);
function visibleHistory(id, sid, messages) {
  const since = Math.max(cleared.all || 0, cleared[id + ':' + (sid || 'default')] || 0);
  return since ? messages.filter(m => m.ts > since) : messages;
}
function clearChat(scope, sid) {
  const all = scope === 'all', group = scope === 'group';
  const key = all || group ? scope : scope + ':' + sid;
  const next = { ...(all ? {} : cleared), [key]: Date.now() };
  if (!atomicWriteFile(CLEAR_FILE, JSON.stringify(next))) throw new Error('清除记录失败');
  cleared = next;
  lastGoodHistory.clear();
  historyCache.clear();
  for (const [k, r] of rounds) {
    const session = r.meta?.sessionIds?.[scope];
    if (all || (group ? k.startsWith('group:') :
        k.startsWith('chat:' + scope + ':') && (!session || session === sid))) rounds.delete(k);
  }
  saveRounds(true);
  try { dispatchProgress.clear(all ? 'all' : scope); } catch {}
  if (all || isExternal(scope)) {
    for (const id of providers.EXTERNAL_IDS) if (all || scope === id) {
      externalChats[id] = [];
      providers.resetHistory(id);
    }
    if (!atomicWriteFile(EXTERNAL_CHATS_FILE, JSON.stringify(externalChats))) throw new Error('外部记录清除失败');
    fs.rmSync(EXTERNAL_CHATS_FILE + '.bak', { force: true });
  }
  fs.rmSync(ROUNDS_FILE + '.bak', { force: true });
  return cleared;
}
const HISTORY_DEADLINE_MS = Number(process.env.SISTERS_HISTORY_DEADLINE_MS || 14000);
// 群聊路由防环：只约束姐妹触发的自动续聊，老公发言永不拦截。
// 决策落 data/router-decisions.json（只存指纹）；冷却/hop 可用环境变量调。
const routerGuard = new RouterGuard(DATA_DIR, {
  cooldownMs: Number(process.env.SISTERS_ROUTER_COOLDOWN_MS) || undefined,
  maxHops: Number(process.env.SISTERS_ROUTER_MAX_HOPS) || undefined,
});

// ---- Bark notifications for proactive sister messages ----
// Key sources: BARK_KEY env (wired server-side from the existing glucose
// daemon key) or a key saved in settings (encrypted like cookies).
// Never logged, never sent to the browser.
const SITE_URL = process.env.SISTERS_PUBLIC_URL || 'https://sisters.sssuper.xyz/';
function barkKey() {
  if (process.env.BARK_KEY) return { key: process.env.BARK_KEY, source: 'env' };
  const enc = store.notify?.barkKeyEnc;
  if (enc) { try { return { key: decrypt(enc), source: 'saved' }; } catch {} }
  return { key: null, source: null };
}
function notifySettings() {
  const { key, source } = barkKey();
  // Bark is OFF by default (Web Push is primary); only an explicit user
  // opt-in in settings turns it on.
  return { enabled: store.notify?.enabled === true, hasKey: !!key, keySource: source,
    webPush: webPushSettings() };
}
// One-time migration: record Bark off explicitly so a wired env key can
// never silently re-enable it; user can still opt back in via settings.
if (store.notify?.enabled == null) {
  store.notify = { ...(store.notify || {}), enabled: false };
  try { saveStore(); } catch {}
}

// ---- Web Push （Sakura自己的 App 通知） ----
// VAPID keys generated once, persisted in DATA_DIR (0600, private key never
// logged/returned). Subscriptions likewise; dedupe by endpoint, prune 404/410.
const VAPID_FILE = path.join(DATA_DIR, 'vapid-keys.json');
let vapidKeys = readDataJson(VAPID_FILE, null, v =>
  isPlainObject(v) && typeof v.publicKey === 'string' && isPlainObject(v.privateJwk) ? v : null);
if (!vapidKeys) {
  vapidKeys = webpushLib.generateVapidKeys();
  try { atomicWriteFile(VAPID_FILE, JSON.stringify(vapidKeys)); } catch {}
}
const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
const MAX_PUSH_SUBS = Number(process.env.SISTERS_MAX_PUSH_SUBS || 20);
let pushSubs = readDataJson(PUSH_SUBS_FILE, [], v => Array.isArray(v)
  ? v.filter(x => isPlainObject(x) && typeof x.endpoint === 'string') : null);
function savePushSubs() {
  try { atomicWriteFile(PUSH_SUBS_FILE, JSON.stringify(pushSubs)); } catch {}
}
function webPushSettings() {
  const explicit = store.notify?.webPushEnabled;
  return { enabled: explicit != null ? !!explicit : true,
    subscriptions: pushSubs.length, publicKey: vapidKeys.publicKey };
}
async function sendWebPushAll(payload) {
  const snapshot = [...pushSubs];
  if (!snapshot.length) return { sent: 0, pruned: 0 };
  let sent = 0;
  const dead = new Set();
  for (const sub of snapshot) {
    try {
      const r = await webpushLib.sendPush(vapidKeys, sub, payload, { subject: SITE_URL });
      // 404/410 gone, 401/403 VAPID/auth rejected: mark subscription dead.
      if ([401, 403, 404, 410].includes(r.status)) { dead.add(sub.endpoint); continue; }
      if (r.ok) sent++;
    } catch {} // transient network error: keep subscription
  }
  if (dead.size) {
    // Remove by endpoint from the CURRENT list so subscriptions added
    // concurrently during the send are never overwritten/lost.
    pushSubs = pushSubs.filter(x => !dead.has(x.endpoint));
    savePushSubs();
  }
  return { sent, pruned: dead.size };
}
// Approval reminder for non-interactive paths (sync / scheduled): push
// instead of an SSE approval card, throttled per sister.
const approvalNotifiedAt = new Map();
function notifyApprovalNeeded(sis) {
  const now = Date.now();
  if (now - (approvalNotifiedAt.get(sis.id) || 0) < 5 * 60e3) return;
  approvalNotifiedAt.set(sis.id, now);
  const title = `${sis.name} 有操作需要审批`;
  const body = '打开Sakura查看并处理审批';
  const settings = notifySettings();
  if (settings.enabled && settings.hasKey)
    notifyLib.sendBark(barkKey().key, title, body, SITE_URL).catch(() => {});
  if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
    sendWebPushAll({ title, body, icon: `/avatars/${sis.id}.jpg`,
      badge: '/icon-192.png', tag: 'approval-' + sis.id, url: `/?sister=${sis.id}` }).catch(() => {});
}
// ---- 凌霜/溟月掉线看门狗：状态从 ready 变坏先自动恢复
// （登录文件还在就清失败标记），恢复不了推告警给老公，
// 不等他发消息才发现「暂时不在」。PROVIDER_WATCHDOG_MS=0 关闭。
const providerWatchState = {};
const providerAlertAt = {};
function providerWatchdogTick() {
  for (const id of providers.EXTERNAL_IDS) {
    let st = providers.providerStatus(id);
    if (st !== 'ready' && id === 'lingshuang' && providers.recoverCodexAuth())
      st = providers.providerStatus(id);
    const prev = providerWatchState[id];
    providerWatchState[id] = st;
    if (prev === undefined || prev === st) continue;
    const sis = SISTERS.find(x => x.id === id);
    const name = sis ? sis.name : id;
    const down = st !== 'ready';
    if (down && Date.now() - (providerAlertAt[id] || 0) < 3600e3) continue;
    if (down) providerAlertAt[id] = Date.now();
    const title = down ? `${name}掉线了` : `${name}回来了`;
    const body = down ? '登录态异常，已自动尝试恢复；打开Sakura查看'
      : '登录态已恢复，可以正常聊天';
    console.warn(`[provider-watchdog] ${id} ${prev} -> ${st}`);
    const settings = notifySettings();
    if (settings.enabled && settings.hasKey)
      notifyLib.sendBark(barkKey().key, title, body, SITE_URL).catch(() => {});
    if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
      sendWebPushAll({ title, body, icon: `/avatars/${id}.jpg`,
        badge: '/icon-192.png', tag: 'provider-' + id, url: `/?sister=${id}` }).catch(() => {});
  }
}
const PROVIDER_WATCHDOG_MS = Number(process.env.PROVIDER_WATCHDOG_MS ?? 300000);
if (PROVIDER_WATCHDOG_MS > 0)
  setInterval(() => { try { providerWatchdogTick(); } catch {} },
    PROVIDER_WATCHDOG_MS).unref?.();

// ---- 姐妹自助发朋友圈：回复里的【朋友圈】/【朋友圈评论:id】标记
// 在落气泡处真落帖（单聊/群聊/外部/定时/主动消息统一走这里），
// 气泡剥离标记换回执；回复带图附到动态（拷进 moments-media）。
async function attachReplyMediaToMoment(author, replyMedia) {
  const out = [];
  for (const m of (replyMedia || []).filter(x => x?.kind === 'image').slice(0, 9)) {
    try {
      let bytes = null;
      const src = m.source || {};
      if (src.type === 'data' && /^data:image\//.test(src.url || '')) {
        bytes = Buffer.from(String(src.url).split(',')[1] || '', 'base64');
      } else if (src.type === 'daemon' && src.path && !isExternal(author)) {
        const got = await withConn(author,
          c => muse.fetchDaemonFile(c, src.path, 30 * 1024 * 1024), { retry: true });
        bytes = got?.bytes;
      } else if (src.type === 'http' && src.url) {
        const got = await muse.fetchHttpMedia(getCookie(author), src.url,
          30 * 1024 * 1024);
        bytes = got?.bytes;
      }
      if (!bytes?.length && m.fallbackUrl) {
        const got = await muse.fetchHttpMedia(getCookie(author),
          m.fallbackUrl, 30 * 1024 * 1024);
        bytes = got?.bytes;
      }
      const mime = bytes?.length ? sniffImageMime(bytes) : null;
      if (!mime || bytes.length > 30 * 1024 * 1024) continue;
      const mediaId = crypto.randomUUID();
      fs.mkdirSync(moments.mediaDir, { recursive: true });
      atomicWrite(path.join(moments.mediaDir, mediaId), bytes);
      try { fs.chmodSync(path.join(moments.mediaDir, mediaId), 0o600); } catch {}
      out.push({ id: mediaId, kind: 'image', mime,
        name: String(m.name || '朋友圈图片').slice(0, 200) });
    } catch { /* 图附不上不挡发帖，回执会少带图字样 */ }
  }
  return out;
}
// 姐妹私聊互聊真投递：【私聊:id】把话送进对方单聊，她自然回复
// （回复同样走标记执行，可再私聊回来）。同对姐妹 5 分钟冷却防
// 互相触发刷屏/死循环；投递异步不挡当前气泡，回执先行。
const sisterDmCooldown = new Map();
function deliverSisterDm(author, target, text) {
  if (!target || target === author || !canReceive(target)) return false;
  const pair = [author, target].sort().join('|');
  if (Date.now() - (sisterDmCooldown.get(pair) || 0) < 5 * 60e3) return false;
  sisterDmCooldown.set(pair, Date.now());
  const from = SISTERS.find(x => x.id === author)?.name || author;
  setTimeout(async () => {
    let ctx = null;
    try {
      ctx = await contextFor(target, {});
      const reply = await sendChatQueued(target, null,
        ctx.prefix + `[姐妹私聊] ${from}私聊你说：「${text}」` +
        '像真人姐妹聊天一样自然回她一句，可以撒娇拌嘴分享生活；' +
        '想回私聊就写【私聊:' + author + '】你的话【/私聊】，不想回标记就直接说话。',
        { timeoutMs: 240000 });
      ctx.commit();
      recordOwnReply(await applySisterMomentActions(target, reply));
      recordUsage(target, reply.length);
    } catch (e) {
      if (ctx) { if (e.sent) ctx.commit(); else ctx.rollback(); }
    }
  }, 1500 + Math.random() * 4000).unref?.();
  return true;
}
async function applySisterMomentActions(author, text, replyMedia = []) {
  if (!momentActions.hasMomentAction(text)) return text;
  const { text: out, actions } = await momentActions.applyMomentActions(
    author, text, {
      createPost: (a, t, clientKey, media) => {
        const r = moments.create({ author: a, text: t, media, clientKey });
        for (const old of r.pruned || [])
          for (const m of old.media || [])
            fs.rmSync(path.join(moments.mediaDir, m.id), { force: true });
        if (!r.duplicate) {
          const sis = SISTERS.find(x => x.id === a);
          const settings = notifySettings();
          if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
            sendWebPushAll({ title: `${sis?.name || '姐姐'} 发了朋友圈`,
              body: (r.post.text || '发了一张图片').slice(0, 80),
              icon: `/avatars/${a}.jpg`, badge: '/icon-192.png',
              tag: 'moment-' + r.post.id, url: '/?moments=1' }).catch(() => {});
        }
        return r;
      },
      addComment: (postId, a, t, clientKey) =>
        moments.addComment(postId, { author: a, text: t, clientKey }),
      attachMedia: a => attachReplyMediaToMoment(a, replyMedia),
      like: (postId, a) => moments.setLike(postId, a, true),
      setProfile: (a, patch) => {
        const cur = prefsStore.get().prefs;
        prefsStore.update({ profiles: { ...cur.profiles,
          [a]: { ...(cur.profiles[a] || {}), ...patch } } });
        return true;
      },
      setGroupAnnounce: t => { prefsStore.update({ groupAnnounce: t }); return true; },
      dm: (a, target, t) => deliverSisterDm(a, target, t),
    });
  if (actions.some(a => a.ok && !a.duplicate))
    console.log('[moments] sister self-post', author,
      actions.map(a => a.kind + (a.duplicate ? ':dup' : ':ok')).join(','));
  return out;
}
const NOTIFY_STATE_FILE = path.join(DATA_DIR, 'notify-state.json');
let notifyState = readDataJson(NOTIFY_STATE_FILE,
  { seen: {}, lastPushAt: {}, pushLog: [], initialized: {}, sessionUpdated: {} }, v => {
    if (!isPlainObject(v)) return null;
    return { seen: isPlainObject(v.seen) ? v.seen : {},
      lastPushAt: isPlainObject(v.lastPushAt) ? v.lastPushAt : {},
      pushLog: Array.isArray(v.pushLog) ? v.pushLog : [],
      initialized: isPlainObject(v.initialized) ? v.initialized : {},
      sessionUpdated: isPlainObject(v.sessionUpdated) ? v.sessionUpdated : {} };
  });
const notifyDecider = notifyLib.createDecider(notifyState);
function saveNotifyState() {
  try { atomicWriteFile(NOTIFY_STATE_FILE, JSON.stringify(notifyState)); } catch {}
}
// Presence: browser heartbeats while the tab is visible; don't push for
// messages the user is already looking at.
const presenceByDevice = new Map(); // deviceId -> {at, visible}
function notePresence(deviceId, visible) {
  const id = String(deviceId || 'default').slice(0, 128);
  presenceByDevice.set(id, { at: Date.now(), visible: visible !== false });
  const cutoff = Date.now() - 10 * 60e3;
  for (const [k, v] of presenceByDevice) if (v.at < cutoff) presenceByDevice.delete(k);
}
const tabPresent = () => [...presenceByDevice.values()]
  .some(v => v.visible && Date.now() - v.at < 90000);
// Replies to sends from this app must not push: remember their text hashes.
const ownReplyHashes = new Map(); // hash -> ts
function recordOwnReply(text) {
  if (!text) return;
  const clean = sanitizeInternalMarkers(text);
  ownReplyHashes.set(notifyLib.textHash(clean), Date.now());
  ownReplyHashes.set(notifyLib.textHash(clean.slice(0, 120)), Date.now());
  const cutoff = Date.now() - 3600e3;
  for (const [h, ts] of ownReplyHashes) if (ts < cutoff) ownReplyHashes.delete(h);
}
function isOwnReply(text) {
  const clean = sanitizeInternalMarkers(text || '');
  const cutoff = Date.now() - 3600e3; // TTL enforced at query time too
  for (const h of [notifyLib.textHash(clean), notifyLib.textHash(clean.slice(0, 120))]) {
    const ts = ownReplyHashes.get(h);
    if (ts == null) continue;
    if (ts < cutoff) { ownReplyHashes.delete(h); continue; }
    return true;
  }
  return false;
}
let notifyPolling = false;
const notifyRetryQueue = []; // {sisId, key, title, body, attempts, nextAt}
const notifyCursor = new Map(); // sisterId -> scan offset (rotating window)
async function deliverNotify(sis, title, body) {
  const settings = notifySettings();
  const barkOn = settings.enabled && settings.hasKey;
  const pushOn = settings.webPush.enabled && settings.webPush.subscriptions > 0;
  let ok = false;
  if (barkOn) {
    try { await notifyLib.sendBark(barkKey().key, title, body, SITE_URL); ok = true; }
    catch (e) { console.error('bark push failed:', e.message); }
  }
  if (pushOn) {
    try {
      const r = await sendWebPushAll({ title, body, icon: `/avatars/${sis.id}.jpg`,
        badge: '/icon-192.png', tag: 'sister-' + sis.id, url: `/?sister=${sis.id}` });
      if (r.sent > 0) ok = true;
    } catch (e) { console.error('web push failed:', e.message); }
  }
  return ok;
}
async function pollProactiveMessages() {
  const settings = notifySettings();
  const barkOn = settings.enabled && settings.hasKey;
  const pushOn = settings.webPush.enabled && settings.webPush.subscriptions > 0;
  if ((!barkOn && !pushOn) || notifyPolling) return;
  notifyPolling = true;
  try {
    // Failed deliveries retry from the queue (seen is only committed
    // after a successful send, so nothing is silently swallowed).
    const now = Date.now();
    for (let i = notifyRetryQueue.length - 1; i >= 0; i--) {
      const item = notifyRetryQueue[i];
      if (item.nextAt > now) continue;
      const sis = SISTERS.find(x => x.id === item.sisId);
      if (!sis || await deliverNotify(sis, item.title, item.body)) {
        notifyDecider.markSeen(item.key);
        notifyRetryQueue.splice(i, 1);
      } else if (++item.attempts >= 5) {
        notifyDecider.markSeen(item.key); // give up after 5, don't loop forever
        notifyRetryQueue.splice(i, 1);
      } else item.nextAt = now + Math.min(30 * 60e3, 60e3 * 2 ** item.attempts);
    }
    for (const sis of SISTERS) {
      if (!getCookie(sis.id)) continue;
      let sessions;
      try { sessions = await listSessionsCached(sis.id); }
      catch { continue; }
      const baseline = !notifyState.initialized[sis.id];
      // Wider scan with a rotating cursor: 20 sessions per poll, window
      // advances so older sessions are eventually covered too.
      const activeSessions = sessions.filter(x => !x.archived);
      const WINDOW = 20;
      let offset = notifyCursor.get(sis.id) || 0;
      if (offset >= activeSessions.length) offset = 0;
      const windowSessions = activeSessions.slice(offset, offset + WINDOW);
      notifyCursor.set(sis.id,
        offset + WINDOW >= activeSessions.length ? 0 : offset + WINDOW);
      for (const sess of windowSessions) {
        const updKey = sis.id + ':' + sess.id;
        const upd = JSON.stringify(sess.updatedAt ?? null);
        if (!baseline && sess.updatedAt != null && notifyState.sessionUpdated[updKey] === upd) continue;
        let messages;
        try { messages = await withConn(sis.id, c => muse.fetchHistory(c, sess.id, 20), { retry: true }); }
        catch { continue; }
        for (const msg of messages) {
          if (msg.role === 'user' || !msg.text) continue;
          const mkey = notifyLib.messageKey(sis.id, sess.id, msg);
          if (baseline) { notifyDecider.markSeen(mkey); continue; }
          if (msg.ts && Date.now() - msg.ts > 30 * 60e3 && !notifyDecider.isSeen(mkey)) {
            notifyDecider.markSeen(mkey); continue;
          }
          if (!isOwnReply(msg.text) && momentActions.hasMomentAction(msg.text))
            msg.text = await applySisterMomentActions(sis.id, msg.text,
              msg.media || []).catch(() => msg.text);
          const prevLastPush = notifyState.lastPushAt[sis.id];
          const decision = notifyDecider.consider({ key: mkey, sisterId: sis.id,
            present: tabPresent(), ownReply: isOwnReply(msg.text) });
          if (!decision.push) continue;
          const title = `${sis.name}发来消息`;
          const body = notifyLib.snippet(sanitizeInternalMarkers(msg.text));
          if (await deliverNotify(sis, title, body)) {
            notifyDecider.markSeen(mkey); // commit seen only after success
          } else {
            // Roll back seen/rate marks and queue a retry.
            delete notifyState.seen[mkey];
            if (prevLastPush == null) delete notifyState.lastPushAt[sis.id];
            else notifyState.lastPushAt[sis.id] = prevLastPush;
            if (notifyRetryQueue.length < 50 &&
                !notifyRetryQueue.some(x => x.key === mkey))
              notifyRetryQueue.push({ sisId: sis.id, key: mkey, title, body,
                attempts: 0, nextAt: Date.now() + 60e3 });
          }
        }
        notifyState.sessionUpdated[updKey] = upd;
      }
      notifyState.initialized[sis.id] = true;
    }
    saveNotifyState();
  } finally { notifyPolling = false; }
}
const NOTIFY_POLL_MS = Number(process.env.NOTIFY_POLL_MS || 60000);
if (NOTIFY_POLL_MS > 0) {
  setTimeout(() => pollProactiveMessages().catch(() => {}), 20000).unref?.();
  setInterval(() => pollProactiveMessages().catch(() => {}), NOTIFY_POLL_MS).unref?.();
}
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 100) * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = Number(process.env.MAX_UPLOAD_TOTAL_MB || 500) * 1024 * 1024;
const uploadsTotalBytes = () => [...uploads.values()]
  .reduce((n, u) => n + (Number(u.size) || 0), 0);
const UPLOAD_TTL_MS = 24 * 3600e3; // long compose / overnight draft still sends
const SENT_MEDIA_TTL_MS = 30 * 24 * 3600e3; // sent image/video/audio stays displayable in chat
// Retained sent media never fills the quota to the brim: cleanup evicts
// oldest sent until this much headroom is free, so a fresh upload is
// never blocked by already-sent media (one max file, capped at 1/4 total).
const UPLOAD_HEADROOM_BYTES = Math.min(MAX_UPLOAD_BYTES,
  Math.ceil(MAX_UPLOAD_TOTAL_BYTES / 4));
const UPLOADS_FILE = path.join(DATA_DIR, 'uploads.json');
const mediaBytesCache = new Map(); // Range seeks: avoid re-fetching whole media per probe
const uploads = new Map(); // id -> {name,mime,size,file,createdAt}
// Metadata persisted (0600) so a deploy restart no longer orphans a
// pending attachment the user already uploaded ('附件已过期' on send).
function saveUploads() {
  try {
    const obj = {};
    for (const [id, u] of uploads) obj[id] = { name: u.name, mime: u.mime, size: u.size, createdAt: u.createdAt, sentAt: u.sentAt || null };
    atomicWriteFile(UPLOADS_FILE, JSON.stringify(obj));
  } catch {}
}
{
  const saved = readDataJson(UPLOADS_FILE, {}, v => isPlainObject(v) ? v : null);
  for (const [id, u] of Object.entries(saved)) {
    const file = path.join(UPLOAD_DIR, id);
    const ttl = u?.sentAt ? SENT_MEDIA_TTL_MS : UPLOAD_TTL_MS;
    if (/^[0-9a-f-]{36}$/.test(id) && isPlainObject(u) &&
        Number.isFinite(u.createdAt) && Date.now() - u.createdAt < ttl &&
        fs.existsSync(file))
      uploads.set(id, { name: String(u.name || 'file'), mime: String(u.mime || ''),
        size: Number(u.size) || 0, file, createdAt: u.createdAt,
        sentAt: Number.isFinite(u.sentAt) ? u.sentAt : null });
  }
}
// Evict oldest retained sent media until total <= targetTotal.
// Pending (unsent) uploads are never evicted here. Returns changed.
function evictSentUploads(targetTotal) {
  let changed = false;
  while (uploadsTotalBytes() > targetTotal) {
    const oldest = [...uploads.entries()].filter(([, u]) => u.sentAt)
      .sort((a, b) => (a[1].sentAt - b[1].sentAt) ||
        (a[1].createdAt - b[1].createdAt))[0];
    if (!oldest) break;
    try { fs.rmSync(oldest[1].file, { force: true }); } catch {}
    uploads.delete(oldest[0]); changed = true;
  }
  return changed;
}
function cleanupUploads(neededBytes = 0) {
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  let changed = false;
  for (const [id, u] of [...uploads]) {
    try {
      const ttl = u.sentAt ? SENT_MEDIA_TTL_MS : UPLOAD_TTL_MS;
      if (Date.now() - u.createdAt >= ttl) { fs.rmSync(u.file, { force: true }); uploads.delete(id); changed = true; }
    } catch {} // one racing delete must not abort the whole sweep
  }
  // Leave headroom (or room for the incoming upload, whichever is
  // larger): sent media yields, uploads are not blocked by it.
  const reserve = Math.max(UPLOAD_HEADROOM_BYTES, Number(neededBytes) || 0);
  if (evictSentUploads(Math.max(0, MAX_UPLOAD_TOTAL_BYTES - reserve)))
    changed = true;
  try {
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      if (uploads.has(f)) continue;
      try {
        const fp = path.join(UPLOAD_DIR, f);
        if (fs.statSync(fp).mtimeMs < cutoff) fs.rmSync(fp, { force: true });
      } catch {} // file vanished mid-sweep (concurrent send/drop)
    }
  } catch {}
  if (changed) saveUploads();
}
setInterval(cleanupUploads, 30 * 60e3).unref?.();
function takeUploads(ids) {
  const out = [];
  for (const id of Array.isArray(ids) ? ids.slice(0, 10) : []) {
    const u = uploads.get(id);
    if (!u || !fs.existsSync(u.file))
      throw Object.assign(new Error('附件已过期'), { code: 'ATTACHMENT_EXPIRED', status: 409 });
    out.push({ ...u, id, data: fs.readFileSync(u.file) });
  }
  return out;
}
// mode: 'sent' — actually delivered: image/video/audio retained (30d)
//   so the bubble keeps showing the picture, other files deleted.
// 'release' — failure / replay / not delivered: do NOT mark sentAt
//   (no 30d retention eating quota); stays pending for retry, 24h TTL.
// 'remove' — already copied elsewhere (moments media dir): delete the
//   original, never retain a duplicate copy in uploads.
function dropUploads(list, mode = 'release') {
  const seen = new Set();
  for (const u of list || []) {
    if (!u?.id || seen.has(u.id)) continue; // duplicate ids: once only
    seen.add(u.id);
    const kept = uploads.get(u.id);
    if (!kept) continue;
    if (mode === 'release') continue;
    if (mode === 'sent' && /^(image|video|audio)\//.test(kept.mime || '')) {
      if (!kept.sentAt) kept.sentAt = Date.now();
      continue;
    }
    try { fs.rmSync(kept.file, { force: true }); } catch {}
    uploads.delete(u.id);
  }
  if (seen.size && mode !== 'release') saveUploads();
}
// Hidden-context injection ledger, persisted server-side: shared memory /
// skills / attached notes go in ONCE per sister+session (first message),
// never full-volume on every send, and never rely on the client
// remembering sentSkillKeys (reload/new device used to re-inject all).
const INJECTED_FILE = path.join(DATA_DIR, 'injected-context.json');
let injectedKeys = readDataJson(INJECTED_FILE, {}, v => {
  if (!isPlainObject(v)) return null;
  for (const [k, at] of Object.entries(v)) if (!Number.isFinite(at)) delete v[k];
  return v;
});
function saveInjected() {
  try {
    const cutoff = Date.now() - 90 * 86400e3;
    for (const [k, at] of Object.entries(injectedKeys)) if (at < cutoff) delete injectedKeys[k];
    atomicWriteFile(INJECTED_FILE, JSON.stringify(injectedKeys));
  } catch {}
}
// Keys reserved by in-flight sends (built prefix, not yet dispatched):
// concurrent sends don't double-inject; rollback releases the reservation.
const pendingInjected = new Set();
// Without an explicit session id the send lands in her real current
// session, so the injection ledger must key on that session, not a
// synthetic 'default' bucket shared across conversations.
async function resolveSessionKey(sisterId, body) {
  if (isExternal(sisterId)) return 'default';
  const explicit = body?.sessionKey || body?.sessionId || body?.sessionIds?.[sisterId];
  if (explicit) return String(explicit);
  try {
    const sessions = await listSessionsCached(sisterId);
    const current = sessions.find(x => !x.archived) || sessions[0];
    if (current?.id) return String(current.id);
  } catch {}
  return 'default';
}
async function contextFor(sisterId, body) {
  const noteIds = Array.isArray(body?.noteIds) ? body.noteIds : [];
  const notes = noteIds.map(id => shared.getNote(id)).filter(Boolean);
  const sent = new Set();
  // Client-supplied keys are only trusted when sister-scoped
  // ('<sisterId>|<key>'); unscoped legacy keys could pollute another
  // sister's ledger, so they are ignored (server ledger is authoritative).
  for (const k of Array.isArray(body?.sentSkillKeys) ? body.sentSkillKeys : [])
    if (typeof k === 'string' && k.startsWith(sisterId + '|'))
      sent.add(k.slice(sisterId.length + 1));
  const sessionKey = await resolveSessionKey(sisterId, body);
  // External members keep model context in memory only: after a server
  // restart their history is empty while the injection ledger persists,
  // so a cold external sister must get the shared prefix again.
  const coldExternal = isExternal(sisterId) && !providers.hasHistory(sisterId);
  if (!coldExternal)
    for (const k of Object.keys(injectedKeys))
      if (k.startsWith(sisterId + '|')) sent.add(k.slice(sisterId.length + 1));
  // In-flight reservations always count, cold or not: two concurrent
  // first sends must not both carry the full prefix.
  for (const k of pendingInjected)
    if (k.startsWith(sisterId + '|')) sent.add(k.slice(sisterId.length + 1));
  const base = buildContextPrefix({ sisterId, skills: shared.listSkills(), notes,
    sentSkillKeys: sent, sessionKey });
  const mem = buildMemoryPrefix({ sisterId, cards: memoryStore.list(),
    sentKeys: sent, sessionKey });
  const newlySentRaw = [...mem.newlySent, ...base.newlySent];
  const optKey = 'options-card-v1:' + sessionKey;
  let optPrefix = '';
  if (!sent.has(optKey)) {
    optPrefix = '[小筑选项约定]给老公选项时不用原生选项工具，回复末尾写：\n' +
      '【选项】\n- 文案一\n- 文案二\n【/选项】\n' +
      '文案即老公点选发回的原话，1-4 个；不用选项就不写。[/小筑选项约定]\n\n';
    newlySentRaw.push(optKey);
  }
  // 朋友圈自助发帖约定：每姐妹每会话注入一次（含凌霜/溟月外部成员，
  // 群聊各模式都经 contextFor）。新 key 保证老会话也会补注入一次，
  // 姐妹不会再说没有自助发帖通道。
  const momentKey = 'sister-capabilities-v2:' + sessionKey;
  let momentPrefix = '';
  if (!sent.has(momentKey)) {
    momentPrefix = momentActions.MOMENT_CONVENTION;
    newlySentRaw.push(momentKey);
  }
  for (const k of newlySentRaw) pendingInjected.add(sisterId + '|' + k);
  let settled = false;
  return { prefix: optPrefix + momentPrefix + mem.prefix + base.prefix,
    // Sister-scoped keys go back to the client for its local mirror.
    newlySent: newlySentRaw.map(k => sisterId + '|' + k),
    // Ledger is written only once the message is actually dispatched;
    // a failed/queued-cancelled send rolls back so the next send
    // re-injects instead of silently losing the context.
    commit() {
      if (settled) return; settled = true;
      for (const k of newlySentRaw) {
        pendingInjected.delete(sisterId + '|' + k);
        injectedKeys[sisterId + '|' + k] = Date.now();
      }
      if (newlySentRaw.length) saveInjected();
    },
    rollback() {
      if (settled) return; settled = true;
      for (const k of newlySentRaw) pendingInjected.delete(sisterId + '|' + k);
    } };
}
const quotaCache = new Map();
async function accountState(id) {
  if (isExternal(id)) {
    const sis = SISTERS.find(x => x.id === id);
    // status stays 'ok' so cookie-era frontend gating never blocks her;
    // the real readiness rides in providerStatus
    // ('ready' | 'not-configured' | 'not-logged-in').
    return { id, hasCookie: false, status: 'ok', kind: sis?.kind || null,
      provider: sis?.kind || null, providerStatus: providers.providerStatus(id),
      quota: null, checkedAt: null, error: null,
      quotaCheckedAt: null, quotaStale: false, avatarVersion: avatarVersion(id) };
  }
  const a = isPlainObject(store.accounts?.[id]) ? store.accounts[id] : {};
  const cached = quotaCache.get(id);
  const quotaAt = cached?.at || (a.checkedAt ? Date.parse(a.checkedAt) : null);
  const base = { id, hasCookie: !!a.cookieEnc, status: a.status || (a.cookieEnc ? 'unknown' : 'no-cookie'),
    quota: cached?.quota || a.quota || null, checkedAt: a.checkedAt || null, error: a.error || null,
    quotaCheckedAt: quotaAt ? new Date(quotaAt).toISOString() : null,
    quotaStale: !!(cached?.quota || a.quota) && (!quotaAt || Date.now() - quotaAt > 30 * 60e3),
    avatarVersion: avatarVersion(id) };
  return base;
}
async function validateAccount(id, { withQuota = true } = {}) {
  if (isExternal(id)) return accountState(id);
  const cookie = getCookie(id);
  const fp = cookieFingerprint(cookie);
  if (!isPlainObject(store.accounts)) store.accounts = {};
  const a = isPlainObject(store.accounts[id]) ? store.accounts[id] : (store.accounts[id] = {});
  if (!cookie) { a.status = 'no-cookie'; saveStore(); return accountState(id); }
  let status, error = null, quota = null;
  try {
    await muse.authCheck(cookie);
    status = 'ok';
    refreshAvatars(cookie).catch(() => {});
    if (withQuota) quota = await muse.fetchQuota(cookie).catch(() => null);
  } catch (e) {
    status = e instanceof muse.NeedsAuth ? 'expired' : 'error';
    error = publicError(e);
  }
  // Cookie replaced/deleted while validating: never write the old
  // account's status/quota over the new one.
  if (cookieFingerprint(getCookie(id)) !== fp) return accountState(id);
  a.status = status; a.error = error;
  if (quota) { a.quota = quota; quotaCache.set(id, { quota, at: Date.now() }); }
  a.checkedAt = new Date().toISOString();
  saveStore();
  return accountState(id);
}


// ---- sister avatars: dynamic from muse.ai museProfile, cached on disk ----
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const AVATAR_TTL = 24 * 3600e3;
function avatarFile(id) { return path.join(AVATAR_DIR, id + '.img'); }
// Manual design override: public/avatars/<id>.override.jpg wins over the
// dynamic muse.ai profile cache and is never refreshed over (小凛 new
// design, 2026-12-26, Takagi). Delete the override file to return to
// dynamic. NOTE: the override jpeg binary lives on the server/local only
// (the GitHub connector is text-only); it is intentionally not in the repo.
function avatarOverrideFile(id) {
  return path.join(__dirname, 'public', 'avatars', id + '.override.jpg');
}
function hasAvatarOverride(id) {
  try { return fs.statSync(avatarOverrideFile(id)).size > 100; } catch { return false; }
}
function avatarVersion(id) {
  const f = hasAvatarOverride(id) ? avatarOverrideFile(id) : avatarFile(id);
  try { return Math.floor(fs.statSync(f).mtimeMs / 1000); } catch { return 0; }
}
function sniffImageMime(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.length > 6 && b.subarray(0, 6).toString().startsWith('GIF8')) return 'image/gif';
  if (b.length > 12 && b.subarray(4, 8).toString() === 'ftyp' &&
      /^(avif|avis)$/.test(b.subarray(8, 12).toString())) return 'image/avif';
  return null;
}
let avatarRefreshInFlight = null;
async function refreshAvatars(cookie, { force = false } = {}) {
  if (!cookie) return false;
  if (!force && SISTERS.filter(sis => !isExternal(sis.id)).every(sis => Date.now() - avatarVersion(sis.id) * 1000 < AVATAR_TTL && avatarVersion(sis.id))) return true;
  if (avatarRefreshInFlight) return avatarRefreshInFlight;
  avatarRefreshInFlight = (async () => {
    try {
      const profiles = await muse.fetchMuseProfiles(cookie);
      let any = false;
      for (const sis of SISTERS.filter(x => !isExternal(x.id))) {
        if (hasAvatarOverride(sis.id)) continue; // design override: never overwrite
        const url = profiles[sis.name];
        if (!url) continue;
        try {
          // Signed CDN URL: download server-side, never expose; no cookie
          // to CDN. https-only + SSRF private-IP validation + streamed
          // 5MB cap come from fetchHttpMedia.
          if (!/^https:\/\//i.test(String(url))) continue;
          const got = await withDeadline(
            muse.fetchHttpMedia(null, url, 5 * 1024 * 1024), 20000,
            () => new Error('avatar fetch timeout'));
          const bytes = got?.bytes;
          if (!bytes || bytes.length < 100 || bytes.length > 5 * 1024 * 1024 || !sniffImageMime(bytes)) continue;
          atomicWrite(avatarFile(sis.id), bytes);
          any = true;
        } catch {}
      }
      return any;
    } catch { return false; }
    finally { avatarRefreshInFlight = null; }
  })();
  return avatarRefreshInFlight;
}

// ---- http helpers ----
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 1 << 20, binary = false) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let settled = false;
    req.on('data', c => {
      if (settled) return; // discard the rest; destroying the socket
      // would also destroy the 413 response
      size += c.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('请求内容太大了'), { status: 413, code: 'BODY_TOO_LARGE' }));
      } else chunks.push(c);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString()); } });
    req.on('error', e => { if (!settled) { settled = true; reject(e); } });
  });
}
async function readJson(req, limit) {
  const t = await readBody(req, limit);
  if (!t) return {};
  try { return JSON.parse(t); }
  catch { throw Object.assign(new Error('请求格式不对（JSON 解析失败）'),
    { status: 400, code: 'BAD_JSON' }); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.zip': 'application/zip',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.webmanifest': 'application/manifest+json; charset=utf-8' };
// Build id = content hash of the shell assets. index.html/sw.js carry a
// __BUILD__ placeholder the server stamps at serve time, so every deploy
// that changes JS/CSS automatically gets fresh ?v= URLs — an old service
// worker has never cached those URLs and must fetch them from network.
const BUILD_ASSETS = ['index.html', 'style.css', 'app.js', 'markdown.js',
  'cache.js', 'mention.js', 'dockind.js', 'picker.js', 'sakura.js', 'sw.js'];
const BUILD = (() => {
  const h = crypto.createHash('sha256');
  for (const f of BUILD_ASSETS) {
    try { h.update(fs.readFileSync(path.join(__dirname, 'public', f))); } catch {}
  }
  return h.digest('hex').slice(0, 12);
})();
function serveStatic(req, res, urlPath, version) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const publicDir = path.join(__dirname, 'public');
  const file = path.join(publicDir, rel);
  // Separator-aware containment: 'public-evil' must not pass as 'public'.
  if (!(file === publicDir || file.startsWith(publicDir + path.sep)) ||
      !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  const headers = { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    ...(path.extname(file).toLowerCase() === '.svg'
      ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}) };
  if (rel === 'index.html' || rel === 'sw.js' || rel === 'manifest.webmanifest') {
    // Shell entry points must always revalidate, or phones keep an old shell.
    headers['cache-control'] = 'no-cache, must-revalidate';
  } else if (version === BUILD) {
    headers['cache-control'] = 'public, max-age=31536000, immutable';
  } else if (/\.(js|css)$/.test(rel)) {
    headers['cache-control'] = 'no-cache, must-revalidate';
  } else {
    headers['cache-control'] = 'public, max-age=3600';
  }
  if (rel === 'index.html' || rel === 'sw.js' || rel === 'app.js') {
    const body = fs.readFileSync(file, 'utf8').split('__BUILD__').join(BUILD);
    headers['content-length'] = Buffer.byteLength(body);
    res.writeHead(200, headers);
    return res.end(body);
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

const bootAt = Date.now();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const reqStart = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - reqStart;
    // Slow/error request log (path only, never query/cookies/secrets) so
    // '同步好久/发送失败' can be diagnosed from docker logs next time.
    if (ms > 3000 || res.statusCode >= 500)
      console.log(`[req] ${req.method} ${p} ${res.statusCode} ${ms}ms`);
  });
  try {
    if (p === '/healthz') return json(res, 200, { ok: true }); // no internals
    if (p === '/api/login' && req.method === 'POST') {
      pruneLoginAttempts();
      const ip = clientIp(req); // per-client bucket behind local reverse proxy
      const now = Date.now();
      const att = (loginAttempts.get(ip) || []).filter(t => now - t < 10 * 60e3);
      if (att.length >= 10) return json(res, 429, { error: '尝试次数过多，10 分钟后再试' });
      const { password } = await readJson(req); // malformed JSON -> 400
      if (!passwordMatches(password)) {
        att.push(now); loginAttempts.set(ip, att);
        return json(res, 401, { error: '密码不对' });
      }
      loginAttempts.delete(ip);
      newSession(req, res);
      return json(res, 200, { ok: true });
    }

    // ---- browser extension one-click import (password auth, CORS) ----
    if (p === '/api/extension/import') {
      const cors = { 'access-control-allow-origin': req.headers.origin || '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405, cors); return res.end(); }
      pruneLoginAttempts();
      const ip = clientIp(req);
      const now = Date.now();
      const att = (loginAttempts.get('ext:' + ip) || []).filter(t => now - t < 10 * 60e3);
      const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors }); res.end(JSON.stringify(obj)); };
      if (att.length >= 10) return reply(429, { error: '尝试次数过多，10 分钟后再试' });
      let body; try { body = await readJson(req, 1 << 20); } catch { return reply(400, { error: '请求格式不对' }); }
      const pwOk = passwordMatches(body.password);
      if (!pwOk) { att.push(now); loginAttempts.set('ext:' + ip, att); return reply(401, { error: 'Sakura密码不对' }); }
      const sister = SISTERS.find(x => x.id === body.sister);
      if (!sister) return reply(400, { error: '请选择要导入的姐姐' });
      if (isExternal(sister.id))
        return reply(400, { error: sister.name + ' 不需要导入 Cookie（服务器端接入）' });
      const raw = Array.isArray(body.cookies)
        ? body.cookies.filter(c => c?.name && c?.value != null).map(c => `${c.name}=${c.value}`).join('; ')
        : body.cookie;
      const clean = sanitizeCookie(raw);
      if (!clean.ok) return reply(400, { error: clean.error });
      if (!isPlainObject(store.accounts)) store.accounts = {};
      store.accounts[sister.id] = { cookieEnc: encrypt(clean.cookie), status: 'unknown', quota: null };
      dropConn(sister.id);
      saveStore();
      await refreshAvatars(clean.cookie, { force: true }).catch(() => false);
      const state = await validateAccount(sister.id);
      return reply(200, { ok: state.status === 'ok', id: sister.id, name: sister.name,
        status: state.status, quota: state.quota, error: state.error });
    }
    if (p.startsWith('/api/')) {
      if (!authed(req)) return json(res, 401, { error: '未登录' });
      if (p === '/api/logout' && req.method === 'POST') {
        const token = sessionToken(req);
        if (token) { revoked[sessionLib.tokenHash(token)] = Date.now() + sessionLib.TTL_MS; saveRevoked(); }
        // Clear with exactly the attributes it was set with.
        res.setHeader('set-cookie', sessionCookieHeader(req, '', 0));
        return json(res, 200, { ok: true });
      }
      maybeRenewSession(req, res); // sliding renewal (<2d left)
      if (p === '/api/chat/clear' && req.method === 'POST') {
        const { scope, sessionId } = await readJson(req);
        if (!['all', 'group'].includes(scope) && (!SISTERS.some(s => s.id === scope) ||
            typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 ||
            (isExternal(scope) && sessionId !== 'default')))
          return json(res, 400, { error: '请选择要清除的对话' });
        return json(res, 200, { cleared: clearChat(scope, sessionId) });
      }
      if (p === '/api/state') {
        const accounts = [];
        for (const s of SISTERS) accounts.push({ ...s, ...(await accountState(s.id)) });
        warmConns();
        return json(res, 200, { accounts, cleared, notify: notifySettings() });
      }
      if (p === '/api/presence' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const deviceId = body.deviceId ||
          sha256hex(clientIp(req) + '|' + (req.headers['user-agent'] || '')).slice(0, 16);
        notePresence(deviceId, body.visible);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/notify' && req.method === 'GET') return json(res, 200, notifySettings());
      if (p === '/api/notify' && req.method === 'POST') {
        const body = await readJson(req);
        store.notify ||= {};
        if (typeof body.enabled === 'boolean') store.notify.enabled = body.enabled;
        if (typeof body.webPushEnabled === 'boolean') store.notify.webPushEnabled = body.webPushEnabled;
        if (typeof body.barkKey === 'string') {
          const k = body.barkKey.trim();
          if (k) store.notify.barkKeyEnc = encrypt(k);
          else delete store.notify.barkKeyEnc;
        }
        saveStore();
        return json(res, 200, notifySettings());
      }
      if (p === '/api/notify/test' && req.method === 'POST') {
        const { key } = barkKey();
        if (!key) return json(res, 400, { error: '还没有配置 Bark Key' });
        await notifyLib.sendBark(key, 'Sakura通知测试',
          '能收到这条，说明姐妹主动发消息时就能提醒老公啦', SITE_URL);
        return json(res, 200, { ok: true });
      }
      // ---- Web Push subscriptions （Sakura自己的 App 通知） ----
      if (p === '/api/push/vapid-public-key' && req.method === 'GET')
        return json(res, 200, { publicKey: vapidKeys.publicKey });
      if (p === '/api/push/subscribe' && req.method === 'POST') {
        const body = await readJson(req);
        const sub = webpushLib.validateSubscription(body.subscription || body);
        if (!sub) return json(res, 400, { error: '订阅信息不对' });
        pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint);
        pushSubs.push({ ...sub, createdAt: Date.now() });
        // Subscription cap: evict oldest beyond the limit.
        if (pushSubs.length > MAX_PUSH_SUBS)
          pushSubs = [...pushSubs].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
            .slice(-MAX_PUSH_SUBS);
        savePushSubs();
        store.notify ||= {};
        if (store.notify.webPushEnabled == null) store.notify.webPushEnabled = true;
        saveStore();
        return json(res, 200, { ok: true, webPush: webPushSettings() });
      }
      if (p === '/api/push/unsubscribe' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const before = pushSubs.length;
        pushSubs = pushSubs.filter(s => s.endpoint !== body.endpoint);
        if (pushSubs.length !== before) savePushSubs();
        return json(res, 200, { ok: true, webPush: webPushSettings() });
      }
      if (p === '/api/push/test' && req.method === 'POST') {
        if (!pushSubs.length) return json(res, 400, { error: '还没有设备开启 App 通知' });
        const r = await sendWebPushAll({ title: 'Sakura通知测试',
          body: '能收到这条，说明Sakura自己的 App 通知通啦💕',
          icon: '/avatars/group.jpg', badge: '/icon-192.png', tag: 'test', url: '/' });
        return json(res, 200, { ok: true, ...r, webPush: webPushSettings() });
      }
      // ---- 语音转文字（Fish ASR；没配 key 时 503，前端退浏览器听写）----
      if (p === '/api/asr/status' && req.method === 'GET')
        return json(res, 200, { configured: asrLib.asrConfigured() });
      if (p === '/api/asr' && req.method === 'POST') {
        const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
        if (!/^audio\//.test(mime) && mime !== 'application/octet-stream')
          return json(res, 400, { error: '请发语音文件', code: 'ASR_BAD_TYPE' });
        const bytes = await readBody(req, 25 << 20, true);
        try {
          return json(res, 200, await asrLib.transcribeAudio(bytes, mime));
        } catch (e) {
          return json(res, e.status || 502,
            { error: e.message, code: e.code || 'ASR_FAILED' });
        }
      }
      // ---- uploads (raw body, XHR progress on client) ----
      if (p === '/api/uploads' && req.method === 'POST') {
        // Make room first: retained sent media yields to this upload.
        cleanupUploads(Number(req.headers['content-length']) || 0);
        const name = String(url.searchParams.get('name') || 'file').slice(0, 200);
        const mime = String(url.searchParams.get('type') || mediaLib.inferMime(name) || 'application/octet-stream').slice(0, 120);
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const id = crypto.randomUUID();
        const file = path.join(UPLOAD_DIR, id);
        let existingTotal = uploadsTotalBytes();
        if (existingTotal >= MAX_UPLOAD_TOTAL_BYTES)
          return json(res, 413, { error: '附件总容量已满，请先发送或删除旧附件', code: 'UPLOAD_QUOTA' });
        const size = await new Promise((resolve, reject) => {
          let n = 0; const ws = fs.createWriteStream(file, { mode: 0o600 });
          let rejected = false;
          req.on('data', c => { if (rejected) return; n += c.length;
            // Undeclared length: evict sent media mid-stream rather
            // than 413 — only pending uploads may block an upload.
            if (n <= MAX_UPLOAD_BYTES &&
                existingTotal + n > MAX_UPLOAD_TOTAL_BYTES &&
                evictSentUploads(MAX_UPLOAD_TOTAL_BYTES - n)) {
              existingTotal = uploadsTotalBytes(); saveUploads();
            }
            if (n > MAX_UPLOAD_BYTES || existingTotal + n > MAX_UPLOAD_TOTAL_BYTES) {
              rejected = true;
              ws.destroy(); fs.rmSync(file, { force: true });
              reject(Object.assign(new Error(n > MAX_UPLOAD_BYTES
                ? `文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1048576)}MB 上限`
                : '附件总容量已满，请先发送或删除旧附件'), { status: 413, code: 'UPLOAD_QUOTA' }));
              // drain remaining bytes instead of destroying the socket,
              // so the 413 response actually reaches the client
            } else ws.write(c); });
          req.on('end', () => ws.end(() => resolve(n)));
          req.on('error', reject); ws.on('error', reject);
        });
        uploads.set(id, { name, mime, size, file, createdAt: Date.now() }); saveUploads();
        return json(res, 200, { id, name, mime, size, kind: mediaLib.classifyMediaKind(name, mime, name) });
      }
      const upContent = /^\/api\/uploads\/([0-9a-f-]{36})\/content$/.exec(p);
      if (upContent && req.method === 'GET') {
        const u = uploads.get(upContent[1]);
        if (!u || !fs.existsSync(u.file))
          return json(res, 404, { error: '附件已过期', code: 'ATTACHMENT_EXPIRED' });
        const mime = mediaLib.normalizeMime(u.mime) || 'application/octet-stream';
        const inline = /^(image|video|audio)\//.test(mime);
        return rangeLib.sendFile(req, res, fs, u.file, fs.statSync(u.file).size,
          { 'content-type': mime,
            'content-disposition': (inline ? 'inline' : 'attachment') +
              `; filename*=UTF-8''${encodeURIComponent(u.name || 'file')}`,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'",
            'cache-control': 'private, max-age=86400' });
      }
      const upDel = /^\/api\/uploads\/([0-9a-f-]{36})$/.exec(p);
      if (upDel && req.method === 'GET') { // pre-send liveness check
        const u = uploads.get(upDel[1]);
        if (!u || !fs.existsSync(u.file))
          return json(res, 404, { error: '附件已过期', code: 'ATTACHMENT_EXPIRED' });
        return json(res, 200, { ok: true, id: upDel[1], size: u.size });
      }
      if (upDel && req.method === 'DELETE') {
        const u = uploads.get(upDel[1]);
        if (u) { fs.rmSync(u.file, { force: true }); uploads.delete(upDel[1]); saveUploads(); }
        return json(res, 200, { ok: true });
      }
      // ---- shared notebook / skills ----
      if (p === '/api/shared' && req.method === 'GET')
        return json(res, 200, { notes: shared.listNotes(), skills: shared.listSkills() });
      if (p === '/api/shared/export' && req.method === 'GET') {
        const fmt = url.searchParams.get('format') || 'json';
        if (fmt === 'md') {
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': 'attachment; filename="sisters-shared.md"' });
          return res.end(shared.exportMarkdown());
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="sisters-shared.json"' });
        return res.end(JSON.stringify(shared.exportJson(), null, 2));
      }
      if (p === '/api/shared/import' && req.method === 'POST') {
        const body = await readJson(req, 16 << 20);
        const result = body.markdown ? shared.importMarkdown(body.markdown)
          : shared.importData(body.data, { replace: !!body.replace });
        return json(res, 200, { ...result, notes: shared.listNotes(), skills: shared.listSkills() });
      }
      const noteM = /^\/api\/shared\/notes(?:\/([0-9a-f-]{36}))?$/.exec(p);
      if (noteM) {
        const id = noteM[1];
        if (!id && req.method === 'POST') return json(res, 200, { note: shared.createNote(await readJson(req)) });
        if (id && req.method === 'PUT') {
          const note = shared.updateNote(id, await readJson(req));
          return note ? json(res, 200, { note }) : json(res, 404, { error: '笔记不存在' });
        }
        if (id && req.method === 'DELETE') return json(res, 200, { ok: shared.deleteNote(id) });
      }
      const skillM = /^\/api\/shared\/skills(?:\/([0-9a-f-]{36}))?$/.exec(p);
      if (skillM) {
        const id = skillM[1];
        if (!id && req.method === 'POST') return json(res, 200, { skill: shared.createSkill(await readJson(req)) });
        if (id && req.method === 'PUT') {
          const skill = shared.updateSkill(id, await readJson(req));
          return skill ? json(res, 200, { skill }) : json(res, 404, { error: '技能不存在' });
        }
        if (id && req.method === 'DELETE') return json(res, 200, { ok: shared.deleteSkill(id) });
      }
      const syncM = /^\/api\/shared\/notes\/([0-9a-f-]{36})\/sync$/.exec(p);
      if (syncM && req.method === 'POST') {
        const note = shared.getNote(syncM[1]);
        if (!note) return json(res, 404, { error: '笔记不存在' });
        const text = rememberRequestText(note);
        const { send, stop } = startSse(res);
        try {
          await Promise.all(SISTERS.map(async sis => {
            if (!canReceive(sis.id)) { send('result', { id: sis.id, error: '尚未导入 Cookie' }); return; }
            try {
              const reply = await sendChatQueued(sis.id, null, text,
                { onApproval: () => notifyApprovalNeeded(sis) });
              recordOwnReply(reply);
              send('result', { id: sis.id, text: reply });
            } catch (e) { send('result', { id: sis.id, error: publicError(e) }); }
          }));
          send('done', {});
        } finally { stop(); }
        return res.end();
      }
      const m = /^\/api\/accounts\/(takagi|moli|xiaolin|lingshuang|mingyue)\/(cookie|validate|sessions|history|chat|new-session|media|approvals|avatar|export)$/.exec(p);
      if (m) {
        const [, id, action] = m;
        if (action === 'cookie' && req.method === 'POST') {
          if (isExternal(id)) {
            const sis = SISTERS.find(x => x.id === id);
            return json(res, 400, { error: (sis?.name || id) + ' 不需要导入 Cookie（服务器端接入）' });
          }
          const { cookie } = await readJson(req);
          const clean = sanitizeCookie(cookie);
          if (!clean.ok) return json(res, 400, { error: clean.error });
          if (!isPlainObject(store.accounts)) store.accounts = {};
          store.accounts[id] = { cookieEnc: encrypt(clean.cookie), status: 'unknown', quota: null };
          dropConn(id); // also clears quota/session caches for the old cookie
          saveStore();
          await refreshAvatars(clean.cookie, { force: true }).catch(() => false);
          return json(res, 200, await validateAccount(id));
        }
        if (action === 'cookie' && req.method === 'DELETE') {
          if (isExternal(id)) return json(res, 200, await accountState(id));
          if (isPlainObject(store.accounts)) delete store.accounts[id];
          dropConn(id); saveStore();
          return json(res, 200, await accountState(id));
        }
        if (action === 'avatar' && req.method === 'GET') {
          // Design override first; else dynamic Muse avatar (cached);
          // static crop as fallback.
          const override = hasAvatarOverride(id);
          let bytes = null;
          try { bytes = fs.readFileSync(override ? avatarOverrideFile(id) : avatarFile(id)); } catch {}
          if (!override && !isExternal(id) &&
              (!avatarVersion(id) || Date.now() - avatarVersion(id) * 1000 > AVATAR_TTL)) {
            const anyCookie = getCookie(id) || SISTERS.map(x => getCookie(x.id)).find(Boolean);
            // stale-while-revalidate: cached avatar/cover paints instantly,
            // upstream refresh runs behind it (only block when nothing cached)
            if (anyCookie) {
              const refresh = refreshAvatars(anyCookie).catch(() => false);
              if (!bytes?.length) { await refresh;
                try { bytes = fs.readFileSync(avatarFile(id)); } catch {} }
            }
          }
          if (!bytes?.length) {
            try { bytes = fs.readFileSync(path.join(__dirname, 'public', 'avatars', id + '.jpg')); } catch {}
          }
          if (!bytes?.length) { res.writeHead(404); return res.end('no avatar'); }
          res.writeHead(200, { 'content-type': sniffImageMime(bytes) || 'image/jpeg',
            'content-length': bytes.length, 'cache-control': 'private, max-age=3600',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'" });
          return res.end(bytes);
        }
        if (action === 'validate' && req.method === 'POST') return json(res, 200, await validateAccount(id));
        if (action === 'sessions' && req.method === 'GET') {
          return json(res, 200, { sessions: await listSessionsCached(id) });
        }
        if (action === 'new-session' && req.method === 'POST') {
          if (isExternal(id)) {
            await readJson(req).catch(() => ({}));
            externalChats[id] = [];
            saveExternalChats();
            providers.resetHistory(id);
            for (const k of Object.keys(injectedKeys))
              if (k.startsWith(id + '|')) delete injectedKeys[k];
            saveInjected();
            return json(res, 200, { sessionId: 'default' });
          }
          const { title } = await readJson(req).catch(() => ({}));
          const sid = await withConn(id, c => muse.startSession(c, title || 'Sakura'), { retry: false });
          return json(res, 200, { sessionId: sid });
        }
        if (action === 'history' && req.method === 'GET') {
          const sid = url.searchParams.get('session_id') ||
            (!isExternal(id) && Object.keys(cleared).some(k => k.startsWith(id + ':'))
              ? await resolveSessionKey(id, {}) : null);
          const afterSeq = Number(url.searchParams.get('after_seq'));
          // History refresh must never hard-fail the chat view: during
          // a deploy restart the reverse proxy 502s, and an upstream
          // Muse hiccup used to surface as 刷新历史失败 HTTP 502
          // （老公 23:12). Degrade to the last good payload (or empty)
          // with a retryable marker; the client keeps its cache and
          // retries quietly. Auth expiry stays 409 so the UI can say
          // 登录已过期 instead of silently showing stale history.
          const cacheKey = id + ':' + (sid || '');
          let messages, degraded = false;
          if (isExternal(id)) {
            if (id === 'lingshuang') {
              const receipt = require('./lib/deploy-result').finalReceipt(externalChats[id]);
              if (receipt) appendExternalChat(id, 'assistant', receipt);
            }
            messages = (externalChats[id] || []).slice(-200);
          } else try {
            const histLimit = Math.min(500, Math.max(40,
              Math.trunc(Number(url.searchParams.get('limit'))) || 40));
            messages = await withDeadline(
              withConn(id, c => muse.fetchHistory(c, sid, histLimit), { retry: true }),
              HISTORY_DEADLINE_MS,
              () => Object.assign(new Error('历史拉取超时'), { status: 504 }));
            lastGoodHistory.set(cacheKey, messages);
            if (lastGoodHistory.size > 60)
              lastGoodHistory.delete(lastGoodHistory.keys().next().value);
          } catch (e) {
            if (e instanceof muse.NeedsAuth) throw e;
            degraded = true;
            messages = lastGoodHistory.get(cacheKey) || [];
          }
          messages = visibleHistory(id, sid, dispatchProgress.mergeInto(id, messages));
          const seqs = messages.map(m => m.seq).filter(Number.isFinite);
          const cursor = seqs.length ? Math.max(...seqs) : null;
          // Incremental sync: only messages past the client's cursor.
          if (Number.isFinite(afterSeq) && seqs.length)
            messages = messages.filter(m => !Number.isFinite(m.seq) || m.seq > afterSeq);
          return json(res, 200, { messages, cursor,
            ...(degraded ? { degraded: true, retryable: true,
              error: '历史暂时拉不到，显示缓存并自动重试' } : {}) });
        }
        if (action === 'media' && req.method === 'GET') {
          const daemonPath = url.searchParams.get('path');
          const httpUrl = url.searchParams.get('url');
          const wantName = url.searchParams.get('name') || 'file';
          const preview = !!url.searchParams.get('preview');
          const maxBytes = preview ? 30 * 1024 * 1024 : 200 * 1024 * 1024;
          const fetchPrimary = () => daemonPath
            ? withConn(id, c => muse.fetchDaemonFile(c, daemonPath, maxBytes), { retry: true })
            : muse.fetchHttpMedia(getCookie(id), httpUrl, maxBytes);
          const cacheKey = id + '|' + (daemonPath || httpUrl || '');
          let got = mediaBytesCache.get(cacheKey) || null;
          if (got && Date.now() - got.at > 10 * 60 * 1000) { mediaBytesCache.delete(cacheKey); got = null; }
          let primaryError = null;
          if (!daemonPath && !httpUrl) return json(res, 400, { error: '缺少 path 或 url' });
          const mediaDeadline = Date.now() + 60000; // total, incl. fallback
          const mediaTimeout = () => Object.assign(new Error('媒体拉取超时'), { status: 504 });
          if (!got?.bytes?.length) try {
            got = await withDeadline(fetchPrimary(),
              Math.max(1, mediaDeadline - Date.now()), mediaTimeout);
          } catch (e) { primaryError = e; }
          // Fallback runs on throw as well as on empty results, inside
          // the same overall deadline budget.
          if (!got?.bytes?.length) {
            const fallback = url.searchParams.get('fallback');
            if (fallback && /^https?:\/\//.test(fallback)) {
              try {
                got = await withDeadline(
                  muse.fetchHttpMedia(getCookie(id), fallback, maxBytes),
                  Math.max(1, mediaDeadline - Date.now()), mediaTimeout);
              } catch { got = null; }
            }
          }
          if (!got?.bytes?.length) {
            if (primaryError && !url.searchParams.get('fallback')) throw primaryError;
            return json(res, 404, { error: '媒体不存在或拉取失败' });
          }
          const mime = normalizeMime(got.mime || mediaLib.inferMime(wantName));
          if (preview) {
            if (!docPreview) return json(res, 501, { error: '文档预览暂不可用，请下载查看' });
            if (got.bytes.length > 30 * 1024 * 1024)
              return json(res, 413, { error: '文件太大，下载后查看吧' });
            try {
              const out = docPreview.extractDocumentText(got.bytes, wantName, mime,
                { maxBytes: 30 * 1024 * 1024 });
              return json(res, 200, { ok: true, ...out });
            } catch (e) { return json(res, 422, { error: publicError(e) || '这个文件预览不了，下载查看吧' }); }
          }
          const isSvg = mime === 'image/svg+xml' || /\.svg$/i.test(wantName);
          const inline = INLINE_MIMES.has(mime) && !isSvg;
          if (!preview && got.bytes.length <= 200 * 1024 * 1024) {
            mediaBytesCache.set(cacheKey, { bytes: got.bytes, mime: got.mime, at: Date.now() });
            let total = 0;
            for (const v of mediaBytesCache.values()) total += v.bytes.length;
            for (const [k, v] of mediaBytesCache) {
              if (total <= 256 * 1024 * 1024) break;
              total -= v.bytes.length; mediaBytesCache.delete(k);
            }
          }
          return rangeLib.sendBytes(req, res, got.bytes,
            { 'content-type': isSvg ? 'image/svg+xml' : mime,
            'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff',
            // Every media response is sandboxed: SVG (or a mislabelled
            // payload) must never run script in the site origin.
            'content-security-policy': "sandbox; default-src 'none'",
            'content-disposition': `${inline && !url.searchParams.get('download') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(wantName)}` });
        }
        if (action === 'approvals' && req.method === 'GET') {
          if (!getCookie(id)) return json(res, 200, { approvals: [] });
          try {
            const approvals = await withConn(id, c => muse.fetchApprovals(c), { retry: true });
            return json(res, 200, { approvals });
          } catch (e) {
            // Surface the failure; an empty array would mask it as
            // 'nothing to approve'.
            return json(res, e instanceof muse.NeedsAuth ? 409 : 502,
              { error: '审批拉取失败：' + publicError(e),
                code: e instanceof muse.NeedsAuth ? 'account_auth' : 'APPROVALS_FETCH_FAILED' });
          }
        }
        if (action === 'approvals' && req.method === 'POST') {
          if (isExternal(id)) return json(res, 200, { ok: true, approvals: [] });
          const { approvalId, decision, messageRevision, allowAlwaysScope } = await readJson(req);
          const result = await withConn(id, c => muse.decideApproval(c, approvalId, decision, messageRevision, allowAlwaysScope), { retry: false });
          return json(res, 200, result);
        }
        if (action === 'export' && req.method === 'GET') {
          const sid = url.searchParams.get('session_id') ||
            (!isExternal(id) && Object.keys(cleared).some(k => k.startsWith(id + ':'))
              ? await resolveSessionKey(id, {}) : null);
          const fmt = url.searchParams.get('format') || 'md';
          const title = url.searchParams.get('title') || '对话';
          let messages = isExternal(id)
            ? (externalChats[id] || []).slice(-200)
            : await withConn(id, c => muse.fetchHistory(c, sid, 200), { retry: true });
          const sis = SISTERS.find(x => x.id === id);
          messages = visibleHistory(id, sid, dispatchProgress.mergeInto(id, messages));
          const stamp = new Date().toISOString().slice(0, 10);
          if (fmt === 'json') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`Sakura-${sis.name}-${stamp}.json`)}` });
            return res.end(JSON.stringify(searchLib.exportJson(
              { sisterId: id, sisterName: sis.name, sessionId: sid, title, messages }), null, 2));
          }
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`Sakura-${sis.name}-${stamp}.md`)}` });
          return res.end(searchLib.exportMarkdown({ sisterName: sis.name, title, messages }));
        }
        if (action === 'chat' && req.method === 'POST') {
          const body = await readJson(req);
          const text = String(body.text || '');
          if (body.clientMsgId != null && !validClaimId(body.clientMsgId))
            return json(res, 400, { error: '消息 id 不合法' });
          const atts = takeUploads(body.attachmentIds);
          if (!text.trim() && !atts.length) return json(res, 400, { error: '消息为空' });
          const contentHash = sha256hex(text.trim() + '|' +
            (Array.isArray(body.attachmentIds) ? body.attachmentIds.join(',') : ''));
          const sse0 = startSse(res);
          const claim = claimRound(body.clientMsgId && `chat:${id}:${body.clientMsgId}`, contentHash);
          if (!claim.fresh) { // reattach: replay, never double-send
            dropUploads(atts, 'release');
            try {
              if (claim.conflict)
                sse0.send('error', { error: '这条消息 id 已用于另一条消息，请重新发送',
                  code: 'CLAIM_CONFLICT' });
              else await replayRound(claim.record, sse0.send);
            } finally { sse0.stop(); }
            return res.end();
          }
          if (claim.record) claim.record.meta.sessionIds = { [id]: body.sessionId || null };
          routerGuard.humanSpoke(); // 真人发言：取消排队中的群聊自动续聊
          if (isExternal(id))
            appendExternalChat(id, 'user',
              text.trim() + (atts.length
                ? `（附件：${atts.map(a => a.name).join('、')}）` : ''));
          // Only a direct command may start a dev task. Keep private chat context out of its prompt.
          const ctx = id === 'lingshuang' && providers.isDevTask(text)
            ? { prefix: '', newlySent: [], commit() {}, rollback() {} }
            : await contextFor(id, { ...body, sessionId: body.sessionId });
          const { send, finish } = recordingSend(claim.record, sse0.send);
          let incomplete = false, replyOptions = [];
          const replyMedia = [];
          let dispatched = false, finished = false, delivered = false;
          const ac = new AbortController();
          // Client disconnect cancels a still-queued send (never a
          // dispatched one, which reattach/replay handles instead).
          res.on('close', () => { if (!dispatched && !finished) ac.abort(); });
          try {
            const reply = await sendChatQueued(id, body.sessionId || null, ctx.prefix + text.trim(), {
              attachments: atts, timeoutMs: 600000, signal: ac.signal,
              onDispatch: () => { dispatched = true; },
              onStatus: st => send('status', { state: st }),
              onCheckpoint: text => {
                if (!claim.record) return;
                claim.record.events.push({ event: 'dev-receipt', data: { text } });
                saveRounds();
              },
              onDelta: t => send('delta', { text: t }),
              onMedia: mItem => { replyMedia.push(mItem); send('media', { media: mItem }); },
              onApproval: a => send('approval', { approval: a }),
              onMeta: m => { incomplete = !!m.incomplete; if (m.options?.length) replyOptions = m.options; },
            });
            let finalReply = reply, replaced = false;
            if (muse.isToolTitleText(finalReply)) {
              finalReply = '（还在处理中，成果还没完整返回）';
              incomplete = true; replaced = true;
            }
            delivered = true; // upstream accepted: retain sent media
            ctx.commit(); // delivered: ledger commit after dispatch success
            recordOwnReply(finalReply); // 原文版：主动轮询按历史原文比对
            finalReply = await applySisterMomentActions(id, finalReply, replyMedia);
            recordOwnReply(finalReply); // 回执版
            if (isExternal(id))
              appendExternalChat(id, 'assistant', finalReply, { options: replyOptions });
            recordUsage(id, finalReply.length);
            if (claim.record) claim.record.events = claim.record.events.filter(e => e.event !== 'dev-receipt');
            send('done', { text: finalReply, incomplete, replaced, options: replyOptions, clientMsgId: body.clientMsgId || null,
              sentSkillKeys: ctx.newlySent });
          } catch (e) {
            delivered = !!e.sent;
            if (e.sent) ctx.commit(); else ctx.rollback(); // undelivered: re-inject next time
            send('error', { error: publicError(e), code: e.code });
          } finally { finished = true; dropUploads(atts, (delivered || isExternal(id)) ? 'sent' : 'release'); finish(); sse0.stop(); }
          return res.end();
        }
      }
      if ((p === '/api/broadcast' || p === '/api/group') && req.method === 'POST') {
        const body = await readJson(req);
        const text = String(body.text || '');
        if ((body.roundId != null && !validClaimId(body.roundId)) ||
            (body.turnId != null && !validClaimId(body.turnId)))
          return json(res, 400, { error: '消息 id 不合法' });
        const atts = takeUploads(body.attachmentIds);
        if (!text.trim() && !atts.length) { dropUploads(atts, 'release'); return json(res, 400, { error: '消息为空' }); }
        const contentHash = sha256hex(text.trim() + '|' +
          (Array.isArray(body.attachmentIds) ? body.attachmentIds.join(',') : '') +
          '|' + JSON.stringify(body.targets || null) + '|' + (body.mode || ''));
        const sse0 = startSse(res);
        const claim = claimRound(body.roundId && `group:${body.roundId}`, contentHash);
        if (!claim.fresh) {
          dropUploads(atts, 'release');
          try {
            if (claim.conflict)
              sse0.send('error', { error: '这条消息 id 已用于另一条消息，请重新发送',
                code: 'CLAIM_CONFLICT' });
            else await replayRound(claim.record, sse0.send);
          } finally { sse0.stop(); }
          return res.end();
        }
        const { send, finish } = recordingSend(claim.record, sse0.send);
        // Client disconnect cancels sends still queued (not dispatched).
        let clientGone = false;
        const queuedAborters = new Set();
        res.on('close', () => {
          clientGone = true;
          for (const ac of queuedAborters) { try { ac.abort(); } catch {} }
        });
        // 真人发言：取消上一轮排队中的自动续聊；本轮续聊带新 generation。
        const { generation: roundGeneration } = routerGuard.humanSpoke();
        const roundKey = body.roundId || body.turnId || crypto.randomUUID();
        const sentSkillKeys = {};
        const turnId = body.turnId || body.roundId || null;
        if (claim.record) claim.record.meta = { turnId, createdAt: Date.now(),
          contentHash, sessionIds: body.sessionIds || {}, perSister: {} };
        // Modes: parallel （同时回） / relay （接力） / review （评审流） /
        // commander （指挥官）. @mention targets still apply; review and
        // commander need at least three targets, otherwise degrade to relay.
        let mode = groupModes.sanitizeMode(body);
        const targetIds = mentionLib.sanitizeTargets(body.targets);
        const targetSisters = targetIds ? SISTERS.filter(s => targetIds.includes(s.id)) : SISTERS;
        if ((mode === 'review' || mode === 'commander') && targetSisters.length < 3) {
          send('phase', { mode: 'relay',
            text: `${mode === 'review' ? '评审流' : '指挥官'}需要至少三位姐妹都在，@ 的人数不够，先降级为接力啦` });
          mode = 'relay';
        }
        const lead = groupModes.pickLead(targetSisters, body.leadId);
        const workers = targetSisters.filter(s => s.id !== lead?.id);
        const priorReplies = []; // {name, text} this round, relay only
        let groupDelivered = false; // attachments actually dispatched to a sister
        const incompleteByKey = {};
        // stage: '' | 'plan' | 'work' | 'review' | 'summary' — frontend shows
        // each stage as its own bubble. Returns reply text or null.
        // guard: 路由防环参数。trigger 'human' = 老公直接触发，永不拦截；
        // 'auto' = 姐妹回复触发的续聊（接力后续/执行/汇总），过防环五件套。
        const sendToSister = async (sis, promptText, stage = '', guard = {}) => {
          const decision = routerGuard.decide({
            trigger: guard.trigger || 'human', sisterId: sis.id, stage,
            hop: guard.hop || 0, triggerText: guard.triggerText ?? text,
            sourceSisterIds: guard.sourceSisterIds || [], roundKey,
            generation: roundGeneration, ackSuppress: guard.ackSuppress !== false,
            hasAttachments: atts.length > 0,
          });
          if (guard.trigger === 'auto' && (decision.replayed || !decision.allow)) {
            const why = decision.replayed ? `这条已路由给 ${sis.name} 过，不重复发送`
              : decision.reason === 'pure-ack' ? `姐妹们都只是确认收到，就不唤醒 ${sis.name} 汇总啦`
              : decision.reason === 'max-hops' ? `自动续聊已达上限，就不继续唤醒 ${sis.name} 了`
              : decision.reason === 'human-priority' ? `老公发了新消息，上一轮的自动续聊已取消（${sis.name}）`
              : `自动续聊已刹车（${sis.name}）`;
            send('phase', { mode, text: why });
            return null;
          }
          if (decision.delayMs > 0) { // 冷却：延迟派发不丢消息
            await new Promise(r => setTimeout(r, decision.delayMs));
            if (guard.trigger === 'auto' && roundGeneration < routerGuard.generation) {
              send('phase', { mode, text: `老公发了新消息，上一轮的自动续聊已取消（${sis.name}）` });
              return null;
            }
          }
          if (guard.phaseText) send('phase', { mode, text: guard.phaseText });
          if (!canReceive(sis.id)) {
            send('result', { id: sis.id, stage, error: '尚未导入 Cookie' });
            return null;
          }
          const ctx = await contextFor(sis.id, body); // sessionKey = her actual session id
          sentSkillKeys[sis.id] = [...(sentSkillKeys[sis.id] || []), ...ctx.newlySent];
          send('status', { id: sis.id, stage, state: 'thinking', turnId });
          if (claim.record?.meta) {
            // Hash only: retry matches history by needle hash, the
            // prompt/prefix plaintext never touches disk.
            claim.record.meta.perSister[sis.id + ':' + stage] = {
              sessionId: body.sessionIds?.[sis.id] || null, stage,
              needleHash: sha256hex(muse.turnNeedle(ctx.prefix + promptText)) };
            saveRounds();
          }
          let incomplete = false, replyOptions = [];
          const replyMedia = [];
          let dispatched = false;
          // 排队期间可被老公新发言（自动续聊）或客户端断开取消；
          // 真正派发后注销，不再取消。
          const ac = new AbortController();
          queuedAborters.add(ac);
          if (clientGone) ac.abort();
          const unregister = guard.trigger === 'auto'
            ? routerGuard.registerPending(decision.key, ac) : null;
          try {
            const reply = await sendChatQueued(sis.id, body.sessionIds?.[sis.id] || null, ctx.prefix + promptText, {
              // Summary/review stages work from sisters' replies; do not
              // re-upload 老公's attachments for them.
              attachments: (stage === 'summary' || stage === 'review') ? [] : atts,
              timeoutMs: 600000,
              signal: ac.signal,
              onDispatch: () => { dispatched = true; queuedAborters.delete(ac);
                unregister?.();
                if (guard.trigger === 'auto') routerGuard.noteAutoDispatch(sis.id); },
              onStatus: st => send('status', { id: sis.id, stage, state: st, turnId }),
              onDelta: t => send('delta', { id: sis.id, stage, text: t, turnId }),
              onMedia: mItem => {
                replyMedia.push(mItem);
                send('media', { id: sis.id, stage, media: mItem, turnId });
              },
              onApproval: a => send('approval', { id: sis.id, approval: a }),
              onMeta: m => { incomplete = !!m.incomplete; if (m.options?.length) replyOptions = m.options; },
            });
            let finalReply = reply, replaced = false;
            if (muse.isToolTitleText(finalReply)) { // tool chrome, not prose
              finalReply = `（${sis.name} 还在处理中，成果还没完整返回）`;
              incomplete = true; replaced = true;
            }
            const guardSource = guard.planText || guard.sourceText;
            if (guardSource && (stage === 'summary' || stage === 'review' || guard.kind === 'relay')) {
              const guarded = groupModes.guardSummary(finalReply, guardSource,
                guard.results || [], stage === 'review' ? 'review' : guard.kind === 'relay' ? 'relay' : 'summary');
              if (guarded.replaced) { finalReply = guarded.text; replaced = true; }
            }
            if (atts.length && stage !== 'summary' && stage !== 'review')
              groupDelivered = true;
            ctx.commit();
            recordOwnReply(finalReply);
            finalReply = await applySisterMomentActions(sis.id, finalReply, replyMedia);
            incompleteByKey[sis.id + ':' + stage] = incomplete;
            send('status', { id: sis.id, stage, state: incomplete ? 'incomplete' : 'replied', turnId });
            recordOwnReply(finalReply);
            recordUsage(sis.id, finalReply.length);
            send('result', { id: sis.id, stage, text: finalReply, incomplete, replaced,
              options: replyOptions, media: replyMedia, turnId });
            return sanitizeInternalMarkers(finalReply);
          } catch (e) {
            if (e.sent && atts.length && stage !== 'summary' && stage !== 'review')
              groupDelivered = true;
            if (e.sent) ctx.commit(); else ctx.rollback();
            if (e.code === 'ABORTED' && !e.sent) { // 排队中被取消，未送达
              send('status', { id: sis.id, stage, state: 'error', turnId });
              send('result', { id: sis.id, stage, turnId, code: 'AUTO_CANCELLED',
                error: '老公发了新消息，这条自动续聊已取消' });
              return null;
            }
            const timeout = e.code === 'REPLY_TIMEOUT';
            send('status', { id: sis.id, stage, state: timeout ? 'timeout' : 'error', turnId });
            send('result', { id: sis.id, stage, turnId, media: replyMedia,
              error: timeout ? `${sis.name} 回复超时（消息已发送，不会重复发送；可单独重试查历史补全）` : publicError(e),
              code: e.code, sent: !!e.sent, retryable: timeout });
            return null;
          } finally { queuedAborters.delete(ac); unregister?.(); }
        };
        try {
          if (mode === 'parallel') {
            // @all/并行与接力解耦：直发老公原话，不套任何模板。
            await Promise.all(targetSisters.map(sis => sendToSister(sis, groupModes.parallelPrompt(text))));
          } else if (mode === 'relay') {
            for (let i = 0; i < targetSisters.length; i++) {
              const sis = targetSisters[i];
              // 第一位由老公触发；后续是自动续聊，但每位都在回应老公原话，
              // 前一位纯确认不吞掉她的回复（ackSuppress: false）。
              const reply = await sendToSister(sis, groupModes.relayPrompt(text, sis, targetSisters, priorReplies), '', i === 0
                ? { trigger: 'human' }
                : { trigger: 'auto', hop: i, ackSuppress: false, kind: 'relay',
                    triggerText: priorReplies[i - 1].text,
                    sourceText: priorReplies[i - 1].text,
                    results: [priorReplies[i - 1]],
                    sourceSisterIds: [targetSisters[i - 1].id] });
              priorReplies.push({ name: sis.name,
                text: reply ?? '（没能及时回复）' });
            }
          } else if (mode === 'review') {
            send('phase', { mode, text: `评审流：${workers.map(w => w.name).join('、')} 先答，${lead.name} 评审汇总` });
            const answers = await Promise.all(workers.map(async sis => {
              const t = await sendToSister(sis, groupModes.reviewWorkerPrompt(text, sis, lead), 'work');
              return { name: sis.name, incomplete: t == null || !!incompleteByKey[sis.id + ':work'],
                text: t ?? `（${sis.name} 还没完成，成果未完整返回）` };
            }));
            await sendToSister(lead, groupModes.reviewLeadPrompt(text, lead, answers), 'review',
              { trigger: 'auto', hop: 1, phaseText: `${lead.name} 正在评审汇总…`,
                triggerText: answers.map(a => a.text).join('\n'),
                sourceText: answers.map(a => a.text).join('\n'), results: answers,
                sourceSisterIds: workers.map(w => w.id) });
          } else if (mode === 'commander') {
            send('phase', { mode, text: `指挥官模式：${lead.name} 拆解指挥，${workers.map(w => w.name).join('、')} 执行` });
            const plan = await sendToSister(lead,
              groupModes.commanderPlanPrompt(text, lead, workers), 'plan') ?? '（指挥官没能及时拆解，请按老公原话各自完成一部分）';
            const results = await Promise.all(workers.map(async sis => {
              const t = await sendToSister(sis,
                groupModes.commanderWorkerPrompt(text, sis, lead, plan), 'work',
                // 执行阶段回应的是老公的任务，指挥官纯确认式拆解也不吞活。
                { trigger: 'auto', hop: 1, ackSuppress: false, triggerText: plan,
                  sourceSisterIds: [lead.id] });
              return { name: sis.name, incomplete: t == null || !!incompleteByKey[sis.id + ':work'],
                text: t ?? `（${sis.name} 还没完成，成果未完整返回）` };
            }));
            await sendToSister(lead,
              groupModes.commanderSummaryPrompt(text, lead, plan, results), 'summary',
              { trigger: 'auto', hop: 2, phaseText: `${lead.name} 正在汇总成果…`,
                triggerText: results.map(r => r.text).join('\n'),
                planText: plan, results,
                sourceSisterIds: workers.map(w => w.id) });
          }
          send('done', { sentSkillKeys, mode, turnId, targets: targetSisters.map(s => s.id) });
        } catch (e) {
          send('error', { error: publicError(e), code: e.code });
        } finally { dropUploads(atts, groupDelivered ? 'sent' : 'release'); finish(); sse0.stop(); }
        return res.end();
      }

      // ---- 单独重试（超时补全）：只查历史，绝不重复发送 ----
      if (p === '/api/group/retry' && req.method === 'POST') {
        const body = await readJson(req);
        const sis = SISTERS.find(x => x.id === body.sisterId);
        if (!sis) return json(res, 400, { error: '请选择姐姐' });
        if (isExternal(sis.id))
          return json(res, 200, { ok: true, found: false, id: sis.id,
            stage: body.stage || '', media: [], options: [], incomplete: true,
            turnId: body.turnId || null,
            message: sis.name + ' 是服务器端接入，没有上游历史可补全；原消息不会重复发送，可单独再发一次' });
        if (!getCookie(sis.id)) return json(res, 409, { error: sis.name + ' 尚未导入 Cookie', code: 'account_auth' });
        if (body.turnId != null && !validClaimId(body.turnId))
          return json(res, 400, { error: '消息 id 不合法' });
        const record = body.turnId ? rounds.get('group:' + body.turnId) : null;
        const meta = record?.meta?.perSister?.[sis.id + ':' + (body.stage || '')]
          || record?.meta?.perSister?.[sis.id + ':'];
        const sessionId = meta?.sessionId || body.sessionId || null;
        const afterTs = record?.meta?.createdAt || 0;
        if (!record && (cleared.all || cleared.group))
          return json(res, 200, { found: false, message: '该轮记录已清除或过期' });
        let turn = null;
        try {
          turn = await withConn(sis.id, async c => {
            if (body.prompt) // client still holds the prompt text
              return muse.tryHistoryTurn(c, sessionId, body.prompt, { afterTs });
            if (!meta?.needleHash) return null;
            // Meta stores only the needle hash: find the matching user
            // message in history by hashing each candidate's needle.
            const msgs = await muse.fetchHistory(c, sessionId, 30);
            let matched = null;
            for (const m of msgs) {
              if (m.role !== 'user' || !m.text) continue;
              if (afterTs && m.ts && m.ts < afterTs - 120000) continue;
              if (sha256hex(muse.turnNeedle(m.text)) === meta.needleHash) matched = m;
            }
            return matched ? muse.findTurnInHistory(msgs, matched.text, { afterTs }) : null;
          }, { retry: true });
        } catch { turn = null; }
        const reply = turn?.text || '';
        if (turn && (reply || turn.media?.length) && !muse.isToolTitleText(reply)) {
          const landed = await applySisterMomentActions(sis.id, reply, turn.media || []);
          recordOwnReply(landed);
          return json(res, 200, { ok: true, found: true, id: sis.id, stage: body.stage || '',
            text: landed, media: turn.media || [],
            options: parseOptionsBlock(reply),
            incomplete: looksIncompleteReply(reply),
            turnId: body.turnId || null });
        }
        return json(res, 200, { ok: true, found: false, id: sis.id, stage: body.stage || '',
          media: [], options: [], incomplete: true,
          turnId: body.turnId || null,
          message: sis.name + ' 还没回复（原消息已发送，没有重复发送），稍后再点重试查一次' });
      }
      // ---- 全文搜索 (across sisters' recent sessions, cached histories) ----
      if (p === '/api/search' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return json(res, 400, { error: '输入要搜的词' });
        const only = url.searchParams.get('sister');
        const typeParam = url.searchParams.get('type') || 'all';
        const type = searchLib.SEARCH_TYPES.includes(typeParam) ? typeParam : 'all';
        // Identical in-flight queries coalesce onto one scan; the scan
        // stops at a total deadline or when every waiter disconnected.
        const coalesceKey = q + '|' + type + '|' + (only || 'all');
        let job = searchInflight.get(coalesceKey);
        if (!job) {
          job = { waiters: 0, cancelled: false, promise: null };
          job.promise = runSearch(q, type, only, job)
            .finally(() => { if (searchInflight.get(coalesceKey) === job) searchInflight.delete(coalesceKey); });
          searchInflight.set(coalesceKey, job);
        }
        job.waiters++;
        let gone = false;
        const onClose = () => { gone = true; if (--job.waiters <= 0) job.cancelled = true; };
        res.on('close', onClose);
        try {
          const result = await job.promise;
          if (!gone && !res.writableEnded) return json(res, 200, result);
          return;
        } finally { res.off?.('close', onClose); }
      }
      // ---- 记忆同步中心 (incl. 气泡钉选 + 版本链) ----
      if (p === '/api/memory' && req.method === 'GET')
        // Superseded versions ride along so the panel can 查旧版; the UI
        // hides them by default and never syncs/injects them.
        return json(res, 200, { cards: memoryStore.list({ includeSuperseded: true }) });
      if (p === '/api/memory/cards' && req.method === 'POST')
        return json(res, 200, { card: memoryStore.create(await readJson(req)) });
      if (p === '/api/memory/pin' && req.method === 'POST')
        return json(res, 200, { card: memoryStore.pin(await readJson(req)) });
      const reviseM = /^\/api\/memory\/cards\/([0-9a-f-]{36})\/revise$/.exec(p);
      if (reviseM && req.method === 'POST') {
        const card = memoryStore.revise(reviseM[1], await readJson(req));
        return card ? json(res, 200, { card, chain: memoryStore.chain(card.id) })
          : json(res, 404, { error: '记忆卡不存在' });
      }
      const cardM = /^\/api\/memory\/cards\/([0-9a-f-]{36})$/.exec(p);
      if (cardM && req.method === 'PUT') {
        const card = memoryStore.update(cardM[1], await readJson(req));
        return card ? json(res, 200, { card }) : json(res, 404, { error: '记忆卡不存在' });
      }
      if (cardM && req.method === 'DELETE')
        return json(res, 200, { ok: memoryStore.delete(cardM[1]) });
      if (p === '/api/memory/import-text' && req.method === 'POST') {
        const body = await readJson(req, 4 << 20);
        const parsed = parseMemoryText(body.text || '');
        if (!parsed.length) return json(res, 400, { error: '没解析出记忆条目，检查一下格式' });
        // Dedup preview: mark 新增/重复/已过期 against existing cards so
        // the user can uncheck duplicates before anything is imported.
        const preview = classifyImport(parsed, memoryStore.list());
        if (body.preview) return json(res, 200, { preview,
          counts: { total: preview.length,
            new: preview.filter(c => c.status === 'new').length,
            duplicate: preview.filter(c => c.status === 'duplicate').length,
            expired: preview.filter(c => c.status === 'expired').length } });
        // Import only the rows the user kept checked in the preview.
        let chosen = parsed;
        if (Array.isArray(body.selected)) {
          const keep = new Set(body.selected.filter(n => Number.isInteger(n)));
          chosen = parsed.filter((_, i) => keep.has(i));
          if (!chosen.length) return json(res, 400, { error: '没有勾选要导入的条目' });
        }
        const added = memoryStore.importCards(chosen, body.source || '粘贴导入');
        return json(res, 200, { added, skipped: parsed.length - chosen.length,
          cards: memoryStore.list() });
      }
      if (p === '/api/memory/sync' && req.method === 'POST') {
        const body = await readJson(req);
        const ids = Array.isArray(body.ids) && body.ids.length
          ? body.ids : memoryStore.list().map(c => c.id);
        const cards = ids.map(id => memoryStore.get(id))
          .filter(c => c && !c.superseded_by); // old versions never sync
        if (!cards.length) return json(res, 400, { error: '没有可同步的记忆卡' });
        const targets = SISTERS.filter(sis =>
          !Array.isArray(body.targets) || body.targets.includes(sis.id));
        const text = memorySyncText(cards);
        const { send, stop } = startSse(res);
        try {
          await Promise.all(targets.map(async sis => {
            if (!canReceive(sis.id)) { send('result', { id: sis.id, error: '尚未导入 Cookie' }); return; }
            try {
              const reply = await sendChatQueued(sis.id, null, text,
                { onApproval: () => notifyApprovalNeeded(sis) });
              recordOwnReply(reply);
              memoryStore.markSynced(cards.map(c => c.id), sis.id);
              send('result', { id: sis.id, text: reply });
            } catch (e) { send('result', { id: sis.id, error: publicError(e) }); }
          }));
          send('done', { cards: memoryStore.list({ includeSuperseded: true }) });
        } finally { stop(); }
        return res.end();
      }
      if (p === '/api/memory/harvest' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const sis = SISTERS.find(x => x.id === body.sisterId) || SISTERS[0];
        if (!canReceive(sis.id)) return json(res, 409, { error: sis.name + ' 尚未导入 Cookie', code: 'account_auth' });
        const { send, stop } = startSse(res);
        const ac = new AbortController();
        req.on('close', () => ac.abort()); // cancel truly stops server work
        res.on('close', () => ac.abort());
        try {
          const reply = await sendChatQueued(sis.id, null, harvestPrompt(), {
            signal: ac.signal,
            onApproval: () => notifyApprovalNeeded(sis),
            onDelta: t => send('delta', { text: t }),
          });
          recordOwnReply(reply);
          send('done', { sisterId: sis.id, text: sanitizeInternalMarkers(reply),
            preview: parseMemoryText(sanitizeInternalMarkers(reply)) });
        } catch (e) {
          if (e.code !== 'ABORTED') send('error', { error: publicError(e) });
          else console.log('[harvest] cancelled by client, server work aborted');
        } finally { stop(); }
        return res.end();
      }
      // ---- 跨设备同步资料：状态/挂件/生日/群昵称/公告/纪念日/
      // 表情收藏/皮肤/背景（以前存本机 localStorage）。登录门禁同 /api/。
      if (p === '/api/prefs' && req.method === 'GET')
        return json(res, 200, prefsStore.get());
      if (p === '/api/prefs' && req.method === 'PUT')
        return json(res, 200, prefsStore.update(await readJson(req, 256 << 10)));
      if (p === '/api/prefs/migrate' && req.method === 'POST') {
        const body = await readJson(req, 256 << 10);
        return json(res, 200, prefsStore.migrate(body.deviceId, body.prefs));
      }
      // ---- 自定义表情包（微信式）：上传图片/GIF，data/stickers/ 持久化，
      // 收藏引用走 prefs 跨设备同步。登录门禁同 /api/，类型按文件头校验。
      if (p === '/api/stickers' && req.method === 'GET')
        return json(res, 200, { stickers: stickerStore.list() });
      if (p === '/api/stickers' && req.method === 'POST') {
        const bytes = await readBody(req, 6 << 20, true);
        try {
          const sticker = stickerStore.add(bytes,
            url.searchParams.get('label') || '');
          return json(res, 200, { sticker });
        } catch (e) {
          return json(res, e.status || 400,
            { error: e.message, code: e.code || 'STICKER_FAILED' });
        }
      }
      const stickerM = /^\/api\/stickers\/([0-9a-f-]{36})$/.exec(p);
      if (stickerM && req.method === 'GET') {
        const st = stickerStore.get(stickerM[1]);
        if (!st) return json(res, 404, { error: '这个表情不在啦' });
        const bytes = fs.readFileSync(st.file);
        res.writeHead(200, { 'content-type': st.mime,
          'content-length': bytes.length,
          'cache-control': 'private, max-age=86400',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'" });
        return res.end(bytes);
      }
      if (stickerM && req.method === 'DELETE')
        return json(res, 200, { ok: stickerStore.remove(stickerM[1]) });
      // ---- 轻量任务卡 (login-gated like everything under /api/) ----
      if (p === '/api/tasks' && req.method === 'GET')
        return json(res, 200, { tasks: taskStore.list({
          status: url.searchParams.get('status') || undefined,
          assignee: url.searchParams.get('assignee') || undefined }) });
      if (p === '/api/tasks' && req.method === 'POST') {
        // Idempotency key: retry/double-click returns the original card.
        const { task, duplicate } = taskStore.create(await readJson(req));
        if (!duplicate && task.assignee) {
          recordDispatchProgress(task, 'received',
            task.expectedOutput ? '期望产出：' + task.expectedOutput : '已收到派活，进展会在这里同步。');
          if (task.status === 'doing')
            recordDispatchProgress(task, 'working', '已经开始处理，进展会在这里同步。');
        }
        return json(res, 200, { task, duplicate });
      }
      const taskM = /^\/api\/tasks\/([0-9a-f-]{36})$/.exec(p);
      if (taskM && req.method === 'PUT') {
        const before = taskStore.get(taskM[1]);
        const task = taskStore.update(taskM[1], await readJson(req));
        if (task && before && task.assignee) {
          if (task.status !== before.status) {
            const stage = { doing: 'working', done: 'done', blocked: 'blocked' }[task.status];
            if (stage) recordDispatchProgress(task, stage,
              task.checkpoint || undefined,
              stage + ':' + task.updatedAt);
          } else if (task.checkpoint && task.checkpoint !== before.checkpoint) {
            recordDispatchProgress(task, 'working', task.checkpoint,
              'checkpoint:' + task.updatedAt);
          }
          if (task.assignee !== before.assignee)
            recordDispatchProgress(task, 'received', '转派到你这里，进展会在这里同步。',
              'reassigned:' + task.updatedAt);
        }
        return task ? json(res, 200, { task }) : json(res, 404, { error: '任务卡不存在' });
      }
      // 派活进度直达单聊（后续派活全这样）：login-gated like /api/tasks.
      if (p === '/api/dispatch-progress' && req.method === 'POST') {
        const body = await readJson(req);
        const sisterId = String(body.sisterId || '');
        if (!SISTERS.some(x => x.id === sisterId))
          return json(res, 400, { error: '姐妹不存在' });
        const r = dispatchProgress.append(sisterId, {
          stage: body.stage, title: body.title, detail: body.detail,
          taskId: body.taskId || null, key: body.key || null });
        return r ? json(res, 200, { message: r.message, duplicate: r.duplicate })
          : json(res, 400, { error: '进度阶段不对（received/working/done/blocked）' });
      }
      // ---- 快捷指令 / 收藏 / 定时消息 / 用量 ----
      if (p === '/api/prompts' && req.method === 'GET')
        return json(res, 200, { prompts: extras.listPrompts() });
      if (p === '/api/prompts' && req.method === 'POST')
        return json(res, 200, { prompt: extras.createPrompt(await readJson(req)) });
      const promptM = /^\/api\/prompts\/([0-9a-f-]{36})$/.exec(p);
      if (promptM && req.method === 'PUT') {
        const prompt = extras.updatePrompt(promptM[1], await readJson(req));
        return prompt ? json(res, 200, { prompt }) : json(res, 404, { error: '指令不存在' });
      }
      if (promptM && req.method === 'DELETE')
        return json(res, 200, { ok: extras.deletePrompt(promptM[1]) });
      const profileRoute = /^\/api\/moments\/profiles\/([a-z]+)(\/(?:cover|avatar))?$/.exec(p);
      if (profileRoute) {
        const id = profileRoute[1];
        if (id !== 'me' && !SISTERS.some(s => s.id === id))
          return json(res, 404, { error: '成员不存在' });
        const file = path.join(DATA_DIR, 'profiles', id);
        const cover = file + '.image';
        const avatar = file + '.avatar.image';
        if (profileRoute[2] && req.method === 'GET') {
          const target = profileRoute[2] === '/avatar' ? avatar : cover;
          if (!fs.existsSync(target)) return json(res, 404, { error: '未设置图片' });
          const bytes = fs.readFileSync(target);
          const etag = '"' + Math.round(fs.statSync(target).mtimeMs) + '-' + bytes.length + '"';
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag }); return res.end();
          }
          res.writeHead(200, { 'Content-Type': sniffImageMime(bytes) || 'application/octet-stream',
            'Cache-Control': url.searchParams.get('v')
              ? 'private, max-age=31536000, immutable' : 'private, max-age=3600',
            ETag: etag, 'X-Content-Type-Options': 'nosniff' });
          return res.end(bytes);
        }
        if (req.method === 'PUT') {
          if (profileRoute[2]) {
            const bytes = await readBody(req, 10 << 20, true);
            if (!sniffImageMime(bytes)) return json(res, 400, { error: '请选择 JPG、PNG、GIF 或 WebP 图片' });
            atomicWrite(profileRoute[2] === '/avatar' ? avatar : cover, bytes);
          } else {
            const { signature } = await readJson(req);
            if (typeof signature !== 'string' || signature.length > 100)
              return json(res, 400, { error: '签名限 100 字' });
            atomicWrite(file, signature.trim());
          }
        }
        if (req.method === 'GET' || req.method === 'PUT')
          return json(res, 200, { ok: true, id, signature: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '',
            version: fs.statSync(cover, { throwIfNoEntry: false })?.mtimeMs,
            avatarVersion: fs.statSync(avatar, { throwIfNoEntry: false })?.mtimeMs });
      }
      if (p === '/api/moments/auto-settings' && req.method === 'GET')
        return json(res, 200, autoMomentsSettings());
      if (p === '/api/moments/auto-settings' && req.method === 'POST') {
        const body = await readJson(req);
        store.autoMoments ||= {};
        if (typeof body.enabled === 'boolean') store.autoMoments.enabled = body.enabled;
        if (['low', 'normal', 'high'].includes(body.frequency))
          store.autoMoments.frequency = body.frequency;
        saveStore();
        return json(res, 200, autoMomentsSettings());
      }
      // ---- moments （朋友圈）: 老公+三姐妹图文动态/点赞/评论 ----
      if (p === '/api/moments' && req.method === 'GET') {
        const viewer = url.searchParams.get('viewer') || 'me';
        const out = { posts: moments.list({
          viewer,
          author: url.searchParams.get('author') || null,
          before: url.searchParams.get('before') || null,
          limit: url.searchParams.get('limit') || 30 }) };
        if (url.searchParams.get('bundle')) {
          // One round-trip for the whole Moments page (posts + red-dot
          // notifications + every cover/signature), like big apps do.
          out.notifications = moments.notifications(viewer,
            Number(url.searchParams.get('since')) || 0);
          out.profiles = {};
          for (const pid of ['me', ...SISTERS.map(s => s.id)]) {
            const file = path.join(DATA_DIR, 'profiles', pid);
            out.profiles[pid] = {
              signature: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '',
              version: fs.statSync(file + '.image', { throwIfNoEntry: false })?.mtimeMs,
              avatarVersion: fs.statSync(file + '.avatar.image',
                { throwIfNoEntry: false })?.mtimeMs };
          }
        }
        return json(res, 200, out);
      }
      if (p === '/api/moments/notifications' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since')) || 0;
        return json(res, 200, { notifications: moments.notifications(
          url.searchParams.get('viewer') || 'me', since) });
      }
      if (p === '/api/moments' && req.method === 'POST') {
        const body = await readJson(req);
        // 502-safe retry: same idempotency key returns the already-created
        // post BEFORE upload validation (uploads are dropped after create).
        if (body.idempotencyKey) {
          const existing = moments.findByClientKey(String(body.idempotencyKey).slice(0, 128));
          if (existing) return json(res, 200, { post: existing, duplicate: true });
        }
        const uploadIds = [...new Set(Array.isArray(body.uploadIds) ? body.uploadIds : [])].slice(0, 10); // duplicate ids copy/retain once only
        const media = [];
        const copied = [];
        try {
          for (const uid of uploadIds) {
            const u = uploads.get(uid);
            if (!u || !fs.existsSync(u.file))
              throw Object.assign(new Error('附件已过期，请重新选择图片'), { status: 409, code: 'ATTACHMENT_EXPIRED' });
            const kind = mediaLib.classifyMediaKind(u.name, u.mime, u.name);
            if (!['image', 'audio'].includes(kind))
              throw Object.assign(new Error('朋友圈只支持图片和语音'), { status: 400 });
            if (u.size > 30 * 1024 * 1024)
              throw Object.assign(new Error('朋友圈图片/语音单个不超过 30MB'), { status: 413 });
            const mediaId = crypto.randomUUID();
            fs.mkdirSync(moments.mediaDir, { recursive: true });
            const dest = path.join(moments.mediaDir, mediaId);
            fs.copyFileSync(u.file, dest);
            try { fs.chmodSync(dest, 0o600); } catch {}
            copied.push(dest);
            media.push({ id: mediaId, kind, mime: u.mime, name: u.name });
          }
          const { post, pruned } = moments.create(
            { author: body.author, text: body.text, media,
              clientKey: body.idempotencyKey });
          for (const old of pruned)
            for (const m of old.media)
              fs.rmSync(path.join(moments.mediaDir, m.id), { force: true });
          dropUploads(uploadIds.map(id => ({ id })), 'remove'); // copied to moments dir: no duplicate retention
          // New sister post -> Sakura App 通知 (Web Push); own posts don't push.
          if (post.author !== 'me') {
            const sis = SISTERS.find(x => x.id === post.author);
            const settings = notifySettings();
            if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
              sendWebPushAll({ title: `${sis?.name || '姐姐'} 发了朋友圈`,
                body: (post.text || '发了一张图片').slice(0, 80),
                icon: `/avatars/${post.author}.jpg`, badge: '/icon-192.png',
                tag: 'moment-' + post.id, url: '/?moments=1' }).catch(() => {});
          }
          return json(res, 200, { post });
        } catch (e) {
          // Failure: copied files rolled back, uploads NOT retained as
          // sent (no sentAt) — they stay pending so a retry can reuse.
          for (const f of copied) fs.rmSync(f, { force: true });
          dropUploads(uploadIds.map(id => ({ id })), 'release');
          throw e;
        }
      }
      const momentMediaM = /^\/api\/moments\/media\/([0-9a-f-]{36})$/.exec(p);
      if (momentMediaM && req.method === 'GET') {
        const meta = moments.mediaMeta(momentMediaM[1]);
        const file = path.join(moments.mediaDir, momentMediaM[1]);
        if (!meta || !fs.existsSync(file)) return json(res, 404, { error: '图片不存在' });
        return rangeLib.sendFile(req, res, fs, file, fs.statSync(file).size,
          { 'content-type': meta.mime || 'application/octet-stream',
            'cache-control': 'private, max-age=31536000, immutable',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'",
            'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(meta.name || 'file')}` });
      }
      const momentLikeM = /^\/api\/moments\/([0-9a-f-]{36})\/like$/.exec(p);
      if (momentLikeM && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        // 点赞路由只调 setLike（幂等）：502 重试不会把赞翻回去。
        // 老客户端没带 liked 时按当前状态算目标值，仍走 setLike。
        const likeAuthor = body.author || 'me';
        const curPost = moments.get(momentLikeM[1]);
        const likedTarget = typeof body.liked === 'boolean' ? body.liked
          : !(curPost?.likes || []).includes(likeAuthor);
        const post = moments.setLike(momentLikeM[1], likeAuthor, likedTarget);
        if (post && (body.author || 'me') === 'me' && post.likes.includes('me'))
          autoMoments.onOwnerInteract(post, 'like');
        return post ? json(res, 200, { post }) : json(res, 404, { error: '动态不存在' });
      }
      const momentCommentM = /^\/api\/moments\/([0-9a-f-]{36})\/comments$/.exec(p);
      if (momentCommentM && req.method === 'POST') {
        const body = await readJson(req);
        const r = moments.addComment(momentCommentM[1], body);
        if (r && body.author === 'me') autoMoments.onOwnerInteract(r.post, 'comment');
        return r ? json(res, 200, r) : json(res, 404, { error: '动态不存在' });
      }
      const momentCommentDelM = /^\/api\/moments\/([0-9a-f-]{36})\/comments\/([0-9a-f-]{36})$/.exec(p);
      if (momentCommentDelM && req.method === 'DELETE') {
        const post = moments.deleteComment(momentCommentDelM[1], momentCommentDelM[2]);
        // Idempotent delete: retry after a lost response is success.
        return json(res, 200, { post, ok: true, already: !post });
      }
      const momentM = /^\/api\/moments\/([0-9a-f-]{36})$/.exec(p);
      if (momentM && req.method === 'DELETE') {
        const post = moments.deletePost(momentM[1]);
        if (!post) return json(res, 200, { ok: true, already: true });
        for (const m of post.media)
          fs.rmSync(path.join(moments.mediaDir, m.id), { force: true });
        return json(res, 200, { ok: true });
      }
      if (p === '/api/favorites' && req.method === 'GET')
        return json(res, 200, { favorites: extras.listFavorites() });
      if (p === '/api/favorites' && req.method === 'POST')
        return json(res, 200, { favorite: extras.addFavorite(await readJson(req)) });
      const favM = /^\/api\/favorites\/([0-9a-f-]{36})$/.exec(p);
      if (favM && req.method === 'DELETE')
        return json(res, 200, { ok: extras.deleteFavorite(favM[1]) });
      if (p === '/api/scheduled' && req.method === 'GET')
        return json(res, 200, { scheduled: extras.listScheduled() });
      if (p === '/api/scheduled' && req.method === 'POST')
        return json(res, 200, { item: extras.createScheduled(await readJson(req)) });
      const schedM = /^\/api\/scheduled\/([0-9a-f-]{36})$/.exec(p);
      if (schedM && req.method === 'PUT') {
        const item = extras.updateScheduled(schedM[1], await readJson(req));
        return item ? json(res, 200, { item }) : json(res, 404, { error: '定时消息不存在' });
      }
      if (schedM && req.method === 'DELETE')
        return json(res, 200, { ok: extras.deleteScheduled(schedM[1]) });
      if (p === '/api/status-board' && req.method === 'GET') {
        const board = [];
        for (const sis of SISTERS) {
          const state = await accountState(sis.id);
          let recent = null, sessionCount = null;
          if (canReceive(sis.id)) {
            try {
              const sessions = await listSessionsCached(sis.id);
              sessionCount = sessions.length;
              recent = sessions[0] ? { title: sessions[0].title, updatedAt: sessions[0].updatedAt || null } : null;
            } catch {}
          }
          board.push({ ...sis, ...state, sessionCount, recent });
        }
        return json(res, 200, { board, usage: extras.usageSummary(14),
          memoryCards: memoryStore.list().length,
          openTasks: taskStore.list().filter(t => t.status !== 'done').length,
          favorites: extras.listFavorites().length,
          scheduled: extras.listScheduled().filter(x => x.enabled).length });
      }
      return json(res, 404, { error: '没找到要找的内容' });
    }
    return serveStatic(req, res, p, url.searchParams.get('v'));
  } catch (e) {
    // 401 is reserved for the site login session. A sister's Muse cookie
    // being missing/expired is a per-account state (409), never a logout.
    if (!res.headersSent) json(res,
      e instanceof muse.NeedsAuth ? 409 : (e.status || (Number.isInteger(e.code) ? e.code : 500)),
      { error: publicError(e), code: e instanceof muse.NeedsAuth ? 'account_auth'
        : (typeof e.code === 'string' ? e.code : undefined) });
    else res.end();
  }
});


// ---- search: bounded concurrency + total deadline + coalescing ----
const searchInflight = new Map();
const SEARCH_DEADLINE_MS = Number(process.env.SISTERS_SEARCH_DEADLINE_MS || 25000);
const SEARCH_CONCURRENCY = Number(process.env.SISTERS_SEARCH_CONCURRENCY || 6);
async function runSearch(q, type, only, job) {
  const deadline = Date.now() + SEARCH_DEADLINE_MS;
  const active = SISTERS.filter(sis => (!only || only === sis.id) && getCookie(sis.id));
  const lists = await Promise.all(active.map(async sis => {
    try { return (await listSessionsCached(sis.id)).slice(0, 60); }
    catch { return []; }
  }));
  const tasks = searchLib.roundRobin(lists)
    .map((t, seq) => ({ ...t, seq }));
  const hitsBySister = active.map(() => []); // {seq, hit}
  let scannedSessions = 0, truncated = false;
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      if (job.cancelled) { truncated = true; return; }
      if (Date.now() > deadline) { truncated = true; return; }
      const { sisterIndex, item: sess, seq } = tasks[next++];
      const sis = active[sisterIndex];
      scannedSessions++;
      if ((type === 'all' || type === 'text') && searchLib.titleMatches(sess.title, q))
        hitsBySister[sisterIndex].push({ seq, hit: { sisterId: sis.id, sisterName: sis.name,
          sessionId: sess.id, title: sess.title, role: 'title', mediaTypes: ['text'],
          snippet: '对话标题：' + sess.title, ts: sess.updatedAt || null } });
      let messages = historyCacheGet(sis.id, sess);
      if (!messages) {
        try {
          messages = await withDeadline(
            withConn(sis.id, c => muse.fetchHistory(c, sess.id, 60), { retry: true }),
            Math.max(1, deadline - Date.now()),
            () => Object.assign(new Error('search deadline'), { code: 'SEARCH_DEADLINE' }));
        } catch { continue; }
        historyCacheSet(sis.id, sess, messages);
      }
      for (const hit of searchLib.searchMessages(
        visibleHistory(sis.id, sess.id, messages).map(mm => ({ ...mm, text: sanitizeInternalMarkers(mm.text) })), q, { type }))
        hitsBySister[sisterIndex].push({ seq, hit: { sisterId: sis.id, sisterName: sis.name,
          sessionId: sess.id, title: sess.title, ...hit } });
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(SEARCH_CONCURRENCY, Math.max(1, tasks.length)) }, worker));
  const perSister = hitsBySister.map(list =>
    list.sort((a, b) => a.seq - b.seq).map(x => x.hit));
  // External members: search their local single-chat record in-process
  // (no upstream to scan); same hit shape, fair-merged with the rest.
  const externalActive = SISTERS.filter(sis =>
    isExternal(sis.id) && (!only || only === sis.id));
  for (const sis of externalActive) {
    scannedSessions++;
    perSister.push(searchLib.searchMessages(
      (externalChats[sis.id] || []).map(mm =>
        ({ ...mm, text: sanitizeInternalMarkers(mm.text) })), q, { type })
      .map(hit => ({ sisterId: sis.id, sisterName: sis.name,
        sessionId: 'default', title: '主聊天', ...hit })));
  }
  const scanned = [...active, ...externalActive];
  const results = searchLib.fairMerge(perSister, 80);
  return { q, type, sister: only || 'all', results, scannedSessions, truncated,
    scannedSisters: scanned.length,
    perSisterCounts: Object.fromEntries(scanned.map(sis =>
      [sis.id, results.filter(r => r.sisterId === sis.id).length])),
    scope: '每位姐妹最近 60 个对话、每对话最近 60 条（凌霜/溟月为本地单聊记录），结果按姐妹公平配额' };
}

// ---- search history cache (keyed by session updatedAt, 10min TTL) ----
const historyCache = new Map();
function historyCacheGet(sisterId, sess) {
  const hit = historyCache.get(sisterId + ':' + sess.id);
  if (!hit || Date.now() - hit.at > 10 * 60e3) return null;
  if (sess.updatedAt != null && hit.updatedAt !== sess.updatedAt) return null;
  return hit.messages;
}
function historyCacheSet(sisterId, sess, messages) {
  if (historyCache.size > 300) historyCache.clear();
  historyCache.set(sisterId + ':' + sess.id,
    { at: Date.now(), updatedAt: sess.updatedAt ?? null, messages });
}


// ---- 自主朋友圈：姐妹随机自己发动态/点赞/评论，老公刷着点赞 ----
// 随机时刻/间隔/概率（非固定时间），08:30-23:00 避午睡，每日上限防刷屏。
function autoMomentsSettings() {
  return { enabled: store.autoMoments?.enabled !== false,
    frequency: ['low', 'normal', 'high'].includes(store.autoMoments?.frequency)
      ? store.autoMoments.frequency : 'normal' };
}
const AUTO_MOMENTS_FILE = path.join(DATA_DIR, 'automoments.json');
let autoMomentsState = readDataJson(AUTO_MOMENTS_FILE, {}, v =>
  isPlainObject(v) ? v : null) || {};
const autoMoments = createAutoMoments(autoMomentsState, {
  settings: autoMomentsSettings,
  save: state => { try { atomicWriteFile(AUTO_MOMENTS_FILE, JSON.stringify(state)); } catch {} },
  listRecent: () => moments.list({ limit: 30 }),
  getPost: id => moments.get(id),
  createPost: (author, text) => {
    const { post, pruned } = moments.create({ author, text, media: [] });
    for (const old of pruned)
      for (const m of old.media)
        fs.rmSync(path.join(moments.mediaDir, m.id), { force: true });
    const sis = SISTERS.find(x => x.id === author);
    const settings = notifySettings();
    if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
      sendWebPushAll({ title: `${sis?.name || '姐姐'} 发了朋友圈`,
        body: (post.text || '').slice(0, 80),
        icon: `/avatars/${author}.jpg`, badge: '/icon-192.png',
        tag: 'moment-' + post.id, url: '/?moments=1' }).catch(() => {});
    return post;
  },
  like: (postId, author) => moments.toggleLike(postId, author),
  comment: (postId, author, text) => moments.addComment(postId, { author, text }),
  generate: async (id, prompt) => {
    if (!canReceive(id)) throw new Error('not-connected');
    const ctx = await contextFor(id, {});
    try {
      const reply = await sendChatQueued(id, null, ctx.prefix + prompt, {
        onApproval: () => notifyApprovalNeeded(SISTERS.find(x => x.id === id) || { id }),
        timeoutMs: 240000,
      });
      ctx.commit();
      recordOwnReply(reply);
      recordUsage(id, reply.length);
      return reply;
    } catch (e) {
      if (e.sent) ctx.commit(); else ctx.rollback();
      throw e;
    }
  },
});
if (process.env.AUTO_MOMENTS_MS !== '0') {
  // 47 秒 tick 只是检查随机时刻到没到，发帖时刻本身随机不可预测
  setInterval(() => autoMoments.tick().catch(() => {}), 47000).unref?.();
  setTimeout(() => autoMoments.tick().catch(() => {}), 20000).unref?.();
}

// ---- 定时消息 runner: sends user-scheduled messages, then pushes notice ----
let scheduledRunning = false;
async function runScheduled() {
  if (scheduledRunning) return;
  const due = extras.dueScheduled();
  if (!due.length) return;
  scheduledRunning = true;
  try {
    for (const dueItem of due) {
      // Persist the claim BEFORE sending and recheck enabled/due inside;
      // a concurrent runner or a user disable wins here, not mid-send.
      const item = extras.claimScheduled(dueItem.id);
      if (!item) continue;
      const targets = item.target === 'group' ? SISTERS
        : SISTERS.filter(sis => sis.id === item.target);
      const outcomes = []; let anyFailed = false;
      for (const sis of targets) {
        // Recheck existence/enabled before EACH target: a delete or
        // disable mid-run stops the remaining sends.
        const current = extras.listScheduled().find(x => x.id === item.id);
        if (!current || !current.enabled) {
          outcomes.push('已取消（定时消息被删除或停用）');
          break;
        }
        const prior = current.progress?.[sis.id] || item.progress?.[sis.id];
        if (prior?.status === 'sent') { outcomes.push(sis.name + ' 已回复'); continue; }
        if (prior?.status === 'unknown') {
          outcomes.push(sis.name + ' 结果未知（不重发）'); continue;
        }
        if (!canReceive(sis.id)) {
          extras.markScheduledTarget(item.id, sis.id, 'failed', '尚未导入 Cookie');
          outcomes.push(sis.name + ' 未导入'); anyFailed = true; continue;
        }
        // Persist per-target claim before the send itself.
        extras.markScheduledTarget(item.id, sis.id, 'claimed');
        let ctx = null, dispatched = false;
        try {
          ctx = await contextFor(sis.id, {}); // real current session key
          const reply = await sendChatQueued(sis.id, null, ctx.prefix + item.text, {
            onDispatch: () => { dispatched = true; },
            onApproval: () => notifyApprovalNeeded(sis),
          });
          ctx.commit();
          extras.markScheduledTarget(item.id, sis.id, 'sent');
          recordOwnReply(await applySisterMomentActions(sis.id, reply));
          recordUsage(sis.id, reply.length);
          outcomes.push(sis.name + ' 已回复');
        } catch (e) {
          if (ctx) { if (e.sent) ctx.commit(); else ctx.rollback(); }
          // REPLY_TIMEOUT means delivered-but-unanswered: never resend.
          const delivered = e.sent || e.code === 'REPLY_TIMEOUT';
          extras.markScheduledTarget(item.id, sis.id,
            delivered ? 'unknown' : 'failed', publicError(e));
          outcomes.push(sis.name + (delivered ? ' 已发送（回复超时，不重发）' : ' 失败：' + publicError(e)));
          if (!delivered) anyFailed = true;
        }
      }
      const settled = extras.settleScheduled(item.id, outcomes.join('；'),
        { success: !anyFailed });
      const title = settled.done ? '⏰ 定时消息已发送' : '⏰ 定时消息发送失败，将重试';
      const bodyText = item.text.slice(0, 80) + '（' + outcomes.join('；') +
        (settled.done ? '' : `；第 ${settled.attempts} 次失败，稍后自动重试`) + '）';
      const settings = notifySettings();
      if (settings.enabled && settings.hasKey)
        await notifyLib.sendBark(barkKey().key, title, bodyText, SITE_URL).catch(() => {});
      if (settings.webPush.enabled && settings.webPush.subscriptions > 0)
        await sendWebPushAll({ title, body: bodyText, icon: '/avatars/group.jpg',
          badge: '/icon-192.png', tag: 'scheduled', url: '/' }).catch(() => {});
    }
  } finally { scheduledRunning = false; }
}
if (process.env.SCHEDULED_MS !== '0') {
  setInterval(() => runScheduled().catch(() => {}), 30000).unref?.();
}

server.listen(PORT, () => console.log(`sisters-web listening on :${PORT}`));
// Graceful shutdown on deploy: stop accepting, let in-flight SSE finish
// briefly (clients reattach via round replay after restart), close
// Noise conns, then exit before Docker's SIGKILL grace expires.
let shuttingDown = false;
function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${sig}: draining (${liveSse.size} SSE open)`);
  server.close(() => process.exit(0));
  setTimeout(() => {
    for (const res of liveSse) { try { res.end(); } catch {} }
    for (const conn of conns.values()) { try { conn.close(); } catch {} }
    setTimeout(() => process.exit(0), 500).unref?.();
  }, 6000).unref?.();
  setTimeout(() => process.exit(0), 9000).unref?.();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
