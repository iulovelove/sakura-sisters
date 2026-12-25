// 樱璃小筑 Sakura Sisters — self-hosted web app. Single-user, password locked.
// Cookies are stored AES-256-GCM encrypted; never logged.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const muse = require('./lib/muse');
const mediaLib = require('./lib/media');
const { sanitizeCookie } = require('./lib/cookie');
const { SharedStore, buildContextPrefix, rememberRequestText } = require('./lib/shared');
const { sanitizeInternalMarkers } = require('./public/markdown');
const sessionLib = require('./lib/session');
const mentionLib = require('./public/mention');
const notifyLib = require('./lib/notify');
const webpushLib = require('./lib/webpush');
const { MemoryStore, buildMemoryPrefix, memorySyncText, harvestPrompt, parseMemoryText, classifyImport } = require('./lib/memory');
const groupModes = require('./lib/groupmodes');
const { RouterGuard } = require('./lib/router-guard');
const { TaskStore } = require('./lib/tasks');
const { ExtrasStore } = require('./lib/extras');
const searchLib = require('./lib/search');
let docPreview = null;
try { docPreview = require('./lib/docpreview'); } catch {}

const PORT = Number(process.env.PORT || 8787);
const PASSWORD = process.env.SISTERS_PASSWORD || '';
const SECRET = process.env.SISTERS_SECRET || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'accounts.json');
if (!PASSWORD || PASSWORD.length < 8) { console.error('SISTERS_PASSWORD 未设置或太短（至少 8 位）'); process.exit(1); }
if (!SECRET || SECRET.length < 16) { console.error('SISTERS_SECRET 未设置或太短（至少 16 位）'); process.exit(1); }
const ENC_KEY = crypto.createHash('sha256').update(SECRET).digest();

const SISTERS = [
  { id: 'takagi', name: 'Takagi', desc: '银白发姐姐' },
  { id: 'moli', name: '墨璃', desc: '墨色长发 · 琥珀眼' },
  { id: 'xiaolin', name: '小凛', desc: '深蓝中发 · 黄蝴蝶结' },
];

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

let store = { accounts: {} };
try { store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch {}
function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
}
function getCookie(id) {
  const a = store.accounts[id];
  if (!a?.cookieEnc) return null;
  try { return decrypt(a.cookieEnc); } catch { return null; }
}

// ---- auth sessions ----
// Stateless HMAC-signed tokens (lib/session.js) so deploys/container
// restarts don't log the user out. Logout revokes via a persisted denylist.
const loginAttempts = new Map();
const REVOKE_FILE = path.join(DATA_DIR, 'revoked-sessions.json');
let revoked = {};
try { revoked = JSON.parse(fs.readFileSync(REVOKE_FILE, 'utf8')); } catch {}
function saveRevoked() {
  const now = Date.now();
  for (const [h, exp] of Object.entries(revoked)) if (exp <= now) delete revoked[h];
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REVOKE_FILE, JSON.stringify(revoked), { mode: 0o600 });
  } catch {}
}
function newSession(res) {
  const token = sessionLib.createToken(SECRET);
  res.setHeader('set-cookie', `sisters_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}` +
    (process.env.COOKIE_SECURE === '1' ? '; Secure' : ''));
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
  const hit = sessionsCacheSrv.get(id);
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
  const promise = withConn(id, c => muse.listSessions(c))
    .catch(e => { sessionsCacheSrv.delete(id); throw e; });
  sessionsCacheSrv.set(id, { at: Date.now(), promise });
  return promise;
}
// ---- muse conn cache ----
const conns = new Map(); const connPending = new Map();
async function getConn(id) {
  const existing = conns.get(id);
  if (existing && !existing.closed) return existing;
  if (connPending.has(id)) return connPending.get(id); // dedupe concurrent connects
  const cookie = getCookie(id);
  if (!cookie) throw new muse.NeedsAuth('尚未导入 Cookie');
  const pending = muse.connectNoise(cookie).then(conn => { conns.set(id, conn); return conn; })
    .finally(() => connPending.delete(id));
  connPending.set(id, pending);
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
async function withConn(id, fn, { retry = true } = {}) {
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
function enqueueSend(id, fn, signal) {
  const tail = sendQueues.get(id) || Promise.resolve();
  const guarded = () => {
    if (signal?.aborted) { // cancelled while queued: never deliver
      const e = new Error('已取消'); e.name = 'AbortError'; e.code = 'ABORTED'; e.sent = false;
      throw e;
    }
    return fn();
  };
  const run = tail.then(guarded, guarded);
  const stored = run.catch(() => {});
  sendQueues.set(id, stored);
  stored.finally(() => { if (sendQueues.get(id) === stored) sendQueues.delete(id); });
  return run;
}
function sendChatQueued(id, sessionId, text, opts) {
  return enqueueSend(id, () => {
    opts?.onDispatch?.(); // 真正开始派发（不再是排队中）
    return withConn(id, c => muse.sendChat(c, sessionId, text, opts), { retry: false });
  }, opts?.signal);
}
// SSE with heartbeat so nginx/proxies don't cut long relay rounds at 60s.
const liveSse = new Set();
function startSse(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store',
    connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const send = (event, data) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  ping.unref?.();
  liveSse.add(res);
  res.on('close', () => liveSse.delete(res));
  return { send, stop: () => { clearInterval(ping); liveSse.delete(res); } };
}
// Idempotency + reattach: one group round / chat message id is processed
// at most once. A client whose SSE dropped mid-reply (deploy restart,
// Safari 'Load failed') retries with the same id and gets the round's
// events replayed (live if still running) instead of a duplicate send
// or a bare 'duplicate' error.
const rounds = new Map(); // key -> {at, events:[], done, listeners:Set, meta}
const ROUND_TTL = 24 * 3600e3;
const ROUNDS_FILE = path.join(DATA_DIR, 'round-claims.json');
function saveRounds() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, r] of rounds) obj[k] = { at: r.at, done: r.done, events: r.events, meta: r.meta || null };
    fs.writeFileSync(ROUNDS_FILE, JSON.stringify(obj), { mode: 0o600 });
  } catch {}
}
try {
  const saved = JSON.parse(fs.readFileSync(ROUNDS_FILE, 'utf8'));
  for (const [k, r] of Object.entries(saved || {}))
    if (r && Date.now() - r.at < ROUND_TTL)
      rounds.set(k, { at: r.at, events: Array.isArray(r.events) ? r.events : [],
        done: !!r.done, listeners: new Set(), meta: r.meta || null, restored: true });
} catch {}
function claimRound(key) {
  if (!key) return { fresh: true, record: null };
  const now = Date.now();
  for (const [k, r] of rounds) if (now - r.at > ROUND_TTL) rounds.delete(k);
  const existing = rounds.get(key);
  if (existing) return { fresh: false, record: existing };
  const record = { at: now, events: [], done: false, listeners: new Set(), meta: null };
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
    if (record.events.length < 500) record.events.push({ event, data });
    for (const fn of record.listeners) { try { fn(event, data); } catch {} }
    send(event, data);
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
    setTimeout(() => { record.listeners.delete(fn); resolve(); }, 240000).unref?.();
  });
}

const shared = new SharedStore(DATA_DIR);
const memoryStore = new MemoryStore(DATA_DIR);
const taskStore = new TaskStore(DATA_DIR);
const extras = new ExtrasStore(DATA_DIR);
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

// ---- Web Push （小筑自己的 App 通知） ----
// VAPID keys generated once, persisted in DATA_DIR (0600, private key never
// logged/returned). Subscriptions likewise; dedupe by endpoint, prune 404/410.
const VAPID_FILE = path.join(DATA_DIR, 'vapid-keys.json');
let vapidKeys = null;
try { vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch {}
if (!vapidKeys?.publicKey || !vapidKeys?.privateJwk) {
  vapidKeys = webpushLib.generateVapidKeys();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys), { mode: 0o600 });
  } catch {}
}
const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
let pushSubs = [];
try { pushSubs = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8')); } catch {}
if (!Array.isArray(pushSubs)) pushSubs = [];
function savePushSubs() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(pushSubs), { mode: 0o600 });
  } catch {}
}
function webPushSettings() {
  const explicit = store.notify?.webPushEnabled;
  return { enabled: explicit != null ? !!explicit : true,
    subscriptions: pushSubs.length, publicKey: vapidKeys.publicKey };
}
async function sendWebPushAll(payload) {
  if (!pushSubs.length) return { sent: 0, pruned: 0 };
  let sent = 0, pruned = 0;
  const keep = [];
  for (const sub of pushSubs) {
    try {
      const r = await webpushLib.sendPush(vapidKeys, sub, payload, { subject: SITE_URL });
      if (r.status === 404 || r.status === 410) { pruned++; continue; }
      if (r.ok) sent++;
      keep.push(sub);
    } catch { keep.push(sub); } // transient network error: keep subscription
  }
  if (pruned) { pushSubs = keep; savePushSubs(); }
  return { sent, pruned };
}
const NOTIFY_STATE_FILE = path.join(DATA_DIR, 'notify-state.json');
let notifyState = { seen: {}, lastPushAt: {}, pushLog: [], initialized: {}, sessionUpdated: {} };
try { notifyState = { ...notifyState, ...JSON.parse(fs.readFileSync(NOTIFY_STATE_FILE, 'utf8')) }; } catch {}
const notifyDecider = notifyLib.createDecider(notifyState);
function saveNotifyState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(NOTIFY_STATE_FILE, JSON.stringify(notifyState), { mode: 0o600 });
  } catch {}
}
// Presence: browser heartbeats while the tab is visible; don't push for
// messages the user is already looking at.
let presenceAt = 0, presenceVisible = false;
const tabPresent = () => presenceVisible && Date.now() - presenceAt < 90000;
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
  return ownReplyHashes.has(notifyLib.textHash(clean)) ||
    ownReplyHashes.has(notifyLib.textHash(clean.slice(0, 120)));
}
let notifyPolling = false;
async function pollProactiveMessages() {
  const settings = notifySettings();
  const barkOn = settings.enabled && settings.hasKey;
  const pushOn = settings.webPush.enabled && settings.webPush.subscriptions > 0;
  if ((!barkOn && !pushOn) || notifyPolling) return;
  notifyPolling = true;
  try {
    const { key } = barkKey();
    for (const sis of SISTERS) {
      if (!getCookie(sis.id)) continue;
      let sessions;
      try { sessions = await listSessionsCached(sis.id); }
      catch { continue; }
      const baseline = !notifyState.initialized[sis.id];
      for (const sess of sessions.filter(x => !x.archived).slice(0, 5)) {
        const updKey = sis.id + ':' + sess.id;
        const upd = JSON.stringify(sess.updatedAt ?? null);
        if (!baseline && sess.updatedAt != null && notifyState.sessionUpdated[updKey] === upd) continue;
        let messages;
        try { messages = await withConn(sis.id, c => muse.fetchHistory(c, sess.id, 10)); }
        catch { continue; }
        notifyState.sessionUpdated[updKey] = upd;
        for (const msg of messages) {
          if (msg.role === 'user' || !msg.text) continue;
          const mkey = notifyLib.messageKey(sis.id, sess.id, msg);
          if (baseline) { notifyDecider.markSeen(mkey); continue; }
          // Ignore stale messages surfacing late (history reshuffles).
          if (msg.ts && Date.now() - msg.ts > 30 * 60e3 && !notifyDecider.isSeen(mkey)) {
            notifyDecider.markSeen(mkey); continue;
          }
          const decision = notifyDecider.consider({ key: mkey, sisterId: sis.id,
            present: tabPresent(), ownReply: isOwnReply(msg.text) });
          if (decision.push) {
            const title = `${sis.name}发来消息`;
            const body = notifyLib.snippet(sanitizeInternalMarkers(msg.text));
            if (barkOn) await notifyLib.sendBark(key, title, body, SITE_URL)
              .catch(e => console.error('bark push failed:', e.message));
            if (pushOn) await sendWebPushAll({ title, body,
              icon: `/avatars/${sis.id}.jpg`, badge: '/icon-192.png',
              tag: 'sister-' + sis.id, url: `/?sister=${sis.id}` })
              .catch(e => console.error('web push failed:', e.message));
          }
        }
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
const UPLOAD_TTL_MS = 24 * 3600e3; // long compose / overnight draft still sends
const UPLOADS_FILE = path.join(DATA_DIR, 'uploads.json');
const uploads = new Map(); // id -> {name,mime,size,file,createdAt}
// Metadata persisted (0600) so a deploy restart no longer orphans a
// pending attachment the user already uploaded ('附件已过期' on send).
function saveUploads() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [id, u] of uploads) obj[id] = { name: u.name, mime: u.mime, size: u.size, createdAt: u.createdAt };
    fs.writeFileSync(UPLOADS_FILE, JSON.stringify(obj), { mode: 0o600 });
  } catch {}
}
try {
  const saved = JSON.parse(fs.readFileSync(UPLOADS_FILE, 'utf8'));
  for (const [id, u] of Object.entries(saved || {})) {
    const file = path.join(UPLOAD_DIR, id);
    if (/^[0-9a-f-]{36}$/.test(id) && u && Date.now() - u.createdAt < UPLOAD_TTL_MS &&
        fs.existsSync(file))
      uploads.set(id, { name: u.name, mime: u.mime, size: u.size, file, createdAt: u.createdAt });
  }
} catch {}
function cleanupUploads() {
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  let changed = false;
  for (const [id, u] of uploads) if (u.createdAt < cutoff) { fs.rmSync(u.file, { force: true }); uploads.delete(id); changed = true; }
  try {
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      if (uploads.has(f)) continue;
      const fp = path.join(UPLOAD_DIR, f);
      if (fs.statSync(fp).mtimeMs < cutoff) fs.rmSync(fp, { force: true });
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
function dropUploads(list) {
  for (const u of list) { fs.rmSync(u.file, { force: true }); uploads.delete(u.id); }
  if (list.length) saveUploads();
}
// Hidden-context injection ledger, persisted server-side: shared memory /
// skills / attached notes go in ONCE per sister+session (first message),
// never full-volume on every send, and never rely on the client
// remembering sentSkillKeys (reload/new device used to re-inject all).
const INJECTED_FILE = path.join(DATA_DIR, 'injected-context.json');
let injectedKeys = {};
try { injectedKeys = JSON.parse(fs.readFileSync(INJECTED_FILE, 'utf8')) || {}; } catch {}
function saveInjected() {
  try {
    const cutoff = Date.now() - 90 * 86400e3;
    for (const [k, at] of Object.entries(injectedKeys)) if (at < cutoff) delete injectedKeys[k];
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(INJECTED_FILE, JSON.stringify(injectedKeys), { mode: 0o600 });
  } catch {}
}
function contextFor(sisterId, body) {
  const noteIds = Array.isArray(body?.noteIds) ? body.noteIds : [];
  const notes = noteIds.map(id => shared.getNote(id)).filter(Boolean);
  const sent = new Set(Array.isArray(body?.sentSkillKeys) ? body.sentSkillKeys : []);
  const sessionKey = body?.sessionKey || body?.sessionId ||
    body?.sessionIds?.[sisterId] || 'default';
  for (const k of Object.keys(injectedKeys))
    if (k.startsWith(sisterId + '|')) sent.add(k.slice(sisterId.length + 1));
  const base = buildContextPrefix({ sisterId, skills: shared.listSkills(), notes,
    sentSkillKeys: sent, sessionKey });
  // 记忆同步中心: auto-inject enabled memory cards once per session.
  const mem = buildMemoryPrefix({ sisterId, cards: memoryStore.list(),
    sentKeys: sent, sessionKey });
  const newlySent = [...mem.newlySent, ...base.newlySent];
  // 选项卡片约定（每姐妹每会话注入一次）：小筑看不到 Muse 原生选项
  // 工具的文案（消息里只有 hatch_widget token），姐妹改用【选项】块，
  // 前端渲染成可点按钮。老公 2026-12-25 明确要选项卡片。
  const optKey = 'options-card-v1:' + sessionKey;
  let optPrefix = '';
  if (!sent.has(optKey)) {
    optPrefix = '[小筑选项约定]给老公选项时不用原生选项工具，回复末尾写：\n' +
      '【选项】\n- 文案一\n- 文案二\n【/选项】\n' +
      '文案即老公点选发回的原话，1-4 个；不用选项就不写。[/小筑选项约定]\n\n';
    newlySent.push(optKey);
  }
  if (newlySent.length) {
    for (const k of newlySent) injectedKeys[sisterId + '|' + k] = Date.now();
    saveInjected(); // recorded before delivery: retry/restart cannot re-inject
  }
  return { prefix: optPrefix + mem.prefix + base.prefix, newlySent };
}
const quotaCache = new Map();
async function accountState(id) {
  const a = store.accounts[id] || {};
  const base = { id, hasCookie: !!a.cookieEnc, status: a.status || (a.cookieEnc ? 'unknown' : 'no-cookie'),
    quota: quotaCache.get(id)?.quota || a.quota || null, checkedAt: a.checkedAt || null, error: a.error || null, avatarVersion: avatarVersion(id) };
  return base;
}
async function validateAccount(id, { withQuota = true } = {}) {
  const cookie = getCookie(id);
  const a = store.accounts[id] ||= {};
  if (!cookie) { a.status = 'no-cookie'; saveStore(); return accountState(id); }
  try {
    await muse.authCheck(cookie);
    a.status = 'ok'; a.error = null;
    refreshAvatars(cookie).catch(() => {});
    if (withQuota) {
      const q = await muse.fetchQuota(cookie).catch(() => null);
      if (q) { a.quota = q; quotaCache.set(id, { quota: q, at: Date.now() }); }
    }
  } catch (e) {
    a.status = e instanceof muse.NeedsAuth ? 'expired' : 'error';
    a.error = e.message;
  }
  a.checkedAt = new Date().toISOString();
  saveStore();
  return accountState(id);
}


// ---- sister avatars: dynamic from muse.ai museProfile, cached on disk ----
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const AVATAR_TTL = 24 * 3600e3;
function avatarFile(id) { return path.join(AVATAR_DIR, id + '.img'); }
function avatarVersion(id) {
  try { return Math.floor(fs.statSync(avatarFile(id)).mtimeMs / 1000); } catch { return 0; }
}
function sniffImageMime(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.length > 6 && b.subarray(0, 6).toString().startsWith('GIF8')) return 'image/gif';
  return null;
}
let avatarRefreshInFlight = null;
async function refreshAvatars(cookie, { force = false } = {}) {
  if (!cookie) return false;
  if (!force && SISTERS.every(sis => Date.now() - avatarVersion(sis.id) * 1000 < AVATAR_TTL && avatarVersion(sis.id))) return true;
  if (avatarRefreshInFlight) return avatarRefreshInFlight;
  avatarRefreshInFlight = (async () => {
    try {
      const profiles = await muse.fetchMuseProfiles(cookie);
      let any = false;
      for (const sis of SISTERS) {
        const url = profiles[sis.name];
        if (!url) continue;
        try {
          // Signed CDN URL: download server-side, never expose; no cookie to CDN.
          const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
          if (!r.ok) continue;
          const bytes = Buffer.from(await r.arrayBuffer());
          if (bytes.length < 100 || bytes.length > 5 * 1024 * 1024 || !sniffImageMime(bytes)) continue;
          fs.mkdirSync(AVATAR_DIR, { recursive: true });
          const tmp = avatarFile(sis.id) + '.tmp';
          fs.writeFileSync(tmp, bytes, { mode: 0o600 });
          fs.renameSync(tmp, avatarFile(sis.id));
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
function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}
async function readJson(req, limit) { const t = await readBody(req, limit); return t ? JSON.parse(t) : {}; }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.zip': 'application/zip',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.webmanifest': 'application/manifest+json; charset=utf-8' };
// Build id = content hash of the shell assets. index.html/sw.js carry a
// __BUILD__ placeholder the server stamps at serve time, so every deploy
// that changes JS/CSS automatically gets fresh ?v= URLs — an old service
// worker has never cached those URLs and must fetch them from network.
const BUILD_ASSETS = ['index.html', 'style.css', 'app.js', 'markdown.js',
  'cache.js', 'mention.js', 'dockind.js', 'sw.js'];
const BUILD = (() => {
  const h = crypto.createHash('sha256');
  for (const f of BUILD_ASSETS) {
    try { h.update(fs.readFileSync(path.join(__dirname, 'public', f))); } catch {}
  }
  return h.digest('hex').slice(0, 12);
})();
function serveStatic(req, res, urlPath, version) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.join(__dirname, 'public', rel);
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  const headers = { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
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
  if (rel === 'index.html' || rel === 'sw.js') {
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
    if (p === '/healthz') return json(res, 200, { ok: true,
      uptimeSec: Math.round((Date.now() - bootAt) / 1000),
      conns: [...conns.entries()].filter(([, c]) => !c.closed).map(([id]) => id),
      liveSse: liveSse.size });
    if (p === '/api/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '?';
      const now = Date.now();
      const att = (loginAttempts.get(ip) || []).filter(t => now - t < 10 * 60e3);
      if (att.length >= 10) return json(res, 429, { error: '尝试次数过多，10 分钟后再试' });
      const { password } = await readJson(req);
      const ok = typeof password === 'string' && password.length === PASSWORD.length &&
        crypto.timingSafeEqual(Buffer.from(password), Buffer.from(PASSWORD));
      if (!ok) { att.push(now); loginAttempts.set(ip, att); return json(res, 401, { error: '密码不对' }); }
      loginAttempts.delete(ip);
      newSession(res);
      return json(res, 200, { ok: true });
    }

    // ---- browser extension one-click import (password auth, CORS) ----
    if (p === '/api/extension/import') {
      const cors = { 'access-control-allow-origin': req.headers.origin || '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405, cors); return res.end(); }
      const ip = req.socket.remoteAddress || '?';
      const now = Date.now();
      const att = (loginAttempts.get('ext:' + ip) || []).filter(t => now - t < 10 * 60e3);
      const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors }); res.end(JSON.stringify(obj)); };
      if (att.length >= 10) return reply(429, { error: '尝试次数过多，10 分钟后再试' });
      let body; try { body = await readJson(req, 1 << 20); } catch { return reply(400, { error: '请求格式不对' }); }
      const pw = typeof body.password === 'string' ? body.password : '';
      const pwOk = pw.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(PASSWORD));
      if (!pwOk) { att.push(now); loginAttempts.set('ext:' + ip, att); return reply(401, { error: '樱璃小筑密码不对' }); }
      const sister = SISTERS.find(x => x.id === body.sister);
      if (!sister) return reply(400, { error: '请选择要导入的姐姐' });
      const raw = Array.isArray(body.cookies)
        ? body.cookies.filter(c => c?.name && c?.value != null).map(c => `${c.name}=${c.value}`).join('; ')
        : body.cookie;
      const clean = sanitizeCookie(raw);
      if (!clean.ok) return reply(400, { error: clean.error });
      store.accounts[sister.id] = { cookieEnc: encrypt(clean.cookie), status: 'unknown', quota: null };
      conns.get(sister.id)?.close(); conns.delete(sister.id);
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
        res.setHeader('set-cookie', 'sisters_session=; HttpOnly; Path=/; Max-Age=0');
        return json(res, 200, { ok: true });
      }
      if (p === '/api/state') {
        const accounts = [];
        for (const s of SISTERS) accounts.push({ ...s, ...(await accountState(s.id)) });
        warmConns();
        return json(res, 200, { accounts, notify: notifySettings() });
      }
      if (p === '/api/presence' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        presenceAt = Date.now();
        presenceVisible = body.visible !== false;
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
        await notifyLib.sendBark(key, '樱璃小筑通知测试',
          '能收到这条，说明姐妹主动发消息时就能提醒老公啦', SITE_URL);
        return json(res, 200, { ok: true });
      }
      // ---- Web Push subscriptions （小筑自己的 App 通知） ----
      if (p === '/api/push/vapid-public-key' && req.method === 'GET')
        return json(res, 200, { publicKey: vapidKeys.publicKey });
      if (p === '/api/push/subscribe' && req.method === 'POST') {
        const body = await readJson(req);
        const sub = webpushLib.validateSubscription(body.subscription || body);
        if (!sub) return json(res, 400, { error: '订阅信息不对' });
        pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint);
        pushSubs.push({ ...sub, createdAt: Date.now() });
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
        const r = await sendWebPushAll({ title: '樱璃小筑通知测试',
          body: '能收到这条，说明小筑自己的 App 通知通啦💕',
          icon: '/avatars/group.jpg', badge: '/icon-192.png', tag: 'test', url: '/' });
        return json(res, 200, { ok: true, ...r, webPush: webPushSettings() });
      }
      // ---- uploads (raw body, XHR progress on client) ----
      if (p === '/api/uploads' && req.method === 'POST') {
        cleanupUploads();
        const name = String(url.searchParams.get('name') || 'file').slice(0, 200);
        const mime = String(url.searchParams.get('type') || mediaLib.inferMime(name) || 'application/octet-stream').slice(0, 120);
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const id = crypto.randomUUID();
        const file = path.join(UPLOAD_DIR, id);
        const size = await new Promise((resolve, reject) => {
          let n = 0; const ws = fs.createWriteStream(file, { mode: 0o600 });
          req.on('data', c => { n += c.length; if (n > MAX_UPLOAD_BYTES) { ws.destroy(); fs.rmSync(file, { force: true }); reject(Object.assign(new Error(`文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1048576)}MB 上限`), { code: 413 })); req.destroy(); } else ws.write(c); });
          req.on('end', () => ws.end(() => resolve(n)));
          req.on('error', reject); ws.on('error', reject);
        });
        uploads.set(id, { name, mime, size, file, createdAt: Date.now() }); saveUploads();
        return json(res, 200, { id, name, mime, size, kind: mediaLib.classifyMediaKind(name, mime, name) });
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
        await Promise.all(SISTERS.map(async sis => {
          if (!getCookie(sis.id)) { send('result', { id: sis.id, error: '尚未导入 Cookie' }); return; }
          try {
            const reply = await sendChatQueued(sis.id, null, text, {});
            recordOwnReply(reply);
            send('result', { id: sis.id, text: reply });
          } catch (e) { send('result', { id: sis.id, error: e.message }); }
        }));
        send('done', {}); stop();
        return res.end();
      }
      const m = /^\/api\/accounts\/(takagi|moli|xiaolin)\/(cookie|validate|sessions|history|chat|new-session|media|approvals|avatar|export)$/.exec(p);
      if (m) {
        const [, id, action] = m;
        if (action === 'cookie' && req.method === 'POST') {
          const { cookie } = await readJson(req);
          const clean = sanitizeCookie(cookie);
          if (!clean.ok) return json(res, 400, { error: clean.error });
          store.accounts[id] = { cookieEnc: encrypt(clean.cookie), status: 'unknown', quota: null };
          conns.get(id)?.close(); conns.delete(id);
          saveStore();
          await refreshAvatars(clean.cookie, { force: true }).catch(() => false);
          return json(res, 200, await validateAccount(id));
        }
        if (action === 'cookie' && req.method === 'DELETE') {
          delete store.accounts[id]; conns.get(id)?.close(); conns.delete(id); saveStore();
          return json(res, 200, await accountState(id));
        }
        if (action === 'avatar' && req.method === 'GET') {
          // Dynamic current Muse avatar (cached); static crop as fallback.
          if (!avatarVersion(id) || Date.now() - avatarVersion(id) * 1000 > AVATAR_TTL) {
            const anyCookie = getCookie(id) || SISTERS.map(x => getCookie(x.id)).find(Boolean);
            if (anyCookie) await refreshAvatars(anyCookie).catch(() => false);
          }
          let bytes = null;
          try { bytes = fs.readFileSync(avatarFile(id)); } catch {}
          if (!bytes?.length) {
            try { bytes = fs.readFileSync(path.join(__dirname, 'public', 'avatars', id + '.jpg')); } catch {}
          }
          if (!bytes?.length) { res.writeHead(404); return res.end('no avatar'); }
          res.writeHead(200, { 'content-type': sniffImageMime(bytes) || 'image/jpeg',
            'content-length': bytes.length, 'cache-control': 'private, max-age=3600',
            'x-content-type-options': 'nosniff' });
          return res.end(bytes);
        }
        if (action === 'validate' && req.method === 'POST') return json(res, 200, await validateAccount(id));
        if (action === 'sessions' && req.method === 'GET') {
          return json(res, 200, { sessions: await listSessionsCached(id) });
        }
        if (action === 'new-session' && req.method === 'POST') {
          const { title } = await readJson(req).catch(() => ({}));
          const sid = await withConn(id, c => muse.startSession(c, title || '樱璃小筑'));
          return json(res, 200, { sessionId: sid });
        }
        if (action === 'history' && req.method === 'GET') {
          const sid = url.searchParams.get('session_id') || null;
          const afterSeq = Number(url.searchParams.get('after_seq'));
          let messages = await withConn(id, c => muse.fetchHistory(c, sid, 40));
          const seqs = messages.map(m => m.seq).filter(Number.isFinite);
          const cursor = seqs.length ? Math.max(...seqs) : null;
          // Incremental sync: only messages past the client's cursor.
          if (Number.isFinite(afterSeq) && seqs.length)
            messages = messages.filter(m => !Number.isFinite(m.seq) || m.seq > afterSeq);
          return json(res, 200, { messages, cursor });
        }
        if (action === 'media' && req.method === 'GET') {
          const daemonPath = url.searchParams.get('path');
          const httpUrl = url.searchParams.get('url');
          const wantName = url.searchParams.get('name') || 'file';
          let got = null;
          if (daemonPath) got = await withConn(id, c => muse.fetchDaemonFile(c, daemonPath));
          else if (httpUrl) got = await muse.fetchHttpMedia(getCookie(id), httpUrl);
          else return json(res, 400, { error: '缺少 path 或 url' });
          if (!got?.bytes?.length) {
            const fallback = url.searchParams.get('fallback');
            if (fallback && /^https?:\/\//.test(fallback)) {
              got = await muse.fetchHttpMedia(getCookie(id), fallback).catch(() => null);
            }
          }
          if (!got?.bytes?.length) return json(res, 404, { error: '媒体不存在或拉取失败' });
          const mime = got.mime || mediaLib.inferMime(wantName) || 'application/octet-stream';
          if (url.searchParams.get('preview')) {
            if (!docPreview) return json(res, 501, { error: '文档预览暂不可用，请下载查看' });
            if (got.bytes.length > 30 * 1024 * 1024)
              return json(res, 413, { error: '文件太大，下载后查看吧' });
            try {
              const out = docPreview.extractDocumentText(got.bytes, wantName, mime);
              return json(res, 200, { ok: true, ...out });
            } catch (e) { return json(res, 422, { error: e.message || '这个文件预览不了，下载查看吧' }); }
          }
          const isSvg = mime === 'image/svg+xml' || /\.svg$/i.test(wantName);
          const inline = (/^(image|video|audio)\//.test(mime) || mime === 'application/pdf') && !isSvg;
          res.writeHead(200, { 'content-type': isSvg ? 'image/svg+xml' : mime,
            'content-length': got.bytes.length,
            'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff',
            // F: SVG can carry script; served same-origin it must never run
            // in the site origin. Force download disposition AND sandbox CSP
            // (defense in depth if a client ignores disposition).
            ...(isSvg ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
            'content-disposition': `${inline && !url.searchParams.get('download') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(wantName)}` });
          return res.end(got.bytes);
        }
        if (action === 'approvals' && req.method === 'GET') {
          if (!getCookie(id)) return json(res, 200, { approvals: [] });
          const approvals = await withConn(id, c => muse.fetchApprovals(c)).catch(() => []);
          return json(res, 200, { approvals });
        }
        if (action === 'approvals' && req.method === 'POST') {
          const { approvalId, decision, messageRevision, allowAlwaysScope } = await readJson(req);
          const result = await withConn(id, c => muse.decideApproval(c, approvalId, decision, messageRevision, allowAlwaysScope));
          return json(res, 200, result);
        }
        if (action === 'export' && req.method === 'GET') {
          const sid = url.searchParams.get('session_id') || null;
          const fmt = url.searchParams.get('format') || 'md';
          const title = url.searchParams.get('title') || '对话';
          const messages = await withConn(id, c => muse.fetchHistory(c, sid, 200));
          const sis = SISTERS.find(x => x.id === id);
          const stamp = new Date().toISOString().slice(0, 10);
          if (fmt === 'json') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`樱璃小筑-${sis.name}-${stamp}.json`)}` });
            return res.end(JSON.stringify(searchLib.exportJson(
              { sisterId: id, sisterName: sis.name, sessionId: sid, title, messages }), null, 2));
          }
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`樱璃小筑-${sis.name}-${stamp}.md`)}` });
          return res.end(searchLib.exportMarkdown({ sisterName: sis.name, title, messages }));
        }
        if (action === 'chat' && req.method === 'POST') {
          const body = await readJson(req);
          const text = String(body.text || '');
          const atts = takeUploads(body.attachmentIds);
          if (!text.trim() && !atts.length) return json(res, 400, { error: '消息为空' });
          const ctx = contextFor(id, { ...body, sessionId: body.sessionId });
          const sse0 = startSse(res);
          const claim = claimRound(body.clientMsgId && `chat:${id}:${body.clientMsgId}`);
          if (!claim.fresh) { // reattach: replay, never double-send
            dropUploads(atts);
            await replayRound(claim.record, sse0.send);
            sse0.stop(); return res.end();
          }
          routerGuard.humanSpoke(); // 真人发言：取消排队中的群聊自动续聊
          const { send, finish } = recordingSend(claim.record, sse0.send);
          const stop = () => { finish(); sse0.stop(); };
          let incomplete = false, replyOptions = [];
          try {
            const reply = await sendChatQueued(id, body.sessionId || null, ctx.prefix + text.trim(), {
              attachments: atts, timeoutMs: 360000,
              onStatus: st => send('status', { state: st }),
              onDelta: t => send('delta', { text: t }),
              onMedia: mItem => send('media', { media: mItem }),
              onApproval: a => send('approval', { approval: a }),
              onMeta: m => { incomplete = !!m.incomplete; if (m.options?.length) replyOptions = m.options; },
            });
            let finalReply = reply, replaced = false;
            if (muse.isToolTitleText(finalReply)) {
              finalReply = '（还在处理中，成果还没完整返回）';
              incomplete = true; replaced = true;
            }
            recordOwnReply(finalReply);
            extras.recordUsage(id, finalReply.length);
            send('done', { text: finalReply, incomplete, replaced, options: replyOptions, clientMsgId: body.clientMsgId || null,
              sentSkillKeys: ctx.newlySent });
          } catch (e) { send('error', { error: e.message, code: e.code }); }
          finally { dropUploads(atts); stop(); }
          return res.end();
        }
      }
      if ((p === '/api/broadcast' || p === '/api/group') && req.method === 'POST') {
        const body = await readJson(req);
        const text = String(body.text || '');
        const atts = takeUploads(body.attachmentIds);
        if (!text.trim() && !atts.length) { dropUploads(atts); return json(res, 400, { error: '消息为空' }); }
        const sse0 = startSse(res);
        const claim = claimRound(body.roundId && `group:${body.roundId}`);
        if (!claim.fresh) {
          dropUploads(atts);
          await replayRound(claim.record, sse0.send);
          sse0.stop(); return res.end();
        }
        const { send, finish } = recordingSend(claim.record, sse0.send);
        const stop = () => { finish(); sse0.stop(); };
        // 真人发言：取消上一轮排队中的自动续聊；本轮续聊带新 generation。
        const { generation: roundGeneration } = routerGuard.humanSpoke();
        const roundKey = body.roundId || body.turnId || crypto.randomUUID();
        const sentSkillKeys = {};
        const turnId = body.turnId || body.roundId || null;
        if (claim.record) claim.record.meta = { turnId, createdAt: Date.now(), text: text.trim(),
          sessionIds: body.sessionIds || {}, perSister: {} };
        // Modes: parallel （同时回） / relay （接力） / review （评审流） /
        // commander （指挥官）. @mention targets still apply; review and
        // commander need all three, otherwise degrade to relay among targets.
        let mode = groupModes.sanitizeMode(body);
        const targetIds = mentionLib.sanitizeTargets(body.targets);
        const targetSisters = targetIds ? SISTERS.filter(s => targetIds.includes(s.id)) : SISTERS;
        if ((mode === 'review' || mode === 'commander') && targetSisters.length < 3) mode = 'relay';
        const lead = groupModes.pickLead(targetSisters, body.leadId);
        const workers = targetSisters.filter(s => s.id !== lead?.id);
        const priorReplies = []; // {name, text} this round, relay only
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
          if (!getCookie(sis.id)) {
            send('result', { id: sis.id, stage, error: '尚未导入 Cookie' });
            return null;
          }
          const ctx = contextFor(sis.id, body); // sessionKey = her actual session id
          sentSkillKeys[sis.id] = [...(sentSkillKeys[sis.id] || []), ...ctx.newlySent];
          send('status', { id: sis.id, stage, state: 'thinking', turnId });
          if (claim.record?.meta) {
            claim.record.meta.perSister[sis.id + ':' + stage] =
              { sessionId: body.sessionIds?.[sis.id] || null, prompt: ctx.prefix + promptText, stage };
            saveRounds();
          }
          let incomplete = false, replyOptions = [];
          // 自动续聊排队期间可被老公新发言取消；真正派发后注销，不再取消。
          const ac = guard.trigger === 'auto' ? new AbortController() : null;
          const unregister = ac ? routerGuard.registerPending(decision.key, ac) : null;
          try {
            const reply = await sendChatQueued(sis.id, body.sessionIds?.[sis.id] || null, ctx.prefix + promptText, {
              attachments: atts, timeoutMs: 360000,
              signal: ac?.signal,
              onDispatch: () => { unregister?.(); if (ac) routerGuard.noteAutoDispatch(sis.id); },
              onStatus: st => send('status', { id: sis.id, stage, state: st, turnId }),
              onDelta: t => send('delta', { id: sis.id, stage, text: t, turnId }),
              onMedia: mItem => send('media', { id: sis.id, stage, media: mItem, turnId }),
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
            incompleteByKey[sis.id + ':' + stage] = incomplete;
            send('status', { id: sis.id, stage, state: incomplete ? 'incomplete' : 'replied', turnId });
            recordOwnReply(finalReply);
            extras.recordUsage(sis.id, finalReply.length);
            send('result', { id: sis.id, stage, text: finalReply, incomplete, replaced,
              options: replyOptions, turnId });
            return sanitizeInternalMarkers(finalReply);
          } catch (e) {
            if (e.code === 'ABORTED' && !e.sent) { // 排队中被老公新发言取消，未送达
              send('status', { id: sis.id, stage, state: 'error', turnId });
              send('result', { id: sis.id, stage, turnId, code: 'AUTO_CANCELLED',
                error: '老公发了新消息，这条自动续聊已取消' });
              return null;
            }
            const timeout = e.code === 'REPLY_TIMEOUT';
            send('status', { id: sis.id, stage, state: timeout ? 'timeout' : 'error', turnId });
            send('result', { id: sis.id, stage, turnId,
              error: timeout ? `${sis.name} 回复超时（消息已发送，不会重复发送；可单独重试查历史补全）` : e.message,
              code: e.code, sent: !!e.sent, retryable: timeout });
            return null;
          } finally { unregister?.(); }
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
        } finally { dropUploads(atts); }
        send('done', { sentSkillKeys, mode, turnId, targets: targetSisters.map(s => s.id) }); stop();
        return res.end();
      }

      // ---- 单独重试（超时补全）：只查历史，绝不重复发送 ----
      if (p === '/api/group/retry' && req.method === 'POST') {
        const body = await readJson(req);
        const sis = SISTERS.find(x => x.id === body.sisterId);
        if (!sis) return json(res, 400, { error: '请选择姐姐' });
        if (!getCookie(sis.id)) return json(res, 409, { error: sis.name + ' 尚未导入 Cookie', code: 'account_auth' });
        const record = body.turnId ? rounds.get('group:' + body.turnId) : null;
        const meta = record?.meta?.perSister?.[sis.id + ':' + (body.stage || '')]
          || record?.meta?.perSister?.[sis.id + ':'];
        const sessionId = meta?.sessionId || body.sessionId || null;
        const prompt = meta?.prompt || body.prompt || '';
        const reply = await withConn(sis.id, c =>
          muse.tryHistoryReply(c, sessionId, prompt, { afterTs: record?.meta?.createdAt || 0 })).catch(() => null);
        if (reply && !muse.isToolTitleText(reply)) {
          recordOwnReply(reply);
          return json(res, 200, { ok: true, found: true, id: sis.id, stage: body.stage || '',
            text: reply, turnId: body.turnId || null });
        }
        return json(res, 200, { ok: true, found: false, id: sis.id, stage: body.stage || '',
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
        const active = SISTERS.filter(sis => (!only || only === sis.id) && getCookie(sis.id));
        // Session lists in parallel; scan round-robin across sisters and
        // merge with per-sister quota so one sister cannot crowd out others.
        const lists = await Promise.all(active.map(async sis => {
          try { return (await listSessionsCached(sis.id)).slice(0, 60); }
          catch { return []; }
        }));
        const perSister = active.map(() => []);
        let scannedSessions = 0;
        for (const { sisterIndex, item: sess } of searchLib.roundRobin(lists)) {
          const sis = active[sisterIndex];
          scannedSessions++;
          if ((type === 'all' || type === 'text') && searchLib.titleMatches(sess.title, q))
            perSister[sisterIndex].push({ sisterId: sis.id, sisterName: sis.name, sessionId: sess.id,
              title: sess.title, role: 'title', mediaTypes: ['text'],
              snippet: '对话标题：' + sess.title, ts: sess.updatedAt || null });
          let messages = historyCacheGet(sis.id, sess);
          if (!messages) {
            try { messages = await withConn(sis.id, c => muse.fetchHistory(c, sess.id, 60)); }
            catch { continue; }
            historyCacheSet(sis.id, sess, messages);
          }
          for (const hit of searchLib.searchMessages(
            messages.map(mm => ({ ...mm, text: sanitizeInternalMarkers(mm.text) })), q, { type }))
            perSister[sisterIndex].push({ sisterId: sis.id, sisterName: sis.name, sessionId: sess.id,
              title: sess.title, ...hit });
        }
        const results = searchLib.fairMerge(perSister, 80);
        return json(res, 200, { q, type, sister: only || 'all', results, scannedSessions,
          scannedSisters: active.length,
          perSisterCounts: Object.fromEntries(active.map((sis, i) =>
            [sis.id, results.filter(r => r.sisterId === sis.id).length])),
          scope: '每位姐姐最近 60 个对话、每对话最近 60 条，结果按姐姐公平配额' });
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
        await Promise.all(targets.map(async sis => {
          if (!getCookie(sis.id)) { send('result', { id: sis.id, error: '尚未导入 Cookie' }); return; }
          try {
            const reply = await sendChatQueued(sis.id, null, text, {});
            recordOwnReply(reply);
            memoryStore.markSynced(cards.map(c => c.id), sis.id);
            send('result', { id: sis.id, text: reply });
          } catch (e) { send('result', { id: sis.id, error: e.message }); }
        }));
        send('done', { cards: memoryStore.list({ includeSuperseded: true }) }); stop();
        return res.end();
      }
      if (p === '/api/memory/harvest' && req.method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const sis = SISTERS.find(x => x.id === body.sisterId) || SISTERS[0];
        if (!getCookie(sis.id)) return json(res, 409, { error: sis.name + ' 尚未导入 Cookie', code: 'account_auth' });
        const { send, stop } = startSse(res);
        const ac = new AbortController();
        req.on('close', () => ac.abort()); // cancel truly stops server work
        res.on('close', () => ac.abort());
        try {
          const reply = await sendChatQueued(sis.id, null, harvestPrompt(), {
            signal: ac.signal,
            onDelta: t => send('delta', { text: t }),
          });
          recordOwnReply(reply);
          send('done', { sisterId: sis.id, text: sanitizeInternalMarkers(reply),
            preview: parseMemoryText(sanitizeInternalMarkers(reply)) });
        } catch (e) {
          if (e.code !== 'ABORTED') send('error', { error: e.message });
          else console.log('[harvest] cancelled by client, server work aborted');
        }
        stop();
        return res.end();
      }
      // ---- 轻量任务卡 (login-gated like everything under /api/) ----
      if (p === '/api/tasks' && req.method === 'GET')
        return json(res, 200, { tasks: taskStore.list({
          status: url.searchParams.get('status') || undefined,
          assignee: url.searchParams.get('assignee') || undefined }) });
      if (p === '/api/tasks' && req.method === 'POST') {
        // Idempotency key: retry/double-click returns the original card.
        const { task, duplicate } = taskStore.create(await readJson(req));
        return json(res, 200, { task, duplicate });
      }
      const taskM = /^\/api\/tasks\/([0-9a-f-]{36})$/.exec(p);
      if (taskM && req.method === 'PUT') {
        const task = taskStore.update(taskM[1], await readJson(req));
        return task ? json(res, 200, { task }) : json(res, 404, { error: '任务卡不存在' });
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
          if (getCookie(sis.id)) {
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
      return json(res, 404, { error: 'not found' });
    }
    return serveStatic(req, res, p, url.searchParams.get('v'));
  } catch (e) {
    // 401 is reserved for the site login session. A sister's Muse cookie
    // being missing/expired is a per-account state (409), never a logout.
    if (!res.headersSent) json(res,
      e instanceof muse.NeedsAuth ? 409 : (e.status || (Number.isInteger(e.code) ? e.code : 500)),
      { error: e.message, code: e instanceof muse.NeedsAuth ? 'account_auth'
        : (typeof e.code === 'string' ? e.code : undefined) });
    else res.end();
  }
});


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
        const prior = item.progress?.[sis.id];
        if (prior?.status === 'sent') { outcomes.push(sis.name + ' 已回复'); continue; }
        if (prior?.status === 'unknown') {
          outcomes.push(sis.name + ' 结果未知（不重发）'); continue;
        }
        if (!getCookie(sis.id)) {
          extras.markScheduledTarget(item.id, sis.id, 'failed', '尚未导入 Cookie');
          outcomes.push(sis.name + ' 未导入'); anyFailed = true; continue;
        }
        // Persist per-target claim before the send itself.
        extras.markScheduledTarget(item.id, sis.id, 'claimed');
        try {
          const ctx = contextFor(sis.id, { sessionKey: 'scheduled-' + sis.id });
          const reply = await sendChatQueued(sis.id, null, ctx.prefix + item.text, {});
          extras.markScheduledTarget(item.id, sis.id, 'sent');
          recordOwnReply(reply);
          extras.recordUsage(sis.id, reply.length);
          outcomes.push(sis.name + ' 已回复');
        } catch (e) {
          // REPLY_TIMEOUT means delivered-but-unanswered: never resend.
          const delivered = e.sent || e.code === 'REPLY_TIMEOUT';
          extras.markScheduledTarget(item.id, sis.id,
            delivered ? 'unknown' : 'failed', e.message);
          outcomes.push(sis.name + (delivered ? ' 已发送（回复超时，不重发）' : ' 失败：' + e.message));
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
