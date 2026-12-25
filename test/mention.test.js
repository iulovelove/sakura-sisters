// @mention parsing / autocomplete query / target sanitizing.
const assert = require('assert');
const M = require('../public/mention');

assert.deepStrictEqual(M.parseMentions('大家好'), { targets: null, all: false, mentioned: [] });
assert.deepStrictEqual(M.parseMentions('@墨璃 你在吗').targets, ['moli']);
assert.deepStrictEqual(M.parseMentions('@小凛 @Takagi 一起').targets, ['takagi', 'xiaolin'],
  'targets in canonical sister order');
assert.deepStrictEqual(M.parseMentions('@takagi hi').targets, ['takagi'], 'case-insensitive');
assert.deepStrictEqual(M.parseMentions('@墨璃你好呀').targets, ['moli'], 'no space after Chinese name');
assert.deepStrictEqual(M.parseMentions('@所有人 开会啦'), { targets: null, all: true, mentioned: ['所有人'] });
assert.deepStrictEqual(M.parseMentions('@所有人 @墨璃').targets, null, '@所有人 wins');
assert.deepStrictEqual(M.parseMentions('邮箱 a@takagi.com 不是点名').targets, null, 'email-like not a mention');
assert.deepStrictEqual(M.parseMentions('@路人甲 你好').targets, null, 'unknown name ignored');
assert.deepStrictEqual(M.parseMentions('@墨璃 @墨璃').targets, ['moli'], 'deduped');

assert.deepStrictEqual(M.mentionQuery('你好 @', 4), { query: '', start: 3 });
assert.deepStrictEqual(M.mentionQuery('@墨', 2), { query: '墨', start: 0 });
assert.strictEqual(M.mentionQuery('@墨璃 你好', 5), null, 'closed mention, no popup');
assert.strictEqual(M.mentionQuery('没有艾特', 4), null);
assert.strictEqual(M.mentionQuery('a@', 2), null, 'glued to word char');

assert.strictEqual(M.mentionCandidates('').length, 6);
assert.deepStrictEqual(M.mentionCandidates('墨').map(c => c.id), ['moli']);
assert.deepStrictEqual(M.mentionCandidates('ta').map(c => c.id), ['takagi']);
assert.deepStrictEqual(M.mentionCandidates('所').map(c => c.id), ['all']);
assert.strictEqual(M.mentionCandidates('')[0].insert, '@Takagi ');

assert.deepStrictEqual(M.sanitizeTargets(['xiaolin', 'takagi', 'bogus']), ['takagi', 'xiaolin']);
assert.strictEqual(M.sanitizeTargets([]), null);
assert.strictEqual(M.sanitizeTargets(null), null);
assert.strictEqual(M.sanitizeTargets(['bogus']), null);

console.log('mention test OK');
