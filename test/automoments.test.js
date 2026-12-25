// 自主朋友圈随机调度测试：随机时刻/概率/时段/上限/去重/随机互动。
const assert = require('assert');
const { createAutoMoments, inWindow, nextRandomTime, cleanGenerated } =
  require('../lib/automoments');

// 上海 2026-12-26 10:00 = UTC 02:00；午睡 12:30 = UTC 04:30；夜里 23:30 = UTC 15:30
assert(inWindow(new Date('2026-12-26T02:00:00Z')));
assert(!inWindow(new Date('2026-12-26T04:30:00Z')), '午睡不发');
assert(!inWindow(new Date('2026-12-26T15:30:00Z')), '夜里不发');
assert(!inWindow(new Date('2026-12-25T23:00:00Z')), '清晨7点不发');

// 随机间隔：不同 rng 给不同时刻，且都落在窗口内
let seed = 42;
const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const times = new Set();
for (let i = 0; i < 30; i++) {
  const t = nextRandomTime(Date.parse('2026-12-26T02:00:00Z'), 'normal', rng);
  assert(inWindow(new Date(t)), '随机时刻必须在窗口内');
  times.add(t);
}
assert(times.size > 20, '时刻应随机分散，不是固定时间');

assert.strictEqual(cleanGenerated('结论：今天想吃蛋糕【选项】\n- a\n【/选项】'),
  '今天想吃蛋糕');

(async () => {
  let nowMs = Date.parse('2026-12-26T02:00:00Z'); // 上海10:00
  const posts = [];
  let genCalls = 0;
  const state = {};
  const auto = createAutoMoments(state, {
    settings: () => ({ enabled: true, frequency: 'normal' }),
    save: () => {},
    now: () => nowMs,
    rng: () => 0.1, // 概率门通过、延迟取小值
    listRecent: () => posts,
    getPost: id => posts.find(p => p.id === id),
    createPost: (author, text) => {
      const post = { id: 'p' + posts.length, author, text, likes: [], comments: [] };
      posts.unshift(post); return post;
    },
    like: (postId, author) => posts.find(p => p.id === postId).likes.push(author),
    comment: (postId, author, text) =>
      posts.find(p => p.id === postId).comments.push({ author, text }),
    generate: async (id, prompt) => {
      genCalls++;
      assert(prompt.includes('朋友圈'));
      return `${id} 的随机动态 ${genCalls}，今天心情不错`;
    },
  });
  auto.ensureScheduled();
  // 全部姐妹时刻已随机排好且不齐步
  const nexts = Object.values(state.nextAt);
  assert.strictEqual(nexts.length, 5);
  // 把所有人拨到到期，tick 后每人发一条（上限2未超）
  for (const id of Object.keys(state.nextAt)) state.nextAt[id] = nowMs - 1;
  await auto.tick();
  assert.strictEqual(posts.length, 5, '五位姐妹各发一条');
  // 反应已随机排队（点赞/评论延迟，不是立刻）
  assert(state.pending.length > 0, '应排队随机点赞评论');
  assert(state.pending.every(p => p.at > nowMs), '互动必须延迟');
  // 时间快进4小时，pending 到期执行
  nowMs += 4 * 3600e3;
  await auto.tick();
  const likes = posts.reduce((n, p) => n + p.likes.length, 0);
  const comments = posts.reduce((n, p) => n + p.comments.length, 0);
  assert(likes > 0, '姐妹应随机点赞');
  assert(comments > 0, '姐妹应随机评论');
  // 老公点赞 -> 作者排队回复
  const before = state.pending.length;
  auto.onOwnerInteract(posts[0], 'like');
  assert.strictEqual(state.pending.length, before + 1);
  assert.strictEqual(state.pending[state.pending.length - 1].kind, 'reply-like');
  // 每日上限：把 takagi 计数拨满，再到期也不发
  const { shanghaiParts } = require('../lib/automoments');
  const date = shanghaiParts(new Date(nowMs)).date;
  state.counts[date] = state.counts[date] || {};
  state.counts[date].takagi = 2;
  state.nextAt.takagi = nowMs - 1;
  const n0 = posts.length;
  await auto.tick();
  assert.strictEqual(posts.filter(p => p.author === 'takagi').length,
    posts.slice(0, n0).filter(p => p.author === 'takagi').length,
    '达每日上限不再发');
  // 关闭开关：tick 不发
  const auto2 = createAutoMoments({ nextAt: { moli: nowMs - 1 } }, {
    settings: () => ({ enabled: false, frequency: 'normal' }),
    save: () => {}, now: () => nowMs, rng: () => 0.1,
    listRecent: () => posts, createPost: () => { throw new Error('不应发'); },
    like: () => {}, comment: () => {}, generate: async () => 'x',
  });
  await auto2.tick();
  console.log('automoments.test.js OK');
})().catch(e => { console.error(e); process.exit(1); });
