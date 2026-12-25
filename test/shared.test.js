const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SharedStore, buildContextPrefix, rememberRequestText } = require('../lib/shared');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-shared-'));
try {
  const store = new SharedStore(dir);
  const note = store.createNote({ title: '老公的喜好', content: '喜欢银白发', tags: ['喜好', '喜好'] });
  assert.deepStrictEqual(note.tags, ['喜好']);
  const skill = store.createSkill({ name: '回复风格', content: '温柔一点', enabledFor: ['takagi', 'bogus'] });
  assert.deepStrictEqual(skill.enabledFor, ['takagi']);
  store.updateNote(note.id, { content: '喜欢银白发和白丝' });
  assert.strictEqual(store.getNote(note.id).content, '喜欢银白发和白丝');

  // persistence
  const reopened = new SharedStore(dir);
  assert.strictEqual(reopened.listNotes().length, 1);
  assert.strictEqual(reopened.listSkills().length, 1);

  // context prefix: hidden context once per session (skill + notes), never per message
  const sent = new Set();
  let ctx = buildContextPrefix({ sisterId: 'takagi', skills: reopened.listSkills(),
    notes: reopened.listNotes(), sentSkillKeys: sent, sessionKey: 's1' });
  assert(ctx.prefix.includes('[共享技能：回复风格]'));
  assert(ctx.prefix.includes('[共享知识：老公的喜好]'));
  ctx.newlySent.forEach(k => sent.add(k));
  ctx = buildContextPrefix({ sisterId: 'takagi', skills: reopened.listSkills(),
    notes: reopened.listNotes(), sentSkillKeys: sent, sessionKey: 's1' });
  assert(!ctx.prefix.includes('[共享技能'), 'skill re-injected in same session');
  assert(!ctx.prefix.includes('[共享知识'), 'note re-injected in same session');
  ctx = buildContextPrefix({ sisterId: 'moli', skills: reopened.listSkills(), notes: [], sentSkillKeys: sent, sessionKey: 's1' });
  assert.strictEqual(ctx.prefix, '', 'skill leaked to disabled sister');

  assert(rememberRequestText(note).includes('记进你的长期记忆'));

  // export / import roundtrip
  const md = reopened.exportMarkdown();
  assert(md.includes('## 老公的喜好'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-shared2-'));
  const store2 = new SharedStore(dir2);
  const r = store2.importData(reopened.exportJson());
  assert.deepStrictEqual(r, { addedNotes: 1, addedSkills: 1 });
  const r2 = store2.importMarkdown(md);
  assert(r2.addedNotes >= 1);
  assert.throws(() => store2.importData({}), /没有笔记/);
  fs.rmSync(dir2, { recursive: true, force: true });

  assert.strictEqual(store.deleteNote(note.id), true);
  assert.strictEqual(store.deleteSkill(skill.id), true);
  console.log('shared notebook/skills tests OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
