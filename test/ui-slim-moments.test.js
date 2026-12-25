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

// moments mockup structure: cover bar, big avatar, signature, say bar, stats
for (const cls of ['moments-cover-bar', 'moments-cover-name', 'moments-cover-sign',
  'moments-cover-stats', 'moments-say', 'moment-like-strip', 'moment-flower']) {
  assert(app.includes(cls) || css.includes(cls), `moments ${cls}`);
}
assert(app.includes("momentAvatar(coverAuthor, 'cover')"), 'cover big avatar');
assert(app.includes('仅小筑可见'), 'card visibility line');
assert(app.includes('觉得很赞'), 'like-names strip');
assert(/html\.dark \.moments-cover/.test(css), 'dark cover adapts');
// features preserved
for (const fn of ['data-like', 'data-del', 'data-del-comment', 'data-comment',
  'moment-files', 'moment-send', 'data-mfilter']) {
  assert(app.includes(fn), `moments keeps ${fn}`);
}
console.log('ui-slim-moments.test.js OK');
