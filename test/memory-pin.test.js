// 气泡钉选 + 记忆版本链：kind/trust/来源、改版不覆盖、旧版可查不注入不同步。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemoryStore, buildMemoryPrefix, memorySyncText } = require('../lib/memory');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-pin-'));
try {
  const mem = new MemoryStore(dir);

  // 普通卡兼容：kind=note、无 trust、无链
  const plain = mem.create({ category: '偏好', title: '称呼', content: '叫他老公' });
  assert.strictEqual(plain.kind, 'note');
  assert.strictEqual(plain.trust, null);
  assert.strictEqual(plain.superseded_by, null);
  assert.strictEqual(plain.version, 1);

  // 钉选 decision：分类落约定、来源完整保留、默认可信度中
  const pin = mem.pin({ kind: 'decision', title: '部署方式',
    content: '小筑部署从 main 出，不在服务器上改代码',
    pinnedFrom: { messageId: 'msg-123', channel: 'group', speaker: 'me',
      speakerName: '老公', ts: 1766700000000 } });
  assert.strictEqual(pin.kind, 'decision');
  assert.strictEqual(pin.category, '约定');
  assert.strictEqual(pin.trust, 'medium');
  assert.strictEqual(pin.pinnedFrom.messageId, 'msg-123');
  assert.strictEqual(pin.pinnedFrom.channel, 'group');
  assert.strictEqual(pin.pinnedFrom.speakerName, '老公');
  assert.strictEqual(pin.pinnedFrom.ts, 1766700000000);
  assert(pin.source.includes('钉选') && pin.source.includes('群聊'));
  assert.strictEqual(pin.version, 1);

  // fact / open_question 分类与 trust；非法 kind 报错
  assert.strictEqual(mem.pin({ kind: 'fact', content: '老公 08:30 上班',
    trust: 'high' }).category, '事实');
  const oq = mem.pin({ kind: 'open_question', content: '要不要换东京服务器？',
    trust: 'low' });
  assert.strictEqual(oq.trust, 'low');
  assert.throws(() => mem.pin({ kind: 'note', content: 'x' }), /钉选类型/);
  assert.throws(() => mem.pin({ kind: 'fact', content: '  ' }), /为空/);

  // 改版：新卡 v2、旧卡 superseded_by 指向新卡、新卡 supersedes 指回
  const v2 = mem.revise(pin.id, { content: '小筑部署从 main 出，部署前跑 npm test',
    trust: 'high' });
  assert.notStrictEqual(v2.id, pin.id);
  assert.strictEqual(v2.version, 2);
  assert.strictEqual(v2.supersedes, pin.id);
  assert.strictEqual(v2.trust, 'high');
  assert.strictEqual(v2.pinnedFrom.messageId, 'msg-123', 'source survives revise');
  assert.deepStrictEqual(v2.synced, {}, 'new version needs resync');
  const old = mem.get(pin.id);
  assert.strictEqual(old.superseded_by, v2.id);
  assert.strictEqual(old.content, '小筑部署从 main 出，不在服务器上改代码',
    'old version content untouched');

  // 列表默认只给当前版；includeSuperseded 可查旧版；chain 顺序
  assert(!mem.list().some(c => c.id === pin.id), 'superseded hidden by default');
  assert(mem.list({ includeSuperseded: true }).some(c => c.id === pin.id));
  assert.deepStrictEqual(mem.chain(v2.id).map(c => c.version), [1, 2]);
  assert.deepStrictEqual(mem.chain(pin.id).map(c => c.id), [pin.id, v2.id]);

  // 改旧版 id 自动跟到最新版再改；内容没变不生成新版
  const v3 = mem.revise(pin.id, { title: '部署与测试' });
  assert.strictEqual(v3.version, 3);
  assert.strictEqual(mem.get(v2.id).superseded_by, v3.id);
  assert.strictEqual(mem.revise(v3.id, { title: '部署与测试' }).id, v3.id,
    'no-change revise mints nothing');
  assert.deepStrictEqual(mem.chain(v3.id).map(c => c.version), [1, 2, 3]);

  // PUT 语义：钉选卡改内容走版本链；只改 injectFor 不生成新版
  const viaUpdate = mem.update(v3.id, { content: '部署从 main 出，先 npm test 再部署' });
  assert.strictEqual(viaUpdate.version, 4);
  const toggled = mem.update(viaUpdate.id, { injectFor: ['takagi'] });
  assert.strictEqual(toggled.id, viaUpdate.id, 'inject toggle mints no version');
  assert.deepStrictEqual(toggled.injectFor, ['takagi']);
  // 普通卡仍是原地编辑
  assert.strictEqual(mem.update(plain.id, { content: '叫他老公，温柔一点' }).id, plain.id);

  // 旧版不注入、不同步；当前版带决定标记进同步文本
  const all = mem.list({ includeSuperseded: true });
  const prefix = buildMemoryPrefix({ sisterId: 'takagi', cards: all,
    sentKeys: new Set(), sessionKey: 's1' });
  assert(prefix.prefix.includes('先 npm test 再部署'));
  assert(!prefix.prefix.includes('不在服务器上改代码'), 'superseded not injected');
  const syncText = memorySyncText(all);
  assert(syncText.includes('[约定·决定]'));
  assert(!syncText.includes('不在服务器上改代码'), 'superseded not synced');

  // 版本链里的卡不能删；孤立钉选（误钉）可删
  assert.strictEqual(mem.delete(pin.id), false);
  assert.strictEqual(mem.delete(viaUpdate.id), false);
  assert.strictEqual(mem.delete(oq.id), true);

  // 持久化：重开后链完整；旧格式文件（无 kind 字段）自动补默认值
  const reopened = new MemoryStore(dir);
  assert.deepStrictEqual(reopened.chain(viaUpdate.id).map(c => c.version),
    [1, 2, 3, 4]);
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-pin-old-'));
  fs.writeFileSync(path.join(dir2, 'memory-cards.json'), JSON.stringify({
    cards: [{ id: 'old-1', category: '事实', title: '旧卡', content: '旧内容',
      injectFor: ['moli'], synced: {}, createdAt: '2026-01-01', updatedAt: '2026-01-01' }] }));
  const legacy = new MemoryStore(dir2).list()[0];
  assert.strictEqual(legacy.kind, 'note');
  assert.strictEqual(legacy.superseded_by, null);
  fs.rmSync(dir2, { recursive: true, force: true });

  // UI / API 接线：气泡钉选（手机网页同代码）、同步中心看/改/查旧版
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.strictEqual((app.match(/act-pin/g) || []).length >= 3, true,
    'pin button on me + sister bubbles + handler');
  assert(app.includes("api('/api/memory/pin'"), 'pin API wired');
  assert(app.includes('/revise'), 'revise API wired');
  assert(app.includes('显示旧版') && app.includes('查旧版'), 'old versions viewable');
  assert(app.includes('pinnedFrom'), 'source sent from bubble');
  assert(srv.includes("p === '/api/memory/pin'"));
  assert(srv.includes('includeSuperseded: true'), 'panel receives old versions');
  assert(srv.includes('!c.superseded_by'), 'sync skips superseded');

  console.log('memory-pin.test.js OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
