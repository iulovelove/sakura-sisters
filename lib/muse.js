// Muse protocol client, ported (minimal subset) from Diehao
// src-tauri/src/protocol_muse.rs (Apache-2.0). Cookie-authenticated.
const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { NoiseXX } = require('./noise');
const media = require('./media');
const { stripHiddenContext, deriveWidgetOptions } = require('../public/markdown');
const { assertHeaderSafe } = require('./cookie');

const ORIGIN = 'https://muse.ai';
const DEFAULT_WS = 'wss://hatch.metaaivm.com/v1/noise';
const DEFAULT_SUB_ACTION = '40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63';
const MAX_CHUNK = 60000;

function museHeaders(cookie, extra = {}) {
  assertHeaderSafe(cookie);
  return {
    cookie, origin: ORIGIN, referer: ORIGIN + '/', accept: 'application/json',
    'sec-ch-ua': '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
    'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
    ...extra,
  };
}
// Tests may cap external timeouts (fake-cookie smoke) via env; production unset.
const MUSE_TIMEOUT_CAP = Number(process.env.SISTERS_MUSE_TIMEOUT_MS || 0);
async function museFetch(cookie, path, { method = 'POST', body, headers, timeout = 15000 } = {}) {
  if (MUSE_TIMEOUT_CAP > 0) timeout = Math.min(timeout, MUSE_TIMEOUT_CAP);
  const res = await fetch(ORIGIN + path, {
    method,
    headers: museHeaders(cookie, body !== undefined ? { 'content-type': 'application/json', ...headers } : headers),
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    signal: AbortSignal.timeout(timeout),
  });
  return res;
}

class NeedsAuth extends Error {}
class Fallback extends Error {}

async function authCheck(cookie) {
  if (!cookie?.trim()) throw new NeedsAuth('缺少 Muse 登录 Cookie');
  let res;
  try { res = await museFetch(cookie, '/api/auth/check', { body: {} }); }
  catch (e) { throw new Fallback('Muse 鉴权请求失败: ' + e.message); }
  const text = await res.text();
  if (res.status === 401) throw new NeedsAuth('Muse 登录已过期');
  if (res.status === 403) {
    const low = text.trimStart().toLowerCase();
    if (low.startsWith('<') || low.includes('cloudflare') || low.includes('just a moment'))
      throw new Fallback('Muse 鉴权被风控拦截(403)，请检查出口 IP');
    throw new NeedsAuth('Muse 登录已过期');
  }
  try {
    const v = JSON.parse(text);
    if (v.ok === true) return true;
    throw new NeedsAuth('Muse 会话未登录');
  } catch (e) {
    if (e instanceof NeedsAuth) throw e;
    throw new Fallback('Muse 鉴权响应解析失败');
  }
}

// ---- quota via Next.js server action (fetchSubscriptionAction) ----
function mapSubscription(node) {
  const s = node?.subscription?.usage ? node.subscription : node;
  const u = s?.usage;
  if (!u || typeof u !== 'object') return null;
  if (!['state', 'percentUsed', 'percent_used', 'quotaStatus', 'quota_status'].some(k => k in u)) return null;
  const pct = u.percentUsed ?? u.percent_used;
  const usedPercent = u.state !== 'UNLIMITED' && Number.isFinite(pct)
    ? Math.round(Math.min(100, Math.max(0, pct)))
    : (u.quotaStatus === 'DEPLETED' || u.quota_status === 'DEPLETED' ? 100 : null);
  const planLabel = s.usageRowLabel || s.usage_row_label || s.tier?.name ||
    ({ PAID: '订阅版', COMPLIMENTARY: '赠送版', FREE: '免费版' }[s.subscriptionType || s.subscription_type] || '基础额度');
  const value = s.usageRowValueLabel || s.usage_row_value_label ||
    (u.state === 'UNLIMITED' ? '无限额度' : usedPercent != null ? `已使用 ${usedPercent}%` : '额度充足');
  let subtext = s.statusSubtitle || s.status_subtitle || s.usageRowFooter || s.usage_row_footer || null;
  const resetsAt = u.resetsAt ?? u.resets_at;
  if (!subtext && Number.isFinite(resetsAt)) subtext = formatReset(resetsAt);
  return { planLabel, value, subtext, usedPercent, resetsAt: resetsAt ?? null };
}
function formatReset(raw) {
  if (raw <= 1e9) return null;
  const secs = raw > 1e11 ? raw / 1000 : raw;
  const diff = secs - Date.now() / 1000;
  if (diff <= 60) return '即将重置';
  const mins = Math.ceil(diff / 60);
  if (mins < 60) return `约 ${mins} 分钟后重置`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `约 ${hours} 小时后重置`;
  return `约 ${Math.round(hours / 24)} 天后重置`;
}
function findSub(v, depth = 0) {
  if (depth > 4 || !v || typeof v !== 'object') return null;
  const m = mapSubscription(v);
  if (m) return m;
  for (const child of Object.values(v)) { const f = findSub(child, depth + 1); if (f) return f; }
  return null;
}
function parseSubResponse(body) {
  for (const line of body.split('\n')) {
    const start = line.search(/[{[]/);
    if (start < 0) continue;
    try { const f = findSub(JSON.parse(line.slice(start))); if (f) return f; } catch {}
  }
  return null;
}
async function postSubAction(cookie, actionId) {
  try {
    const res = await museFetch(cookie, '/', {
      body: '[{"includeAgreement":true}]',
      headers: { accept: 'text/x-component', 'content-type': 'text/plain;charset=UTF-8', 'next-action': actionId },
    });
    if (!res.ok) return null;
    return parseSubResponse(await res.text());
  } catch { return null; }
}
let cachedActionId = null;
async function discoverSubAction(cookie) {
  try {
    const html = await (await museFetch(cookie, '/', { method: 'GET' })).text();
    // The action chunk is not among the first scripts anymore (120+ chunks);
    // scan all of them in parallel batches (verified live 2026-12-25).
    const paths = [...new Set([...html.matchAll(/\/_next\/static\/[^"']+\.js/g)].map(m => m[0]))].slice(0, 200);
    for (let i = 0; i < paths.length; i += 16) {
      const batch = await Promise.all(paths.slice(i, i + 16).map(async p => {
        try { return await (await museFetch(cookie, p, { method: 'GET' })).text(); } catch { return ''; }
      }));
      for (const js of batch) {
        const pos = js.indexOf('fetchSubscriptionAction');
        if (pos < 0) continue;
        const slice = js.slice(Math.max(0, pos - 220), pos);
        const ref = slice.lastIndexOf('createServerReference');
        for (const part of slice.slice(ref < 0 ? 0 : ref).split('"').reverse())
          if (/^[0-9a-f]{32,64}$/.test(part)) return part;
      }
    }
  } catch {}
  return null;
}
async function fetchQuota(cookie) {
  let q = await postSubAction(cookie, cachedActionId || DEFAULT_SUB_ACTION);
  if (!q) {
    const fresh = await discoverSubAction(cookie);
    if (fresh && fresh !== (cachedActionId || DEFAULT_SUB_ACTION)) {
      cachedActionId = fresh;
      q = await postSubAction(cookie, fresh);
    }
  }
  return q;
}

// ---- gateway creds: wake -> lease-vm -> token -> notary ----
async function fetchGatewayCreds(cookie) {
  let leased = null, lastErr = null;
  const deadline = Date.now() + (MUSE_TIMEOUT_CAP > 0 ? MUSE_TIMEOUT_CAP * 3 : 50000);
  for (let round = 0; round < 14 && !leased; round++) {
    if (deadline - Date.now() < 2000) break;
    if (round % 3 === 0) {
      try { await museFetch(cookie, '/api/hatch/vm/wake', { body: { retry_count: round }, timeout: 4000 }); } catch {}
    }
    for (const vmType of ['standard', 'hatch_vm']) {
      try {
        const res = await museFetch(cookie, '/api/hatch/lease-vm', { body: { vmType }, timeout: 15000 });
        if (res.status === 401 || res.status === 403) throw new NeedsAuth('Muse 登录已过期');
        if (!res.ok) continue;
        const v = await res.json();
        if (v.status === 'assigned' && v.gatewayUrl && (v.vmId || v.vmName)) {
          leased = { vmId: v.vmId || v.vmName, vmName: v.vmName || v.vmId, gatewayUrl: v.gatewayUrl };
          break;
        }
        if (['error', 'failed', 'disconnected', 'suspended', 'banned', 'denied', 'disabled']
          .includes(String(v.status || '').toLowerCase()))
          throw new Fallback(`Muse VM 状态异常 (${v.status})`);
      } catch (e) {
        if (e instanceof NeedsAuth || e instanceof Fallback) throw e;
        lastErr = e;
      }
    }
    if (!leased && round < 13) await new Promise(r => setTimeout(r, MUSE_TIMEOUT_CAP > 0 ? 100 : 1800));
  }
  if (!leased) throw new Fallback('Muse VM 暂未分配' + (lastErr ? ': ' + lastErr.message : ''));
  // Wake requires vm_id (verified live 2026-12-25; {retry_count} alone 400s).
  try { await museFetch(cookie, '/api/hatch/vm/wake', { body: { retry_count: 0, vm_id: leased.vmId }, timeout: 4000 }); } catch {}
  const tokRes = await museFetch(cookie, '/api/hatch/token',
    { body: { vmAddress: leased.gatewayUrl, vmName: leased.vmName }, timeout: 30000 });
  if (tokRes.status === 401) throw new NeedsAuth('Muse 登录已过期');
  if (!tokRes.ok) throw new Fallback('Muse 获取 token 失败: HTTP ' + tokRes.status);
  const tok = await tokRes.json();
  if (!tok.token) throw new Fallback('Muse 缺少 gateway auth_token');
  let notary = tok.notary_token || null;
  if (!notary) {
    try {
      const nr = await museFetch(cookie, '/api/hatch/noise-notary-token', { body: { vmName: leased.vmName } });
      if (nr.ok) { const nv = await nr.json(); notary = nv.notaryToken || nv.notary_token || null; }
    } catch {}
  }
  if (notary?.startsWith('delegation.')) throw new Fallback('机密 VM (CVM) 需网页端证明，无法协议直连');
  return { ...leased, authToken: tok.token, notaryToken: notary };
}

// ---- minimal protobuf ----
function varint(v) {
  const out = []; let x = BigInt(v);
  while (x > 0x7fn) { out.push(Number(x & 0x7fn) | 0x80); x >>= 7n; }
  out.push(Number(x)); return Buffer.from(out);
}
function pbUint(field, v) { return Buffer.concat([varint((field << 3) | 0), varint(v)]); }
function pbBytes(field, b) { b = Buffer.isBuffer(b) ? b : Buffer.from(b); return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]); }
function pbString(field, s) { return pbBytes(field, Buffer.from(s)); }
function pbDecode(buf) {
  const out = []; let pos = 0;
  const readVarint = () => {
    let res = 0n, shift = 0n;
    while (true) {
      if (pos >= buf.length) throw new Error('pb truncated');
      const b = buf[pos++];
      res |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return res;
      shift += 7n;
    }
  };
  while (pos < buf.length) {
    const key = Number(readVarint());
    const field = key >> 3, wire = key & 7;
    if (wire === 0) out.push({ field, int: readVarint() });
    else if (wire === 2) { const len = Number(readVarint()); out.push({ field, bytes: buf.subarray(pos, pos + len) }); pos += len; }
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else throw new Error('pb wire ' + wire);
  }
  return out;
}
const pbGet = (fields, n) => fields.find(f => f.field === n);

function encryptRequest(noise, streamId, service, verb, path, body) {
  let app = Buffer.concat([pbString(1, verb), pbString(2, path),
    pbBytes(3, Buffer.concat([pbString(1, 'Accept-Encoding'), pbString(2, 'identity')]))]);
  if (verb !== 'GET' || body.length)
    app = Buffer.concat([app, pbBytes(3, Buffer.concat([pbString(1, 'content-type'), pbString(2, 'application/json')]))]);
  if (body.length) app = Buffer.concat([app, pbBytes(4, body)]);
  app = Buffer.concat([app, pbUint(5, 1)]);
  const serviceFrame = Buffer.concat([pbUint(1, streamId), pbBytes(2, app)]);
  const serviceReq = Buffer.concat([service ? pbUint(1, service) : Buffer.alloc(0), pbBytes(2, serviceFrame)]);
  const total = Math.max(1, Math.ceil(serviceReq.length / MAX_CHUNK));
  const chunkId = crypto.randomBytes(8).readBigUInt64BE() & ((1n << 62n) - 1n);
  const frames = [];
  for (let i = 0; i < total; i++) {
    const plain = Buffer.concat([pbUint(1, chunkId), pbUint(2, i), pbUint(3, total),
      pbBytes(4, serviceReq.subarray(i * MAX_CHUNK, (i + 1) * MAX_CHUNK))]);
    frames.push(noise.encrypt(plain));
  }
  return frames;
}

function resolveWsUrl(gatewayUrl) {
  try {
    const u = new URL(gatewayUrl);
    if (u.protocol === 'wss:' || u.protocol === 'ws:') return u;
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      if (!u.pathname || u.pathname === '/') u.pathname = '/v1/noise';
      return u;
    }
  } catch {}
  return new URL(DEFAULT_WS);
}

const MAX_UNARY_BYTES = 64 * 1024 * 1024;
const MAX_UNARY_RAW_BYTES = 256 * 1024 * 1024;
const MAX_ASSEMBLY_BYTES = 256 * 1024 * 1024;
const MAX_ASSEMBLIES = 64;
const ASSEMBLY_TTL_MS = 60000;
const MAX_LINE_BUF = 32 * 1024 * 1024;
class MuseConn {
  constructor(ws, noise, opts = {}) {
    this.ws = ws; this.noise = noise;
    this.nextStreamId = 2;
    this.assemblies = new Map(); // chunkId -> {parts, bytes, total, at}
    this.assemblyMaxBytes = opts.assemblyMaxBytes || MAX_ASSEMBLY_BYTES;
    this.assemblyTtlMs = opts.assemblyTtlMs || ASSEMBLY_TTL_MS;
    this.droppedAssemblies = new Map(); // chunkId -> at (oversize/invalid)
    // Event demux by streamId: concurrent unary/chat streams on one shared
    // conn must never steal each other's frames (old FIFO waiter queue did).
    this.streamQueues = new Map();   // streamId -> [event]
    this.streamWaiters = new Map();  // streamId -> [waiter]
    this.anyWaiters = [];            // legacy nextEvent() without stream ids
    this.droppedStreams = new Set(); // abandoned (timed-out) stream ids: late frames discarded
    this.eventSeq = 0;
    this.eventQueue = [];            // legacy compat (unused by demux paths)
    this.closed = false;
    ws.addEventListener('message', ev => this.onMessage(ev));
    ws.addEventListener('close', () => { this.closed = true; this.flushError(new Error('Muse Noise 连接已关闭')); });
    ws.addEventListener('error', () => { this.closed = true; this.flushError(new Error('Muse Noise 连接错误')); });
  }
  flushError(e) {
    const all = new Set(this.anyWaiters.splice(0));
    for (const list of this.streamWaiters.values()) for (const w of list) all.add(w);
    this.streamWaiters.clear();
    for (const w of all) { clearTimeout(w.timer); w.reject(e); }
  }
  dispatchEvent(event) {
    if (this.droppedStreams.has(event.streamId)) return;
    event._seq = ++this.eventSeq;
    const list = this.streamWaiters.get(event.streamId);
    if (list && list.length) {
      const w = list.shift();
      if (!list.length) this.streamWaiters.delete(event.streamId);
      w.settle(event); return;
    }
    if (this.anyWaiters.length) { this.anyWaiters.shift().settle(event); return; }
    const q = this.streamQueues.get(event.streamId) || [];
    q.push(event);
    if (q.length > 500) q.splice(0, q.length - 500); // dead-stream backstop
    // Byte cap too: 500 huge frames must not pin unbounded memory.
    let qBytes = q.reduce((n, e) => n + (e.body?.length || e.data?.length || 0), 0);
    while (q.length > 1 && qBytes > MAX_UNARY_BYTES) {
      const dropped = q.shift();
      qBytes -= dropped.body?.length || dropped.data?.length || 0;
    }
    this.streamQueues.set(event.streamId, q);
  }
  // Discard queued frames for a stream (stale subscribe frames from a
  // previous turn must not be consumed as the next turn's reply).
  drainStream(streamId) { this.streamQueues.delete(streamId); }
  dropStream(streamId) {
    this.droppedStreams.add(streamId);
    if (this.droppedStreams.size > 1000)
      this.droppedStreams.delete(this.droppedStreams.values().next().value);
    this.streamQueues.delete(streamId);
    const list = this.streamWaiters.get(streamId) || [];
    this.streamWaiters.delete(streamId);
    for (const w of list) w.settle(null, Object.assign(new Error('stream dropped'), { code: 'TIMEOUT' }));
  }
  // Discard queued frames without tombstoning the stream id (stream 1
  // is the shared delta subscription, reused every sendChat).
  clearStreamQueue(streamId) { this.streamQueues.delete(streamId); }
  onMessage(ev) {
    let plain;
    try { plain = this.noise.decrypt(Buffer.from(ev.data)); }
    catch { this.flushError(new Error('Muse Noise 解密失败')); return; }
    this.handlePlain(plain);
  }
  pruneAssemblies(now = Date.now()) {
    for (const [id, entry] of this.assemblies)
      if (now - entry.at > this.assemblyTtlMs) this.assemblies.delete(id);
    for (const [id, at] of this.droppedAssemblies)
      if (now - at > this.assemblyTtlMs) this.droppedAssemblies.delete(id);
  }
  handlePlain(plain) {
    let event = null;
    try {
      const nf = pbDecode(plain);
      const chunkId = String(pbGet(nf, 1)?.int ?? 0n);
      const idx = Number(pbGet(nf, 2)?.int ?? 0n);
      const total = Number(pbGet(nf, 3)?.int ?? 1n);
      const part = pbGet(nf, 4)?.bytes ?? Buffer.alloc(0);
      let whole;
      if (total <= 1) whole = part;
      else {
        // Assembly caps: chunk count, per-assembly total bytes, number
        // of concurrent assemblies, and TTL — a peer must not pin
        // unbounded memory with never-completed chunk sets.
        const now = Date.now();
        this.pruneAssemblies(now);
        if (total > 100000 || idx < 0 || idx >= total ||
            this.droppedAssemblies.has(chunkId)) {
          this.droppedAssemblies.set(chunkId, now);
          this.assemblies.delete(chunkId);
          return;
        }
        let entry = this.assemblies.get(chunkId);
        if (!entry) {
          if (this.assemblies.size >= MAX_ASSEMBLIES) {
            const oldest = this.assemblies.keys().next().value;
            this.assemblies.delete(oldest);
          }
          entry = { parts: new Map(), bytes: 0, total, at: now };
          this.assemblies.set(chunkId, entry);
        }
        if (!entry.parts.has(idx)) {
          entry.bytes += part.length;
          if (entry.bytes > this.assemblyMaxBytes) {
            this.assemblies.delete(chunkId);
            this.droppedAssemblies.set(chunkId, now);
            return;
          }
          entry.parts.set(idx, part);
        }
        entry.at = now;
        if (entry.parts.size < total) return;
        whole = Buffer.concat([...Array(total)].map((_, i) => entry.parts.get(i) || Buffer.alloc(0)));
        this.assemblies.delete(chunkId);
      }
      const sr = pbDecode(whole);
      const sfBytes = pbGet(sr, 1)?.bytes;
      if (!sfBytes) return;
      const sf = pbDecode(sfBytes);
      const streamId = Number(pbGet(sf, 1)?.int ?? 0n);
      const rBytes = pbGet(sf, 3)?.bytes;
      const bcBytes = pbGet(sf, 4)?.bytes;
      const rstBytes = pbGet(sf, 5)?.bytes;
      if (rBytes) {
        const rf = pbDecode(rBytes);
        event = { type: 'response', streamId, status: Number(pbGet(rf, 1)?.int ?? 200n),
          body: pbGet(rf, 3)?.bytes ?? Buffer.alloc(0), endBody: Number(pbGet(rf, 4)?.int ?? 0n) !== 0 };
      } else if (bcBytes) {
        const bf = pbDecode(bcBytes);
        event = { type: 'chunk', streamId, data: pbGet(bf, 1)?.bytes ?? Buffer.alloc(0),
          endBody: Number(pbGet(bf, 2)?.int ?? 0n) !== 0 };
      } else if (rstBytes) {
        const rf = pbDecode(rstBytes);
        event = { type: 'reset', streamId, code: Number(pbGet(rf, 1)?.int ?? 0n),
          reason: (pbGet(rf, 2)?.bytes ?? Buffer.alloc(0)).toString() };
      }
    } catch { return; }
    if (!event) return;
    this.dispatchEvent(event);
  }
  nextEvent(timeoutMs, streamIds) {
    const ids = Array.isArray(streamIds) && streamIds.length ? streamIds : null;
    if (ids) {
      let best = null, bestId = null;
      for (const id of ids) {
        const q = this.streamQueues.get(id);
        if (q && q.length && (!best || q[0]._seq < best._seq)) { best = q[0]; bestId = id; }
      }
      if (best) {
        const q = this.streamQueues.get(bestId); q.shift();
        if (!q.length) this.streamQueues.delete(bestId);
        return Promise.resolve(best);
      }
    } else if (this.streamQueues.size) {
      let best = null, bestId = null;
      for (const [id, q] of this.streamQueues)
        if (q.length && (!best || q[0]._seq < best._seq)) { best = q[0]; bestId = id; }
      if (best) {
        const q = this.streamQueues.get(bestId); q.shift();
        if (!q.length) this.streamQueues.delete(bestId);
        return Promise.resolve(best);
      }
    }
    if (this.closed) return Promise.reject(new Error('Muse Noise 连接已关闭'));
    return new Promise((resolve, reject) => {
      const w = { ids, timer: null,
        settle: (ev, err) => {
          clearTimeout(w.timer);
          const i = this.anyWaiters.indexOf(w); if (i >= 0) this.anyWaiters.splice(i, 1);
          if (ids) for (const id of ids) {
            const list = this.streamWaiters.get(id);
            if (list) { const j = list.indexOf(w); if (j >= 0) list.splice(j, 1);
              if (!list.length) this.streamWaiters.delete(id); }
          }
          if (err) reject(err); else resolve(ev);
        } };
      w.timer = setTimeout(() => {
        const e = new Error('timeout'); e.code = 'TIMEOUT'; w.settle(null, e);
      }, timeoutMs);
      if (ids) for (const id of ids) {
        const list = this.streamWaiters.get(id) || [];
        list.push(w); this.streamWaiters.set(id, list);
      } else this.anyWaiters.push(w);
    });
  }
  send(streamId, service, verb, path, body = Buffer.alloc(0)) {
    for (const f of encryptRequest(this.noise, streamId, service, verb, path, body)) this.ws.send(f);
  }
  async _collectStream(sid, timeoutMs, maxBytes) {
    let status = 200; const chunks = []; let total = 0;
    const deadline = Date.now() + timeoutMs;
    try {
      while (true) {
        const ev = await this.nextEvent(Math.max(1, deadline - Date.now()), [sid]);
        if (ev.type === 'reset') throw new Error(`Muse 请求重置(${ev.code}): ${ev.reason}`);
        const buf = ev.type === 'response' ? ev.body
          : ev.type === 'chunk' ? ev.data : null;
        if (buf) {
          if (ev.type === 'response') status = ev.status;
          total += buf.length;
          if (total > maxBytes) {
            this.dropStream(sid);
            const e = new Error(`Muse 响应过大（超过 ${Math.round(maxBytes / 1048576)}MB 上限）`);
            e.code = 'RESPONSE_TOO_LARGE';
            throw e;
          }
          chunks.push(buf);
          if (ev.endBody) break;
        }
      }
    } catch (e) {
      // A unary timeout abandons only this stream; the shared conn (and any
      // concurrent chat stream) stays alive. Late frames for sid are dropped.
      if (e.code === 'TIMEOUT') this.dropStream(sid);
      throw e;
    }
    return { status, bytes: Buffer.concat(chunks) };
  }
  async unary(service, verb, path, bodyObj, timeoutMs = 15000, opts = {}) {
    const sid = this.nextStreamId++;
    this.send(sid, service, verb, path, bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : Buffer.alloc(0));
    const maxBytes = opts.maxBytes || MAX_UNARY_BYTES;
    const { status, bytes } = await this._collectStream(sid, timeoutMs, maxBytes);
    const text = bytes.toString();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status, text, json };
  }
  async unaryRaw(service, verb, path, bodyBuf, timeoutMs = 35000, opts = {}) {
    const sid = this.nextStreamId++;
    this.send(sid, service, verb, path, bodyBuf || Buffer.alloc(0));
    const maxBytes = opts.maxBytes || MAX_UNARY_RAW_BYTES;
    return this._collectStream(sid, timeoutMs, maxBytes);
  }
  close() { try { this.ws.close(); } catch {} }
}

async function connectNoise(cookie) {
  // Diehao retry pattern, verified live 2026-12-25: the per-VM gateway host
  // (<uuid>.metaaivm.com) rejects the WS upgrade (non-101), while the default
  // hatch.metaaivm.com host accepts the same creds and handshakes fine.
  // Attempt 0 uses the leased gateway URL; retries refresh creds and use the
  // default host.
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 800));
    const creds = await fetchGatewayCreds(cookie);
    const url = attempt === 0 ? resolveWsUrl(creds.gatewayUrl) : new URL(DEFAULT_WS);
    url.searchParams.set('vm_id', creds.vmId);
    url.searchParams.set('auth_token', creds.authToken);
    if (creds.notaryToken) url.searchParams.set('notary_token', creds.notaryToken);
    url.searchParams.set('app_id', 'hatch-web');
    url.searchParams.set('request_id', crypto.randomUUID());
    try {
      return await noiseHandshake(url);
    } catch (e) {
      if (e instanceof NeedsAuth) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Fallback('Muse Noise WS 连接失败');
}

async function noiseHandshake(url) {
  const ws = new WebSocket(url.toString());
  ws.binaryType = 'arraybuffer';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Fallback(`Muse Noise WS 连接超时（${url.host}）`)), 12000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', ev => {
      clearTimeout(t);
      const detail = ev?.message ? `: ${ev.message}` : '';
      reject(new Fallback(`Muse Noise WS 连接失败（${url.host}${detail}）`));
    }, { once: true });
    ws.addEventListener('close', ev => {
      clearTimeout(t);
      reject(new Fallback(`Muse Noise WS 被关闭（${url.host}，code ${ev.code}${ev.reason ? ' ' + ev.reason : ''}）`));
    }, { once: true });
  });
  const noise = new NoiseXX(true);
  const inbox = [];
  const waiters = [];
  const onMsg = ev => { const w = waiters.shift(); if (w) w(Buffer.from(ev.data)); else inbox.push(Buffer.from(ev.data)); };
  ws.addEventListener('message', onMsg);
  const nextRaw = timeoutMs => inbox.length ? Promise.resolve(inbox.shift())
    : new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Fallback('Muse Noise Msg2 读取超时')), timeoutMs);
        waiters.push(b => { clearTimeout(t); resolve(b); });
      });
  try {
    ws.send(noise.writeMsg1());
    const msg2 = await nextRaw(15000);
    const payload2 = noise.readMsg2(msg2);
    if (payload2.includes('confidential')) throw new Fallback('Muse CVM 机密实例需走网页端');
    ws.send(noise.writeMsg3());
    noise.finish();
  } catch (e) {
    try { ws.close(); } catch {}
    throw e;
  } finally {
    ws.removeEventListener('message', onMsg);
    if (inbox.length) { /* frames arrived during handshake are not expected; drop */ }
  }
  return new MuseConn(ws, noise);
}

// ---- high level ----
function unwrap(v) {
  if (v?.ok === false) throw new Error(v.error?.message || v.message || 'Muse API 返回 ok=false');
  return v?.result ?? v;
}
// Map raw session rows: keep EVERY chat (primary 主聊天 + threads 旁聊 +
// archived, flagged for a collapsed UI section); only deleted are dropped.
function mapSessions(rows) {
  return (rows || []).filter(r => r && !r.deleted).map(r => ({
    id: r.session_id || r.id,
    title: stripHiddenContext(r.title || '') || (r.is_primary ? '主聊天' : '未命名对话'),
    updatedAt: r.updated_at_ms || r.updated_at || r.updatedAt || r.last_message_at || null,
    isPrimary: !!r.is_primary,
    isThread: !!r.is_thread,
    pinned: !!r.pinned,
    archived: !!r.archived,
    unread: Number(r.unread_count) || 0,
    snippet: typeof r.snippet === 'string' ? stripHiddenContext(r.snippet).slice(0, 120) : '',
  })).filter(r => r.id)
    .sort((a, b) => (b.pinned - a.pinned) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
}
async function listSessions(conn) {
  const { status, json } = await conn.unary(0, 'GET', '/api/session/list', null, 12000);
  if (status < 200 || status >= 300) throw new Error('session/list HTTP ' + status);
  const root = unwrap(json);
  const rows = root?.sessions || root?.data?.sessions || (Array.isArray(root) ? root : []);
  return mapSessions(rows);
}
async function startSession(conn, title) {
  const { status, json } = await conn.unary(0, 'POST', '/session/start',
    { method: '/api/session/start', params: { origin: 'fresh', lifecycle: 'persistent' } }, 15000);
  if (status < 200 || status >= 300) throw new Error('session/start HTTP ' + status);
  const root = unwrap(json);
  const sid = root?.session_id || root?.id || json?.session_id || json?.id;
  if (!sid) throw new Error('session/start 未返回 session_id');
  if (title) { try { await conn.unary(0, 'POST', '/session/rename', { session_id: sid, title }, 8000); } catch {} }
  return sid;
}
function historyEntries(hist) {
  const root = hist?.data || hist?.result || hist;
  const arr = root?.chat_events || root?.messages || root?.items || root;
  if (!Array.isArray(arr)) return [];
  const entries = [...arr];
  const seqs = entries.map(e => e.seq).filter(Number.isFinite);
  if (seqs.length >= 2 && seqs[0] > seqs[seqs.length - 1]) entries.sort((a, b) => (a.seq ?? 1e18) - (b.seq ?? 1e18));
  return entries;
}
function entryRole(e) {
  const p = e.payload || e;
  return p.role || e.role || (String(p.type || e.type || '').includes('user') ? 'user' : 'assistant');
}
function entryText(e) {
  const p = e.payload || e;
  let best = '';
  for (const src of [p, e]) {
    for (const k of ['display_text', 'content', 'text', 'message']) {
      const v = src[k];
      const t = typeof v === 'string' ? v
        : Array.isArray(v) ? v.map(x => typeof x === 'string' ? x : (x?.text || '')).join('') : '';
      if (t.trim().length > best.trim().length) best = t;
    }
  }
  return best;
}
// Tool/presentation titles (e.g. a device-connect card titled
// "Connect Muse to iPhone 17") are UI chrome, never assistant prose.
// They leaked into worker bubbles when a long tool turn settled early
// (老公 2026-12-25 screenshot) — filter them everywhere text is taken.
function isToolTitleText(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 90 || /[。！？.!?]$/.test(t)) return false;
  return /^connect Muse to\b/i.test(t) ||
    /^(running|using|calling|executing|starting|launching|delegating to|spawning)\b.*\b(tool|command|browser|device|subagent|sub-agent|agent)\b/i.test(t) ||
    /^(tool|browser|device|subagent|sub-agent|agent)\b.*\b(running|started|working|in progress)\b/i.test(t) ||
    /^(generating|creating|rendering|drawing|making)\b.*\b(image|picture|photo|video|gif|audio|file|document)\b/i.test(t) ||
    /^(image|video|audio) (generation|rendering)\b/i.test(t) ||
    /^(searching|browsing|reading|writing|editing|uploading|downloading|fetching|checking)\b.*(\.\.\.|…|:|：)?$/i.test(t) &&
      t.split(/\s+/).length <= 8 ||
    /^正在(运行|调用|执行|连接|生成|绘制|创建|搜索|浏览|读取|写入|上传|下载).*(工具|命令|浏览器|设备|图片|图像|视频|子代理|子任务|文件)?$/.test(t) ||
    /^(图片|图像|视频|音频)?生成(中|正在进行)?$/.test(t) ||
    /^(子代理|子任务)(运行中|执行中|已启动|工作中)$/.test(t) ||
    /^(生成图片|生图|绘图)中$/.test(t);
}
// A tool title glued onto the front of real prose (title line + body in
// one event/chunk): strip the title line(s), keep the body.
function stripToolTitleLines(text) {
  let t = String(text || '');
  for (let guard = 0; guard < 3; guard++) {
    const nl = t.indexOf('\n');
    if (nl < 0) return isToolTitleText(t) ? '' : t;
    const first = t.slice(0, nl).trim();
    if (!first || !isToolTitleText(first)) return t;
    t = t.slice(nl + 1).replace(/^\n+/, '');
    if (!t.trim()) return '';
  }
  return t;
}
// Defensive: if a history entry ever carries structured option-card
// data (widgets/presentation with option labels), surface the labels so
// 小筑 can render real buttons. Today the entries we see only carry the
// [[hatch_widget:...]] token in text and no labels anywhere — the
// 【选项】 text convention (see public/markdown.js) is the reliable path.
function extractWidgetOptions(node, depth = 0, out = [], inPresentation = false) {
  if (depth > 8 || out.length || !node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) extractWidgetOptions(item, depth + 1, out, inPresentation);
    return out;
  }
  const kind = String(node.type || node.kind || '').toLowerCase();
  for (const key of ['options', 'choices', 'buttons']) {
    const arr = node[key];
    if (!Array.isArray(arr) || !arr.length) continue;
    if (key === 'buttons' && !/option|choice|widget|card/.test(kind) &&
        !node.widgets && !node.presentation && !inPresentation) continue;
    const labels = arr.map(x => typeof x === 'string' ? x
      : String(x?.label || x?.text || x?.title || x?.value || '')).map(s => s.trim())
      .filter(s => s && s.length <= 80);
    // Approval decision options are not chat options — never surface.
    if (labels.length && !labels.some(l => /^(allow|deny|允许|拒绝)/i.test(l))) {
      out.push(...labels.slice(0, 6)); return out;
    }
  }
  for (const [key, val] of Object.entries(node)) {
    if (!val || typeof val !== 'object') continue;
    if (/decision_options|approval/.test(key)) continue;
    extractWidgetOptions(val, depth + 1, out,
      inPresentation || /presentation|widgets|cards/.test(key));
    if (out.length) return out;
  }
  return out;
}
// Upstream history itself can carry the same long assistant bubble
// twice under different id/seq (replay after reconnect / reconcile).
// Collapse verbatim long assistant repeats inside one history payload
// (content-fingerprint unique key, muse-hub style) before anything
// downstream sees them. Short texts, user messages, far-apart copies
// and explicit repeat requests in between are never folded. The
// frontend cache applies the same rule across live+history merges.
function mediaKeyOf(c) {
  const k = String(c?.key || c?.dedupKey || '');
  if (k.startsWith('url:') || k.startsWith('http:'))
    return 'url:' + k.slice(k.indexOf(':') + 1).split(/[?#]/)[0];
  if (k) return k;
  const src = c?.source || {};
  if (src.type === 'daemon' && src.path) return 'daemon:' + src.path;
  if (src.url) return 'url:' + String(src.url).split(/[?#]/)[0];
  return c?.name ? 'name:' + c.name : '';
}
// Voice-only send echo （老公 2026-12-26 截图）: he sends a voice bar,
// upstream transcribes it and history returns the transcript glued to
// the attachment boilerplate we injected for empty text
// (effectiveText '请查看并处理我上传的附件。'), sometimes as its own
// user entry AFTER her reply — so a second pink transcript bubble (and
// a duplicate voice bar) pops up below the reply. The boilerplate
// suffix proves the typed text was empty: any text before it is the
// auto-transcript, never something he typed. Fold it back into the
// voice bubble; the bar's own 转文字 button covers reading it.
const ATTACHMENT_BOILERPLATE = /\s*请查看并处理我上传的附件。?\s*$/;
function isAudioMedia(c) {
  return c?.kind === 'audio' || /^audio\//.test(c?.mime || '') ||
    /\.(webm|m4a|mp3|wav|ogg|aac|flac)$/i.test(c?.name || c?.source?.path || '');
}
const hasAudioMedia = m => (m?.media || []).some(isAudioMedia);
function dedupeHistoryMessages(messages) {
  const norm = t => String(t || '').replace(/\s+/g, ' ').trim();
  const out = [];
  for (const raw of messages || []) {
    let m = raw;
    if (m.role === 'user' && ATTACHMENT_BOILERPLATE.test(m.text || '')) {
      const transcript = String(m.text).replace(ATTACHMENT_BOILERPLATE, '').trim();
      if (hasAudioMedia(m)) {
        m = { ...m, text: '' }; // voice bar only; transcript is not a bubble
      } else {
        // Transcript-only echo entry: fold into the nearest earlier
        // user voice/attachment bubble (her reply may sit between).
        let folded = false;
        for (let i = out.length - 1; i >= 0; i--) {
          const x = out[i];
          if (x.role !== 'user' || !(x.media || []).length) continue;
          if (transcript && !hasAudioMedia(x)) continue;
          if (x.ts && m.ts && Math.abs(m.ts - x.ts) > 30 * 60e3) continue;
          if (Number.isFinite(m.seq))
            x.seq = Number.isFinite(x.seq) ? Math.max(x.seq, m.seq) : m.seq;
          folded = true; break;
        }
        if (folded) continue;
        // 溟月审查 M1: 无转写正文的纯套话可能是他真打的字，原样保留；
        // 有转写正文但找不到语音气泡时才去掉套话留正文。
        m = { ...m, text: transcript || m.text };
        if (!m.text && !(m.media || []).length) continue;
      }
    }
    // Duplicate voice bar inside one history payload: same audio file
    // (name/size fingerprint) under a fresh id/seq. Distinct voice
    // messages have distinct timestamped names, so they survive.
    if (m.role === 'user' && !norm(m.text) && hasAudioMedia(m)) {
      const prints = new Set((m.media || []).filter(isAudioMedia)
        .map(c => mediaFingerprint(c) || (c.name ? 'name:' + c.name.toLowerCase() : null))
        .filter(Boolean));
      const dup = prints.size && out.some(x => x.role === 'user' && !norm(x.text) &&
        // 溟月 M2: 同录音隔久重发保留，紧邻重投（<=2 分钟/无 ts）才折叠
        !(x.ts && m.ts && Math.abs(m.ts - x.ts) > 2 * 60e3) &&
        (x.media || []).filter(isAudioMedia).some(c =>
          prints.has(mediaFingerprint(c) || (c.name ? 'name:' + c.name.toLowerCase() : ''))));
      if (dup) continue;
    }
    const t = norm(m.text);
    // Empty assistant bubble echoing the user's own attachment (老公
    // screenshot: Takagi 空气泡+重发老公的 ComfyUI 截图）: the shown-item
    // for his upload got attributed to her. Drop it entirely; a real
    // media-only reply has media the user didn't just send.
    if (m.role === 'assistant' && !t) {
      const keys = (m.media || []).map(mediaKeyOf).filter(Boolean);
      if (!keys.length) continue;
      const userKeys = new Set(out.filter(x => x.role === 'user')
        .flatMap(x => (x.media || []).map(mediaKeyOf)));
      if (keys.every(k => userKeys.has(k))) continue;
    }
    // Same reply, two shapes （老公 2026-12-26 小凛截图）: long text +
    // image, then after backgrounding the same image returns under a
    // short caption with fresh id/seq (user transcript echo between).
    // Shared media + short caption + close in time folds into the
    // long reply; seq advances so the sync cursor passes the copy.
    if (m.role === 'assistant' && (m.media || []).length && t.length <= 40) {
      const keys = new Set((m.media || []).map(mediaKeyOf).filter(Boolean));
      for (let i = out.length - 1; i >= 0 && keys.size; i--) {
        const x = out[i];
        if (x.role !== 'assistant' || norm(x.text).length < 20) continue;
        if (!(x.media || []).some(c => keys.has(mediaKeyOf(c)))) continue;
        const between = out.slice(i + 1);
        if (between.some(y => y.role === 'user' &&
            /再发|重发|重复|再说一遍|再来一遍|复制一遍|原样再/.test(y.text || ''))) break;
        if (x.ts && m.ts && Math.abs(m.ts - x.ts) > 5 * 60e3) continue; // 溟月 M3 缩窗
        if (Number.isFinite(m.seq))
          x.seq = Number.isFinite(x.seq) ? Math.max(x.seq, m.seq) : m.seq;
        // 溟月 M3: 短标题文字保留附末行，不丢内容
        if (t && !norm(x.text).includes(t))
          x.text = String(x.text).replace(/\s+$/, '') + '\n' + String(m.text).trim();
        m = null; break;
      }
      if (!m) continue;
    }
    let dupIdx = -1;
    // 40, not 80: medium group bubbles replayed under fresh id/seq
    // duplicated (老公 22:48); no-ts copies still need >=160 below.
    if (m.role === 'assistant' && t.length >= 40) {
      for (let i = out.length - 1; i >= 0; i--) {
        const x = out[i];
        if (x.role !== 'assistant' || norm(x.text) !== t) continue;
        const between = out.slice(i + 1);
        if (between.some(y => y.role === 'user' &&
            /再发|重发|重复|再说一遍|再来一遍|复制一遍|原样再/.test(y.text || ''))) break;
        if (x.ts && m.ts && Math.abs(m.ts - x.ts) > 2 * 3600e3) break;
        if ((!x.ts || !m.ts) && t.length < 80) break;
        dupIdx = i; break;
      }
    }
    if (dupIdx >= 0) {
      const prev = out[dupIdx];
      const seen = new Set((prev.media || []).map(c => c.key || c.name));
      prev.media = [...(prev.media || []),
        ...(m.media || []).filter(c => !seen.has(c.key || c.name))];
      if (!prev.options && m.options) prev.options = m.options;
      continue;
    }
    out.push({ ...m });
  }
  return out;
}
// One reply, many history segments: a message_break reply lands in
// upstream history as separate chat_events (text / shown image /
// text), so 私聊一条回复发成三条气泡 on reload （老公 23:14).
// Consecutive assistant entries with no user entry between and close
// timestamps are one turn — coalesce into a single bubble (text in
// order, media merged, seq = max so the sync cursor still advances).
// Far-apart proactive messages (>20min) stay separate.
function coalesceHistorySegments(messages) {
  const norm = t => String(t || '').replace(/\s+/g, ' ').trim();
  const groups = [];
  for (const m of messages || []) {
    const prevGroup = groups[groups.length - 1];
    const prev = prevGroup && prevGroup[prevGroup.length - 1];
    const candidate = prev && m && prev.role === 'assistant' && m.role === 'assistant' &&
      !(norm(prev.text) && norm(prev.text) === norm(m.text)) &&
      norm(prev.text).length <= 10000 && norm(m.text).length <= 10000 &&
      (prev.ts && m.ts ? Math.abs(m.ts - prev.ts) <= 20 * 60e3
        : !norm(prev.text) || !norm(m.text));
    if (candidate) prevGroup.push(m); else groups.push([m]);
  }
  const out = [];
  for (const group of groups) {
    const burst = group.every((m, i) => i === 0 ||
      (m.ts && group[i - 1].ts && Math.abs(m.ts - group[i - 1].ts) <= 15000));
    const hasMedia = group.some(m => (m.media || []).length);
    if (group.length < 2 || (!hasMedia && !burst)) {
      for (const m of group) out.push({ ...m });
      continue;
    }
    const acc = { ...group[0] };
    for (const m of group.slice(1)) {
      const pa = norm(acc.text), pb = norm(m.text);
      const sharedMedia = (acc.media || []).some(c =>
        (m.media || []).some(d => mediaKeyOf(c) && mediaKeyOf(c) === mediaKeyOf(d)));
      acc.text = sharedMedia && Math.min(pa.length, pb.length) <= 40
        ? (pa.length >= pb.length ? acc.text : m.text)
        : !pb || pa.includes(pb) ? acc.text
        : !pa || pb.includes(pa) ? m.text
        : acc.text.replace(/\s+$/, '') + '\n\n' + m.text.replace(/^\s+/, '');
      const seen = new Set((acc.media || []).map(mediaKeyOf));
      acc.media = [...(acc.media || []),
        ...(m.media || []).filter(c => !seen.has(mediaKeyOf(c)))];
      if (m.options?.length) acc.options = m.options;
      if (m.id) acc.id = m.id;
      if (Number.isFinite(m.seq))
        acc.seq = Number.isFinite(acc.seq) ? Math.max(acc.seq, m.seq) : m.seq;
      if (acc.ts && m.ts) acc.ts = Math.min(acc.ts, m.ts);
      else acc.ts = acc.ts || m.ts;
    }
    out.push(acc);
  }
  return out;
}
async function fetchHistory(conn, sessionId, limit = 30) {
  const q = new URLSearchParams({ limit: String(limit) });
  if (sessionId) q.set('session_id', sessionId);
  const { status, json } = await conn.unary(0, 'GET', '/chat/history?' + q, null, 12000);
  if (status < 200 || status >= 300) throw new Error('chat/history HTTP ' + status);
  return coalesceHistorySegments(dedupeHistoryMessages(historyEntries(json).map(e => {
    const role = entryRole(e);
    // Hidden shared-context prefixes never leave the server as history text.
    const rawText = stripHiddenContext(media.stripMediaPlaceholders(entryText(e)));
    const text = stripToolTitleLines(rawText);
    const cands = media.collectMediaCandidates(e, { includeUserUploads: role === 'user' });
    const ts = e.created_at || e.createdAt || e.timestamp || e.ts || e.time || e.sent_at || e.sentAt || e.payload?.created_at || e.payload?.createdAt || e.payload?.timestamp || e.payload?.ts || e.payload?.time || e.message?.created_at || e.message?.createdAt || e.message?.timestamp || e.message?.ts || null;
    // Structured labels first; native-token prose derivation as the
    // fallback so synced 原生聊天 options are tappable in 小筑.
    const structured = role === 'assistant' ? extractWidgetOptions(e) : [];
    const options = structured.length ? structured
      : role === 'assistant' ? deriveWidgetOptions(entryText(e)) : [];
    return { role, text, media: cands.map(publicCandidate),
      ...(options.length ? { options } : {}),
      id: e.message_id || e.id || e.payload?.message_id || null,
      seq: e.seq ?? null, ts: normalizeTs(ts) };
  }).filter(m => m.text || m.media.length)));
}

// Send one message with realtime delta streaming (Diehao protocol_muse.rs
// MuseStreamState port): delta.text_append chunks accumulate into cumulative
// reply text emitted throttled (40ms / 8 chars, first chunk immediate);
// delta.message_done arms a 2.5s settle; agent.status surfaces activity.
// History polling is only a fallback when no delta text has arrived.
function eventName(v) {
  const p = v?.payload || {};
  return String(v?.event || v?.event_name || p.event || p.event_name || '').trim();
}
function isSubagentEvent(v) {
  const p = v?.payload || {};
  return [v, p].some(c => ['stream_lane', 'transcript_surface']
    .some(k => String(c?.[k] || '').trim().toLowerCase() === 'subagent'));
}

// ---- reply accumulation: dedupe same-bubble repeats, never truncate ----
// Observed bug: streamed text_append chunks accumulate the full reply,
// then a final full-text event (or a replayed bubble after reconnect)
// appends the same text again -> whole paragraph twice in one bubble.
// Rule: a full-text event REPLACES the streamed bubble when it contains
// it; a replayed bubble that is a prefix of a completed one contributes
// nothing until it diverges.
const normText = t => String(t || '').replace(/\s+/g, ' ').trim();
function dedupeRepeatedText(text) {
  let t = String(text || '');
  // Only fold the streaming-repeat shape (streamed bubble + final full
  // text appended verbatim). Legitimate A+A is kept: a periodic chant
  // (加油加油…), or two identical punctuated paragraphs under 80 chars
  // (a refrain the sister meant to repeat).
  const isPeriodic = a => {
    for (let period = 1; period <= a.length / 2; period++) {
      if (a.length % period) continue;
      if (a.slice(0, period).repeat(a.length / period) === a) return true;
    }
    return false;
  };
  for (let guard = 0; guard < 4; guard++) {
    const trimmed = t.trim();
    let collapsed = null;
    for (const sep of ['\n\n', '\n', '']) {
      const half = (trimmed.length - sep.length) / 2;
      if (!Number.isInteger(half) || half < 8) continue;
      const a = trimmed.slice(0, half);
      if (a !== trimmed.slice(half + sep.length)) continue;
      if (sep && trimmed.slice(half, half + sep.length) !== sep) continue;
      if (isPeriodic(a)) continue;
      if (sep && half < 80 && /[。！？…~」』）.!?]$/.test(a.trim())) continue;
      collapsed = a; break;
    }
    if (!collapsed) break;
    t = collapsed;
  }
  return t;
}
function createReplyAccumulator() {
  const completed = [];
  let cur = '';
  const curContribution = () => {
    if (!cur.trim()) return '';
    for (const b of completed) {
      if (cur === b || b.startsWith(cur)) return ''; // replay of completed bubble
      if (cur.startsWith(b)) return cur.slice(b.length).replace(/^\s+/, '');
    }
    return cur;
  };
  const current = () => {
    // Cur bubble that starts with a completed bubble is its continuation
    // (replay + diverge): it replaces that bubble, no separator glued in.
    const parts = (cur && completed.some(b => cur.startsWith(b))
      ? [...completed.filter(b => !cur.startsWith(b)), cur]
      : [...completed, curContribution()]).filter(x => x && x.trim());
    // A short unfinished PREAMBLE bubble （结论：还没说） superseded by the
    // real full bubble after long tool work must not be glued on top of
    // it — that was the half-sentence + full-text duplicate 老公 saw.
    // Only the FIRST bubble can be a preamble; a later short补句 is kept.
    const kept = parts.filter((b, i) => {
      if (i !== 0) return true;
      const t = b.trim();
      const laterConclusion = parts.some((o, j) => j !== i &&
        o.trim().length > t.length && /^结论[:：]/.test(t) && /^结论[:：]/.test(o.trim()));
      if (laterConclusion) return false; // 双结论拼接：前导结论被完整结论 supersede
      if (t.length >= 30 || /[。！？…~」』）.!?]$/.test(t)) return true;
      return !parts.some((o, j) => j !== i && o.trim().length > t.length &&
        o.trim().startsWith(t.slice(0, 3)));
    });
    return dedupeRepeatedText(kept.join('\n\n'));
  };
  const finalizeCur = () => {
    // Continuation bubble (replay + diverge) replaces the bubble it
    // extends instead of appending only the divergent tail.
    if (cur.trim() && completed.some(b => cur.startsWith(b) && cur.trim() !== b)) {
      for (let i = completed.length - 1; i >= 0; i--)
        if (cur.startsWith(completed[i])) completed.splice(i, 1);
      completed.push(cur.trim());
      cur = '';
      return;
    }
    const c = curContribution().trim();
    // Exact repeat only: a second bubble that is merely a substring of
    // the first can be a legitimate short补句 and must not be swallowed.
    if (c && !completed.some(b => normText(b) === normText(c)))
      completed.push(c);
    cur = '';
  };
  return {
    get cur() { return cur; },
    get hasText() { return !!current().trim(); },
    current,
    appendChunk(chunk) {
      if (!chunk) return;
      // Title line glued to body in one chunk; or a bare title chunk
      // followed by body chunks (cur holds only the title).
      if (isToolTitleText(cur)) cur = '';
      const clean = stripToolTitleLines(chunk);
      if (clean) cur += clean; // bare title chunk: dropped
    },
    // Full-text event: replace, never append on top of streamed text.
    appendFull(txt) {
      const clean = stripToolTitleLines(String(txt || '').trim()).trim();
      if (!clean) return;
      const soFar = current();
      if (soFar && normText(clean).includes(normText(soFar)) && clean.length >= soFar.length) {
        completed.length = 0; completed.push(clean); cur = ''; return;
      }
      if (cur.trim() && (clean.startsWith(cur.trim()) || normText(clean).includes(normText(cur)))) {
        cur = clean; return; // final full text supersedes streamed prefix
      }
      // Exact repeat only — a substring补句 bubble is legitimate.
      if (soFar && normText(soFar) === normText(clean)) return;
      // Full版后跟截断/标点微差副本（重连回放形）: ignore the copy.
      const stripP = x => normText(x).replace(/[，。,.！？!?、；;：:\s]/g, '');
      if (soFar && stripP(clean).length >= 12 && stripP(soFar).startsWith(stripP(clean))) return;
      finalizeCur();
      if (!completed.some(b => normText(b) === normText(clean))) completed.push(clean);
      cur = '';
    },
    startBubble() { finalizeCur(); },
    finishBubble() { finalizeCur(); },
  };
}
function abortError(sent) {
  const e = new Error('已取消'); e.name = 'AbortError'; e.code = 'ABORTED'; e.sent = !!sent;
  return e;
}

async function sendChat(conn, sessionId, text, { onDelta, onMedia, onApproval, onStatus, onMeta, attachments = [], timeoutMs = 600000, historyPollMs = 10000, signal, settleMs = 2500, shortSettleMs = 12000, toolSettleMs = 600000, reconcileGraceMs = 3000, softSettleMs = 60000 } = {}) {
  if (signal?.aborted) throw abortError(false);
  // Residue from a previous turn that settled early (later bubbles
  // still arriving on shared stream 1) must never be consumed as this
  // turn's reply — that glued last round's tail onto the next reply
  // and let stale done/idle frames truncate it. Same-sister sends are
  // serialized server-side, so clearing here is safe.
  conn.drainStream?.(1); // stale stream-1 frames = previous turn replay
  const subBody = sessionId ? { delta_stream: true, session_id: sessionId } : { delta_stream: true };
  // No subscribe-ack wait: frames on one conn are ordered, so chat/stream
  // right after subscribe is safe and saves up to 1.2s per send.
  conn.send(1, 0, 'POST', '/chat/subscribe', Buffer.from(JSON.stringify(subBody)));

  let items = [];
  if (attachments.length) items = await uploadAttachments(conn, attachments);
  if (signal?.aborted) throw abortError(false); // cancelled before delivery: nothing sent
  const effectiveText = !text?.trim() && items.length ? '请查看并处理我上传的附件。' : (text || '');
  if (effectiveText.trim() || !items.length) items.push({ type: 'text', text: effectiveText });
  const nodeId = crypto.randomUUID();
  const chatBody = { items, node_id: nodeId, capabilities: ['delta_stream'] };
  if (sessionId) chatBody.session_id = sessionId;
  const streamSid = conn.nextStreamId++;
  if (signal?.aborted) throw abortError(false);
  const sentAt = Date.now();
  conn.send(streamSid, 0, 'POST', '/chat/stream', Buffer.from(JSON.stringify(chatBody)));
  let streamSent = true;

  const deadline = Date.now() + timeoutMs;
  let lineBuf = '';
  const acc = createReplyAccumulator();
  const replyTextOf = () => acc.current();
  let sawDone = false, settleAt = 0, activeSub = 0, lastActivity = '';
  let sawTerminalIdle = false, settledEarly = false, sawToolWork = false;
  let pendingTool = false, lastEventAt = Date.now(); // tool work after last text/done
  let toolAfterText = false; // tool activity AFTER the latest text/done
  let emptyAssistantSettle = false;
  // A bubble with no terminal punctuation (any length — a long plan
  // preamble counts too) plus subsequent tool activity is unfinished:
  // settling after its message_done silently cut the rest of her reply.
  // A done/idle pair can close only the introductory bubble.
  const isPrelude = t => /(?:[，、,:：]|[，,](?:要|我|先|你|还|得|这|就|等|可以)|我先|正在|稍等|等一下|生成中|处理中|我去查一下)[。！…~\s]*$/.test(t.trim());
  const looksUnfinished = () => {
    const t = replyTextOf().trim();
    return !!t && !/[。！？…~」』）.!?]$/.test(t);
  };
  const unfinishedTurn = () => looksUnfinished() &&
    (pendingTool || toolAfterText || sawToolWork);
  // Hard pending = real tool/presentation work seen; soft pending =
  // only a working activity code at message_done. Soft must not pin
  // settle/reconcile to the 6min deadline.
  const hardPending = () => pendingTool &&
    (sawToolWork || toolAfterText || activeSub);
  const armSettle = () => {
    if (isPrelude(replyTextOf())) {
      settleAt = hardPending() ? deadline : Date.now() + Math.max(shortSettleMs, softSettleMs);
      return;
    }
    // Tool turns (image gen etc.) can go silent far longer than 12s
    // after a short first chunk; settling then returned just
    // 「结论：墨璃已经」with the image attached (老公 2026-12-25 截图）.
    // Unfinished text + tool work waits toolSettleMs of silence.
    // A tool turn in flight (ComfyUI still 76s measured, gif ~171s)
    // must NEVER settle on a silence cap. Hard pending work waits
    // until the deadline while history polling watches for media.
    // The old 60s toolSettleMs cap returned half-sentences (1f5add1
    // regression, 老公 screenshot). toolSettleMs is kept only as a
    // floor for non-pending unfinished text.
    if ((pendingTool || toolAfterText) && !sawTerminalIdle) {
      // Hard tool work (tool/presentation status seen) waits to the
      // deadline; soft pending (only a working activity code such as
      // responding/thinking at message_done) waits shortSettleMs for
      // the tool status / next bubble to arrive — a punctuated
      // preamble bubble （结论：图正在出。) used to settle in 2.5s
      // before the exec even announced itself, silently cutting the
      // real reply (老公 2026-12-25 22:48 群聊仍截断）. Terminal idle
      // still settles in ~1.5s, so normal replies are not delayed.
      // Long soft wait only for preamble-shaped text （结论：…/正在出图）:
      // a normal final reply with no idle must still settle fast.
      const preambleShaped = /^结论[:：]/.test(replyTextOf().trim()) ||
        /正在|稍等|等一下|生成中|出图中|处理中/.test(replyTextOf());
      settleAt = hardPending() ? deadline
        : Date.now() + (preambleShaped ? Math.max(shortSettleMs, softSettleMs) : shortSettleMs);
      return;
    }
    // message_done ends a BUBBLE, not the turn: a punctuated preamble
    // (「好，我先去查一下。」) followed by a tool/thinking gap used to
    // settle in 2.5s and silently cut the real second bubble. Unless
    // terminal idle was seen, wait the short-settle window; idle or a
    // new bubble resolves it sooner. Tests may scale via settleMs.
    const wait = sawTerminalIdle ? settleMs
      : Math.max(shortSettleMs, settleMs);
    settleAt = Date.now() + wait;
  };
  let lastEmitAt = 0, lastEmitLen = 0, lastHistoryPoll = Date.now();
  let pollText = '', pollStable = 0;
  const seenMediaKeys = new Set(); const seenApprovalIds = new Set();
  // This turn's own attachments, by name+size fingerprint: their echo
  // (shown-item) must never be emitted as the sister's reply media.
  const ownAttachmentPrints = new Set((attachments || []).map(a =>
    `${String(a.name || '').trim().toLowerCase()}|${a.data?.length ?? a.size ?? ''}`));
  const ownAttachmentNames = new Set((attachments || [])
    .map(a => String(a.name || '').trim().toLowerCase()).filter(Boolean));
  const isOwnAttachmentEcho = c => {
    if (!ownAttachmentNames.size) return false;
    const name = String(c.name || c.source?.path?.split('/').pop() || '')
      .trim().toLowerCase();
    if (!name || !ownAttachmentNames.has(name)) return false;
    if (c.size) return ownAttachmentPrints.has(`${name}|${c.size}`);
    // Size unknown on the candidate: exact name match in the same turn
    // is the echo shape; a sister file reusing the name is rarer.
    return true;
  };
  // Emit this turn's history media BEFORE returning, synchronously.
  // The old fire-and-forget emitHistoryExtras raced the caller closing
  // the SSE stream (result/done/end), and the normal streamed path
  // never called it at all — images that only exist as history
  // entries were lost. seenMediaKeys keeps exactly one copy.
  const emitTurnMedia = turn => {
    for (const c of historyExtrasMedia(
      [{ role: 'user', media: [] }, { role: 'assistant', media: turn?.media || [] }],
      seenMediaKeys)) if (!isOwnAttachmentEcho(c)) onMedia?.(c);
  };
  const emit = force => {
    const replyText = replyTextOf();
    if (!replyText.trim()) return;
    const now = Date.now();
    if (force || lastEmitLen === 0 || replyText.length !== lastEmitLen &&
        (replyText.length - lastEmitLen >= 8 || now - lastEmitAt >= 40 || replyText.length < lastEmitLen)) {
      onDelta?.(replyText); lastEmitAt = now; lastEmitLen = replyText.length;
    }
  };
  const appendChunk = chunk => { if (!chunk || isToolTitleText(chunk)) return; pendingTool = false; toolAfterText = false; acc.appendChunk(chunk); settleAt = 0; emit(false); };
  const appendBubble = txt => { if (!txt || isToolTitleText(txt)) return; pendingTool = false; toolAfterText = false; acc.appendFull(txt); emit(true); };
  const handleEvent = v => {
    lastEventAt = Date.now();
    const name = eventName(v);
    const payload = (v.payload && typeof v.payload === 'object') ? v.payload : {};
    const sub = isSubagentEvent(v);
    // Approvals scan every event; media collection happens AFTER the
    // subagent check below (subagent-lane media is not her reply).
    const approval = extractEmbeddedApproval(v);
    if (approval && !seenApprovalIds.has(approval.approvalId)) {
      seenApprovalIds.add(approval.approvalId); onApproval?.(approval);
    }
    if (/heartbeat|keepalive|ping/.test(name)) return;
    if (name === 'agent.status') {
      const code = String(payload.activity_code || payload.status || payload.state ||
        payload.phase || payload.activity || '').trim().toLowerCase();
      if (sub) {
        // Subagent-lane status still means the turn is working; ignoring
        // it truncated 「已派小助手去查。→ 汇报气泡」 at the first bubble.
        if (!/idle|complete|done|replied|finish/.test(code)) {
          sawToolWork = true; pendingTool = true; settleAt = 0;
          if (acc.hasText || sawDone) toolAfterText = true;
        }
      } else {
        activeSub = Number(payload.count ?? payload.subagent_count ?? 0) || 0;
        lastActivity = code;
        if (/tool|generat|subagent|search|browse|work|execut/.test(code)) {
          sawToolWork = true; pendingTool = true;
          if (acc.hasText || sawDone) toolAfterText = true;
        }
        if (code) onStatus?.(code);
        if (/idle|complete|done|replied|finish/.test(code)) {
          sawTerminalIdle = true; pendingTool = false; toolAfterText = false;
          // Idle can also fire BETWEEN bubbles; give a following bubble
          // a real window instead of 1.5s, and let reconcile verify.
          if ((sawDone || acc.hasText) && !isPrelude(replyTextOf())) {
            const idleAt = Date.now() + Math.max(settleMs, 3000);
            settleAt = settleAt ? Math.min(settleAt, idleAt) : idleAt;
          }
        } else if (code) {
          // Any other status (known working words AND unknown codes like
          // delegating/planning/in_progress) means still working.
          settleAt = 0; sawTerminalIdle = false;
        }
      }
      return;
    }
    if (sub) return;
    // Media from assistant/tool events only, after the subagent check:
    // the echo of 老公's own upload (shown-item) used to be emitted as
    // the sister's reply media — 空气泡+重发老公截图.
    for (const c of entryRole(v) === 'user' ? [] : media.collectMediaCandidates(v)) {
      if (seenMediaKeys.has(c.dedupKey) || isOwnAttachmentEcho(c)) continue;
      seenMediaKeys.add(c.dedupKey); onMedia?.(publicCandidate(c));
    }
    if (name === 'delta.message_start') { acc.startBubble(); settleAt = 0; sawDone = false; sawTerminalIdle = false; return; }
    if (name === 'delta.text_append') {
      let t = typeof payload.text === 'string' ? payload.text : '';
      if (!t) return;
      // Server sometimes sends cumulative bubble text instead of a chunk.
      if (acc.cur.length >= 4) {
        if (t === acc.cur) return;
        if (t.startsWith(acc.cur)) t = t.slice(acc.cur.length);
        if (!t) return;
      }
      appendChunk(t);
      return;
    }
    if (name === 'delta.message_done' || name === 'message.assistant') {
      // Longest field wins: display_text can be a truncated preview while
      // content/text carries the full long reply.
      const dt = [v.display_text, payload.display_text, payload.content, payload.text, v.content, v.text]
        .filter(x => typeof x === 'string' && x.trim())
        .sort((a, b) => b.length - a.length)[0];
      if (dt && !isToolTitleText(dt)) appendBubble(dt); // replaces streamed text, never appends
      else if (dt) { pendingTool = true; sawToolWork = true; toolAfterText = true; } // tool title only: turn still running
      acc.finishBubble();
      if (name === 'delta.message_done') {
        sawDone = true;
        // Done means the tool turn finished (unless this done carried
        // only a tool title): don't let stale pendingTool pin settle
        // to the deadline on a media-only turn.
        if (!dt || !isToolTitleText(dt)) { pendingTool = false; toolAfterText = false; }
        // Any working activity code (responding/thinking included —
        // they were missing, so a preamble done while she was about
        // to run a tool settled as the final reply) counts as waiting.
        const waiting = /wait|running|tool|subagent|work|generat|compos|writ|process|execut|prepar|respond|think|stream|active/.test(lastActivity);
        // Stale tool activity must not block settling forever (no idle
        // may ever arrive): bound the wait; fresh activity events clear
        // settleAt, and history reconcile + media emit run at the end.
        if (waiting || activeSub) pendingTool = true;
        // Arm settle even with NO text (media-only / empty done):
        // otherwise the turn hangs to the overall deadline.
        armSettle();
      } else {
        // message.assistant (text or not) without delta.message_done:
        // arm settle too, else a complete reply hangs to deadline.
        if (!dt) emptyAssistantSettle = true;
        pendingTool = false; toolAfterText = false;
        armSettle();
      }
      emit(true);
      return;
    }
    if (name === 'delta.presentation') {
      sawToolWork = true; pendingTool = true; settleAt = 0;
      if (acc.hasText || sawDone) toolAfterText = true;
      // Capture native option-card labels if the presentation carries
      // them, instead of discarding the event (老公要能在小筑点选）.
      const labels = extractWidgetOptions(v);
      if (labels.length) onMeta?.({ options: labels });
      return;
    }
    if (name) {
      // Unknown named event (delta.tool_call etc.): the turn is active;
      // never let settle expire through it.
      settleAt = 0; sawTerminalIdle = false;
      if (acc.hasText || sawDone) { pendingTool = true; toolAfterText = true; sawToolWork = true; }
      return;
    }
    // Unknown shape fallback: full-text fields (old behavior), assistant only.
    if (!name && entryRole(v) !== 'user') {
      const t = extractDeltaText(v);
      if (t) appendBubble(t);
    }
  };
  const pushBytes = buf => {
    lineBuf += buf.toString();
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).trim().replace(/^data:\s*/, '');
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) continue;
      try { handleEvent(JSON.parse(line)); } catch {}
    }
    // A never-terminated line must not grow without bound.
    if (lineBuf.length > MAX_LINE_BUF) {
      lineBuf = '';
      const e = new Error('回复数据过大（单行超过上限）');
      e.code = 'LINE_TOO_LARGE'; e.sent = true;
      throw e;
    }
  };
  onStatus?.('thinking');
  let streamEnded = false;
  while (Date.now() < deadline && !streamEnded) {
    if (signal?.aborted) throw abortError(streamSent);
    if (settleAt && Date.now() >= settleAt) { settledEarly = true; break; }
    // Keepalives can prevent transport timeouts indefinitely.
    // Avoid polling while fresh text is still streaming.
    if ((!acc.hasText || pendingTool || looksUnfinished() || !settleAt) &&
        Date.now() - Math.max(lastHistoryPoll, lastEmitAt) >
          (pendingTool ? Math.min(historyPollMs, 3000) : historyPollMs)) {
      lastHistoryPoll = Date.now();
      const turn = await tryHistoryTurn(conn, sessionId, effectiveText, { afterTs: sentAt }).catch(() => null);
      if (turn && (turn.text || turn.media.length)) {
        const full = dedupeRepeatedText(turn.text);
        // History lagging behind the stream must never replace a
        // longer streamed reply with a shorter stale copy.
        if (full.length < replyTextOf().length) {
          emitTurnMedia(turn);
          continue;
        }
        // A short preamble bubble in history is not the final reply:
        // returning it here cut the real answer (and, with the old
        // loose history match, replayed the PREVIOUS round instead).
        const preamble = !!full.trim() &&
          (pendingTool || toolAfterText || sawToolWork) && !sawTerminalIdle;
        // Short final replies exist too: accept once the same text is
        // stable across two history polls instead of holding forever.
        pollStable = full === pollText ? pollStable + 1 : 0;
        pollText = full;
        if (isPrelude(full)) { emitTurnMedia(turn); continue; }
        const grewBeyondStream = full.length > replyTextOf().length;
        if (grewBeyondStream && hardPending() && !activeSub && sawDone && !toolAfterText && pollStable >= 1 &&
            /[。！？…~」』）.!?]$/.test(full.trim()) && !isToolTitleText(full)) {
          // A completed history answer overtook a stalled tool preamble.
          onDelta?.(full);
          emitTurnMedia(turn);
          conn.dropStream?.(streamSid); conn.clearStreamQueue?.(1);
          return full;
        }
        if ((pendingTool || toolAfterText) && !sawTerminalIdle) {
          if (grewBeyondStream && !pollStable && !isToolTitleText(full)) onDelta?.(full);
          // Tool still running: history holding a stable preamble
          // (or the image before its narration) is NOT completion.
          // Show progress early, but let the stream's
          // done/idle/deadline decide; end-of-turn reconcile then
          // adopts the longest history copy.
          emitTurnMedia(turn);
        } else if ((!preamble && (!acc.hasText || pollStable >= 1)) || pollStable >= 2) {
          emitTurnMedia(turn); emitHistoryApprovals(conn, seenApprovalIds, onApproval);
          if (full && !isToolTitleText(full)) onDelta?.(full);
          conn.dropStream?.(streamSid); conn.clearStreamQueue?.(1);
          return isToolTitleText(full) ? '' : full;
        }
      }
    }
    let ev;
    // Demux by streamId: without ids this waiter steals (and discards)
    // frames belonging to concurrent unary streams on the same conn —
    // background sync/notify on this sister during a parallel round.
    try { ev = await conn.nextEvent(settleAt ? Math.max(25, Math.min(1000, settleAt - Date.now())) : 1000, [streamSid, 1]); }
    catch (e) {
      if (e.code !== 'TIMEOUT') throw e;
      continue;
    }
    if (ev.type === 'reset' && ev.streamId === streamSid) { streamEnded = true; break; }
    if (ev.type === 'response' || ev.type === 'chunk') {
      if (ev.streamId !== streamSid && ev.streamId !== 1) continue; // demux normally prevents this
      pushBytes(ev.type === 'response' ? ev.body : ev.data);
      if (ev.streamId === streamSid && ev.endBody) streamEnded = true;
    }
  }
  if (lineBuf.trim()) { try { handleEvent(JSON.parse(lineBuf.trim().replace(/^data:\s*/, ''))); } catch {} }
  if (signal?.aborted) throw abortError(streamSent);
  let replyText = replyTextOf();
  const timedOut = Date.now() >= deadline && !sawDone;
  if (replyText.trim()) {
    // ALWAYS reconcile with history before returning, even after
    // message_done/settle: an early bubble's done used to end the round
    // while the real long bubble was still coming (parallel mode, one
    // sister slower), and the short text was returned silently with no
    // incomplete flag. Keep the LONGEST copy; if history is longer we
    // missed deltas, so re-check once after a grace wait — still growing
    // (or never saw done/idle) means flag incomplete, never silent cut.
    let grew = false, stable = false, lastTurn = null, stableShort = 0;
    // Unfinished-looking text (short, no terminal punctuation) keeps
    // polling history: the full bubble often lands seconds after the
    // stream settles, and one stable-but-short read used to lock in
    // the truncation.
    const unfinishedNow = () => !!replyText.trim() &&
      !/[。！？…~」』）.!?]$/.test(replyText.trim()) && !sawTerminalIdle;
    const maxTries = (unfinishedNow() || pendingTool || !sawTerminalIdle) ? 1000 : 3; // bounded by deadline below
    let stableReads = 0;
    for (let i = 0; i < maxTries; i++) {
      if ((unfinishedNow() || hardPending()) && i >= 3 && Date.now() >= deadline) break;
      const turn = await tryHistoryTurn(conn, sessionId, effectiveText, { afterTs: sentAt }).catch(() => null);
      if (!turn) break; // history unreachable: never drag to deadline
      lastTurn = turn;
      const hist = turn ? dedupeRepeatedText(turn.text) : '';
      if (hist.length > replyText.length) {
        replyText = hist; grew = true; stable = false;
        if (i < maxTries - 1) { await new Promise(r => setTimeout(r, reconcileGraceMs)); continue; }
      } else if (i < maxTries - 1 && !sawTerminalIdle &&
          (Date.now() + reconcileGraceMs < deadline || i < 3) &&
          // Two equal history reads across a grace window when no
          // terminal idle was seen; unfinished/hard-pending keeps
          // the longer stable-short guard. Soft pending alone must
          // not pin reconcile to the deadline.
          ((unfinishedNow() || hardPending())
            ? (hardPending() || ++stableShort < 3)
            : ++stableReads < 2)) {
        await new Promise(r => setTimeout(r, reconcileGraceMs)); continue;
      } else { stable = true; }
      break;
    }
    // Image entries land after the text bubble; if this fetch raced
    // ahead of them, one short re-check catches the shown-item entry.
    if (sawToolWork && lastTurn && !lastTurn.media.length && !seenMediaKeys.size) {
      await new Promise(r => setTimeout(r, reconcileGraceMs));
      const turn = await tryHistoryTurn(conn, sessionId, effectiveText, { afterTs: sentAt }).catch(() => null);
      if (turn) {
        lastTurn = turn;
        const hist = dedupeRepeatedText(turn.text);
        if (hist.length > replyText.length) replyText = hist;
      }
    }
    emitTurnMedia(lastTurn);
    const incomplete = isPrelude(replyText) || timedOut || (streamEnded && !sawDone) ||
      (pendingTool && !sawTerminalIdle && Date.now() >= deadline) ||
      (grew && !stable) || (!stable && !sawTerminalIdle) ||
      (looksUnfinished() && !sawTerminalIdle && settledEarly && !grew) ||
      (pendingTool && !sawTerminalIdle && settledEarly && !grew); // soft-pending cut: flag, never silent
    if (incomplete) onMeta?.({ incomplete: true });
  }
  conn.dropStream?.(streamSid); conn.clearStreamQueue?.(1);
  if (replyText.trim()) { onDelta?.(replyText); return replyText; }
  // Media-only reply streamed live (no caption): not a timeout.
  if (seenMediaKeys.size && (sawDone || streamEnded || emptyAssistantSettle)) return ''; // queues already cleared above
  const graceEnd = streamEnded ? Math.min(deadline, Date.now() + 30000) : Date.now();
  // Take one final turn-scoped snapshot even at the deadline.
  do {
    if (signal?.aborted) throw abortError(streamSent);
    const turn = await tryHistoryTurn(conn, sessionId, effectiveText, { afterTs: sentAt }).catch(() => null);
    if (turn && (turn.text || turn.media.length)) {
      const full = dedupeRepeatedText(turn.text);
      emitTurnMedia(turn); emitHistoryApprovals(conn, seenApprovalIds, onApproval);
      if (full) onDelta?.(full);
      conn.dropStream?.(streamSid); conn.clearStreamQueue?.(1);
      return full;
    }
    if (Date.now() + 5000 >= graceEnd) break;
    await new Promise(r => setTimeout(r, 5000));
  } while (Date.now() < graceEnd);
  const err = new Error('等待回复超时（已发送，可稍后在历史记录中查看）');
  err.code = 'REPLY_TIMEOUT'; err.sent = true;
  throw err;
}
function extractDeltaText(v) {
  const p = v.payload || v;
  if (entryRole(v) === 'user') return '';
  let best = '';
  for (const src of [p, v])
    for (const k of ['display_text', 'content', 'text', 'delta'])
      if (typeof src[k] === 'string' && !isToolTitleText(src[k]) && src[k].trim().length > best.trim().length) best = src[k];
  return stripToolTitleLines(best);
}
// One history fetch -> this turn's text AND media. Sister-sent images
// are separate chat_events after the text bubble (resources / shown-item
// entries) and often never appear on the delta stream at all, so a
// text-only reconcile silently drops them (小凛群聊图片不显示）.
// Distinctive needle for THIS round's user message. History text has
// the hidden shared-context prefix stripped, while effectiveText still
// carries it — matching on the raw prefix never matched, and the old
// "fall back to last user message" then returned the PREVIOUS round's
// reply as this round's (user: 回消息后下一条先把之前内容发一遍、
// 没有新回复；群聊旧消息重复）. Strict rules now: strip the prefix,
// extract 老公原话 from group wrappers, require an actual match, and
// (when the send time is known) require the matched user message to
// not predate this send. No match -> null, never a stale turn.
function turnNeedle(expectUserText) {
  let t = stripHiddenContext(String(expectUserText || '')).trim();
  const m = /老公(?:在群聊里)?说：\n([\s\S]*?)(?:\n\n|$)/.exec(t);
  if (m) t = m[1].trim();
  return t.slice(0, 80);
}
// Generic placeholders carry no identity: a pure-image send (empty
// needle) or a relay/commander wrapper around （发了附件，见附件） must
// never match an OLD round with the same placeholder.
const GENERIC_NEEDLES = new Set(['', '（发了附件，见附件）', '(发了附件，见附件）',
  '（发了附件，见附件)', '请查看并处理我上传的附件。', '请查看并处理我上传的附件',
  '（附件）', '见附件']);
const TURN_CLOCK_GRACE_MS = 5000;
function findTurnInHistory(msgs, expectUserText, { afterTs = 0 } = {}) {
  const needle = turnNeedle(expectUserText);
  const list = msgs || [];
  let idx = -1;
  if (GENERIC_NEEDLES.has(needle)) {
    // Locate by send time: the first user message at/after this send
    // (5s clock grace). Without a send time there is no safe match.
    if (!afterTs) return null;
    // First user message at/after the send; only if none exists yet
    // fall back to the closest one inside the 5s grace window.
    let bestTs = Infinity, graceIdx = -1, graceDist = Infinity;
    list.forEach((m, i) => {
      if (m.role !== 'user' || !m.ts) return;
      if (m.ts >= afterTs && m.ts < bestTs) { bestTs = m.ts; idx = i; }
      if (m.ts < afterTs && m.ts >= afterTs - TURN_CLOCK_GRACE_MS &&
          afterTs - m.ts < graceDist) { graceDist = afterTs - m.ts; graceIdx = i; }
    });
    if (idx < 0) idx = graceIdx;
    if (idx < 0) return null;
  } else {
    // Same text resent: candidates must not predate this send (5s
    // grace, not 2min — that matched the previous round's reply);
    // among candidates pick the ts closest to the send moment.
    const candidates = [];
    list.forEach((m, i) => {
      if (m.role !== 'user' || !m.text) return;
      const histText = stripHiddenContext(m.text).trim();
      if (!histText.includes(needle.slice(0, 60))) return;
      if (afterTs && m.ts && m.ts < afterTs - TURN_CLOCK_GRACE_MS) return;
      // No-ts candidate while other entries carry ts: cannot prove it
      // is this round; old same-text round must not replay as new.
      if (afterTs && !m.ts && list.some(x => x.ts)) return;
      candidates.push(i);
    });
    if (!candidates.length) return null;
    if (afterTs && candidates.some(i => list[i].ts)) {
      idx = candidates.reduce((best, i) => {
        const d = list[i].ts ? Math.abs(list[i].ts - afterTs) : Infinity;
        const bd = list[best].ts ? Math.abs(list[best].ts - afterTs) : Infinity;
        return d < bd ? i : best;
      }, candidates[0]);
    } else idx = candidates[candidates.length - 1];
  }
  const turn = [];
  for (const m of list.slice(idx + 1)) {
    if (m.role === 'user') break; // next round starts: stop, never bleed
    turn.push(m);
  }
  const replies = turn.filter(m => m.text);
  // Sister reply media must not be 老公's own attachment echoed back:
  // exclude by media key AND by name+size fingerprint.
  const userMedia = list.filter(m => m.role === 'user')
    .flatMap(m => m.media || []);
  const userMediaKeys = new Set(userMedia.map(mediaKeyOf).filter(Boolean));
  const userPrints = new Set(userMedia.map(mediaFingerprint).filter(Boolean));
  const turnMedia = []; const seenTurnMedia = new Set();
  for (const m of turn) for (const c of m.media || []) {
    const k = mediaKeyOf(c) || mediaFingerprint(c);
    if (k && seenTurnMedia.has(k)) continue;
    if (k) seenTurnMedia.add(k);
    if (!userMediaKeys.has(mediaKeyOf(c)) &&
        !(mediaFingerprint(c) && userPrints.has(mediaFingerprint(c))))
      turnMedia.push(c);
  }
  if (!replies.length && !turnMedia.length) return null;
  const acc2 = createReplyAccumulator();
  for (const r of replies) acc2.appendFull(r.text);
  return { text: acc2.current() || (replies.length ? replies[replies.length - 1].text : ''),
    media: turnMedia };
}
function mediaFingerprint(c) {
  const name = String(c?.name || c?.source?.path?.split('/').pop() || '')
    .trim().toLowerCase();
  if (!name || !c?.size) return null;
  return `${name}|${c.size}`;
}
async function tryHistoryTurn(conn, sessionId, expectUserText, opts = {}) {
  const msgs = await fetchHistory(conn, sessionId, 60);
  return findTurnInHistory(msgs, expectUserText, opts);
}
async function tryHistoryReply(conn, sessionId, expectUserText, opts = {}) {
  const turn = await tryHistoryTurn(conn, sessionId, expectUserText, opts);
  return turn?.text || null;
}

// ---- attachments upload (Diehao upload_muse_attachments port) ----
const SERVICE_DAEMON = 0, SERVICE_SENTINEL = 1;
async function fsWrite(conn, path, dataB64, overwrite, append, createParent, timeoutMs = 30000) {
  const body = Buffer.from(JSON.stringify({ path, data_base64: dataB64, overwrite, append, create_parent: createParent }));
  const { status, bytes } = await conn.unaryRaw(SERVICE_DAEMON, 'POST', '/fs/write', body, timeoutMs, { maxBytes: 4 * 1024 * 1024 });
  let json = null; try { json = JSON.parse(bytes.toString()); } catch {}
  return { status, json };
}
function fsErrorDetail(resp) {
  if (!resp) return '';
  const raw = resp.error || resp.message || resp.detail || resp.msg || (typeof resp === 'string' ? resp : '');
  return String(raw || '').split(/\s+/).join(' ').slice(0, 180);
}
async function uploadChunked(conn, relPath, filename, raw) {
  let writePath = '/' + relPath;
  const plan = media.chunkPlan(raw.length);
  let needFallback = false, lastErr = null;
  for (const chunk of plan) {
    const b64 = raw.subarray(chunk.offset, chunk.offset + chunk.length).toString('base64');
    let { status, json } = await fsWrite(conn, writePath, b64, chunk.overwrite, chunk.append, chunk.index === 0);
    if (status === 400 && chunk.index === 0 && writePath !== relPath) {
      const retry = await fsWrite(conn, relPath, b64, true, false, true);
      if (retry.status >= 200 && retry.status < 300) writePath = relPath;
      status = retry.status; json = retry.json;
    }
    if (status === 400 && chunk.index > 0) { lastErr = { status, json }; needFallback = true; break; }
    if (status < 200 || status >= 300) {
      const detail = fsErrorDetail(json);
      throw new Error(`Muse 分片上传「${filename}」返回 HTTP ${status}` + (detail ? ': ' + detail : ''));
    }
  }
  if (needFallback) {
    if (raw.length > media.SINGLE_WRITE_FALLBACK_MAX) {
      const detail = fsErrorDetail(lastErr?.json);
      throw new Error(`Muse 分片追加上传「${filename}」返回 HTTP ${lastErr?.status}` + (detail ? ': ' + detail : ''));
    }
    const fullB64 = raw.toString('base64');
    let { status, json } = await fsWrite(conn, writePath, fullB64, true, false, true, 45000);
    if (status === 400 && writePath !== relPath) {
      const retry = await fsWrite(conn, relPath, fullB64, true, false, true, 45000);
      status = retry.status; json = retry.json;
    }
    if (status < 200 || status >= 300) {
      const detail = fsErrorDetail(json);
      throw new Error(`Muse 上传「${filename}」返回 HTTP ${status}` + (detail ? ': ' + detail : ''));
    }
  }
}
// attachments: [{name, mime, data:Buffer}]
async function uploadAttachments(conn, attachments) {
  const items = [];
  let inlineBytes = 0;
  for (let idx = 0; idx < attachments.length; idx++) {
    const att = attachments[idx];
    const mime = media.normalizeMime(att.mime) || 'application/octet-stream';
    const raw = att.data;
    if (mime.startsWith('image/') && raw.length && raw.length <= media.INLINE_SINGLE_IMAGE_MAX &&
        inlineBytes + raw.length <= media.INLINE_TOTAL_IMAGE_MAX) {
      inlineBytes += raw.length;
      items.push({ type: 'image', mime_type: mime, data_base64: raw.toString('base64'), filename: att.name });
      continue;
    }
    const relPath = media.buildUploadRelPath(att.name, idx);
    await uploadChunked(conn, relPath, att.name, raw);
    items.push({ type: 'file_ref', mime_type: mime, path: relPath, filename: att.name });
  }
  return items;
}

// ---- media fetch (daemon file + first-party http, cookie stays server-side) ----
function publicCandidate(c) {
  return { kind: c.kind, mime: media.normalizeMime(c.mime), name: c.name,
    size: c.size || null, key: c.dedupKey || c.key || null,
    source: c.source.type === 'data' ? { type: 'data', url: c.source.url }
      : c.source.type === 'daemon' ? { type: 'daemon', path: c.source.path }
      : { type: 'http', url: c.source.url },
    fallbackUrl: c.fallbackUrl || null };
}
function normalizeTs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return ts > 1e11 ? ts : ts * 1000;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : null;
}
async function fetchDaemonFile(conn, rawPath, maxBytes = 200 * 1024 * 1024, allowThumbnail = true) {
  const rel = media.normalizeDaemonRelPath(rawPath);
  if (!rel) return null;
  // normalizeDaemonRelPath forces workspace/; never retry with the
  // prefix stripped (that could escape the workspace tree).
  const candPaths = [rel];
  const rawCap = Math.ceil(maxBytes * 1.5) + 1024 * 1024; // base64 JSON overhead
  for (const cand of candPaths) {
    const encoded = cand.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    if (!encoded) continue;
    let transportBroken = false;
    try {
      const { status, bytes } = await conn.unaryRaw(SERVICE_DAEMON, 'GET', '/fs/raw/' + encoded, Buffer.alloc(0), 60000, { maxBytes: rawCap });
      if (status >= 200 && status < 300) {
        const got = media.extractDaemonPayload(bytes, maxBytes);
        if (got) return got;
      }
    } catch { transportBroken = true; }
    if (transportBroken) break;
    for (const candidatePath of ['/' + cand, cand]) {
      try {
        const body = Buffer.from(JSON.stringify({ path: candidatePath }));
        const { status, bytes } = await conn.unaryRaw(SERVICE_DAEMON, 'POST', '/fs/read', body, 60000, { maxBytes: rawCap });
        if (status >= 200 && status < 300) {
          const got = media.extractDaemonPayload(bytes, maxBytes);
          if (got) return got;
        }
      } catch { transportBroken = true; break; }
    }
    if (transportBroken) break;
    if (allowThumbnail) {
      try {
        const { status, bytes } = await conn.unaryRaw(SERVICE_DAEMON, 'GET', '/fs/thumbnail/' + encoded, Buffer.alloc(0), 30000, { maxBytes: rawCap });
        if (status >= 200 && status < 300) {
          const got = media.extractDaemonPayload(bytes, maxBytes);
          if (got) return got;
        }
      } catch {}
    }
  }
  return null;
}
const FIRST_PARTY_HOST = /(^|\.)(muse\.ai|meta\.com|facebook\.com|fbcdn\.net|metaaivm\.com)$/i;
function isFirstPartyMediaUrl(url) {
  try { return FIRST_PARTY_HOST.test(new URL(url).hostname); } catch { return false; }
}
// ---- SSRF guard for the media proxy ----
// The proxy fetches user/history-supplied URLs server-side, so every hop
// (initial + each redirect) is validated: http(s) only, hostname resolved
// and ALL answers must be public IPs, then the connection is pinned to a
// validated IP (custom lookup) so DNS rebinding between check and connect
// cannot swap in a private address. SNI/Host keep the original hostname.
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part); if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}
function isBlockedIp(ip) {
  if (typeof ip !== 'string') return true;
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (net.isIPv4(clean)) {
    const n = ipv4ToInt(clean); if (n === null) return true;
    const inRange = (base, bits) => {
      const b = ipv4ToInt(base); const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (n & mask) === (b & mask);
    };
    return inRange('0.0.0.0', 8) || inRange('10.0.0.0', 8) || inRange('100.64.0.0', 10) ||
      inRange('127.0.0.0', 8) || inRange('169.254.0.0', 16) || inRange('172.16.0.0', 12) ||
      inRange('192.0.0.0', 24) || inRange('192.0.2.0', 24) || inRange('192.88.99.0', 24) ||
      inRange('192.168.0.0', 16) || inRange('198.18.0.0', 15) || inRange('198.51.100.0', 24) ||
      inRange('203.0.113.0', 24) || inRange('224.0.0.0', 4) || inRange('240.0.0.0', 4) ||
      n === 0xffffffff;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    // IPv4-mapped / compatible forms: judge by the embedded IPv4.
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean) || /^::(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    if (mapped) return isBlockedIp(mapped[1]);
    const hexMapped = /^(?:::ffff:|0(?::0){4}:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16);
      return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const head = clean.split(':').filter(Boolean)[0] || '';
    const h = parseInt(head.padStart(4, '0'), 16);
    if ((h & 0xffc0) === 0xfe80) return true;          // fe80::/10 link-local
    if ((h & 0xfe00) === 0xfc00) return true;          // fc00::/7 unique-local
    if ((h & 0xff00) === 0xff00) return true;          // ff00::/8 multicast
    if (clean.startsWith('2001:db8:') || clean === '2001:db8::') return true; // documentation
    if (clean.startsWith('64:ff9b:')) return true;     // NAT64 well-known prefix
    return false;
  }
  return true; // not an IP at all -> blocked
}
async function resolvePublicHost(hostname, lookupFn) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error('媒体地址不允许（内网地址）');
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host))
    throw new Error('媒体地址不允许（内网地址）');
  const lookup = lookupFn || ((h, o) => dns.promises.lookup(h, o));
  const answers = await lookup(host, { all: true, verbatim: true });
  const list = Array.isArray(answers) ? answers : [answers];
  if (!list.length || list.some(a => isBlockedIp(a.address)))
    throw new Error('媒体地址不允许（内网地址）');
  return list;
}
function pinnedFetch(u, addresses, headers, maxBytes, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const chosen = addresses[0];
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || undefined, path: u.pathname + u.search, method: 'GET',
      headers: { ...headers, 'accept-encoding': 'identity' },
      servername: net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname,
      lookup: (host, opts, cb) => {
        if (opts && opts.all) cb(null, addresses);
        else cb(null, chosen.address, chosen.family);
      },
      timeout: timeoutMs,
    }, res => {
      const chunks = []; let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > maxBytes) { req.destroy(); reject(new Error('媒体文件过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('媒体拉取超时')));
    req.on('error', reject);
    req.end();
  });
}
async function fetchHttpMedia(cookie, url, maxBytes = 200 * 1024 * 1024, deps = {}) {
  let current = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:')
      throw new Error('不支持的媒体地址');
    if (current.username || current.password) throw new Error('不支持的媒体地址');
    const addresses = await resolvePublicHost(current.hostname, deps.lookup);
    const headers = {};
    // Cookie only ever sent over HTTPS to first-party hosts,
    // re-evaluated per redirect hop so a redirect off first-party
    // (or down to http) never carries it along.
    if (cookie && current.protocol === 'https:' && isFirstPartyMediaUrl(current.href))
      Object.assign(headers, museHeaders(cookie));
    const fetchHop = deps.fetchHop || pinnedFetch;
    const res = await fetchHop(current, addresses, headers, maxBytes);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      if (hop === 5) throw new Error('媒体拉取失败：重定向过多');
      current = new URL(res.headers.location, current); // revalidated next loop
      continue;
    }
    if (res.status < 200 || res.status >= 300)
      throw new Error('媒体拉取失败 HTTP ' + res.status);
    if (res.bytes.length > maxBytes) throw new Error('媒体文件过大');
    const ct = Array.isArray(res.headers['content-type'])
      ? res.headers['content-type'][0] : res.headers['content-type'];
    return { bytes: res.bytes,
      mime: media.normalizeMime(ct) || media.detectMimeFromMagic(res.bytes) };
  }
  throw new Error('媒体拉取失败：重定向过多');
}

// ---- approvals (Diehao fetch_all_pending_approvals / decide_approval port) ----
const TERMINAL_APPROVAL = new Set(['approved', 'auto_allowed', 'auto_allow', 'denied', 'rejected',
  'resolved', 'timed_out', 'timeout', 'cancelled', 'canceled', 'completed', 'expired', 'dismissed', 'closed']);
function approvalsArray(container) {
  if (!container || typeof container !== 'object') return null;
  for (const k of ['pending_approvals', 'pending', 'approvals', 'items'])
    if (Array.isArray(container[k])) return container[k];
  return Array.isArray(container) ? container : null;
}
function mapDecisionOption(raw) {
  const clean = String(raw).trim().toLowerCase();
  const table = { allow: ['允许', 'allow', false], allow_once: ['允许一次', 'allow_once', false],
    allow_session: ['本次任务允许', 'allow_session', false],
    allow_always: ['始终允许', 'allow_always', false], allow_always_scoped: ['始终允许', 'allow_always', false],
    deny: ['拒绝', 'deny', true], deny_always: ['始终拒绝', 'deny_always', true] };
  const [label, decision, destructive] = table[clean] || [String(raw).trim(), clean, clean.includes('deny')];
  return { label, decision, destructive };
}
function buildApproval(item, approvalId) {
  const display = item.display || {};
  const title = [display.title, display.heading, display.label, item.title]
    .find(v => typeof v === 'string' && v.trim())?.trim();
  const desc = [display.summary, display.description, display.subtitle, display.body,
    item.summary, item.description, item.reason, item.message, item.prompt, item.command,
    item.destination, item.url, item.domain, item.connector_slug, item.tool_name]
    .find(v => typeof v === 'string' && v.trim())?.trim();
  const summary = title && desc && title !== desc ? `${title}：${desc}` : (title || desc || 'Muse 请求授权确认');
  let options = [], resolvedScope = null;
  const rawOpts = item.decision_options || item.server_presentation?.decision_options ||
    item.allowed_decisions || item.available_decisions || item.actions;
  if (Array.isArray(rawOpts)) {
    for (const opt of rawOpts) {
      const kind = typeof opt === 'string' ? opt
        : [opt?.kind, opt?.decision, opt?.value, opt?.id].find(v => typeof v === 'string' && v.trim());
      if (!kind) continue;
      const low = kind.trim().toLowerCase();
      if (low.includes('allow') && low.includes('always') && !resolvedScope)
        resolvedScope = typeof opt?.label?.scope === 'string' ? opt.label.scope.trim() || null : null;
      options.push(mapDecisionOption(kind));
    }
  }
  if (!options.length) options = [mapDecisionOption('allow_once'), mapDecisionOption('deny')];
  const allowAlwaysScope = resolvedScope ||
    [item.always_scope, item.allow_always_scope].find(v => typeof v === 'string' && v.trim())?.trim() ||
    ((item.space_reader_grant_eligible === true || item.connector_slug) ? 'entity' : 'destination_domain');
  const messageRevision = Number.isInteger(item.message_revision) ? item.message_revision
    : Number.isInteger(item.expected_message_revision) ? item.expected_message_revision : null;
  const hints = ['approval_type', 'tool_name', 'action_type']
    .map(k => item[k]).filter(v => typeof v === 'string' && v.trim());
  if (item.credential_selection_required === true || item.credentialSelectionRequired === true) hints.push('credential_selection_required');
  if (item.requires_vault_preapproval === true || item.vault_preapproval) hints.push('vault_preapproval');
  if (item.connector_slug || item.connector) hints.push(item.connector_slug || item.connector);
  const sidOf = o => o && ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'root_session_id', 'parent_session_id']
    .map(k => o[k]).find(v => typeof v === 'string' && v.trim())?.trim();
  return { approvalId, summary, options, messageRevision, allowAlwaysScope,
    displayHint: hints.length ? hints.join(' | ') : null,
    sessionId: sidOf(item) || sidOf(item.metadata) || sidOf(item.context) || sidOf(item.source) || sidOf(item.payload) || null };
}
function parseApprovals(val) {
  const arr = approvalsArray(val) || approvalsArray(val?.data) || approvalsArray(val?.result) ||
    approvalsArray(val?.result?.data);
  if (!arr) return [];
  const out = [];
  for (const rawItem of arr) {
    const item = rawItem?.approval && typeof rawItem.approval === 'object' ? rawItem.approval : rawItem;
    if (!item || typeof item !== 'object') continue;
    const st = String(item.status || rawItem.status || 'pending').trim().toLowerCase();
    if (st && TERMINAL_APPROVAL.has(st)) continue;
    const aid = [item.approval_id, item.approvalId, item.id, item.request_id,
      rawItem.approval_id, rawItem.approvalId, rawItem.id]
      .find(v => typeof v === 'string' && v.trim())?.trim();
    if (aid) out.push(buildApproval(item, aid));
  }
  return out;
}
function extractEmbeddedApproval(ev) {
  const payload = ev?.payload && typeof ev.payload === 'object' ? ev.payload : {};
  const candidates = [];
  if (Object.keys(payload).length) {
    candidates.push(payload);
    for (const k of ['approval', 'pending_approval', 'permission', 'request'])
      if (payload[k] && typeof payload[k] === 'object') candidates.push(payload[k]);
    for (const k of ['approvals', 'pending_approvals', 'actions'])
      if (Array.isArray(payload[k])) candidates.push(...payload[k].filter(x => x && typeof x === 'object'));
  }
  if (ev && typeof ev === 'object') {
    candidates.push(ev);
    if (ev.approval && typeof ev.approval === 'object') candidates.push(ev.approval);
  }
  for (const cand of candidates) {
    const st = String(cand.status || '').trim().toLowerCase();
    if (st && TERMINAL_APPROVAL.has(st)) continue;
    const aid = [cand.approval_id, cand.approvalId].find(v => typeof v === 'string' && v.trim())?.trim();
    if (aid) return buildApproval(cand, aid);
  }
  return null;
}
async function fetchApprovals(conn) {
  try {
    const { status, json } = await conn.unary(SERVICE_SENTINEL, 'GET', '/approvals', null, 8000);
    if (status < 200 || status >= 300) return [];
    return parseApprovals(json);
  } catch { return []; }
}
async function decideWire(conn, approvalId, wireDecision, messageRevision, allowAlwaysScope, timeoutMs = 15000) {
  const aid = String(approvalId || '').trim();
  if (!aid || /[\/?#\\]/.test(aid) || aid.includes('..')) throw new Error('Muse 审批 ID 格式无效');
  const decision = String(wireDecision).trim().toLowerCase();
  const body = { approval_id: aid, decision, notification_channel: 'ui' };
  if (decision === 'allow_always' || decision === 'deny_always') {
    const scope = String(allowAlwaysScope || '').trim() || 'destination_domain';
    body.always_scope = scope;
    if (decision === 'allow_always') body.allow_always_scope = scope;
  }
  if (Number.isInteger(messageRevision)) body.expected_message_revision = messageRevision;
  return conn.unary(SERVICE_SENTINEL, 'POST', `/approvals/${aid}/decide`, body, timeoutMs);
}
const APPROVAL_DECISIONS = {
  allow_once: 'allow_once', allow: 'allow_once', approve: 'allow_once',
  approve_once: 'allow_once', allow_this_time: 'allow_once',
  allow_session: 'allow_session',
  allow_always: 'allow_always', allow_always_scoped: 'allow_always',
  deny: 'deny', reject: 'deny', decline: 'deny', cancel: 'deny',
  deny_always: 'deny_always',
};
async function decideApproval(conn, approvalId, rawDecision, messageRevision, allowAlwaysScope) {
  // Whitelist: an unknown decision must NEVER silently downgrade to
  // allow_once (that would grant something the user never chose).
  const requested = String(rawDecision ?? '').trim().toLowerCase();
  const decision = APPROVAL_DECISIONS[requested];
  if (!decision) throw new Error('审批决定不对：' + (requested || '(空)'));
  let actual = decision;
  let res = await decideWire(conn, approvalId, decision, messageRevision, allowAlwaysScope);
  if (res.status === 409) {
    const fresh = (await fetchApprovals(conn)).find(p => p.approvalId === approvalId);
    if (!fresh) return { outcome: 'already-resolved', status: 409, decision, requestedDecision: decision };
    res = await decideWire(conn, approvalId, decision, fresh.messageRevision, fresh.allowAlwaysScope);
    if ([400, 409, 422].includes(res.status))
      res = await decideWire(conn, approvalId, decision, null, allowAlwaysScope);
  }
  const negative = decision.startsWith('deny');
  if ([400, 422].includes(res.status) && !negative) {
    // Server rejected the requested scope: fall back to a narrower
    // allow, and SAY SO in the result (downgraded marker).
    if (decision !== 'allow_once') {
      actual = 'allow_once';
      res = await decideWire(conn, approvalId, 'allow_once', messageRevision, null);
      if ([400, 409, 422].includes(res.status)) res = await decideWire(conn, approvalId, 'allow_once', null, null);
    }
    if ([400, 422].includes(res.status)) {
      actual = 'allow';
      res = await decideWire(conn, approvalId, 'allow', null, null);
    }
  }
  if (res.status >= 200 && res.status < 300)
    return { outcome: 'resolved', status: res.status, decision: actual,
      requestedDecision: decision, downgraded: actual !== decision };
  if (res.status === 401 || res.status === 403) throw new NeedsAuth('Muse 登录已过期');
  if (res.status === 404 || res.status === 410)
    return { outcome: 'already-resolved', status: res.status, decision: actual,
      requestedDecision: decision, downgraded: actual !== decision };
  throw new Error('审批提交失败 HTTP ' + res.status);
}
// Media from the just-finished turn only: trailing assistant entries
// after the last user message. Scanning all 30 history messages used
// to re-emit old images onto the current bubble (triplication), and
// the key format must match live dedupKeys (daemon:/url:/data:) or
// the same image slips past the seen set.
function historyExtrasMedia(msgs, seenMediaKeys) {
  const list = msgs || [];
  let lastUser = -1;
  list.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
  const turn = lastUser >= 0 ? list.slice(lastUser + 1).filter(m => m.role !== 'user')
    : list.filter(m => m.role !== 'user').slice(-1);
  const userMedia = list.filter(m => m.role === 'user')
    .flatMap(m => m.media || []);
  const userMediaKeys = new Set(userMedia.map(mediaKeyOf).filter(Boolean));
  const userPrints = new Set(userMedia.map(mediaFingerprint).filter(Boolean));
  const out = [];
  for (const m of turn) for (const c of m.media || []) {
    if (userMediaKeys.has(mediaKeyOf(c))) continue; // 老公附件回声，不是姐妹的图
    if (mediaFingerprint(c) && userPrints.has(mediaFingerprint(c))) continue;
    const key = c.key || (c.source.type === 'daemon' ? 'daemon:' + c.source.path
      : c.source.type === 'data' ? media.dataDedupKey(c.source.url)
      : 'url:' + c.source.url);
    if (!seenMediaKeys.has(key)) { seenMediaKeys.add(key); out.push(c); }
  }
  return out;
}
function emitHistoryApprovals(conn, seenApprovalIds, onApproval) {
  // Approvals only, fire-and-forget is fine (own polling backs it up).
  // Media must NOT go through here: it raced SSE close and was lost;
  // sendChat now emits turn media synchronously before returning.
  if (!onApproval) return;
  (async () => {
    for (const a of await fetchApprovals(conn))
      if (!seenApprovalIds.has(a.approvalId)) { seenApprovalIds.add(a.approvalId); onApproval(a); }
  })().catch(() => {});
}


// ---- sister avatars: muse.ai homepage RSC carries account-switcher data
// with museProfile {name, profilePictureUrl} for every signed-in account
// (verified live 2026-12-25). Returns {name: url}; URLs are signed CDN
// links — callers must download server-side and never expose them.
function parseMuseProfiles(html) {
  const un = String(html || '')
    .replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/\\"/g, '"');
  const out = {};
  const re = /"museProfile"\s*:\s*\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"profilePictureUrl"\s*:\s*"(https:[^"]+)"/g;
  for (const m of un.matchAll(re)) out[m[1]] = m[2];
  return out;
}
async function fetchMuseProfiles(cookie) {
  const res = await museFetch(cookie, '/', { method: 'GET', headers: { accept: 'text/html' }, timeout: 20000 });
  if (!res.ok) throw new Fallback('头像资料拉取失败 HTTP ' + res.status);
  return parseMuseProfiles(await res.text());
}

module.exports = { coalesceHistorySegments, isToolTitleText, stripToolTitleLines, dedupeRepeatedText, dedupeHistoryMessages, createReplyAccumulator, tryHistoryReply, tryHistoryTurn, findTurnInHistory, turnNeedle, authCheck, parseMuseProfiles, fetchMuseProfiles, fetchQuota, connectNoise, listSessions, mapSessions, startSession, fetchHistory, sendChat,
  uploadAttachments, fetchDaemonFile, fetchHttpMedia, fetchApprovals, decideApproval,
  parseApprovals, extractEmbeddedApproval, extractWidgetOptions, publicCandidate, historyExtrasMedia, NeedsAuth, Fallback,
  MuseConn, isBlockedIp, resolvePublicHost };
