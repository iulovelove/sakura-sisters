// 切后台再回来串行/跳旧记录/重复 regression（老公 2026-12-26 追问）:
// 发语音 -> 切出 APP -> 回复进行中/完成后切回来，历史对账整包重投
// 多次（visibilitychange warm + focus + 重连），断言无重复无串行。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cache = require('../public/cache');
const { dedupeHistoryMessages, coalesceHistorySegments } = require('../lib/muse');
const T0 = 1_700_000_000_000;
const voice = { kind: 'audio', mime: 'audio/webm', name: '语音-1700000000000.webm',
  size: 4321, source: { type: 'daemon', path: 'workspace/user/files/语音-1700000000000.webm' },
  key: 'daemon:workspace/user/files/语音-1700000000000.webm' };
const img = { kind: 'image', mime: 'image/webp', name: 'sisters-dynamic.webp',
  source: { type: 'daemon', path: 'workspace/imagine_media/sisters-dynamic.webp' },
  key: 'daemon:workspace/imagine_media/sisters-dynamic.webp' };
const LONG = '听见啦老公，你说得对，我之前偷懒了，每次五个人排排坐。以后我换姿势换动作，不再一个模板啦。';
const ECHO = '为什么发的图片每次都是同一个姿势啊\n\n请查看并处理我上传的附件。';
// 服务端历史整包（切回来时 after_seq 重叠窗口重投的就是这个）
const history = [
  { role: 'user', text: '', id: 'u1', seq: 10, ts: T0, media: [voice] },
  { role: 'assistant', text: LONG, id: 'a1', seq: 11, ts: T0 + 40e3, media: [img] },
  { role: 'user', text: ECHO, id: 'u2', seq: 12, ts: T0 + 50e3, media: [voice] },
  { role: 'assistant', text: '五姐妹动态合照', id: 'a2', seq: 13, ts: T0 + 55e3, media: [img] },
];
// 本地已渲染: 乐观语音条 + 流式长回复（client ts 偏晚，模拟时钟偏差）
let cur = [
  { role: 'user', who: 'me', text: '', clientMsgId: 'c1', ts: T0 + 90e3, media: [voice] },
  { role: 'assistant', who: 'xiaolin', text: LONG, ts: T0 + 95e3, media: [img] },
];
for (let round = 1; round <= 3; round++) {
  cur = cache.mergeMessages(cur, history);
  assert.strictEqual(cur.length, 2, `round ${round}: no duplicate bubbles`);
  assert.strictEqual(cur[0].role, 'user', `round ${round}: voice first, no 串行`);
  assert.ok(cur[1].text.includes('听见啦老公'), `round ${round}: long reply kept`);
  assert.strictEqual(cur[1].media.length, 1, `round ${round}: image once`);
  assert.ok(!cur.some(m => (m.text || '').includes('请查看并处理')),
    `round ${round}: transcript echo never pops`);
}
// 服务端层同一整包也只剩两条
const server = coalesceHistorySegments(dedupeHistoryMessages(history));
assert.strictEqual(server.length, 2, 'server history deduped');
// 文字消息切回来重投不重复；新消息正常进来且顺序按 seq
cur = cache.mergeMessages(cur, [
  { role: 'user', text: '在吗', id: 'u3', seq: 14, ts: T0 + 60e3 },
  { role: 'assistant', text: '在呀老公', id: 'a3', seq: 15, ts: T0 + 65e3 },
]);
cur = cache.mergeMessages(cur, history);
assert.strictEqual(cur.length, 4, 'new text pair survives, old payload still deduped');
assert.deepStrictEqual(cur.map(m => m.seq), [12, 13, 14, 15],
  'order by server seq despite client ts skew');
// 群聊形态: 同图短标题 + 长文重投折叠，stage 不同不折叠
const group = cache.dedupeMessages([
  { role: 'assistant', who: 'xiaolin', stage: 'work', text: LONG, ts: T0, media: [img] },
  { role: 'user', who: 'me', text: '好看', ts: T0 + 5e3 },
  { role: 'assistant', who: 'xiaolin', stage: 'work', text: '五姐妹动态合照', ts: T0 + 8e3, media: [img] },
]);
assert.strictEqual(group.length, 2, 'group replay folds');
// 渲染层 addMsg 必须用全套去重谓词（增量渲染不新弹气泡）
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
for (const fn of ['isReplayCopy(prev, candidate', 'isMediaReplayCopy(prev, candidate',
  'isDuplicateVoiceBar(prev, candidate)', 'isVoiceTranscriptEcho(candidate)'])
  assert(app.includes(fn), 'addMsg dedupe wiring ' + fn);
console.log('background-return ok');
// 溟月审查负例: 真打套话不吞、同录音隔久重发保留、不同 clientMsgId 保留
const typed = cache.mergeMessages([], [
  { role: 'user', who: 'me', text: '请查看并处理我上传的附件。', id: 't1', seq: 1, ts: T0 },
]);
assert.strictEqual(typed.length, 1, 'typed boilerplate kept');
assert.ok(typed[0].text.includes('请查看'), 'typed boilerplate text intact');
const resend = cache.mergeMessages(
  [{ role: 'user', who: 'me', text: '', id: 'v1', seq: 1, ts: T0, media: [voice] }],
  [{ role: 'user', who: 'me', text: '', id: 'v2', seq: 9, ts: T0 + 10 * 60e3, media: [voice] }]);
assert.strictEqual(resend.length, 2, 'same recording resent later kept');
const twoSends = cache.mergeMessages(
  [{ role: 'user', who: 'me', text: '', clientMsgId: 'c-a', ts: T0, media: [voice] }],
  [{ role: 'user', who: 'me', text: '', clientMsgId: 'c-b', ts: T0 + 5e3, media: [voice] }]);
assert.strictEqual(twoSends.length, 2, 'distinct clientMsgId sends kept');
const serverTyped = dedupeHistoryMessages([
  { role: 'user', text: '请查看并处理我上传的附件。', id: 't1', seq: 1, ts: T0 },
]);
assert.strictEqual(serverTyped.length, 1, 'server typed boilerplate kept');
assert.ok(serverTyped[0].text.includes('请查看'), 'server typed text intact');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
for (const ev of ["'pageshow', resumeSync", "'focus', resumeSync", "'online', resumeSync"])
  assert(appSrc.includes(ev), 'resume entry ' + ev);
console.log('mingyue-negative ok');
// 溟月 M3: 折叠保留短标题文字; M1: 回声折叠后紧邻真新消息不丢
const preserved = cache.mergeMessages(
  [{ role: 'assistant', who: 'xiaolin', text: LONG, ts: T0, media: [img] }],
  [{ role: 'assistant', who: 'xiaolin', text: '五姐妹动态合照', id: 'a9', seq: 20, ts: T0 + 15e3, media: [img] }]);
assert.strictEqual(preserved.length, 1, 'M3 one bubble');
assert.ok(preserved[0].text.includes('五姐妹动态合照'), 'M3 caption text preserved');
const adjacent = cache.mergeMessages(
  [{ role: 'user', who: 'me', text: '', clientMsgId: 'c1', ts: T0, media: [voice] }],
  [
    { role: 'user', who: 'me', text: ECHO, id: 'u2', seq: 12, ts: T0 + 5e3, media: [voice] },
    { role: 'assistant', who: 'xiaolin', text: '新回复别丢', id: 'a3', seq: 13, ts: T0 + 9e3 },
  ]);
assert.strictEqual(adjacent.length, 2, 'M1 adjacent new message kept');
assert.ok(adjacent[1].text.includes('新回复别丢'), 'M1 adjacent text intact');
assert(appSrc.includes('cursor.maxSeq + 1'), 'M5 gap detection wired');
console.log('mingyue-m3m5 ok');
// 溟月 M5 缺口场景: 游标100 窗口首条150, 递增补拉后衔接
assert(appSrc.includes('for (const lim of [120, 300, 500])'), 'M5 loop refetch');
assert(appSrc.includes('Math.min(...seqs) <= cursor.maxSeq + 1'), 'M5 continuity check');
const gapMerged = cache.mergeMessages(
  [{ role: 'user', who: 'me', text: '旧', id: 'g100', seq: 100, ts: T0 }],
  [101, 120, 150].map(n => ({ role: 'assistant', who: 'xiaolin', text: '第' + n + '条补拉回来的完整消息内容在这里哦老公', id: 'g' + n, seq: n, ts: T0 + n * 60000 })));
assert.deepStrictEqual(gapMerged.map(m => m.seq), [100, 101, 120, 150], 'M5 merged order continuous');
// 溟月 M6 并发: warming 锁 + finally 释放接线
assert(appSrc.includes('if (warming ||'), 'M6 warming lock');
assert(/finally\s*\{[^}]*warming = false/.test(appSrc), 'M6 lock released in finally');
console.log('mingyue-m5loop ok');
