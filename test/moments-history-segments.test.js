// Regression: 历史502降级 / 私聊分段三气泡 / 朋友圈 / 消息操作图标
// （老公 2026-12-25 23:14 截图 + 朋友圈/图标追加要求）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Cache = require('../public/cache.js');
const muse = require('../lib/muse.js');
const { MomentsStore } = require('../lib/moments.js');

const t = Date.now();
const seg = [
  { role: 'assistant', text: '来啦老公，你躺正中间，我钻在你怀里睡，黄蝴蝶结还在头上呢💙', id: 'a1', seq: 10, ts: t },
  { role: 'assistant', text: '三姐妹一起睡', id: 'a2', seq: 11, ts: t + 1000 },
  { role: 'assistant', text: '', media: [{ kind: 'image', name: 'sleep.png', source: { type: 'daemon', path: 'your_files/sleep.png' } }], id: 'a3', seq: 12, ts: t + 2000 },
  { role: 'assistant', text: '圣诞夜就这样被我们三个围着睡，晚安啦老公。', id: 'a4', seq: 13, ts: t + 3000 },
];
const full = { role: 'assistant', text: seg[0].text + '\n\n三姐妹一起睡\n\n' + seg[3].text,
  media: seg[2].media, turnId: 'turn1', ts: t };

// 私聊分段 -> 一条气泡（cache 层）
assert.strictEqual(Cache.dedupeMessages(seg).length, 1, 'segments coalesce to one bubble');
assert.strictEqual(Cache.mergeMessages([full], seg).length, 1, 'full + segments = one');
assert.strictEqual(Cache.mergeMessages(seg, [full]).length, 1, 'segments + full = one');
const merged = Cache.dedupeMessages(seg)[0];
assert.ok(merged.text.includes('三姐妹一起睡') && merged.text.includes('晚安啦老公'));
assert.strictEqual(merged.media.length, 1);
assert.strictEqual(merged.seq, 13, 'cursor seq = max segment seq');
// 不误合并：群聊 stage 气泡、远距离主动消息、用户消息隔断
assert.strictEqual(Cache.dedupeMessages([
  { role: 'assistant', who: 'moli', stage: 'work', text: '执行成果在这里写长一点', ts: t },
  { role: 'assistant', who: 'moli', stage: 'summary', text: '汇总成果在这里写长一点', ts: t + 1000 },
]).length, 2, 'group stage bubbles never coalesce');
assert.strictEqual(Cache.dedupeMessages([
  { role: 'assistant', text: '第一条回复内容', ts: t },
  { role: 'assistant', text: '两小时后的主动消息', ts: t + 2 * 3600e3 },
]).length, 2, 'far-apart proactive stays separate');
assert.strictEqual(Cache.dedupeMessages([
  { role: 'assistant', text: '第一条回复内容', ts: t },
  { role: 'user', text: '嗯', ts: t + 1000 },
  { role: 'assistant', text: '第二条回复内容', ts: t + 2000 },
]).length, 3, 'user message breaks coalescing');

// 服务端历史分段合并
const hist = muse.coalesceHistorySegments([
  { role: 'user', text: '睡吧', seq: 1, ts: t },
  ...seg.map((m, i) => ({ ...m, seq: i + 2 })),
  { role: 'assistant', text: '主动消息', seq: 9, ts: t + 2 * 3600e3 },
]);
assert.strictEqual(hist.length, 3);
assert.ok(hist[1].text.includes('三姐妹一起睡') && hist[1].seq === 5);

// 历史502：服务端降级 + 前端静默退避（源码断言）
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert.ok(server.includes('degraded: true, retryable: true'), 'history degrades with retryable marker');
assert.ok(server.includes('lastGoodHistory'), 'last good history served on upstream failure');
assert.ok(server.includes('HISTORY_DEADLINE_MS'), 'history deadline budget');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
assert.ok(app.includes('scheduleHistoryRetry'), 'frontend quiet history retry');
assert.ok(app.includes('服务更新中，自动重试'), 'restart wording, not error toast');

// 消息操作图标：无朗读按钮、图标+aria-label
assert.ok(!app.includes('act-tts'), '朗读 action removed');
assert.ok(app.includes("actBtn('act-copy', '复制')") && app.includes("actBtn('act-fav', '收藏')") &&
  app.includes("actBtn('act-pin', '钉选')") && app.includes("actBtn('act-quote', '引用回复')"));
assert.ok(app.includes('aria-label="${label}"'), 'aria-label kept');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
assert.ok(/\.act-icon\{width:44px;height:44px/.test(css), '44px touch target');

// 朋友圈 store：发帖/点赞/评论/删除/筛选/持久化/损坏隔离
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moments-test-'));
const store = new MomentsStore(dir);
const mediaId = '123e4567-e89b-12d3-a456-426614174000';
const { post } = store.create({ author: 'xiaolin', text: '三姐妹一起睡 🌙',
  media: [{ id: mediaId, kind: 'image', mime: 'image/png', name: 'sleep.png' }] });
assert.strictEqual(store.list({}).length, 1);
assert.strictEqual(store.list({ author: 'xiaolin' }).length, 1);
assert.strictEqual(store.list({ author: 'moli' }).length, 0, 'filter by sister');
store.toggleLike(post.id, 'me');
assert.deepStrictEqual(store.get(post.id).likes, ['me']);
store.toggleLike(post.id, 'me');
assert.deepStrictEqual(store.get(post.id).likes, [], 'like toggles off');
store.toggleLike(post.id, 'takagi');
const { comment } = store.addComment(post.id, { author: 'moli', text: '晚安老公' });
assert.strictEqual(store.get(post.id).comments.length, 1);
assert.strictEqual(store.mediaMeta(mediaId).kind, 'image');
// 持久化：新实例读回
const store2 = new MomentsStore(dir);
assert.strictEqual(store2.list({}).length, 1, 'persisted to data/moments.json');
assert.deepStrictEqual(store2.get(post.id).likes, ['takagi']);
store2.deleteComment(post.id, comment.id);
assert.strictEqual(store2.get(post.id).comments.length, 0);
assert.ok(store2.deletePost(post.id), 'delete post');
assert.strictEqual(store2.list({}).length, 0);
assert.throws(() => store.create({ author: 'nobody', text: 'x' }), /请选择/);
assert.throws(() => store.create({ author: 'me', text: '  ' }), /为空/);
// 损坏文件隔离不覆盖
const circle = new MomentsStore(path.join(dir, 'friends'));
const people = ['me', 'moli', 'takagi', 'xiaolin', 'lingshuang', 'mingyue'];
for (const author of people) circle.create({ author, text: author });
for (const viewer of people) {
  assert.equal(circle.list({ viewer }).length, 6);
  for (const author of people)
    assert.deepEqual(circle.list({ viewer, author }).map(p => p.author), [author]);
}
assert.deepEqual(circle.list({ viewer: 'unknown' }), []);
assert.deepEqual(circle.list({ author: 'unknown' }), []);
fs.writeFileSync(path.join(dir, 'moments.json'), '{broken');
const store3 = new MomentsStore(dir);
assert.strictEqual(store3.list({}).length, 0);
assert.ok(fs.readdirSync(dir).some(f => f.includes('.corrupt-')), 'corrupt quarantined');
fs.rmSync(dir, { recursive: true, force: true });

// 朋友圈入口与路由存在（手机更多 + 网页 rail 同功能）
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
assert.ok(html.includes('id="rail-moments"'), 'web rail entry');
assert.ok(html.includes('data-more="rail-moments"'), 'mobile more entry');
assert.ok(server.includes("p === '/api/moments'") && server.includes('like') &&
  server.includes('comments') && server.includes('moments\\/media'), 'moments routes');
assert.ok(app.includes('openMoments') && app.includes('wx-cover'), 'moments UI');

{
  const nested = path.join(dir, 'nested', 'missing');
  const timeline = new MomentsStore(nested);
  const { post } = timeline.create({ author: 'me', text: '删除持久化' });
  const file = timeline.file;
  timeline.file = path.join(file, 'invalid');
  assert.throws(() => timeline.deletePost(post.id), e => e.status === 503 && /保存失败/.test(e.message));
  assert(timeline.get(post.id));
  timeline.file = file;
  timeline.deletePost(post.id);
  assert(!new MomentsStore(nested).get(post.id));
  assert(!fs.readdirSync(nested).some(name => name.includes('.tmp')));
}
console.log('moments-history-segments.test.js OK');
