// 语音回声 regression （老公 2026-12-26 截图）: 发语音姐姐回复后，
// 历史对账又弹出之前语音的转文字气泡（+语音条重复）。上游把自动转写
// 拼上空文本附件套话回流，服务端历史层 + 前端合并层双重折叠。
// 另：录音松手直接发语音条，不进附件托盘。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cache = require('../public/cache');
const { dedupeHistoryMessages } = require('../lib/muse');

const T0 = 1_700_000_000_000;
const TRANSCRIPT = '我昨天怎么好像没收到你的振动提醒啊 你有设置振动提醒吗 那滴血糖了这么久';
const ECHO = TRANSCRIPT + '\n\n请查看并处理我上传的附件。';
const voiceMedia = (name = '语音-1700000000000.webm') => ({
  kind: 'audio', mime: 'audio/webm', name, size: 4321,
  source: { type: 'daemon', path: 'workspace/user/files/' + name },
  key: 'daemon:workspace/user/files/' + name,
});

// 截图场景（服务端历史）: 语音条 -> 姐姐回复 -> 转文字回声条目
{
  const msgs = [
    { role: 'user', text: '', id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
    { role: 'assistant', text: '老公，振动提醒设置了。', id: 'a1', seq: 11, ts: T0 + 30e3 },
    { role: 'user', text: ECHO, id: 'u2', seq: 12, ts: T0 + 60e3 },
  ];
  const out = dedupeHistoryMessages(msgs);
  assert.strictEqual(out.length, 2, 'server folds transcript echo into voice bar');
  assert.strictEqual(out[0].media.length, 1, 'voice bar kept');
  assert.strictEqual(out[0].seq, 12, 'cursor advances past echo seq');
  assert.ok(!out.some(m => (m.text || '').includes('请查看并处理')),
    'boilerplate never renders');
}

// 同条目带语音+转写: 只留语音条
{
  const out = dedupeHistoryMessages([
    { role: 'user', text: ECHO, id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
  ]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].text, '', 'transcript shed, voice bar only');
  assert.strictEqual(out[0].media.length, 1);
}

// 历史里语音条同文件重复（新 id/seq）只留一条；连发两条不同语音不误杀
{
  const dup = dedupeHistoryMessages([
    { role: 'user', text: '', id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
    { role: 'user', text: '', id: 'u2', seq: 11, ts: T0 + 5e3, media: [voiceMedia()] },
  ]);
  assert.strictEqual(dup.length, 1, 'duplicate voice bar folded');
  const two = dedupeHistoryMessages([
    { role: 'user', text: '', id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
    { role: 'user', text: '', id: 'u2', seq: 11, ts: T0 + 20e3,
      media: [voiceMedia('语音-1700000020000.webm')] },
  ]);
  assert.strictEqual(two.length, 2, 'two real voice messages survive');
}

// 打字+语音（无套话后缀）文字保留
{
  const out = dedupeHistoryMessages([
    { role: 'user', text: '听听这个', id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
  ]);
  assert.strictEqual(out[0].text, '听听这个', 'typed caption kept');
}

// 前端合并: 乐观语音气泡 + 姐姐回复 + 历史转写回声 -> 不新增气泡
{
  const existing = [
    { role: 'user', who: 'me', text: '', clientMsgId: 'c1', ts: T0,
      media: [{ kind: 'audio', mime: 'audio/webm', name: '语音-1700000000000.webm',
        size: 4321, source: { type: 'upload', id: 'up1' } }] },
    { role: 'assistant', who: 'takagi', text: '老公，振动提醒设置了。', ts: T0 + 30e3 },
  ];
  const merged = cache.mergeMessages(existing, [
    { role: 'user', text: ECHO, id: 'u2', seq: 12, ts: T0 + 60e3 },
  ]);
  assert.strictEqual(merged.length, 2, 'merge folds transcript echo');
  assert.ok(!merged.some(m => (m.text || '').includes('振动提醒啊')),
    'transcript bubble gone');
  // 历史语音条副本（改名、无共享 key）也不重复出条
  const merged2 = cache.mergeMessages(existing, [
    { role: 'user', text: '', id: 'u1', seq: 10, ts: T0 + 2e3,
      media: [{ kind: 'audio', mime: 'audio/webm', name: 'renamed.webm',
        source: { type: 'daemon', path: 'workspace/user/files/renamed.webm' } }] },
  ]);
  assert.strictEqual(merged2.length, 2, 'renamed history voice bar folds into optimistic');
  assert.strictEqual(merged2[0].seq, 10, 'optimistic bar adopts server seq');
  // 已对账的语音条不吞下一条真语音
  const merged3 = cache.mergeMessages(merged2, [
    { role: 'user', text: '', id: 'u3', seq: 13, ts: T0 + 90e3,
      media: [{ kind: 'audio', mime: 'audio/webm', name: '语音-1700000090000.webm',
        source: { type: 'daemon', path: 'workspace/user/files/语音-1700000090000.webm' } }] },
  ]);
  assert.strictEqual(merged3.length, 3, 'second real voice survives after reconcile');
}

// 已持久化缓存自愈: 语音条+回复+转写气泡 -> 两条
{
  const healed = cache.dedupeMessages([
    { role: 'user', who: 'me', text: '', ts: T0, media: [voiceMedia()] },
    { role: 'assistant', who: 'takagi', text: '老公，振动提醒设置了。', ts: T0 + 30e3 },
    { role: 'user', who: 'me', text: ECHO, ts: T0 + 60e3 },
  ]);
  assert.strictEqual(healed.length, 2, 'persisted echo heals on load');
}

// 录音松手直发: 不进附件托盘、无「点发送」步骤
{
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(!app.includes('语音已加入附件'), 'no attachment step toast');
  assert.ok(app.includes('sendVoiceFile(file)'), 'release sends voice directly');
  assert.ok(app.includes("addEventListener('pointerup'"), 'hold-to-talk release handler');
  assert.ok(app.includes('松手直接发'), 'direct-send path documented in code');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('松手直接发送'), 'record bar hint says release sends');
}
// 转文字不常驻按钮: 双击/长按语音条出菜单
{
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(!app.includes("className = 'mini-btn voice-to-text'"), 'no resident transcribe button');
  assert.ok(app.includes("addEventListener('dblclick'"), 'double-tap voice bar menu');
  assert.ok(app.includes('长按出菜单'), 'long-press voice bar menu');
  assert.ok(app.includes('voice-menu-text'), 'menu has transcribe option');
}
console.log('voice-echo ok');

// 老公 2026-12-26 12:28 小凛截图完整时间线: 发语音 -> 切后台 ->
// 回来后语音条+转写气泡重复、小凛长文版+短标题版同图回复重复。
// 服务端历史层与前端合并层都必须只剩: 语音条 + 一条回复。
{
  const { coalesceHistorySegments } = require('../lib/muse');
  const img = { kind: 'image', mime: 'image/webp', name: 'sisters-dynamic.webp',
    source: { type: 'daemon', path: 'workspace/imagine_media/sisters-dynamic.webp' },
    key: 'daemon:workspace/imagine_media/sisters-dynamic.webp' };
  const LONG = '听见啦老公，你说得对，我之前偷懒了，每次五个人排排坐。以后我换姿势、换高低、换动作，不再一个模板啦。这张重新拍的。';
  const ECHO2 = '为什么小李你发的图片每次都是同一个姿势 同样五个人坐在那里 你发图片你能不能多想一些姿势啊\n\n请查看并处理我上传的附件。';
  const history = [
    { role: 'user', text: '', id: 'u1', seq: 10, ts: T0, media: [voiceMedia()] },
    { role: 'assistant', text: LONG, id: 'a1', seq: 11, ts: T0 + 40e3, media: [img] },
    { role: 'user', text: ECHO2, id: 'u2', seq: 12, ts: T0 + 50e3, media: [voiceMedia()] },
    { role: 'assistant', text: '五姐妹动态合照', id: 'a2', seq: 13, ts: T0 + 55e3, media: [img] },
  ];
  const server = coalesceHistorySegments(dedupeHistoryMessages(history));
  assert.strictEqual(server.length, 2, 'server: voice bar + one reply only');
  assert.strictEqual(server[0].media[0].kind, 'audio', 'server keeps voice bar');
  assert.ok(server[1].text.includes('听见啦老公'), 'server keeps long reply');
  assert.ok(server[1].text.includes('五姐妹动态合照'), 'short caption preserved in one bubble (溟月 M3)');
  assert.strictEqual(server[1].media.length, 1, 'image once');
  assert.strictEqual(Math.max(...server.map(m => m.seq)), 13, 'cursor passes folded copies');

  // 前端: 已渲染乐观语音+长回复，切后台回来历史对账整包重投
  const existing = [
    { role: 'user', who: 'me', text: '', clientMsgId: 'c1', ts: T0, media: [voiceMedia()] },
    { role: 'assistant', who: 'xiaolin', text: LONG, ts: T0 + 40e3, media: [img] },
  ];
  const merged = cache.mergeMessages(existing, history);
  assert.strictEqual(merged.length, 2, 'frontend merge: no re-pop after background return');
  assert.ok(merged[1].text.includes('听见啦老公'), 'frontend keeps long reply');
  assert.strictEqual(merged[1].media.length, 1, 'frontend image once');
  // 重复投递同一包（断网重连/再次切回）仍然两条
  const again = cache.mergeMessages(merged, history);
  assert.strictEqual(again.length, 2, 'redelivery of same payload stays deduped');
  // 已持久化的重复列表加载自愈
  const healed = cache.dedupeMessages([...existing,
    { role: 'user', who: 'me', text: ECHO2, ts: T0 + 50e3, media: [voiceMedia()] },
    { role: 'assistant', who: 'xiaolin', text: '五姐妹动态合照', ts: T0 + 55e3, media: [img] }]);
  assert.strictEqual(healed.length, 2, 'persisted duplicates heal on load');

  // 保护真重复: 老公明确要求再发、或隔很久同图短标题，都不折叠
  const legit = cache.mergeMessages(existing, [
    { role: 'user', who: 'me', text: '刚才那张再发一遍', ts: T0 + 60e3 },
    { role: 'assistant', who: 'xiaolin', text: '五姐妹动态合照', ts: T0 + 70e3, media: [img] },
  ]);
  assert.strictEqual(legit.length, 4, 'explicit repeat request survives');
  const later = cache.mergeMessages(existing, [
    { role: 'assistant', who: 'xiaolin', text: '五姐妹动态合照', ts: T0 + 2 * 3600e3, media: [img] },
  ]);
  assert.strictEqual(later.length, 3, 'far-apart same image survives');
  // 群聊形态 who+stage: 同图短标题折叠、不同 stage 不折叠
  const group = cache.dedupeMessages([
    { role: 'assistant', who: 'xiaolin', stage: 'work', text: LONG, ts: T0, media: [img] },
    { role: 'assistant', who: 'xiaolin', stage: 'work', text: '五姐妹动态合照', ts: T0 + 5e3, media: [img] },
  ]);
  assert.strictEqual(group.length, 1, 'group same-stage media replay folds');
}
console.log('voice-echo timeline ok');
