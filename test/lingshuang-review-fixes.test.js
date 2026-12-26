// 凌霜审查四问题 regression（行为测试，非纯字符串）：
// 1 图片重试保留查询串 + cache-bust，!url 回落 fileCard
// 2 已发媒体不堵配额（cleanup 留 headroom/上传淘汰已发）；
//   朋友圈 uploadIds 去重不重复保留、失败不保留（sentAt 不打）
// 3 cache ts 覆盖 seq 阈值：分钟级时钟偏差 seq 优先，
//   小时级重放 ts 优先旧消息不沉底
// 4 进朋友圈立即清红点计数重画，水位 load 成功后才推进
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const cache = require('../public/cache');
const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const T = 1_700_000_000_000;

// ---------- 3 cache 阈值 ----------
{
  // 时钟偏差分钟级：seq 是真序，ts 差 9 分钟不翻序
  const skew = cache.sortMessages([
    { text: 'second', seq: 6, ts: T + 60e3 },
    { text: 'first', seq: 5, ts: T + 10 * 60e3 }, // 客户端时钟快 9 分钟
  ]);
  assert.deepStrictEqual(skew.map(m => m.text), ['first', 'second'],
    'minute-level clock skew: seq wins');
  assert(cache.compareOrder(
    { seq: 5, ts: T + 29 * 60e3 }, { seq: 6, ts: T }) < 0,
    '29min skew still seq order');
  // 重放小时级：旧 ts + 新 seq 回原位，不沉底
  const replay = cache.sortMessages([
    { text: 'new', seq: 50, ts: T + 3600e3 },
    { text: 'old', seq: 999, ts: T },
  ]);
  assert.deepStrictEqual(replay.map(m => m.text), ['old', 'new'],
    'hour-level replay: ts wins, old not sunk');
  assert(cache.compareOrder(
    { seq: 999, ts: T }, { seq: 50, ts: T + 31 * 60e3 }) < 0,
    '31min+ replay ts wins');
  const merged = cache.mergeMessages(
    [{ role: 'user', text: 'newest question', seq: 50, ts: T + 2 * 3600e3 }],
    [{ role: 'assistant', who: 'moli', text: 'old replayed reply text',
       seq: 999, ts: T }]);
  assert.deepStrictEqual(merged.map(m => m.text),
    ['old replayed reply text', 'newest question'],
    'merge: replayed old message slots back, not bottom');
  // 无 seq 时 ts 照常排序（阈值不影响）
  assert.deepStrictEqual(cache.sortMessages([
    { text: 'b', ts: T + 60e3 }, { text: 'a', ts: T },
  ]).map(m => m.text), ['a', 'b'], 'no seq: ts order unchanged');
}

// ---------- 1 renderMedia 行为（抽函数 + fake DOM 执行） ----------
{
  const slice = app.slice(app.indexOf('function mediaUrl'),
    app.indexOf("document.addEventListener('click', e => {\n  const btn = e.target.closest?.('[data-preview-url]');"));
  assert(!slice.includes("url.split('?')[0]"), 'retry never strips query');
  class El {
    constructor() { this.dataset = {}; this._html = ''; this._img = null; }
    set innerHTML(v) { this._html = v; }
    get innerHTML() { return this._html; }
    querySelector() { return this._img || (this._img = new El()); }
    replaceWith() {}
  }
  const renderMedia = new Function('document', 'SistersCache', 'escapeHtml',
    'openLightbox', 'scheduleFollow', 'isPreviewableDoc',
    slice + '; return renderMedia;')(
    { createElement: () => new El() },
    { mediaKey: () => '', mediaKeys: () => [] },
    s => String(s), () => {}, () => {}, () => false);

  // 带查询串的媒体 URL：重试保留全部参数，只追加 _retry
  const m = { kind: 'image', name: 'a.jpg', mime: 'image/jpeg',
    source: { type: 'url', url: 'https://x.test/y.jpg?token=abc&v=2' } };
  const wrap = renderMedia(m, 'moli');
  const img = wrap.querySelector('img');
  const original = img.src;
  assert(original.includes('name=a.jpg') && original.includes('url='),
    'media url carries query: ' + original);
  img.onerror();
  assert(img.src.startsWith(original + '&_retry='),
    'retry keeps original URL + cache-bust: ' + img.src);
  assert(decodeURIComponent(img.src).includes('token=abc'),
    'retry keeps token param (no 404 strip)');
  // 第二次失败 -> 可点重试占位，不再换 src
  const retriedSrc = img.src;
  img.onerror();
  assert.strictEqual(img.src, retriedSrc, 'only one auto retry');
  assert(wrap.innerHTML.includes('media-img-missing'), 'missing placeholder');

  // 无查询串：用 ? 追加
  const wrap2 = renderMedia({ kind: 'image', name: 'b.jpg',
    mime: 'image/jpeg', source: { type: 'upload', id: 'u-1' } }, 'moli');
  const img2 = wrap2.querySelector('img');
  assert.strictEqual(img2.src, '/api/uploads/u-1/content');
  img2.onerror();
  assert(img2.src.startsWith('/api/uploads/u-1/content?_retry='),
    'cache-bust with ? when no query: ' + img2.src);

  // !url 图片回落 fileCard，不渲染破图 img
  const wrap3 = renderMedia({ kind: 'image', name: 'gone.jpg',
    mime: 'image/jpeg', source: { type: 'upload' } }, 'moli');
  assert(wrap3.innerHTML.includes('file-card'), '!url falls back to fileCard');
  assert(!wrap3.innerHTML.includes('<img'), '!url renders no broken img');
}

// ---------- 4 红点行为（抽计数/水位函数执行）+ 接线顺序 ----------
{
  const start = app.indexOf('let momentsNotifyCount = 0;');
  const slice = app.slice(start,
    app.indexOf('setInterval(() => { if (appBooted) refreshMomentsNotify'));
  const store = new Map([['sakura-moments-seen', '1000'],
    ['sakura-moments-notify-seen', '1000']]);
  const dots = {};
  const fakeDot = () => ({ textContent: '', title: '',
    classList: { hidden: true, toggle(c, v) { this.hidden = !!v; } } });
  const api = new Function('safeStore', '$', 'view', 'api',
    slice + `; return { applyMomentsNotify, clearMomentsDots,
      advanceMomentsSeen, paintMomentsDots,
      get count() { return momentsNotifyCount; },
      set pending(v) { momentsSeenPending = v; },
      get pending() { return momentsSeenPending; } };`)(
    { get: k => store.get(k) || null, set: (k, v) => store.set(k, v) },
    id => dots[id] || (dots[id] = fakeDot()), 'group',
    async () => ({ notifications: [] }));

  const notif = [{ type: 'post', author: 'moli', ts: 2000, postId: 'p1' },
    { type: 'like', author: 'moli', ts: 2100, postId: 'p0' }];
  api.applyMomentsNotify(notif);
  assert.strictEqual(api.count, 2, 'unread counted');
  assert.strictEqual(dots['more-moments-dot'].classList.hidden, false,
    'dot painted visible');
  // 进朋友圈：立即清计数重画，水位不动
  api.pending = 3000; api.clearMomentsDots();
  assert.strictEqual(api.count, 0, 'enter clears count immediately');
  assert.strictEqual(dots['more-moments-dot'].classList.hidden, true,
    'enter repaints dot hidden immediately');
  assert.strictEqual(store.get('sakura-moments-seen'), '1000',
    'watermark NOT advanced on enter');
  // load 未成功期间后台刷新不能把红点画回来
  api.applyMomentsNotify(notif);
  assert.strictEqual(api.count, 0, 'pending suppresses recount');
  // load 成功后推进水位
  api.advanceMomentsSeen(3000);
  assert.strictEqual(store.get('sakura-moments-seen'), '3000',
    'watermark advances after load success');
  assert.strictEqual(store.get('sakura-moments-notify-seen'), '3000');
  assert.strictEqual(api.pending, 0);
  api.applyMomentsNotify(notif);
  assert.strictEqual(api.count, 0, 'seen notifications stay cleared');
  // load 失败路径：pending 清掉后按旧水位重数，红点恢复
  api.pending = 4000; api.clearMomentsDots();
  api.pending = 0; // final failure handler does this
  api.applyMomentsNotify([{ type: 'post', author: 'moli', ts: 3500, postId: 'p2' }]);
  assert.strictEqual(api.count, 1, 'failed load: dot comes back');

  // 接线：openMoments 只清计数不写水位；loadMoments 成功先推进再 apply；
  // 最终失败清 pending 并刷新重数
  const open = app.slice(app.indexOf('async function openMoments'),
    app.indexOf('let momentLoc'));
  assert(open.includes('momentsSeenPending = Date.now(); clearMomentsDots();'),
    'openMoments clears dots immediately');
  assert(!open.includes("safeStore.set('sakura-moments-seen'"),
    'openMoments does not advance watermark');
  const load = app.slice(app.indexOf('async function loadMoments'),
    app.indexOf('function bindMomentCards'));
  assert(load.indexOf('advanceMomentsSeen(') <
    load.indexOf('applyMomentsNotify(data.notifications)'),
    'load success advances watermark before applying notifications');
  assert(load.includes('momentsSeenPending = 0; refreshMomentsNotify();'),
    'final load failure restores dot recount');
}

// ---------- 2 服务端行为：配额 headroom / 朋友圈去重不重复保留 / 失败不保留 ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-review-'));
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const oldSent = '11111111-1111-4111-8111-111111111111';
  const newSent = '22222222-2222-4222-8222-222222222222';
  const meta = {};
  for (const [id, age] of [[oldSent, 2 * 86400e3], [newSent, 86400e3]]) {
    fs.writeFileSync(path.join(dir, 'uploads', id), Buffer.alloc(400 * 1024, 7));
    meta[id] = { name: id + '.jpg', mime: 'image/jpeg', size: 400 * 1024,
      createdAt: Date.now() - age, sentAt: Date.now() - age };
  }
  fs.writeFileSync(path.join(dir, 'uploads.json'), JSON.stringify(meta));
  const env = { ...process.env, PORT: '18947', DATA_DIR: dir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', SCHEDULED_MS: '0',
    SISTERS_PASSWORD: 'test-password-123', SISTERS_SECRET: 'test-secret-1234567890',
    MAX_UPLOAD_TOTAL_MB: '1' };
  const srv = spawn('node', ['server.js'], { cwd: ROOT, env });
  let out = '';
  srv.stdout.on('data', d => out += d);
  srv.stderr.on('data', d => out += d);
  const base = 'http://127.0.0.1:18947';
  try {
    for (let i = 0; i < 60 && !out.includes('listening'); i++) await sleep(100);
    assert(out.includes('listening'), 'server up: ' + out);
    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }) });
    assert.strictEqual(login.status, 200, 'login');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const auth = { cookie, 'content-type': 'application/json' };
    const upload = async (name, bytes) => {
      const r = await fetch(`${base}/api/uploads?name=${name}&type=image/jpeg`,
        { method: 'POST', headers: { cookie }, body: bytes });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const content = id => fetch(`${base}/api/uploads/${id}/content`,
      { headers: { cookie } }).then(r => r.status);
    const savedMeta = () => JSON.parse(
      fs.readFileSync(path.join(dir, 'uploads.json'), 'utf8'));

    // 已发媒体 800KB/1MB 配额：上传 600KB 不被堵死，最旧已发被淘汰
    const big = await upload('big.jpg', Buffer.alloc(600 * 1024, 1));
    assert.strictEqual(big.status, 200,
      'upload not blocked by retained sent media: ' + JSON.stringify(big.body));
    assert.strictEqual(await content(oldSent), 404, 'oldest sent evicted');
    assert.strictEqual(await content(newSent), 200, 'newer sent kept');
    assert.strictEqual(await content(big.body.id), 200, 'new upload stored');

    // 朋友圈重复 uploadIds：只复制一份，原图删除不重复保留
    const m1 = await upload('m1.jpg', Buffer.alloc(1024, 2));
    assert.strictEqual(m1.status, 200);
    const post1 = await fetch(base + '/api/moments', { method: 'POST',
      headers: auth, body: JSON.stringify({ author: 'me', text: 'dup test',
        uploadIds: [m1.body.id, m1.body.id] }) });
    assert.strictEqual(post1.status, 200, 'moments post ok');
    const { post } = await post1.json();
    assert.strictEqual(post.media.length, 1, 'duplicate uploadId copied once');
    assert.strictEqual(await content(m1.body.id), 404,
      'moments original removed, not retained as duplicate');
    assert(!(m1.body.id in savedMeta()), 'moments original not in uploads meta');
    const mediaRes = await fetch(`${base}/api/moments/media/${post.media[0].id}`,
      { headers: { cookie } });
    assert.strictEqual(mediaRes.status, 200, 'moments media copy serves');

    // 朋友圈失败路径：不保留（sentAt 不打），pending 可重试成功
    const m2 = await upload('m2.jpg', Buffer.alloc(1024, 3));
    const fail = await fetch(base + '/api/moments', { method: 'POST',
      headers: auth, body: JSON.stringify({ author: 'me', text: 'will fail',
        uploadIds: [m2.body.id, '33333333-3333-4333-8333-333333333333'] }) });
    assert.strictEqual(fail.status, 409, 'moments failure 409');
    assert.strictEqual(savedMeta()[m2.body.id].sentAt, null,
      'failure path does not retain (no sentAt)');
    assert.strictEqual(await content(m2.body.id), 200,
      'failure keeps pending upload for retry');
    const retry = await fetch(base + '/api/moments', { method: 'POST',
      headers: auth, body: JSON.stringify({ author: 'me', text: 'retry ok',
        uploadIds: [m2.body.id] }) });
    assert.strictEqual(retry.status, 200, 'retry with same upload succeeds');
    assert.strictEqual(await content(m2.body.id), 404,
      'after success original removed');

    // 聊天失败路径（未导入 Cookie，未派发）：不打 sentAt 保留
    const m3 = await upload('m3.jpg', Buffer.alloc(1024, 4));
    const chat = await fetch(base + '/api/accounts/takagi/chat',
      { method: 'POST', headers: auth, body: JSON.stringify({
        text: 'hi with image', attachmentIds: [m3.body.id],
        clientMsgId: 'review-fix-1' }) });
    const chatText = await chat.text();
    assert(/event: error/.test(chatText), 'chat fails without cookie');
    assert.strictEqual(savedMeta()[m3.body.id].sentAt, null,
      'undelivered chat does not retain media as sent');
    assert.strictEqual(await content(m3.body.id), 200,
      'undelivered attachment stays pending for retry');
  } finally {
    srv.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('lingshuang-review-fixes ok');
})().catch(e => { console.error(e); process.exit(1); });
