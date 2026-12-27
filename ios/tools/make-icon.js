// 生成 1024×1024 的 App 图标（纯 Node，无第三方依赖）：
// 深梅色 → 樱粉到珊瑚渐变背景 + 五瓣樱花。输出 RGB PNG（无 alpha，符合 App Store 图标要求）。
// 用法：node ios/tools/make-icon.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 1024;

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function smooth(a, b, x) { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); }
function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

function buildPixels() {
  const raw = Buffer.alloc((SIZE * 3 + 1) * SIZE);
  const cx = SIZE * 0.5, cy = SIZE * 0.5;
  const petals = [];
  for (let i = 0; i < 5; i++) {
    const angle = -Math.PI / 2 + i * (Math.PI * 2 / 5);
    petals.push([cx + Math.cos(angle) * 205, cy + Math.sin(angle) * 205, 168]);
  }
  const c1 = [43, 16, 36];        // 深梅
  const c2 = [254, 3, 119];       // 樱粉
  const c3 = [255, 101, 104];     // 珊瑚
  for (let y = 0; y < SIZE; y++) {
    const row = y * (SIZE * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < SIZE; x++) {
      // 斜向渐变背景
      const t = clamp01((x * 0.55 + y * 0.75) / (SIZE * 1.02));
      let col = t < 0.55 ? mix(c1, c2, smooth(0.0, 0.55, t)) : mix(c2, c3, smooth(0.55, 1.0, t));
      // 左上柔光
      const glow = Math.max(0, 1 - Math.hypot(x - SIZE * 0.2, y - SIZE * 0.12) / (SIZE * 0.55));
      col = mix(col, [255, 190, 220], glow * 0.16);

      // 五瓣樱花：每瓣是圆心在周围的圆 + 中心圆
      let d = 1e9;
      for (const p of petals) {
        const dist = Math.hypot(x - p[0], y - p[1]) - p[2];
        if (dist < d) d = dist;
      }
      const centerDist = Math.hypot(x - cx, y - cy) - 82;
      if (centerDist < d) d = centerDist;
      // 花瓣内填充：暖白到浅粉
      const shade = clamp01((x + y) / (SIZE * 2));
      const petalCol = mix([255, 246, 250], [255, 196, 222], shade * 0.75);
      const edge = 1 - smooth(-3, 3, d);
      col = mix(col, petalCol, edge);
      // 花瓣描边柔光
      const rim = smooth(10, 0, Math.abs(d)) * 0.12;
      col = mix(col, [255, 255, 255], rim);
      // 花心：樱粉到珊瑚的小圆
      const coreDist = Math.hypot(x - cx, y - cy) - 56;
      const coreEdge = 1 - smooth(-2.5, 2.5, coreDist);
      const coreCol = mix([254, 3, 119], [255, 150, 110], clamp01((x - cx) / 160 + 0.5));
      col = mix(col, coreCol, coreEdge);

      const o = row + 1 + x * 3;
      raw[o] = Math.round(col[0]); raw[o + 1] = Math.round(col[1]); raw[o + 2] = Math.round(col[2]);
    }
  }
  return raw;
}

function main() {
  const outDir = path.join(__dirname, '..', 'SakuraSisters', 'Assets.xcassets', 'AppIcon.appiconset');
  fs.mkdirSync(outDir, { recursive: true });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(buildPixels(), { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(path.join(outDir, 'AppIcon-1024.png'), png);
  fs.writeFileSync(path.join(outDir, 'Contents.json'), JSON.stringify({
    images: [{ idiom: 'universal', platform: 'ios', size: '1024x1024', filename: 'AppIcon-1024.png' }],
    info: { author: 'xcode', version: 1 }
  }, null, 2) + '\n');
  const ac = path.join(__dirname, '..', 'SakuraSisters', 'Assets.xcassets', 'Contents.json');
  fs.writeFileSync(ac, JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2) + '\n');
  console.log('icon written:', path.join(outDir, 'AppIcon-1024.png'), png.length, 'bytes');
}

main();
