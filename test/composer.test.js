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
assert(!css.includes('.sync-indicator{display:none}'), 'sync indicator visible on mobile');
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
assert(css.includes('.main-head-row{gap:8px;flex-wrap:wrap}'), 'mobile topbar wraps for distill');
assert(css.includes('caret-color:var(--accent);-webkit-appearance:none;appearance:none;box-shadow:none'),
  'iOS textarea appearance/inner-shadow reset');
