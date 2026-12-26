// Sakura batch regression （墨璃）: rename, slim header, splash, core chat
// （拍一拍/撤回/引用/语音转文字/红包/转账/位置/状态/置顶/免打扰/未读/按人搜索）
// + raw-error收口 (502 retry + cache fallback + friendly, moments too).
// 溟月负责此项、凌霜后续审查 — task seed asserted below.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('public/index.html');
const app = read('public/app.js');
const css = read('public/style.css');
const sw = read('public/sw.js');
const srv = read('server.js');
const manifest = JSON.parse(read('public/manifest.webmanifest'));
const S = require('../public/sakura');

// 1. Rename Sakura, 樱璃小筑 subtitle; repo/package name untouched
assert(html.includes('<title>Sakura · 樱璃小筑</title>'), 'title Sakura');
assert(html.includes('content="Sakura"'), 'apple title Sakura');
assert(html.includes('<h1>Sakura</h1>') && html.includes('樱 璃 小 筑'), 'login brand+subtitle');
assert(manifest.name === 'Sakura · 樱璃小筑' && manifest.short_name === 'Sakura', 'manifest Sakura');
assert(sw.includes("data.title || 'Sakura'"), 'push default title Sakura');
assert(read('lib/notify.js').includes("group: 'Sakura'"), 'bark group Sakura');
assert(app.includes('Sakura · 樱璃小筑</span>'), 'moments place Sakura');
assert(srv.includes("'Sakura通知测试'") && srv.includes('打开Sakura查看'), 'server notify Sakura');
assert(JSON.parse(read('package.json')).name === 'sisters-web', 'repo/package name unchanged');
assert(S.BRAND.name === 'Sakura' && S.BRAND.subtitle === '樱璃小筑');

// 2. Slim header: no search/export/distill buttons, no subtitle/desc,
// mode small capsule, distill/search/export in chat menu
for (const id of ['head-search', 'head-export', 'distill-btn', 'main-subtitle'])
  assert(!html.includes(`id="${id}"`), `header slim: no ${id}`);
assert(html.includes('mode-capsule') && css.includes('.mode-capsule'), 'mode capsule');
assert(html.includes('id="main-status"') && html.includes('id="chat-menu"'), 'status pill + menu');
for (const id of ['menu-search', 'menu-export', 'menu-distill', 'menu-pin', 'menu-mute', 'menu-clear'])
  assert(app.includes(`id="${id}"`) || app.includes(`'${id}'`), `chat menu has ${id}`);
assert(!app.includes("$('main-subtitle')"), 'no subtitle wiring');
assert(app.includes("presenceFor(id).label"), 'side shows status not intro');

// 3. Splash: five sisters images+names+slogan while loading
for (const [id, name] of [['takagi', 'Takagi'], ['moli', '墨璃'], ['xiaolin', '小凛'],
  ['lingshuang', '凌霜'], ['mingyue', '溟月']]) {
  assert(html.includes(`/avatars/${id}.jpg`) && html.includes(`<figcaption>${name}</figcaption>`),
    `splash ${name}`);
  assert(sw.includes(`/avatars/${id}.jpg`), `sw caches ${id} avatar`);
}
assert(html.includes('splash-brand') && html.includes('五姐妹都在家等你') &&
  html.includes('正在打开Sakura'), 'splash brand/slogan/loading');
assert(css.includes('.splash-sister img'), 'splash css');

// 4. Core chat helpers (pure)
assert.strictEqual(S.parseCard(S.pokeText('墨璃')).kind, 'poke');
assert.deepStrictEqual(S.parseCard(S.redPacketText({ amount: 5.2, note: '恭喜发财' })),
  { kind: 'redpacket', amount: '5.20', note: '恭喜发财', mention: '' });
assert.strictEqual(S.parseCard(S.transferText({ amount: 13.14, targetName: '小凛' })).target, '小凛');
assert.strictEqual(S.parseCard(S.locationText({ place: 'Sakura · 樱璃小筑' })).place, 'Sakura · 樱璃小筑');
assert.strictEqual(S.parseCard('普通消息'), null);
assert(!S.redPacketText({}).includes('假') && !S.transferText({}).includes('假'),
  'fake money labelled');
assert(S.canRecall(Date.now() - 60e3) && !S.canRecall(Date.now() - 3 * 60e3), 'recall 2min window');
assert.strictEqual(S.quoteText({ name: '墨璃', text: '你好 @Takagi' }),
  '引用 墨璃：「你好 @\u200bTakagi」', 'quote named + @ neutralised');
assert.strictEqual(S.presenceStatus({ ready: true, hour: 12 }).label, '在线');
assert.strictEqual(S.presenceStatus({ ready: true, busy: true, hour: 12 }).label, '忙');
assert.strictEqual(S.presenceStatus({ ready: true, hour: 23 }).label, '睡了');
assert.strictEqual(S.presenceStatus({ override: 'sleep', ready: true, hour: 12 }).label, '睡了');
assert.deepStrictEqual(S.sortChats([{ id: 'a' }, { id: 'b' }], new Set(['b'])).map(x => x.id),
  ['b', 'a'], 'pinned first');
assert.strictEqual(S.badgeFor(3, false).label, '3', 'unread red count');
assert(S.badgeFor(3, true).dot && !S.badgeFor(3, true).label, 'muted grey dot, no red count');
assert.strictEqual(S.badgeFor(12, false).label, '9+');
assert.deepStrictEqual(
  S.searchByPerson([{ sisterId: 'moli' }, { sisterId: 'takagi' }], 'moli').length, 1,
  'search by person');
assert(S.VOICE_TRANSCRIPT_NOTICE.includes('Fish 通道'), 'ASR channel stated');
// wiring
for (const fn of ['pokeSister', 'openMoneyCard', 'openLocationCard', 'openVoiceToText',
  'openPlusMenu', 'renderQuoteBar', 'act-recall', 'sakura-pinned-chats',
  'sakura-muted-chats', 'sakura-status', 'voice-menu-text', 'chatBadge'])
  assert(app.includes(fn), `app wires ${fn}`);
assert(app.includes("searchByPerson(data.results, searchSister)"), 'search filter guard');
assert(html.includes('id="quote-bar"'), 'quote bar');
assert(!/(^|[^\w.])(confirm|alert|prompt)\s*\(/m.test(app), 'own modal only, no native dialogs');

// 5. Raw errors never reach 老公； 502 retry + cache fallback + friendly
for (const raw of ['HTTP 502', 'Bad Gateway', 'Failed to fetch', 'ENOENT /home/x',
  'TypeError: Cannot read properties of undefined', '<html>502</html>']) {
  const out = S.friendlyError({ message: raw, status: raw.includes('502') ? 502 : 0 });
  assert(!/HTTP|502|Gateway|ENOENT|TypeError|<html|Failed/.test(out), `friendly: ${raw} -> ${out}`);
}
assert(S.friendlyError({ status: 502 }).includes('自动重试'), '502 says auto-retry');
assert.strictEqual(S.friendlyError({ message: '密码不对，再检查一下' }), '密码不对，再检查一下',
  'safe Chinese kept');
assert(S.isTransientError({ status: 502 }) && !S.isTransientError({ status: 400 }));
assert(app.includes("method === 'GET' ? 5 : 1"), 'GET retries through deploy window');
assert(!/\+ (e|err)\.message/.test(app), 'no raw e.message surfaces');
assert(!app.includes("'HTTP ' +"), 'no raw HTTP status construction');
assert(app.includes('sakura-moments-') && app.includes('momentsRetryTimer'),
  'moments cache + auto retry');
assert(app.includes('动态刷新没成功，先看缓存'), 'moments cache fallback message');
assert(!app.includes('加载动态失败：'), 'no raw moments failure');
assert(srv.includes('sakuraLib.friendlyError'), 'server publicError friendly');
assert(html.includes('/sakura.js') && sw.includes('/sakura.js') &&
  srv.includes("'sakura.js'"), 'sakura.js in shell/build/sw');
// task card seed: 溟月 responsible, 凌霜 reviews
assert(srv.includes("assignee: 'mingyue'") && srv.includes('凌霜后续审查') &&
  srv.includes('sakura-friendly-errors-20261226'), 'task seed mingyue/lingshuang');

// 6. 派活进度落单聊 (external + Muse sisters), Mingyue seed bubbles
const { DispatchProgressStore, formatProgress } = require('../lib/dispatch-progress');
const os = require('os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-dispatch-'));
const store = new DispatchProgressStore(dir);
const r1 = store.append('mingyue', { stage: 'received', title: '502收口', key: 'k1' });
assert(!r1.duplicate && r1.message.text.includes('派活进度 · 收到任务'));
assert(store.append('mingyue', { stage: 'received', title: '502收口', key: 'k1' }).duplicate,
  'seed idempotent, no duplicate bubble');
store.append('moli', { stage: 'working', title: '修顶部', key: 'k2' });
store.append('moli', { stage: 'done', title: '修顶部', detail: '回执', key: 'k3' });
const merged = store.mergeInto('moli', [{ role: 'user', text: 'hi', ts: 1, id: 'u1' }]);
assert(merged.length === 3 && merged[1].text.includes('正在修') &&
  merged[2].text.includes('完成回执'), 'progress merges into single-chat history');
assert(formatProgress({ stage: 'blocked', title: 'x' }).includes('卡住了'));
store.clear('moli'); assert.strictEqual(store.list('moli').length, 0, 'clear chat clears progress');
fs.rmSync(dir, { recursive: true, force: true });
assert(srv.includes('dispatchProgress.mergeInto(id, messages)'), 'history merges progress');
assert(srv.includes("recordDispatchProgress(task, 'received'") &&
  srv.includes("'seed-working'"), 'mingyue received+working seed bubbles');
assert(srv.includes("p === '/api/dispatch-progress'"), 'dispatch progress endpoint');
assert(app.includes('dispatch-progress') && css.includes('.msg.dispatch-progress'),
  'progress bubble styled');

// 7. Moments 代发全链路：老公+五姐妹各身份 发帖/点赞/评论/删除 + 幂等重试
{
  const { MomentsStore, AUTHORS } = require('../lib/moments');
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-moments-'));
  const ms = new MomentsStore(dir2);
  assert.deepStrictEqual(AUTHORS, ['me', 'takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue']);
  for (const author of AUTHORS) {
    const key = 'post-' + author;
    const { post, duplicate } = ms.create({ author, text: author + ' 的动态', clientKey: key });
    assert(!duplicate && post.author === author, `post as ${author}`);
    // 502 retry with same key: same post, no duplicate
    const again = ms.create({ author, text: author + ' 的动态', clientKey: key });
    assert(again.duplicate && again.post.id === post.id, `idempotent post ${author}`);
    assert(ms.list({ viewer: 'me', author }).some(p => p.id === post.id),
      `visible on ${author} homepage`);
    // like set idempotent (retry does not flip back), then unset
    ms.setLike(post.id, author, true); ms.setLike(post.id, author, true);
    assert.deepStrictEqual(ms.get(post.id).likes, [author], `like ${author}`);
    ms.setLike(post.id, author, false);
    assert.deepStrictEqual(ms.get(post.id).likes, [], `unlike ${author}`);
    // comment idempotent
    const c1 = ms.addComment(post.id, { author, text: '评论', clientKey: 'c-' + author });
    const c2 = ms.addComment(post.id, { author, text: '评论', clientKey: 'c-' + author });
    assert(c2.duplicate && ms.get(post.id).comments.length === 1, `comment ${author}`);
    assert(ms.deleteComment(post.id, c1.comment.id), `delete comment ${author}`);
    assert(ms.deletePost(post.id) && !ms.get(post.id), `delete post ${author}`);
  }
  // data really persisted
  const ms2 = new MomentsStore(dir2);
  assert.strictEqual(ms2.posts.length, 0, 'deletes persisted to data file');
  fs.rmSync(dir2, { recursive: true, force: true });
  // wiring: identity defaults to profile （主页代发）, selector, receipt
  assert(app.includes("momentIdentity = momentsFilter || 'me'"), 'identity = profile');
  assert(!app.includes('wx-identity-seg'), 'no identity switch strip'); assert(app.includes('wx-compose-head'), 'compose own page head');
  assert(app.includes('已以${authorName}的身份发到朋友圈'), 'receipt names author');
  assert(app.includes('idempotencyKey') && srv.includes('findByClientKey'),
    'post idempotency client+server');
  assert(!app.includes("const author = momentCommentAuthor;"), 'author no longer fixed to me');
}

// 8. 溟月审查回归（提交A）：emoji 正则 / 单聊拍一拍关弹窗 / 群聊 @ 前缀
//    / 朋友圈幂等映射与 setLike 路由 / test 挂载 / CSS 类齐全 / 已删元素无残引用
{
  // 1) 派活进度 emoji：📋🛠✅⚠️ 四个阶段首行都要认（u 旗标+交替）
  const { formatProgress, STAGES } = require('../lib/dispatch-progress');
  for (const stage of Object.keys(STAGES))
    assert(S.isDispatchProgress(formatProgress({ stage, title: 'x' })),
      `dispatch emoji ${stage} ${STAGES[stage].icon}`);
  assert(S.DISPATCH_PROGRESS_RE.flags.includes('u'), 'dispatch regex has u flag');
  assert(!S.isDispatchProgress('📋 任务卡：不是派活进度'), 'task card not progress');
  assert(!S.isDispatchProgress('普通消息'), 'plain text not progress');
  assert(app.includes('SakuraChat.isDispatchProgress(text)'), 'app uses helper');
  assert(!app.includes('/^[📋🛠✅⚠️]'), 'broken char-class regex gone');
  // 2) 单聊拍一拍（菜单/＋号入口）发送前 closeModal，弹窗不残留
  const pokeFn = app.slice(app.indexOf('async function pokeSister'),
    app.indexOf('function openMoneyCard'));
  assert(pokeFn.includes('closeModal(); // 单聊'), 'single poke closes modal');
  assert(pokeFn.indexOf('closeModal()') < pokeFn.lastIndexOf('await send'),
    'closeModal before send');
  // 3) 群聊拍一拍带前导 @名字 也能认卡；普通 @ 消息不误认
  const gp = S.parseCard('@墨璃 ' + S.pokeText('墨璃'));
  assert(gp.kind === 'poke' && gp.target === '墨璃' && gp.mention === '墨璃',
    'group poke with @prefix');
  assert.strictEqual(S.parseCard('@Takagi ' +
    S.redPacketText({ amount: 1, note: 'hi' })).mention, 'Takagi');
  assert.strictEqual(S.parseCard('@墨璃 你好'), null, 'plain @mention not a card');
  assert.strictEqual(S.parseCard('你好 @墨璃 ' + S.pokeText('墨璃')), null,
    'card marker must lead (after optional @)');
  // 4) 朋友圈幂等键映射 idempotencyKey -> clientKey（发帖+查找）
  assert(srv.includes('clientKey: body.idempotencyKey'), 'idempotencyKey->clientKey');
  assert(srv.includes('moments.findByClientKey(String(body.idempotencyKey)'),
    'retry lookup by idempotencyKey');
  assert(app.includes('idempotencyKey') && app.includes('retries: 3'),
    'client sends idempotencyKey with retry');
  // like 路由只调 setLike（幂等），不调 toggleLike
  const likeRoute = srv.slice(srv.indexOf('momentLikeM'),
    srv.indexOf('momentCommentM'));
  assert(likeRoute.includes('moments.setLike('), 'like route setLike');
  assert(!likeRoute.includes('toggleLike'), 'like route never toggle');
  assert(app.includes('liked }') || app.includes('{ author: momentIdentity, liked }'),
    'client sends explicit liked boolean');
  // test 文件存在且挂在 npm test 里
  assert(fs.existsSync(path.join(root, 'test/sakura-batch.test.js')), 'test file exists');
  assert(JSON.parse(read('package.json')).scripts.test
    .includes('node test/sakura-batch.test.js'), 'test wired into npm test');
  // CSS 类齐全：app/index 用到的 wx-*/派活/状态/开屏类在 style.css 都有定义
  const used = new Set((app + html)
    .match(/\b(?:wx-[a-z-]+|dispatch-progress|mode-capsule|status-pill|quote-bar|splash-[a-z]+)\b/g) || []);
  for (const cls of used)
    assert(new RegExp('\\.' + cls + '(?![a-z0-9-])').test(css), `CSS defines .${cls}`);
  // 已删元素无残引用（html/app/css/server 都不许再出现）
  for (const dead of ['head-search', 'head-export', 'distill-btn', 'main-subtitle'])
    for (const [name, src] of [['html', html], ['app', app], ['css', css], ['srv', srv]])
      assert(!src.includes(dead), `deleted ${dead} residue in ${name}`);
}

console.log('sakura-batch.test.js OK');
