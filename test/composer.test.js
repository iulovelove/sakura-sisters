const assert = require('assert');
const fs = require('fs');
const app = fs.readFileSync(__dirname + '/../public/app.js', 'utf8');
const css = fs.readFileSync(__dirname + '/../public/style.css', 'utf8');
// extract canSend pure function
const m = app.match(/function canSend[\s\S]*?\n}/);
assert(m, 'canSend exists');
const canSend = eval('(' + m[0].replace('function canSend', 'function') + ')');
assert.strictEqual(canSend('', [{ id: 'x', error: null }], false), true, 'image-only enables send');
assert.strictEqual(canSend('hi', [], false), true);
assert.strictEqual(canSend('', [], false), false);
assert.strictEqual(canSend('  ', [{ id: null, error: null }], false), false, 'uploading blocks');
assert.strictEqual(canSend('', [{ id: null, error: 'bad' }], false), false, 'errored only blocks');
assert.strictEqual(canSend('hi', [{ id: 'x' }], true), false, 'busy blocks');
// mobile composer anchoring regressions
assert(css.includes('top:var(--app-top,0px)'), 'app anchored to visualViewport offsetTop');
assert(app.includes("vv.offsetTop"), 'JS tracks offsetTop');
assert(css.includes('.composer textarea{flex:1 1 0;width:0;min-width:0'), 'textarea flex-basis 0');
assert(app.includes("if (!t.value) { t.style.height = ''; return; }"), 'placeholder does not inflate');
console.log('composer.test.js ok');
// parity + composer polish regressions
assert(!css.includes('#distill-btn{display:none}'), 'distill visible on mobile');
assert(!css.includes('.sync-indicator{display:none}'), 'sync indicator visible on mobile (parity)');
assert(css.includes('.sync-indicator{font-size:10px'), 'sync indicator compact on mobile');
assert(css.includes('#prompt-btn{display:none}'), 'prompt btn moved to more on mobile');
assert(css.includes('max-height:120px') && app.includes('Math.min(120, t.scrollHeight)'), 'autoGrow unified 120');
assert(app.includes('已就绪'), 'uploading hint explicit');
const html = fs.readFileSync(__dirname + '/../public/index.html', 'utf8');
assert(html.includes('id="rail-favorites"') && html.includes('id="rail-scheduled"'), 'desktop fav/scheduled entries');
assert(html.includes('more-icon">✦</span>一键群发'), 'broadcast icon');
// Moli parity patch merge: uploading hint must precede empty-message return
assert(app.indexOf("toast('附件还在上传") > -1 &&
  app.indexOf("toast('附件还在上传") < app.indexOf('if (!text && !atts.length)'),
  'uploading toast before empty return');
assert(app.includes("toast('附件上传失败"), 'failed attachment hint');
assert(css.includes('flex:1 1 0;min-width:0;border:none'), 'desktop textarea flex-basis 0');
assert(css.includes('min-height:44px;font-size:16px') && css.includes('max-height:120px;overflow-y:auto'),
  'mobile textarea min-height + scroll cap matches autoGrow 120');
assert(css.includes('.main-head-row{gap:6px;flex-wrap:nowrap'), 'mobile topbar one row, not squeezed/wrapped');
assert(css.includes('caret-color:var(--accent);-webkit-appearance:none;appearance:none;box-shadow:none'),
  'iOS textarea appearance/inner-shadow reset');
// bottom gap: safe-area counted once — .app reserves --tabbar-h (incl.
// safe-area) and the tab bar carries it; composer must not add env() again
assert(css.includes('.composer-wrap{padding:6px 10px 10px;flex:none}'),
  'mobile composer hugs tab bar with fixed 10px gap, no double safe-area');
assert(!/\.composer-wrap\{[^}]*safe-area-inset-bottom/.test(css),
  'composer-wrap has no safe-area padding (would double-count)');
assert(css.includes('padding:0 0 var(--tabbar-h)'), 'app reserves tab bar height incl. safe-area');
assert(css.includes('body.kb-open .app{padding-bottom:0}') &&
  css.includes('body.kb-open .composer-wrap{padding-bottom:8px}') &&
  css.includes('body.kb-open .tabbar{transform:translateY(110%)}'),
  'keyboard open: tab bar hidden, composer hugs keyboard');
// 墨璃 mobile fix: no horizontal scroll/scrollbar, overflow guards,
// composer focus counts as keyboard open (PWA innerHeight shrinks too)
assert(css.includes('.messages{padding:16px 12px;gap:16px;overflow-x:hidden;scrollbar-width:none'),
  'mobile messages: no horizontal scroll, scrollbar hidden');
assert(css.includes('.messages::-webkit-scrollbar{display:none'), 'webkit scrollbar hidden on mobile');
assert(css.includes('.msg{max-width:96%;min-width:0;gap:8px}') &&
  css.includes('.bubble{max-width:100%;overflow-wrap:anywhere}'),
  'msg/bubble overflow guards');
assert(app.includes('composerFocused') && app.includes("addEventListener('focusin'") &&
  app.includes("addEventListener('focusout'"),
  'composer focusin/focusout recalc kb-open');
assert(app.includes('const kb = isMobile() && composerFocused && shrunk;'),
  'kb-open requires focus plus real viewport shrink (external keyboard safe)');
