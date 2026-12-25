// 跨设备同步资料回归：状态/挂件/生日/群昵称/公告/纪念日/表情收藏/
// 皮肤/背景从本机 localStorage 改服务端 data/prefs.json 原子写 +
// 鉴权接口 + 前端分区 PUT + 本机旧值首次迁移合并。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PrefsStore, normalizePrefs, mergePrefs } = require('../lib/prefs');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

// ---- 1. 规范化：白名单/上限/非法值回落，未知字段丢弃 ----
{
  const doc = normalizePrefs({
    profiles: {
      moli: { status: '🌸 在忙', signature: '墨色长发', pendant: '🎀',
        birthday: '1-5', groupNick: '小墨', evil: 'x' },
      hacker: { status: 'x' },
      takagi: { pendant: '💣', birthday: '13-40', status: 'x'.repeat(50) },
      me: { birthday: '2026-12-25' },
    },
    anniversaries: [
      { id: 'a1', title: '和墨璃认识', date: '12-24' },
      { id: 'a1', title: '重复 id', date: '1-1' },
      { title: '没日期' }, { title: '', date: '1-1' }, 'junk'],
    stickers: [{ emoji: '🍓', label: '草莓' }, { emoji: '🍓', label: '草莓' },
      { emoji: '', label: '空' }],
    groupAnnounce: '今晚一起看电影' + 'x'.repeat(200),
    skin: 'not-a-skin',
    chatBg: { moli: 'sakura', group: 'night', hacker: 'sky', takagi: '' },
    votes: { '今晚吃什么|火锅|寿司': { counts: { 火锅: 2, 寿司: -1 },
      mine: '火锅' } },
    statusOverrides: { moli: 'busy', takagi: 'party', hacker: 'online' },
    unknownSection: { x: 1 },
  });
  assert.deepStrictEqual(doc.profiles.moli, { status: '🌸 在忙',
    signature: '墨色长发', pendant: '🎀', birthday: '01-05',
    groupNick: '小墨' });
  assert(!doc.profiles.hacker, 'unknown profile id dropped');
  assert(!doc.profiles.takagi.pendant, 'non-whitelist pendant dropped');
  assert(!doc.profiles.takagi.birthday, 'invalid birthday dropped');
  assert.strictEqual(doc.profiles.takagi.status.length, 30, 'status capped');
  assert.strictEqual(doc.profiles.me.birthday, '12-25', 'year stripped');
  assert.strictEqual(doc.anniversaries.length, 2);
  assert.notStrictEqual(doc.anniversaries[0].id, doc.anniversaries[1].id,
    'duplicate anniversary id regenerated');
  assert.deepStrictEqual(doc.stickers, [{ emoji: '🍓', label: '草莓' }]);
  assert.strictEqual(doc.groupAnnounce.length, 120, 'announce capped');
  assert.strictEqual(doc.skin, 'auto', 'invalid skin falls back to auto');
  assert.deepStrictEqual(doc.chatBg, { moli: 'sakura', group: 'night' });
  assert.deepStrictEqual(doc.votes['今晚吃什么|火锅|寿司'],
    { counts: { 火锅: 2 }, mine: '火锅' });
  assert.deepStrictEqual(doc.statusOverrides, { moli: 'busy' });
  assert(!('unknownSection' in doc), 'unknown section dropped');
  assert.deepStrictEqual(normalizePrefs(null).skin, 'auto');
  assert.deepStrictEqual(normalizePrefs('junk').profiles, {});
}

// ---- 2. 迁移合并：服务端优先，本机补空缺 + 列表并集 ----
{
  const server = { profiles: { moli: { pendant: '🌸' } },
    stickers: [{ emoji: '🍓', label: '草莓' }],
    anniversaries: [{ id: 'a1', title: '认识', date: '12-24' }],
    groupAnnounce: '服务端公告', skin: 'christmas',
    chatBg: { moli: 'sky' }, statusOverrides: { moli: 'busy' } };
  const local = { profiles: { moli: { pendant: '🎀', birthday: '01-05',
      groupNick: '小墨' }, xiaolin: { pendant: '🍰' } },
    stickers: [{ emoji: '🍓', label: '草莓' }, { emoji: '🧋', label: '奶茶' }],
    anniversaries: [{ id: 'other-device-id', title: '认识', date: '12-24' },
      { id: 'a2', title: '生日', date: '01-05' }],
    groupAnnounce: '本机旧公告', skin: 'sakura',
    chatBg: { moli: 'mint', group: 'night' },
    statusOverrides: { moli: 'sleep', takagi: 'online' } };
  const merged = mergePrefs(server, local);
  assert.strictEqual(merged.profiles.moli.pendant, '🌸', 'server field wins');
  assert.strictEqual(merged.profiles.moli.birthday, '01-05', 'local fills gap');
  assert.strictEqual(merged.profiles.moli.groupNick, '小墨');
  assert.strictEqual(merged.profiles.xiaolin.pendant, '🍰');
  assert.strictEqual(merged.stickers.length, 2, 'stickers union deduped');
  assert.strictEqual(merged.anniversaries.length, 2,
    'same title+date from another device deduped');
  assert.strictEqual(merged.groupAnnounce, '服务端公告');
  assert.strictEqual(merged.skin, 'christmas');
  assert.deepStrictEqual(merged.chatBg, { moli: 'sky', group: 'night' });
  assert.deepStrictEqual(merged.statusOverrides,
    { moli: 'busy', takagi: 'online' });
  // 空服务端 + 本机旧值 = 本机旧值整份迁上去
  const fresh = mergePrefs({}, local);
  assert.strictEqual(fresh.skin, 'sakura');
  assert.strictEqual(fresh.groupAnnounce, '本机旧公告');
}

// ---- 3. Store：原子写落盘、分区更新不冲别的分区、迁移只一次 ----
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-prefs-'));
  const store = new PrefsStore(dir);
  assert.strictEqual(store.get().revision, 0, 'fresh store revision 0');
  const r1 = store.migrate('device-a', {
    profiles: { moli: { pendant: '🎀', birthday: '01-05' } },
    stickers: [{ emoji: '🍓', label: '草莓' }], skin: 'sakura' });
  assert(r1.migrated && r1.revision === 1);
  // 分区 PUT：只改皮肤，挂件/表情原样
  const r2 = store.update({ skin: 'christmas' });
  assert.strictEqual(r2.revision, 2);
  assert.strictEqual(r2.prefs.profiles.moli.pendant, '🎀');
  assert.strictEqual(r2.prefs.stickers.length, 1);
  // 删掉表情后，同一设备旧缓存再迁移不能复活
  store.update({ stickers: [] });
  const r3 = store.migrate('device-a',
    { stickers: [{ emoji: '🍓', label: '草莓' }] });
  assert.strictEqual(r3.already, true);
  assert.strictEqual(r3.prefs.stickers.length, 0, 'deleted sticker stays gone');
  // 另一台设备首次迁移：独有纪念日并入，服务端皮肤不被冲
  const r4 = store.migrate('device-b', { skin: 'halloween',
    anniversaries: [{ id: 'b1', title: '纪念日', date: '05-20' }] });
  assert.strictEqual(r4.prefs.skin, 'christmas');
  assert.strictEqual(r4.prefs.anniversaries.length, 1);
  // 空更新拒绝
  assert.throws(() => store.update({}), /没有要同步的资料/);
  assert.throws(() => store.update({ nope: 1 }), /没有要同步的资料/);
  // 重开 store：数据与迁移记录都在，.bak 备份存在
  const reopened = new PrefsStore(dir);
  assert.strictEqual(reopened.get().prefs.skin, 'christmas');
  assert.strictEqual(reopened.get().prefs.profiles.moli.birthday, '01-05');
  assert(fs.existsSync(path.join(dir, 'prefs.json.bak')), 'atomic backup kept');
  assert.strictEqual(reopened.migrate('device-a', {}).already, true,
    'migrated device remembered across restart');
  // 损坏文件隔离，不静默覆盖
  fs.writeFileSync(path.join(dir, 'prefs.json'), '{broken');
  const afterCorrupt = new PrefsStore(dir);
  assert.strictEqual(afterCorrupt.get().revision, 0);
  assert(fs.readdirSync(dir).some(f => f.includes('.corrupt-')),
    'corrupt prefs quarantined');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---- 4. 前端接线：读写走接口、迁移旧值、dirty 补推（静态断言）----
{
  const app = read('public/app.js');
  for (const needle of ['/api/prefs', '/api/prefs/migrate',
    'sakura-prefs-migrated', 'sakura-prefs-dirty', 'changedSections',
    'loadPrefs', 'syncPrefs', 'refreshPrefs', 'deviceId'])
    assert(app.includes(needle), 'app.js wires ' + needle);
  // 状态覆盖与资料保存都经 wxSave 同步，不再直写本机键
  assert(!app.includes("safeStore.set('sakura-status', JSON.stringify(statusOverrides));\n    renderMainStatus"),
    'status override no longer local-only');
  const srv = read('server.js');
  for (const needle of ["p === '/api/prefs'", "'/api/prefs/migrate'",
    'PrefsStore'])
    assert(srv.includes(needle), 'server.js wires ' + needle);
}

// ---- 5. 真服务器：未登录 401、登录后迁移/分区 PUT/跨设备读回 ----
(async () => {
  const PORT = 18793;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-prefs-srv-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    BARK_KEY: '', NOTIFY_POLL_MS: '0', SISTERS_MUSE_TIMEOUT_MS: '1000',
    CODEX_BIN: '/nonexistent-codex-bin', DEEPSEEK_API_KEY: '',
    SISTERS_PASSWORD: 'test-password-123',
    SISTERS_SECRET: 'test-secret-0123456789abcdef' };
  const srv = spawn('node', ['server.js'], { cwd: root, env });
  let out = '';
  srv.stdout.on('data', d => out += d);
  srv.stderr.on('data', d => out += d);
  const base = `http://127.0.0.1:${PORT}`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await sleep(100);
    assert(out.includes('listening'), 'server did not start: ' + out);
    // 未登录：读/写/迁移全 401
    assert.strictEqual((await fetch(base + '/api/prefs')).status, 401);
    assert.strictEqual((await fetch(base + '/api/prefs',
      { method: 'PUT', body: '{}' })).status, 401);
    assert.strictEqual((await fetch(base + '/api/prefs/migrate',
      { method: 'POST', body: '{}' })).status, 401);
    const login = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }) });
    assert.strictEqual(login.status, 200);
    const auth = { cookie: login.headers.get('set-cookie').split(';')[0],
      'content-type': 'application/json' };
    const call = async (method, p, body) => {
      const res = await fetch(base + p, { method, headers: auth,
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };
    // 新服务端：revision 0
    let r = await call('GET', '/api/prefs');
    assert.strictEqual(r.json.revision, 0);
    // 设备 A 本机旧值迁移
    r = await call('POST', '/api/prefs/migrate', { deviceId: 'phone-a',
      prefs: { profiles: { moli: { status: '🌸 在忙', pendant: '🎀',
          birthday: '01-05', groupNick: '小墨' } },
        groupAnnounce: '今晚一起看电影',
        anniversaries: [{ id: 'a1', title: '认识', date: '12-24' }],
        stickers: [{ emoji: '🍓', label: '草莓' }],
        skin: 'sakura', chatBg: { group: 'night' },
        statusOverrides: { moli: 'busy' } } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.prefs.profiles.moli.groupNick, '小墨');
    // 设备 B 读回同一份（跨设备）
    r = await call('GET', '/api/prefs');
    assert.strictEqual(r.json.prefs.groupAnnounce, '今晚一起看电影');
    assert.strictEqual(r.json.prefs.chatBg.group, 'night');
    assert.strictEqual(r.json.prefs.statusOverrides.moli, 'busy');
    // 设备 B 分区改皮肤，不冲公告/挂件
    r = await call('PUT', '/api/prefs', { skin: 'christmas' });
    assert.strictEqual(r.json.prefs.skin, 'christmas');
    assert.strictEqual(r.json.prefs.profiles.moli.pendant, '🎀');
    assert.strictEqual(r.json.prefs.groupAnnounce, '今晚一起看电影');
    // 落盘文件在 data 目录
    const onDisk = JSON.parse(fs.readFileSync(
      path.join(dataDir, 'prefs.json'), 'utf8'));
    assert.strictEqual(onDisk.prefs.skin, 'christmas');
    assert(onDisk.revision >= 2);
    console.log('prefs-sync ok');
  } finally {
    srv.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
