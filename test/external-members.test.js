// 新成员凌霜（Codex）/ 溟月（DeepSeek）接入回归：mock 子进程与 API，
// 不触碰真实 Codex / DeepSeek。
const assert = require('assert');
const { EventEmitter } = require('events');
const providers = require('../lib/providers.js');
const { MomentsStore } = require('../lib/moments.js');
const mention = require('../public/mention.js');
const fs = require('fs'); const os = require('os'); const path = require('path');

function fakeChild(stdout, stderr, code) {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.stdin = { write() {}, end() {}, on() {} };
  c.kill = () => {};
  process.nextTick(() => {
    if (stdout) c.stdout.emit('data', Buffer.from(stdout));
    if (stderr) c.stderr.emit('data', Buffer.from(stderr));
    c.emit('close', code);
  });
  return c;
}

(async () => {
  // 凌霜：mock codex exec 成功，参数无 shell、stdin 带人设
  let spawnArgs = null, stdinText = '';
  const okSpawn = (bin, args, opts) => {
    spawnArgs = { bin, args, opts };
    const c = fakeChild('结论：已评审，无问题。\n【选项】\n- 就这样\n- 再改改\n【/选项】', '', 0);
    c.stdin = { write(s) { stdinText += s || ''; }, end(s) { stdinText += s || ''; }, on() {} };
    return c;
  };
  let meta = null; const deltas = [];
  const reply = await providers.sendExternal('lingshuang', '评审一下', {
    _spawn: okSpawn, onDelta: t => deltas.push(t), onMeta: m => { meta = m; } });
  assert.ok(reply.includes('已评审'));
  assert.ok(spawnArgs.args.includes('exec') && spawnArgs.args.includes('read-only'));
  assert.ok(!spawnArgs.opts.shell, 'no shell');
  assert.ok(stdinText.includes('凌霜'), 'persona in stdin');
  assert.deepStrictEqual(meta.options, ['就这样', '再改改']);

  // 凌霜未登录：抛友好 PROVIDER_UNAVAILABLE（自主通道静默跳过），
  // 原始报错/登录指令绝不进聊天或朋友圈，stderr 不回显
  providers._test.resetHistory('lingshuang'); providers._test.resetCodexAuthState();
  await assert.rejects(providers.sendExternal('lingshuang', '在吗', {
    _spawn: () => fakeChild('', 'Error: not logged in, run codex login SECRETXYZ', 1) }),
    e => e.code === 'PROVIDER_UNAVAILABLE' && e.sent === false &&
      e.message === '凌霜暂时不在，稍后再找她' && !e.message.includes('SECRETXYZ'));

  // 溟月无 key：同样友好不可用，不提配置
  const savedKey = process.env.DEEPSEEK_API_KEY; delete process.env.DEEPSEEK_API_KEY;
  await assert.rejects(providers.sendExternal('mingyue', '在吗', {}),
    e => e.code === 'PROVIDER_UNAVAILABLE' && !/key|配置/i.test(e.message));

  // 溟月 mock 流式 SSE
  process.env.DEEPSEEK_API_KEY = 'test-key-not-real';
  const sse = 'data: {"choices":[{"delta":{"content":"老公"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"，溟月来啦"}}]}\n\ndata: [DONE]\n\n';
  let fetchBody = null;
  const fakeFetch = async (url, init) => {
    fetchBody = JSON.parse(init.body);
    assert.ok(init.headers.authorization.includes('test-key-not-real'));
    return { ok: true, status: 200, body: new ReadableStream({
      start(ctrl) { ctrl.enqueue(new TextEncoder().encode(sse)); ctrl.close(); } }) };
  };
  const seen = [];
  const mReply = await providers.sendExternal('mingyue', '打招呼', {
    _fetch: fakeFetch, onDelta: t => seen.push(t) });
  assert.strictEqual(mReply, '老公，溟月来啦');
  assert.strictEqual(seen[seen.length - 1], '老公，溟月来啦');
  assert.ok(JSON.stringify(fetchBody.messages).includes('溟月'), 'persona system');
  if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedKey;

  // 朋友圈作者 + @点名
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moments-ext-'));
  const store = new MomentsStore(dir);
  const { post } = store.create({ author: 'lingshuang', text: '评审通过。', media: [] });
  assert.strictEqual(post.author, 'lingshuang');
  assert.strictEqual(store.toggleLike(post.id, 'mingyue').likes.includes('mingyue'), true);
  assert.deepStrictEqual(mention.parseMentions('@凌霜 @溟月 hi').targets.sort(),
    ['lingshuang', 'mingyue']);
  assert.deepStrictEqual(mention.parseMentions('@codex @鲸鱼娘 hi').targets.sort(),
    ['lingshuang', 'mingyue']);
  // 存量错误评论加载即清除 + 新写入拒绝 + 自主生成守卫
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'moments-raw-'));
  fs.writeFileSync(path.join(dir2, 'moments.json'), JSON.stringify({ posts: [{
    id: '11111111-1111-4111-8111-111111111111', author: 'takagi', text: '蛋糕', media: [],
    likes: [], createdAt: new Date().toISOString(),
    comments: [{ id: 'c1', author: 'lingshuang',
      text: '（凌霜还没登录 Codex，老公在服务器上跑 codex login --device-auth 授权后我就能回复）',
      createdAt: new Date().toISOString() },
      { id: 'c2', author: 'moli', text: '姐姐偏心', createdAt: new Date().toISOString() }] }] }));
  const store2 = new MomentsStore(dir2);
  assert.deepStrictEqual(store2.list({})[0].comments.map(c => c.id), ['c2'],
    'raw error comment purged on load');
  assert.throws(() => store2.addComment(store2.list({})[0].id,
    { author: 'lingshuang', text: 'run codex login --device-auth' }), /没发出去/);
  const { cleanGenerated } = require('../lib/automoments.js');
  assert.strictEqual(cleanGenerated('（凌霜还没登录 Codex）'), '');
  assert.strictEqual(cleanGenerated('今天的云软软的'), '今天的云软软的');
  console.log('external-members ok');
})().catch(e => { console.error(e); process.exit(1); });
