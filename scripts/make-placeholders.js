// Generate placeholder avatar/icon PNGs (zero-dep) so a clean clone can
// run the smoke test before real production assets are synced.
// Real avatars/icons replace these on first production sync; generated
// files are gitignored and never committed.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, bg, fg) {
  const raw = Buffer.alloc(size * (1 + size * 3));
  const cx = size / 2, cy = size / 2, r = size * 0.3;
  const petals = [0, 1, 2].map(i => {
    const a = -Math.PI / 2 + i * 2 * Math.PI / 3;
    return [cx + r * 0.55 * Math.cos(a), cy + r * 0.55 * Math.sin(a)];
  });
  for (let y = 0; y < size; y++) {
    let o = y * (1 + size * 3);
    raw[o++] = 0;
    for (let x = 0; x < size; x++) {
      let [rr, gg, bb] = bg;
      if (petals.some(([px, py]) => (x - px) ** 2 + (y - py) ** 2 < (r * 0.62) ** 2)) [rr, gg, bb] = fg;
      if ((x - cx) ** 2 + (y - cy) ** 2 < (r * 0.28) ** 2) [rr, gg, bb] = [255, 244, 214];
      raw[o++] = rr; raw[o++] = gg; raw[o++] = bb;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const pub = path.join(__dirname, '..', 'public');
const cream = [255, 248, 240], pink = [246, 183, 201];
const files = [
  ['icon-192.png', 192, cream, pink],
  ['icon-512.png', 512, cream, pink],
  ['icon-maskable-512.png', 512, cream, pink],
  ['apple-touch-icon.png', 180, cream, pink],
  ['avatars/takagi.jpg', 512, [238, 240, 248], [192, 200, 225]],
  ['avatars/moli.jpg', 512, [240, 238, 244], [70, 64, 92]],
  ['avatars/xiaolin.jpg', 512, [238, 244, 252], [90, 130, 200]],
  ['avatars/lingshuang.jpg', 512, [236, 240, 248], [110, 140, 190]],
  ['avatars/mingyue.jpg', 512, [232, 244, 252], [70, 160, 210]],
  ['avatars/group.jpg', 512, cream, pink],
];
// 五姐妹内置表情包占位（真图生产同步，gitignored 不提交二进制）
for (const sis of ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'])
  for (let i = 1; i <= 8; i++)
    files.push([`stickers/${sis}/${i}.webp`, 480, cream, pink]);
// 1x1 粉色 WebP（真 WebP 编码，占位图浏览器能正常显示）
const WEBP_1PX = Buffer.from(
  'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
for (const [rel, size, bg, fg] of files) {
  const out = path.join(pub, rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (!fs.existsSync(out))
    fs.writeFileSync(out, rel.endsWith('.webp') ? WEBP_1PX : png(size, bg, fg));
}
console.log('placeholder assets ready');
