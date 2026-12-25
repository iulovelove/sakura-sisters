// Media classification / candidate extraction, ported in spirit from
// Diehao protocol_muse.rs + protocol_client.rs (Apache-2.0).
const crypto = require('crypto');

const FS_CHUNK_BYTES = 262144;
const INLINE_SINGLE_IMAGE_MAX = 2 * 1024 * 1024;
const INLINE_TOTAL_IMAGE_MAX = 3 * 1024 * 1024;
const SINGLE_WRITE_FALLBACK_MAX = 8 * 1024 * 1024;

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4',
  aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus', weba: 'audio/webm',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
  csv: 'text/csv', zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
// 'Text/Plain; Charset=UTF-8' -> 'text/plain'; garbage -> null.
function normalizeMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m) ? m : null;
}
function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }
function dataDedupKey(dataUrl) {
  return 'data:' + crypto.createHash('sha256').update(String(dataUrl)).digest('hex').slice(0, 32);
}
function extOf(nameOrPath) {
  const clean = String(nameOrPath || '').split(/[?#]/)[0];
  const base = clean.split('/').pop() || '';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}
function inferMime(nameOrPath) { return MIME_BY_EXT[extOf(nameOrPath)] || null; }

function classifyMediaKind(url, mime, name) {
  const m = normalizeMime(mime) || '';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || /pdf|json|xml|yaml|csv|word|document|spreadsheet|excel|presentation|powerpoint|msword/.test(m)) return 'document';
  const u = String(url || '').trim().toLowerCase();
  if (u.startsWith('data:image/')) return 'image';
  if (u.startsWith('data:video/')) return 'video';
  if (u.startsWith('data:audio/')) return 'audio';
  if (u.startsWith('data:text/') || u.startsWith('data:application/pdf')) return 'document';
  for (const cand of [name, url]) {
    const e = extOf(cand);
    if (!e) continue;
    const im = MIME_BY_EXT[e];
    if (im?.startsWith('image/')) return 'image';
    if (im?.startsWith('video/')) return 'video';
    if (im?.startsWith('audio/')) return 'audio';
    if (['txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'json', 'xml', 'yaml', 'yml', 'log', 'html', 'zip'].includes(e)) return 'document';
  }
  if (/mime_type=video|\/video\/tos\/|bytevod|douyinvod|vlabvod|flow-vod/.test(u)) return 'video';
  if (/mime_type=image|imagex|byteimg|image_skill/.test(u)) return 'image';
  if (/mime_type=audio/.test(u)) return 'audio';
  return 'file';
}

function detectMimeFromMagic(b) {
  if (!b || !b.length) return null;
  const starts = (arr, off = 0) => arr.every((v, i) => b[off + i] === v);
  const ascii = (s, off = 0) => starts([...s].map(c => c.charCodeAt(0)), off);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (b.length >= 12 && ascii('RIFF') && ascii('WEBP', 8)) return 'image/webp';
  if (ascii('GIF87a') || ascii('GIF89a')) return 'image/gif';
  if (b.length >= 12 && ascii('ftyp', 4)) return 'video/mp4';
  if (starts([0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (ascii('ID3') || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (b.length >= 12 && ascii('RIFF') && ascii('WAVE', 8)) return 'audio/wav';
  if (ascii('OggS')) return 'audio/ogg';
  if (ascii('%PDF-')) return 'application/pdf';
  return null;
}

function normalizeDaemonRelPath(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\\') || trimmed.includes('\0')) return null;
  let p;
  if (/^https?:\/\//.test(trimmed)) { try { p = new URL(trimmed).pathname; } catch { return null; } }
  else if (trimmed.startsWith('sandbox://')) p = trimmed.slice(10).split(/[?#]/)[0];
  else p = trimmed.split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch {}
  for (const marker of ['/fs/raw/', 'fs/raw/', '/media/raw/', 'media/raw/']) {
    const pos = p.indexOf(marker);
    if (pos >= 0) { p = p.slice(pos + marker.length); break; }
  }
  if (p.startsWith('/home/hatch/workspace/')) p = 'workspace/' + p.slice(22);
  else if (p.startsWith('/home/hatch/')) p = 'workspace/' + p.slice(12).replace(/^\/+/, '');
  let rel = p.replace(/^\/+/, '');
  if (!rel) return null;
  // Force the workspace/ prefix and refuse dot segments (.ssh/.env/…):
  // a daemon path must never escape the workspace tree.
  if (rel === 'workspace') return null;
  if (!rel.startsWith('workspace/')) rel = 'workspace/' + rel;
  if (rel.split('/').some(s => !s || s.startsWith('.'))) return null;
  return rel;
}
const isDaemonRef = raw => {
  const s = String(raw || '');
  return s.startsWith('sandbox://') || s.includes('/fs/raw/') || s.includes('/media/raw/') ||
    s.startsWith('/home/hatch/') || s.startsWith('workspace/') || (s.startsWith('/') && !s.startsWith('//'));
};
const isUserUploadedPath = p => {
  const check = s => String(s).trim().replace(/^\/+/, '').toLowerCase().startsWith('workspace/user/files/');
  if (check(p)) return true;
  const n = normalizeDaemonRelPath(p);
  return !!n && check(n);
};

function buildUploadRelPath(filename, idx) {
  const clean = String(filename || 'file').trim() || 'file';
  const pos = clean.lastIndexOf('.');
  const stem = pos > 0 ? clean.slice(0, pos) : clean;
  const ext = pos > 0 ? clean.slice(pos) : '';
  const safeStem = stem.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'file';
  const safeExt = ext.replace(/[^A-Za-z0-9.]/g, '').slice(0, 16);
  const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 6);
  return `workspace/user/files/${safeStem}_${idx}_${tag}${safeExt}`;
}
function chunkPlan(totalBytes, chunkBytes = FS_CHUNK_BYTES) {
  if (totalBytes <= 0) return [{ index: 0, offset: 0, length: 0, overwrite: true, append: false }];
  const out = [];
  for (let offset = 0, i = 0; offset < totalBytes; offset += chunkBytes, i++)
    out.push({ index: i, offset, length: Math.min(chunkBytes, totalBytes - offset), overwrite: i === 0, append: i > 0 });
  return out;
}

// Extract payload bytes from daemon /fs/raw or /fs/read response (Diehao logic).
function extractDaemonPayload(bytes, maxBytes) {
  if (!bytes?.length) return null;
  if (bytes[0] === 0x7b) { // {
    try {
      const val = JSON.parse(bytes.toString());
      const inner = val.result && typeof val.result === 'object' ? val.result : val;
      const mimeOpt = normalizeMime(inner.mime_type || inner.content_type || val.mime_type || val.content_type);
      const encoding = String(inner.encoding || val.encoding || '').trim().toLowerCase();
      const b64 = inner.data_base64 || inner.content_base64 || val.data_base64 || val.content_base64;
      if (typeof b64 === 'string' && b64.trim()) {
        const pure = b64.trim().replace(/^data:[^,]*,/, '');
        const decoded = Buffer.from(pure, 'base64');
        if (decoded.length && decoded.length <= maxBytes)
          return { bytes: decoded, mime: detectMimeFromMagic(decoded) || mimeOpt };
      }
      const rawText = inner.content ?? inner.data ?? val.content ?? val.data;
      if (typeof rawText === 'string' && rawText) {
        const isB64 = encoding === 'base64';
        const isText = ['utf8', 'utf-8', 'text'].includes(encoding);
        const looksText = /[<{\s]/.test(rawText) || rawText.includes('\n');
        if (isText || (!isB64 && looksText)) {
          const rb = Buffer.from(rawText);
          return rb.length <= maxBytes ? { bytes: rb, mime: mimeOpt } : null;
        }
        const decoded = Buffer.from(rawText.trim().replace(/^data:[^,]*,/, ''), 'base64');
        if (decoded.length && decoded.length <= maxBytes)
          return { bytes: decoded, mime: detectMimeFromMagic(decoded) || mimeOpt };
        if (!isB64 && rawText.length <= maxBytes) return { bytes: Buffer.from(rawText), mime: mimeOpt };
      }
    } catch {}
  }
  if (bytes.length <= maxBytes) return { bytes, mime: detectMimeFromMagic(bytes) };
  return null;
}

// ---- candidate collection ----
function pushCand(out, seen, cand) {
  const idx = seen.get(cand.dedupKey);
  if (idx !== undefined) {
    const ex = out[idx];
    ex.fallbackUrl ??= cand.fallbackUrl; ex.mime ??= cand.mime; ex.name ??= cand.name;
    ex.size ??= cand.size;
    if (ex.kind === 'file' && cand.kind !== 'file') ex.kind = cand.kind;
    return;
  }
  seen.set(cand.dedupKey, out.length); out.push(cand);
}
function pushDaemon(out, seen, rawPath, hintType, hintMime, hintName, fallbackUrl, size) {
  const rel = normalizeDaemonRelPath(rawPath);
  if (!rel) return;
  const mime = normalizeMime(hintMime) || inferMime(rel);
  let kind = classifyMediaKind(rel, mime, hintName);
  if (kind === 'file') {
    const h = String(hintType || '').toLowerCase();
    if (h === 'image' || h === 'media') kind = 'image';
    else if (h === 'video') kind = 'video';
    else if (h === 'audio') kind = 'audio';
  }
  pushCand(out, seen, { dedupKey: 'daemon:' + rel, kind, mime: mime || null,
    name: hintName || rel.split('/').pop(), size: Number.isFinite(size) && size > 0 ? size : null,
    source: { type: 'daemon', path: rel }, fallbackUrl: fallbackUrl || null });
}
function pushHttp(out, seen, url, kind, mime, name, size) {
  pushCand(out, seen, { dedupKey: 'url:' + url, kind, mime: normalizeMime(mime),
    name: name || safeDecode(url.split(/[?#]/)[0].split('/').pop() || 'file'),
    size: Number.isFinite(size) && size > 0 ? size : null,
    source: { type: 'http', url }, fallbackUrl: null });
}
const str = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
function parseMaybeJson(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string' && /^[\[{]/.test(v.trim())) { try { return JSON.parse(v); } catch {} }
  return null;
}
function variantsOf(map) {
  const pick = obj => {
    const parsed = parseMaybeJson(obj);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.media) { const inner = pick(parsed.media); if (inner?.url) return inner; }
    const mime = str(parsed.mime_type) || str(parsed.media_type) || str(parsed.content_type) || str(parsed.mimeType);
    const url = parsed.variants && (str(parsed.variants.original) || str(parsed.variants.thumbnail));
    return { url: url && /^https?:\/\//.test(url) ? url : null, mime, path: str(parsed.path) };
  };
  if (map.variants) {
    const url = str(map.variants.original) || str(map.variants.thumbnail);
    if (url && /^https?:\/\//.test(url)) return { url, mime: null, path: null };
  }
  for (const k of ['media', 'metadata']) if (map[k]) { const r = pick(map[k]); if (r?.url) return r; }
  return { url: null, mime: null, path: null };
}

function collectFromText(text, out, seen) {
  if (!text) return;
  // markdown links/images to daemon refs
  for (const m of String(text).matchAll(/(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const [, bang, label, targetRaw] = m;
    const target = targetRaw.replace(/^<|>$/g, '');
    if (!isDaemonRef(target)) continue;
    const inferred = classifyMediaKind(target, null, label || null);
    if (bang || target.includes('/fs/raw/') || target.includes('/media/raw/') || target.startsWith('sandbox://') ||
        inferred !== 'file' || MIME_BY_EXT[extOf(target)])
      pushDaemon(out, seen, target, bang && inferred === 'file' ? 'image' : null, null, label || null);
  }
  // bracket tags [image: mime path] / [file: mime path] / [hex16.png]
  for (const m of String(text).matchAll(/\[([^\]\n]+)\](?!\()/g)) {
    const inner = m[1].trim();
    const tag = /^(image|video|audio|file):\s*(\S+)\s+(\S+)$/i.exec(inner);
    if (tag) {
      const [, kindRaw, mime, p] = tag;
      const kind = kindRaw.toLowerCase() === 'file' ? classifyMediaKind(p, mime) : kindRaw.toLowerCase();
      if (/^https?:\/\//.test(p)) pushHttp(out, seen, p, kind, mime);
      else pushDaemon(out, seen, p, kind, mime);
      continue;
    }
    const base = inner.split('/').pop();
    const dot = base.lastIndexOf('.');
    if (dot > 0) {
      const stem = base.slice(0, dot), ext = base.slice(dot + 1).toLowerCase();
      if (stem.length >= 16 && /^[0-9a-f]+$/i.test(stem) &&
          ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'avif', 'svg', 'mp4', 'mov', 'webm', 'm4v', 'mp3', 'wav', 'm4a', 'ogg', 'pdf', 'docx', 'xlsx', 'pptx', 'txt', 'zip', 'md', 'csv'].includes(ext))
        pushDaemon(out, seen, inner, null, inferMime(inner), `${stem.slice(0, 8)}.${ext}`);
    }
  }
  // plain daemon paths in prose
  for (const tok of String(text).split(/[\s`"'()<>\[\],;]+/)) {
    if (tok.length < 8) continue;
    if (!/^(workspace\/|\/workspace\/|\/home\/hatch\/|sandbox:\/\/|\/fs\/raw\/|\/media\/raw\/)/.test(tok)) continue;
    if (!['mp4', 'mov', 'webm', 'm4v', 'mkv', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'svg', 'mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac', 'opus', 'pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'txt', 'md', 'csv', 'json', 'zip'].includes(extOf(tok))) continue;
    if (isUserUploadedPath(tok)) continue;
    pushDaemon(out, seen, tok);
  }
}

const CHILD_KEYS = ['payload', 'content', 'messages', 'chat_events', 'events', 'resources', 'attachments',
  'files', 'media', 'variants', 'widgets', 'placeholders', 'transcript', 'items', 'images', 'videos',
  'video', 'audios', 'audio', 'artifacts', 'tool_result', 'tool_call', 'tool_calls', 'result', 'output',
  'part', 'parts', 'block', 'blocks', 'elements', 'entries', 'attachment', 'file', 'image', 'data',
  'message', 'delta', 'metadata', 'shown_items', 'shown_item', 'resource'];

function collectRecursive(node, depth, out, seen) {
  if (depth > 16 || out.length >= 32 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) collectRecursive(item, depth + 1, out, seen); return; }
  const role = str(node.role) || str(node.sender);
  if (role && role.toLowerCase() === 'user') return;
  const ptype = (str(node.type) || str(node.kind) || '').toLowerCase();
  const variant = variantsOf(node);
  const mime = normalizeMime(str(node.mime_type) || str(node.media_type) || str(node.content_type) || str(node.mimeType) || variant.mime);
  const sizeRaw = [node.size, node.file_size, node.byte_size, node.content_length, node.bytes]
    .find(v => Number.isFinite(Number(v)) && Number(v) > 0);
  const candSize = sizeRaw !== undefined ? Number(sizeRaw) : null;
  const name = str(node.filename) || str(node.file_name) || str(node.name) || str(node.title) || str(node.alt) || str(node.label);

  if (ptype === 'tool_call' && node.result?.metadata) {
    const meta = parseMaybeJson(node.result.metadata) || node.result.metadata;
    const ftype = str(meta.file_type);
    if (Array.isArray(meta.file_paths)) for (const p of meta.file_paths) if (str(p)) pushDaemon(out, seen, p, ftype);
    const walkOut = (v, d) => {
      if (d > 3) return;
      const o = parseMaybeJson(v);
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o.media_paths)) for (const p of o.media_paths) if (str(p)) pushDaemon(out, seen, p, str(o.media_type) || 'image');
      for (const k of ['output', 'stdout']) if (o[k]) walkOut(o[k], d + 1);
    };
    walkOut(meta.output, 0);
  }
  if (ptype === 'text' && typeof node.text === 'string') collectFromText(node.text, out, seen);

  let rawB64 = str(node.data_base64) || str(node.b64_json) || str(node.base64);
  if (!rawB64 && (['image', 'base64', 'video', 'audio'].includes(ptype) || /^(image|video|audio)\//.test(mime || '')))
    rawB64 = str(node.data);
  if (!rawB64 && node.source && String(node.source.type || '').toLowerCase() === 'base64') rawB64 = str(node.source.data);
  const sourceMime = node.source && (str(node.source.media_type) || str(node.source.mime_type));
  const effMime = mime || sourceMime;

  const urlField = str(node.url) || str(node.source?.url) ||
    (typeof node.image_url === 'string' ? str(node.image_url) : str(node.image_url?.url)) ||
    str(node.data_url) || str(node.href) || str(node.src) || str(node.uri) ||
    str(node.file_url) || str(node.download_url) || str(node.media_url) || str(node.video_url);
  const pathField = str(node.path) || str(node.source?.path) || str(node.file_path) || str(node.fs_path) || str(node.local_path) ||
    str(node.relative_path) || str(node.image_path) || str(node.media_path) || str(node.video_path) ||
    str(node.output_path) || variant.path;

  let handled = false;
  if (rawB64) {
    const dataUrl = rawB64.startsWith('data:') ? rawB64
      : `data:${effMime || inferMime(name) || 'image/png'};base64,${rawB64}`;
    pushCand(out, seen, { dedupKey: dataDedupKey(dataUrl),
      kind: classifyMediaKind(dataUrl, effMime, name), mime: normalizeMime(effMime), name, size: candSize,
      source: { type: 'data', url: dataUrl }, fallbackUrl: variant.url });
    handled = true;
  }
  if (!handled && urlField) {
    if (urlField.startsWith('data:')) {
      pushCand(out, seen, { dedupKey: dataDedupKey(urlField),
        kind: classifyMediaKind(urlField, effMime, name), mime: normalizeMime(effMime), name, size: candSize,
        source: { type: 'data', url: urlField }, fallbackUrl: variant.url });
      handled = true;
    } else if (isDaemonRef(urlField)) {
      pushDaemon(out, seen, urlField, ptype, effMime, name, variant.url, candSize); handled = true;
    } else if (/^https?:\/\//.test(urlField)) {
      const inferred = classifyMediaKind(urlField, effMime, name);
      const hasMediaType = ['image', 'image_url', 'video', 'audio', 'file', 'file_ref', 'attachment', 'artifact', 'media'].includes(ptype) || node.image_url;
      const looksDownload = /\/download|download=1|media_grant=/.test(urlField.toLowerCase());
      if (hasMediaType || inferred !== 'file' || looksDownload) {
        let kind = inferred;
        if (kind === 'file' && (ptype.startsWith('image') || node.image_url)) kind = 'image';
        else if (kind === 'file' && ptype === 'video') kind = 'video';
        else if (kind === 'file' && ptype === 'audio') kind = 'audio';
        pushHttp(out, seen, urlField, kind, effMime, name, candSize); handled = true;
      }
    }
  }
  if (!handled && pathField) {
    const inferred = classifyMediaKind(pathField, effMime, name);
    const isRef = ['image', 'video', 'audio', 'file', 'file_ref', 'attachment', 'artifact', 'media'].includes(ptype) ||
      inferred !== 'file' || node.image_path || node.media_path || node.video_path || variant.url;
    if (isRef) { pushDaemon(out, seen, pathField, ptype, effMime, name, variant.url, candSize); handled = true; }
  }
  if (!handled && variant.url) {
    const inferred = classifyMediaKind(variant.url, effMime, name);
    pushHttp(out, seen, variant.url, inferred === 'file' ? (ptype === 'video' ? 'video' : ptype === 'audio' ? 'audio' : 'image') : inferred, effMime, name, candSize);
  }
  for (const key of CHILD_KEYS) {
    if (node[key] === undefined) continue;
    const parsed = parseMaybeJson(node[key]);
    collectRecursive(parsed ?? node[key], depth + 1, out, seen);
  }
}

function collectMediaCandidates(root, { includeUserUploads = false } = {}) {
  const out = [], seen = new Map();
  collectRecursive(root, 0, out, seen);
  // also scan display text fields at top levels
  const scanText = (v, d) => {
    if (d > 4 || !v || typeof v !== 'object') return;
    for (const k of ['display_text', 'content']) if (typeof v[k] === 'string') collectFromText(v[k], out, seen);
    if (v.payload) scanText(v.payload, d + 1);
  };
  scanText(root, 0);
  return includeUserUploads ? out
    : out.filter(c => !(c.source.type === 'daemon' && isUserUploadedPath(c.source.path)));
}

function stripMediaPlaceholders(text) {
  let s = String(text || '');
  s = s.replace(/!\[[^\]]*\]\((sandbox:\/\/[^)]+|\/fs\/raw\/[^)]+|\/media\/raw\/[^)]+|workspace\/[^)]+)\)/g, '');
  s = s.replace(/\[((?:image|video|audio|file):[^\]\n]+)\](?!\()/gi, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

module.exports = {
  FS_CHUNK_BYTES, INLINE_SINGLE_IMAGE_MAX, INLINE_TOTAL_IMAGE_MAX, SINGLE_WRITE_FALLBACK_MAX,
  extOf, inferMime, classifyMediaKind, detectMimeFromMagic, normalizeDaemonRelPath,
  isDaemonRef, isUserUploadedPath, buildUploadRelPath, chunkPlan, extractDaemonPayload,
  collectMediaCandidates, collectFromText, stripMediaPlaceholders, normalizeMime, safeDecode, dataDedupKey,
};
