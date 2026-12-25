// 轻量任务卡：契约字段 / 幂等发卡 / 状态与检查点 / 事件时间线 / 群聊气泡文本。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TaskStore, formatTaskCard, STATUS_LABELS } = require('../lib/tasks');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-tasks-'));
try {
  const store = new TaskStore(dir);
  const { task, duplicate } = store.create({
    title: '修手机端同步慢', assignee: 'moli',
    expectedOutput: '补丁推上 main 并说明改了哪几行',
    acceptance: ['手机端同步指示可见', 'npm test 全绿', ''],
    idempotencyKey: 'msg-fingerprint-1', actor: '老公' });
  assert.strictEqual(duplicate, false);
  assert.strictEqual(task.status, 'pending');
  assert.strictEqual(task.acceptance.length, 2, 'blank acceptance lines dropped');
  assert.strictEqual(task.events.length, 1);
  assert.strictEqual(task.events[0].type, 'created');
  assert.strictEqual(task.events[0].actor, '老公');

  // 幂等：同键重试/双击返回原卡，不重复发卡、不加事件
  const again = store.create({ title: '修手机端同步慢（重试）',
    idempotencyKey: 'msg-fingerprint-1' });
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(again.task.id, task.id);
  assert.strictEqual(store.list().length, 1);
  assert.strictEqual(store.get(task.id).events.length, 1);

  // 无键可建多张；标题必填；非法负责人落为未派
  assert.throws(() => store.create({ title: '  ' }), /标题/);
  const loose = store.create({ title: '整理小筑', assignee: 'bogus' }).task;
  assert.strictEqual(loose.assignee, null);

  // 认领：选负责人 + 待派→进行，记 claimed 事件
  let t = store.update(loose.id, { claim: true, assignee: 'xiaolin', actor: '小凛' });
  assert.strictEqual(t.assignee, 'xiaolin');
  assert.strictEqual(t.status, 'doing');
  assert.strictEqual(t.events.at(-1).type, 'claimed');
  assert.strictEqual(t.events.at(-1).actor, '小凛');
  assert.throws(() => store.update(loose.id, { claim: true }), /负责人/);

  // 状态变更 / 阻塞带原因；同状态 no-op 不加事件；非法状态报错
  const before = t.events.length;
  t = store.update(loose.id, { status: 'doing' });
  assert.strictEqual(t.events.length, before, 'no-op status adds no event');
  t = store.update(loose.id, { status: 'blocked', actor: '小凛', reason: '等老公确认配色' });
  assert.strictEqual(t.events.at(-1).type, 'blocked');
  assert.strictEqual(t.events.at(-1).reason, '等老公确认配色');
  t = store.update(loose.id, { status: 'waiting', reason: '方案已发' });
  assert.strictEqual(t.events.at(-1).type, 'status');
  assert(t.events.at(-1).detail.includes('阻塞 → 等老公'));
  assert.throws(() => store.update(loose.id, { status: 'kanban' }), /状态/);
  assert.strictEqual(store.update('00000000-0000-0000-0000-000000000000', {}), null);

  // 检查点摘要 + 事件；空检查点不覆盖
  t = store.update(task.id, { checkpoint: '已定位 CSS 隐藏，补丁写一半', actor: '墨璃' });
  assert.strictEqual(t.checkpoint, '已定位 CSS 隐藏，补丁写一半');
  assert(t.checkpointAt);
  assert.strictEqual(t.events.at(-1).type, 'checkpoint');
  t = store.update(task.id, { checkpoint: '   ' });
  assert.strictEqual(t.checkpoint, '已定位 CSS 隐藏，补丁写一半');

  // 验收逐条勾选 / 取消，记操作者；改清单保留已勾状态
  const itemId = t.acceptance[0].id;
  t = store.update(task.id, { acceptanceId: itemId, done: true, actor: '老公' });
  assert.strictEqual(t.acceptance[0].done, true);
  assert.strictEqual(t.acceptance[0].doneBy, '老公');
  assert.strictEqual(t.events.at(-1).type, 'acceptance');
  t = store.update(task.id, { acceptance: ['手机端同步指示可见', 'npm test 全绿', '真机验收'] });
  assert.strictEqual(t.acceptance.length, 3);
  assert.strictEqual(t.acceptance[0].done, true, 'done state survives list edit');
  t = store.update(task.id, { acceptanceId: itemId, done: false });
  assert.strictEqual(t.acceptance[0].done, false);
  assert.throws(() => store.update(task.id, { acceptanceId: 'nope', done: true }), /验收/);

  // 列表筛选 + 完成沉底
  store.update(loose.id, { status: 'done' });
  assert.strictEqual(store.list({ assignee: 'moli' }).length, 1);
  assert.strictEqual(store.list({ status: 'done' })[0].id, loose.id);
  assert.strictEqual(store.list().at(-1).id, loose.id, 'done sinks to bottom');
  assert.deepStrictEqual(Object.values(STATUS_LABELS),
    ['待派', '进行', '等老公', '完成', '阻塞']);

  // 持久化 + 文件权限 0600
  const reopened = new TaskStore(dir);
  assert.strictEqual(reopened.list().length, 2);
  assert.strictEqual(reopened.get(task.id).events.length, t.events.length);
  assert.strictEqual(fs.statSync(path.join(dir, 'tasks.json')).mode & 0o777, 0o600);

  // 群聊结构化气泡：@负责人、契约字段、验收清单、任务列表链接
  const card = formatTaskCard(reopened.get(task.id));
  assert(card.startsWith('@墨璃 📋 任务卡：修手机端同步慢'));
  assert(card.includes('期望产出：补丁推上 main'));
  assert(card.includes('- [ ] 手机端同步指示可见'));
  assert(card.includes('检查点：已定位 CSS 隐藏'));
  assert(card.includes('[打开任务卡列表](/#tasks)'));
  const unassigned = formatTaskCard({ title: 'x', assignee: null,
    status: 'pending', acceptance: [] });
  assert(!unassigned.includes('@'), 'unassigned card mentions nobody');

  // UI / API 接线（手机网页同一套：共享 tab + 更多菜单共用 rail-shared）
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert(app.includes("data-tab=\"tasks\">任务卡"), 'shared panel tasks tab');
  assert(app.includes('openTasksPanel') && app.includes("api('/api/tasks')"));
  assert(app.includes('idempotencyKey'), 'form carries idempotency key');
  assert(app.includes("location.hash === '#tasks'"), 'bubble link deep-opens panel');
  assert(html.includes('data-more="rail-shared"'), 'mobile more-sheet reaches shared');
  assert(srv.includes("p === '/api/tasks'") && srv.includes('taskStore.create'));
  assert(srv.includes('openTasks'), 'status board counts open tasks');

  console.log('tasks.test.js OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
