// 墨璃 medium/low + 小凛 acceptance: search fairness, export-no-navigate,
// harvest true cancel, doc-kind single source, long-reply truncation,
// same-bubble duplication, relay timeout retry, client_msg_id/turn_id
// idempotency, bottom-gap CSS audit (mobile + desktop).
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js'), srv = read('server.js'), css = read('public/style.css');
const html = read('public/index.html'), sw = read('public/sw.js');

// login items (小凛, already deployed) still present — verify, don't redo
assert(html.includes('id="boot-skeleton"') && html.includes('<form id="login-form"'));
assert(app.includes('updateMentionHint') && app.includes('att.xhr.abort()'));

// 1) search fairness
const search = require('../lib/search');
const many = Array.from({ length: 80 }, (_, i) => ({ sisterId: 'takagi', ts: 1000 - i }));
const merged = search.fairMerge([many, [{ sisterId: 'moli', ts: 1 }], [{ sisterId: 'xiaolin', ts: 2 }]], 80);
assert.strictEqual(merged.length, 80);
assert(merged.some(r => r.sisterId === 'moli') && merged.some(r => r.sisterId === 'xiaolin'),
  'one sister must not crowd out others');
const fair = search.fairMerge([many, many.map(x => ({ ...x, sisterId: 'moli' })),
  many.map(x => ({ ...x, sisterId: 'xiaolin' }))], 81);
for (const id of ['takagi', 'moli', 'xiaolin'])
  assert.strictEqual(fair.filter(r => r.sisterId === id).length, 27, id + ' equal quota');
assert.deepStrictEqual(search.roundRobin([[1, 2], ['a'], ['x', 'y']]).map(x => x.item),
  [1, 'a', 'x', 2, 'y'], 'round-robin scan order');
assert(srv.includes('searchLib.fairMerge(perSister, 80)') && srv.includes('roundRobin(lists)'));

// 2) export never navigates away
assert(!app.includes("location.href = '/api/shared/export"), 'no location.href export');
assert(!/href="\$\{base\}&format=/.test(app), 'no export anchor navigation');
assert(app.includes('downloadExport') && app.includes('saveBlob') &&
  app.includes("a.download = name") && app.includes('navigator.share'),
  'blob/anchor download + iOS standalone share');

// 3) harvest cancel truly aborts server work
assert(app.includes('new AbortController()') && app.includes('ac.abort()') &&
  app.includes("{ signal: ac.signal }"), 'frontend abort wired');
assert(srv.includes("req.on('close', () => ac.abort())") && srv.includes('signal: ac.signal'),
  'server aborts on disconnect');
const muse = require('../lib/muse');
(async () => {
  // abort before delivery: nothing is sent
  let sentFrames = 0;
  const conn = { nextStreamId: 2, send() { sentFrames++; },
    async nextEvent() { const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; } };
  const ac = new AbortController(); ac.abort();
  await assert.rejects(muse.sendChat(conn, 's', 'hi', { signal: ac.signal }),
    e => e.code === 'ABORTED' && e.sent === false);
  assert.strictEqual(sentFrames, 0, 'cancelled-before-send delivers nothing');

  // 4) doc kind single source
  const dockind = require('../public/dockind');
  const docpreview = require('../lib/docpreview');
  for (const [name, mime] of [['a.csv', 'text/plain'], ['x', 'application/pdf'],
      ['报告.docx', ''], ['a.exe', ''], ['a.json', 'application/vnd.api+json'],
      ['noext', 'text/plain'], ['表.xlsx', 'application/octet-stream']])
    assert.strictEqual(docpreview.isPreviewable(name, mime), dockind.previewKind(name, mime),
      `kind unified ${name} ${mime}`);
  assert(app.includes('SistersDocKind?.previewKind'), 'frontend uses shared table');
  assert(html.includes('/dockind.js') && sw.includes('/dockind.js') &&
    srv.includes("'dockind.js'"), 'dockind in shell/build/sw');

  // same-bubble duplication: streamed + final full text, replayed bubble
  const acc = muse.createReplyAccumulator();
  acc.appendChunk('老公圣诞快乐，'); acc.appendChunk('人家陪你。');
  acc.appendFull('老公圣诞快乐，人家陪你。'); // done full text replaces
  assert.strictEqual(acc.current(), '老公圣诞快乐，人家陪你。');
  const acc2 = muse.createReplyAccumulator();
  acc2.appendChunk('第一段回复。'); acc2.finishBubble();
  acc2.startBubble(); acc2.appendChunk('第一段'); acc2.appendChunk('回复。'); // replay
  assert.strictEqual(acc2.current(), '第一段回复。', 'replayed bubble contributes nothing');
  acc2.appendChunk('第二段。');
  assert(acc2.current().includes('第二段'), 'diverging continuation kept');
  assert.strictEqual(muse.dedupeRepeatedText('整段文字一字不差整段文字一字不差'), '整段文字一字不差');
  assert.strictEqual(muse.dedupeRepeatedText('整段文字一字不差\n\n整段文字一字不差'), '整段文字一字不差');

  // long reply: streamed chunks + longest final field, no truncation
  const long = '长'.repeat(60000) + '结尾完整。';
  const lines = [
    { event: 'delta.message_start', payload: {} },
    { event: 'delta.text_append', payload: { text: long.slice(0, 30000) } },
    { event: 'delta.text_append', payload: { text: long.slice(30000) } },
    { event: 'delta.message_done', payload: { display_text: long.slice(0, 100), content: long } },
  ];
  const queue = lines.map(l => ({ type: 'chunk', streamId: 2,
    data: Buffer.from(JSON.stringify(l) + '\n'), endBody: false }));
  const conn2 = { nextStreamId: 2, send() {},
    async nextEvent() { if (queue.length) return queue.shift();
      await new Promise(r => setTimeout(r, 20));
      const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
    async unary() { throw new Error('no history poll needed'); } };
  const reply = await muse.sendChat(conn2, 's', 'hi', { timeoutMs: 20000 });
  assert.strictEqual(reply, long, 'long reply complete, final full text not appended twice');
  const cache = require('../public/cache');
  assert.strictEqual(cache.cleanMessages([{ role: 'assistant', text: long }])[0].text.length,
    long.length, 'cache does not truncate long reply');

  // cache dedupe: client_msg_id + consecutive exact repeat
  const deduped = cache.cleanMessages([
    { role: 'user', text: '你好', clientMsgId: 'c1' },
    { role: 'user', text: '你好', clientMsgId: 'c1' },
    { role: 'assistant', text: '在的' },
    { role: 'assistant', text: '在的' },
    { role: 'user', text: '你好' }, // legitimate later repeat kept
  ]);
  assert.deepStrictEqual(deduped.map(m => m.text), ['你好', '在的', '你好']);

  // idempotency chain + relay timeout retry (code-level)
  assert(app.includes('clientMsgId') && app.includes('turnId') &&
    app.includes("roundId: turnId"), 'client_msg_id/turn_id sent');
  assert(srv.includes('round-claims.json') && srv.includes('saveRounds()'),
    'claims persisted across restarts');
  assert(srv.includes("p === '/api/group/retry'") && srv.includes('tryHistoryReply'),
    'retry checks history only');
  assert(app.includes('单独重试（不重复发送）') && app.includes('typing-dots'),
    'timeout labelled + single-sister retry');
  assert(app.includes('可能还没说完'), 'incomplete long reply explicitly flagged');

  // bottom gap audit: mobile composer hugs tab bar, safe-area counted once;
  // desktop unchanged padding; dvh + visualViewport keyboard handling.
  assert(css.includes('--tabbar-h:calc(62px + env(safe-area-inset-bottom,0px))'));
  assert(css.includes('.app{position:fixed;left:0;right:0;top:var(--app-top,0px);height:var(--app-h,100dvh);gap:0;padding:0 0 var(--tabbar-h)}'));
  assert(css.includes('.composer-wrap{padding:6px 10px 10px;flex:none}'),
    'mobile composer 10px above tab bar, no double safe-area');
  assert(css.includes('body.kb-open .tabbar{transform:translateY(110%)}'));
  assert(css.includes('.composer-wrap{padding:8px 24px 24px}'), 'desktop composer unchanged');
  assert(app.includes('visualViewport') && app.includes('--app-h'));
  console.log('medium.test.js ok');
})().catch(e => { console.error(e); process.exit(1); });
