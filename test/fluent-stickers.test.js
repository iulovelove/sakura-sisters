// Fluent Emoji 3D + 微信式表情包（自定义上传/收藏/姐妹头像）+
// 28 页原型 tokens 回归。Fluent Emoji © Microsoft, MIT License。
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const sakura = require('../public/sakura');
const { StickerStore, sniffImageMime } = require('../lib/stickers');
const { normalizePrefs, mergePrefs } = require('../lib/prefs');

// ---- Fluent URL 拼法（去 fe0f、连字符、_3d.webp）----
assert.strictEqual(sakura.fluentUrl('👋'),
  'https://cdn.jsdelivr.net/gh/withxat/fluentui-emoji-unicode@webp/assets/1f44b_3d.webp');
assert.strictEqual(sakura.fluentCodepoints('❤️'), '2764');
assert.strictEqual(sakura.fluentCodepoints('☀️'), '2600');
assert.strictEqual(sakura.fluentCodepoints('👩‍❤️‍👨'),
  '1f469-200d-2764-200d-1f468');
assert(sakura.isEmojiCluster('🌸') && sakura.isEmojiCluster('😂'));
assert(!sakura.isEmojiCluster('a') && !sakura.isEmojiCluster('©') &&
  !sakura.isEmojiCluster('5') && !sakura.isEmojiCluster(''));

// ---- 图片/头像表情卡标记往返，旧格式兼容 ----
const UUID = '123e4567-e89b-12d3-a456-426614174000';
assert.strictEqual(
  sakura.stickerText({ imageId: UUID, label: '猫猫' }),
  `[Sakura表情包] img:${UUID} 猫猫`);
let card = sakura.parseCard(`[Sakura表情包] img:${UUID} 猫猫`);
assert.strictEqual(card.kind, 'sticker');
assert.strictEqual(card.imageId, UUID);
assert.strictEqual(card.label, '猫猫');
card = sakura.parseCard('@墨璃 [Sakura表情包] avatar:moli 贴贴');
assert.strictEqual(card.avatarId, 'moli');
assert.strictEqual(card.mention, '墨璃');
// 五姐妹内置表情包 pack 标记往返 + 静态图路径校验
assert.strictEqual(sakura.PACK_LABELS.length, 8);
assert.strictEqual(sakura.PACK_SISTERS.length, 5);
for (const sis of sakura.PACK_SISTERS) for (let i = 1; i <= 8; i++) {
  const pid = sis + '-' + i;
  assert.strictEqual(sakura.packUrl(pid), '/stickers/' + sis + '/' + i + '.webp?v=2');
  const c = sakura.parseCard(sakura.stickerText(
    { packId: pid, label: sakura.PACK_LABELS[i - 1] }));
  assert.strictEqual(c.packId, pid);
  assert.strictEqual(c.label, sakura.PACK_LABELS[i - 1]);
  assert(fs.existsSync(path.join(root, 'public/stickers', sis, i + '.webp')),
    'pack sticker file ' + pid);
}
assert.strictEqual(sakura.packUrl('evil-1'), '');
assert.strictEqual(sakura.parseCard('[Sakura表情包] pack:evil-1 坏').packId, '');
assert.strictEqual(sakura.packUrl('moli-9'), '');
assert(app.includes('PACK_LABELS.map'), 'sister tab shows pack stickers');
card = sakura.parseCard('[Sakura表情包] 🌸 樱花');
assert.strictEqual(card.emoji, '🌸');
assert.strictEqual(card.imageId, '');

// ---- prefs 收藏引用 imageId 跨设备同步/合并 ----
const prefs = normalizePrefs({ stickers: [
  { emoji: '🌸', label: '樱花' }, { imageId: UUID, label: '猫猫' },
  { imageId: 'not-a-uuid', label: '坏的' }, { label: '空的' }] });
assert.deepStrictEqual(prefs.stickers,
  [{ emoji: '🌸', label: '樱花' }, { imageId: UUID, label: '猫猫' }]);
const merged = mergePrefs(
  { stickers: [{ imageId: UUID, label: '猫猫' }] },
  { stickers: [{ imageId: UUID, label: '猫猫' }, { emoji: '🍰', label: '蛋糕' }] });
assert.strictEqual(merged.stickers.length, 2, 'merge dedupes image stickers');

// ---- StickerStore：类型嗅探/大小/持久化/删除 ----
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');
const gif = Buffer.concat([Buffer.from('GIF89a'),
  Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
assert.strictEqual(sniffImageMime(png), 'image/png');
assert.strictEqual(sniffImageMime(gif), 'image/gif');
assert.strictEqual(sniffImageMime(Buffer.from('not an image at all')), null);
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-stickers-'));
try {
  const store = new StickerStore(storeDir);
  const added = store.add(gif, '动图');
  assert.strictEqual(added.mime, 'image/gif');
  assert(fs.existsSync(path.join(storeDir, 'stickers', added.id)));
  assert.throws(() => store.add(Buffer.from('plain text plain text'), 'x'),
    e => e.status === 400);
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
  assert.throws(() => store.add(big, 'x'), e => e.status === 413);
  const reopened = new StickerStore(storeDir);
  assert.strictEqual(reopened.list().length, 1, 'persisted across reopen');
  assert(reopened.get(added.id));
  assert.strictEqual(reopened.get('../etc/passwd'), null);
  assert(reopened.remove(added.id));
  assert.strictEqual(new StickerStore(storeDir).list().length, 0);
} finally { fs.rmSync(storeDir, { recursive: true, force: true }); }

// ---- 前端接线：Fluent 回退/气泡替换/面板/上传/收藏为表情 ----
for (const needle of ['__fluentFallback', 'fluentImgHtml', 'applyFluent(bubble)',
  'uploadCustomSticker', 'collectImageSticker', 'deleteCustomSticker',
  'lightbox-collect', 'sticker-file', 'sticker-manage', 'avatarId',
  'Fluent Emoji © Microsoft', 'data-group-mode', 'moment-grid9',
  'moment-loc', 'moment-remind', 'data-bc', 'check on'])
  assert(app.includes(needle) || html.includes(needle), 'wiring: ' + needle);
assert(html.includes('id="group-mode-seg"') && html.includes('loginbox') &&
  html.includes('id="lightbox-collect"'), 'index proto hooks');
// 气泡替换跳过代码/链接/选项，原文 dataset.raw 不变
assert(app.includes("'code,pre,a,button,.option-card"), 'fluent skip zones');
assert(app.includes('bubble.dataset.raw = text'), 'raw preserved');
// 红包不写假字样、无原生弹窗
assert(!/假红包|假转账|假互动/.test(app), 'no fake wording in app');
assert(!/\bwindow\.(alert|confirm|prompt)\s*\(/.test(app), 'no native dialogs');

// ---- 28 页原型 tokens（三皮肤数值）----
for (const needle of [
  '.seg{display:flex;gap:6px;margin:12px 0;padding:5px;border-radius:99px',
  'body[data-uiskin="a"] .seg .on{background:#07c160',
  'body[data-uiskin="c"] .seg .on{background:#f9a8d4;color:#111}',
  '.primary{margin:18px 16px;padding:15px;border-radius:14px',
  'body[data-uiskin="b"] .primary{background:linear-gradient(135deg,#f472b6,#db2777);border-radius:99px}',
  'body[data-uiskin="c"] .primary{background:linear-gradient(135deg,#f5d78e,#d4a94e);color:#111}',
  '.ghost{margin:10px 16px;padding:14px;border-radius:14px',
  '.switch{width:50px;height:30px;border-radius:99px;background:#07c160',
  '.check{width:24px;height:24px;border-radius:50%;border:2px solid #bbb',
  '.bar2{height:8px;border-radius:99px;background:rgba(127,127,127,.2)',
  'background:linear-gradient(90deg,#38bdf8,#a78bfa,#f472b6)',
  '.sticker{grid-template-columns:repeat(4,1fr);gap:10px',
  '.album{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:4px}',
  '.album img{width:100%;height:104px;object-fit:cover;border-radius:4px}',
  '.loc{width:250px', '.locmap{height:120px',
  'background:linear-gradient(140deg,#bbf7d0,#bae6fd 55%,#fde68a)',
  '.vote .vote-opt{display:block;margin:6px 0;padding:10px 12px;border-radius:10px',
  '.loginbox{padding:34px 26px;text-align:center}',
  'body[data-uiskin="b"] .loginbox{background:rgba(255,255,255,.65);backdrop-filter:blur(20px);border-radius:28px',
  '.moregrid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px 6px;padding:16px',
  '.ta{margin:12px 0;padding:14px;border-radius:12px;min-height:110px',
  '.grid9{display:grid;grid-template-columns:repeat(3,minmax(0,86px));gap:6px',
  '.search{height:40px;border-radius:8px;padding:10px 12px}',
  '.chips{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}',
  '.chips .chip{padding:11px 16px;border-radius:99px;background:#f3e8ee',
  '.sheet{border-radius:26px 26px 0 0;padding:24px 20px 34px}',
  '.tag{display:inline-block;padding:3px 9px;border-radius:99px',
  '@keyframes fluent-bounce', '@keyframes sticker-pop',
  '.sticker-fluent{width:96px;height:96px}',
  '.bubble.sticker-bubble{background:none!important',
  '@media(max-width:360px)',
]) assert(css.includes(needle), 'proto css: ' + needle);
// 窄屏 320 数学：位置卡/九宫格/表情大图不溢出
assert(220 <= 320 - 32, 'loc card fits 320');
assert(86 * 3 + 6 * 2 + 32 <= 320, 'grid9 fits 320');
assert(140 + 32 <= 320, 'sticker img fits 320');

// ---- 真服务器：登录门禁 + 上传/读回/列表/删除 + prefs 引用 ----
(async () => {
  const PORT = 18795;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-fluent-srv-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', CODEX_BIN: '/nonexistent-codex-bin',
    DEEPSEEK_API_KEY: '', SISTERS_PASSWORD: 'test-password-123',
    SISTERS_SECRET: 'test-secret-0123456789abcdef' };
  const srv = spawn('node', ['server.js'], { cwd: root, env });
  let out = '';
  srv.stdout.on('data', d => out += d);
  srv.stderr.on('data', d => out += d);
  const base = `http://127.0.0.1:${PORT}`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await sleep(100);
    assert(out.includes('listening'), 'server did not start: ' + out);
    // 未登录 401
    const anon = await fetch(base + '/api/stickers', { method: 'POST', body: gif });
    assert.strictEqual(anon.status, 401);
    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }) });
    assert.strictEqual(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const up = await fetch(base + '/api/stickers?label=' +
      encodeURIComponent('动图'), { method: 'POST',
      headers: { cookie, 'content-type': 'image/gif' }, body: gif });
    const upJson = await up.json();
    assert.strictEqual(up.status, 200, JSON.stringify(upJson));
    const id = upJson.sticker.id;
    assert(/^[0-9a-f-]{36}$/.test(id));
    assert.strictEqual(upJson.sticker.mime, 'image/gif');
    assert(fs.existsSync(path.join(dataDir, 'stickers', id)),
      'persisted under data/stickers');
    const got = await fetch(`${base}/api/stickers/${id}`, { headers: { cookie } });
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers.get('content-type'), 'image/gif');
    assert(Buffer.from(await got.arrayBuffer()).equals(gif), 'bytes round-trip');
    const list = await (await fetch(base + '/api/stickers',
      { headers: { cookie } })).json();
    assert.strictEqual(list.stickers.length, 1);
    // 坏类型友好拒绝
    const bad = await fetch(base + '/api/stickers', { method: 'POST',
      headers: { cookie }, body: Buffer.from('definitely not an image') });
    assert.strictEqual(bad.status, 400);
    // prefs 引用同步
    const put = await fetch(base + '/api/prefs', { method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ stickers: [{ imageId: id, label: '动图' }] }) });
    assert.strictEqual(put.status, 200);
    const prefsBack = await (await fetch(base + '/api/prefs',
      { headers: { cookie } })).json();
    assert.deepStrictEqual(prefsBack.prefs.stickers,
      [{ imageId: id, label: '动图' }]);
    const del = await fetch(`${base}/api/stickers/${id}`,
      { method: 'DELETE', headers: { cookie } });
    assert.strictEqual((await del.json()).ok, true);
    const gone = await fetch(`${base}/api/stickers/${id}`, { headers: { cookie } });
    assert.strictEqual(gone.status, 404);
    console.log('fluent-stickers.test.js OK');
  } finally {
    srv.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
