// 自定义表情包（微信式）：老公上传的图片/GIF 表情，服务端持久化在
// data/stickers/（文件 + stickers.json 索引），登录门禁同 /api/。
// 收藏引用存 prefs stickers {imageId,label} 跨设备同步；发送走
// [Sakura表情包] img:<uuid> 标记，姐妹能看懂。大小/类型/总量都设上限，
// 类型按文件头嗅探，不信客户端声明的 mime。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWrite } = require('./storage');

const MAX_STICKER_BYTES = 5 * 1024 * 1024;      // 单个 ≤5MB（GIF 够用）
const MAX_STICKER_TOTAL = 50 * 1024 * 1024;     // 总量 ≤50MB
const MAX_STICKERS = 200;
const ID_RE = /^[0-9a-f-]{36}$/;

function sniffImageMime(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP')
    return 'image/webp';
  if (b.subarray(0, 6).toString().startsWith('GIF8')) return 'image/gif';
  return null;
}

class StickerStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'stickers');
    this.indexFile = path.join(dataDir, 'stickers.json');
    this.items = {}; // id -> {label,mime,size,createdAt}
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        for (const [id, m] of Object.entries(parsed))
          if (ID_RE.test(id) && m && typeof m === 'object' &&
              fs.existsSync(path.join(this.dir, id)))
            this.items[id] = { label: String(m.label || '').slice(0, 30),
              mime: String(m.mime || 'image/png'),
              size: Math.max(0, Math.floor(Number(m.size)) || 0),
              createdAt: Number(m.createdAt) || 0 };
    } catch { /* 没有索引/坏了就从空开始，文件不删（可人工找回） */ }
  }
  save() {
    fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
    atomicWrite(this.indexFile, JSON.stringify(this.items, null, 2), true);
  }
  list() {
    return Object.entries(this.items)
      .map(([id, m]) => ({ id, ...m }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  totalBytes() {
    return Object.values(this.items).reduce((n, m) => n + (m.size || 0), 0);
  }
  // 校验失败抛带 status 的友好中文错误（原始报错不外抛由上层保证）。
  add(bytes, label) {
    const mime = sniffImageMime(bytes);
    if (!mime)
      throw Object.assign(new Error('请选择 JPG、PNG、GIF 或 WebP 图片做表情'),
        { status: 400, code: 'STICKER_BAD_TYPE' });
    if (bytes.length > MAX_STICKER_BYTES)
      throw Object.assign(new Error('表情图片太大了，换个 5MB 以内的'),
        { status: 413, code: 'STICKER_TOO_BIG' });
    if (Object.keys(this.items).length >= MAX_STICKERS)
      throw Object.assign(new Error('自定义表情已经 200 个啦，先删几个再加'),
        { status: 409, code: 'STICKER_FULL' });
    if (this.totalBytes() + bytes.length > MAX_STICKER_TOTAL)
      throw Object.assign(new Error('自定义表情总容量满啦，先删几个再加'),
        { status: 413, code: 'STICKER_QUOTA' });
    const id = crypto.randomUUID();
    fs.mkdirSync(this.dir, { recursive: true });
    atomicWrite(path.join(this.dir, id), bytes);
    try { fs.chmodSync(path.join(this.dir, id), 0o600); } catch {}
    this.items[id] = { label: String(label || '').trim().slice(0, 30),
      mime, size: bytes.length, createdAt: Date.now() };
    this.save();
    return { id, ...this.items[id] };
  }
  get(id) {
    if (!ID_RE.test(String(id || '')) || !this.items[id]) return null;
    const file = path.join(this.dir, id);
    if (!fs.existsSync(file)) return null;
    return { ...this.items[id], id, file };
  }
  remove(id) {
    if (!ID_RE.test(String(id || '')) || !this.items[id]) return false;
    fs.rmSync(path.join(this.dir, id), { force: true });
    delete this.items[id];
    this.save();
    return true;
  }
}

module.exports = { StickerStore, sniffImageMime,
  MAX_STICKER_BYTES, MAX_STICKER_TOTAL, MAX_STICKERS };
