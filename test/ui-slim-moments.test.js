// UI slimming + moments mockup redesign regression （墨璃）
// Rail keeps only members/group/moments/more visible; secondary features
// live in the grouped more sheet (desktop popover + mobile sheet).
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

// visible rail entries: group, moments, more (sisters render into #rail-sisters)
for (const id of ['rail-group', 'rail-moments', 'rail-more']) {
  assert(html.includes(`id="${id}"`), `rail keeps ${id}`);
  assert(!html.includes(`rail-hidden" id="${id}"`), `${id} stays visible`);
}
// secondary rail buttons hidden but present for handler reuse
for (const id of ['rail-search', 'rail-status', 'rail-favorites', 'rail-scheduled',
  'rail-broadcast', 'rail-shared', 'rail-tts', 'rail-theme', 'rail-settings']) {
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
assert(/@media\(min-width:769px\)\{[\s\S]*?\.more-sheet\{/.test(css), 'desktop more popover');
assert(app.includes("$('rail-more')?.addEventListener('click'"), 'rail-more toggles sheet');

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
assert(app.includes('momentPortrait(coverAuthor)') && css.includes('object-fit:contain;object-position:50% 0'));
