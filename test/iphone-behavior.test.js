// 樱璃小筑 iPhone 交互原型 · 行为验收（对应规格 v6 第 01–04 章，共 59 个引擎场景）
// 规格：art_01MASGV9BV822QHRJAHKVA5MMS
// 每个场景独立创建原型实例（固定数据、可控时钟、可记录请求的模拟服务）。
// UI 专属场景（H08、H11–H15、P01–P05，共 11 个）见 test/iphone-ui.test.js；合计 70 个验收场景。
const assert = require('assert');
const { createPrototype } = require('../public/iphone/engine');

const ALL = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const NAMES = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛', lingshuang: '凌霜', mingyue: '溟月' };

// 用本地时间构造固定时刻，保证 HH:MM 展示不受运行机器时区影响。
function at(h, m) { return new Date(2026, 11, 27, h, m, 0, 0).getTime(); }

function createFakeClock() {
  let now = 1_700_000_000_000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, ms || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      let guard = 0;
      while (guard++ < 10000) {
        let nextId = null;
        let nextItem = null;
        for (const [id, item] of timers) {
          if (item.at <= end && (!nextItem || item.at < nextItem.at)) { nextId = id; nextItem = item; }
        }
        if (nextId === null) break;
        timers.delete(nextId);
        now = nextItem.at;
        nextItem.fn();
      }
      now = end;
    }
  };
}

function makeEnv(seed = {}, opts = {}) {
  const clock = createFakeClock();
  const service = {
    requests: [],
    lookups: [],
    syncCalls: 0,
    syncImpl: opts.sync || (() => ({ ok: true })),
    send(req) { this.requests.push(JSON.parse(JSON.stringify(req))); },
    lookup(query) { this.lookups.push(JSON.parse(JSON.stringify(query))); },
    sync() { this.syncCalls++; return this.syncImpl(this.syncCalls); }
  };
  const p = createPrototype({ clock, service, seed: JSON.parse(JSON.stringify(seed)) });
  assert.ok(p, 'createPrototype 应返回原型实例');
  return { p, service, clock, advance: (ms) => clock.advance(ms) };
}

// 模拟「service.send 内同步回传 done」的服务端：用于验证引擎先登记本阶段全部请求再触发回调。
function makeSyncServiceEnv() {
  const clock = createFakeClock();
  const requests = [];
  const lookups = [];
  let pRef = null;
  const service = {
    requests,
    lookups,
    syncCalls: 0,
    send(req) {
      requests.push(JSON.parse(JSON.stringify(req)));
      if (!pRef) return;
      if (req.stage === 'plan') {
        pRef.receive({ type: 'done', requestId: req.id, text: '分工：墨璃查天气，溟月查路线' });
      } else if (req.stage === 'execute') {
        pRef.receive({ type: 'done', requestId: req.id, text: req.memberId + '执行完成' });
      } else if (req.stage === 'review') {
        pRef.receive({ type: 'done', requestId: req.id, text: '评审结论：去京都' });
      } else if (req.stage === 'summary') {
        pRef.receive({ type: 'done', requestId: req.id, text: '汇总：周六去京都' });
      } else {
        pRef.receive({ type: 'done', requestId: req.id, text: req.memberId + '同步回答' });
      }
    },
    lookup(query) { lookups.push(JSON.parse(JSON.stringify(query))); },
    sync() { this.syncCalls++; return { ok: true }; }
  };
  const p = createPrototype({ clock, service, seed: {} });
  assert.ok(p, 'createPrototype 应返回原型实例');
  pRef = p;
  return { p, service, clock, advance: (ms) => clock.advance(ms) };
}

const c = (p, id) => {
  const snap = p.conversation(id);
  assert.ok(snap, `conversation(${id}) 应有快照`);
  return snap;
};
const users = (snap) => snap.messages.filter((m) => m.role === 'user');
const slots = (snap, memberId, stage) => snap.messages.filter((m) =>
  m.role === 'assistant' && (!memberId || m.memberId === memberId) && (!stage || m.stage === stage));
const slotOf = (p, convId, requestId) => c(p, convId).messages.find((m) => m.role === 'assistant' && m.requestId === requestId);
const reqOf = (service, convId, memberId) => service.requests.filter((r) => r.conversationId === convId && r.memberId === memberId);
const lastReq = (service) => service.requests[service.requests.length - 1];
function sendPrivate(env, memberId, text) {
  env.p.openConversation(memberId);
  env.p.setDraft(memberId, text);
  assert.strictEqual(env.p.send(), true, `发送到 ${memberId} 应被接受`);
  const list = reqOf(env.service, memberId, memberId);
  assert.ok(list.length >= 1, `发送后应有 ${memberId} 的请求`);
  return list[list.length - 1];
}
function groupDraftWithPanel(p, draft, mode, targets, hostId) {
  p.openConversation('group');
  p.setDraft('group', draft);
  p.openPanel();
  p.setPanelMode(mode);
  p.setPanelTargets(targets);
  if (hostId) p.setPanelHost(hostId);
  assert.strictEqual(p.confirmPanel(), true, '面板确认应成功');
}

const tests = [];
function test(id, name, fn) { tests.push({ id, name, fn }); }

/* ───────────────────────── 01 首页与续聊 ───────────────────────── */

test('H01', '首次进入历史为空', () => {
  const { p } = makeEnv();
  const h = p.home();
  assert.strictEqual(h.group.title, '樱璃小筑');
  assert.strictEqual(h.group.lastText, '还没有消息');
  assert.strictEqual(h.group.time, null);
  assert.strictEqual(h.group.unread, 0);
  assert.deepStrictEqual(h.privates.map((x) => x.id), ALL);
  assert.deepStrictEqual(h.privates.map((x) => x.name), ['Takagi', '墨璃', '小凛', '凌霜', '溟月']);
  for (const row of h.privates) {
    assert.strictEqual(row.lastText, '还没有消息', `${row.id} 空态摘要`);
    assert.strictEqual(row.time, null, `${row.id} 无时间`);
    assert.strictEqual(row.unread, 0, `${row.id} 无未读`);
  }
  assert.strictEqual(h.unreadTotal, 0);
  assert.strictEqual(c(p, 'moli').messages.length, 0, '不应有假消息');
});

test('H02', '群置顶、私聊按最近活动倒序且同时间按固定顺序', () => {
  const { p } = makeEnv({
    history: {
      group: [{ id: 'g1', role: 'assistant', memberId: 'moli', text: '周末愉快', ts: at(9, 38) }],
      moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '墨璃最近', ts: at(9, 40) }],
      xiaolin: [{ id: 'x1', role: 'assistant', memberId: 'xiaolin', text: '小凛最近', ts: at(9, 30) }],
      lingshuang: [{ id: 'l1', role: 'assistant', memberId: 'lingshuang', text: '凌霜最近', ts: at(9, 30) }]
    }
  });
  const h = p.home();
  assert.strictEqual(h.group.pinned, true);
  assert.strictEqual(h.group.id, 'group');
  assert.deepStrictEqual(h.privates.map((x) => x.id), ['moli', 'xiaolin', 'lingshuang', 'takagi', 'mingyue']);
  assert.strictEqual(h.privates[0].time, '09:40');
  assert.strictEqual(h.privates[1].time, '09:30');
  assert.strictEqual(h.privates[2].time, '09:30');
  assert.deepStrictEqual(h.privates.slice(3).map((x) => x.lastText), ['还没有消息', '还没有消息']);
  assert.deepStrictEqual(h.privates.slice(3).map((x) => x.time), [null, null]);
});

test('H03', '最新为无文字图片显示[图片]与未读 2，点进去只清该会话未读', () => {
  const { p } = makeEnv({
    history: {
      moli: [
        { id: 'm-old', role: 'assistant', memberId: 'moli', text: '早点睡', ts: at(9, 30) },
        { id: 'm-img', role: 'assistant', memberId: 'moli', text: '', ts: at(9, 40), media: [{ kind: 'image', key: 'img-1', name: 'kyoto.webp' }] }
      ]
    },
    unread: { moli: 2, group: 1 }
  });
  let h = p.home();
  const row = h.privates.find((x) => x.id === 'moli');
  assert.ok(row, '首页应有墨璃');
  assert.strictEqual(row.lastText, '[图片]');
  assert.strictEqual(row.unread, 2);
  p.openConversation('moli');
  assert.deepStrictEqual(p.view(), { name: 'conversation', conversationId: 'moli' });
  const snap = c(p, 'moli');
  assert.ok(snap.messages.length >= 2, '应显示墨璃当前私聊（含最新消息）');
  const last = snap.messages[snap.messages.length - 1];
  assert.strictEqual(last.id, 'm-img');
  assert.strictEqual(last.text, '');
  assert.strictEqual(last.media[0].kind, 'image');
  h = p.home();
  assert.strictEqual(h.privates.find((x) => x.id === 'moli').unread, 0, '墨璃未读清零');
  assert.strictEqual(h.group.unread, 1, '群未读不受影响');
  assert.strictEqual(h.unreadTotal, 1);
});

test('H04', '草稿按会话隔离，返回不触发发送', () => {
  const { p, service } = makeEnv();
  p.openConversation('moli');
  p.setDraft('moli', '八点出发');
  p.goHome();
  p.openConversation('xiaolin');
  assert.strictEqual(c(p, 'xiaolin').draft, '', '小凛草稿为空');
  p.goHome();
  p.openConversation('moli');
  assert.strictEqual(c(p, 'moli').draft, '八点出发', '墨璃草稿完整');
  assert.strictEqual(service.requests.length, 0, '返回/切换不应发送');
});

test('H05', '读私聊时群回复不跳页，回首页群摘要带发言者且未读 +1', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const gReq = reqOf(service, 'group', 'moli')[0];
  assert.ok(gReq, '群内应有墨璃请求');
  p.openConversation('moli');
  assert.strictEqual(p.home().group.unread, 0, '进群已清群未读');
  p.receive({ type: 'chunk', requestId: gReq.id, text: '去京都' });
  p.receive({ type: 'done', requestId: gReq.id });
  assert.deepStrictEqual(p.view(), { name: 'conversation', conversationId: 'moli' }, '停留在私聊不跳页');
  assert.ok(!JSON.stringify(c(p, 'moli').messages).includes('去京都'), '群回复不串进私聊');
  p.goHome();
  const h = p.home();
  assert.strictEqual(h.group.lastSpeakerName, '墨璃', '群摘要带发言者');
  assert.ok(h.group.lastText.includes('去京都'), '群摘要为最新回复');
  assert.strictEqual(h.group.unread, 1, '未读只增加一次');

  // 并行回复的群摘要应跟随实际最后完成者，而不是预建气泡/固定成员顺序。
  const env2 = makeEnv();
  env2.p.openConversation('group');
  env2.p.setDraft('group', '周末去哪儿');
  env2.p.send();
  const moli2 = reqOf(env2.service, 'group', 'moli')[0];
  const mingyue2 = reqOf(env2.service, 'group', 'mingyue')[0];
  assert.ok(moli2 && mingyue2);
  env2.p.openConversation('moli');
  env2.p.receive({ type: 'done', requestId: mingyue2.id, text: '溟月先答：去大阪' });
  env2.p.receive({ type: 'done', requestId: moli2.id, text: '墨璃后答：去京都' });
  env2.p.goHome();
  const h2 = env2.p.home();
  assert.strictEqual(h2.group.lastSpeakerName, '墨璃', '群摘要带实际最后回复的发言者');
  assert.ok(h2.group.lastText.includes('墨璃后答'), '群摘要取实际最后完成的回复');
  assert.ok(!h2.group.lastText.includes('溟月先答'), '不被先答者或预建气泡顺序覆盖');

  // 实际最近活动时间：墨璃先来片段、溟月随后完整回答、墨璃最后完成，每步推进时钟一秒，仍取墨璃为最后活动。
  const env3 = makeEnv();
  env3.p.openConversation('group');
  env3.p.setDraft('group', '周末去哪儿');
  env3.p.send();
  const m3 = reqOf(env3.service, 'group', 'moli')[0];
  const y3 = reqOf(env3.service, 'group', 'mingyue')[0];
  assert.ok(m3 && y3);
  env3.p.openConversation('moli');
  env3.advance(1000);
  env3.p.receive({ type: 'chunk', requestId: m3.id, text: '墨璃先来半句' });
  env3.advance(1000);
  env3.p.receive({ type: 'done', requestId: y3.id, text: '溟月完整回答' });
  env3.advance(1000);
  env3.p.receive({ type: 'done', requestId: m3.id, text: '墨璃最后完整回答' });
  env3.p.goHome();
  const h3 = env3.p.home();
  assert.strictEqual(h3.group.lastSpeakerName, '墨璃', '隔秒推进后群摘要仍取实际最后完成者');
  assert.ok(h3.group.lastText.includes('墨璃最后完整回答'), '群摘要取最后实际完成的完整回复');
});

test('H06', '有本地历史而远端同步失败时保留记录并提示同步失败/重试', async () => {
  const env = makeEnv({
    history: { moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '本地记录', ts: at(9, 40) }] }
  }, { sync: () => ({ ok: false }) });
  await env.p.sync();
  const h = env.p.home();
  const row = h.privates.find((x) => x.id === 'moli');
  assert.ok(row && row.lastText === '本地记录', '已有记录不清空');
  assert.strictEqual(h.loadState.message, '同步失败');
  assert.strictEqual(h.loadState.retryLabel, '重试');
  assert.strictEqual(h.loadState.status, 'error');
  assert.strictEqual(env.service.syncCalls, 1);
});

test('H07', '无缓存加载失败后可重试，真实列表替换错误态且不重复行', async () => {
  let mode = 'fail';
  const env = makeEnv({}, {
    sync: () => (mode === 'fail' ? { ok: false } : {
      ok: true,
      history: {
        moli: [{ id: 'r-m1', role: 'assistant', memberId: 'moli', text: '远端墨璃', ts: at(9, 40) }],
        xiaolin: [{ id: 'r-x1', role: 'assistant', memberId: 'xiaolin', text: '远端小凛', ts: at(9, 30) }]
      }
    })
  });
  await env.p.sync();
  let h = env.p.home();
  assert.strictEqual(h.loadState.message, '加载失败');
  assert.strictEqual(h.loadState.retryLabel, '重试');
  assert.strictEqual(h.loadState.status, 'error');
  mode = 'ok';
  await env.p.sync();
  h = env.p.home();
  assert.strictEqual(h.loadState.status, 'ready');
  assert.strictEqual(h.loadState.message, null);
  assert.strictEqual(h.privates.length, 5, '仍为五条私聊');
  assert.strictEqual(new Set(h.privates.map((x) => x.id)).size, 5, '不重复行');
  assert.strictEqual(h.privates.find((x) => x.id === 'moli').lastText, '远端墨璃');
  assert.strictEqual(h.privates.find((x) => x.id === 'xiaolin').lastText, '远端小凛');
  assert.strictEqual(h.privates.find((x) => x.id === 'takagi').lastText, '还没有消息');
});

test('H09', '群未读 2、墨璃未读 1 时合计 3，其他卡片无未读', () => {
  const { p } = makeEnv({ unread: { group: 2, moli: 1 } });
  const h = p.home();
  assert.strictEqual(h.group.unread, 2);
  assert.strictEqual(h.privates.find((x) => x.id === 'moli').unread, 1);
  assert.deepStrictEqual(h.privates.filter((x) => x.id !== 'moli').map((x) => x.unread), [0, 0, 0, 0]);
  assert.strictEqual(h.unreadTotal, 3);
});

test('H10', '读完置顶群后群仍置顶且去角标，合计只剩墨璃 1', () => {
  const { p } = makeEnv({ unread: { group: 2, moli: 1 } });
  p.openConversation('group');
  p.goHome();
  const h = p.home();
  assert.strictEqual(h.group.pinned, true);
  assert.strictEqual(h.group.unread, 0, '群去掉数字角标');
  assert.strictEqual(h.privates.find((x) => x.id === 'moli').unread, 1);
  assert.strictEqual(h.unreadTotal, 1);
});

/* ───────────────────────── 02 私聊与发送 ───────────────────────── */

test('S01', '墨璃私聊发送只请求墨璃一次，立即上屏、清草稿并显示正在回复', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('moli');
  p.setDraft('moli', '几点走？');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 1, '只请求一次');
  const req = service.requests[0];
  assert.strictEqual(req.conversationId, 'moli');
  assert.strictEqual(req.memberId, 'moli');
  assert.strictEqual(req.text, '几点走？');
  const snap = c(p, 'moli');
  assert.strictEqual(users(snap).length, 1, '立即出现自己的消息');
  assert.strictEqual(users(snap)[0].text, '几点走？');
  assert.strictEqual(snap.draft, '', '已接收的草稿清空');
  assert.ok(snap.typing.includes('墨璃正在回复'), '等待时显示墨璃正在回复');

  // 历史里已存在与自增 ID 相同形式的记录时，新轮次生成的 ID 必须避开已载入记录。
  const env2 = makeEnv({
    history: {
      moli: [
        { id: 'a-3', role: 'assistant', memberId: 'moli', text: '历史旧回答', ts: at(9, 10) },
        { id: 'u-3', role: 'user', text: '历史旧提问', ts: at(9, 11) },
        { id: 'req-3', role: 'assistant', memberId: 'moli', text: '历史旧回复二', ts: at(9, 12) }
      ]
    }
  });
  const req2 = sendPrivate(env2, 'moli', '新问题');
  assert.ok(!['a-3', 'u-3', 'req-3'].includes(req2.id), '请求 ID 不得与历史记录冲突');
  env2.p.receive({ type: 'done', requestId: req2.id, text: '新回答' });
  const snap2 = c(env2.p, 'moli');
  const newSlot = slotOf(env2.p, 'moli', req2.id);
  assert.ok(newSlot, '新请求应能定位到自己的回复位');
  assert.strictEqual(newSlot.text, '新回答');
  assert.strictEqual(newSlot.status, 'done', '完成事件命中新回复位');
  assert.deepStrictEqual(snap2.typing, [], '完成后结束忙碌');
  assert.ok(snap2.messages.some((m) => m.id === 'a-3' && m.text === '历史旧回答'), '历史记录不被覆盖');
  env2.p.setDraft('moli', '再问一句');
  assert.strictEqual(env2.p.send(), true, '完成后可继续发送，不得因 ID 撞车永久忙碌');
});

test('S02', '累计片段与重复片段只落到同一个气泡', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '几点走？');
  p.receive({ type: 'chunk', requestId: req.id, text: '八' });
  p.receive({ type: 'chunk', requestId: req.id, text: '八点' });
  p.receive({ type: 'chunk', requestId: req.id, text: '八点' });
  p.receive({ type: 'done', requestId: req.id });
  const snap = c(p, 'moli');
  const replies = slots(snap, 'moli');
  assert.strictEqual(replies.length, 1, '只有一个气泡');
  assert.strictEqual(replies[0].text, '八点', '最终为八点且不重复');
  assert.strictEqual(replies[0].status, 'done');
  assert.deepStrictEqual(snap.typing, [], '结束等待');
  assert.strictEqual(service.requests.length, 1);
});

test('S03', '只用空格换行时不能发送', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('moli');
  p.setDraft('moli', '  \n\t ');
  assert.strictEqual(c(p, 'moli').composer.canSend, false);
  assert.strictEqual(p.send(), false);
  assert.strictEqual(users(c(p, 'moli')).length, 0);
  assert.strictEqual(service.requests.length, 0);
  // 正向对照：同一实例填入真实文字即可发送，避免空白草稿测试被「永远发不出去」的桩误判为通过。
  p.setDraft('moli', '几点走？');
  assert.strictEqual(c(p, 'moli').composer.canSend, true, '有正文时发送可用');
  assert.strictEqual(p.send(), true, '有正文时应可发送');
  assert.strictEqual(service.requests.length, 1);
  assert.strictEqual(users(c(p, 'moli')).length, 1);
});

test('S04', '连点两次发送同一草稿只创建一个轮次与一个请求', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('moli');
  p.setDraft('moli', '几点走？');
  const first = p.send();
  const second = p.send();
  assert.strictEqual(first, true);
  assert.strictEqual(second, false, '第二次点击不应再发');
  assert.strictEqual(service.requests.length, 1, '服务只接收一次');
  assert.strictEqual(users(c(p, 'moli')).length, 1, '只创建一条用户消息');
});

test('S05', '回复中再写下一句：保留草稿提示等待，上一轮结束后恢复且不自动补发', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '第一句');
  p.setDraft('moli', '下一句');
  assert.strictEqual(p.send(), false, '上一轮未结束不能发');
  let snap = c(p, 'moli');
  assert.strictEqual(snap.draft, '下一句', '保留新草稿');
  assert.ok(/等待|正在回复/.test(snap.notice || ''), '提示等待');
  assert.strictEqual(service.requests.length, 1);
  assert.strictEqual(users(snap).length, 1);
  p.receive({ type: 'done', requestId: req.id, text: '好' });
  snap = c(p, 'moli');
  assert.strictEqual(snap.composer.canSend, true, '上一轮结束后恢复发送');
  assert.strictEqual(snap.draft, '下一句', '草稿仍在');
  assert.strictEqual(service.requests.length, 1, '没有自动补发');
});

test('S06', '墨璃回复中切到小凛发送立即发出，墨璃文本只写回墨璃会话', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('moli');
  p.setDraft('moli', '在吗');
  p.send();
  const moliReq = service.requests[0];
  p.openConversation('xiaolin');
  p.setDraft('xiaolin', '在吗');
  assert.strictEqual(p.send(), true, '小凛请求应立即发出');
  assert.strictEqual(service.requests.length, 2);
  assert.strictEqual(service.requests[1].memberId, 'xiaolin');
  p.receive({ type: 'chunk', requestId: moliReq.id, text: '在的' });
  p.receive({ type: 'done', requestId: moliReq.id });
  assert.deepStrictEqual(p.view(), { name: 'conversation', conversationId: 'xiaolin' }, '当前仍在小凛页面');
  assert.ok(!JSON.stringify(c(p, 'xiaolin').messages).includes('在的'), '墨璃文本不串到小凛');
  const moliReply = slots(c(p, 'moli'), 'moli')[0];
  assert.ok(moliReply && moliReply.text === '在的' && moliReply.status === 'done', '墨璃会话收到自己的回复');
});

test('S07', '一轮结束后再次发送相同问题产生新轮次且两次提问都保留', () => {
  const env = makeEnv();
  const { p, service } = env;
  const first = sendPrivate(env, 'moli', '几点走？');
  p.receive({ type: 'done', requestId: first.id, text: '八点' });
  p.setDraft('moli', '几点走？');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 2, '产生新请求');
  assert.notStrictEqual(service.requests[0].roundId, service.requests[1].roundId, '新轮次');
  const snap = c(p, 'moli');
  assert.deepStrictEqual(users(snap).map((m) => m.text), ['几点走？', '几点走？']);
  assert.strictEqual(slots(snap, 'moli').length, 2, '两条回复位');
});

test('S08', '翻看旧消息时新回复到达不移动位置，出现新消息入口，点击才回底并清除', () => {
  const env = makeEnv({
    history: {
      moli: [
        { id: 'old1', role: 'user', text: '昨天的问题', ts: at(9, 20) },
        { id: 'old2', role: 'assistant', memberId: 'moli', text: '昨天的回答', ts: at(9, 21) }
      ]
    }
  });
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '今天的问题');
  p.receive({ type: 'chunk', requestId: req.id, text: '新' });
  assert.strictEqual(c(p, 'moli').newMessageEntry, null, '仍在底部时不显示新消息入口');
  p.setAtBottom(false);
  p.receive({ type: 'chunk', requestId: req.id, text: '新回答' });
  p.receive({ type: 'done', requestId: req.id });
  let snap = c(p, 'moli');
  assert.strictEqual(snap.atBottom, false, '原阅读位置不动');
  assert.strictEqual(snap.newMessageEntry, '新消息', '流式中途上翻后后续片段也出现新消息入口');
  p.jumpToLatest();
  snap = c(p, 'moli');
  assert.strictEqual(snap.atBottom, true, '点击回到底部');
  assert.strictEqual(snap.newMessageEntry, null, '清除提示');
  // 手动滚回底部（静默）同样清除入口，无需依赖下一次事件重建。
  p.setAtBottom(false);
  const req2 = sendPrivate(env, 'moli', '又一句');
  p.setAtBottom(false);
  p.receive({ type: 'chunk', requestId: req2.id, text: '后面' });
  assert.strictEqual(c(p, 'moli').newMessageEntry, '新消息');
  p.setAtBottom(true, { silent: true });
  snap = c(p, 'moli');
  assert.strictEqual(snap.atBottom, true, '手动滚到底');
  assert.strictEqual(snap.newMessageEntry, null, '手动滚到底即清除新消息入口');
});

test('S09', '墨璃在群里回答时私聊墨璃：私聊等待墨璃，群里结束后才开始，两边各收自己的回复', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const groupMoli = reqOf(service, 'group', 'moli')[0];
  const groupMingyue = reqOf(service, 'group', 'mingyue')[0];
  assert.ok(groupMoli && groupMingyue);
  p.openConversation('moli');
  p.setDraft('moli', '私下问一句');
  assert.strictEqual(p.send(), true, '私聊应先接受本条');
  assert.strictEqual(users(c(p, 'moli')).length, 1, '私聊立即出现自己的问题');
  const privateMoli = reqOf(service, 'moli', 'moli')[0];
  assert.ok(privateMoli, '私聊请求已登记');
  assert.ok(c(p, 'moli').typing.includes('等待墨璃'), '显示等待墨璃');
  const privateSlot = slotOf(p, 'moli', privateMoli.id);
  assert.ok(privateSlot && privateSlot.status === 'queued', '私聊墨璃处于排队');
  // 群内墨璃结束前，私聊不应开始
  assert.strictEqual(slotOf(p, 'moli', privateMoli.id).status, 'queued');
  p.receive({ type: 'done', requestId: groupMoli.id, text: '群里答的' });
  assert.ok(c(p, 'moli').typing.includes('墨璃正在回复'), '群内结束后私聊才开始处理');
  assert.strictEqual(slotOf(p, 'moli', privateMoli.id).status, 'pending');
  p.receive({ type: 'done', requestId: privateMoli.id, text: '私下答的' });
  assert.strictEqual(slotOf(p, 'group', groupMoli.id).text, '群里答的');
  assert.strictEqual(slotOf(p, 'moli', privateMoli.id).text, '私下答的');
  assert.strictEqual(slotOf(p, 'group', groupMingyue.id).status, 'pending', '其他成员不受影响');

  // 排队请求的处理计时必须从真正开始处理（前序结束）算起，而不是从登记/排队时算起。
  const env2 = makeEnv();
  const p2 = env2.p;
  p2.openConversation('group');
  p2.setDraft('group', '周末去哪儿');
  p2.send();
  const gMoli2 = reqOf(env2.service, 'group', 'moli')[0];
  p2.openConversation('moli');
  p2.setDraft('moli', '排队计时');
  assert.strictEqual(p2.send(), true);
  const privMoli2 = reqOf(env2.service, 'moli', 'moli')[0];
  assert.ok(gMoli2 && privMoli2);
  assert.strictEqual(slotOf(p2, 'moli', privMoli2.id).status, 'queued');
  env2.advance(50000);
  p2.receive({ type: 'progress', requestId: gMoli2.id });
  env2.advance(15000); // 已排队 65 秒
  let qslot = slotOf(p2, 'moli', privMoli2.id);
  assert.strictEqual(qslot.status, 'queued', '排队 65 秒仍未开始处理');
  assert.ok(!(qslot.notice || '').includes('尚未确认送达'), '排队期间不按回复超时计时');
  assert.ok(!JSON.stringify(c(p2, 'moli').messages).includes('尚未确认送达'));
  // 排队请求在真正开始处理前即使收到内容事件，也不得把回复写到界面/气泡里。
  p2.receive({ type: 'chunk', requestId: privMoli2.id, text: '前序未结束时不该出现的半句' });
  qslot = slotOf(p2, 'moli', privMoli2.id);
  assert.strictEqual(qslot.status, 'queued', '内容事件不改变排队状态');
  assert.strictEqual(qslot.text, '', '前序结束前不接收排队请求的回复内容');
  assert.ok(!c(p2, 'moli').messages.some((m) => m.role === 'assistant' && m.text.includes('不该出现的半句')),
    '排队中不显示半句');
  assert.ok(c(p2, 'moli').typing.includes('等待墨璃'), '仍显示等待墨璃');
  p2.receive({ type: 'done', requestId: gMoli2.id, text: '群内结束' });
  qslot = slotOf(p2, 'moli', privMoli2.id);
  assert.strictEqual(qslot.status, 'pending', '前序结束后才开始处理');
  assert.ok(c(p2, 'moli').typing.includes('墨璃正在回复'), '开始处理后才显示正在回复');
  env2.advance(59999);
  qslot = slotOf(p2, 'moli', privMoli2.id);
  assert.strictEqual(qslot.status, 'pending', '开始处理后 59.999 秒仍在等待');
  assert.ok(!(qslot.notice || '').includes('尚未确认送达'));
  env2.advance(1);
  qslot = slotOf(p2, 'moli', privMoli2.id);
  assert.strictEqual(qslot.status, 'unconfirmed', '开始处理后满 60 秒才进入中断');
  assert.ok((qslot.notice || '').includes('尚未确认送达'));
  assert.deepStrictEqual(c(p2, 'moli').typing, [], '中断后结束等待');

  // 排队期间仍可接收明确拒收（delivered:false），不留下回复位，其他成员任务不受影响。
  const env3 = makeEnv();
  const p3 = env3.p;
  p3.openConversation('group');
  p3.setDraft('group', '周末去哪儿');
  p3.send();
  const gReq3 = reqOf(env3.service, 'group', 'moli')[0];
  p3.openConversation('moli');
  p3.setDraft('moli', '排队被拒');
  assert.strictEqual(p3.send(), true);
  const privReq3 = reqOf(env3.service, 'moli', 'moli')[0];
  assert.ok(privReq3);
  assert.strictEqual(slotOf(p3, 'moli', privReq3.id).status, 'queued');
  p3.receive({ type: 'error', requestId: privReq3.id, code: 'rejected', delivered: false });
  const snap3 = c(p3, 'moli');
  assert.strictEqual(users(snap3)[0].status, 'failed', '排队期间明确拒收标为未发出');
  assert.strictEqual(users(snap3)[0].canRetry, true, '排队期间拒收仍可手动重试');
  assert.strictEqual(slots(snap3, 'moli').length, 0, '被拒收的排队请求不留下回复位');
  assert.strictEqual(slotOf(p3, 'group', gReq3.id).status, 'pending', '同成员群内请求不受影响');
});

/* ───────────────────────── 03 群聊点名与协作 ───────────────────────── */

test('G01', '初次进群默认全员 5 人并行，五位立即各收到同一问题', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  assert.strictEqual(c(p, 'group').composer.recipientLabel, '全员 · 5 人 / 并行');
  p.setDraft('group', '周日去哪儿？');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 5, '五位各收到一次，无需等上一位完成');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ALL);
  for (const r of service.requests) assert.strictEqual(r.text, '周日去哪儿？');
  assert.strictEqual(users(c(p, 'group')).length, 1, '出现一条提问');
  assert.strictEqual(slots(c(p, 'group')).filter((s) => s.status === 'pending').length, 5);
});

test('G02', '面板只选墨璃溟月：确认不发送，发送只给两人并保留姓名，下一条恢复全员', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '中午吃什么\n> 引用行');
  p.openPanel();
  p.setPanelTargets(['moli', 'mingyue']);
  const panel = p.panel();
  assert.ok(panel && panel.open, '面板打开');
  assert.ok((panel.doneLabel || '').includes('墨璃') && panel.doneLabel.includes('溟月'),
    '确认按钮列出已选成员墨璃、溟月');
  assert.strictEqual(service.requests.length, 0, '面板操作不发送');
  assert.strictEqual(p.confirmPanel(), true);
  assert.strictEqual(p.panel(), null, '确认后面板关闭');
  assert.strictEqual(service.requests.length, 0, '确认时不发送');
  let snap = c(p, 'group');
  assert.ok(snap.draft.includes('@墨璃') && snap.draft.includes('@溟月'), '面板确认写入两人姓名');
  assert.ok(snap.draft.includes('中午吃什么') && snap.draft.includes('> 引用行'), '保留普通文字和引用');
  assert.deepStrictEqual(snap.composer.recipients, ['moli', 'mingyue']);
  assert.ok(snap.composer.recipientLabel.includes('墨璃') && snap.composer.recipientLabel.includes('溟月'));
  assert.ok(!snap.composer.recipientLabel.includes('全员'));
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 2, '只有两人收到');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ['moli', 'mingyue']);
  snap = c(p, 'group');
  assert.deepStrictEqual(users(snap)[0].recipientNames, ['墨璃', '溟月'], '气泡保留两人姓名');
  assert.deepStrictEqual(snap.composer.recipients, ALL, '下一条恢复全员');
  assert.ok(snap.composer.recipientLabel.startsWith('全员'), '输入区恢复全员');
});

test('G03', '面板改选后取消：关闭面板，草稿/点名/模式与打开前一致', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@墨璃 周日去哪儿？');
  const before = c(p, 'group');
  p.openPanel();
  p.setPanelTargets(ALL);
  p.setPanelMode('relay');
  p.cancelPanel();
  assert.strictEqual(p.panel(), null, '面板已关闭');
  const after = c(p, 'group');
  assert.strictEqual(service.requests.length, 0);
  assert.strictEqual(after.draft, before.draft, '草稿不变');
  assert.deepStrictEqual(after.composer.recipients, ['moli'], '点名不变');
  assert.strictEqual(after.composer.mode, 'parallel', '模式不变');
});

test('G04', '面板取消勾选最后一人：提示至少选一人，完成不可用且不回退群发', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.openPanel();
  p.setPanelTargets([]);
  const panel = p.panel();
  assert.ok(panel && panel.open, '面板仍打开');
  assert.ok((panel.hint || '').includes('至少选一人'), '提示至少选一人');
  assert.strictEqual(panel.canConfirm, false, '完成不可用');
  assert.strictEqual(p.confirmPanel(), false, '完成不生效');
  assert.deepStrictEqual(panel.targets, [], '不回退为全员');
  assert.strictEqual(p.panel().open, true);
  assert.strictEqual(service.requests.length, 0);
});

test('G05', '手输重复点名并选接力：预览去重，墨璃先答，溟月收到含要点的提问', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@溟月 @墨璃 @moli 中午吃什么');
  p.openPanel();
  p.setPanelMode('relay');
  assert.strictEqual(p.confirmPanel(), true);
  let snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ['moli', 'mingyue'], '预览只列墨璃、溟月');
  assert.strictEqual(snap.composer.mode, 'relay');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 1, '接力先只发给墨璃');
  assert.strictEqual(service.requests[0].memberId, 'moli');
  assert.strictEqual(service.requests[0].text, '中午吃什么');
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '要点：带伞，去清水寺' });
  assert.strictEqual(service.requests.length, 2, '墨璃结束后溟月才收到');
  const second = service.requests[1];
  assert.strictEqual(second.memberId, 'mingyue');
  assert.ok(JSON.stringify({ prompt: second.prompt, context: second.context }).includes('带伞'), '溟月收到含墨璃要点的提问');
  assert.strictEqual(second.text, '中午吃什么');
  p.receive({ type: 'done', requestId: second.id, text: '好，我去伏见稻荷' });
  snap = c(p, 'group');
  assert.strictEqual(slots(snap, 'moli')[0].status, 'done');
  assert.strictEqual(slots(snap, 'mingyue')[0].status, 'done');
});

test('G06', '引用行中的 @ 与邮箱中的 @ 不算点名', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '> @凌霜 说周末可能下雨\n@墨璃 发到 a@takagi.com');
  let snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ['moli'], '只有墨璃被选中');
  assert.ok(!snap.composer.hint, '不应报未识别');
  // 打开点名面板、仍只选墨璃并完成：路由标记只能写在正文，不能改坏引用行或把凌霜算进收件人。
  p.openPanel();
  p.setPanelTargets(['moli']);
  assert.strictEqual(p.confirmPanel(), true, '面板确认成功');
  snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ['moli'], '面板确认后仍只选中墨璃');
  const lines = snap.draft.split('\n');
  const quoteLine = lines.find((l) => l.includes('@凌霜 说周末可能下雨'));
  assert.ok(quoteLine && quoteLine.trim().startsWith('>'), '引用行保留且 @凌霜 仍在引用内');
  assert.ok(!/^\s*@墨璃\s*>/.test(quoteLine), '路由标记不得塞在引用符号 > 之前');
  assert.ok(lines.some((l) => l.includes('发到 a@takagi.com')), '正文和邮箱保留');
  const bodyLines = lines.filter((l) => !l.trim().startsWith('>'));
  assert.ok(bodyLines.every((l) => !l.includes('@凌霜')), '正文行不得出现凌霜路由');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 1);
  assert.strictEqual(service.requests[0].memberId, 'moli');
  assert.ok(service.requests[0].text.includes('发到 a@takagi.com'), '请求正文保留邮箱');
});

test('G07', '@所有人 覆盖其他点名，五人各收到一次', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@墨璃 @所有人 一起去吗');
  const snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ALL);
  assert.ok(snap.composer.recipientLabel.startsWith('全员'), '显示全员');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 5);
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ALL, '每人只一次');
});

test('G08', '未识别点名阻止发送并保留草稿供修正', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@小林 你好');
  let snap = c(p, 'group');
  assert.ok((snap.composer.hint || '').includes('未识别 @小林'), '显示未识别 @小林');
  assert.strictEqual(snap.composer.canSend, false);
  assert.strictEqual(p.send(), false);
  assert.strictEqual(service.requests.length, 0);
  assert.strictEqual(c(p, 'group').draft, '@小林 你好', '保留草稿');
  p.setDraft('group', '@小凛 你好');
  snap = c(p, 'group');
  assert.ok(!snap.composer.hint, '修正后无错误');
  assert.deepStrictEqual(snap.composer.recipients, ['xiaolin']);
  assert.strictEqual(snap.composer.canSend, true);
});

test('G09', '只有点名没有问题正文时显示已点名但不可发送', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@墨璃');
  const snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ['moli']);
  assert.ok(snap.composer.recipientLabel.includes('墨璃') && !snap.composer.recipientLabel.includes('全员'), '显示已点名');
  assert.strictEqual(snap.composer.canSend, false);
  assert.strictEqual(p.send(), false);
  assert.strictEqual(service.requests.length, 0);
  assert.strictEqual(c(p, 'group').draft, '@墨璃');
});

test('G10', '评审：墨璃溟月先各自回答，凌霜收到两份要点后给出标明评审的结论', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft); // 保留面板写入的点名并补正文
  assert.strictEqual(c(p, 'group').composer.hostName, '凌霜');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 2, '先由墨璃、溟月各自回答');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ['moli', 'mingyue']);
  assert.ok(!service.requests.some((r) => r.memberId === 'lingshuang'), '主持人暂不收到请求');
  const moliReq = service.requests[0];
  const mingyueReq = service.requests[1];
  p.receive({ type: 'done', requestId: moliReq.id, text: '墨璃要点：去京都' });
  p.receive({ type: 'done', requestId: mingyueReq.id, text: '溟月要点：去大阪' });
  assert.strictEqual(service.requests.length, 3, '二人结束后凌霜收到评审请求');
  const reviewReq = service.requests[2];
  assert.strictEqual(reviewReq.memberId, 'lingshuang');
  assert.strictEqual(reviewReq.stage, 'review');
  const promptText = JSON.stringify({ prompt: reviewReq.prompt, context: reviewReq.context });
  assert.ok(promptText.includes('去京都') && promptText.includes('去大阪'), '凌霜收到两份要点');
  p.receive({ type: 'done', requestId: reviewReq.id, text: '评审结论：去京都' });
  const conclusion = slots(c(p, 'group'), 'lingshuang', 'review')[0];
  assert.ok(conclusion, '出现主持人结论');
  assert.strictEqual(conclusion.status, 'done');
  assert.strictEqual(conclusion.text, '评审结论：去京都');
  assert.strictEqual(conclusion.stageLabel, '评审', '标明评审');

  // 服务在 send 内同步回传 done：先登记本阶段全部执行者再调用服务，主持才能收到两份意见。
  const syncEnv = makeSyncServiceEnv();
  const sp = syncEnv.p;
  groupDraftWithPanel(sp, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  sp.setDraft('group', c(sp, 'group').draft);
  assert.strictEqual(sp.send(), true);
  const sreqs = syncEnv.service.requests;
  assert.deepStrictEqual(sreqs.map((r) => `${r.memberId}:${r.stage}`),
    ['moli:reply', 'mingyue:reply', 'lingshuang:review'],
    '同步回调下先各请求墨璃/溟月一次，再请求主持评审一次');
  const hostSyncReq = sreqs[2];
  assert.ok(hostSyncReq.context && Array.isArray(hostSyncReq.context.answers), '评审输入含成功回答');
  assert.deepStrictEqual(hostSyncReq.context.answers.map((a) => a.memberId).sort(), ['mingyue', 'moli'],
    '主持收到两位执行者的意见');
  const syncSnap = c(sp, 'group');
  assert.strictEqual(slots(syncSnap, 'moli')[0].status, 'done');
  assert.strictEqual(slots(syncSnap, 'mingyue')[0].status, 'done');
  const hostSyncSlot = slots(syncSnap, 'lingshuang', 'review')[0];
  assert.ok(hostSyncSlot && hostSyncSlot.status === 'done' && hostSyncSlot.text === '评审结论：去京都',
    '同步回调下评审结论完成');
  assert.deepStrictEqual(syncSnap.typing, [], '同步回调后不残留等待');
});

test('G11', '指挥官：先分工、两人分别执行、最后汇总，分工和汇总分别显示并带阶段名', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'commander', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 1, '先由指挥官分工');
  const planReq = service.requests[0];
  assert.strictEqual(planReq.memberId, 'lingshuang');
  assert.strictEqual(planReq.stage, 'plan');
  assert.strictEqual(planReq.text, '周末去哪儿');
  p.receive({ type: 'done', requestId: planReq.id, text: '分工：墨璃查天气，溟月查路线' });
  assert.strictEqual(service.requests.length, 3, '分工后两人分别执行');
  const execs = service.requests.filter((r) => r.stage === 'execute');
  assert.deepStrictEqual(execs.map((r) => r.memberId), ['moli', 'mingyue']);
  for (const r of execs) {
    assert.ok(JSON.stringify({ prompt: r.prompt, context: r.context }).includes('墨璃查天气'), '执行者收到分工');
    assert.ok(r.text.includes('周末去哪儿'), '执行者仍带原问题');
  }
  p.receive({ type: 'done', requestId: execs[0].id, text: '墨璃查的天气：晴' });
  p.receive({ type: 'done', requestId: execs[1].id, text: '溟月查的路线：京都' });
  assert.strictEqual(service.requests.length, 4, '最后凌霜汇总');
  const summaryReq = service.requests[3];
  assert.strictEqual(summaryReq.memberId, 'lingshuang');
  assert.strictEqual(summaryReq.stage, 'summary');
  const summaryInput = JSON.stringify({ prompt: summaryReq.prompt, context: summaryReq.context });
  assert.ok(summaryInput.includes('墨璃查的天气：晴') && summaryInput.includes('溟月查的路线：京都'));
  p.receive({ type: 'done', requestId: summaryReq.id, text: '汇总：周六去京都' });
  const snap = c(p, 'group');
  const planSlot = slots(snap, 'lingshuang', 'plan')[0];
  const summarySlot = slots(snap, 'lingshuang', 'summary')[0];
  assert.ok(planSlot && summarySlot, '分工和汇总分别显示');
  assert.strictEqual(planSlot.text, '分工：墨璃查天气，溟月查路线');
  assert.strictEqual(planSlot.stageLabel, '分工');
  assert.strictEqual(summarySlot.text, '汇总：周六去京都');
  assert.strictEqual(summarySlot.stageLabel, '汇总');
  assert.notStrictEqual(planSlot.id, summarySlot.id);

  // 服务在 send 内同步回传 done：指挥官先登记全部执行者再调用服务，分工/执行/汇总各一次。
  const syncEnv = makeSyncServiceEnv();
  const sp = syncEnv.p;
  groupDraftWithPanel(sp, '周末去哪儿', 'commander', ['moli', 'lingshuang', 'mingyue']);
  sp.setDraft('group', c(sp, 'group').draft);
  assert.strictEqual(sp.send(), true);
  const sreqs = syncEnv.service.requests;
  assert.deepStrictEqual(sreqs.map((r) => `${r.memberId}:${r.stage}`),
    ['lingshuang:plan', 'moli:execute', 'mingyue:execute', 'lingshuang:summary'],
    '同步回调下：分工 → 两名执行者分别执行 → 汇总各一次');
  const summarySyncReq = sreqs[3];
  assert.ok(summarySyncReq.context && Array.isArray(summarySyncReq.context.answers), '汇总输入含执行结果');
  assert.deepStrictEqual(summarySyncReq.context.answers.map((a) => a.memberId).sort(), ['mingyue', 'moli'],
    '汇总收到两份执行结果');
  const summarySyncInput = JSON.stringify(summarySyncReq.context);
  assert.ok(summarySyncInput.includes('moli执行完成') && summarySyncInput.includes('mingyue执行完成'), '两份执行结果都传给汇总');
  const syncSnap = c(sp, 'group');
  assert.strictEqual(slots(syncSnap, 'lingshuang', 'plan')[0].status, 'done');
  assert.strictEqual(slots(syncSnap, 'moli', 'execute')[0].status, 'done');
  assert.strictEqual(slots(syncSnap, 'mingyue', 'execute')[0].status, 'done');
  const syncSummary = slots(syncSnap, 'lingshuang', 'summary')[0];
  assert.ok(syncSummary && syncSummary.status === 'done' && syncSummary.text === '汇总：周六去京都', '同步回调下汇总完成');
  assert.deepStrictEqual(syncSnap.typing, [], '同步回调后不残留等待');
});

test('G12', '评审只选两人：发送前提示并本轮改为接力，不增补第三人', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'mingyue']);
  let snap = c(p, 'group');
  assert.ok((snap.composer.hint || '').includes('评审至少 3 人，本轮改为接力'), '发送前提示');
  assert.strictEqual(p.send(), true);
  snap = c(p, 'group');
  assert.ok((snap.notice || '').includes('评审至少 3 人，本轮改为接力'));
  assert.strictEqual(service.requests.length, 1, '按接力先发给一人');
  assert.strictEqual(service.requests[0].memberId, 'moli');
  assert.strictEqual(service.requests[0].mode, 'relay');
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '墨璃答' });
  assert.strictEqual(service.requests.length, 2);
  assert.strictEqual(service.requests[1].memberId, 'mingyue');
  assert.strictEqual(service.requests[1].mode, 'relay');
  p.receive({ type: 'done', requestId: service.requests[1].id, text: '溟月答' });
  assert.strictEqual(service.requests.length, 2, '不增补第三人');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ['moli', 'mingyue']);
});

test('G13', '指挥官只点名小凛：提示改为接力，只有小凛回答一次', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '今天吃什么', 'commander', ['xiaolin']);
  let snap = c(p, 'group');
  assert.ok((snap.composer.hint || '').includes('指挥官至少 3 人，本轮改为接力'), '发送前提示');
  assert.strictEqual(p.send(), true);
  snap = c(p, 'group');
  assert.ok((snap.notice || '').includes('指挥官至少 3 人，本轮改为接力'));
  assert.strictEqual(service.requests.length, 1);
  assert.strictEqual(service.requests[0].memberId, 'xiaolin');
  assert.strictEqual(service.requests[0].mode, 'relay');
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '吃拉面' });
  assert.strictEqual(service.requests.length, 1, '没有分工或汇总');
  const replies = slots(c(p, 'group'), 'xiaolin');
  assert.strictEqual(replies.length, 1);
  assert.strictEqual(replies[0].text, '吃拉面');
});

test('G14', '评审三人不含原主持：本轮由 Takagi 主持，汇总只给 Takagi，原偏好不变', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['takagi', 'moli', 'xiaolin']);
  let snap = c(p, 'group');
  assert.strictEqual(snap.composer.hostId, 'takagi');
  assert.strictEqual(snap.composer.hostName, 'Takagi');
  assert.ok((snap.composer.hostLabel || '').includes('主持') && snap.composer.hostLabel.includes('Takagi'), '发送前显示 Takagi 本轮主持');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 2, '先由墨璃、小凛回答');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ['moli', 'xiaolin']);
  for (const r of service.requests) {
    assert.ok(r.stage === 'review' || r.memberId !== 'takagi', 'Takagi 暂不作为执行者');
  }
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '墨璃要点' });
  p.receive({ type: 'done', requestId: service.requests[1].id, text: '小凛要点' });
  assert.strictEqual(service.requests.length, 3);
  const reviewReq = service.requests[2];
  assert.strictEqual(reviewReq.memberId, 'takagi', '汇总只交给 Takagi');
  assert.strictEqual(reviewReq.stage, 'review');
  p.receive({ type: 'done', requestId: reviewReq.id, text: '结论：去京都' });
  assert.strictEqual(p.preferences().hostId, 'lingshuang', '原主持偏好不变');
  snap = c(p, 'group');
  assert.ok(slots(snap, 'takagi', 'review')[0], 'Takagi 给出评审结论');
  assert.ok(!slots(snap, 'lingshuang', 'review').length, '凌霜不参与本轮');
});

test('G15', '等待中为下一轮改选第三人只改新草稿，前一轮名单/归属不变', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '第一轮问题', 'parallel', ['moli', 'mingyue']);
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 2);
  const round1 = service.requests[0].roundId;
  p.openPanel();
  p.setPanelTargets(['moli', 'xiaolin', 'mingyue']);
  assert.strictEqual(p.confirmPanel(), true);
  let snap = c(p, 'group');
  assert.deepStrictEqual(snap.composer.recipients, ['moli', 'xiaolin', 'mingyue'], '新草稿已改为三人');
  assert.strictEqual(service.requests.length, 2, '改选不重发前一轮');
  assert.deepStrictEqual(service.requests.map((r) => r.memberId), ['moli', 'mingyue']);
  assert.deepStrictEqual(users(snap)[0].targets, ['moli', 'mingyue'], '前一轮气泡名单不变');
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '墨璃第一轮' });
  snap = c(p, 'group');
  assert.strictEqual(slots(snap, 'xiaolin').length, 0, '第三人不属于前一轮');
  assert.strictEqual(slots(snap, 'moli')[0].text, '墨璃第一轮', '回包归属不变');
  p.receive({ type: 'done', requestId: service.requests[1].id, text: '溟月第一轮' });
  // 新草稿补正文后发送第二轮
  snap = c(p, 'group');
  p.setDraft('group', snap.draft.trim() + ' 第二轮问题');
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 5, '第二轮三人各收到一次');
  const round2 = service.requests.slice(2);
  assert.deepStrictEqual(round2.map((r) => r.memberId), ['moli', 'xiaolin', 'mingyue']);
  for (const r of round2) assert.notStrictEqual(r.roundId, round1, '新轮次');
  assert.strictEqual(users(c(p, 'group')).length, 2);
});

test('G16', '已知与未知点名同时出现时未知优先阻止，修正后只列两人', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@墨璃 @小林 你好');
  let snap = c(p, 'group');
  assert.ok((snap.composer.hint || '').includes('未识别 @小林'), '未知点名优先阻止');
  assert.strictEqual(snap.composer.canSend, false);
  assert.strictEqual(p.send(), false);
  assert.strictEqual(service.requests.length, 0);
  p.setDraft('group', '@墨璃 @小凛 你好');
  snap = c(p, 'group');
  assert.ok(!snap.composer.hint);
  assert.deepStrictEqual(snap.composer.recipients, ['moli', 'xiaolin']);
  assert.strictEqual(snap.composer.canSend, true);
});

test('G17', '@所有人 与未知点名并存仍阻止，删除未知点名后才可全员发送', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@所有人 @小林 你好');
  let snap = c(p, 'group');
  assert.ok((snap.composer.hint || '').includes('未识别 @小林'));
  assert.strictEqual(p.send(), false);
  assert.strictEqual(service.requests.length, 0);
  p.setDraft('group', '@所有人 你好');
  snap = c(p, 'group');
  assert.ok(!snap.composer.hint);
  assert.deepStrictEqual(snap.composer.recipients, ALL);
  assert.strictEqual(p.send(), true);
  assert.strictEqual(service.requests.length, 5);
});

test('G18', '面板选评审三人并更换主持：至少三人出现主持选择且候选仅含已选，确认后输入区显示生效主持且未发送', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.openPanel();
  p.setPanelMode('review');
  p.setPanelTargets(['moli', 'xiaolin', 'mingyue']);
  let panel = p.panel();
  assert.ok(panel && panel.open);
  assert.deepStrictEqual(panel.hostOptions, ['moli', 'xiaolin', 'mingyue'], '主持候选仅含已选成员');
  assert.ok(!panel.hostOptions.includes('lingshuang') && !panel.hostOptions.includes('takagi'));
  p.setPanelHost('mingyue');
  assert.strictEqual(p.confirmPanel(), true);
  const snap = c(p, 'group');
  assert.strictEqual(service.requests.length, 0, '尚未发送');
  assert.strictEqual(snap.composer.mode, 'review');
  assert.strictEqual(snap.composer.hostId, 'mingyue');
  assert.strictEqual(snap.composer.hostName, '溟月');
  assert.ok((snap.composer.hostLabel || '').includes('溟月') && snap.composer.hostLabel.includes('主持'), '输入区显示生效主持');
  assert.deepStrictEqual(snap.composer.recipients, ['moli', 'xiaolin', 'mingyue']);
  assert.strictEqual(p.preferences().hostId, 'mingyue', '主持偏好保留');
  assert.strictEqual(p.preferences().mode, 'review', '模式保留');
  assert.strictEqual(p.send(), true);
  p.receive({ type: 'done', requestId: service.requests[0].id, text: '墨璃答' });
  p.receive({ type: 'done', requestId: service.requests[1].id, text: '小凛答' });
  assert.strictEqual(service.requests.length, 3);
  assert.strictEqual(service.requests[2].memberId, 'mingyue', '溟月主持评审');
  assert.strictEqual(service.requests[2].stage, 'review');
});

/* ───────────────────────── 04 中断、恢复与错误 ───────────────────────── */

test('E01', '断网发送提示当前离线且保留文字和点名，联网不自动发送', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '@墨璃 在吗');
  p.setNetwork('offline');
  const before = users(c(p, 'group')).length;
  assert.strictEqual(p.send(), false);
  assert.strictEqual(service.requests.length, 0);
  let snap = c(p, 'group');
  assert.ok((snap.notice || '').includes('当前离线，尚未发送'));
  assert.strictEqual(snap.draft, '@墨璃 在吗', '文字保留');
  assert.deepStrictEqual(snap.composer.recipients, ['moli'], '点名保留');
  assert.strictEqual(users(snap).length, before, '不生成已发送气泡');
  p.setNetwork('online');
  snap = c(p, 'group');
  assert.strictEqual(service.requests.length, 0, '联网不自动发送');
  assert.strictEqual(snap.draft, '@墨璃 在吗');
});

test('E02', '私聊明确拒收后标为未发出，只向原成员重试一次，原位消除错误不多提问', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '几点走？');
  p.receive({ type: 'error', requestId: req.id, code: 'rejected', delivered: false, message: 'rejected' });
  let snap = c(p, 'moli');
  let msg = users(snap)[0];
  assert.ok(msg, '用户消息仍在');
  assert.strictEqual(msg.status, 'failed', '标为未发出');
  const userMsgId = msg.id;
  assert.ok(msg.notice, '有未发出提示');
  assert.strictEqual(msg.canRetry, true);
  assert.strictEqual(msg.retryLabel, '重新发送');
  assert.strictEqual(slots(snap, 'moli').length, 0, '未发出的请求不留下回复位');
  assert.deepStrictEqual(snap.typing, []);
  assert.strictEqual(p.retry(msg.id), true, '可手动重新发送');
  assert.strictEqual(service.requests.length, 2, '只重试一次');
  assert.strictEqual(service.requests[1].memberId, 'moli', '仅向原成员');
  assert.strictEqual(service.requests[1].conversationId, 'moli');
  assert.strictEqual(service.requests[1].text, '几点走？');
  snap = c(p, 'moli');
  assert.strictEqual(users(snap).length, 1, '不多一条提问');
  msg = users(snap)[0];
  assert.strictEqual(msg.id, userMsgId, '不多一条提问，原位更新');
  assert.strictEqual(msg.status, 'sent', '原位消除错误');
  assert.strictEqual(msg.notice, null);
  assert.strictEqual(msg.canRetry, false);
  const retrySlot = slots(snap, 'moli')[0];
  assert.ok(retrySlot && retrySlot.requestId === service.requests[1].id);
  p.receive({ type: 'done', requestId: service.requests[1].id, text: '八点' });
  assert.strictEqual(slots(c(p, 'moli'), 'moli')[0].text, '八点');

  // 拒收后手动重试又遇登录过期：重试轮次也要保存原始草稿，解锁后不为空、不自动重发。
  const env2 = makeEnv();
  const p2 = env2.p;
  const s2 = env2.service;
  const req2 = sendPrivate(env2, 'moli', '几点走？');
  p2.receive({ type: 'error', requestId: req2.id, code: 'rejected', delivered: false });
  const failed2 = users(c(p2, 'moli'))[0];
  assert.strictEqual(p2.retry(failed2.id), true, '拒收后可手动重试');
  assert.strictEqual(s2.requests.length, 2);
  p2.receive({ type: 'error', requestId: s2.requests[1].id, code: 'auth_expired' });
  let snap2 = c(p2, 'moli');
  assert.strictEqual(snap2.locked, true, '重试请求遇登录过期进入锁定');
  assert.strictEqual(snap2.messages.length, 0, '锁定时隐藏聊天内容');
  assert.strictEqual(snap2.draft, '几点走？', '重试轮次锁定时保留原始草稿');
  assert.deepStrictEqual(snap2.composer.recipients, ['moli']);
  p2.unlock();
  snap2 = c(p2, 'moli');
  assert.strictEqual(snap2.locked, false);
  assert.strictEqual(snap2.draft, '几点走？', '解锁后草稿不为空');
  assert.strictEqual(s2.requests.length, 2, '解锁不自动重发');
  assert.deepStrictEqual(snap2.typing, [], '解锁后不残留等待');
  assert.strictEqual(snap2.composer.canSend, true, '解锁后可手动发送');

  // 回复等待中写下一句并按回车尝试发送，随后原请求被拒收：保留新草稿并清理忙碌提示。
  const env3 = makeEnv();
  const p3 = env3.p;
  const s3 = env3.service;
  const req3 = sendPrivate(env3, 'moli', '第一句');
  p3.setDraft('moli', '下一句');
  assert.strictEqual(p3.send(), false, '回复中不发送下一句');
  assert.ok(/正在回复|等待/.test(c(p3, 'moli').notice || ''), '尝试发送时提示等待');
  p3.receive({ type: 'error', requestId: req3.id, code: 'rejected', delivered: false });
  const snap3 = c(p3, 'moli');
  assert.strictEqual(users(snap3)[0].status, 'failed', '原消息标为未发出');
  assert.strictEqual(snap3.draft, '下一句', '保留下一句草稿不被旧内容覆盖');
  assert.ok(!/等待|正在回复|请稍候/.test(snap3.notice || ''), `拒收后清理忙碌提示（实际：${snap3.notice}）`);
  assert.deepStrictEqual(snap3.typing, [], '拒收后结束等待');
});

test('E03', '登录过期停止请求，显示请重新登录并隐藏聊天、保留草稿，重新解锁不自动重发', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '几点走？');
  p.receive({ type: 'error', requestId: req.id, code: 'auth_expired', message: 'login expired' });
  let snap = c(p, 'moli');
  assert.strictEqual(snap.locked, true, '进入锁定态');
  assert.ok((snap.notice || '').includes('请重新登录'));
  assert.strictEqual(snap.messages.length, 0, '隐藏聊天内容');
  assert.strictEqual(snap.draft, '几点走？', '保留草稿');
  assert.strictEqual(service.requests.length, 1);
  p.unlock();
  snap = c(p, 'moli');
  assert.strictEqual(snap.locked, false, '重新解锁');
  assert.strictEqual(snap.draft, '几点走？', '草稿仍在');
  assert.strictEqual(service.requests.length, 1, '不自动重发');
  assert.strictEqual(snap.messages.filter((m) => m.status === 'pending' || m.status === 'queued').length, 0, '请求已停止');

  // 群聊点名发送后锁屏：所有视图统一锁定并隐藏内容；回首页仍显示重新登录提示、不泄露摘要。
  const env2 = makeEnv({
    history: { moli: [{ id: 'h-moli', role: 'assistant', memberId: 'moli', text: '私聊旧摘要', ts: at(9, 40) }] }
  });
  const p2 = env2.p;
  const s2 = env2.service;
  p2.openConversation('group');
  p2.setDraft('group', '@墨璃 周末去哪儿？');
  assert.deepStrictEqual(c(p2, 'group').composer.recipients, ['moli']);
  assert.strictEqual(p2.send(), true);
  assert.strictEqual(s2.requests.length, 1, '群内点名墨璃只请求墨璃');
  const gReq = s2.requests[0];
  p2.receive({ type: 'error', requestId: gReq.id, code: 'auth_expired', message: 'login expired' });
  let gsnap = c(p2, 'group');
  assert.strictEqual(gsnap.locked, true, '群聊同步进入锁定态');
  assert.ok((gsnap.notice || '').includes('请重新登录'));
  assert.strictEqual(gsnap.messages.length, 0, '群聊隐藏消息');
  assert.ok(gsnap.draft.includes('@墨璃') && gsnap.draft.includes('周末去哪儿'), '保留含点名的完整草稿');
  assert.deepStrictEqual(gsnap.composer.recipients, ['moli'], '解锁前收件人仍为墨璃而非全员');
  const pm = c(p2, 'moli');
  assert.strictEqual(pm.locked, true, '其他会话同步锁定');
  assert.strictEqual(pm.messages.length, 0, '其他会话隐藏消息');
  assert.ok((pm.notice || '').includes('请重新登录'));
  p2.goHome();
  const lockedHome = p2.home();
  assert.strictEqual(lockedHome.locked, true, '首页同步进入锁定态');
  assert.ok(((lockedHome.notice || lockedHome.lockNotice) || '').includes('请重新登录'), '首页显示请重新登录提示');
  assert.ok(!JSON.stringify(lockedHome).includes('私聊旧摘要'), '锁定首页不得泄露私聊摘要');
  assert.ok(!JSON.stringify(lockedHome).includes('周末去哪儿'), '锁定首页不得泄露群聊内容');
  const beforeUnlockReqs = s2.requests.length;
  p2.unlock();
  gsnap = c(p2, 'group');
  assert.strictEqual(gsnap.locked, false, '解锁恢复');
  assert.ok(gsnap.draft.includes('@墨璃') && gsnap.draft.includes('周末去哪儿'), '解锁后草稿仍保留点名');
  assert.deepStrictEqual(gsnap.composer.recipients, ['moli'], '解锁后收件人保持墨璃，不变成全员');
  assert.strictEqual(s2.requests.length, beforeUnlockReqs, '解锁不自动重发');
  assert.strictEqual(p2.home().locked, false, '解锁后首页恢复');
  assert.ok(JSON.stringify(p2.home()).includes('私聊旧摘要'), '解锁后摘要恢复');

  // 锁屏时用户已写的新草稿不得被旧发送内容覆盖。
  const env3 = makeEnv();
  const p3 = env3.p;
  const s3 = env3.service;
  p3.openConversation('group');
  p3.setDraft('group', '@墨璃 第一版问题');
  assert.strictEqual(p3.send(), true);
  const req3 = s3.requests[0];
  p3.setDraft('group', '锁屏前新写的草稿');
  p3.receive({ type: 'error', requestId: req3.id, code: 'auth_expired' });
  let snap3 = c(p3, 'group');
  assert.strictEqual(snap3.locked, true);
  assert.strictEqual(snap3.draft, '锁屏前新写的草稿', '不覆盖用户更新后的草稿');
  p3.unlock();
  snap3 = c(p3, 'group');
  assert.strictEqual(snap3.draft, '锁屏前新写的草稿', '解锁后仍是新草稿');
  assert.strictEqual(s3.requests.length, 1, '解锁后不自动重发');

  // 并行群聊中墨璃已完成、溟月才报登录过期：解锁后保留已完成回答，草稿只保留未完成目标，不重复提交已送达成员。
  const env4 = makeEnv();
  const p4 = env4.p;
  const s4 = env4.service;
  p4.openConversation('group');
  p4.setDraft('group', '@墨璃 @溟月 周末去哪儿？');
  assert.deepStrictEqual(c(p4, 'group').composer.recipients, ['moli', 'mingyue']);
  assert.strictEqual(p4.send(), true);
  assert.strictEqual(s4.requests.length, 2);
  const m4 = reqOf(s4, 'group', 'moli')[0];
  const y4 = reqOf(s4, 'group', 'mingyue')[0];
  assert.ok(m4 && y4);
  p4.receive({ type: 'done', requestId: m4.id, text: '墨璃完整回答：去京都' });
  p4.receive({ type: 'error', requestId: y4.id, code: 'auth_expired' });
  let snap4 = c(p4, 'group');
  assert.strictEqual(snap4.locked, true);
  assert.strictEqual(snap4.messages.length, 0, '锁定隐藏全部消息');
  p4.unlock();
  snap4 = c(p4, 'group');
  assert.strictEqual(snap4.locked, false);
  const moliDone4 = slots(snap4, 'moli').find((s) => s.text === '墨璃完整回答：去京都');
  assert.ok(moliDone4 && moliDone4.status === 'done', '解锁后保留已完成的墨璃回答');
  assert.ok(!snap4.messages.some((m) => m.role === 'assistant' && m.memberId === 'moli' && (m.status === 'pending' || m.status === 'queued')),
    '已完成的墨璃不被重新排队');
  assert.ok(snap4.draft.includes('周末去哪儿'), '草稿保留原问题正文');
  assert.deepStrictEqual(snap4.composer.recipients, ['mingyue'],
    '草稿只保留未完成/未送达的溟月，不再提交已成功的墨璃');
  const beforeResend = s4.requests.length;
  assert.strictEqual(p4.send(), true, '解锁后可手动补发未完成目标');
  assert.strictEqual(s4.requests.length, beforeResend + 1, '只补发未完成目标一次');
  const newReq4 = s4.requests[s4.requests.length - 1];
  assert.strictEqual(newReq4.memberId, 'mingyue', '仅重发溟月，不重复提交墨璃');
  assert.strictEqual(newReq4.text, '周末去哪儿？');
  assert.strictEqual(slots(c(p4, 'group'), 'moli').filter((s) => s.status === 'done' && s.text === '墨璃完整回答：去京都').length, 1,
    '墨璃原回答仍在且未多一条');
});

test('E04', '凌霜不可用且原始错误含模拟凭据：只显示暂时不可用，不泄露凭据，墨璃答案保留', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const lReq = reqOf(service, 'group', 'lingshuang')[0];
  const mReq = reqOf(service, 'group', 'moli')[0];
  assert.ok(lReq && mReq);
  p.receive({ type: 'chunk', requestId: mReq.id, text: '墨璃推荐京都' });
  p.receive({ type: 'done', requestId: mReq.id });
  p.receive({
    type: 'error',
    requestId: lReq.id,
    code: 'unavailable',
    delivered: false,
    message: '上游凭据 sk-live-secret-123 无效'
  });
  const snap = c(p, 'group');
  const lSlot = slots(snap, 'lingshuang')[0];
  assert.ok(lSlot, '凌霜位置有状态');
  assert.strictEqual(lSlot.notice, '凌霜暂时不可用');
  assert.strictEqual(lSlot.text, '', '没有伪造回复');
  const raw = JSON.stringify(snap);
  assert.ok(!raw.includes('sk-live-secret-123'), '不出现模拟凭据');
  assert.ok(!raw.includes('上游凭据'), '不出现原始错误');
  const mSlot = slots(snap, 'moli')[0];
  assert.strictEqual(mSlot.status, 'done');
  assert.strictEqual(mSlot.text, '墨璃推荐京都');
});

test('E05', '溟月限流 30 秒：提示等待秒数，期间不可重发，到时只恢复手动操作', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'mingyue', '在吗');
  p.receive({ type: 'error', requestId: req.id, code: 'rate_limited', retryAfterSec: 30 });
  let slot = slots(c(p, 'mingyue'), 'mingyue')[0];
  assert.ok(slot, '有失败位');
  assert.strictEqual(slot.notice, '溟月请求过多，30 秒后再试');
  assert.strictEqual(slot.canRetry, false, '期间不能重发');
  env.advance(29999);
  slot = slots(c(p, 'mingyue'), 'mingyue')[0];
  assert.strictEqual(slot.canRetry, false, '29.999 秒仍不可重发');
  assert.strictEqual(p.retry(slot.id), false);
  assert.strictEqual(service.requests.length, 1);
  env.advance(1);
  slot = slots(c(p, 'mingyue'), 'mingyue')[0];
  assert.strictEqual(slot.canRetry, true, '到时可手动重试');
  assert.strictEqual(service.requests.length, 1, '到时不会自动重发');
  assert.strictEqual(p.retry(slot.id), true, '手动重试可用');
  assert.strictEqual(service.requests.length, 2);
  assert.strictEqual(service.requests[1].memberId, 'mingyue');
  assert.strictEqual(service.requests[1].text, '在吗');

  // 限流且可能已送达（delivered:true）：到时也不恢复重新发送，只允许查询原记录。
  const env2 = makeEnv();
  const p2 = env2.p;
  const s2 = env2.service;
  const req2 = sendPrivate(env2, 'mingyue', '在吗');
  p2.receive({ type: 'error', requestId: req2.id, code: 'rate_limited', retryAfterSec: 30, delivered: true });
  let slot2 = slots(c(p2, 'mingyue'), 'mingyue')[0];
  assert.ok(slot2);
  assert.ok((slot2.notice || '').includes('30 秒后再试'));
  assert.strictEqual(slot2.canRetry, false, '可能已送达期间不能重发');
  assert.strictEqual(slot2.canLookup, true, '可能已送达可查询原记录');
  env2.advance(30000);
  slot2 = slots(c(p2, 'mingyue'), 'mingyue')[0];
  assert.strictEqual(slot2.canRetry, false, '可能已送达即使等待到时也不恢复重发');
  assert.strictEqual(p2.retry(slot2.id), false, 'retry 不生效');
  assert.strictEqual(s2.requests.length, 1, '不自动重发');
  assert.strictEqual(p2.lookup(slot2.id), true, '到时仍可查询原记录');
  assert.strictEqual(s2.lookups.length, 1);
});

test('E06', '发送后 60 秒无进度无确认：显示尚未确认送达，结束忙碌，只允许查询不可重发', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '在吗');
  env.advance(59999);
  let snap = c(p, 'moli');
  assert.ok(snap.typing.includes('墨璃正在回复'), '59.999 秒时仍在等待');
  let slot = slots(snap, 'moli')[0];
  assert.ok(slot && !(slot.notice || '').includes('尚未确认送达'));
  env.advance(1);
  snap = c(p, 'moli');
  slot = slots(snap, 'moli')[0];
  assert.ok(slot, '超时后有对应请求位');
  assert.strictEqual(slot.status, 'unconfirmed');
  assert.ok((slot.notice || '').includes('尚未确认送达'));
  assert.strictEqual(slot.canLookup, true, '允许查询原记录');
  assert.strictEqual(slot.lookupLabel, '查找剩余回复');
  assert.strictEqual(slot.canRetry, false, '不允许重新发送');
  assert.deepStrictEqual(snap.typing, [], '结束忙碌');
  assert.strictEqual(service.requests.length, 1, '不自动重发');
  assert.strictEqual(p.lookup(slot.id), true);
  assert.strictEqual(service.lookups.length, 1);
  assert.strictEqual(service.lookups[0].memberId, 'moli');
  assert.strictEqual(service.lookups[0].stage, req.stage);

  // 重复的累计片段不算新内容，不得延长 60 秒无新内容/进度的计时。
  const env2 = makeEnv();
  const p2 = env2.p;
  const req2 = sendPrivate(env2, 'moli', '长回答');
  env2.advance(30000);
  p2.receive({ type: 'chunk', requestId: req2.id, text: '部分内容' });
  env2.advance(10000); // t=40s
  p2.receive({ type: 'chunk', requestId: req2.id, text: '部分内容' }); // 重复累计，不应续时
  env2.advance(49999); // t=89.999s，距新内容 59.999s
  let slot2 = slots(c(p2, 'moli'), 'moli')[0];
  assert.ok(slot2 && !(slot2.notice || '').includes('尚未确认送达'), '重复片段不续时，到时前仍在等待');
  env2.advance(1); // t=90s，自新内容起满 60 秒
  slot2 = slots(c(p2, 'moli'), 'moli')[0];
  assert.ok(slot2);
  assert.strictEqual(slot2.status, 'unconfirmed', '重复片段未延长计时，满 60 秒进入中断');
  assert.ok((slot2.notice || '').includes('尚未确认送达'));
});

test('E07', '溟月回半句后断线：保留半句并出现查找剩余回复，墨璃完整回复与原提问不变', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const mReq = reqOf(service, 'group', 'moli')[0];
  const yReq = reqOf(service, 'group', 'mingyue')[0];
  p.receive({ type: 'chunk', requestId: yReq.id, text: '可以去岚山' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'stream_error', message: 'socket closed' });
  p.receive({ type: 'chunk', requestId: mReq.id, text: '墨璃完整答案：去京都' });
  p.receive({ type: 'done', requestId: mReq.id });
  const snap = c(p, 'group');
  const ySlot = slots(snap, 'mingyue')[0];
  assert.ok(ySlot, '溟月回复位存在');
  assert.strictEqual(ySlot.text, '可以去岚山', '保留半句');
  assert.notStrictEqual(ySlot.status, 'done');
  assert.strictEqual(ySlot.canLookup, true);
  assert.strictEqual(ySlot.lookupLabel, '查找剩余回复');
  const mSlot = slots(snap, 'moli')[0];
  assert.ok(mSlot && mSlot.status === 'done' && mSlot.text === '墨璃完整答案：去京都', '墨璃完整回复不变');
  assert.strictEqual(users(snap)[0].text, '周末去哪儿', '原提问不变');
});

test('E08', '连点查找剩余回复只查一次对应成员与阶段，返回后原位替换并移除入口，不发新请求', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const yReq = reqOf(service, 'group', 'mingyue')[0];
  p.receive({ type: 'chunk', requestId: yReq.id, text: '可以去岚山' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'stream_error' });
  let slot = slots(c(p, 'group'), 'mingyue')[0];
  assert.ok(slot && slot.canLookup);
  const slotId = slot.id;
  const requestsBefore = service.requests.length;
  const first = p.lookup(slotId);
  const second = p.lookup(slotId);
  assert.strictEqual(first, true, '第一次点击生效');
  assert.strictEqual(second, false, '连点被合并');
  assert.strictEqual(service.lookups.length, 1, '仅查一次');
  const query = service.lookups[0];
  assert.strictEqual(query.memberId, 'mingyue', '对应成员');
  assert.strictEqual(query.stage, slot.stage, '对应阶段');
  assert.strictEqual(query.conversationId, 'group');
  assert.ok(query.id, '查询带 lookupId');
  assert.strictEqual(slots(c(p, 'group'), 'mingyue')[0].lookupPending, true);
  p.receive({ type: 'lookupResult', lookupId: query.id, status: 'found', text: '完整剩余回复：再去宇治' });
  const snap = c(p, 'group');
  const after = slots(snap, 'mingyue');
  assert.strictEqual(after.length, 1, '没有新气泡');
  slot = after[0];
  assert.strictEqual(slot.id, slotId, '原位替换');
  assert.strictEqual(slot.text, '完整剩余回复：再去宇治');
  assert.strictEqual(slot.canLookup, false, '移除查找入口');
  assert.strictEqual(slot.lookupPending, false);
  assert.strictEqual(slot.notice, null);
  assert.strictEqual(service.requests.length, requestsBefore, '没有新发送请求');
});

test('E09', '查找返回未找到：保留内容与入口并提示稍后再试', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const yReq = reqOf(service, 'group', 'mingyue')[0];
  p.receive({ type: 'chunk', requestId: yReq.id, text: '半句' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'stream_error' });
  const slot = slots(c(p, 'group'), 'mingyue')[0];
  p.lookup(slot.id);
  const query = service.lookups[0];
  p.receive({ type: 'lookupResult', lookupId: query.id, status: 'not_found' });
  const after = slots(c(p, 'group'), 'mingyue')[0];
  assert.strictEqual(after.text, '半句', '保留已有内容');
  assert.strictEqual(after.canLookup, true, '保留查询入口');
  assert.ok((after.notice || '').includes('还没查到，稍后再试'));
  assert.strictEqual(after.lookupPending, false);
  assert.strictEqual(p.lookup(after.id), true, '可再次查询');
  assert.strictEqual(service.lookups.length, 2);
});

test('E10', '查找时网络失败：保留已有内容，提示查找失败并允许再次查询', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const yReq = reqOf(service, 'group', 'mingyue')[0];
  p.receive({ type: 'chunk', requestId: yReq.id, text: '半句' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'stream_error' });
  const slot = slots(c(p, 'group'), 'mingyue')[0];
  p.lookup(slot.id);
  p.receive({ type: 'lookupResult', lookupId: service.lookups[0].id, status: 'network_error' });
  let after = slots(c(p, 'group'), 'mingyue')[0];
  assert.strictEqual(after.text, '半句');
  assert.ok((after.notice || '').includes('查找失败'));
  assert.strictEqual(after.canLookup, true, '允许再次查询');
  assert.strictEqual(after.lookupPending, false);
  assert.strictEqual(p.lookup(after.id), true);
  assert.strictEqual(service.lookups.length, 2);
  p.receive({ type: 'lookupResult', lookupId: service.lookups[1].id, status: 'found', text: '补全内容' });
  after = slots(c(p, 'group'), 'mingyue')[0];
  assert.strictEqual(after.text, '补全内容');
  assert.strictEqual(after.canLookup, false);

  // 查找入口调用 service.lookup 同步抛错时按网络失败处理，不得永久卡在查询中。
  const env2 = makeEnv();
  const p2 = env2.p;
  const s2 = env2.service;
  p2.openConversation('group');
  p2.setDraft('group', '周末去哪儿');
  p2.send();
  const yReq2 = reqOf(s2, 'group', 'mingyue')[0];
  p2.receive({ type: 'chunk', requestId: yReq2.id, text: '半句' });
  p2.receive({ type: 'error', requestId: yReq2.id, code: 'stream_error' });
  const slot2 = slots(c(p2, 'group'), 'mingyue')[0];
  const realLookup = s2.lookup.bind(s2);
  s2.lookup = () => { throw new Error('network down'); };
  assert.doesNotThrow(() => p2.lookup(slot2.id), '同步抛错不得冒泡卡死');
  let after2 = slots(c(p2, 'group'), 'mingyue')[0];
  assert.strictEqual(after2.text, '半句', '同步抛错保留已有内容');
  assert.ok((after2.notice || '').includes('查找失败'), '同步抛错提示查找失败');
  assert.strictEqual(after2.canLookup, true, '同步抛错后仍允许再次查询');
  assert.strictEqual(after2.lookupPending, false, '不得永久停在查询中');
  s2.lookup = realLookup;
  assert.strictEqual(p2.lookup(after2.id), true, '恢复后可再次查询');
  assert.strictEqual(s2.lookups.length, 1);
  p2.receive({ type: 'lookupResult', lookupId: s2.lookups[0].id, status: 'found', text: '补全内容' });
  after2 = slots(c(p2, 'group'), 'mingyue')[0];
  assert.strictEqual(after2.text, '补全内容');
});

test('E11', '正常结束但没有正文：显示没有收到内容并允许查询，空白不算成功', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '在吗');
  p.receive({ type: 'done', requestId: req.id });
  const snap = c(p, 'moli');
  const slot = slots(snap, 'moli')[0];
  assert.ok(slot);
  assert.notStrictEqual(slot.status, 'done', '空白不算成功');
  assert.strictEqual(slot.status, 'empty');
  assert.ok((slot.notice || '').includes('没有收到内容'));
  assert.strictEqual(slot.canLookup, true);
  assert.strictEqual(slot.lookupLabel, '查找剩余回复');
  assert.deepStrictEqual(snap.typing, []);
  assert.strictEqual(p.lookup(slot.id), true);
  assert.strictEqual(service.lookups.length, 1);
});

test('E12', '回前台重复同步语音与图片三次：各保留一条，提问在前，未读不累加', async () => {
  const seedMessages = [
    { id: 'u1', role: 'user', text: '发一段语音和图片', ts: at(9, 30) },
    { id: 'a1', role: 'assistant', memberId: 'moli', text: '', ts: at(9, 31), media: [{ kind: 'audio', key: 'voice-1', name: '语音.webm' }] },
    { id: 'a2', role: 'assistant', memberId: 'moli', text: '', ts: at(9, 32), media: [{ kind: 'image', key: 'img-1', name: 'photo.webp' }] }
  ];
  const env = makeEnv({ history: { moli: seedMessages }, unread: { moli: 1 } }, {
    sync: () => ({ ok: true, history: { moli: seedMessages } })
  });
  for (let i = 0; i < 3; i++) await env.p.onForeground();
  const snap = env.p.conversation('moli');
  assert.strictEqual(env.service.syncCalls, 3, '回前台同步三次');
  assert.strictEqual(snap.messages.length, 3, '不重复气泡');
  assert.strictEqual(snap.messages[0].role, 'user', '提问在前');
  assert.strictEqual(snap.messages[0].text, '发一段语音和图片');
  const audioCount = snap.messages.reduce((n, m) => n + (m.media || []).filter((x) => x.kind === 'audio').length, 0);
  const imageCount = snap.messages.reduce((n, m) => n + (m.media || []).filter((x) => x.kind === 'image').length, 0);
  assert.strictEqual(audioCount, 1, '仅一条语音');
  assert.strictEqual(imageCount, 1, '仅一条带图回复');
  assert.strictEqual(env.p.home().privates.find((x) => x.id === 'moli').unread, 1, '未读不累加');
  assert.strictEqual(env.p.view().name, 'home', '不跳页');

  // 同步补入比已有回答更早的提问：按消息时间顺序合并，不能追加到回答之后。
  const answer = { id: 'a-late', role: 'assistant', memberId: 'moli', text: '已有回答', ts: at(9, 32) };
  const question = { id: 'u-early', role: 'user', text: '较早的提问', ts: at(9, 30) };
  const envOrder = makeEnv({ history: { moli: [answer] } }, {
    sync: () => ({ ok: true, history: { moli: [question, answer] } })
  });
  await envOrder.p.onForeground();
  const ordered = envOrder.p.conversation('moli');
  assert.deepStrictEqual(ordered.messages.map((m) => m.id), ['u-early', 'a-late'], '补充较早提问后按顺序合并，不追加到回答之后');
  assert.strictEqual(ordered.messages[0].role, 'user');
  assert.strictEqual(ordered.messages[1].role, 'assistant');

  // 已读状态不被旧快照恢复：读完墨璃后再同步返回 unread:1，不应重新长出角标。
  const unreadHistory = { moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '新消息', ts: at(9, 40) }] };
  const envUnread = makeEnv({ history: unreadHistory, unread: { moli: 1 } }, {
    sync: () => ({ ok: true, history: unreadHistory, unread: { moli: 1 } })
  });
  envUnread.p.openConversation('moli');
  envUnread.p.goHome();
  assert.strictEqual(envUnread.p.home().privates.find((x) => x.id === 'moli').unread, 0, '进入会话已清未读');
  await envUnread.p.onForeground();
  assert.strictEqual(envUnread.p.home().privates.find((x) => x.id === 'moli').unread, 0, '旧快照未读不得恢复已读角标');

  // 已读会话收到真正的新消息仍需计入未读；重复同步同一快照不累加；读完后旧快照不得恢复角标。
  const oldGroupMsg = { id: 'g-old', role: 'assistant', memberId: 'moli', text: '旧群消息', ts: at(9, 30) };
  const newGroupMsg = { id: 'g-new', role: 'assistant', memberId: 'mingyue', text: '新群消息', ts: at(9, 50) };
  const envGroupUnread = makeEnv(
    { history: { group: [oldGroupMsg] }, unread: { group: 0 } },
    { sync: () => ({ ok: true, history: { group: [oldGroupMsg, newGroupMsg] }, unread: { group: 1 } }) }
  );
  envGroupUnread.p.openConversation('group'); // 先读过旧群消息
  envGroupUnread.p.goHome();
  envGroupUnread.p.openConversation('moli'); // 当前在私聊，群聊不在前台
  await envGroupUnread.p.onForeground();
  let gh = envGroupUnread.p.home();
  assert.strictEqual(gh.group.unread, 1, '已读会话收到真正的新消息后应显示未读 1');
  assert.ok(gh.group.lastText.includes('新群消息'), '群摘要更新为新消息');
  await envGroupUnread.p.onForeground();
  assert.strictEqual(envGroupUnread.p.home().group.unread, 1, '重复同步同一新消息不累加未读');
  envGroupUnread.p.openConversation('group'); // 读完新消息
  envGroupUnread.p.goHome();
  assert.strictEqual(envGroupUnread.p.home().group.unread, 0, '打开群聊后未读清零');
  await envGroupUnread.p.onForeground();
  assert.strictEqual(envGroupUnread.p.home().group.unread, 0, '读完后旧快照 unread:1 不得恢复角标');
});

test('E13', '完整回复后迟到的较短旧片段不回退文字也不恢复等待', () => {
  const env = makeEnv();
  const { p } = env;
  const req = sendPrivate(env, 'moli', '几点走？');
  p.receive({ type: 'chunk', requestId: req.id, text: '完整内容' });
  p.receive({ type: 'done', requestId: req.id, text: '完整内容' });
  p.receive({ type: 'chunk', requestId: req.id, text: '旧片段' });
  const snap = c(p, 'moli');
  const slot = slots(snap, 'moli')[0];
  assert.ok(slot);
  assert.strictEqual(slot.text, '完整内容', '文字不回退');
  assert.strictEqual(slot.status, 'done', '不恢复等待状态');
  assert.deepStrictEqual(snap.typing, []);
  assert.strictEqual(slots(snap, 'moli').length, 1);

  // 累计「一二三」后迟到较短旧前缀「一」：不得覆盖当前文本也不续时；随后合法缺省 text 的 done 沿用累计全文。
  const env2 = makeEnv();
  const p2 = env2.p;
  const req2 = sendPrivate(env2, 'moli', '数数');
  env2.advance(30000);
  p2.receive({ type: 'chunk', requestId: req2.id, text: '一二三' });
  env2.advance(10000);
  p2.receive({ type: 'chunk', requestId: req2.id, text: '一' });
  let slot2 = slots(c(p2, 'moli'), 'moli')[0];
  assert.ok(slot2);
  assert.strictEqual(slot2.text, '一二三', '较短旧前缀不得回退当前累计文本');
  p2.receive({ type: 'done', requestId: req2.id });
  const snap2 = c(p2, 'moli');
  slot2 = slots(snap2, 'moli')[0];
  assert.strictEqual(slot2.status, 'done', '缺省 text 的 done 按已累计全文正常完成');
  assert.strictEqual(slot2.text, '一二三', '缺省 text 的 done 不得退回迟到的旧前缀「一」');
  assert.deepStrictEqual(snap2.typing, []);

  // 迟到旧前缀不应延长 60 秒计时：有新内容后满 60 秒仍进入中断。
  const env3 = makeEnv();
  const p3 = env3.p;
  const req3 = sendPrivate(env3, 'moli', '数数');
  env3.advance(10000);
  p3.receive({ type: 'chunk', requestId: req3.id, text: '一二三' });
  env3.advance(10000);
  p3.receive({ type: 'chunk', requestId: req3.id, text: '一' });
  env3.advance(49999);
  let slot3 = slots(c(p3, 'moli'), 'moli')[0];
  assert.strictEqual(slot3.status, 'pending', '新内容后 59.999 秒仍在等待');
  assert.ok(!(slot3.notice || '').includes('尚未确认送达'));
  env3.advance(1);
  slot3 = slots(c(p3, 'moli'), 'moli')[0];
  assert.strictEqual(slot3.status, 'unconfirmed', '迟到旧前缀不续时，新内容后满 60 秒中断');
});

test('E14', '评审中一位执行者失败一位成功：主持人只收成功内容与缺席标记，结论旁标注缺少谁', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  const mReq = service.requests.find((r) => r.memberId === 'moli');
  const yReq = service.requests.find((r) => r.memberId === 'mingyue');
  assert.ok(mReq && yReq);
  p.receive({ type: 'done', requestId: mReq.id, text: '墨璃要点：去京都' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'unavailable', message: 'boom' });
  assert.strictEqual(service.requests.length, 3, '主持人收到评审请求');
  const hostReq = service.requests[2];
  assert.strictEqual(hostReq.memberId, 'lingshuang');
  assert.strictEqual(hostReq.stage, 'review');
  assert.ok(hostReq.context && Array.isArray(hostReq.context.answers), '评审输入含成功回答');
  assert.deepStrictEqual(hostReq.context.answers.map((a) => a.memberId), ['moli'], '只含成功执行者');
  assert.ok(hostReq.context.answers[0].text.includes('去京都'));
  assert.ok(Array.isArray(hostReq.context.missing) && hostReq.context.missing.some((m) => m.memberId === 'mingyue'), '含缺席标记');
  const promptText = JSON.stringify({ prompt: hostReq.prompt, context: hostReq.context });
  assert.ok(promptText.includes('去京都'), '成功内容传给主持人');
  assert.ok(promptText.includes('溟月'), '缺席者姓名传给主持人');
  assert.ok(!JSON.stringify(hostReq.context.answers).includes('伪造'), '不含伪造回答');
  p.receive({ type: 'done', requestId: hostReq.id, text: '评审结论：去京都' });
  const conclusion = slots(c(p, 'group'), 'lingshuang', 'review')[0];
  assert.ok(conclusion);
  assert.strictEqual(conclusion.status, 'done');
  assert.ok((conclusion.annotation || '').includes('缺少') && conclusion.annotation.includes('溟月'), '结论旁标注缺少溟月的意见');
  assert.strictEqual(slots(c(p, 'group'), 'moli')[0].text, '墨璃要点：去京都');

  // 执行者被明确拒收后重试：重试应重新进入 pending，主持必须等正在重试的执行者完成后才开始。
  const env2 = makeEnv();
  const p2 = env2.p;
  const s2 = env2.service;
  groupDraftWithPanel(p2, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p2.setDraft('group', c(p2, 'group').draft);
  assert.strictEqual(p2.send(), true);
  assert.strictEqual(s2.requests.length, 2);
  const mReq2 = s2.requests.find((r) => r.memberId === 'moli');
  const yReq2 = s2.requests.find((r) => r.memberId === 'mingyue');
  p2.receive({ type: 'error', requestId: yReq2.id, code: 'rejected', delivered: false });
  const ySlotRejected = slots(c(p2, 'group'), 'mingyue')[0];
  assert.ok(ySlotRejected && ySlotRejected.canRetry, '被拒收的执行者可重试');
  assert.strictEqual(p2.retry(ySlotRejected.id), true, '重试被拒收的执行者');
  assert.strictEqual(s2.requests.length, 3, '重试发出新请求');
  const yRetryReq = s2.requests[2];
  assert.strictEqual(yRetryReq.memberId, 'mingyue');
  assert.strictEqual(s2.requests.filter((r) => r.stage === 'review').length, 0, '主持尚未开始');
  const ySlotRetry = slots(c(p2, 'group'), 'mingyue')[0];
  assert.ok(ySlotRetry && ySlotRetry.status === 'pending', '重试中的执行者应重新进入 pending 等待');
  p2.receive({ type: 'done', requestId: mReq2.id, text: '墨璃要点' });
  assert.strictEqual(s2.requests.filter((r) => r.stage === 'review').length, 0, '墨璃完成但溟月仍在重试，主持不得提前评审');
  assert.strictEqual(s2.requests.length, 3, '主持未提前收到请求');
  p2.receive({ type: 'done', requestId: yRetryReq.id, text: '溟月补齐要点' });
  const hostReq2 = s2.requests.find((r) => r.memberId === 'lingshuang' && r.stage === 'review');
  assert.ok(hostReq2, '所有执行者（含重试）结束后主持才开始评审');
  assert.deepStrictEqual(hostReq2.context.answers.map((a) => a.memberId).sort(), ['mingyue', 'moli'], '主持收到两位执行者的成功要点');
  assert.ok(JSON.stringify(hostReq2.context).includes('溟月补齐要点'), '重试后的要点传给主持');

  // 主持人评审请求遇 queue_full 后手动重试：结论仍需保留原有缺席标注（缺溟月）。
  const env3 = makeEnv();
  const p3 = env3.p;
  const s3 = env3.service;
  groupDraftWithPanel(p3, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p3.setDraft('group', c(p3, 'group').draft);
  assert.strictEqual(p3.send(), true);
  const m3 = s3.requests.find((r) => r.memberId === 'moli');
  const y3 = s3.requests.find((r) => r.memberId === 'mingyue');
  p3.receive({ type: 'done', requestId: m3.id, text: '墨璃要点：去京都' });
  p3.receive({ type: 'error', requestId: y3.id, code: 'unavailable', message: 'boom' });
  assert.strictEqual(s3.requests.length, 3, '主持人开始评审');
  const hostReq3 = s3.requests[2];
  assert.strictEqual(hostReq3.memberId, 'lingshuang');
  assert.strictEqual(hostReq3.stage, 'review');
  p3.receive({ type: 'error', requestId: hostReq3.id, code: 'queue_full', delivered: false });
  const hostSlot3 = slots(c(p3, 'group'), 'lingshuang', 'review')[0];
  assert.ok(hostSlot3 && hostSlot3.canRetry, '主持人请求遇到队列满可手动重试');
  assert.strictEqual(p3.retry(hostSlot3.id), true, '重试主持评审');
  assert.strictEqual(s3.requests.length, 4, '重试主持人只新增一条评审请求');
  const hostRetryReq3 = s3.requests[3];
  assert.strictEqual(hostRetryReq3.memberId, 'lingshuang');
  assert.strictEqual(hostRetryReq3.stage, 'review');
  assert.ok(Array.isArray(hostRetryReq3.context.missing) && hostRetryReq3.context.missing.some((m) => m.memberId === 'mingyue'),
    '重试仍携带缺席标记');
  p3.receive({ type: 'done', requestId: hostRetryReq3.id, text: '评审结论：去京都' });
  const conclusion3 = slots(c(p3, 'group'), 'lingshuang', 'review').find((s) => s.status === 'done');
  assert.ok(conclusion3, '主持人重试成功出现结论');
  assert.ok((conclusion3.annotation || '').includes('缺少') && conclusion3.annotation.includes('溟月'),
    `重试成功后结论旁仍标注缺少溟月（实际：${conclusion3.annotation}）`);

  // 主持已开始后才手动重试此前被拒收的执行者：迟到成功只补原气泡并标注未计入，不重跑评审。
  const env4 = makeEnv();
  const p4 = env4.p;
  const s4 = env4.service;
  groupDraftWithPanel(p4, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p4.setDraft('group', c(p4, 'group').draft);
  assert.strictEqual(p4.send(), true);
  const m4 = s4.requests.find((r) => r.memberId === 'moli');
  const y4 = s4.requests.find((r) => r.memberId === 'mingyue');
  p4.receive({ type: 'error', requestId: y4.id, code: 'rejected', delivered: false });
  p4.receive({ type: 'done', requestId: m4.id, text: '墨璃要点：去京都' });
  assert.strictEqual(s4.requests.length, 3, '缺席的溟月不阻塞主持评审开始');
  const hostReq4 = s4.requests[2];
  assert.strictEqual(hostReq4.memberId, 'lingshuang');
  assert.strictEqual(hostReq4.stage, 'review');
  p4.receive({ type: 'done', requestId: hostReq4.id, text: '评审结论：去京都' });
  const beforeRetry4 = s4.requests.length;
  const ySlot4 = slots(c(p4, 'group'), 'mingyue')[0];
  assert.ok(ySlot4 && ySlot4.canRetry, '被拒收执行者仍可手动重试');
  assert.strictEqual(p4.retry(ySlot4.id), true, '主持开始后手动重试执行者');
  assert.strictEqual(s4.requests.length, beforeRetry4 + 1, '只新增执行者请求，不重跑评审');
  const lateReq4 = s4.requests[s4.requests.length - 1];
  assert.strictEqual(lateReq4.memberId, 'mingyue');
  assert.notStrictEqual(lateReq4.stage, 'review');
  p4.receive({ type: 'done', requestId: lateReq4.id, text: '溟月迟到补充' });
  const snap4 = c(p4, 'group');
  const filled4 = slots(snap4, 'mingyue').find((s) => s.text === '溟月迟到补充');
  assert.ok(filled4, '迟到成功补到溟月原气泡');
  assert.strictEqual(filled4.annotation, '未计入本次结论', '迟到成功标注未计入结论');
  assert.strictEqual(s4.requests.filter((r) => r.stage === 'review').length, 1, '不重跑评审');
  const conclusion4 = slots(snap4, 'lingshuang', 'review')[0];
  assert.strictEqual(conclusion4.text, '评审结论：去京都', '结论不变');
  assert.ok((conclusion4.annotation || '').includes('缺少') && conclusion4.annotation.includes('溟月'), '原缺席标注保留');
});

test('E15', '指挥官分工失败：提示并让成员按原问题回答一次，汇总仅依据成功内容', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'commander', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  assert.strictEqual(service.requests.length, 1);
  const planReq = service.requests[0];
  assert.strictEqual(planReq.stage, 'plan');
  p.receive({ type: 'error', requestId: planReq.id, code: 'stream_error' });
  let snap = c(p, 'group');
  assert.ok((snap.notice || '').includes('未能分工，成员按原问题回答'));
  assert.strictEqual(service.requests.length, 3, '执行者各收到一次原问题');
  const execs = service.requests.filter((r) => r.stage === 'execute');
  assert.deepStrictEqual(execs.map((r) => r.memberId), ['moli', 'mingyue']);
  for (const r of execs) {
    assert.strictEqual(r.text, '周末去哪儿', '按原问题执行');
    assert.ok(r.prompt.includes('周末去哪儿'));
    assert.ok(!r.context || !r.context.plan, '没有分工内容');
  }
  p.receive({ type: 'done', requestId: execs[0].id, text: '墨璃执行结果' });
  p.receive({ type: 'error', requestId: execs[1].id, code: 'unavailable', message: 'down' });
  assert.strictEqual(service.requests.length, 4, '汇总只依据成功内容发起');
  const summaryReq = service.requests[3];
  assert.strictEqual(summaryReq.memberId, 'lingshuang');
  assert.strictEqual(summaryReq.stage, 'summary');
  assert.deepStrictEqual(summaryReq.context.answers.map((a) => a.memberId), ['moli']);
  assert.ok(summaryReq.context.missing.some((m) => m.memberId === 'mingyue'));
  assert.ok(JSON.stringify({ prompt: summaryReq.prompt, context: summaryReq.context }).includes('墨璃执行结果'));
  assert.ok(!JSON.stringify(summaryReq.context.answers).includes('溟月答'));
  p.receive({ type: 'done', requestId: summaryReq.id, text: '汇总：去京都' });
  const summarySlot = slots(c(p, 'group'), 'lingshuang', 'summary')[0];
  assert.ok(summarySlot && summarySlot.status === 'done' && summarySlot.text === '汇总：去京都');
});

test('E16', '接力第一位失败：下一位继续且输入不含虚构前序回答，失败位置可辨认', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'relay', ['moli', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  assert.strictEqual(service.requests.length, 1);
  const firstReq = service.requests[0];
  assert.strictEqual(firstReq.memberId, 'moli');
  p.receive({ type: 'error', requestId: firstReq.id, code: 'unavailable', message: 'down' });
  assert.strictEqual(service.requests.length, 2, '下一位继续');
  const second = service.requests[1];
  assert.strictEqual(second.memberId, 'mingyue');
  assert.ok(!second.context || !second.context.prior, '不含虚构的前序回答');
  assert.strictEqual(second.text, '周末去哪儿');
  assert.ok(second.prompt.includes('周末去哪儿'));
  const failed = slots(c(p, 'group'), 'moli')[0];
  assert.ok(failed, '失败位置有记录');
  assert.notStrictEqual(failed.status, 'done', '失败位置可辨认');
  assert.ok(failed.notice, '失败有提示文案');
  assert.strictEqual(failed.text, '', '不伪造回答');
  p.receive({ type: 'done', requestId: second.id, text: '溟月继续回答' });
  assert.strictEqual(slots(c(p, 'group'), 'mingyue')[0].status, 'done');
  assert.strictEqual(slots(c(p, 'group'), 'mingyue')[0].text, '溟月继续回答');
});

test('E17', '所有执行者都失败：结束等待并提示没有有效回答，不生成空内容汇总', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  const execs = service.requests.slice();
  assert.strictEqual(execs.length, 2);
  p.receive({ type: 'error', requestId: execs[0].id, code: 'unavailable' });
  p.receive({ type: 'error', requestId: execs[1].id, code: 'stream_error' });
  const snap = c(p, 'group');
  assert.ok((snap.notice || '').includes('本轮没有收到有效回答'));
  assert.strictEqual(service.requests.length, 2, '不生成基于空内容的汇总');
  assert.ok(!service.requests.some((r) => r.stage === 'review'));
  assert.deepStrictEqual(snap.typing, [], '结束等待');
  assert.ok(!slots(snap, 'lingshuang', 'review').some((s) => s.status === 'done'), '没有结论');
});

test('E18', '主持最终汇总失败：保留个人回答，仅汇总位置报错并可单独查询该阶段', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  const execs = service.requests.slice();
  p.receive({ type: 'done', requestId: execs[0].id, text: '墨璃要点' });
  p.receive({ type: 'done', requestId: execs[1].id, text: '溟月要点' });
  assert.strictEqual(service.requests.length, 3);
  const reviewReq = service.requests[2];
  p.receive({ type: 'error', requestId: reviewReq.id, code: 'stream_error', message: 'summary failed' });
  let snap = c(p, 'group');
  assert.strictEqual(slots(snap, 'moli')[0].text, '墨璃要点', '保留个人回答');
  assert.strictEqual(slots(snap, 'mingyue')[0].text, '溟月要点', '保留个人回答');
  const hostSlot = slots(snap, 'lingshuang', 'review')[0];
  assert.ok(hostSlot, '汇总位置存在');
  assert.strictEqual(hostSlot.status, 'error');
  assert.ok(hostSlot.notice, '仅汇总位置报错');
  assert.strictEqual(hostSlot.canLookup, true, '可单独查询该阶段');
  assert.strictEqual(hostSlot.lookupLabel, '查找剩余回复');
  assert.strictEqual(users(snap)[0].text, '周末去哪儿');
  assert.strictEqual(p.lookup(hostSlot.id), true);
  assert.strictEqual(service.lookups.length, 1);
  const q = service.lookups[0];
  assert.strictEqual(q.memberId, 'lingshuang');
  assert.strictEqual(q.stage, 'review');
  assert.strictEqual(q.conversationId, 'group');
  p.receive({ type: 'lookupResult', lookupId: q.id, status: 'found', text: '补到的最终评审结论' });
  const after = slots(c(p, 'group'), 'lingshuang', 'review')[0];
  assert.strictEqual(after.text, '补到的最终评审结论');
  assert.strictEqual(after.canLookup, false);
});

test('E19', '无法解析的事件或未知错误：对应请求显示回复异常，保留文字可查询，页面仍可返回', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const mReq = reqOf(service, 'group', 'moli')[0];
  p.receive({ type: 'chunk', requestId: mReq.id, text: '已收到一半' });
  p.receive({ type: 'garbled_event', requestId: mReq.id });
  const snap = c(p, 'group');
  const slot = slots(snap, 'moli')[0];
  assert.ok(slot, '对应请求仍在');
  assert.strictEqual(slot.status, 'abnormal');
  assert.ok((slot.notice || '').includes('回复异常'));
  assert.strictEqual(slot.text, '已收到一半', '保留已收文字');
  assert.strictEqual(slot.canLookup, true, '允许查询');
  assert.strictEqual(slot.lookupLabel, '查找剩余回复');
  assert.ok(!snap.typing.includes('墨璃正在回复'), '等待已结束');
  p.goHome();
  assert.deepStrictEqual(p.view(), { name: 'home' }, '页面仍可返回');

  // chunk.text 类型错误属于无法解析的事件，不能静默忽略。
  const env2 = makeEnv();
  const p2 = env2.p;
  const req2 = sendPrivate(env2, 'moli', '在吗');
  p2.receive({ type: 'chunk', requestId: req2.id, text: '已收到一半' });
  p2.receive({ type: 'chunk', requestId: req2.id, text: 123 });
  const snap2 = c(p2, 'moli');
  const slot2 = slots(snap2, 'moli')[0];
  assert.ok(slot2, '对应请求仍在');
  assert.strictEqual(slot2.status, 'abnormal', 'chunk.text 类型错误按畸形事件处理');
  assert.ok((slot2.notice || '').includes('回复异常'));
  assert.strictEqual(slot2.text, '已收到一半', '畸形事件保留已收文字');
  assert.strictEqual(slot2.canLookup, true, '畸形事件允许查询');
  assert.deepStrictEqual(snap2.typing, [], '畸形事件结束等待');
  p2.receive({ type: 'chunk', requestId: req2.id, text: '迟到片段' });
  assert.strictEqual(slots(c(p2, 'moli'), 'moli')[0].text, '已收到一半', '异常后迟到片段不覆盖已收文字');

  // 已有半句后 done.text 为对象：按畸形事件处理，保留半句、报异常、可查找，且半句不得当作成功纳入评审。
  const env3 = makeEnv();
  const p3 = env3.p;
  const s3 = env3.service;
  groupDraftWithPanel(p3, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p3.setDraft('group', c(p3, 'group').draft);
  assert.strictEqual(p3.send(), true);
  const m3 = s3.requests.find((r) => r.memberId === 'moli');
  const y3 = s3.requests.find((r) => r.memberId === 'mingyue');
  p3.receive({ type: 'chunk', requestId: m3.id, text: '墨璃半句' });
  p3.receive({ type: 'done', requestId: m3.id, text: { bad: true } });
  let slot3 = slots(c(p3, 'group'), 'moli')[0];
  assert.ok(slot3, '对应请求仍在');
  assert.strictEqual(slot3.status, 'abnormal', 'done.text 非字符串按畸形事件处理');
  assert.ok((slot3.notice || '').includes('回复异常'));
  assert.strictEqual(slot3.text, '墨璃半句', '保留已收半句');
  assert.strictEqual(slot3.canLookup, true, '畸形 done 后允许查找');
  assert.ok(!slots(c(p3, 'group'), 'moli').some((s) => s.status === 'done'), '半句不算成功');
  p3.receive({ type: 'done', requestId: y3.id, text: '溟月要点：去大阪' });
  assert.strictEqual(s3.requests.length, 3, '评审在溟月完成后开始');
  const hostReq3 = s3.requests[2];
  assert.strictEqual(hostReq3.memberId, 'lingshuang');
  assert.ok(Array.isArray(hostReq3.context.answers), '评审输入含成功回答');
  assert.deepStrictEqual(hostReq3.context.answers.map((a) => a.memberId), ['mingyue'], '墨璃半句不得纳入评审');
  assert.ok(Array.isArray(hostReq3.context.missing) && hostReq3.context.missing.some((m) => m.memberId === 'moli'),
    '墨璃按缺席标记');
});

test('E20', '评审或汇总开始后才补到的执行者内容：只补原气泡并标注未计入，不重启任何阶段', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  const mReq = service.requests.find((r) => r.memberId === 'moli');
  const yReq = service.requests.find((r) => r.memberId === 'mingyue');
  p.receive({ type: 'done', requestId: mReq.id, text: '墨璃答' });
  p.receive({ type: 'error', requestId: yReq.id, code: 'stream_error' });
  assert.strictEqual(service.requests.length, 3, '评审已开始');
  const reviewReq = service.requests[2];
  p.receive({ type: 'done', requestId: reviewReq.id, text: '评审结论' });
  const ySlot = slots(c(p, 'group'), 'mingyue')[0];
  assert.ok(ySlot && ySlot.canLookup);
  p.lookup(ySlot.id);
  p.receive({ type: 'lookupResult', lookupId: service.lookups[0].id, status: 'found', text: '溟月迟到的回答' });
  let snap = c(p, 'group');
  const filled = slots(snap, 'mingyue')[0];
  assert.strictEqual(filled.text, '溟月迟到的回答', '补齐原气泡');
  assert.strictEqual(filled.annotation, '未计入本次结论');
  assert.strictEqual(slots(snap, 'lingshuang', 'review')[0].text, '评审结论', '结论未被改写');
  assert.strictEqual(service.requests.length, 3, '不再触发评审');
  assert.deepStrictEqual(snap.typing, []);

  // 已经结束且没有结论的轮次也不因迟到内容重启
  const env2 = makeEnv();
  groupDraftWithPanel(env2.p, '周末去哪儿', 'review', ['moli', 'lingshuang', 'mingyue']);
  env2.p.setDraft('group', c(env2.p, 'group').draft);
  env2.p.send();
  const reqs2 = env2.service.requests.slice();
  assert.strictEqual(reqs2.length, 2);
  env2.p.receive({ type: 'error', requestId: reqs2[0].id, code: 'unavailable' });
  env2.p.receive({ type: 'error', requestId: reqs2[1].id, code: 'stream_error' });
  assert.ok((c(env2.p, 'group').notice || '').includes('本轮没有收到有效回答'));
  const late = slots(c(env2.p, 'group'), 'mingyue')[0];
  env2.p.lookup(late.id);
  env2.p.receive({ type: 'lookupResult', lookupId: env2.service.lookups[0].id, status: 'found', text: '迟到补全' });
  const snap2 = c(env2.p, 'group');
  assert.strictEqual(slots(snap2, 'mingyue')[0].text, '迟到补全');
  assert.strictEqual(slots(snap2, 'mingyue')[0].annotation, '未计入本次结论');
  assert.strictEqual(env2.service.requests.length, 2, '不因补全重启或发起评审');
  assert.ok(!env2.service.requests.some((r) => r.stage === 'review'));
  assert.deepStrictEqual(snap2.typing, []);
});

test('E21', '墨璃队列已满：提示排队消息太多，只允许手动重试墨璃，其他成员不重跑', () => {
  const env = makeEnv();
  const { p, service } = env;
  groupDraftWithPanel(p, '周末去哪儿', 'parallel', ['moli', 'xiaolin']);
  p.setDraft('group', c(p, 'group').draft);
  p.send();
  assert.strictEqual(service.requests.length, 2);
  const mReq = service.requests.find((r) => r.memberId === 'moli');
  const xReq = service.requests.find((r) => r.memberId === 'xiaolin');
  p.receive({ type: 'done', requestId: xReq.id, text: '小凛答' });
  p.receive({ type: 'error', requestId: mReq.id, code: 'queue_full', delivered: false });
  let snap = c(p, 'group');
  let mSlot = slots(snap, 'moli')[0];
  assert.ok(mSlot);
  assert.strictEqual(mSlot.notice, '墨璃排队消息太多，请稍后再发');
  assert.strictEqual(mSlot.canRetry, true);
  assert.ok(mSlot.retryLabel);
  assert.strictEqual(slots(snap, 'xiaolin')[0].text, '小凛答');
  assert.strictEqual(service.requests.length, 2, '不自动重试');
  assert.strictEqual(p.retry(mSlot.id), true);
  assert.strictEqual(service.requests.length, 3, '只重试墨璃一次');
  assert.strictEqual(service.requests[2].memberId, 'moli', '只重发墨璃');
  assert.strictEqual(service.requests[2].text, '周末去哪儿');
  assert.strictEqual(service.requests[2].conversationId, 'group');
  assert.strictEqual(users(c(p, 'group')).length, 1, '不新增提问');
  p.receive({ type: 'done', requestId: service.requests[2].id, text: '墨璃重试答' });
  snap = c(p, 'group');
  assert.strictEqual(slots(snap, 'moli').length, 1, '原位一条墨璃回复');
  assert.strictEqual(slots(snap, 'moli')[0].text, '墨璃重试答');
  assert.strictEqual(slots(snap, 'moli')[0].status, 'done');
  assert.strictEqual(slots(snap, 'xiaolin')[0].text, '小凛答', '其他成员任务未重跑');
  assert.strictEqual(slots(snap, 'xiaolin')[0].status, 'done');
});

test('E22', '明确排队等待 61 秒不误报回复中断，排队超时后显示未发送并保留原文手动重试', () => {
  const env = makeEnv();
  const { p, service } = env;
  p.openConversation('group');
  p.setDraft('group', '周末去哪儿');
  p.send();
  const groupMoli = reqOf(service, 'group', 'moli')[0];
  assert.ok(groupMoli);
  p.openConversation('moli');
  p.setDraft('moli', '排队的那句');
  assert.strictEqual(p.send(), true, '私聊接受排队');
  const privateMoli = reqOf(service, 'moli', 'moli')[0];
  assert.ok(privateMoli);
  assert.strictEqual(slotOf(p, 'moli', privateMoli.id).status, 'queued');
  assert.ok(c(p, 'moli').typing.includes('等待墨璃'));
  const totalReqs = service.requests.length;
  env.advance(30000);
  p.receive({ type: 'progress', requestId: groupMoli.id });
  env.advance(30000);
  p.receive({ type: 'progress', requestId: groupMoli.id });
  env.advance(1000);
  let snap = c(p, 'moli');
  let slot = slotOf(p, 'moli', privateMoli.id);
  assert.ok(slot, '排队请求仍在');
  assert.strictEqual(slot.status, 'queued', '等待期间不开始、不误报');
  assert.ok(!(slot.notice || '').includes('尚未确认送达'), '排队期间不报回复中断');
  assert.ok(!JSON.stringify(snap.messages).includes('尚未确认送达'));
  assert.strictEqual(service.requests.length, totalReqs, '不自动重发');
  p.receive({ type: 'error', requestId: privateMoli.id, code: 'queue_timeout', delivered: false });
  snap = c(p, 'moli');
  slot = slotOf(p, 'moli', privateMoli.id);
  assert.ok(slot);
  assert.strictEqual(slot.status, 'error');
  assert.strictEqual(slot.notice, '排队超时，未发送');
  assert.strictEqual(slot.canRetry, true);
  assert.strictEqual(users(snap).slice(-1)[0].text, '排队的那句', '保留原文');
  assert.strictEqual(service.requests.length, totalReqs, '超时后只允许手动重试');
  assert.strictEqual(p.retry(slot.id), true);
  assert.strictEqual(service.requests.length, totalReqs + 1);
  const retryReq = lastReq(service);
  assert.strictEqual(retryReq.memberId, 'moli');
  assert.strictEqual(retryReq.conversationId, 'moli');
  assert.strictEqual(retryReq.text, '排队的那句');

  // 只有明确未送达（delivered:false）才提供重新发送；delivered:true 只能查询原记录。
  const env2 = makeEnv();
  const p2 = env2.p;
  const s2 = env2.service;
  p2.openConversation('group');
  p2.setDraft('group', '周末去哪儿');
  p2.send();
  p2.openConversation('moli');
  p2.setDraft('moli', '可能已送达的那句');
  assert.strictEqual(p2.send(), true);
  const queued2 = reqOf(s2, 'moli', 'moli')[0];
  assert.ok(queued2);
  const beforeTimeoutReqs = s2.requests.length;
  assert.strictEqual(beforeTimeoutReqs, 6, '全员群发 5 条 + 私聊排队 1 条 = 6 条请求');
  p2.receive({ type: 'error', requestId: queued2.id, code: 'queue_timeout', delivered: true });
  const slot2 = slotOf(p2, 'moli', queued2.id);
  assert.ok(slot2);
  assert.strictEqual(slot2.canRetry, false, '可能已送达不得提供重新发送');
  assert.strictEqual(p2.retry(slot2.id), false, '重发不生效');
  assert.strictEqual(s2.requests.length, beforeTimeoutReqs, '收到事件与无效重试都不增加请求');
  assert.strictEqual(slot2.canLookup, true, '可能已送达只允许查询原记录');
  assert.strictEqual(p2.lookup(slot2.id), true, '可查询原记录');
  assert.strictEqual(s2.lookups.length, 1);
});

test('E23', '持续 75 秒第 40 秒有进度第 75 秒完成：进度重置计时，不误报中断，仅一条完整回复', () => {
  const env = makeEnv();
  const { p, service } = env;
  const req = sendPrivate(env, 'moli', '写个长回答');
  env.advance(40000);
  p.receive({ type: 'progress', requestId: req.id });
  env.advance(34999);
  let snap = c(p, 'moli');
  let slot = slots(snap, 'moli')[0];
  assert.ok(slot);
  assert.strictEqual(slot.status, 'pending', '74.999 秒仍在等待');
  assert.ok(!(slot.notice || '').includes('尚未确认送达'), '未出现中断提示');
  assert.ok(snap.typing.includes('墨璃正在回复'));
  env.advance(1);
  p.receive({ type: 'done', requestId: req.id, text: '完整答案' });
  snap = c(p, 'moli');
  const replies = slots(snap, 'moli');
  assert.strictEqual(replies.length, 1, '仅一条回复气泡');
  slot = replies[0];
  assert.strictEqual(slot.text, '完整答案');
  assert.strictEqual(slot.status, 'done');
  assert.ok(!(slot.notice || '').includes('尚未确认送达'));
  assert.deepStrictEqual(snap.typing, []);
  assert.strictEqual(service.requests.length, 1);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`ok ${t.id} ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${t.id} ${t.name}\n  ${String(err && err.message || err).split('\n')[0]}`);
    }
  }
  if (failed) {
    console.error(`iphone-behavior: ${failed}/${tests.length} failed`);
    process.exit(1);
  }
  console.log(`iphone-behavior ok (${tests.length} scenarios)`);
})();
