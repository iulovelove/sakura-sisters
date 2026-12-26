// 微信照搬大包+第二批回归（墨璃）：朋友圈楼中楼/提醒红点自测、点头像资料、
// 聊天详情三点、＋号面板、底部通讯录、表情包收藏/状态签名/挂件/节日皮肤/
// 生日提醒/纪念日倒数/共同相册/群公告/群昵称/接龙/投票。手机网页同一套代码。
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('public/index.html');
const app = read('public/app.js');
const css = read('public/style.css');
const srv = read('server.js');
const S = require('../public/sakura');

// ---- 1. 朋友圈自测：六身份发帖/点赞/评论/楼中楼/提醒/删除/幂等 ----
{
  const { MomentsStore, AUTHORS } = require('../lib/moments');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-wx-'));
  const ms = new MomentsStore(dir);
  const t0 = Date.now() - 1000;
  // 姐妹发动态 -> 老公收到 post 提醒
  const { post } = ms.create({ author: 'moli', text: '墨璃的动态', clientKey: 'wx-1' });
  assert(ms.create({ author: 'moli', text: '墨璃的动态', clientKey: 'wx-1' }).duplicate,
    'post idempotent');
  let notes = ms.notifications('me', t0);
  assert(notes.some(n => n.type === 'post' && n.author === 'moli'), 'notify new post');
  // 老公发动态，姐妹点赞+评论 -> like/comment 提醒
  const mine = ms.create({ author: 'me', text: '老公的动态', clientKey: 'wx-2' }).post;
  ms.setLike(mine.id, 'takagi', true); ms.setLike(mine.id, 'takagi', true);
  assert.deepStrictEqual(ms.get(mine.id).likes, ['takagi'], 'like idempotent set');
  assert(ms.get(mine.id).likesAt.takagi, 'likesAt recorded');
  const c1 = ms.addComment(mine.id, { author: 'xiaolin', text: '好看', clientKey: 'wx-c1' });
  assert(ms.addComment(mine.id, { author: 'xiaolin', text: '好看', clientKey: 'wx-c1' }).duplicate,
    'comment idempotent');
  // 楼中楼：老公回复小凛，小凛再回复老公
  const r1 = ms.addComment(mine.id, { author: 'me', text: '谢谢小凛',
    replyToId: c1.comment.id, clientKey: 'wx-r1' });
  assert(r1.comment.replyToId === c1.comment.id &&
    r1.comment.replyToAuthor === 'xiaolin', 'reply-to stored with author snapshot');
  const r2 = ms.addComment(mine.id, { author: 'xiaolin', text: '不客气老公',
    replyToId: r1.comment.id, clientKey: 'wx-r2' });
  assert(r2.comment.replyToAuthor === 'me', 'nested reply author');
  // 回复不存在的评论 -> 降级普通评论，不丢
  const orphan = ms.addComment(mine.id, { author: 'mingyue', text: '路过',
    replyToId: 'no-such-id', clientKey: 'wx-r3' });
  assert(!orphan.comment.replyToId, 'orphan reply degrades to comment');
  notes = ms.notifications('me', t0);
  const types = notes.map(n => n.type);
  for (const t of ['post', 'like', 'comment', 'reply'])
    assert(types.includes(t), 'notify type ' + t);
  assert(notes.find(n => n.type === 'reply').text.includes('回复了你'), 'reply notify text');
  assert(!notes.some(n => n.author === 'me'), 'own actions never notify self');
  // since 过滤：看过之后红点清零
  assert.strictEqual(ms.notifications('me', Date.now() + 1000).length, 0, 'seen clears dot');
  // 删父评论：楼中楼回复保留且仍显示回复谁
  assert(ms.deleteComment(mine.id, c1.comment.id), 'delete parent comment');
  const kept = ms.get(mine.id).comments.find(c => c.id === r1.comment.id);
  assert(kept && kept.replyToAuthor === 'xiaolin', 'reply survives parent delete');
  // 取消点赞后提醒消失
  ms.setLike(mine.id, 'takagi', false);
  assert(!ms.notifications('me', t0).some(n => n.type === 'like'), 'unlike clears notify');
  // 持久化：重开 store 数据还在（含 replyTo/likesAt）
  ms.setLike(mine.id, 'lingshuang', true);
  const ms2 = new MomentsStore(dir);
  assert(ms2.get(mine.id).comments.some(c => c.replyToAuthor === 'me'),
    'reply persisted');
  assert(ms2.get(mine.id).likesAt.lingshuang, 'likesAt persisted');
  assert(ms2.deletePost(post.id) && ms2.deletePost(mine.id), 'delete posts');
  assert.strictEqual(new MomentsStore(dir).posts.length, 0, 'deletes persisted');
  for (const a of AUTHORS) assert(a, 'author ' + a);
  fs.rmSync(dir, { recursive: true, force: true });
  // 纯函数口径与服务端一致
  const pure = S.momentsNotify([{ id: 'p1', author: 'me', text: 'x',
    createdAt: new Date(t0).toISOString(), likes: ['moli'],
    likesAt: { moli: new Date().toISOString() },
    comments: [{ id: 'c9', author: 'moli', text: 'hi',
      createdAt: new Date().toISOString() }] }], 'me', t0);
  assert.deepStrictEqual(pure.map(n => n.type).sort(), ['comment', 'like'],
    'pure momentsNotify mirror');
  // 接线：提醒入口+红点、楼中楼 UI、服务端路由
  assert(srv.includes("p === '/api/moments/notifications'"), 'notifications route');
  for (const fn of ['openMomentsNotify', 'refreshMomentsNotify', 'paintMomentsDots',
    'moment-notify-dot', 'rail-moments-dot', 'head-moments-dot', 'more-moments-dot',
    'sakura-moments-seen', 'data-reply', 'replyToId', 'wx-reply-hint', '回复'])
    assert(app.includes(fn), 'moments wiring ' + fn);
  assert(html.includes('id="rail-moments-dot"') && html.includes('id="head-moments-dot"'),
    'red dots in rail+head');
  // 红点归属（老公 2026-12-26）: 他的未读通知数字不挂姐妹单聊顶部；
  // 单聊顶部只小红点不带数字（她的新动态），数字只在他的入口。
  assert(app.includes('momentsNewPostBy[view]') && app.includes("head.textContent = ''"),
    'head dot is numberless per-sister new-post dot');
  assert(!app.includes("for (const id of ['rail-moments-dot', 'head-moments-dot'])"),
    'user notify count no longer painted on sister header');
  assert(app.includes('members-moments-dot') && app.includes('我的朋友圈'),
    'user notify count on members page my-moments row');
}

// ---- 2. 纯函数：表情包/接龙/投票卡、倒数、节日皮肤 ----
assert.strictEqual(S.parseCard(S.stickerText({ emoji: '🍓', label: '草莓' })).kind, 'sticker');
assert.strictEqual(S.parseCard('@墨璃 ' + S.stickerText({ emoji: '🍓', label: '草莓' })).mention, '墨璃');
assert.strictEqual(S.parseCard(S.chainText({ title: '奶茶报名' })).title, '奶茶报名');
assert.deepStrictEqual(S.parseCard(S.voteText({ question: '吃啥', options: ['火锅', '寿司'] })).options,
  ['火锅', '寿司']);
assert.deepStrictEqual(S.parseCard(S.voteText({ question: '行不行', options: [] })).options,
  ['同意', '不同意'], 'vote defaults two options');
assert.strictEqual(S.daysUntilYearly(12, 25, new Date(2026, 11, 25)), 0, 'birthday today');
assert.strictEqual(S.daysUntilYearly(12, 25, new Date(2026, 11, 26)), 364, 'birthday next year');
assert.strictEqual(S.daysUntilYearly(1, 1, new Date(2026, 11, 31)), 1, 'tomorrow');
assert.strictEqual(S.daysUntilYearly(13, 1), null, 'bad month');
assert.deepStrictEqual(S.parseMonthDay('2026-12-24'), { month: 12, day: 24 });
assert.strictEqual(S.parseMonthDay('随便'), null);
assert(S.countdownLabel(0).includes('今天') && S.countdownLabel(5).includes('5'));
assert.strictEqual(S.festivalFor(new Date(2026, 11, 25)).key, 'christmas');
assert.strictEqual(S.festivalFor(new Date(2026, 1, 17)).label, '春节');
assert.strictEqual(S.festivalFor(new Date(2026, 8, 25)).label, '中秋');
assert.strictEqual(S.festivalFor(new Date(2026, 6, 1)), null, 'plain day no festival');
assert(S.SKINS.length >= 6 && S.CHAT_BGS.length >= 5 && S.PENDANTS.includes('🌸'));

// ---- 3. 聊天点头像 -> 个人信息 -> 朋友圈 ----
for (const fn of ['openProfile', 'profile-moments', 'profile-msg', 'profile-poke-edit',
  'openMoments(id)', 'bindAvatarTap(av, who, name)', 'dblclick',
  'profile-back', 'profile-msg-row', 'pickMyAvatar', 'moment-cover-av',
  'skin-close', 'box.replaceChildren()'])
  assert(app.includes(fn), 'acceptance fix wiring ' + fn);
for (const fn of ['openProfile(view)'])
  assert(app.includes(fn), 'profile wiring ' + fn);
assert(html.includes('title="看个人信息"'), 'header avatar = profile');
assert(!app.includes("av.title = '拍一拍' + name"), 'bubble avatar no longer poke-only');

// ---- 4. 三点聊天详情 + ＋号面板（无投诉）----
for (const label of ['聊天详情', '查找聊天内容', '置顶聊天', '设置当前聊天背景',
  '清空聊天记录', 'menu-bg', 'openChatBg', 'applyChatBg', 'sakura-wechat-v1'])
  assert(app.includes(label), 'chat detail ' + label);
assert(!app.includes('>投诉') && !app.includes('menu-complaint') && !html.includes('投诉'), 'no complaint entry');
assert(app.includes('openSearch(isGroup ? \'all\' : view)'), 'search scoped to chat');
for (const id of ['plus-photo', 'plus-camera', 'plus-location', 'plus-file',
  'plus-sticker', 'plus-chain', 'plus-vote'])
  assert(app.includes(`id="${id}"`), 'plus panel ' + id);
for (const label of ['照片', '拍摄', '位置', '文件'])
  assert(app.includes('>' + label + '</button>'), 'plus label ' + label);
assert(app.includes("capture: 'environment'"), 'camera capture on phone');

// ---- 5. 底部通讯录五人 + 资料页 ----
assert(html.includes('id="tab-contacts"') && html.includes('id="rail-contacts"'),
  'contacts bottom + rail parity');
assert(html.includes('id="more-contacts"'), 'contacts in more sheet');
for (const fn of ['openContacts', 'data-contact', 'contacts-list', '发消息',
  'profile-thumbs', '朋友圈'])
  assert(app.includes(fn), 'contacts wiring ' + fn);
assert(app.includes('SISTERS.map(s => {') && app.includes('contact-row'),
  'contacts five sisters rows');

// ---- 6. 第二批：表情收藏/状态签名/挂件/皮肤/生日/纪念日/相册/群公告/群昵称/接龙/投票 ----
for (const fn of ['openStickers', 'collectSticker', 'sticker-collect', 'DEFAULT_STICKERS',
  'openProfileEdit', 'pf-status', 'pf-sign', 'pendant-chip', 'data-pendant',
  'avatar-pendant', 'pendantOf', 'openSkinPicker', 'applySkin', 'data-skin',
  'checkBirthdayReminders', 'birthdaySoon', '生日提醒', 'openAnniversaries',
  '纪念日倒数', 'openAlbum', '共同相册', 'album-grid', 'openGroupDetail',
  '群公告', 'group-announce', 'renderGroupAnnounce', 'groupNickOf', '群昵称',
  'displayName', 'openChainCreate', 'openChainJoin', 'openVoteCreate', 'openVoteCast'])
  assert(app.includes(fn) || html.includes(fn), 'batch2 wiring ' + fn);
assert(html.includes('id="group-announce"') && html.includes('id="more-album"') &&
  html.includes('id="more-anniv"') && html.includes('id="more-skin"'),
  'batch2 entries in html');
assert(app.includes("'/api/moments/profiles/' + encodeURIComponent(id)"),
  'signature syncs to moments profile');
assert(app.includes("api('/api/moments' + q)"), 'album from moments images');
// 自有 modal/下拉：无原生对话框、无原生 select
assert(!/(^|[^\w.])(confirm|alert|prompt)\s*\(/m.test(app), 'own modal only');
assert(!app.includes('<select'), 'no native select dropdown');
// 原始报错不外抛（新代码同样守规矩）
assert(!/\+ (e|err)\.message/.test(app), 'no raw e.message');
assert(app.includes("toast('提醒加载失败：' + friendlyError(e))"), 'notify friendly error');
assert(app.includes('相册加载失败'), 'album friendly error');
// CSS 齐全：新类都有定义，皮肤有 data-skin 规则
for (const cls of ['wx-dot', 'wx-reply-hint', 'wx-reply-to', 'notify-row', 'plus-grid',
  'plus-cell', 'sticker-grid', 'sticker-cell', 'avatar-pendant', 'profile-head',
  'profile-thumbs', 'contacts-list', 'contact-row', 'album-grid', 'anniv-row',
  'bg-grid', 'bg-cell', 'group-announce', 'chip-row'])
  assert(new RegExp('\\.' + cls + '(?![a-z0-9-])').test(css), 'CSS .' + cls);
for (const skin of ['sakura', 'spring', 'christmas', 'midautumn', 'halloween'])
  assert(css.includes(`body[data-skin="${skin}"]`), 'skin css ' + skin);
// test 挂载
assert(JSON.parse(read('package.json')).scripts.test
  .includes('node test/wechat-batch.test.js'), 'test wired into npm test');

console.log('wechat-batch.test.js OK');

// 验收修复：资料页无相册/编辑资料/关闭按钮；toast 不挡点击
assert(!app.includes('id="profile-album"') && !app.includes('id="profile-edit"'),
  'profile page no album/edit buttons');
assert(css.includes('.toasts,.toast{pointer-events:none}'), 'toast never blocks');
assert(css.includes('.modal:has(.profile-page)'), 'profile fullscreen');
assert.strictEqual(S.pokeText('墨璃', '的小脑袋'), '[Sakura拍一拍] 老公拍了拍墨璃的小脑袋');
assert.strictEqual(S.parseCard(S.pokeText('墨璃', '的小脑袋')).kind, 'poke');
