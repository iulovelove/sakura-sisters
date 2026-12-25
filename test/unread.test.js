// Unread badge regression: upstream unread_count never clears when a
// session is read inside 小筑, so 旁聊1/主聊天4 stuck after reading.
// Local persisted read cursor + only-new-assistant counting fixes it.
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const cache = require('../public/cache');
const app = fs.readFileSync(path.join(__dirname, '..', 'public/app.js'), 'utf8');

// displayUnread vs persisted baseline
{
  const sess = (unread, updatedAt) => ({ id: 's1', unread, updatedAt });
  assert.strictEqual(cache.displayUnread(sess(4, 100), null), 4, 'never opened shows server count');
  const cur = { unread: 4, updatedAt: 100 };
  assert.strictEqual(cache.displayUnread(sess(4, 100), cur), 0, 'read完重开无红点');
  assert.strictEqual(cache.displayUnread(sess(4, 200), cur), 0, 'own send bumps updatedAt, not unread');
  assert.strictEqual(cache.displayUnread(sess(6, 200), cur), 2, 'only growth beyond baseline lights');
  assert.strictEqual(cache.displayUnread(sess(0, 200), cur), 0, 'server cleared');
  assert.strictEqual(cache.displayUnread(sess(1, 200), cur), 1, 'reset elsewhere then new message lights');
  assert.strictEqual(cache.displayUnread(sess(1, 100), cur), 0, 'stale snapshot does not relight');
}

// cursor persists across cache instances (reopen app/list)
{
  const st = { _m: new Map(), getItem(k) { return this._m.get(k) || null; },
    setItem(k, v) { this._m.set(k, v); } };
  const c1 = cache.createCache(st);
  c1.setSessions('takagi', [{ id: 's1', title: '管理三姐妹', unread: 1, updatedAt: 100, isThread: true }]);
  c1.markRead('takagi', 's1', { unread: 1, updatedAt: 100 }, 42);
  const c2 = cache.createCache(st); // reopen
  const listed = c2.getSessions('takagi')[0];
  assert.strictEqual(listed.unread, 1, 'session meta persisted');
  assert.strictEqual(cache.displayUnread(listed, c2.getReadCursor('takagi', 's1')), 0,
    'reopened list has no red dot after reading');
  assert.strictEqual(c2.getReadCursor('takagi', 's1').seq, 42, 'seq cursor persisted');
  // genuinely new message after that lights again
  assert.strictEqual(cache.displayUnread({ unread: 2, updatedAt: 300 },
    c2.getReadCursor('takagi', 's1')), 1);
}

// sync counts only truly new assistant messages
{
  const fresh = [
    { role: 'user', text: '老公自己发的' },
    { role: 'user', text: '[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n- 秘密\n[/共享记忆]\n\n原话' },
    { role: 'assistant', text: '[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n- 秘密\n[/共享记忆]' },
    { role: 'assistant', text: '姐姐新回复' },
    { who: 'moli', text: '墨璃回复' },
  ];
  assert.strictEqual(cache.countNewAssistant(fresh), 2,
    'own + shared-memory injection do not count');
  assert.strictEqual(cache.countNewAssistant([]), 0);
}

// frontend wiring: enter clears, viewing marks, group-seen marks,
// rail unread only from new assistant outside group view
assert(app.includes('markSessionRead(view, b.dataset.session)'), 'session click clears');
assert(app.includes('markSessionRead(v); renderSessionList()'), 'entering view clears');
assert(app.includes('SistersCache.displayUnread(s, chatCache.getReadCursor(view, s.id))'),
  'list badge filtered by read cursor');
assert(app.includes('currentSession[view] === s.id ? 0'), 'open session never badges');
assert(app.includes('countNewAssistant(fresh)') && app.includes("view !== 'group'"),
  'rail unread only new assistant, not group-seen replies');
assert(app.includes('markRead: true'), 'group replies seen in group mark sessions read');

console.log('unread.test.js OK');
