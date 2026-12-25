const assert = require('assert');
const { createCache, cleanMessages, signature, KEY } = require('../public/cache');

function memStorage(limit = Infinity) {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (v.length > limit) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
      map.set(k, v);
    },
    _map: map,
  };
}

// roundtrip sessions + history + group + current/view
{
  const st = memStorage();
  const c = createCache(st);
  c.setSessions('takagi', [{ id: 's1', title: '早安' }, { id: 's2', title: 'x'.repeat(500) }]);
  c.setHistory('takagi', 's1', [
    { role: 'user', text: 'hi', ts: 1 },
    { role: 'assistant', text: 'hello', media: [
      { kind: 'image', name: 'a.png', source: { type: 'daemon', path: '/tmp/a.png' } },
      { kind: 'image', name: 'b.png', source: { type: 'local', url: 'blob:xyz' } },
      { kind: 'image', name: 'c.png', source: { type: 'data', url: 'data:image/png;base64,AAAA' } },
    ] },
  ]);
  c.appendGroup([{ who: 'me', text: '群聊一句' }, { who: 'moli', text: '接话' }]);
  c.setCurrent('takagi', 's1'); c.setView('moli');

  const c2 = createCache(st); // reload from storage
  assert.strictEqual(c2.getSessions('takagi')[0].title, '早安');
  assert(c2.getSessions('takagi')[1].title.length <= 200);
  const h = c2.getHistory('takagi', 's1');
  assert.strictEqual(h.length, 2);
  assert.strictEqual(h[1].media.length, 1); // blob/data media dropped
  assert.strictEqual(h[1].media[0].source.type, 'daemon');
  assert.deepStrictEqual(c2.getGroup().map(m => m.who), ['me', 'moli']);
  assert.strictEqual(c2.getCurrent().takagi, 's1');
  assert.strictEqual(c2.getView(), 'moli');
  assert.strictEqual(c2.getHistory('moli', 'nope'), null);
  assert.strictEqual(c2.getSessions('xiaolin'), null);
}

// appendHistory + caps
{
  const c = createCache(memStorage());
  c.setHistory('moli', 's1', [{ role: 'user', text: 'a' }]);
  c.appendHistory('moli', 's1', [{ role: 'assistant', text: 'b' }]);
  assert.deepStrictEqual(c.getHistory('moli', 's1').map(m => m.text), ['a', 'b']);
  const many = Array.from({ length: 500 }, (_, i) => ({ role: 'user', text: 'm' + i }));
  c.setHistory('moli', 's2', many);
  assert.strictEqual(c.getHistory('moli', 's2').length, 200);
  assert.strictEqual(c.getHistory('moli', 's2')[199].text, 'm499');
}

// histories count cap: oldest pruned
{
  const c = createCache(memStorage());
  for (let i = 0; i < 20; i++) {
    c.setHistory('takagi', 's' + i, [{ role: 'user', text: 'x' }]);
    c._data().histories['takagi:s' + i].t = i; // deterministic age
  }
  c.setHistory('takagi', 'newest', [{ role: 'user', text: 'y' }]);
  assert(Object.keys(c._data().histories).length <= 15);
  assert(c.getHistory('takagi', 'newest'));
  assert.strictEqual(c.getHistory('takagi', 's0'), null);
}

// quota guard: tiny storage must not throw
{
  const c = createCache(memStorage(200));
  c.setHistory('takagi', 's1', [{ role: 'user', text: 'x'.repeat(5000) }]);
  c.setSessions('takagi', [{ id: 's1', title: 't' }]);
  c.appendGroup([{ who: 'me', text: 'hi' }]);
}

// corrupt / wrong-version storage -> empty cache, no throw
{
  const st = memStorage(); st._map.set(KEY, '{not json');
  assert.strictEqual(createCache(st).getSessions('takagi'), null);
  const st2 = memStorage(); st2._map.set(KEY, JSON.stringify({ v: 999, sessions: { takagi: { list: [] } } }));
  assert.strictEqual(createCache(st2).getSessions('takagi'), null);
  assert.strictEqual(createCache(null).getGroup().length, 0);
}

// clearAccount only clears that sister
{
  const c = createCache(memStorage());
  c.setSessions('takagi', [{ id: 's1', title: 'a' }]);
  c.setSessions('moli', [{ id: 's2', title: 'b' }]);
  c.setHistory('takagi', 's1', [{ role: 'user', text: 'a' }]);
  c.setHistory('moli', 's2', [{ role: 'user', text: 'b' }]);
  c.clearAccount('takagi');
  assert.strictEqual(c.getSessions('takagi'), null);
  assert.strictEqual(c.getHistory('takagi', 's1'), null);
  assert(c.getSessions('moli'));
}

// signature change detection
{
  const a = [{ text: 'hi' }, { text: 'hello' }];
  assert.strictEqual(signature(a), signature([{ text: 'hi' }, { text: 'hello' }]));
  assert.notStrictEqual(signature(a), signature([...a, { text: 'more' }]));
  assert.notStrictEqual(signature(a), signature([{ text: 'hi' }, { text: 'hello!' }]));
  assert.strictEqual(cleanMessages([{ text: '' }, null, { text: 'ok' }]).length, 1);
}

console.log('cache.test.js OK');

{
  const local = new Map();
  const storage = { getItem: k => local.get(k), setItem: (k, v) => local.set(k, v) };
  const create = () => require('../public/cache').createCache(storage);
  const c = create();
  const rows = [{ role: 'user', text: '旧记录' }];
  c.setHistory('moli', 'a', rows);
  c.setHistory('moli', 'b', rows);
  c.setGroup(rows);
  c.applyClears({ 'moli:a': 100 });
  assert.equal(create().getHistory('moli', 'a'), null);
  assert.equal(create().getHistory('moli', 'b').length, 1);
  c.applyClears({ group: 101 });
  assert.deepEqual(create().getGroup(), []);
  c.applyClears({ all: 102 });
  assert.equal(create().getHistory('moli', 'b'), null);
  c.setHistory('moli', 'a', [{ role: 'user', text: '新记录' }]);
  c.applyClears({ all: 102 });
  assert.equal(create().getHistory('moli', 'a')[0].text, '新记录');
}
