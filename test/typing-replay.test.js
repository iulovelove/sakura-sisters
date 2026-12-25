// Send -> reply -> send: history reconcile must never replay the
// previous round, and generation shows typing dots (no ⏳, no partial).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const muse = require('../lib/muse');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const PREFIX = '[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n- [其他] 某条记忆\n[/共享记忆]\n\n';
const t0 = Date.now() - 600000;
const history = [
  { role: 'user', text: '第一条问题', ts: t0, seq: 1 },
  { role: 'assistant', text: '第一条的完整回复，内容很长很长。', ts: t0 + 5000, seq: 2 },
];
// Current round user msg not yet persisted: old code fell back to the
// last user message and returned round 1's reply as round 2's.
assert.strictEqual(
  muse.findTurnInHistory(history, PREFIX + '第二条问题', { afterTs: Date.now() }),
  null, 'unpersisted current round must not replay previous reply');
// Relay wrapper: needle is 老公原话， not the shared wrapper prefix.
assert.strictEqual(
  muse.findTurnInHistory(history,
    PREFIX + '【小筑群聊 · 接力聊天】老公在群聊里说：\n第二条问题\n\n你是 墨璃，第一个回复。',
    { afterTs: Date.now() }),
  null, 'relay wrapper must not match previous round');
// Same text resent later: timestamp guard rejects the old occurrence.
assert.strictEqual(
  muse.findTurnInHistory(history, PREFIX + '第一条问题', { afterTs: Date.now() }),
  null, 'identical text from an earlier round must not match');
// Current round present: returns only its reply, stops at next user msg.
const h2 = [...history,
  { role: 'user', text: '第二条问题', ts: Date.now(), seq: 3 },
  { role: 'assistant', text: '第二条的新回复。', ts: Date.now(), seq: 4 },
  { role: 'user', text: '第三条', ts: Date.now(), seq: 5 },
  { role: 'assistant', text: '第三条回复不许串进来。', ts: Date.now(), seq: 6 }];
const turn = muse.findTurnInHistory(h2, PREFIX + '第二条问题', { afterTs: Date.now() - 1000 });
assert.ok(turn && turn.text.includes('第二条的新回复'), 'current turn found');
assert.ok(!turn.text.includes('第三条'), 'next round must not bleed in');
assert.ok(!turn.text.includes('第一条'), 'previous round must not replay');

// Frontend: typing dots, buffered deltas, no ⏳ bubble text.
const app = read('public/app.js');
assert.ok(app.includes('typing-dots'), 'typing dots rendered');
assert.ok(!/setBubble\(b, `⏳|setBubble\(bubble, `⏳|text = `⏳/.test(app),
  'no ⏳ placeholder bubble text');
assert.ok(app.includes('Buffer only: dots stay until the complete reply lands'),
  'group deltas buffered');
assert.ok(app.includes('buffered server-side; full reply renders once on done'),
  'single deltas buffered');
assert.ok(app.includes("(kb && vv ? vv.offsetTop : 0)"),
  'app-top only pans with keyboard (iOS top bar not pushed down)');
const css = read('public/style.css');
assert.ok(css.includes('@keyframes typing-bounce'), 'dots animate');
assert.ok(css.includes('.main-head-row{gap:6px;flex-wrap:nowrap'),
  'iOS group header stays one row');
console.log('typing-replay.test.js OK');
