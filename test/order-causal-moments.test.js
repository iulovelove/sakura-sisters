// 顺序/因果/朋友圈切人 regression（老公 2026-12-26 批准方案）:
// 1 signature 含顺序，纯重排触发重渲染；增量渲染只移动错位节点
// 2 朋友圈切 author 立即 paint，不串上一个人的帖子
// 3 无 ts 无 seq 旧消息 merge 锚定邻居，不沉底
// 4 同轮 user 在 assistant 前、stage plan/work/summary 不被 ts 翻转；
//   sentAt 发送时捕获全程复用，完成不重打戳
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cache = require('../public/cache');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const T = 1_700_000_000_000;

// ---- 1a signature: pure reorder changes it ----
{
  const a = [{ id: '1', text: 'hi' }, { id: '2', text: 'hello' }];
  assert.strictEqual(cache.signature(a), cache.signature([...a]), 'same order same sig');
  assert.notStrictEqual(cache.signature(a), cache.signature([a[1], a[0]]),
    'pure reorder changes signature');
  const sameText = [{ who: 'takagi', text: 'same' }, { who: 'moli', text: 'same' }];
  assert.notStrictEqual(cache.signature(sameText),
    cache.signature([sameText[1], sameText[0]]),
    'same-text speaker swap changes signature');
  const stages = [{ who: 'takagi', stage: 'plan', text: 'x' },
    { who: 'takagi', stage: 'summary', text: 'x' }];
  assert.notStrictEqual(cache.signature(stages),
    cache.signature([stages[1], stages[0]]), 'stage swap changes signature');
}

// ---- 1b reorderDomWraps: only misplaced nodes move, any lengths ----
function fakeBox(names) {
  const nodes = names.map(name => ({ name }));
  const box = {
    children: [...nodes],
    moves: [],
    querySelectorAll: () => [...box.children],
    insertBefore(node, anchor) {
      box.moves.push(node.name);
      box.children = box.children.filter(x => x !== node);
      const at = anchor ? box.children.indexOf(anchor) : -1;
      if (at < 0) box.children.push(node); else box.children.splice(at, 0, node);
    },
  };
  return { box, byName: Object.fromEntries(nodes.map(n => [n.name, n])) };
}
{
  // old bubble stranded at bottom returns to its slot; only it moves
  const { box, byName } = fakeBox(['q1', 'a2', 'q3', 'old']);
  const moved = cache.reorderDomWraps(box,
    [byName.q1, byName.old, byName.a2, byName.q3]);
  assert.deepStrictEqual(box.children.map(n => n.name), ['q1', 'old', 'a2', 'q3']);
  assert.deepStrictEqual(moved.map(n => n.name), ['old'], 'only misplaced node moves');
}
{
  // already ordered: zero moves (no whole-column re-append)
  const { box, byName } = fakeBox(['a', 'b', 'c']);
  assert.deepStrictEqual(cache.reorderDomWraps(box, [byName.a, byName.b, byName.c]), []);
  assert.deepStrictEqual(box.moves, []);
}
{
  // length differs (extra live typing bubble not in desired): it stays
  // put, desired subset still reorders with minimal moves, no extras
  const { box, byName } = fakeBox(['a', 'c', 'b', 'typing']);
  const moved = cache.reorderDomWraps(box, [byName.a, byName.b, byName.c]);
  assert.deepStrictEqual(moved.map(n => n.name), ['b']);
  assert.deepStrictEqual(box.children.map(n => n.name), ['a', 'b', 'c', 'typing'],
    'extra bubble untouched, no extra bubbles created');
}
{
  // rotation: minimal single move
  const { box, byName } = fakeBox(['a', 'b', 'c']);
  const moved = cache.reorderDomWraps(box, [byName.b, byName.c, byName.a]);
  assert.deepStrictEqual(box.children.map(n => n.name), ['b', 'c', 'a']);
  assert.strictEqual(moved.length, 1, 'rotation moves one node');
}
assert(app.includes('SistersCache.reorderDomWraps(box, wrapsInOrder)'),
  'incremental render uses minimal-move reorder');
assert(!/current\.length === desired\.length/.test(app),
  'no length condition gating DOM reorder');

// ---- 2 moments: switch author paints immediately, never串帖 ----
for (const needle of [
  'let momentsPostsAuthor = null',
  'function setMomentsPosts(posts, author = momentsFilter)',
  'p.author === author', // cached/set posts filtered to the author
  'if (momentsPostsAuthor !== momentsFilter)', // paint guard -> skeleton
  'const requestedFilter = momentsFilter', // async author validation
  'if (momentsFilter !== requestedFilter) return',
  'momentsCacheKey(requestedFilter)', // late response caches under its author
  "momentsPaintedFor = 'skeleton:' + momentsFilter",
])
  assert(app.includes(needle), 'moments author guard: ' + needle);
{
  const refresh = app.slice(app.indexOf('function refreshMoments()'),
    app.indexOf('function warmMoments()'));
  assert(refresh.includes('setMomentsPosts(cachedMoments(), momentsFilter)'),
    'refresh swaps in current author cache');
  assert(refresh.includes('paintMoments()') && refresh.includes('momentsSkeleton'),
    'refresh paints cache or skeleton immediately on switch');
  assert(refresh.indexOf('paintMoments()') < refresh.indexOf('loadMoments()'),
    'immediate paint happens before async load');
}

// ---- 3 merge: no-ts no-seq old message anchors to neighbours ----
{
  const out = cache.mergeMessages(
    [{ role: 'user', text: 'q1 question one', id: 'u1', seq: 1, ts: T },
     { role: 'assistant', text: 'a2 answer two long enough text here', id: 'a2', seq: 3, ts: T + 60e3 },
     { role: 'user', text: 'q3 newest question', id: 'u3', seq: 4, ts: T + 120e3 }],
    [{ role: 'user', text: 'q1 question one', id: 'u1', seq: 1, ts: T },
     { role: 'assistant', who: 'moli', text: 'OLD no ts no seq reply text' },
     { role: 'assistant', who: 'moli', text: 'OLD2 also no stamps here ok' },
     { role: 'assistant', text: 'a2 answer two long enough text here', id: 'a2', seq: 3, ts: T + 60e3 }]);
  assert.deepStrictEqual(out.map(m => m.text), [
    'q1 question one', 'OLD no ts no seq reply text',
    'OLD2 also no stamps here ok', 'a2 answer two long enough text here',
    'q3 newest question'], 'no-stamp old messages stay at their slot, not bottom');
}
{
  // head anchor: only the successor is known
  const out = cache.mergeMessages(
    [{ role: 'user', text: 'newest q', id: 'u9', seq: 9, ts: T + 120e3 }],
    [{ role: 'assistant', who: 'moli', text: 'ancient head reply no stamps' },
     { role: 'user', text: 'newest q', id: 'u9', seq: 9, ts: T + 120e3 }]);
  assert.deepStrictEqual(out.map(m => m.text),
    ['ancient head reply no stamps', 'newest q'], 'head old message not sunk');
}
{
  // ts insertion scans past a no-ts bubble via its anchored ts
  const out = cache.mergeMessages(
    [{ role: 'user', text: 'q1 question one', id: 'u1', seq: 1, ts: T },
     { role: 'assistant', who: 'moli', text: 'old reply without any stamps' },
     { role: 'assistant', text: 'a2 answer two long enough text here', id: 'a2', seq: 3, ts: T + 60e3 }],
    [{ role: 'assistant', who: 'moli', text: 'mid reply stamped in between', id: 'am', seq: 2, ts: T + 30e3 }]);
  assert.deepStrictEqual(out.map(m => m.text), [
    'q1 question one', 'old reply without any stamps',
    'mid reply stamped in between', 'a2 answer two long enough text here'],
    'anchored compare inserts at real slot');
}

// ---- 4a causal guard: same-turn user before assistant despite ts ----
{
  const sorted = cache.sortMessages([
    { role: 'assistant', who: 'moli', text: 'reply text here', turnId: 'c1', ts: T },
    { role: 'user', who: 'me', text: 'question', clientMsgId: 'c1', ts: T + 90e3 },
  ]);
  assert.deepStrictEqual(sorted.map(m => m.text), ['question', 'reply text here'],
    'user question stays before same-turn reply');
  // neighbouring round between the flipped timestamps must not cycle
  const withPrev = cache.sortMessages([
    { role: 'assistant', who: 'moli', text: 'prev reply', turnId: 'c0', ts: T + 30e3 },
    { role: 'assistant', who: 'moli', text: 'reply text here', turnId: 'c1', ts: T },
    { role: 'user', who: 'me', text: 'question', clientMsgId: 'c1', ts: T + 90e3 },
  ]);
  assert.deepStrictEqual(withPrev.map(m => m.text),
    ['prev reply', 'question', 'reply text here'], 'no causal cycle vs prev round');
  // different turns: ts order still rules (old reply before new question)
  const diffTurn = cache.sortMessages([
    { role: 'user', who: 'me', text: 'new question', clientMsgId: 'c2', ts: T + 90e3 },
    { role: 'assistant', who: 'moli', text: 'old reply', turnId: 'c1', ts: T },
  ]);
  assert.deepStrictEqual(diffTurn.map(m => m.text), ['old reply', 'new question'],
    'different turns keep ts order');
}

// ---- 4b causal guard: group stage order despite flipped ts ----
{
  const sorted = cache.sortMessages([
    { role: 'assistant', who: 'takagi', stage: 'summary', text: 'summary', turnId: 'c1', ts: T },
    { role: 'assistant', who: 'moli', stage: 'work', text: 'work', turnId: 'c1', ts: T + 60e3 },
    { role: 'assistant', who: 'takagi', stage: 'plan', text: 'plan', turnId: 'c1', ts: T + 120e3 },
    { role: 'user', who: 'me', text: 'go', clientMsgId: 'c1', ts: T + 180e3 },
  ]);
  assert.deepStrictEqual(sorted.map(m => m.stage || 'user'),
    ['user', 'plan', 'work', 'summary'], 'stage order not flipped by ts');
  // stages from different rounds are not force-ranked across rounds
  const twoRounds = cache.sortMessages([
    { role: 'assistant', who: 'takagi', stage: 'plan', text: 'plan2', turnId: 'c2', ts: T + 120e3 },
    { role: 'assistant', who: 'takagi', stage: 'summary', text: 'summary1', turnId: 'c1', ts: T },
  ]);
  assert.deepStrictEqual(twoRounds.map(m => m.text), ['summary1', 'plan2'],
    'cross-round stages keep ts order');
  // merge path: flipped stage payload merged into existing group order
  const merged = cache.mergeMessages(
    [{ role: 'user', who: 'me', text: 'go', clientMsgId: 'c1', ts: T }],
    [{ role: 'assistant', who: 'takagi', stage: 'summary', text: 'summary', turnId: 'c1', ts: T + 5e3 },
     { role: 'assistant', who: 'takagi', stage: 'plan', text: 'plan', turnId: 'c1', ts: T + 90e3 }]);
  assert.deepStrictEqual(merged.map(m => m.stage || 'user'),
    ['user', 'plan', 'summary'], 'merge keeps causal stage order');
}

// ---- 4c sentAt captured once, reused, never re-stamped at completion ----
for (const needle of [
  'const sentAt = opts._sentAt || Date.now()',
  "addMsg('me', text, { media: localMedia, clientMsgId, ts: sentAt })",
  "appendGroup([{ who: 'me', text, ts: sentAt, clientMsgId",
  "{ role: 'user', text, ts: sentAt, clientMsgId, media: persistMedia }",
  '_sentAt: sentAt', // attachment retry + voice pass it through
  'const sentAt = Date.now(); // 松手即发送时刻',
])
  assert(app.includes(needle), 'sentAt reuse: ' + needle);
assert(!app.includes("{ role: 'user', text, ts: Date.now()"),
  'user bubble never re-stamped at completion');
assert(!app.includes("{ who: 'me', text, ts: Date.now()"),
  'group user bubble never re-stamped');

console.log('order-causal-moments ok');
