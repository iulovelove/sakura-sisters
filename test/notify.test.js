// Bark notify dedupe / suppression / rate-limit decision logic.
const assert = require('assert');
const N = require('../lib/notify');

const t0 = 1_700_000_000_000;
const d = N.createDecider({});
assert.deepStrictEqual(d.consider({ key: 'k1', sisterId: 'moli', now: t0 }), { push: true });
assert.strictEqual(d.consider({ key: 'k1', sisterId: 'moli', now: t0 + 1000 }).reason, 'duplicate',
  'same message never pushes twice');
// per-sister rate limit, but other sisters unaffected
assert.strictEqual(d.consider({ key: 'k2', sisterId: 'moli', now: t0 + 30e3 }).reason, 'rate-sister');
assert.strictEqual(d.consider({ key: 'k3', sisterId: 'xiaolin', now: t0 + 30e3 }).push, true);
assert.strictEqual(d.consider({ key: 'k4', sisterId: 'moli', now: t0 + 121e3 }).push, true,
  'after gap it pushes again');
// suppressed messages are marked seen and never re-fire
assert.strictEqual(d.consider({ key: 'k5', sisterId: 'takagi', now: t0, present: true }).reason, 'tab-open');
assert.strictEqual(d.consider({ key: 'k5', sisterId: 'takagi', now: t0 + 999e3 }).reason, 'duplicate');
assert.strictEqual(d.consider({ key: 'k6', sisterId: 'takagi', now: t0, ownReply: true }).reason, 'own-reply');
// baseline marking
d.markSeen('base', t0);
assert.strictEqual(d.consider({ key: 'base', sisterId: 'takagi', now: t0 + 999e3 }).reason, 'duplicate');

// global hourly cap
const d2 = N.createDecider({}, { perSisterGapMs: 0, globalPerHour: 2 });
assert.strictEqual(d2.consider({ key: 'a', sisterId: 'moli', now: t0 }).push, true);
assert.strictEqual(d2.consider({ key: 'b', sisterId: 'moli', now: t0 + 1 }).push, true);
assert.strictEqual(d2.consider({ key: 'c', sisterId: 'moli', now: t0 + 2 }).reason, 'rate-global');
assert.strictEqual(d2.consider({ key: 'd', sisterId: 'moli', now: t0 + 3601e3 }).push, true,
  'cap window slides');

// message keys: id > seq > content hash; stable for same message
assert.strictEqual(N.messageKey('moli', 's1', { id: 'm9', text: 'x' }), 'moli:s1:m9');
assert.strictEqual(N.messageKey('moli', 's1', { seq: 7, text: 'x' }), 'moli:s1:seq7');
assert.strictEqual(
  N.messageKey('moli', 's1', { ts: 5, text: '你好' }),
  N.messageKey('moli', 's1', { ts: 5, text: '你好' }));
assert.notStrictEqual(
  N.messageKey('moli', 's1', { ts: 5, text: '你好' }),
  N.messageKey('moli', 's1', { ts: 6, text: '你好' }));

assert.strictEqual(N.snippet('**你好** [[hatch_widget:widget-abc]] 世界'), '你好 世界');
assert.strictEqual(N.snippet(''), '发来一条新消息');
assert.ok(N.snippet('长'.repeat(200)).length <= 91);

const url = N.barkUrl('KEY', '墨璃发来消息', '你好 世界', 'https://sisters.example/');
assert.ok(url.startsWith('https://api.day.app/KEY/'));
assert.ok(url.includes(encodeURIComponent('墨璃发来消息')));
assert.ok(url.includes('url=' + encodeURIComponent('https://sisters.example/')));

console.log('notify test OK');
