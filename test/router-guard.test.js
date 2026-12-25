// 路由防环五件套：纯 ack / 冷却 / hop 上限 / 真人优先 / 决策落库重放幂等。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RouterGuard, isPureAck, fingerprint } = require('../lib/router-guard');

// --- 纯 ack 判定 ---
for (const t of ['收到', '好的', 'ok', 'OK！', '嗯嗯', '好的好的', '收到啦，谢谢',
  '@墨璃 收到', '没问题👌', '知道了。', '好哒~', 'thanks', '行，就这样'])
  assert.strictEqual(isPureAck(t), true, `pure ack: ${t}`);
for (const t of ['收到，我先去查一下', '好的，那老公今晚想吃什么', 'ok?', '收到？',
  '好呀老公，水饺配醋', '', '   ', '（没能及时回复）', '同意这个方案，但第二点要改'])
  assert.strictEqual(isPureAck(t), false, `not pure ack: ${t}`);

// --- 老公发言永不拦截（哪怕纯 ack / hop 超限 / 重放） ---
{
  const g = new RouterGuard(null);
  const d1 = g.decide({ trigger: 'human', sisterId: 'moli', triggerText: '好的', hop: 99, roundKey: 'r1' });
  assert.strictEqual(d1.allow, true, 'human pure-ack allowed');
  const d2 = g.decide({ trigger: 'human', sisterId: 'moli', triggerText: '好的', hop: 99, roundKey: 'r1' });
  assert.strictEqual(d2.replayed, true, 'human replay returns old decision');
  assert.strictEqual(d2.allow, true, 'human replay still allow (caller must not block human)');
}

// --- 纯 ack 不唤醒自动续聊；含问号放行；ackSuppress=false 的结构化阶段放行 ---
{
  const g = new RouterGuard(null);
  const ack = g.decide({ sisterId: 'takagi', stage: 'review', hop: 1, roundKey: 'r2',
    triggerText: '好的\n收到', sourceSisterIds: ['moli', 'xiaolin'] });
  assert.deepStrictEqual([ack.allow, ack.reason], [false, 'pure-ack'], 'all-ack summary suppressed');
  const mixed = g.decide({ sisterId: 'takagi', stage: 'review', hop: 1, roundKey: 'r3',
    triggerText: '好的\n结论：用方案二，因为更省额度', sourceSisterIds: ['moli', 'xiaolin'] });
  assert.strictEqual(mixed.allow, true, 'one substantive answer wakes lead');
  const question = g.decide({ sisterId: 'takagi', stage: 'review', hop: 1, roundKey: 'r4',
    triggerText: '好的，老公你觉得呢？', sourceSisterIds: ['moli'] });
  assert.strictEqual(question.allow, true, 'question mark passes');
  const relay = g.decide({ sisterId: 'xiaolin', stage: '', hop: 2, roundKey: 'r5',
    triggerText: '好的', sourceSisterIds: ['moli'], ackSuppress: false });
  assert.strictEqual(relay.allow, true, 'relay sister still answers the human');
  const withAtt = g.decide({ sisterId: 'takagi', stage: 'review', hop: 1, roundKey: 'r6',
    triggerText: '好的', sourceSisterIds: ['moli'], hasAttachments: true });
  assert.strictEqual(withAtt.allow, true, 'attachment trigger not ack-suppressed');
}

// --- hop 上限 + 自触发 ---
{
  const g = new RouterGuard(null, { maxHops: 4 });
  assert.strictEqual(g.decide({ sisterId: 'moli', hop: 4, roundKey: 'h1', triggerText: '继续说说' }).allow, true);
  const over = g.decide({ sisterId: 'moli', hop: 5, roundKey: 'h2', triggerText: '继续说说' });
  assert.deepStrictEqual([over.allow, over.reason], [false, 'max-hops']);
  const self = g.decide({ sisterId: 'moli', hop: 1, roundKey: 'h3', triggerText: '@墨璃 你说',
    sourceSisterIds: ['moli'] });
  assert.deepStrictEqual([self.allow, self.reason], [false, 'self-loop']);
}

// --- 冷却：延迟派发不丢弃，过期后无延迟；按姐妹独立 ---
{
  const g = new RouterGuard(null, { cooldownMs: 3000 });
  const t0 = 1_000_000;
  g.noteAutoDispatch('moli', t0);
  const soon = g.decide({ sisterId: 'moli', hop: 1, roundKey: 'c1', triggerText: '新话题', now: t0 + 1000 });
  assert.deepStrictEqual([soon.allow, soon.reason, soon.delayMs], [true, 'cooldown-delay', 2000]);
  const later = g.decide({ sisterId: 'moli', hop: 1, roundKey: 'c2', triggerText: '新话题', now: t0 + 3000 });
  assert.deepStrictEqual([later.allow, later.delayMs], [true, 0], 'cooldown expired');
  const other = g.decide({ sisterId: 'xiaolin', hop: 1, roundKey: 'c3', triggerText: '新话题', now: t0 + 1000 });
  assert.strictEqual(other.delayMs, 0, 'cooldown is per-sister');
}

// --- 真人优先：排队中的自动续聊被取消，旧 generation 作废，新轮次不受影响 ---
{
  const g = new RouterGuard(null);
  const gen1 = g.humanSpoke().generation;
  const controller = new AbortController();
  const unregister = g.registerPending('k1', controller);
  const { generation: gen2, cancelled } = g.humanSpoke();
  assert.strictEqual(cancelled, 1, 'queued auto-continuation cancelled');
  assert.strictEqual(controller.signal.aborted, true);
  unregister();
  const stale = g.decide({ sisterId: 'moli', hop: 1, roundKey: 'old', triggerText: '接力', generation: gen1 });
  assert.deepStrictEqual([stale.allow, stale.reason], [false, 'human-priority']);
  const fresh = g.decide({ sisterId: 'moli', hop: 1, roundKey: 'new', triggerText: '接力', generation: gen2 });
  assert.strictEqual(fresh.allow, true, 'current round auto-continuation unaffected');
  // 已派发注销后不再被取消
  const c2 = new AbortController();
  g.registerPending('k2', c2)();
  assert.strictEqual(g.humanSpoke().cancelled, 0);
  assert.strictEqual(c2.signal.aborted, false, 'dispatched continuation not cancelled');
}

// --- 决策落库 + 重放 + (指纹,姐妹) 唯一键 ---
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-guard-'));
  const g = new RouterGuard(dir);
  const args = { sisterId: 'takagi', stage: 'summary', hop: 2, roundKey: 'round-9',
    triggerText: '成果全文', sourceSisterIds: ['moli', 'xiaolin'] };
  const first = g.decide(args);
  assert.strictEqual(first.replayed, false);
  const again = g.decide(args);
  assert.strictEqual(again.replayed, true, 'same (fingerprint, sister) replays');
  assert.strictEqual(again.at, first.at, 'replay returns the old decision verbatim');
  const otherSister = g.decide({ ...args, sisterId: 'moli' });
  assert.strictEqual(otherSister.replayed, false, 'unique key includes sister');
  const otherRound = g.decide({ ...args, roundKey: 'round-10' });
  assert.strictEqual(otherRound.replayed, false, 'new round is a new message');
  // 落库文件在 data 目录、只存指纹不存原文、重启后仍可重放
  const file = path.join(dir, 'router-decisions.json');
  const raw = fs.readFileSync(file, 'utf8');
  assert(!raw.includes('成果全文'), 'decision store keeps fingerprint only, no chat text');
  const g2 = new RouterGuard(dir);
  assert.strictEqual(g2.decide(args).replayed, true, 'decision survives restart');
  assert.strictEqual(fingerprint(['a', 'b']), fingerprint(['a', 'b']), 'fingerprint stable');
  assert.notStrictEqual(fingerprint(['a', 'b']), fingerprint(['a', 'c']));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('router-guard.test.js OK');
