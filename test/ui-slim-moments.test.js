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
for (const g of ['常用', '小筑', '偏好']) {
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
  'wx-likes', 'wx-comment-bar', 'wx-id-switch', 'wx-filters']) {
  assert(app.includes(cls) && css.includes('.' + cls), `wx moments ${cls}`);
}
assert(app.includes("momentAvatar(coverAuthor, 'wx-cover-av')"), 'cover avatar overlaps');
assert(app.includes('樱璃小筑</span>'), 'time + place line');
assert(!app.includes('moment-comment-author'), 'no identity dropdown in comment bar');
assert(app.includes("let momentCommentAuthor = 'me'"), 'comment identity defaults to owner');
assert(/\.wx-name\{color:#576b95/.test(css), 'wechat blue name');
assert(/html\.dark \.wx-moments/.test(css), 'dark moments adapts');
assert(/\.wx-imgs:not\(\.n1\):not\(\.n2\):not\(\.n4\)\{grid-template-columns:repeat\(3,1fr\)\}/.test(css), 'nine-grid images');
// features preserved
for (const fn of ['data-like', 'data-del', 'data-del-comment', 'data-comment',
  'moment-files', 'moment-send', 'data-mfilter']) {
  assert(app.includes(fn), `moments keeps ${fn}`);
}
console.log('ui-slim-moments.test.js OK');
