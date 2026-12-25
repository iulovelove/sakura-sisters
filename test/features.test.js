// Memory sync center / group modes / extras / search unit tests.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemoryStore, parseMemoryText, buildMemoryPrefix, memorySyncText } = require('../lib/memory');
const gm = require('../lib/groupmodes');
const { ExtrasStore } = require('../lib/extras');
const search = require('../lib/search');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-feat-'));

// --- memory cards ---
const mem = new MemoryStore(dir);
const c1 = mem.create({ category: '偏好', title: '称呼', content: '叫他老公' });
assert.strictEqual(c1.injectFor.length, 5);
assert.strictEqual(mem.create({ category: '乱写', content: 'x' }).category, '其他');
mem.markSynced([c1.id], 'moli');
assert(mem.get(c1.id).synced.moli);
mem.update(c1.id, { content: '叫他老公，语气甜一点' });
assert.deepStrictEqual(mem.get(c1.id).synced, {}, 'edit clears synced');
const mem2 = new MemoryStore(dir);
assert.strictEqual(mem2.list().length, 2, 'persisted');

// parse pasted / harvested text
const parsed = parseMemoryText('## 偏好\n- 喜欢银白双马尾\n- 称呼：老公\n## 项目\n- 樱璃小筑：三姐妹网页版\n\n【约定】每天 22:30 复盘');
assert.strictEqual(parsed.length, 4);
assert.strictEqual(parsed[0].category, '偏好');
assert.strictEqual(parsed[2].category, '项目');
assert.strictEqual(parsed[3].category, '约定');
assert.strictEqual(parseMemoryText('').length, 0);

// injection prefix: once per session, per-sister toggle
const sent = new Set();
const p1 = buildMemoryPrefix({ sisterId: 'moli', cards: mem.list(), sentKeys: sent, sessionKey: 's1' });
assert(p1.prefix.includes('共享记忆') && p1.newlySent.length >= 1);
p1.newlySent.forEach(k => sent.add(k));
const p2 = buildMemoryPrefix({ sisterId: 'moli', cards: mem.list(), sentKeys: sent, sessionKey: 's1' });
assert.strictEqual(p2.prefix, '', 'not re-injected in same session');
mem.update(c1.id, { injectFor: ['takagi'] });
const p3 = buildMemoryPrefix({ sisterId: 'moli', cards: [mem.get(c1.id)], sentKeys: new Set(), sessionKey: 's2' });
assert.strictEqual(p3.prefix, '', 'toggle off for moli');
assert(memorySyncText([c1]).includes('长期记忆'));

// --- group modes ---
assert.strictEqual(gm.sanitizeMode({ mode: 'review' }), 'review');
assert.strictEqual(gm.sanitizeMode({ relay: true }), 'relay');
assert.strictEqual(gm.sanitizeMode({ mode: 'bogus' }), 'parallel');
const sis = [{ id: 'takagi', name: 'Takagi' }, { id: 'moli', name: '墨璃' }, { id: 'xiaolin', name: '小凛' }];
assert.strictEqual(gm.pickLead(sis, 'moli').name, '墨璃');
assert.strictEqual(gm.pickLead(sis, 'nope').name, 'Takagi');
assert(gm.reviewLeadPrompt('问题', sis[0], [{ name: '墨璃', text: '答A' }]).includes('答A'));
assert(gm.commanderWorkerPrompt('任务', sis[1], sis[0], '分工表').includes('分工表'));
assert(gm.commanderSummaryPrompt('任务', sis[0], '计划', [{ name: '小凛', text: '成果' }]).includes('成果'));

// --- extras ---
const ex = new ExtrasStore(dir);
assert(ex.listPrompts().length >= 3, 'default prompts seeded');
const pr = ex.createPrompt({ title: '测试', text: '你好' });
assert.strictEqual(ex.updatePrompt(pr.id, { title: '改名' }).title, '改名');
const fav = ex.addFavorite({ sisterId: 'moli', name: '墨璃', text: '陪着。' });
assert.strictEqual(ex.addFavorite({ sisterId: 'moli', text: '陪着。' }).id, fav.id, 'dedupe');
assert(ex.deleteFavorite(fav.id));
const past = () => ex.createScheduled({ text: 'x', target: 'group', at: new Date(Date.now() - 3600e3).toISOString() });
assert.throws(past);
const sched = ex.createScheduled({ text: '早安', target: 'takagi',
  at: new Date(Date.now() + 3600e3).toISOString(), repeat: 'daily' });
assert.strictEqual(ex.dueScheduled().length, 0);
const done = ex.completeScheduled(sched.id, 'ok', Date.now() + 3700e3);
assert(done.enabled && new Date(done.at) > new Date(), 'daily advances');
ex.recordUsage('takagi', 100); ex.recordUsage('takagi', 50);
const today = ex.usageSummary(1)[0];
assert.strictEqual(today.takagi.sends, 2);
assert.strictEqual(today.takagi.chars, 150);
assert.strictEqual(ex.usageSummary(14).length, 14);

// --- search / export ---
const msgs = [
  { role: 'user', text: '今晚吃水饺吗', ts: 1 },
  { role: 'assistant', text: '好呀老公，水饺配醋', ts: 2 },
  { role: 'assistant', text: '别的', ts: 3 },
];
const hits = search.searchMessages(msgs, '水饺');
assert.strictEqual(hits.length, 2);
assert.strictEqual(hits[0].index, 1, 'newest first');
assert(search.titleMatches('水饺复盘', '水饺'));
const md = search.exportMarkdown({ sisterName: 'Takagi', title: '晚饭', messages: msgs });
assert(md.includes('# 晚饭') && md.includes('老公') && md.includes('水饺'));
const js = search.exportJson({ sisterId: 'takagi', sisterName: 'Takagi', messages: msgs });
assert.strictEqual(js.messages.length, 3);

console.log('features tests ok');
