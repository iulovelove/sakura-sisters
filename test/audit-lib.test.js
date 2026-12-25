// Audit regression tests (lib/): turn location, half-sentence settle,
// tool titles, accumulator, caps, approvals, media, group modes,
// search/export, stores (memory/shared/tasks/extras), docpreview,
// webpush. Each block maps to the audit item numbers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const muse = require('../lib/muse');
const media = require('../lib/media');
const gm = require('../lib/groupmodes');
const search = require('../lib/search');
const { MemoryStore, buildMemoryPrefix } = require('../lib/memory');
const { SharedStore, buildContextPrefix } = require('../lib/shared');
const { TaskStore } = require('../lib/tasks');
const { ExtrasStore } = require('../lib/extras');
const docpreview = require('../lib/docpreview');
const WP = require('../lib/webpush');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-audit-'));
const ev = obj => ({ type: 'chunk', streamId: 2, endBody: false,
  data: Buffer.from(JSON.stringify(obj) + '\n') });
const timeoutErr = () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; return e; };
function scriptConn(script, historyMsgs) {
  const queue = [...script];
  return { nextStreamId: 2, send() {},
    async nextEvent() {
      if (queue.length) return queue.shift();
      await new Promise(r => setTimeout(r, 10)); throw timeoutErr();
    },
    async unary() {
      return { status: 200, json: { chat_events: (historyMsgs || []).map((m, i) =>
        ({ seq: i + 1, payload: m })) } };
    } };
}

(async () => {
  // ---- 1/2. findTurnInHistory: pure image, generic needle, 5s grace ----
  {
    const t0 = 1_700_000_000_000;
    const msgs = [
      { role: 'user', text: '', ts: t0, media: [{ kind: 'image', name: 'old.png' }] },
      { role: 'assistant', text: '旧图回复。', ts: t0 + 1000 },
      { role: 'user', text: '', ts: t0 + 60000, media: [{ kind: 'image', name: 'new.png' }] },
      { role: 'assistant', text: '新图回复。', ts: t0 + 61000 },
    ];
    // Pure image: empty needle located by send time, not null/old round.
    let turn = muse.findTurnInHistory(msgs, '', { afterTs: t0 + 59500 });
    assert.strictEqual(turn.text, '新图回复。', 'pure-image turn by send time');
    // Generic relay placeholder must not match the old round.
    turn = muse.findTurnInHistory(msgs,
      '【小筑群聊 · 接力聊天】老公在群聊里说：\n（发了附件，见附件）\n\n你是 墨璃，第一个回复。',
      { afterTs: t0 + 59500 });
    assert.strictEqual(turn.text, '新图回复。', 'generic needle by send time');
    assert.strictEqual(muse.findTurnInHistory(msgs, '', {}), null,
      'generic needle without send time: no unsafe match');
    // Same text resent 60s later: 5s grace rejects the previous round,
    // closest candidate wins.
    const dup = [
      { role: 'user', text: '在吗', ts: t0 },
      { role: 'assistant', text: '上一轮回复。', ts: t0 + 1000 },
      { role: 'user', text: '在吗', ts: t0 + 60000 },
      { role: 'assistant', text: '这一轮回复。', ts: t0 + 61000 },
    ];
    turn = muse.findTurnInHistory(dup, '在吗', { afterTs: t0 + 60000 });
    assert.strictEqual(turn.text, '这一轮回复。', 'same-text resend picks this round');
    assert.strictEqual(
      muse.findTurnInHistory(dup.slice(0, 2), '在吗', { afterTs: t0 + 60000 }),
      null, 'old same-text round outside 5s grace rejected');
  }

  // ---- 3. Half-sentence: long no-punctuation + tool activity ----
  {
    const longHalf = '结论：' + '这是一段很长的计划说明没有终止标点'.repeat(4);
    const full = longHalf + '，最后完整说完啦。';
    const conn = scriptConn([
      ev({ event: 'delta.text_append', payload: { text: longHalf } }),
      ev({ event: 'delta.message_done', payload: {} }),
      ev({ event: 'agent.status', payload: { activity_code: 'tool_working' } }),
      ev({ event: 'delta.text_append', payload: { text: full } }),
      ev({ event: 'delta.message_done', payload: {} }),
      ev({ event: 'agent.status', payload: { activity_code: 'idle' } }),
    ], [{ role: 'user', content: '问题' }, { role: 'assistant', content: full }]);
    const reply = await muse.sendChat(conn, 's', '问题',
      { timeoutMs: 8000, settleMs: 60, shortSettleMs: 120, reconcileGraceMs: 20 });
    assert.strictEqual(reply, full, 'long half-sentence not settled early');
  }
  // message_done / message.assistant with no text arms settle (media-only)
  for (const name of ['delta.message_done', 'message.assistant']) {
    const conn = scriptConn([
      ev({ event: 'delta.presentation',
        payload: { kind: 'image', image_path: 'workspace/out/hers.png' } }),
      ev({ event: name, payload: {} }),
    ], []);
    const got = [];
    const t0 = Date.now();
    const reply = await muse.sendChat(conn, 's', '发图',
      { timeoutMs: 8000, settleMs: 60, shortSettleMs: 60,
        onMedia: m => got.push(m) });
    assert.strictEqual(reply, '', name + ' media-only returns empty');
    assert.strictEqual(got.length, 1, name + ' media delivered');
    assert(Date.now() - t0 < 4000, name + ' settles, no deadline hang');
  }

  // ---- 4. Realtime media after subagent check + own-attachment echo ----
  {
    const conn = scriptConn([
      ev({ event: 'delta.presentation', stream_lane: 'subagent',
        payload: { kind: 'image', image_path: 'workspace/out/sub.png' } }),
      ev({ event: 'delta.presentation',
        payload: { kind: 'image', image_path: 'workspace/out/mine.png', size: 4 } }),
      ev({ event: 'delta.presentation',
        payload: { kind: 'image', image_path: 'workspace/out/hers.png', size: 99 } }),
      ev({ event: 'delta.text_append', payload: { text: '图来啦。' } }),
      ev({ event: 'delta.message_done', payload: {} }),
      ev({ event: 'agent.status', payload: { activity_code: 'idle' } }),
    ], [{ role: 'user', content: '看图' }, { role: 'assistant', content: '图来啦。' }]);
    const got = [];
    await muse.sendChat(conn, 's', '看图', {
      timeoutMs: 8000, settleMs: 60, shortSettleMs: 60, reconcileGraceMs: 20,
      attachments: [{ name: 'mine.png', mime: 'image/png', data: Buffer.from('1234') }],
      onMedia: m => got.push(m) });
    assert.deepStrictEqual(got.map(m => m.name), ['hers.png'],
      'subagent media + own attachment echo excluded: ' + JSON.stringify(got));
  }

  // ---- 5. decideApproval whitelist + downgrade marker ----
  {
    const calls = [];
    const conn = { async unary(service, verb, p, body) {
      calls.push(body?.decision);
      return { status: body?.decision === 'allow_always' ? 422 : 200, json: {} };
    } };
    await assert.rejects(muse.decideApproval(conn, 'a1', 'whatever', null, null),
      /审批决定不对/, 'unknown decision rejected, never allow_once');
    assert.strictEqual(calls.length, 0, 'unknown decision never hits the wire');
    const r = await muse.decideApproval(conn, 'a1', 'allow_always', null, 'entity');
    assert.strictEqual(r.outcome, 'resolved');
    assert.strictEqual(r.downgraded, true, 'downgrade explicitly marked');
    assert.strictEqual(r.decision, 'allow_once');
    assert.strictEqual(r.requestedDecision, 'allow_always');
    const ok = await muse.decideApproval(
      { async unary() { return { status: 200, json: {} }; } },
      'a2', 'deny', null, null);
    assert.strictEqual(ok.downgraded, false);
  }

  // ---- 6. Caps: unary maxBytes, assemblies, lineBuf ----
  {
    const fakeWs = { addEventListener() {} };
    const conn = new muse.MuseConn(fakeWs, { decrypt: b => b });
    conn.send = () => {};
    conn.nextEvent = async () => ({ type: 'response', streamId: 2, status: 200,
      body: Buffer.alloc(64), endBody: false });
    await assert.rejects(conn.unary(0, 'GET', '/x', null, 1000, { maxBytes: 16 }),
      e => e.code === 'RESPONSE_TOO_LARGE', 'unary streaming cap');
    await assert.rejects(conn.unaryRaw(0, 'GET', '/x', null, 1000, { maxBytes: 16 }),
      e => e.code === 'RESPONSE_TOO_LARGE', 'unaryRaw streaming cap');
    // Assembly oversize: one part over the cap drops the assembly.
    const conn2 = new muse.MuseConn(fakeWs, { decrypt: b => b },
      { assemblyMaxBytes: 16, assemblyTtlMs: 50 });
    const varint = v => { const out = []; let x = BigInt(v);
      while (x > 0x7fn) { out.push(Number(x & 0x7fn) | 0x80); x >>= 7n; }
      out.push(Number(x)); return Buffer.from(out); };
    const pbU = (f, v) => Buffer.concat([varint((f << 3) | 0), varint(v)]);
    const pbB = (f, b) => Buffer.concat([varint((f << 3) | 2), varint(b.length), b]);
    conn2.handlePlain(Buffer.concat([pbU(1, 7), pbU(2, 0), pbU(3, 2),
      pbB(4, Buffer.alloc(64))]));
    assert.strictEqual(conn2.assemblies.size, 0, 'oversize assembly dropped');
    assert(conn2.droppedAssemblies.has('7'), 'oversize assembly remembered');
    conn2.assemblies.set('old', { parts: new Map(), bytes: 0, total: 2, at: 0 });
    conn2.pruneAssemblies(Date.now());
    assert.strictEqual(conn2.assemblies.size, 0, 'assembly TTL prune');
    // lineBuf cap
    const bigConn = { nextStreamId: 2, send() {},
      async nextEvent() { return { type: 'chunk', streamId: 2,
        data: Buffer.alloc(17 * 1024 * 1024, 0x78), endBody: false }; },
      async unary() { throw new Error('no history'); } };
    await assert.rejects(muse.sendChat(bigConn, 's', 'hi', { timeoutMs: 8000 }),
      e => e.code === 'LINE_TOO_LARGE', 'lineBuf cap');
  }

  // ---- 7. fetchHttpMedia: cookie https-first-party only, mime normalize ----
  {
    const seen = [];
    const deps = {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchHop: async (u, addrs, headers) => {
        seen.push({ url: u.href, cookie: headers.cookie || null });
        return { status: 200, headers: { 'content-type': 'Image/PNG; charset=binary' },
          bytes: Buffer.from([0x89, 0x50]) };
      },
    };
    let got = await muse.fetchHttpMedia('session=SECRET', 'http://muse.ai/x.png',
      1024, deps);
    assert.strictEqual(seen[0].cookie, null, 'no cookie over http');
    assert.strictEqual(got.mime, 'image/png', 'mime normalized');
    got = await muse.fetchHttpMedia('session=SECRET', 'https://muse.ai/x.png',
      1024, deps);
    assert.strictEqual(seen[1].cookie, 'session=SECRET', 'cookie on https first-party');
    await muse.fetchHttpMedia('session=SECRET', 'https://cdn.example.com/x.png',
      1024, deps);
    assert.strictEqual(seen[2].cookie, null, 'no cookie to third party');
  }

  // ---- 8. Tool titles expanded + glued title line stripped ----
  for (const t of ['Generating image', 'Generating an image…', '正在生成图片',
      '图片生成中', 'Running subagent', 'Subagent running', '子代理运行中',
      'Creating video', '正在绘制图片'])
    assert(muse.isToolTitleText(t), 'tool title: ' + t);
  assert(!muse.isToolTitleText('结论：图片生成好了，老公看。'));
  assert.strictEqual(
    muse.stripToolTitleLines('Generating image\n结论：图好了。'), '结论：图好了。');
  assert.strictEqual(
    muse.stripToolTitleLines('正在生成图片\n老公正文在这里。'), '老公正文在这里。');

  // ---- 9. Accumulator substring补句 + dedupeRepeatedText legit A+A ----
  {
    const acc = muse.createReplyAccumulator();
    acc.appendFull('老公图做好了，放在桌上啦。');
    acc.appendFull('放在桌上');
    assert.strictEqual(acc.current(), '老公图做好了，放在桌上啦。\n\n放在桌上',
      'substring补句 not swallowed');
    assert.strictEqual(muse.dedupeRepeatedText('加油加油加油加油加油加油加油加油'),
      '加油加油加油加油加油加油加油加油', 'periodic chant kept');
    const refrain = '今晚我们一起去海边看星星吧。\n\n今晚我们一起去海边看星星吧。';
    assert.strictEqual(muse.dedupeRepeatedText(refrain), refrain,
      'legit repeated paragraph kept');
    assert.strictEqual(
      muse.dedupeRepeatedText('整段文字一字不差整段文字一字不差'), '整段文字一字不差',
      'streaming repeat still folded');
  }

  // ---- 10. media.js ----
  {
    // decodeURIComponent guard
    const cands = media.collectMediaCandidates({ payload: { role: 'assistant',
      content: [{ type: 'image', url: 'https://cdn.example.com/%E0%A4%A.png' }] } });
    assert.strictEqual(cands.length, 1, 'bad %-escape does not throw');
    // data: dedup key is a content hash (same prefix, different tail)
    const mk = tail => media.collectMediaCandidates({ payload: { role: 'assistant',
      content: [{ type: 'audio', data_base64: 'A'.repeat(100) + tail,
        mime_type: 'audio/mpeg' }] } })[0];
    assert.notStrictEqual(mk('AAAA').dedupKey, mk('BBBB').dedupKey,
      'data dedup key hashes full content');
    assert.strictEqual(mk('AAAA').dedupKey, mk('AAAA').dedupKey);
    // collectFromText new extensions (plain paths + markdown)
    const out = [], seen = new Map();
    media.collectFromText(
      'workspace/out/报告.docx workspace/out/图.heic workspace/out/图.svg ' +
      'workspace/out/说明.txt workspace/out/包.zip [报告](workspace/out/a.docx)',
      out, seen);
    const paths = out.map(c => c.source.path);
    for (const ext of ['docx', 'heic', 'svg', 'txt', 'zip'])
      assert(paths.some(p => p.endsWith('.' + ext)), 'collectFromText ' + ext + ': ' + paths);
    // normalizeDaemonRelPath workspace/ + dot dirs
    assert.strictEqual(media.normalizeDaemonRelPath('out/a.png'), 'workspace/out/a.png');
    assert.strictEqual(media.normalizeDaemonRelPath('.ssh/id_rsa'), null);
    assert.strictEqual(media.normalizeDaemonRelPath('workspace/.env'), null);
    assert.strictEqual(media.normalizeDaemonRelPath('/home/hatch/.ssh/id_rsa'), null);
    assert.strictEqual(media.normalizeDaemonRelPath('workspace/a/.hidden/b.png'), null);
    // extractDaemonPayload mime normalize
    const payload = Buffer.from(JSON.stringify({ result: {
      data_base64: Buffer.from('hi').toString('base64'),
      mime_type: 'Text/Plain; Charset=UTF-8' } }));
    assert.strictEqual(media.extractDaemonPayload(payload, 100).mime, 'text/plain');
  }

  // ---- 11. groupmodes ----
  {
    const filler = Array.from({ length: 40 }, (_, i) => `背景填充第${i}行，细节很多。`).join('\n');
    const plan = '结论：三姐妹分工完善小筑。\n' + filler +
      '\n- Takagi：负责部署与汇总验收，产出部署报告\n- 墨璃：负责 lib 审计修复，产出补丁与测试\n' +
      '- 小凛：负责登录页检查，产出问题清单\n' + filler;
    const forMoli = gm.commanderWorkerPrompt('完善小筑',
      { id: 'moli', name: '墨璃' }, { id: 'takagi', name: 'Takagi' }, plan);
    assert(forMoli.includes('墨璃：负责 lib 审计修复'), 'worker keeps her assignment');
    assert(!forMoli.includes('小凛：负责登录页'), 'other sister assignment not stuffed');
    // All list lines retained in generic digest (no executor dropped)
    const manyList = '首段。\n' + filler + '\n' +
      Array.from({ length: 12 }, (_, i) => `- 任务${i}：执行者${i}负责第${i}项`).join('\n');
    const digest = gm.extractDigest(manyList, 900);
    for (let i = 0; i < 12; i++)
      assert(digest.includes(`任务${i}：`), 'list line kept: 任务' + i);
    // Normal quoting is not intercepted; verbatim repeat is.
    const quoted = '结论：按分工推进。\n- Takagi：负责部署与汇总验收，产出部署报告\n' +
      '我补充：部署前先备份，验收看真机，风险是同步慢，需要盯紧。';
    assert(!gm.guardSummary(quoted, plan, []).replaced, 'normal quote kept');
    assert(gm.guardSummary(plan, plan, []).replaced, 'verbatim plan intercepted');
    // Relay fallback never pastes the previous sister's digest
    const relay = gm.guardSummary('水饺配醋，再加凉拌黄瓜。',
      '水饺配醋，再加凉拌黄瓜。',
      [{ name: '墨璃', text: '水饺配醋，再加凉拌黄瓜。' }], 'relay');
    assert(relay.replaced);
    assert(!relay.text.includes('水饺配醋'), 'relay fallback has no prior digest');
  }

  // ---- 12. search / export ----
  {
    const msgs = [
      { role: 'assistant', text: '圣诞咖啡馆的图片来啦', ts: 3,
        media: [{ kind: 'image', name: 'cafe.png',
          source: { type: 'daemon', path: 'workspace/out/cafe.png' } }] },
      { role: 'assistant', text: '', ts: 4,
        media: [{ kind: 'image', name: 'pure.png',
          source: { type: 'http', url: 'https://cdn.example.com/pure.png' } }] },
    ];
    const textHits = search.searchMessages(msgs, '圣诞', { type: 'text' });
    assert.strictEqual(textHits.length, 1, 'captioned image matches text filter');
    assert(textHits[0].mediaTypes.includes('text') &&
      textHits[0].mediaTypes.includes('image'));
    const md = search.exportMarkdown({ sisterName: 'Takagi', title: 't', messages: msgs });
    assert(md.includes('workspace/out/cafe.png'), 'export md carries daemon path');
    assert(md.includes('https://cdn.example.com/pure.png'), 'export md carries url');
    const js = search.exportJson({ sisterId: 'takagi', sisterName: 'Takagi', messages: msgs });
    assert.strictEqual(js.messages[0].media[0].path, 'workspace/out/cafe.png');
    assert.strictEqual(js.messages[1].media[0].url, 'https://cdn.example.com/pure.png');
  }

  // ---- 13. memory store ----
  {
    const dir = tmp();
    const mem = new MemoryStore(dir);
    const pinned = mem.pin({ kind: 'decision', title: '决定一', content: '用方案二' });
    let saves = 0;
    const origSave = mem.save.bind(mem);
    mem.save = () => { saves++; origSave(); };
    const v2 = mem.revise(pinned.id, { content: '用方案三' });
    assert.strictEqual(saves, 1, 'revise saves exactly once (atomic)');
    assert.strictEqual(mem.get(pinned.id).superseded_by, v2.id);
    mem.save = origSave;
    // chain cycle does not hang
    const a = mem.create({ content: '甲' });
    const b = mem.create({ content: '乙' });
    mem.get(a.id).supersedes = b.id; mem.get(a.id).superseded_by = b.id;
    mem.get(b.id).supersedes = a.id; mem.get(b.id).superseded_by = a.id;
    assert(mem.chain(a.id).length <= 2, 'chain visited guard');
    // title/category change clears synced
    const c = mem.create({ category: '偏好', title: '称呼', content: '叫老公' });
    mem.markSynced([c.id], 'moli');
    mem.update(c.id, { title: '称呼方式' });
    assert.deepStrictEqual(mem.get(c.id).synced, {}, 'title edit clears synced');
    mem.markSynced([c.id], 'moli');
    mem.update(c.id, { category: '约定' });
    assert.deepStrictEqual(mem.get(c.id).synced, {}, 'category edit clears synced');
    // injection hash: injectFor toggle (updatedAt bump) does not re-inject
    const card = { id: 'm1', category: '偏好', title: 't', content: '内容',
      injectFor: ['moli'], updatedAt: '2026-01-01T00:00:00Z' };
    const first = buildMemoryPrefix({ sisterId: 'moli', cards: [card], sentKeys: new Set() });
    const toggled = { ...card, injectFor: ['moli', 'takagi'],
      updatedAt: '2026-01-02T00:00:00Z' };
    const second = buildMemoryPrefix({ sisterId: 'moli', cards: [toggled],
      sentKeys: new Set(first.newlySent) });
    assert.strictEqual(second.prefix, '', 'toggle does not bump injection version');
    // corrupt file quarantined, bad entries dropped
    const dir2 = tmp();
    fs.writeFileSync(path.join(dir2, 'memory-cards.json'), '{broken json');
    const mem2 = new MemoryStore(dir2);
    assert.strictEqual(mem2.list().length, 0);
    assert(fs.readdirSync(dir2).some(f => f.includes('.corrupt-')),
      'corrupt memory file quarantined');
    const dir3 = tmp();
    fs.writeFileSync(path.join(dir3, 'memory-cards.json'), JSON.stringify({ cards: [
      { id: 'ok', content: '好卡', category: '偏好' }, { nope: true }, null,
      { id: 'ok', content: '重复 id' }, { id: 'bad', content: 42 },
    ] }));
    assert.strictEqual(new MemoryStore(dir3).list().length, 1,
      'bad/duplicate cards dropped');
  }

  // ---- 14. shared store ----
  {
    const dir = tmp();
    const store = new SharedStore(dir);
    store.createNote({ title: '原笔记', content: '原内容' });
    assert.throws(() => store.importData(
      { notes: [{ title: '新', content: 'x' }, null] }, { replace: true }),
      /格式不对/, 'replace import validates first');
    assert.strictEqual(store.listNotes().length, 1, 'old data intact after bad replace');
    assert.strictEqual(store.listNotes()[0].title, '原笔记');
    assert.throws(() => store.importData({ notes: 'nope' }, { replace: true }));
    assert.strictEqual(store.listNotes().length, 1);
    const r = store.importData({ notes: [{ title: '新笔记', content: '新' }] },
      { replace: true });
    assert.strictEqual(r.addedNotes, 1);
    assert.strictEqual(store.listNotes()[0].title, '新笔记');
    // injection budget
    const skills = [0, 1, 2].map(i => ({ id: 's' + i, name: '技能' + i,
      content: '长'.repeat(9000), enabledFor: ['takagi'],
      updatedAt: '2026-01-01' }));
    const ctx = buildContextPrefix({ sisterId: 'takagi', skills,
      sentSkillKeys: new Set(), sessionKey: 'x' });
    assert(ctx.prefix.length <= 17000, 'context budget: ' + ctx.prefix.length);
    assert(ctx.newlySent.length < 3, 'over-budget items deferred, not marked sent');
    // corrupt quarantine
    const dir2 = tmp();
    fs.writeFileSync(path.join(dir2, 'shared.json'), 'not json');
    const store2 = new SharedStore(dir2);
    assert.strictEqual(store2.listNotes().length, 0);
    assert(fs.readdirSync(dir2).some(f => f.includes('.corrupt-')));
  }

  // ---- 15. tasks ----
  {
    const dir = tmp();
    const store = new TaskStore(dir);
    const { task } = store.create({ title: '原标题', acceptance: ['甲', '甲'] });
    assert.strictEqual(new Set(task.acceptance.map(a => a.id)).size, 2,
      'duplicate acceptance texts get distinct ids');
    const dupIds = store.create({ title: '重名ID',
      acceptance: [{ id: 'same', text: '一' }, { id: 'same', text: '二' }] }).task;
    assert.strictEqual(new Set(dupIds.acceptance.map(a => a.id)).size, 2,
      'duplicate acceptance ids deduped');
    // update validates all before applying: bad status must not keep title
    assert.throws(() => store.update(task.id, { title: '新标题', status: 'bogus' }),
      /状态不对/);
    assert.strictEqual(store.get(task.id).title, '原标题',
      'failed update leaves task untouched');
    assert.throws(() => store.update(task.id,
      { title: '新标题', acceptanceId: 'nope', done: true }), /验收条目不存在/);
    assert.strictEqual(store.get(task.id).title, '原标题');
    // corrupt quarantine
    const dir2 = tmp();
    fs.writeFileSync(path.join(dir2, 'tasks.json'), '{bad');
    assert.strictEqual(new TaskStore(dir2).list().length, 0);
    assert(fs.readdirSync(dir2).some(f => f.includes('.corrupt-')));
  }

  // ---- 16. extras ----
  {
    const dir = tmp();
    const ex = new ExtrasStore(dir);
    // expired once enable refused + marked
    const item = ex.createScheduled({ text: '早安', target: 'takagi',
      at: new Date(Date.now() + 3600e3).toISOString(), repeat: 'once' });
    ex.updateScheduled(item.id, { enabled: false });
    ex.data.scheduled[0].at = new Date(Date.now() - 3600e3).toISOString();
    assert.throws(() => ex.updateScheduled(item.id, { enabled: true }),
      /已过期/, 'enabling expired once refused');
    assert.strictEqual(ex.data.scheduled[0].enabled, false);
    assert.strictEqual(ex.data.scheduled[0].expired, true, 'marked expired');
    assert.strictEqual(ex.dueScheduled().length, 0, 'expired once not due');
    const moved = ex.updateScheduled(item.id,
      { at: new Date(Date.now() + 7200e3).toISOString(), enabled: true });
    assert(moved.enabled && !moved.expired, 'moved to future then enabled');
    // claim heartbeat renews
    const due = ex.createScheduled({ text: '提醒', target: 'moli',
      at: new Date(Date.now() + 1000).toISOString() });
    const claimed = ex.claimScheduled(due.id, Date.now() + 2000);
    const exp1 = claimed.claim.expiresAt;
    const renewed = ex.renewClaimScheduled(due.id, claimed.claim.id,
      Date.now() + 300000);
    assert(new Date(renewed.claim.expiresAt) > new Date(exp1), 'claim renewed');
    assert.strictEqual(ex.renewClaimScheduled(due.id, 'wrong-id'), null);
    const expRenewed = renewed.claim.expiresAt;
    ex.markScheduledTarget(due.id, 'moli', 'claimed', null, Date.now() + 400000);
    assert(new Date(ex.data.scheduled.find(x => x.id === due.id).claim.expiresAt) >
      new Date(expRenewed), 'progress mark heartbeats claim');
    // prompt update empty validation
    const pr = ex.createPrompt({ title: '指令', text: '内容' });
    assert.throws(() => ex.updatePrompt(pr.id, { text: '   ' }), /内容为空/);
    assert.strictEqual(ex.listPrompts().find(p => p.id === pr.id).text, '内容');
    // usage Shanghai day: 2026-12-25T17:30Z = 2026-12-26 01:30 Shanghai
    ex.recordUsage('takagi', 10, new Date('2026-12-25T17:30:00Z'));
    const summary = ex.usageSummary(1, new Date('2026-12-25T17:30:00Z'));
    assert.strictEqual(summary[0].day, '2026-12-26', 'usage day is Shanghai');
    assert.strictEqual(summary[0].takagi.sends, 1);
    // favorites pure image/voice + dedupe merge
    const f1 = ex.addFavorite({ sisterId: 'moli', name: '墨璃', text: '',
      mediaTypes: ['image'], sessionId: 's1',
      media: [{ kind: 'image', name: 'a.png',
        source: { type: 'daemon', path: 'workspace/out/a.png' } }] });
    assert(f1.id && f1.mediaTypes.includes('image'), 'pure image favoritable');
    const f1b = ex.addFavorite({ sisterId: 'moli', name: '墨璃', text: '补上说明',
      mediaTypes: ['image'],
      media: [{ kind: 'image', name: 'a.png',
        source: { type: 'daemon', path: 'workspace/out/a.png' } }] });
    assert.strictEqual(f1b.id, f1.id, 'same media deduped');
    assert.strictEqual(f1b.text, '补上说明', 'dedupe merge updates text');
    assert(f1b.mediaTypes.includes('text') && f1b.mediaTypes.includes('image'));
    const f2 = ex.addFavorite({ sisterId: 'xiaolin', name: '小凛', text: '',
      mediaTypes: ['audio'], sessionId: 's2' });
    assert(f2.id !== f1.id && f2.mediaTypes.includes('audio'),
      'pure voice favoritable, not collapsed with pure image');
    assert.throws(() => ex.addFavorite({ sisterId: 'moli', text: '' }), /收藏内容为空/);
    // corrupt quarantine (defaults seeded, original preserved)
    const dir2 = tmp();
    fs.writeFileSync(path.join(dir2, 'extras.json'), '{corrupt');
    const ex2 = new ExtrasStore(dir2);
    assert(ex2.listPrompts().length >= 3);
    assert(fs.readdirSync(dir2).some(f => f.includes('.corrupt-')),
      'corrupt extras quarantined, not overwritten');
  }

  // ---- 17. docpreview caps ----
  {
    assert.strictEqual(docpreview.columnIndex('XFD1'), 16383);
    assert(docpreview.columnIndex('ZZZZ1') > 16383, 'column cap sentinel');
    // Crafted xlsx with a far column ref: no giant padding, value kept out
    const zlib = require('zlib');
    const buildZip = entries => {
      const locals = [], centrals = []; let offset = 0;
      for (const e of entries) {
        const name = Buffer.from(e.name), data = Buffer.from(e.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, name, data);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6); central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, name);
        offset += local.length + name.length + data.length;
      }
      const cd = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cd, eocd]);
    };
    const rows = Array.from({ length: 50 }, (_, i) =>
      `<row><c r="A${i + 1}" t="inlineStr"><is><t>行${i}</t></is></c>` +
      `<c r="ZZZZ${i + 1}" t="inlineStr"><is><t>远列</t></is></c></row>`).join('');
    const xlsx = buildZip([{ name: 'xl/worksheets/sheet1.xml',
      data: `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>` }]);
    const out = docpreview.extractDocumentText(xlsx, '表.xlsx');
    assert(out.text.includes('行0') && !out.text.includes('远列'),
      'far column cell skipped');
    assert(out.text.length < 10000, 'no giant padding: ' + out.text.length);
    void zlib;
  }

  // ---- 18. webpush private endpoint ----
  {
    const keys = WP.generateVapidKeys();
    const crypto = require('crypto');
    const ua = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = ua.privateKey.export({ format: 'jwk' });
    const pub = Buffer.concat([Buffer.from([4]),
      WP.fromB64url(jwk.x), WP.fromB64url(jwk.y)]);
    const subKeys = { p256dh: WP.b64url(pub),
      auth: WP.b64url(crypto.randomBytes(16)) };
    for (const endpoint of ['https://127.0.0.1/push', 'https://192.168.1.1/push',
        'https://10.0.0.5/push', 'https://[::1]/push', 'https://localhost/push',
        'https://nas.local/push', 'https://intranet/push',
        'https://user:pass@web.push.apple.com/push'])
      assert.strictEqual(WP.validateSubscription({ endpoint, keys: subKeys }), null,
        'private endpoint rejected: ' + endpoint);
    assert(WP.validateSubscription(
      { endpoint: 'https://web.push.apple.com/abc', keys: subKeys }));
    await assert.rejects(WP.sendPush(keys,
      { endpoint: 'https://127.0.0.1/push', keys: subKeys }, { title: 't' },
      { fetchImpl: async () => ({ status: 201 }) }), /内网/,
      'sendPush re-validates endpoint');
  }

  console.log('audit-lib.test.js OK');
})().catch(e => { console.error(e); process.exit(1); });
