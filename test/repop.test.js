// 旧消息重弹 + 附件过期 regression:
// stable group-bubble identity, cursor-incremental history merge,
// optimistic adoption, attachment persistence/auto-reupload wiring.
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js'), srv = read('server.js');
const cache = require('../public/cache');

// group round bubbles: same turn+who+stage merges, never duplicates
{
  const st = { _m: new Map(), getItem(k) { return this._m.get(k) || null; },
    setItem(k, v) { this._m.set(k, v); } };
  const c = cache.createCache(st);
  c.appendGroup([{ who: 'me', text: '圣诞快乐', clientMsgId: 'c1' },
    { who: 'takagi', text: '老公快乐', turnId: 'c1', stage: '' }]);
  // sync/replay of the same round (send-triggered) must not re-pop
  c.appendGroup([{ who: 'me', text: '圣诞快乐', clientMsgId: 'c1' },
    { who: 'takagi', text: '老公快乐', turnId: 'c1', stage: '' }]);
  assert.strictEqual(c.getGroup().length, 2, 'group replay deduped by turn identity');
  assert.strictEqual(cache.messageKey({ turnId: 'c1', who: 'moli', stage: 'work' }),
    't:c1:moli:work');
  // consecutive sends still append
  c.appendGroup([{ who: 'me', text: '再来一句', clientMsgId: 'c2' }]);
  assert.strictEqual(c.getGroup().length, 3);
}

// history merge: server copy adopts optimistic bubble (id/seq), wrapper
// user text does not replace the short typed text, no duplicate pop
{
  const merged = cache.mergeMessages(
    [{ who: 'me', text: '你好', clientMsgId: 'c9' },
     { who: 'takagi', text: '在的', turnId: 'c9' }],
    [{ role: 'user', text: '【小筑群聊】老公说：\n你好', id: 'u1', seq: 10 },
     { role: 'assistant', text: '在的', id: 'a1', seq: 11 }]);
  assert.strictEqual(merged.length, 2, 'server history merges into optimistic bubbles');
  assert.strictEqual(merged[0].text, '你好', 'typed text kept, wrapper not shown');
  assert.strictEqual(merged[0].seq, 10); assert.strictEqual(merged[1].id, 'a1');
  // cursor advances and filters already-seen history
  const cursor = cache.historyCursor(merged);
  assert.strictEqual(cursor.maxSeq, 11);
  assert.deepStrictEqual(
    cache.messagesAfter([{ seq: 10 }, { seq: 11 }, { seq: 12 }], cursor).map(m => m.seq),
    [12], 'only past-cursor messages are new');
  // re-merging the same history is a no-op (连发/同步不重投)
  assert.strictEqual(cache.mergeMessages(merged, merged).length, 2);
}

// frontend: incremental render, rendered-key guard, scroll preserved
assert(app.includes('renderedKey') && app.includes('incremental: hadCache'),
  'history sync renders incrementally');
assert(app.includes('after_seq=') && app.includes('historyCursor'),
  'client sends sync cursor');
assert(app.includes('dataset.msgKey') && app.includes('noScroll: true'),
  'already-rendered bubbles update in place');
assert(srv.includes("url.searchParams.get('after_seq')") && srv.includes('m.seq > afterSeq'),
  'server filters history by cursor');

// attachments: persisted metadata survives restart, 24h TTL, status
// endpoint, typed expiry error, frontend auto-reupload + text preserved
assert(srv.includes('uploads.json') && srv.includes('saveUploads()'),
  'upload metadata persisted across deploys');
assert(srv.includes('UPLOAD_TTL_MS = 24 * 3600e3'), 'attachment TTL extended to 24h');
assert(srv.includes("code: 'ATTACHMENT_EXPIRED'"), 'typed expiry error');
assert(app.includes('ensureAttachments') && app.includes("fetch('/api/uploads/' + att.id)"),
  'pre-send liveness check');
assert(app.includes('正在自动重新上传') && app.includes('_attRetry'),
  'expired attachment auto-reuploads and resends, no reselecting');
assert(app.includes('先把文字发出去') && app.includes('文字已保留在输入框'),
  'expired attachment never kills the text');
assert(app.includes('_clientMsgId: clientMsgId'),
  'attachment resend reuses idempotency key (no duplicate bubble)');

console.log('repop.test.js OK');

// ---- shared memory is hidden context only ----
{
  const md = require('../public/markdown');
  const block = '[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n- [偏好] 秘密偏好\n[/共享记忆]\n\n' +
    '[共享技能：x]\n技能内容\n[/共享技能]\n\n[共享知识：y]\n笔记内容\n[/共享知识]\n\n老公原话';
  assert.strictEqual(md.stripHiddenContext(block), '老公原话', 'bubble shows only user words');
  assert.strictEqual(md.sanitizeInternalMarkers(block), '老公原话');
  assert(!md.renderMarkdown(block).includes('秘密偏好'), 'render hides shared memory');
  const search = require('../lib/search');
  const msgs = [{ role: 'user', text: block, ts: 1 }];
  assert.strictEqual(search.searchMessages(msgs, '秘密偏好').length, 0, 'not searchable');
  assert.strictEqual(search.searchMessages(msgs, '老公原话').length, 1);
  assert(!search.exportMarkdown({ sisterName: 'Takagi', title: 't', messages: msgs }).includes('秘密偏好'),
    'export md hides shared memory');
  assert(!JSON.stringify(search.exportJson({ sisterId: 'takagi', sisterName: 'Takagi', messages: msgs }))
    .includes('技能内容'), 'export json hides shared context');
  // old cached history with the block is cleaned on read
  assert.strictEqual(cache.cleanMessages(msgs)[0].text, '老公原话');
  // relay wrapper in history shows only the original words
  assert.strictEqual(md.stripHiddenContext(
    '【小筑群聊 · 接力聊天】老公在群聊里说：\n修好了告诉我\n\n你是 Takagi，第一个回复。'),
    '修好了告诉我');
  // injection once per session: second build with sent keys is empty,
  // including attached notes (not full-volume every message)
  const { buildMemoryPrefix } = require('../lib/memory');
  const { buildContextPrefix } = require('../lib/shared');
  const cards = [{ id: 'm1', category: '偏好', title: 't', content: 'c',
    injectFor: ['takagi'], updatedAt: '2026-01-01' }];
  const first = buildMemoryPrefix({ sisterId: 'takagi', cards, sentKeys: new Set(), sessionKey: 's1' });
  assert(first.prefix.includes('共享记忆') && first.newlySent.length === 1);
  const second = buildMemoryPrefix({ sisterId: 'takagi', cards,
    sentKeys: new Set(first.newlySent), sessionKey: 's1' });
  assert.strictEqual(second.prefix, '', 'memory injected once per session only');
  const notes = [{ id: 'n1', title: '笔记', content: '全文', updatedAt: '2026-01-01' }];
  const n1 = buildContextPrefix({ sisterId: 'takagi', notes, sentSkillKeys: new Set(), sessionKey: 's1' });
  const n2 = buildContextPrefix({ sisterId: 'takagi', notes,
    sentSkillKeys: new Set(n1.newlySent), sessionKey: 's1' });
  assert(n1.prefix.includes('全文') && n2.prefix === '', 'attached note once per session');
  assert(srv.includes('injected-context.json') && srv.includes('saveInjected()'),
    'injection ledger persisted server-side');
  assert(read('lib/muse.js').includes('stripHiddenContext(media.stripMediaPlaceholders'),
    'history endpoint strips hidden context');
}
console.log('hidden-context tests OK');
