// UI slimming + moments mockup redesign regression （墨璃）
// Rail + mobile tab bar keep only 成员/群聊/通讯录/更多 visible (tab bar
// was 8 entries: 5 sisters + 群聊 + 通讯录 + 更多, too crowded narrow);
// the five sisters collapse into the 成员 picker sheet, everything else
// （朋友圈 included) lives in the grouped more sheet.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

// visible rail entries: members, group, contacts, more
for (const id of ['rail-members', 'rail-group', 'rail-contacts', 'rail-more']) {
  assert(html.includes(`id="${id}"`), `rail keeps ${id}`);
  assert(!html.includes(`rail-hidden" id="${id}"`), `${id} stays visible`);
}
// secondary rail buttons hidden but present for handler reuse
for (const id of ['rail-moments', 'rail-search', 'rail-status', 'rail-favorites',
  'rail-scheduled', 'rail-broadcast', 'rail-shared', 'rail-tts', 'rail-theme',
  'rail-settings']) {
  assert(html.includes(`rail-hidden" id="${id}"`), `${id} hidden from rail`);
}
assert(/\.rail-hidden\{display:none!important\}/.test(css), 'rail-hidden css');

// grouped more sheet: 常用 / 小筑 / 偏好， every feature reachable
for (const g of ['常用', 'Sakura', '偏好']) {
  assert(html.includes(`<div class="more-group">${g}</div>`), `more group ${g}`);
}
for (const m of ['rail-moments', 'rail-search', 'rail-broadcast', 'rail-status',
  'rail-shared', 'rail-tts', 'rail-theme', 'rail-settings']) {
  assert(html.includes(`data-more="${m}"`), `more reaches ${m}`);
}
for (const id of ['more-favorites', 'more-scheduled', 'more-prompts']) {
  assert(html.includes(`id="${id}"`), `more reaches ${id}`);
}
// desktop popover + mobile sheet share the same more-sheet
assert(/@media\(min-width:769px\)\{[\s\S]*?\.more-sheet,\.members-sheet\{/.test(css), 'desktop more/members popover');
assert(app.includes("$('rail-more')?.addEventListener('click'"), 'rail-more toggles sheet');

// mobile tab bar: exactly 4 core tabs, in order, contacts retained;
// no per-sister tabs anywhere (rail or tab bar)
const tabbar = html.slice(html.indexOf('id="tabbar"'), html.indexOf('id="members-sheet"'));
assert.deepStrictEqual(
  [...tabbar.matchAll(/class="tab-btn" id="(tab-[a-z]+)"/g)].map(m => m[1]),
  ['tab-members', 'tab-group', 'tab-contacts', 'tab-more'], 'tab bar 4 core tabs');
assert(!html.includes('tab-sisters') && !html.includes('rail-sisters'),
  'per-sister nav containers gone');
assert(!app.includes('data-tab-sister') && !app.includes('data-sister='),
  'per-sister nav buttons gone');
// 成员 picker sheet: shared by rail + tab bar, rows enter single chats,
// summed badge + current-member avatar on the collapsed entry
assert(html.includes('id="members-sheet"') && html.includes('id="members-list"'),
  'members sheet present');
assert(app.includes('function renderMembersSheet()') &&
  app.includes('data-member="${s.id}"') &&
  app.includes('selectView(b.dataset.member)'), 'member rows enter single chat');
// 老公 2026-12-26 纠正: 成员 = 微信式会话列表页（每人一行点进单聊），
// 不是选择器弹窗，也不直接跳上次成员；两端都进同一页。
assert(app.includes("$('tab-members').onclick = openMembersPage") &&
  app.includes("$('rail-members')?.addEventListener('click', openMembersPage)"),
  'members opens chat list page both ends');
assert(app.includes('function openMembersPage()') &&
  app.includes('data-chat-member="${s.id}"') &&
  app.includes('selectView(b.dataset.chatMember)') &&
  app.includes('chat-row-summary') && app.includes('chatListTime(ts)'),
  'chat list rows: summary + time, tap enters single chat');
assert(!app.includes('onclick = toggleMembersSheet'),
  'no member picker popup on tab/rail');
// 底栏选中态对原型04: 只加粗变色，无大块粉红背景
assert(!css.includes('.tab-btn.active{background:linear-gradient'),
  'tab active has no big pink block');
assert(css.includes('body[data-uiskin="b"] .tab-btn.active{background:transparent;color:#db2777}'),
  'skin B tab active is colour-only');
assert(app.includes('function membersBadge()') &&
  app.includes("$('rail-members-av').innerHTML = avatarHtml(cur, membersBadge())") &&
  app.includes("$('tab-members-av').innerHTML = avatarHtml(cur, membersBadge())"),
  'collapsed members entry shows avatar + summed badge');
// sheets mutually exclusive + centrally closed (scrim/Esc/back via closeAllOverlays)
assert(app.includes("classList.contains('members-open')"), 'members sheet is an overlay');
assert(app.includes("remove('drawer-open', 'more-open', 'members-open')"),
  'closeOverlays closes members sheet');
assert(/body\.members-open \.members-sheet\{[^}]*visibility:visible/.test(css),
  'open members sheet visible');
assert(/\.more-sheet,\.members-sheet\{[^}]*visibility:hidden/.test(css),
  'closed sheets hidden');
// moments function not lost: more sheet + head entry remain
assert(html.includes('data-more="rail-moments"') && html.includes('id="head-moments"'),
  'moments reachable via more + head');

// moments WeChat-style structure: cover + overlapping avatar/name,
// no big cards, left avatar right content, blue name, two-dot ops
// popover, grey like/comment bubble, slim comment bar.
for (const cls of ['wx-cover', 'wx-cover-user', 'wx-cover-name', 'wx-post',
  'wx-name', 'wx-imgs', 'wx-meta', 'wx-dots', 'wx-ops', 'wx-social',
  'wx-likes', 'wx-comment-bar']) {
  assert(app.includes(cls) && css.includes('.' + cls), `wx moments ${cls}`);
}
assert(app.includes("momentAvatar(coverAuthor, 'wx-cover-av')"), 'cover avatar overlaps');
assert(app.includes('Sakura · 樱璃小筑</span>'), 'time + place line');
assert(!app.includes('moment-comment-author'), 'no identity dropdown in comment bar');
assert(app.includes("const momentCommentAuthor = 'me'"), 'comment identity defaults to owner');
assert(/\.wx-name\{color:#576b95/.test(css), 'wechat blue name');
assert(/html\.dark \.wx-moments/.test(css), 'dark moments adapts');
assert(/\.wx-imgs:not\(\.n1\):not\(\.n2\):not\(\.n4\)\{grid-template-columns:repeat\(3,1fr\)\}/.test(css), 'nine-grid images');
// features preserved
for (const fn of ['data-like', 'data-del', 'data-del-comment', 'data-comment',
  'moment-files', 'moment-send', 'data-profile']) {
  assert(app.includes(fn), `moments keeps ${fn}`);
}
console.log('ui-slim-moments.test.js OK');

assert(app.includes('data-profile=') && !/moment-viewer|data-id-switch|moment-author-switch/.test(app));
assert(!app.includes('data-mfilter'));
assert(!app.includes('wx-filters') && html.includes('id="side-moments"') && html.includes('id="head-moments"'));
assert(app.includes('cover.style.background') && app.includes('wx-sign'));
assert(app.includes('settings-layout') && css.includes('.settings-layout nav{flex-direction:row'));
for (const section of ['账号', '通知', '朋友圈', '偏好'])
  assert(app.includes('aria-label="' + section + '"'));
assert(html.includes('id="clear-chat"') && app.includes("api('/api/chat/clear'"));
assert(app.includes('setInterval(showProgress, 1000)') && app.includes('已用 '));
assert(!/(^|[^.\w])(confirm|alert|prompt)\s*\(/m.test(app));
assert(app.includes("askHouse('删除这条评论？')") && app.includes('dialog.showModal()'));
assert(css.includes('.house-dialog::backdrop') && css.includes('.modal:has(.wx-moments){width:100vw;height:100dvh'));

assert(html.includes('id="chat-menu"'));
// 三点聊天详情按微信叫「清空聊天记录」，设置里仍叫「清除聊天记录」
assert(app.includes('id="menu-clear">🗑 清空聊天记录'));
assert(app.includes('id="settings-clear">清除聊天记录'));
for (const id of ['menu-clear','settings-clear'])
  assert(app.includes("$('" + id + "').onclick = openClearChat"));
assert(app.includes('momentCoverDefault(coverAuthor)') && css.includes('object-fit:contain;object-position:50% 0'));
