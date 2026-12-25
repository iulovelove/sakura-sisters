// Scroll-jump regression: reply streaming must not yank/回滚动 the chat.
// Root cause was CSS scroll-behavior:smooth + unconditional scrollBottom()
// on every delta (smooth animations restarted toward a growing target).
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js'), css = read('public/style.css'), html = read('public/index.html');

// pure near-bottom logic (<=120px counts as pinned)
{
  const m = app.match(/const NEAR_BOTTOM_PX = \d+;[\s\S]*?function isNearBottom[\s\S]*?\n}/);
  assert(m, 'near-bottom helpers exist');
  const { NEAR_BOTTOM_PX, isNearBottom } = new Function('$',
    m[0] + '; return { NEAR_BOTTOM_PX, isNearBottom };')(() => null);
  assert.strictEqual(NEAR_BOTTOM_PX, 120);
  const box = top => ({ scrollHeight: 1000, scrollTop: top, clientHeight: 400 });
  assert(isNearBottom(box(600)), 'at bottom');
  assert(isNearBottom(box(480)), 'exactly 120px away still pinned');
  assert(!isNearBottom(box(479)), '121px away unpinned');
  assert(!isNearBottom(box(0)), 'reading history unpinned');
}

// no smooth-scroll fighting / anchoring fight on the message list
const messagesRule = css.match(/\.messages\{[^}]*\}/)[0];
assert(!messagesRule.includes('scroll-behavior:smooth'), 'messages not CSS-smooth');
assert(messagesRule.includes('overflow-anchor:none'), 'manual follow, no anchor fight');

// streaming paths coalesce via rAF follow, never hard-scroll per delta
assert(app.includes('requestAnimationFrame') && app.includes('function scheduleFollow()'),
  'follow coalesced per frame');
assert(!app.includes('if (stillHere()) scrollBottom()'),
  'delta/status/result/done do not hard-scroll');
assert((app.match(/scheduleFollow\(\)/g) || []).length >= 6, 'streaming uses scheduleFollow');

// follow only when pinned; scrolled-up users keep position + pill
assert(app.includes('!opts.force && !followBottom && !isNearBottom(box)'),
  'scrollBottom respects unpinned user');
assert(app.includes("addEventListener('scroll'") && app.includes('followBottom = isNearBottom()'),
  'scrolling away unpins, returning re-pins');
assert(html.includes('id="new-msg-pill"') && html.includes('新消息'),
  'new-message pill exists');
assert(app.includes('showNewMsgPill()') && app.includes("behavior: 'smooth'"),
  'pill shown instead of yanking; smooth only on pill click');
assert(app.includes("who === 'me') scrollBottom({ force: true })"),
  'own sent message still pins to bottom');

// sync/history re-render preserves position when reading history
assert(app.includes('box.scrollTop = prevTop; if (appendOnly) showNewMsgPill()'),
  'incremental sync restores scroll + pills');
assert(app.includes('const wasFollowing = followBottom || nearBottom'),
  'history render checks pin state before mutating');

// media/avatar dimensions reserved so loads do not expand height
assert(/\.media-img\{[^}]*aspect-ratio:4\/3[^}]*min-height:/.test(css), 'image space reserved');
assert(/\.media-video\{[^}]*aspect-ratio:16\/9[^}]*min-height:/.test(css), 'video space reserved');
assert(/\.md-img\{[^}]*aspect-ratio:4\/3[^}]*min-height:/.test(css), 'markdown image space reserved');
assert(/\.msg \.avatar\{width:38px;height:38px/.test(css), 'avatar fixed size');
assert(app.includes('img.onload = () => scheduleFollow()'),
  'media load only follows when pinned');

console.log('scroll.test.js OK');

// Round 2: programmatic scroll must not unpin itself.
const app2 = require('fs').readFileSync(require('path').join(__dirname, '..', 'public/app.js'), 'utf8');
assert(app2.includes('lastProgrammaticScroll'), 'programmatic scroll guard present');
assert(/Date\.now\(\) - lastProgrammaticScroll < 250/.test(app2), 'scroll handler ignores programmatic scrolls');
assert(app2.includes("'wheel', 'touchmove'"), 'user gesture re-enables unpin');
console.log('scroll round2 OK');
