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

  // 凌霜未登录：明说不假装，stderr 不回显
  providers._test.resetHistory('lingshuang'); providers._test.resetCodexAuthState();
  meta = null;
  const notLogged = await providers.sendExternal('lingshuang', '在吗', {
    _spawn: () => fakeChild('', 'Error: not logged in, run codex login SECRETXYZ', 1),
    onMeta: m => { meta = m; } });
  assert.ok(notLogged.includes('还没登录'));
  assert.ok(!notLogged.includes('SECRETXYZ'));
  assert.strictEqual(meta.incomplete, true);

  // 溟月无 key：明说未配置
  const savedKey = process.env.DEEPSEEK_API_KEY; delete process.env.DEEPSEEK_API_KEY;
  meta = null;
  const noKey = await providers.sendExternal('mingyue', '在吗', { onMeta: m => { meta = m; } });
  assert.ok(noKey.includes('还没配置'));
  assert.strictEqual(meta.incomplete, true);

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
  console.log('external-members ok');
})().catch(e => { console.error(e); process.exit(1); });
