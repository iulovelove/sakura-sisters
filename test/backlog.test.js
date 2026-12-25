// Backlog: 记忆同步去重预览 （新增/重复/已过期 + 只导入勾选）,
// 搜索按人/按附件类型筛选， 收藏按人/类型筛选.
const assert = require('assert');
const fs = require('fs'); const path = require('path'); const os = require('os');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js'), srv = read('server.js'), css = read('public/style.css');
const mem = require('../lib/memory');
const search = require('../lib/search');
const { ExtrasStore } = require('../lib/extras');

// ---- 1) dedup classification ----
const existing = [
  { id: 'a'.repeat(36), category: '偏好', title: '称呼',
    content: '叫他老公，语气温柔甜美可爱撒娇' },
  { id: 'b'.repeat(36), category: '项目', title: '樱璃小筑',
    content: '樱璃小筑部署在首尔服务器，三姐妹账号已全部导入' },
];
const parsed = mem.parseMemoryText([
  '## 偏好',
  '- 叫他老公，语气温柔、甜美、可爱、撒娇！',        // duplicate (punctuation only)
  '- 喜欢粉发双马尾樱花园风格',                      // new
  '- 喜欢粉发双马尾樱花园风格',                      // duplicate within batch
  '- 旧规则：夜里高线抬到 10.5，已过期不要再用',      // expired marker
  '- 试用期到 2020-01-01 有效期至 2020-01-01 的安排', // expired date
  '- 樱璃小筑在首尔服务器上，三姐妹账号都导入完了',    // near-duplicate wording
].join('\n'));
const rows = mem.classifyImport(parsed, existing);
assert.strictEqual(rows.length, 6);
assert.strictEqual(rows[0].status, 'duplicate');
assert.strictEqual(rows[0].duplicateOf.id, existing[0].id);
assert.strictEqual(rows[0].selected, false, 'duplicates default unchecked');
assert.strictEqual(rows[1].status, 'new');
assert.strictEqual(rows[1].selected, true, 'new default checked');
assert.strictEqual(rows[2].status, 'duplicate', 'batch-internal duplicate caught');
assert.strictEqual(rows[2].duplicateOf.id, null);
assert(/本批第 2 条/.test(rows[2].reason));
assert.strictEqual(rows[3].status, 'expired');
assert.strictEqual(rows[3].selected, false, 'expired default unchecked');
assert.strictEqual(rows[4].status, 'expired', 'past validity date is expired');
assert.strictEqual(rows[5].status, 'duplicate', 'reworded near-duplicate caught');
// unrelated text stays new; similarity sanity
assert(mem.textSimilarity('叫他老公语气温柔', '叫他老公，语气温柔！') > 0.9);
assert(mem.textSimilarity('喜欢水饺和牛肉面', '樱璃小筑部署在首尔') < 0.5);
assert.strictEqual(mem.classifyImport(
  [{ category: '其他', title: 'x', content: '完全没见过的新事情啊' }], existing)[0].status, 'new');
// future validity date is not expired
assert.strictEqual(mem.expiredReason(
  { title: '', content: '有效期至 2999-01-01' }), null);

// import only selected rows (server contract, store level)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-mem-'));
const store = new mem.MemoryStore(dir);
const added = store.importCards(parsed.filter((_, i) => rows[i].selected), 'test');
assert.strictEqual(added, 1, 'only the checked new card imports');
assert.strictEqual(store.list().length, 1);
assert(srv.includes('classifyImport(parsed, memoryStore.list())'), 'preview classifies');
assert(srv.includes('body.selected') && srv.includes('skipped'), 'selected-only import');
assert(app.includes('预览去重') && app.includes('data-mem-row'), 'preview checklist UI');
assert(app.includes('STATUS_BADGE') && app.includes('只勾新增'), 'status badges + quick select');
assert(app.includes("previewRows = null"), 'editing text invalidates preview');
assert(css.includes('.status-chip.st-dup') && css.includes('.mem-preview-row'),
  'preview styles incl. mobile');

// ---- 2) search by sister / attachment type ----
const msgs = [
  { role: 'assistant', text: '圣诞咖啡馆的图片来啦', ts: 3,
    media: [{ kind: 'image', name: 'cafe.png' }] },
  { role: 'assistant', text: '圣诞语音问候', ts: 2,
    media: [{ kind: 'audio', name: 'hi.m4a' }] },
  { role: 'user', text: '圣诞快乐老公', ts: 1, media: [] },
  { role: 'assistant', text: '报告在附件里', ts: 4,
    media: [{ kind: 'document', name: '圣诞报告.pdf' }] },
  { role: 'assistant', text: '视频来啦', ts: 5,
    media: [{ kind: 'video', name: '圣诞.mp4' }] },
];
assert.strictEqual(search.searchMessages(msgs, '圣诞').length, 5, 'all types by default');
assert.deepStrictEqual(search.searchMessages(msgs, '圣诞', { type: 'image' })
  .map(h => h.mediaTypes), [['image', 'text']]);
assert.strictEqual(search.searchMessages(msgs, '圣诞', { type: 'audio' }).length, 1);
assert.strictEqual(search.searchMessages(msgs, '圣诞', { type: 'text' }).length, 5,
  'text filter includes captioned attachment messages');
assert.strictEqual(search.searchMessages(msgs, '圣诞', { type: 'file' }).length, 2,
  'file bucket covers document + video');
assert.strictEqual(search.searchMessages(msgs, '报告.pdf', { type: 'file' }).length, 1,
  'attachment file names searchable');
assert.deepStrictEqual(search.messageMediaTypes({ media: [] }), ['text']);
assert(srv.includes("url.searchParams.get('type')") && srv.includes('SEARCH_TYPES'),
  'server validates type param');
assert(srv.includes("type === 'all' || type === 'text'"), 'title hits only for all/text');
assert(app.includes("data-filter-sister") && app.includes("data-filter-type"),
  'search filter chips');
assert(app.includes('全部姐姐') && app.includes('纯文本'), 'filter labels');
assert(app.includes('highlightMessage(q,'), 'jump-back highlight kept');

// ---- 3) favorites by person / type ----
const extras = new ExtrasStore(fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-fav-')));
const f1 = extras.addFavorite({ sisterId: 'moli', name: '墨璃', text: '图片消息',
  mediaTypes: ['image', 'bogus'] });
assert.deepStrictEqual(f1.mediaTypes, ['image', 'text'], 'media types sanitized, caption adds text');
const f2 = extras.addFavorite({ sisterId: 'xiaolin', name: '小凛', text: '纯文字' });
assert.deepStrictEqual(f2.mediaTypes, ['text'], 'no media = pure text');
assert(app.includes('data-filter-fav-sister') && app.includes('data-filter-fav-type'),
  'favorites filter chips');
assert(app.includes('mediaTypes,'), 'favorite creation captures media types');
assert(css.includes('.filter-row') && css.includes('.type-chip'), 'filter styles');

console.log('backlog.test.js OK');
