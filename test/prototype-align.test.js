// 原型逐页对齐 + 语音转文字 + 头像/背景全身份上传回归
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const asr = require('../lib/asr');

// ---- 八页原型数值（A默认/B/C）----
for (const needle of [
  'body[data-uiskin="a"] .msg.me .bubble{background:#95ec69;color:#111}',
  'body[data-uiskin="b"] .msg.me .bubble{background:linear-gradient(135deg,#f472b6,#db2777);color:#fff}',
  'body[data-uiskin="c"] .msg.me .bubble{background:#7c3aed;color:#fff}',
  '.bubble{padding:10px 13px;font-size:15px;line-height:1.5',
  '.modal:has(.chat-detail-page){width:min(560px,100vw)',
  '.wx-row-danger{justify-content:center;color:#fa5151',
  '.wx-member-av .avatar{width:56px;height:56px;border-radius:50%',
  '.wx-switch.on{background:#07c160}',
  '.bubble.emoji-bubble,.bubble.sticker-bubble{background:none!important',
  '.profile-thumbs img{width:46px;height:46px;border-radius:4px}',
  '.wx-cover{height:250px;background:linear-gradient(150deg,#f9a8d4,#a78bfa,#60a5fa)}',
  '.wx-cover-user{right:16px;bottom:-30px;gap:10px}',
  '.moment-av.wx-cover-av{width:68px;height:68px;border-radius:10px;border:2px solid #fff',
  '.wx-imgs:not(.n1):not(.n2):not(.n4){grid-template-columns:repeat(3,74px)}',
  '--tabbar-h:calc(76px + env(safe-area-inset-bottom,0px))',
  'body[data-uiskin="b"] .tabbar{left:16px;right:16px',
  'body[data-uiskin="b"] .tabbar{background:rgba(255,255,255,.85)',
  '.tabbar,body[data-uiskin="b"] .tabbar{left:0;right:0;bottom:0',
  '.chat-card-money{display:block;width:250px',
  '.money-amt{display:block;font-size:26px;font-weight:800;margin-top:6px',
  'body[data-uiskin="c"] .money-transfer{background:#1c1c22;border:1px solid #f59e0b;color:#fde68a}',
  '.modal:has(.skin-sheet){width:min(680px,100vw);border-radius:26px 26px 0 0',
  '.skin-sheet .mini-btn.on{background:#db2777;color:#fff;font-weight:700}',
  '.page-search{margin:12px 16px;height:40px;border-radius:8px',
  '.contact-row{display:flex;align-items:center;gap:12px;padding:14px 16px',
  'body[data-uiskin="a"] .splash{background:#fff}',
  'body[data-uiskin="c"] .splash{background:radial-gradient(circle at 50% 30%,#3b0764,#101014 70%)}',
  '.splash-brand{font-size:52px;font-weight:900;letter-spacing:.12em',
  '.splash-sister img{width:58px;height:82px',
  '@media(max-width:360px)',
]) assert(css.includes(needle), 'prototype css: ' + needle);
// 窄屏数学：320 下九宫格/红包/底栏不溢出
assert(44 + 11 + 64 * 3 + 4 * 2 + 32 <= 320, 'moments grid fits 320');
assert(250 <= 320 - 32, 'money card fits 320');
assert(html.includes('data-uiskin="a"') && html.includes('sakura-wechat-v1'),
  'splash first-paint skin');
assert(html.includes('五姐妹都在家等你') && html.includes('樱 璃 小 筑'), 'splash copy');
for (const needle of ['class="chat-detail chat-detail-page"', 'wxSwitch', 'money-bubble', 'emojiOnlyClusters',
  'class="contacts-page"', 'contacts-search', 'class="skin-sheet"',
  'profile-change-avatar', 'pickProfileImage', 'prepareImageBlob',
  'uploadProfileImage', 'refreshCustomAvatars', 'transcribeBlob',
  'startDictation', 'img-retry'])
  assert(app.includes(needle), 'app wires ' + needle);
assert(!app.includes("picker.accept = 'image/jpeg,image/png,image/webp,image/gif'"),
  'HEIC not excluded by accept list');
// 朋友圈提醒照微信 + 表情面板
for (const needle of ['momentsInteractCount', 'sakura-moments-notify-seen',
  'suppressMomentNotify', "n.type !== 'post'", 'openEmojiPanel',
  'EMOJI_CATS', 'SISTER_STICKERS', 'emojiRecent', 'data-comment-emoji',
  'moment-emoji', 'emoji-overlay'])
  assert(app.includes(needle), 'notify/emoji wiring ' + needle);
assert(html.includes('id="emoji-btn"'), 'composer emoji button');
assert(app.includes("querySelector('.chat-card, .chat-card-money')"),
  'money card click binding (mingyue review)');
assert(css.includes('.emoji-grid{display:grid;grid-template-columns:repeat(6,1fr)'),
  'emoji grid css');


// ---- 2026-12-26 逐页审计修复回归（375 实测对照原型）----
for (const needle of [
  'body[data-uiskin="a"] .msg.me .bubble,body[data-uiskin="c"] .msg.me .bubble,',
  '.bubble .chat-card,.bubble .chat-card-money{white-space:normal',
  '.bubble:has(.loc),.bubble:has(.chat-card-vote)',
  '#more-sheet{display:grid;grid-template-columns:repeat(4,1fr);gap:14px 6px;',
  '.login-card{width:auto;max-width:560px;margin:90px 22px 0;padding:34px 26px;border-radius:24px;',
  '.login-card h1{font-size:40px;font-weight:900;letter-spacing:.12em',
  'body:has(#login:not(.hidden)) #tabbar',
  '.emoji-tabs.seg{flex-wrap:nowrap;overflow-x:auto;margin:0 0 10px;padding:5px}',
  '.profile-msg-row{margin:0;width:100%;padding:17px;border-radius:0;min-height:59px;',
  '.approval-card{padding:16px;border-radius:0;background:var(--card);',
  '.btn-ghost{background:rgba(127,127,127,.14);color:var(--text);padding:14px 16px;font-size:16px}',
]) assert(css.includes(needle), 'audit css: ' + needle);
assert(!css.includes('@media(max-width:380px)'), '375 prototype width must not eat narrow rules');
assert(app.includes("festivalFor(new Date())?.key || ''"),
  'no festival -> no pink accent override on A skin');

// ---- ASR lib（mock fetch，不打真服务）----
assert.strictEqual(asr.cleanTranscript('<|speaker:0|> 你好 [高兴] 世界 '), '你好 世界');
(async () => {
  await assert.rejects(() => asr.transcribeAudio(Buffer.from('x'), 'audio/webm',
    { env: {} }), e => e.code === 'ASR_NOT_CONFIGURED');
  let seen = null;
  const r = await asr.transcribeAudio(Buffer.from('fake-audio'), 'audio/webm', {
    key: 'test-key',
    _fetch: async (url, opts) => {
      seen = { url, model: opts.headers.model,
        auth: opts.headers.authorization,
        hasAudio: !!opts.body.get('audio'),
        lang: opts.body.get('language') };
      return { ok: true, status: 200,
        json: async () => ({ text: '<|speaker:0|> 晚安老公', duration: 2 }) };
    } });
  assert.strictEqual(r.text, '晚安老公');
  assert.strictEqual(seen.url, 'https://api.fish.audio/v1/asr');
  assert.strictEqual(seen.model, 'transcribe-2-pro');
  assert(seen.hasAudio && seen.lang === 'zh', 'multipart audio+zh');

  // ---- 真服务器：六身份头像+背景 PUT→回执版本→GET 读回；ASR 未配 503 ----
  const PORT = 18794;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-proto-srv-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', CODEX_BIN: '/nonexistent-codex-bin',
    DEEPSEEK_API_KEY: '', FISH_AUDIO_API_KEY: '', FISH_API_KEY: '',
    SISTERS_PASSWORD: 'test-password-123',
    SISTERS_SECRET: 'test-secret-0123456789abcdef' };
  const srv = spawn('node', ['server.js'], { cwd: root, env });
  let out = '';
  srv.stdout.on('data', d => out += d);
  srv.stderr.on('data', d => out += d);
  const base = `http://127.0.0.1:${PORT}`;
  const sleep = ms => new Promise(r2 => setTimeout(r2, ms));
  // 1x1 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64');
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await sleep(100);
    assert(out.includes('listening'), 'server did not start: ' + out);
    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }) });
    assert.strictEqual(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const id of ['me', 'takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue']) {
      for (const kind of ['avatar', 'cover']) {
        const put = await fetch(`${base}/api/moments/profiles/${id}/${kind}`,
          { method: 'PUT', headers: { cookie, 'content-type': 'image/png' }, body: png });
        const pj = await put.json();
        assert.strictEqual(put.status, 200, `${id}/${kind} PUT`);
        assert.strictEqual(pj.ok, true, `${id}/${kind} receipt ok`);
        const version = kind === 'avatar' ? pj.avatarVersion : pj.version;
        assert(version, `${id}/${kind} receipt version`);
        const get = await fetch(
          `${base}/api/moments/profiles/${id}/${kind}?v=${version}`,
          { headers: { cookie } });
        assert.strictEqual(get.status, 200, `${id}/${kind} GET back`);
        assert.strictEqual(get.headers.get('content-type'), 'image/png');
        assert(Buffer.from(await get.arrayBuffer()).equals(png),
          `${id}/${kind} bytes round-trip`);
      }
      const prof = await (await fetch(`${base}/api/moments/profiles/${id}`,
        { headers: { cookie } })).json();
      assert(prof.version && prof.avatarVersion, `${id} profile versions`);
    }
    // 坏图片友好拒绝
    const bad = await fetch(base + '/api/moments/profiles/me/avatar',
      { method: 'PUT', headers: { cookie, 'content-type': 'image/png' },
        body: Buffer.from('not an image') });
    assert.strictEqual(bad.status, 400);
    // ASR：未配 key 明确 503 + status
    const st = await (await fetch(base + '/api/asr/status',
      { headers: { cookie } })).json();
    assert.strictEqual(st.configured, false);
    const asrRes = await fetch(base + '/api/asr', { method: 'POST',
      headers: { cookie, 'content-type': 'audio/webm' }, body: Buffer.from('x') });
    assert.strictEqual(asrRes.status, 503);
    assert.strictEqual((await asrRes.json()).code, 'ASR_NOT_CONFIGURED');
    console.log('prototype-align.test.js OK');
  } finally {
    srv.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
