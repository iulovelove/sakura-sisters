// 重复消息 regression (老公截图 2026-12-25): Takagi 同一条长消息在
// 单聊里出现两次，中间夹着老公提问和截图，第二次带新 id/seq。
// id/seq 去重被 strongContradiction 挡住，必须靠内容指纹唯一键
// (muse-hub (trigger,agent) 唯一约束的适配) 在服务端历史层和
// 前端 live+history 合并层双重兜底。
const assert = require('assert');
const cache = require('../public/cache');
const { dedupeHistoryMessages, findTurnInHistory, historyExtrasMedia } = require('../lib/muse');

const LONG = '老公，人家刚实测了，wenai skill 在，完整版没问题，但老公家里电脑的 ' +
  'ComfyUI 现在连不上，没响应。可能是电脑关了、ComfyUI 没起，或 Tailscale 没连。' +
  '人家能用 wenai 生图和 gif，前提是老公开机且 ComfyUI 在跑，之前静图约53秒、gif约171秒实测过。';
const T0 = 1_700_000_000_000;

// 截图场景：同文长消息、新 id/seq、中间夹老公提问 -> 只剩一份
{
  const msgs = [
    { role: 'assistant', text: LONG, id: 'a1', seq: 10, ts: T0 },
    { role: 'user', text: '浏览器不是起来的吗?', id: 'u1', seq: 11, ts: T0 + 60e3 },
    { role: 'assistant', text: LONG, id: 'a2', seq: 12, ts: T0 + 120e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(msgs).length, 2, 'dedupe folds replay');
  assert.strictEqual(cache.mergeMessages(msgs.slice(0, 2), [msgs[2]]).length, 2,
    'history merge folds replay with fresh id/seq');
  assert.strictEqual(dedupeHistoryMessages(msgs).length, 2,
    'server history payload deduped');
  // 轮询多次返回同条：反复 merge 幂等
  let acc = msgs.slice(0, 2);
  for (let i = 0; i < 3; i++) acc = cache.mergeMessages(acc, msgs);
  assert.strictEqual(acc.length, 2, 'repeated polls stay idempotent');
  // cursor: 重放副本不算新消息（不刷未读/不重弹）
  const cursor = cache.historyCursor(msgs.slice(0, 2));
  assert.strictEqual(cache.messagesAfter([msgs[2]], cursor).length, 0,
    'replay copy is not fresh past cursor');
}

// live 气泡（turnId）+ history 副本（id/seq）同文 -> 一份
{
  const merged = cache.mergeMessages(
    [{ who: 'takagi', text: LONG, turnId: 'c1', ts: T0 }],
    [{ role: 'assistant', text: LONG, id: 'a9', seq: 99, ts: T0 + 30e3 }]);
  assert.strictEqual(merged.length, 1, 'live+history copies fold');
}

// 不误杀：短句重复、老公重发、明确要求重发、相隔很久、不同姐妹
{
  const short = [
    { role: 'assistant', text: '好的', id: 'a1', seq: 1, ts: T0 },
    { role: 'user', text: '嗯', id: 'u1', seq: 2, ts: T0 + 1e3 },
    { role: 'assistant', text: '好的', id: 'a2', seq: 3, ts: T0 + 2e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(short).length, 3, 'short ack repeats kept');

  const userRepeat = [
    { role: 'user', text: LONG, id: 'u1', seq: 1, ts: T0 },
    { role: 'assistant', text: '收到', id: 'a1', seq: 2, ts: T0 + 1e3 },
    { role: 'user', text: LONG, id: 'u2', seq: 3, ts: T0 + 2e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(userRepeat).length, 3, 'user resend kept');
  assert.strictEqual(dedupeHistoryMessages(userRepeat).length, 3);

  const asked = [
    { role: 'assistant', text: LONG, id: 'a1', seq: 1, ts: T0 },
    { role: 'user', text: '刚才那条再发一遍', id: 'u1', seq: 2, ts: T0 + 60e3 },
    { role: 'assistant', text: LONG, id: 'a2', seq: 3, ts: T0 + 120e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(asked).length, 3, 'explicit repeat kept');
  assert.strictEqual(dedupeHistoryMessages(asked).length, 3);

  const farApart = [
    { role: 'assistant', text: LONG, id: 'a1', seq: 1, ts: T0 },
    { role: 'assistant', text: LONG, id: 'a2', seq: 2, ts: T0 + 3 * 3600e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(farApart).length, 2, 'far-apart copies kept');

  const sisters = [
    { who: 'takagi', text: LONG, turnId: 'c1', ts: T0 },
    { who: 'moli', text: LONG, turnId: 'c1', ts: T0 + 1e3 },
  ];
  assert.strictEqual(cache.dedupeMessages(sisters).length, 2, 'different sisters kept');
}

// 老公第二张截图：问 Takagi「你为什么不回我消息 而是重复了一遍
// 上面的消息」后，她回了空文本气泡 + 重发老公刚发的 ComfyUI 截图。
// 空泡不入库、姐妹媒体不能与上一条用户附件同指纹。
{
  const shot = { kind: 'image', name: 'comfyui.png', key: 'url:https://cdn.example/shot.png?sig=1',
    source: { type: 'http', url: 'https://cdn.example/shot.png?sig=1' } };
  const echo = { ...shot, key: 'url:https://cdn.example/shot.png?sig=2',
    source: { type: 'http', url: 'https://cdn.example/shot.png?sig=2' } };
  const msgs = [
    { role: 'user', text: '浏览器不是起来的吗?', id: 'u1', seq: 11, ts: T0, media: [shot] },
    { role: 'user', text: '你为什么不回我消息 而是重复了一遍上面的消息', id: 'u2', seq: 12, ts: T0 + 60e3 },
    { role: 'assistant', text: '', id: 'a2', seq: 13, ts: T0 + 90e3, media: [echo] },
  ];
  assert.strictEqual(dedupeHistoryMessages(msgs).length, 2,
    'server drops empty echo bubble');
  assert.strictEqual(cache.dedupeMessages(msgs).length, 2,
    'frontend drops empty echo bubble');
  assert.strictEqual(cache.mergeMessages(msgs.slice(0, 2), [msgs[2]]).length, 2,
    'merge does not resurrect echo');
  // 历史对账：本轮回复媒体排除用户附件指纹，空回合不算回复
  const turn = findTurnInHistory(msgs, '你为什么不回我消息 而是重复了一遍上面的消息',
    { afterTs: T0 + 30e3 });
  assert.strictEqual(turn, null, 'echo-only turn is not a reply');
  const extras = historyExtrasMedia(msgs, new Set());
  assert.strictEqual(extras.length, 0, 'history extras exclude user attachment echo');
  // 真·图片回复（姐妹自己的图）不受影响
  const real = [
    msgs[0],
    { role: 'assistant', text: '', id: 'a3', seq: 14, ts: T0 + 90e3,
      media: [{ kind: 'image', name: 'hers.png', key: 'daemon:workspace/imagine_media/hers.png',
        source: { type: 'daemon', path: 'workspace/imagine_media/hers.png' } }] },
  ];
  assert.strictEqual(dedupeHistoryMessages(real).length, 2, 'real media reply kept');
  assert.strictEqual(cache.dedupeMessages(real).length, 2);
}

console.log('dedupe-replay.test.js OK');
