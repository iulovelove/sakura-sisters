// 樱璃小筑 iPhone App · 真实接入层单测（不依赖浏览器/网络）
// 覆盖：历史映射、SSE 解析、错误映射、去重过滤、send/lookup/sync 与引擎事件对接。
const assert = require('assert');

const real = require('../public/iphone/real-service.js');
const Engine = require('../public/iphone/engine');

const ALL = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];

function sseResponse(frames, status = 200) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function waitFor(fn, timeoutMs = 1000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    (function loop() {
      let ok = false;
      try { ok = fn(); } catch (e) { reject(e); return; }
      if (ok) { resolve(); return; }
      if (Date.now() - start > timeoutMs) { reject(new Error('waitFor timeout')); return; }
      setTimeout(loop, 5);
    })();
  });
}

async function run() {
  /* ── 1. 历史消息映射 ── */
  const mUser = real.mapHistoryMessage('moli', { role: 'user', text: '在吗', ts: 1700000000000, seq: 2 }, 0);
  assert.deepStrictEqual(mUser, { id: 'h:moli:s2:1700000000000', role: 'user', text: '在吗', ts: 1700000000000 });
  const mAsst = real.mapHistoryMessage('moli', { role: 'assistant', text: '在的', id: 'abc', ts: 1700000001000 }, 1);
  assert.deepStrictEqual(mAsst, { id: 'h:moli:abc', role: 'assistant', memberId: 'moli', text: '在的', ts: 1700000001000 });
  assert.strictEqual(real.mapHistoryMessage('moli', { role: 'assistant', text: '', media: [{ kind: 'image' }] }, 2), null);
  // 无 seq/id 时按位置稳定编号
  const mA = real.mapHistoryMessage('moli', { role: 'user', text: 'a', ts: 1 }, 0);
  const mB = real.mapHistoryMessage('moli', { role: 'user', text: 'b', ts: 2 }, 1);
  assert.strictEqual(mA.id, 'h:moli:i0:1');
  assert.strictEqual(mB.id, 'h:moli:i1:2');
  // 图片/语音/视频媒体消息不再被丢弃，并生成可请求的媒体地址
  const mMedia = real.mapHistoryMessage('moli', {
    role: 'assistant', text: '', ts: 1700000002000,
    media: [{ kind: 'video', mime: 'video/mp4', name: 'clip.mp4',
      source: { type: 'daemon', path: 'workspace/clip.mp4' }, key: 'k-video' }]
  }, 2);
  assert.ok(mMedia && mMedia.media && mMedia.media.length === 1, '纯媒体回复应保留');
  assert.strictEqual(mMedia.media[0].kind, 'video');
  assert.ok(mMedia.media[0].src.includes('/api/accounts/moli/media?'), '媒体应生成媒体代理 URL');
  const mAudio = real.mapHistoryMessage('moli', {
    role: 'assistant', text: '', ts: 1700000003000,
    media: [{ kind: 'audio', mime: 'audio/mp4', name: 'voice.m4a',
      source: { type: 'daemon', path: 'workspace/voice.m4a' } }]
  }, 3);
  assert.ok(mAudio && mAudio.media[0].kind === 'audio');
  // 工具状态气泡与内部 widget 标记不能当聊天正文展示；选项卡片保留为可点按钮数据
  assert.strictEqual(real.mapHistoryMessage('moli', { role: 'assistant', text: 'Browser', ts: 1 }, 4), null);
  const mWidget = real.mapHistoryMessage('moli', {
    role: 'assistant', text: '老公确认吗？\n[[hatch_widget:widget-abc]]',
    options: ['确认', '再改'], ts: 2
  }, 5);
  assert.deepStrictEqual(mWidget.options, ['确认', '再改']);
  assert.ok(!mWidget.text.includes('hatch_widget'), '内部 widget token 不应泄露到正文');
  const mOptionBlock = real.mapHistoryMessage('moli', {
    role: 'assistant', text: '选一个\n【选项】\n- 红色\n- 蓝色\n【/选项】', ts: 3
  }, 6);
  assert.deepStrictEqual(mOptionBlock.options, ['红色', '蓝色']);
  assert.ok(!mOptionBlock.text.includes('【选项】'));
  const norm = real.normalizeHistory('moli', [
    { role: 'assistant', text: '图片', media: [] },
    { role: 'assistant', text: '' },
    { role: 'user', text: '你好', ts: 5 }
  ]);
  assert.strictEqual(norm.length, 2);

  /* ── 2. pickSession ── */
  assert.strictEqual(real.pickSession([]), null);
  assert.strictEqual(real.pickSession([{ id: 'a' }, { id: 'b' }]).id, 'a');
  assert.strictEqual(real.pickSession([{ id: 'a', archived: true }, { id: 'b' }]).id, 'b');
  assert.strictEqual(real.pickSession([{ id: 'a' }, { id: 'p', isPrimary: true }, { id: 'b' }]).id, 'p');
  assert.strictEqual(real.pickSession([{ id: 'a', archived: true }]).id, 'a');

  /* ── 3. SSE 解析（跨分片、多事件、心跳、CRLF） ── */
  const events = [];
  const parser = real.createSseParser((ev, data) => events.push([ev, data]));
  parser.push(': ping\n\nevent: delta\ndata: {"text":"你');
  parser.push('好"}\n\nevent: done\r\ndata: {"text":"你好呀"}\r\n\r\n');
  parser.push('event: status\ndata: {"state":"thinking"}\n\n');
  assert.deepStrictEqual(events, [
    ['delta', { text: '你好' }],
    ['done', { text: '你好呀' }],
    ['status', { state: 'thinking' }]
  ]);
  // CRLF 跨分片、残留帧不会丢失
  const splitEvents = [];
  const splitParser = real.createSseParser((ev, data) => splitEvents.push([ev, data]));
  splitParser.push('event: delta\r');
  splitParser.push('\ndata: {"text":"跨片"}\r\n\r\nevent: done\ndata: {"text":"完"}\n\n');
  assert.deepStrictEqual(splitEvents, [
    ['delta', { text: '跨片' }],
    ['done', { text: '完' }]
  ]);

  /* ── 4. 错误映射 ── */
  assert.strictEqual(real.mapServerError({ status: 401 }).code, 'auth_expired');
  assert.strictEqual(real.mapServerError({ code: 'QUEUE_FULL' }).code, 'queue_full');
  assert.strictEqual(real.mapServerError({ code: 'QUEUE_TIMEOUT' }).code, 'queue_timeout');
  assert.strictEqual(real.mapServerError({ code: 'REPLY_TIMEOUT' }).code, 'stream_error');
  assert.strictEqual(real.mapServerError({ error: '尚未导入 Cookie' }).code, 'unavailable');
  assert.strictEqual(real.mapServerError({ error: '墨璃 尚未导入 Cookie' }).code, 'unavailable');
  assert.strictEqual(real.mapServerError({ code: 'account_auth' }).code, 'unavailable');
  assert.strictEqual(real.mapServerError({ code: 'PROVIDER_ERROR', error: 'x' }).code, 'unavailable');
  assert.strictEqual(real.mapServerError({ status: 429 }).code, 'rate_limited');
  assert.strictEqual(real.mapServerError({ code: 'rate_limited' }).retryAfterSec, 30);
  assert.strictEqual(real.mapServerError({ error: '意外错误' }, false).code, 'unavailable');
  assert.strictEqual(real.mapServerError({ error: '意外错误' }, true).code, 'stream_error');
  assert.strictEqual(real.mapServerError({ error: '"secret stack trace"' }, false).code, 'unavailable');

  /* ── 5. 去重过滤 ── */
  const fakeEngine = {
    conversation(id) {
      if (id === 'moli') return { messages: [
        { id: 'u-1', role: 'user', text: '在吗', ts: 1000 },
        { id: 'a-2', role: 'assistant', memberId: 'moli', text: '在的', ts: 2000 }
      ] };
      if (id === 'group') return { messages: [
        { id: 'u-3', role: 'user', text: '大家好', ts: 3000 },
        { id: 'a-4', role: 'assistant', memberId: 'takagi', text: '你好', ts: 3500 }
      ] };
      return { messages: [] };
    }
  };
  const filtered = real.filterNewMessages('moli', [
    { id: 'h:moli:1', role: 'user', text: '在吗', ts: 1000 },
    { id: 'h:moli:2', role: 'assistant', memberId: 'moli', text: '在的', ts: 2000 },
    { id: 'h:moli:3', role: 'assistant', memberId: 'moli', text: '新消息', ts: 5000 }
  ], fakeEngine);
  assert.deepStrictEqual(filtered.map(m => m.text), ['新消息']);
  // 不同成员的相同文字不算重复
  const filtered2 = real.filterNewMessages('group', [
    { id: 'g:1', role: 'assistant', memberId: 'moli', text: '你好', ts: 3500 }
  ], fakeEngine);
  assert.strictEqual(filtered2.length, 1);
  assert.strictEqual(real.filterNewMessages('moli', [], fakeEngine).length, 0);
  assert.strictEqual(real.filterNewMessages('moli', [{ id: 'x', role: 'user', text: 'z', ts: 1 }], null).length, 1);
  // 索引化去重必须保留 memberId 通配与角色隔离语义
  assert.strictEqual(real.isRepresented(
    { role: 'assistant', memberId: 'moli', text: '同文' },
    [{ role: 'assistant', text: '同文' }]), true, '已有消息缺 memberId 时应匹配任一成员');
  assert.strictEqual(real.isRepresented(
    { role: 'assistant', memberId: 'moli', text: '同文' },
    [{ role: 'assistant', memberId: 'takagi', text: '同文' }]), false, '不同成员同文不算重复');
  assert.strictEqual(real.isRepresented(
    { role: 'user', text: '同文' },
    [{ role: 'assistant', memberId: 'moli', text: '同文' }]), false, '用户与助手同文不算重复');
  assert.strictEqual(real.isRepresented(
    { role: 'assistant', memberId: 'moli', text: '  a   b  ' },
    [{ role: 'assistant', memberId: 'moli', text: 'a b' }]), true, '空白归一化后相同算重复');
  const bigExisting = [];
  const bigCandidates = [];
  for (let i = 0; i < 600; i++) {
    bigExisting.push({ id: 'be' + i, role: i % 2 ? 'assistant' : 'user', memberId: i % 2 ? 'moli' : undefined, text: '历史 ' + i });
    bigCandidates.push({ id: 'bc' + i, role: i % 2 ? 'assistant' : 'user', memberId: i % 2 ? 'moli' : undefined, text: i < 500 ? '历史 ' + i : '新消息 ' + i });
  }
  const bigFiltered = real.filterNewMessages('moli', bigCandidates, { conversation() { return { messages: bigExisting }; } });
  assert.strictEqual(bigFiltered.length, 100);
  assert.strictEqual(bigFiltered[0].id, 'bc500');
  // 同文但时间更晚的新一轮对话不能被当成旧副本吞掉
  const repeatedLater = real.filterNewMessages('moli', [
    { id: 'later-u', role: 'user', text: '在吗', ts: 90000 },
    { id: 'later-a', role: 'assistant', memberId: 'moli', text: '在的', ts: 91000 }
  ], { conversation(id) {
    if (id === 'moli') return { messages: [
      { id: 'old-u', role: 'user', text: '在吗', ts: 1000 },
      { id: 'old-a', role: 'assistant', memberId: 'moli', text: '在的', ts: 2000 }
    ] };
    return { messages: [] };
  } });
  assert.deepStrictEqual(repeatedLater.map(m => m.id), ['later-u', 'later-a']);

  /* ── 6. send：真实 SSE → 引擎事件（群聊 + 本地群记录） ── */
  const originalFetch = globalThis.fetch;
  const calls = [];
  let routes = {};
  globalThis.fetch = async function (path, opts) {
    const url = String(path);
    const method = (opts && opts.method) || 'GET';
    calls.push({ url, method, body: opts && opts.body ? JSON.parse(opts.body) : null });
    const route = routes[method + ' ' + url] || routes[url];
    if (!route) throw new Error('no route ' + method + ' ' + url);
    return typeof route === 'function' ? route(opts) : route;
  };

  try {
    routes = {
      'POST /api/accounts/moli/chat': () => sseResponse([
        'event: status\ndata: {"state":"thinking"}\n\n',
        'event: delta\ndata: {"text":"你"}\n\n',
        'event: delta\ndata: {"text":"你好"}\n\n',
        'event: media\ndata: {"media":{"kind":"audio","mime":"audio/mp4","name":"voice.m4a","source":{"type":"daemon","path":"workspace/voice.m4a"}}}\n\n',
        ': ping\n\n',
        'event: done\ndata: {"text":"你好呀","incomplete":false}\n\n'
      ]),
      'POST /api/accounts/takagi/chat': () => sseResponse([
        'event: delta\ndata: {"text":"群里好"}\n\n',
        'event: done\ndata: {"text":"群里好"}\n\n'
      ]),
      'POST /api/accounts/mingyue/chat': () => sseResponse([
        'event: error\ndata: {"error":"排队消息太多","code":"QUEUE_FULL"}\n\n'
      ]),
      'POST /api/accounts/xiaolin/chat': () => jsonResponse({ error: '未登录' }, 401),
      'POST /api/accounts/lingshuang/chat': () => sseResponse([
        'event: delta\ndata: {"text":"还没说完"}\n\n',
        'event: error\ndata: {"error":"连接中断"}\n\n'
      ])
    };
    const received = [];
    const engine = {
      receive(ev) { received.push(ev); },
      conversation() { return { messages: [] }; }
    };
    const sessionStore = { moli: 'sess-moli', takagi: 'default', mingyue: 'default', xiaolin: 'sess-x', lingshuang: 'default' };
    const service = real.createRealService({ engine: engine, sessionStore: sessionStore, onAuthExpired: () => { authExpiredCount++; } });
    let authExpiredCount = 0;

    // 私聊（直接走 /chat，带 sessionId 与 clientMsgId）
    service.send({ id: 'req-1', conversationId: 'moli', memberId: 'moli', stage: 'reply', text: '在吗', prompt: '在吗' });
    await waitFor(() => received.some(e => e.type === 'done' && e.requestId === 'req-1'));
    assert.deepStrictEqual(received.filter(e => e.requestId === 'req-1').map(e => e.type),
      ['progress', 'chunk', 'chunk', 'media', 'done']);
    assert.strictEqual(received.find(e => e.type === 'done').text, '你好呀');
    const mediaEv = received.find(e => e.type === 'media' && e.requestId === 'req-1');
    assert.ok(mediaEv && mediaEv.media.kind === 'audio' && mediaEv.media.src.includes('/api/accounts/moli/media?'),
      'SSE media 事件应映射为可播放媒体');
    const chatCall = calls.find(c => c.url === '/api/accounts/moli/chat');
    assert.strictEqual(chatCall.body.sessionId, 'sess-moli');
    assert.strictEqual(chatCall.body.text, '在吗');
    assert.ok(chatCall.body.clientMsgId && chatCall.body.clientMsgId.length >= 8);

    // 群聊（引擎编排发出的单个成员请求，发送 prompt 文本，并写入本地群记录）
    received.length = 0;
    service.send({
      id: 'req-2', conversationId: 'group', roundId: 'r-9', memberId: 'takagi', stage: 'reply',
      mode: 'parallel', text: '大家好', prompt: '大家好', targets: ['takagi', 'moli']
    });
    await waitFor(() => received.some(e => e.type === 'done' && e.requestId === 'req-2'));
    const groupCall = calls.find(c => c.url === '/api/accounts/takagi/chat');
    assert.strictEqual(groupCall.body.text, '大家好');
    const stored = real.loadGroupHistory();
    assert.strictEqual(stored.filter(m => m.role === 'user' && m.text === '大家好').length, 1);
    const asstEntry = stored.find(m => m.role === 'assistant' && m.memberId === 'takagi' && m.text === '群里好');
    assert.ok(asstEntry && asstEntry.id.startsWith('ga:'));
    // 同一轮再次 send 不重复写用户消息
    service.send({
      id: 'req-3', conversationId: 'group', roundId: 'r-9', memberId: 'moli', stage: 'reply',
      mode: 'parallel', text: '大家好', prompt: '大家好', targets: ['takagi', 'moli']
    });
    await waitFor(() => received.some(e => e.type === 'done' && e.requestId === 'req-3'));
    assert.strictEqual(real.loadGroupHistory().filter(m => m.role === 'user' && m.text === '大家好').length, 1);

    // 队列满 → queue_full
    received.length = 0;
    service.send({ id: 'req-4', conversationId: 'group', roundId: 'r-10', memberId: 'mingyue', stage: 'reply', mode: 'parallel', text: 'x', prompt: 'x', targets: ['mingyue'] });
    await waitFor(() => received.some(e => e.type === 'error' && e.requestId === 'req-4'));
    assert.strictEqual(received.find(e => e.type === 'error').code, 'queue_full');

    // HTTP 401 → auth_expired + 回调
    received.length = 0;
    service.send({ id: 'req-5', conversationId: 'xiaolin', memberId: 'xiaolin', stage: 'reply', text: 'hi', prompt: 'hi' });
    await waitFor(() => received.some(e => e.type === 'error' && e.requestId === 'req-5'));
    assert.strictEqual(received.find(e => e.type === 'error').code, 'auth_expired');
    assert.strictEqual(authExpiredCount, 1);

    // 半句后断流 → stream_error（保留半句可查找）
    received.length = 0;
    service.send({ id: 'req-6', conversationId: 'lingshuang', memberId: 'lingshuang', stage: 'reply', text: 'hi', prompt: 'hi' });
    await waitFor(() => received.some(e => e.type === 'error' && e.requestId === 'req-6'));
    assert.strictEqual(received.find(e => e.type === 'error').code, 'stream_error');

    // 流结束但没有 done/error → stream_error
    routes['POST /api/accounts/xiaolin/chat'] = () => sseResponse(['event: delta\ndata: {"text":"半句"}\n\n']);
    received.length = 0;
    service.send({ id: 'req-7', conversationId: 'xiaolin', memberId: 'xiaolin', stage: 'reply', text: 'hi', prompt: 'hi' });
    await waitFor(() => received.some(e => e.type === 'error' && e.requestId === 'req-7'));
    assert.strictEqual(received.find(e => e.type === 'error').code, 'stream_error');

    /* ── 7. lookup：从 history 找新回复 ── */
    received.length = 0;
    const lookupEngine = {
      receive(ev) { received.push(ev); },
      conversation() { return { messages: [
        { id: 'a-1', role: 'assistant', memberId: 'moli', text: '半句', ts: Date.now() - 1000, requestId: 'old-req' }
      ] }; }
    };
    routes['GET /api/accounts/moli/sessions'] = jsonResponse({ sessions: [{ id: 'sess-moli', isPrimary: true }] });
    routes['GET /api/accounts/moli/history?limit=200&session_id=sess-moli'] = jsonResponse({ messages: [
      { role: 'assistant', text: '半句', ts: Date.now() - 1000 },
      { role: 'assistant', text: '半句后面的完整回复', ts: Date.now() }
    ] });
    const lookupService = real.createRealService({ engine: lookupEngine, sessionStore: { moli: 'sess-moli' } });
    // 模拟请求开始时间早于回复
    lookupService._runtime.requestStart['old-req'] = Date.now() - 5000;
    lookupService.lookup({ id: 'lk-1', conversationId: 'moli', memberId: 'moli', requestId: 'old-req', text: '半句', kind: 'assistant' });
    await waitFor(() => received.some(e => e.type === 'lookupResult' && e.lookupId === 'lk-1'));
    const lk = received.find(e => e.type === 'lookupResult');
    assert.strictEqual(lk.status, 'found');
    assert.strictEqual(lk.text, '半句后面的完整回复');
    // 找不到 / 网络失败
    received.length = 0;
    routes['GET /api/accounts/moli/history?limit=200&session_id=sess-moli'] = jsonResponse({ messages: [
      { role: 'assistant', text: '半句', ts: Date.now() - 1000 }
    ] });
    lookupService.lookup({ id: 'lk-2', conversationId: 'moli', memberId: 'moli', requestId: 'old-req', text: '半句' });
    await waitFor(() => received.some(e => e.type === 'lookupResult' && e.lookupId === 'lk-2'));
    assert.strictEqual(received.find(e => e.lookupId === 'lk-2').status, 'not_found');
    received.length = 0;
    routes['GET /api/accounts/moli/history?limit=200&session_id=sess-moli'] = () => Promise.reject(new Error('boom'));
    lookupService.lookup({ id: 'lk-3', conversationId: 'moli', memberId: 'moli', requestId: 'old-req', text: '半句' });
    await waitFor(() => received.some(e => e.type === 'lookupResult' && e.lookupId === 'lk-3'));
    assert.strictEqual(received.find(e => e.lookupId === 'lk-3').status, 'network_error');

    /* ── 8. sync：每位成员 sessions + history，去重并返回新消息 ── */
    received.length = 0;
    for (const id of ALL) {
      routes['GET /api/accounts/' + id + '/sessions'] = () => jsonResponse({ sessions: [{ id: 's-' + id, isPrimary: true }] });
      routes['GET /api/accounts/' + id + '/history?limit=200&session_id=s-' + id] = () => jsonResponse({ messages: [
        { role: 'user', text: '旧问题', ts: 1000 },
        { role: 'assistant', text: '旧回复', ts: 2000 }
      ] });
    }
    const syncEngine = {
      conversation(id) {
        if (id === 'moli') return { messages: [
          { id: 'u-1', role: 'user', text: '旧问题', ts: 1000 },
          { id: 'a-1', role: 'assistant', memberId: 'moli', text: '旧回复', ts: 2000 }
        ] };
        if (id === 'group') return { messages: [] };
        return { messages: [] };
      }
    };
    const syncService = real.createRealService({ engine: syncEngine, sessionStore: {} });
    const result = await syncService.sync();
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.history.moli.length, 0, 'moli 旧消息应被过滤');
    assert.strictEqual(result.history.takagi.length, 2, 'takagi 无本地消息，保留两条历史');
    assert.ok(Array.isArray(result.history.group));
    assert.ok(result.history.group.some(m => m.role === 'assistant' && m.text === '群里好'), '群聊本地记录应进入同步结果');
    assert.strictEqual(syncService._runtime.sessions.takagi, 's-takagi');

    // 某成员 409（无 Cookie）不影响其他人
    routes['GET /api/accounts/xiaolin/sessions'] = () => jsonResponse({ error: '尚未导入 Cookie', code: 'account_auth' }, 409);
    const result2 = await syncService.sync();
    assert.strictEqual(result2.ok, true);
    assert.deepStrictEqual(result2.history.xiaolin, []);
    assert.strictEqual(result2.history.moli.length, 0, 'moli 两条历史都已在本地');

    // 全部网络失败 → ok:false
    for (const id of ALL) routes['GET /api/accounts/' + id + '/sessions'] = () => Promise.reject(new Error('offline'));
    const result3 = await syncService.sync();
    assert.strictEqual(result3.ok, false);

    // 401 → onAuthExpired
    let expired = 0;
    const s3 = real.createRealService({ engine: syncEngine, onAuthExpired: () => { expired++; } });
    for (const id of ALL) routes['GET /api/accounts/' + id + '/sessions'] = () => jsonResponse({ error: '未登录' }, 401);
    const result4 = await s3.sync();
    assert.strictEqual(result4.ok, false);
    assert.strictEqual(expired, 1);

    /* ── 8.5 多会话切换、状态用量与引擎媒体/换会话 ── */
    routes['GET /api/accounts/takagi/sessions'] = jsonResponse({ sessions: [
      { id: 'sess-1', title: '主聊天', isPrimary: true, updatedAt: 1700000000000 },
      { id: 'sess-2', title: '旁聊', updatedAt: 1700000001000 }
    ] });
    routes['GET /api/accounts/takagi/history?limit=200&session_id=sess-1'] = jsonResponse({ messages: [
      { role: 'user', text: '主聊天问题' }
    ] });
    routes['GET /api/accounts/takagi/history?limit=200&session_id=sess-2'] = jsonResponse({ messages: [
      { role: 'user', text: '旁聊问题' },
      { role: 'assistant', text: '旁聊回答' }
    ] });
    routes['GET /api/status-board'] = jsonResponse({
      board: [{ id: 'takagi', name: 'Takagi', hasCookie: true,
        quota: { planLabel: 'Pro', value: '80%', subtext: '额度', usedPercent: 20 },
        sessionCount: 2, recent: { title: '主聊天' } }],
      usage: [{ day: '2026-12-27', takagi: { sends: 3, chars: 100 } }],
      memoryCards: 1, openTasks: 2, favorites: 0, scheduled: 1
    });
    const sessionSvc = real.createRealService({
      engine: { conversation() { return { messages: [] }; } },
      sessionStore: { takagi: 'sess-1' }
    });
    const sessions = await sessionSvc.listSessions('takagi');
    assert.strictEqual(sessions.length, 2);
    assert.strictEqual(sessionSvc.currentSession('takagi'), 'sess-1');
    const switched = await sessionSvc.openSession('takagi', 'sess-2');
    assert.deepStrictEqual(switched.map(m => m.text), ['旁聊问题', '旁聊回答']);
    assert.strictEqual(sessionSvc.currentSession('takagi'), 'sess-2');
    const board = await sessionSvc.statusBoard();
    assert.strictEqual(board.memoryCards, 1);
    assert.strictEqual(board.board[0].quota.usedPercent, 20);
    routes['GET /api/stickers'] = jsonResponse({ stickers: [{ id: 'stk1', label: '开心' }] });
    routes['GET /api/moments?viewer=me&limit=30'] = jsonResponse({ posts: [{
      id: 'p1', author: 'moli', text: '喝茶', createdAt: 1000,
      media: [{ id: 'm1', kind: 'image', name: 'a.jpg' }], likes: ['takagi'], comments: []
    }] });
    routes['POST /api/moments/p1/like'] = jsonResponse({ post: {
      id: 'p1', author: 'moli', text: '喝茶', createdAt: 1000, media: [], likes: ['takagi', 'me'], comments: []
    } });
    const featureSvc = real.createRealService({ engine: { conversation() { return { messages: [] }; } } });
    const stickers = await featureSvc.stickers();
    assert.strictEqual(stickers.length, 1);
    assert.ok(stickers[0].src.includes('/api/stickers/stk1'));
    const moments = await featureSvc.moments();
    assert.strictEqual(moments.posts[0].text, '喝茶');
    assert.ok(moments.posts[0].media[0].src.includes('/api/moments/media/m1'));
    const likedPost = await featureSvc.likeMoment('p1', true);
    assert.ok(likedPost.likes.includes('me'));
    // 切换失败不提交新会话；正在回复时拒绝切换
    routes['GET /api/accounts/takagi/history?limit=200&session_id=bad'] = () => jsonResponse({ error: 'boom' }, 500);
    await assert.rejects(() => sessionSvc.openSession('takagi', 'bad'));
    assert.strictEqual(sessionSvc.currentSession('takagi'), 'sess-2', '加载失败后当前会话应保持不变');
    const storedSessions = JSON.parse(real.storage.get('sakura.iphone.sessions'));
    assert.strictEqual(storedSessions.takagi, 'sess-2', '失败时不能持久化坏会话');
    const busySvc = real.createRealService({
      engine: { conversation() { return { messages: [], typing: ['墨璃正在回复'] }; } },
      sessionStore: { moli: 'sess-m' }
    });
    await assert.rejects(() => busySvc.openSession('moli', 'sess-other'), (e) => e && e.code === 'busy');
    assert.strictEqual(busySvc.currentSession('moli'), 'sess-m');

    const engineRequests = [];
    const proto = Engine.createPrototype({
      clock: { now: () => 1000, setTimeout: () => 0, clearTimeout: () => {} },
      service: {
        send(req) { engineRequests.push(req); },
        lookup() {},
        sync() { return { ok: true }; }
      },
      seed: { history: { moli: [{ id: 'u1', role: 'user', text: '在吗', ts: 900 }] } }
    });
    proto.openConversation('moli');
    proto.setDraft('moli', '在吗');
    proto.send();
    const req = engineRequests[engineRequests.length - 1];
    proto.receive({ type: 'chunk', requestId: req.id, text: '半句' });
    proto.receive({ type: 'media', requestId: req.id,
      media: { kind: 'audio', mime: 'audio/mp4', name: 'v.m4a', src: '/voice.m4a' } });
    proto.receive({ type: 'done', requestId: req.id, text: '半句' });
    let snap = proto.conversation('moli');
    let last = snap.messages[snap.messages.length - 1];
    assert.strictEqual(last.text, '半句');
    assert.strictEqual(last.media.length, 1, '流式 media 事件应挂到当前回复气泡');
    proto.replaceMessages('moli', [
      { id: 'h1', role: 'assistant', memberId: 'moli', text: '旧会话', ts: 1000 },
      { id: 'h2', role: 'assistant', memberId: 'moli', text: '', ts: 1100,
        media: [{ kind: 'video', name: 'v.mp4', src: '/v.mp4' }] }
    ]);
    snap = proto.conversation('moli');
    assert.deepStrictEqual(snap.messages.map(m => m.text), ['旧会话', '']);
    assert.strictEqual(snap.messages[1].media[0].kind, 'video');
    const mediaReqs = [];
    const proto2 = Engine.createPrototype({
      clock: { now: () => 2000, setTimeout: () => 0, clearTimeout: () => {} },
      service: { send(req) { mediaReqs.push(req); }, lookup() {}, sync() { return { ok: true }; } },
      seed: { history: { moli: [] } }
    });
    proto2.openConversation('moli');
    proto2.setDraft('moli', '发个语音');
    proto2.send();
    const req2 = mediaReqs[0];
    proto2.receive({ type: 'media', requestId: req2.id,
      media: { kind: 'audio', mime: 'audio/mp4', name: 'v.m4a', src: '/v.m4a' } });
    proto2.receive({ type: 'done', requestId: req2.id, text: '' });
    const snap2 = proto2.conversation('moli');
    const last2 = snap2.messages[snap2.messages.length - 1];
    assert.strictEqual(last2.status, 'done', '纯媒体回复 done 不应判为空回复');
    assert.strictEqual(last2.notice, null);
    assert.strictEqual(last2.media.length, 1);
    // 正在回复中的会话不能被 replaceMessages 清空，否则会把成员队列卡死
    const busyReqs = [];
    const busyProto = Engine.createPrototype({
      clock: { now: () => 3000, setTimeout: () => 0, clearTimeout: () => {} },
      service: { send(req) { busyReqs.push(req); }, lookup() {}, sync() { return { ok: true }; } },
      seed: { history: { moli: [] } }
    });
    busyProto.openConversation('moli');
    busyProto.setDraft('moli', '等回复');
    busyProto.send();
    assert.strictEqual(busyProto.replaceMessages('moli', [{ id: 'x', role: 'assistant', text: '别的会话' }]), false,
      '回复进行中应拒绝替换消息');
    assert.strictEqual(busyProto.conversation('moli').messages.length, 2, '拒绝后保留原提问和回复位');

    /* ── 9. 启动加载与同步并发、freshSessions 跳过重复 sessions 请求 ── */
    let active = 0;
    let maxActive = 0;
    const seen = [];
    globalThis.fetch = async function (path) {
      const url = String(path);
      seen.push(url);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (url.endsWith('/sessions')) {
          const id = url.split('/')[3];
          return jsonResponse({ sessions: [{ id: 's-' + id, isPrimary: true }] });
        }
        if (url.includes('/history')) {
          return jsonResponse({ messages: [
            { role: 'user', text: '旧问题', ts: 1000 },
            { role: 'assistant', text: '旧回复', ts: 2000 }
          ] });
        }
        throw new Error('unexpected ' + url);
      } finally {
        active--;
      }
    };
    const store = {};
    const loadStats = {};
    const history = await real.loadAllHistory(store, loadStats);
    assert.deepStrictEqual(Object.keys(history), ALL);
    assert.ok(maxActive >= 2, 'loadAllHistory 应并发请求各成员');
    assert.deepStrictEqual(Object.keys(store), ALL);
    assert.strictEqual(loadStats.failed, 0);
    const seenStart = seen.length;
    const concurrentService = real.createRealService({
      engine: { conversation() { return { messages: [] }; } },
      sessionStore: store,
      freshSessions: true
    });
    maxActive = 0;
    const concurrentResult = await concurrentService.sync();
    assert.strictEqual(concurrentResult.ok, true);
    assert.strictEqual(concurrentResult.history.moli.length, 2);
    assert.ok(maxActive >= 2, 'sync 应并发请求各成员');
    const firstSyncCalls = seen.slice(seenStart);
    assert.strictEqual(firstSyncCalls.length, 5, '刚加载完 sessions 的首次同步只拉 history');
    assert.ok(firstSyncCalls.every((u) => u.includes('/history')), '首次同步不应重复拉 sessions');
    maxActive = 0;
    await concurrentService.sync();
    assert.ok(seen.slice(seenStart + 5).some((u) => u.endsWith('/sessions')), '后续同步必须重新刷新 sessions');

    /* ── 10. 同步隔离：群聊消息不串私聊、同步返回未读 ── */
    const syncSessions = { takagi: 'st-t', moli: 'st-m', xiaolin: 'st-x', lingshuang: 'st-l', mingyue: 'st-y' };
    globalThis.fetch = async function (path) {
      const url = String(path);
      if (url.endsWith('/sessions')) {
        const id = url.split('/')[3];
        return jsonResponse({ sessions: [{ id: syncSessions[id], isPrimary: true, unread: id === 'moli' ? 2 : 0 }] });
      }
      if (url.includes('/history')) {
        const id = url.split('/')[3];
        if (id === 'moli') return jsonResponse({ messages: [
          { id: 'grp-u', role: 'user', text: '今晚吃什么', ts: 2000 },
          { id: 'grp-a', role: 'assistant', text: '群回答', ts: 3000 },
          { id: 'pri-new', role: 'assistant', text: '新私聊回复', ts: 4000 }
        ] });
        return jsonResponse({ messages: [] });
      }
      throw new Error('unexpected ' + url);
    };
    const isolationEngine = {
      conversation(id) {
        if (id === 'moli') return { messages: [{ id: 'p1', role: 'assistant', memberId: 'moli', text: '私聊旧', ts: 1000 }] };
        if (id === 'group') return { messages: [
          { id: 'g-u', role: 'user', text: '今晚吃什么', ts: 2000 },
          { id: 'g-a', role: 'assistant', memberId: 'moli', text: '群回答', ts: 3000 }
        ] };
        return { messages: [] };
      }
    };
    const isolationSvc = real.createRealService({ engine: isolationEngine, sessionStore: { ...syncSessions } });
    const isolationResult = await isolationSvc.sync();
    assert.deepStrictEqual(isolationResult.history.moli.map(m => m.text), ['新私聊回复'], '群聊消息不能串进私聊');
    assert.strictEqual(isolationResult.unread.moli, 2, '同步应带回服务端未读数');
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log('iphone-real ok (all scenarios)');
}

run().catch((e) => { console.error(e); process.exit(1); });
