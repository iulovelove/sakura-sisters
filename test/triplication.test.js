// 墨璃图片三连发 regression: same image message delivered via live
// SSE (turnId + daemon path), history sync (server id/seq + stripped
// caption + signed http fallback) and cache (turnId + duplicated media
// array) must render/store exactly once, in group and single chat.
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js');
const cache = require('../public/cache');
const { historyExtrasMedia } = require('../lib/muse');

const T = 1_700_000_000_000;
const imgDaemon = { kind: 'image', mime: 'image/png', name: 'christmas-cafe-abc123.png',
  key: 'daemon:workspace/your_files/christmas-cafe-abc123.png',
  source: { type: 'daemon', path: 'workspace/your_files/christmas-cafe-abc123.png' } };
const imgHistory = { kind: 'image', mime: 'image/png', name: 'christmas-cafe-abc123.png',
  source: { type: 'daemon', path: '/home/hatch/workspace/your_files/christmas-cafe-abc123.png' },
  fallbackUrl: 'https://cdn.example.com/christmas-cafe-abc123.png?sig=AAA' };
const imgSigned = { kind: 'image', mime: 'image/png', name: 'christmas-cafe-abc123.png',
  source: { type: 'http', url: 'https://cdn.example.com/christmas-cafe-abc123.png?sig=BBB' } };

// three shapes of the SAME 墨璃 message
const live = { who: 'moli', role: 'assistant', turnId: 'turn-1', ts: T + 60e3,
  text: '老公，圣诞咖啡馆画好啦\n![圣诞咖啡馆](sandbox://workspace/your_files/christmas-cafe-abc123.png)',
  media: [imgDaemon] };
const history = { role: 'assistant', id: 'srv-9', seq: 42, ts: T,
  text: '老公，圣诞咖啡馆画好啦', media: [imgHistory] };
const cached = { who: 'moli', role: 'assistant', turnId: 'turn-1', ts: T + 60e3,
  text: '老公，圣诞咖啡馆画好啦', media: [imgDaemon, imgSigned, imgHistory] }; // stacked x3

assert(cache.sameMessage(live, history), 'live turnId copy == history id/seq copy');
assert(cache.sameMessage(cached, history), 'cache copy == history copy');
assert.strictEqual(cache.dedupeMedia(cached.media).length, 1,
  'duplicated media array collapses to one image (signed query rotates)');

// dedupeMessages: triple delivery -> one bubble, one image, ids adopted
{
  const out = cache.dedupeMessages([live, history, cached]);
  assert.strictEqual(out.length, 1, 'triple delivery renders once');
  assert.strictEqual(out[0].media.length, 1);
  assert.strictEqual(out[0].id, 'srv-9'); assert.strictEqual(out[0].seq, 42);
  assert.strictEqual(out[0].turnId, 'turn-1');
}

// mergeMessages: cache/live first, history sync after (and vice versa)
{
  assert.strictEqual(cache.mergeMessages([live], [history]).length, 1);
  assert.strictEqual(cache.mergeMessages([history], [live]).length, 1);
  const m = cache.mergeMessages([cached], [history, live, history]);
  assert.strictEqual(m.length, 1); assert.strictEqual(m[0].media.length, 1);
}

// media-only message (no caption) triple delivery
{
  const a = { who: 'moli', role: 'assistant', turnId: 't2', ts: T, text: '', media: [imgDaemon] };
  const b = { role: 'assistant', id: 'srv-10', seq: 43, ts: T + 5e3, text: '', media: [imgSigned] };
  assert.strictEqual(cache.mergeMessages([a], [b]).length, 1, 'media-only merges by image identity');
  assert.strictEqual(cache.dedupeMessages([a, b, a]).length, 1);
}

// group cache: append same round three times (live + replay + view switch)
{
  const st = { _m: new Map(), getItem(k) { return this._m.get(k) || null; },
    setItem(k, v) { this._m.set(k, v); } };
  const c = cache.createCache(st);
  for (let i = 0; i < 3; i++)
    c.appendGroup([{ who: 'me', text: '画张圣诞咖啡馆', clientMsgId: 'turn-1' }, cached]);
  const g = c.getGroup();
  assert.strictEqual(g.length, 2, 'group round stored once');
  assert.strictEqual(g[1].media.length, 1);
  // single-chat history cache likewise
  c.appendHistory('moli', 's1', [live]);
  c.appendHistory('moli', 's1', [history]);
  c.appendHistory('moli', 's1', [cached]);
  const h = c.getHistory('moli', 's1');
  assert.strictEqual(h.length, 1, 'single-chat triple delivery stored once');
  assert.strictEqual(h[0].media.length, 1);
}

// legit repeats are kept: distinct server ids / distinct turns
{
  const r1 = { role: 'assistant', id: 'a1', seq: 1, ts: T, text: '老公，圣诞咖啡馆画好啦', media: [imgDaemon] };
  const r2 = { role: 'assistant', id: 'a2', seq: 2, ts: T + 3600e3, text: '老公，圣诞咖啡馆画好啦', media: [imgDaemon] };
  assert.strictEqual(cache.dedupeMessages([r1, r2]).length, 2, 'same image sent twice (server ids) kept');
  const t1 = { who: 'moli', role: 'assistant', turnId: 'x1', ts: T, text: '好啦', media: [imgDaemon] };
  const t2 = { who: 'moli', role: 'assistant', turnId: 'x2', ts: T + 3600e3, text: '好啦', media: [imgDaemon] };
  assert.strictEqual(cache.dedupeMessages([t1, t2]).length, 2, 'same image in two turns kept');
  // different sister, same image: not merged
  const other = { who: 'xiaolin', role: 'assistant', turnId: 'x3', ts: T, text: '好啦', media: [imgDaemon] };
  assert.strictEqual(cache.dedupeMessages([t1, other]).length, 2);
}

// cursor: history copy of a live bubble is not "fresh" (no re-pop/unread)
{
  const cursor = cache.historyCursor([live]);
  assert.strictEqual(cache.messagesAfter([history], cursor).length, 0);
}

// server history-extras: only trailing turn, live key format respected
{
  const seen = new Set(['daemon:workspace/your_files/christmas-cafe-abc123.png',
    'url:https://cdn.example.com/old.png']);
  const msgs = [
    { role: 'assistant', text: '旧图', media: [{ kind: 'image',
      source: { type: 'http', url: 'https://cdn.example.com/old.png' } }] },
    { role: 'user', text: '画张圣诞咖啡馆', media: [] },
    { role: 'assistant', text: '老公，圣诞咖啡馆画好啦', media: [imgDaemon] },
  ];
  assert.strictEqual(historyExtrasMedia(msgs, seen).length, 0,
    'already-seen live image + old-turn image are not re-emitted');
  const seen2 = new Set();
  const extra = historyExtrasMedia(msgs, seen2);
  assert.strictEqual(extra.length, 1, 'only just-finished turn media surfaces');
  assert.strictEqual(historyExtrasMedia(msgs, seen2).length, 0, 'second call deduped');
}

// frontend wiring: replay/media/render dedupe
assert(app.includes("['done', 'error', 'result', 'media', 'phase'].includes(ev)"),
  'SSE replay dedupes media + phase events');
assert(app.includes("pushMediaUnique(groupMedia[d.id + ':' + (d.stage || '')]") &&
  app.includes('pushMediaUnique(replyMedia'), 'collected media deduped before cache');
assert(app.includes('SistersCache.sameMessage(prev, candidate)') &&
  app.includes('SistersCache.isTextCopy(prev, candidate)'),
  'addMsg matches rendered bubble by cross-shape identity');
assert(app.includes('dataset.mediaKeys') && app.includes('const present = [...bubble._mediaArea'),
  'appendMedia refuses duplicate image in same bubble');
assert(read('lib/muse.js').includes('key: c.dedupKey'),
  'media candidate carries stable dedup key to frontend');

console.log('triplication.test.js OK');
