// 姐妹自助发朋友圈通道回归：【朋友圈】/【朋友圈评论:id】标记解析落帖、
// 指纹幂等、约定注入、单聊+群聊+外部成员（溟月 mock DeepSeek）真服务器。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..');
const ma = require('../lib/moment-actions');
const { MomentsStore } = require('../lib/moments');
const automoments = require('../lib/automoments');
const markdown = require('../public/markdown');
const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

// ---- 解析 ----
let acts = ma.parseMomentActions(
  '好呀【朋友圈】今天吃草莓蛋糕🍰【/朋友圈】晚安' +
  '【朋友圈评论:123e4567-e89b-12d3-a456-426614174000】拍得真好看【/朋友圈评论】');
assert.strictEqual(acts.length, 2);
assert.strictEqual(acts[0].kind, 'post');
assert.strictEqual(acts[0].text, '今天吃草莓蛋糕🍰');
assert.strictEqual(acts[1].kind, 'comment');
assert.strictEqual(acts[1].target, '123e4567-e89b-12d3-a456-426614174000');
assert.strictEqual(ma.parseMomentActions('普通聊天，没有标记').length, 0);
assert(ma.MOMENT_CONVENTION.includes('【朋友圈】动态正文【/朋友圈】'));
assert(ma.MOMENT_CONVENTION.includes('不要再说没有自助发帖通道'));
assert.strictEqual(markdown.stripHiddenContext(
  ma.MOMENT_CONVENTION + '老公好'), '老公好', 'convention stripped in history');
assert(!markdown.sanitizeInternalMarkers('x【朋友圈】秘密动态【/朋友圈】y')
  .includes('【朋友圈】'), 'history marker not raw');
// 自主朋友圈正文带标记只取正文，不重复落帖
assert.strictEqual(
  automoments.cleanGenerated('【朋友圈】海浪声好听【/朋友圈】'), '海浪声好听');

// 溟月审查三条：跨天同文不误判 / $ 模式与相同 raw / 评论闭合不串块
assert.notStrictEqual(
  ma.fingerprint('moli', 'post', '', '早安', new Date('2026-12-26T01:00:00Z')),
  ma.fingerprint('moli', 'post', '', '早安', new Date('2026-12-27T01:00:00Z')),
  'cross-day same text is a new post');
assert.strictEqual(
  ma.parseMomentActions('【朋友圈评论:123e4567-e89b-12d3-a456-426614174000】好【朋友圈】帖【/朋友圈】')
    .filter(a => a.kind === 'post').length, 1, 'comment close does not eat post');
// ---- 落帖/评论/幂等/带图（真 MomentsStore）----
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moment-actions-'));
  try {
    const store = new MomentsStore(dir);
    const deps = {
      createPost: (a, t, clientKey, media) =>
        store.create({ author: a, text: t, media, clientKey }),
      addComment: (postId, a, t, clientKey) =>
        store.addComment(postId, { author: a, text: t, clientKey }),
      attachMedia: async () => [{ id: '123e4567-e89b-12d3-a456-426614174001',
        kind: 'image', mime: 'image/png', name: '蛋糕.png' }],
    };
    const r1 = await ma.applyMomentActions('mingyue',
      '老公看【朋友圈】白米饭配海浪🍚【/朋友圈】发好啦', deps);
    assert(r1.text.includes('已发到朋友圈'), r1.text);
    assert(r1.text.includes('带 1 张图'), r1.text);
    assert(!r1.text.includes('【朋友圈】'), 'marker stripped');
    assert.strictEqual(store.posts.length, 1);
    assert.strictEqual(store.posts[0].author, 'mingyue');
    assert.strictEqual(store.posts[0].media.length, 1);
    // 同一条回复回放/重试：指纹幂等，不重复落帖
    const r2 = await ma.applyMomentActions('mingyue',
      '老公看【朋友圈】白米饭配海浪🍚【/朋友圈】发好啦', deps);
    assert(r2.text.includes('已经发过'), r2.text);
    assert.strictEqual(store.posts.length, 1, 'no duplicate post');
    // 评论真落 + 幂等
    const postId = store.posts[0].id;
    const c1 = await ma.applyMomentActions('moli',
      `【朋友圈评论:${postId}】看起来好香【/朋友圈评论】`, deps);
    assert(c1.text.includes('已评论朋友圈'), c1.text);
    assert.strictEqual(store.get(postId).comments.length, 1);
    await ma.applyMomentActions('moli',
      `【朋友圈评论:${postId}】看起来好香【/朋友圈评论】`, deps);
    assert.strictEqual(store.get(postId).comments.length, 1, 'no dup comment');
    // 动态不存在：友好回执不抛错
    const c2 = await ma.applyMomentActions('moli',
      '【朋友圈评论:123e4567-e89b-12d3-a456-426614174099】在吗【/朋友圈评论】', deps);
    assert(c2.text.includes('不在啦'), c2.text);
    const dollar = await ma.applyMomentActions('xiaolin',
      '【朋友圈】价格 $& 和 $\' 测试【/朋友圈】', deps);
    assert(!dollar.text.includes('【朋友圈】'), '$ pattern not expanded: ' + dollar.text);
    const twice = await ma.applyMomentActions('takagi',
      '【朋友圈】同一条【/朋友圈】中间【朋友圈】同一条【/朋友圈】', deps);
    assert(!twice.text.includes('【朋友圈】'), 'identical raw both replaced');
    assert.strictEqual((twice.text.match(/朋友圈/g) || []).length >= 2, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // ---- 服务端接线：约定注入 + 各落点 ----
  for (const needle of ['moments-selfpost-v1', 'MOMENT_CONVENTION',
    'applySisterMomentActions(id, finalReply, replyMedia)',
    'applySisterMomentActions(sis.id, finalReply, replyMedia)',
    'applySisterMomentActions(sis.id, reply, turn.media',
    'hasMomentAction(msg.text)'])
    assert(serverSrc.includes(needle), 'server wiring: ' + needle);

  // ---- 真服务器：溟月（外部成员）单聊 + 群聊自助发帖 ----
  let mockReply = '好呀老公【朋友圈】溟月自己发的动态🐳【/朋友圈】发好啦';
  let seenPrompt = '';
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      seenPrompt = body;
      const sse = 'data: ' + JSON.stringify(
        { choices: [{ delta: { content: mockReply } }] }) + '\n\n' +
        'data: [DONE]\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const PORT = 18796;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moment-srv-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', AUTO_MOMENTS_MS: '0',
    SCHEDULED_MS: '0', CODEX_BIN: '/nonexistent-codex-bin',
    DEEPSEEK_API_KEY: 'test-key-not-real',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
    SISTERS_PASSWORD: 'test-password-123',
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
    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    // 单聊溟月
    const chat = await fetch(base + '/api/accounts/mingyue/chat', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '溟月你自己发条朋友圈吧',
        clientMsgId: 'moment-test-1' }) });
    const chatText = await chat.text();
    assert(chatText.includes('已发到朋友圈'), 'single receipt: ' + chatText);
    // done 事件（落气泡文本）标记已剥离换回执；delta 流式原文由前端
    // markdown sanitize 显示成摘要，不抛原始标记
    const doneLine = chatText.split('\n').filter(l =>
      l.startsWith('data:') && l.includes('已发到朋友圈')).join('');
    assert(doneLine && !doneLine.includes('【朋友圈】溟月'),
      'marker stripped in done bubble');
    assert(seenPrompt.includes('小筑朋友圈约定'),
      'convention injected to external member');
    let posts = (await (await fetch(base + '/api/moments?viewer=me',
      { headers: { cookie } })).json()).posts;
    assert.strictEqual(posts.length, 1, 'post landed');
    assert.strictEqual(posts[0].author, 'mingyue');
    assert(posts[0].text.includes('溟月自己发的动态'));
    // 群聊（并行，@溟月）再发一条不同的
    mockReply = '群里也发【朋友圈】群聊里发的动态🌊【/朋友圈】好啦';
    const group = await fetch(base + '/api/group', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '@溟月 发条朋友圈', mode: 'parallel',
        targets: ['mingyue'], roundId: 'moment-test-group-1',
        turnId: 'moment-test-group-1' }) });
    const groupText = await group.text();
    assert(groupText.includes('已发到朋友圈'), 'group receipt: ' + groupText);
    posts = (await (await fetch(base + '/api/moments?viewer=me',
      { headers: { cookie } })).json()).posts;
    assert.strictEqual(posts.length, 2, 'group post landed');
    assert(posts.some(p => p.text.includes('群聊里发的动态')));
    console.log('moment-actions.test.js OK');
  } finally {
    srv.kill(); mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
