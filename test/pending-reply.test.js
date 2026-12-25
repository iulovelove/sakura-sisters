// Delivered-but-timed-out send: the ⏳ waiting placeholder must be
// replaced by the late reply when it syncs in — never sit above her
// real replies as a stale （发送失败：等待回复超时） bubble.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createCache, mergeMessages, dedupeMessages, cleanMessages,
  countNewAssistant } = require('../public/cache');

const T0 = 1_700_000_000_000;
// Screenshot scenario: user sends, reply times out, then TWO real
// replies arrive via history sync.
{
  const cached = [
    { role: 'user', text: '准备下班了哦', clientMsgId: 'c1', ts: T0 },
    { role: 'assistant', who: 'xiaolin', text: '', pendingReply: true,
      turnId: 'c1', ts: T0 + 1000 },
  ];
  const merged = mergeMessages(cached, [
    { role: 'user', text: '准备下班了哦', id: 'u1', seq: 10, ts: T0 },
    { role: 'assistant', who: 'xiaolin', text: '我也会去告诉 Takagi 姐姐一声。',
      id: 'a1', seq: 11, ts: T0 + 60e3 },
    { role: 'assistant', who: 'xiaolin', text: '老公，我已经告诉 Takagi 姐姐圣诞卡和早安语音都齐啦。',
      id: 'a2', seq: 12, ts: T0 + 120e3 },
  ]);
  assert(!merged.some(m => m.pendingReply), 'placeholder replaced, not left stale');
  assert.deepStrictEqual(merged.map(m => m.text), [
    '准备下班了哦',
    '我也会去告诉 Takagi 姐姐一声。',
    '老公，我已经告诉 Takagi 姐姐圣诞卡和早安语音都齐啦。',
  ]);
}
// Placeholder survives cache roundtrip while reply still missing, and
// refetched OLD history does not eat it.
{
  const st = { _m: new Map(),
    getItem(k) { return this._m.get(k) || null; },
    setItem(k, v) { this._m.set(k, v); } };
  const c = createCache(st);
  c.setHistory('xiaolin', 's1', [
    { role: 'assistant', who: 'xiaolin', text: '旧回复', id: 'a0', seq: 5, ts: T0 - 3600e3 },
    { role: 'user', text: '准备下班了哦', clientMsgId: 'c1', ts: T0 },
    { role: 'assistant', who: 'xiaolin', text: '', pendingReply: true, turnId: 'c1', ts: T0 + 1000 },
  ]);
  const back = createCache(st).getHistory('xiaolin', 's1');
  assert(back.some(m => m.pendingReply), 'placeholder persists across reload');
  const merged = mergeMessages(back, [
    { role: 'assistant', who: 'xiaolin', text: '旧回复', id: 'a0', seq: 5, ts: T0 - 3600e3 },
  ]);
  assert(merged.some(m => m.pendingReply), 'old history refetch keeps placeholder');
  // …and the late reply (higher seq) resolves it.
  const healed = mergeMessages(merged, [
    { role: 'assistant', who: 'xiaolin', text: '来啦老公', id: 'a9', seq: 9, ts: T0 + 90e3 },
  ]);
  assert(!healed.some(m => m.pendingReply));
  assert.strictEqual(healed[healed.length - 1].text, '来啦老公');
}
// Persisted stale list (placeholder + real reply after it) self-heals.
{
  const out = dedupeMessages([
    { role: 'user', text: 'hi', ts: T0 },
    { role: 'assistant', who: 'moli', text: '', pendingReply: true, turnId: 'c2', ts: T0 + 1 },
    { role: 'assistant', who: 'moli', text: '真回复', id: 'a1', seq: 3, ts: T0 + 60e3 },
  ]);
  assert(!out.some(m => m.pendingReply));
  assert.strictEqual(cleanMessages(out).length, 2);
}
// Group placeholder: real reply with same turnId replaces it.
{
  const merged = mergeMessages(
    [{ who: 'xiaolin', text: '', pendingReply: true, turnId: 't1', stage: '', ts: T0 }],
    [{ who: 'xiaolin', text: '群聊真回复', turnId: 't1', stage: '', ts: T0 + 60e3 }]);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].text, '群聊真回复');
  assert(!merged[0].pendingReply);
}
// Placeholder never counts as unread; other sister's reply doesn't eat it.
{
  assert.strictEqual(countNewAssistant([
    { role: 'assistant', who: 'xiaolin', text: '', pendingReply: true }]), 0);
  const merged = mergeMessages(
    [{ role: 'assistant', who: 'xiaolin', text: '', pendingReply: true, turnId: 'c1', ts: T0 }],
    [{ role: 'assistant', who: 'moli', text: '墨璃的回复', id: 'a1', seq: 2, ts: T0 + 60e3 }]);
  assert(merged.some(m => m.pendingReply), 'other sister reply keeps placeholder');
}
// UI wording: delivered timeout is 等待中， never 发送失败.
{
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert(app.includes("d.code === 'REPLY_TIMEOUT'"), 'single chat branches on timeout code');
  assert(app.includes('typing-dots') && !app.includes('还在回复…消息已发送'), 'waiting shows typing dots, no ⏳ wording');
  assert(!app.includes('回复超时（消息已发送'), 'no stale timeout-failure wording');
  assert(app.includes('data-pending-reply'), 'DOM placeholder marker wired');
}
// Old messages syncing back must slot into their original place, not
// append below the user's newest message （旧消息串到新消息下面）.
{
  const { sortMessages } = require('../public/cache');
  const cached = [
    { role: 'user', text: '准备下班了哦', clientMsgId: 'c9', ts: T0 + 3600e3 },
    { role: 'assistant', who: 'xiaolin', text: '', pendingReply: true, turnId: 'c9', ts: T0 + 3601e3 },
  ];
  const merged = mergeMessages(cached, [
    { role: 'assistant', who: 'xiaolin', text: '我也会去告诉 Takagi 姐姐一声。', id: 'old1', seq: 40, ts: T0 },
    { role: 'assistant', who: 'xiaolin', text: '圣诞卡和早安语音都齐啦。', id: 'old2', seq: 41, ts: T0 + 60e3 },
  ]);
  assert.deepStrictEqual(merged.map(m => m.text), [
    '我也会去告诉 Takagi 姐姐一声。', '圣诞卡和早安语音都齐啦。', '准备下班了哦', '',
  ], 'old messages back in chronological place, placeholder still last');
  assert(merged[3].pendingReply, 'old replies do not eat the placeholder');
  // Persisted wrong-order list heals on read.
  const healed = dedupeMessages([
    { role: 'user', text: '准备下班了哦', ts: T0 + 3600e3 },
    { role: 'assistant', who: 'xiaolin', text: '旧消息一', id: 'o1', seq: 1, ts: T0 },
    { role: 'assistant', who: 'xiaolin', text: '旧消息二', id: 'o2', seq: 2, ts: T0 + 60e3 },
  ]);
  assert.deepStrictEqual(healed.map(m => m.text),
    ['旧消息一', '旧消息二', '准备下班了哦']);
  // Genuinely new message still appends at the bottom; stable ties keep order.
  const appended = mergeMessages(healed, [
    { role: 'assistant', who: 'xiaolin', text: '新回复', id: 'n1', seq: 99, ts: T0 + 3700e3 }]);
  assert.strictEqual(appended[appended.length - 1].text, '新回复');
  assert.deepStrictEqual(sortMessages([
    { text: 'b', ts: T0 }, { text: 'a', ts: T0 }]).map(m => m.text), ['b', 'a']);
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert(app.includes('wrapsInOrder'), 'incremental render reorders DOM to merged order');
}
console.log('pending-reply ok');
