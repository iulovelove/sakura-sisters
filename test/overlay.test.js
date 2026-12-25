// Regression: stuck mobile scrim (whole page blurred, chat peeking right)
// + shared memory leaking through truncated blocks / titles / favorites.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const css = read('public/style.css');
const app = read('public/app.js');

// Closed scrim/sheet/sidebar must be visibility:hidden — iOS Safari
// applies backdrop-filter blur even at opacity:0.
assert(/\.scrim\{[^}]*visibility:hidden/.test(css), 'closed scrim visibility hidden');
assert(/body\.drawer-open \.scrim,body\.more-open \.scrim,body\.members-open \.scrim\{[^}]*visibility:visible/.test(css),
  'open scrim visible');
assert(/\.more-sheet,\.members-sheet\{[^}]*visibility:hidden/.test(css), 'closed sheets hidden');
assert(/body\.more-open \.more-sheet,body\.members-open \.members-sheet\{[^}]*visibility:visible/.test(css), 'open sheet visible');
assert(/\.sidebar\{[^}]*visibility:hidden/.test(css), 'closed drawer hidden');
assert(/body\.drawer-open \.sidebar\{[^}]*visibility:visible/.test(css), 'open drawer visible');
// Stacking: scrim above tab bar (55), sheet/drawer above scrim.
const z = sel => Number(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{[^}]*z-index:(\\d+)').exec(css)[1]);
assert(z('.tabbar') < z('.scrim') && z('.scrim') < z('.more-sheet,.members-sheet') && z('.scrim') < z('.sidebar'),
  'tabbar < scrim < sheet/drawer');

// Opening a conversation clears every overlay/scrim.
assert(/async function selectView\(v\) \{\s*closeAllOverlays\(\);/.test(app),
  'selectView closes overlays');
assert(app.includes("$('scrim').onclick = () => closeAllOverlays();"), 'tap scrim closes');
assert(app.includes("if (e.key === 'Escape') closeAllOverlays()"), 'Escape closes');
assert(app.includes("window.addEventListener('popstate'"), 'back button closes');
assert(app.includes('noteOverlayOpened()'), 'overlay pushes history entry');
assert(/innerWidth > 900\) closeAllOverlays\(\)/.test(app), 'resize past breakpoint clears scrim');
assert(/function closeModal\(\) \{ closeAllOverlays\(\); \}/.test(app), 'modal closes centrally');
assert(app.includes("window.addEventListener('focus', poke)") &&
  app.includes('checkForNewBuild') && app.includes("updateViaCache: 'none'") &&
  app.includes('sakura-sw-activated'),
  'SW update checked on focus + build compare (no stale shell)');

// Hidden context: truncated/unclosed blocks never leak.
const md = require('../public/markdown');
assert.strictEqual(md.stripHiddenContext(
  '[樱璃小筑共享记忆 · 请当作你已知的关于老公的信息]\n- [偏好] 秘密偏好\n- [事实] 被截断'), '',
  'unclosed memory block dropped');
assert.strictEqual(md.stripHiddenContext(
  '老公原话\n[共享技能：x]\n技能内容被截断'), '老公原话', 'unclosed skill block dropped');
assert.strictEqual(md.stripHiddenContext(
  '[共享知识：y]\n笔记[/共享知识]\n\n[樱璃小筑共享记忆 · x]\n秘密[/共享记忆]\n\n正文'), '正文',
  'multiple blocks stripped');
assert(!md.renderMarkdown('[樱璃小筑共享记忆 · x]\n秘密偏好').includes('秘密偏好'),
  'render hides truncated block');
// Titles/snippets/search/export cannot leak the injected first message.
const muse = read('lib/muse.js');
assert(muse.includes('title: stripHiddenContext(r.title'), 'session title stripped');
assert(muse.includes('snippet: typeof r.snippet'), 'session snippet stripped');
const search = require('../lib/search');
assert.strictEqual(search.titleMatches('[樱璃小筑共享记忆] 秘密偏好 [/共享记忆]', '秘密'), false,
  'title search hides memory');
assert(!search.exportMarkdown({ sisterName: 'Takagi', title: '[共享记忆]秘密[/共享记忆]',
  messages: [] }).includes('秘密'), 'export title stripped');
assert(app.includes('stripHiddenContext(f.text)'), 'favorites display stripped');
console.log('overlay.test.js OK');

// Round 2: drawer itself blurred — scrim must never cover the drawer.
assert([...css.matchAll(/\.scrim\{([^}]*)\}/g)].some(m => m[1].includes('backdrop-filter:none')),
  'closed scrim has no backdrop-filter at all');
assert(/body\.drawer-open \.scrim[^{]*\{[^}]*backdrop-filter:blur/.test(css),
  'scrim blur only while open');
assert(app.includes('placeDrawer') && app.includes("matchMedia('(max-width:900px)')"),
  'drawer portaled to body level at mobile widths');
assert(app.includes("window.addEventListener('pageshow'"), 'bfcache restore clears overlays');
assert(app.includes('APP_BUILD') && app.includes('check-update'), 'version indicator + update check');
const sw = read('public/sw.js');
assert(sw.includes('sakura-shell-v6-'), 'SW cache bumped to v6');
console.log('overlay round2 OK');
