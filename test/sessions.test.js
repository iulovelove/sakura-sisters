// Session list mapping: primary + threads + archived all kept, deleted dropped.
const assert = require('assert');
const { mapSessions } = require('../lib/muse');

const rows = [
  { session_id: 'side1', title: '旁聊一', is_thread: true, updated_at_ms: 300, unread_count: 2 },
  { session_id: 'main', title: '主', is_primary: true, updated_at_ms: 100, unread_count: 6 },
  { session_id: 'arch', title: '旧', is_thread: true, archived: true, updated_at_ms: 50 },
  { session_id: 'gone', title: '删', deleted: true, updated_at_ms: 400 },
  { session_id: 'pin', title: '置顶', is_thread: true, pinned: true, updated_at_ms: 10 },
];
const out = mapSessions(rows);
assert.strictEqual(out.length, 4, 'deleted dropped, archived kept');
assert.strictEqual(out[0].id, 'pin', 'pinned first');
const main = out.find(s => s.id === 'main');
assert.ok(main.isPrimary && !main.isThread && main.unread === 6 && main.updatedAt === 100);
const side = out.find(s => s.id === 'side1');
assert.ok(side.isThread && side.unread === 2);
assert.ok(out.find(s => s.id === 'arch').archived, 'archived flagged for collapsed UI');
assert.deepStrictEqual(mapSessions([]), []);
assert.deepStrictEqual(mapSessions(null), []);
console.log('sessions test OK');
