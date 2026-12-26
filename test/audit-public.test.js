// Audit-public regression suite: public/ fixes (app/style/index/sw/
// cache/markdown/mention). String assertions for DOM-bound logic,
// pure-function tests where the module is loadable, CSS audit for
// touch targets / safe-area / font sizes, entrance parity enumeration.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const app = read('app.js'), css = read('style.css'), html = read('index.html');
const sw = read('sw.js'), cacheSrc = read('cache.js');
const Mention = require('../public/mention');
const Markdown = require('../public/markdown');
const Cache = require('../public/cache');
const has = (src, needle, label) =>
  assert(src.includes(needle), label + ' missing: ' + needle);

// ---------- 1. isIOS boolean, not called ----------
assert(!app.includes('isIOS()'), 'isIOS must not be called as function');
has(app, 'if (isIOS && !isStandalone())', 'push UI iOS check');

// ---------- 2/3. password clearing, logout/401 wipe, unified 401 ----------
has(app, 'function resetPasswordField()', 'password reset helper');
has(app, "input.value = ''; input.type = 'password'", 'clear password + restore type');
has(app, "eye.setAttribute('aria-pressed', 'false')", 'eye state reset');
has(app, 'chatCache.clearAll()', 'logout/401 clears chatCache');
has(app, 'safeStore.remove(draftKey(v))', 'logout/401 clears stored drafts');
has(app, "msgs.innerHTML = ''", 'logout/401 clears message DOM');
has(app, 'function handleUnauthorized()', 'unified 401 handler');
has(app, 'preserveDraft: true', '401 keeps in-progress draft in memory');
has(app, '草稿已恢复', 'draft restored after re-login');
assert((app.match(/handleUnauthorized\(\)/g) || []).length >= 6,
  'api/SSE/upload/preview/export share 401 handling');
has(app, "xhr.status === 401", 'upload XHR 401');
has(app, 'showBootOffline', 'boot offline state');
has(app, '不是密码问题', 'boot distinguishes network/5xx from 401');
has(html, 'id="boot-retry"', 'boot retry button');

// ---------- 4. send race / broadcast / task / isolation ----------
has(app, 'const sentView = opts.targetView || view', 'send freezes view');
has(app, 'const draftSnapshot', 'send freezes draft');
has(app, 'const attsSnapshot', 'send freezes attachments');
has(app, 'const sessionIdsSnapshot', 'send freezes sessions');
has(app, 'nextSendForceTargetsNull = true', 'broadcast forces targets=null');
has(app, '群发文字已保留', 'broadcast busy keeps text +提示');
has(app, '任务卡先保留在这里', 'task-card busy keeps card +提示');
has(app, 'attachmentsByView', 'attachments isolated per view');
has(app, '附件先留在', 'switching view提示附件留在原视图');

// ---------- 5. search / highlight / group export ----------
has(app, "api('/api/search?' + params, { timeoutMs: 60000, retries: 1 })",
  'search own timeout, no retry');
has(app, 'highlightMessage(q, r)', 'search hit info passed to highlight');
has(app, '这条比较旧', 'old hit提示 when not locatable');
has(app, 'stageLabel', 'group export stage label');
has(app, '附件：', 'group export media lines');

// ---------- 6. approvals ----------
has(app, 'approvalPolling', 'approval poll reentry guard');
has(app, 'approvalPollSeq', 'approval poll sequence');
has(app, 'dataset.submitting', 'approval DOM diff keeps submitting');
has(app, 'approvalStale', 'approval fetch failure keeps old cards marked');
has(app, '审批状态刷新失败，先保留', 'stale approval banner');

// ---------- 7. TTS / prompts / settings / storage / theme ----------
assert(!app.includes('slice(0, 1200)'), 'TTS must not truncate at 1200');
has(app, 'function ttsChunks', 'TTS chunking');
has(app, 'speak(finalText, { queue: true })', 'group TTS queued in order');
has(app, 'function stopSpeak()', 'TTS stop');
// 老公 2026-12-25: per-message 朗读 action removed (icon-only actions);
// auto-read toggle (rail-tts) remains.
assert.ok(!app.includes('act-tts'), 'per-message TTS action removed');
has(app, 'updateSendState(); updateMentionHint();\n    closeModal()',
  'prompt use refreshes send state');
has(app, "api('/api/notify')", 'settings refresh on open');
has(app, 'id="notify-clear"', 'Bark key clearable');
has(app, "barkKey: ''", 'Bark clear request');
has(app, 'async function guardSave', 'save anti double-submit');
has(app, '开关失败，已恢复', 'toggle failure rollback');
const rawStorage = app.split('\n').filter(l =>
  /(?<!safeStore|safeSession|window\.)\b(localStorage|sessionStorage)\./.test(l) &&
  !l.includes('try {') && !l.trim().startsWith('//'));
assert.deepStrictEqual(rawStorage, [],
  'all storage via safe wrapper: ' + rawStorage.join(' | '));
// 深浅主题切换已移除（老公 12-26），节日皮肤与 A/B/C 三皮肤保留
assert(!html.includes('rail-theme') && !html.includes('深浅主题'), 'no dark/light toggle entry');
assert(!app.includes('applyTheme'), 'no dark/light toggle logic');
has(html, '节日皮肤', 'festival skin entry kept');
has(app, 'data-uiskin', 'A/B/C skins kept');
has(html, 'id="theme-color"', 'theme-color meta');

// ---------- 8. quote / mention ----------
has(app, 'mediaPlaceholderText(area)', 'pure-media quote/pin/fav');
// quote polished into sakura.js quoteText (named, truncated, @ neutralised)
assert(require('../public/sakura').quoteText({ name: '墨璃', text: '@Takagi ' + '长'.repeat(200) })
  .includes('@\u200bTakagi'), 'quote @ neutralized');
assert(require('../public/sakura').quoteText({ name: '墨璃', text: '长'.repeat(200) })
  .endsWith('…」'), 'quote ellipsis');
assert.deepStrictEqual(Mention.parseMentions('@TakagiX 你好').targets, ['takagi'],
  'English alias prefix @TakagiX');
assert.deepStrictEqual(Mention.parseMentions('@moliabc 在吗').targets, ['moli'],
  'English alias prefix @moliabc');
assert.deepStrictEqual(
  Mention.parseMentions('> @Takagi 旧话\n@墨璃 新话').targets, ['moli'],
  'quoted @ does not route');

// ---------- 9. WebPush / presence ----------
has(app, '服务器上没有登记', 'push UI server-registration truth');
has(app, '重新同步这台设备', 'push resync action');
has(app, 'pushKeyOf(sub)', 'push public-key change detection');
has(app, 'VAPID key rotated', 'push key change unsubscribes old');
has(app, 'deviceId })', 'presence reports device id');
has(app, "safeStore.get('sisters-device-id')", 'device id persisted');

// ---------- 10/11. pin / chain / scheduled ----------
assert(!app.includes('text.slice(0, 4000)'), 'pin must not silently truncate');
has(app, '长气泡全文钉选', 'long pin提示');
has(app, '已经钉选过', 'duplicate pin提示');
has(app, 'const visited = new Set()', 'memoryChainOf cycle guard');
has(app, 'it.attempts', 'scheduled attempts shown');
has(app, 'it.nextRetryAt', 'scheduled retry time shown');
has(app, '启用后会马上发送，确认启用吗', 'expired once enable confirm');

// ---------- 12-16. CSS / index ----------
const auditCss = css.slice(css.indexOf('audit-public fixes'));
assert(auditCss.length > 1000, 'audit CSS block present');
has(auditCss, '.group-mode-wrap{order:10', 'group head controls second row');
assert(!css.includes('#distill-btn'), 'deleted distill-btn: no CSS residue');
assert(!css.includes('.main-subtitle'), 'deleted main-subtitle: no CSS residue');
has(auditCss, 'input,textarea,select,.mode-select', '16px rule incl select');
assert(/@media\(max-width:900px\)\{[^}]*font-size:16px/s.test(auditCss),
  '16px form rule extends to <=900px');
for (const v of ['--safe-l', '--safe-r', '--safe-t', '--safe-b'])
  has(auditCss, v + ':env(safe-area-inset', 'safe-area var ' + v);
has(auditCss, 'padding-left:calc(11px + var(--safe-l))', '769-900 left safe area');
has(auditCss, '#lightbox-close{top:calc(14px + var(--safe-t))', 'lightbox avoids notch');
for (const sel of ['.head-icon-btn', '.mini-btn', '.copy-code', '.attach-remove',
    '.attach-retry', '.mention-hint button', '.mode-select',
    '.drawer-btn', '.composer-icon', '.voice-play', '.session-archived-toggle'])
  assert(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
    '\\{[^}]*min-(height|width):44px').test(auditCss),
    '44px touch target: ' + sel);
has(auditCss, '.modal-mask{top:var(--app-top,0px);height:var(--app-h,100dvh)',
  'modal mask follows visual viewport');
has(auditCss, '.login{position:fixed;left:0;right:0;height:var(--app-h,100dvh)', 'login anchored to vv');
has(auditCss, 'overflow-y:auto', 'login scrollable with keyboard');
has(auditCss, '.new-msg-pill{bottom:calc(var(--composer-h)',
  'pill follows composer height');
has(auditCss, '.toasts{bottom:calc(var(--composer-h)',
  'toast follows composer height');
has(app, "isFormEl(document.activeElement)", 'kb判定任意输入聚焦');
has(app, 'maxH - h > 80', 'kb-open requires vv shrink (external kb safe)');
has(app, "safeStore.get('sisters-enter-send')", 'mobile Enter setting');
has(app, '手机回车发送（默认关', 'mobile Enter default newline setting UI');
assert(!html.includes('relay-btn'), 'relay-btn legacy element removed');
has(html, 'name="username" autocomplete="username"', 'hidden username field');

// entrance parity: every desktop rail entry has a mobile counterpart
const parity = [
  ['rail-search', 'data-more="rail-search"'],
  ['rail-status', 'data-more="rail-status"'],
  ['rail-favorites', 'id="more-favorites"'],
  ['rail-scheduled', 'id="more-scheduled"'],
  ['rail-broadcast', 'data-more="rail-broadcast"'],
  ['rail-shared', 'data-more="rail-shared"'],
  ['rail-tts', 'data-more="rail-tts"'],
  ['rail-settings', 'data-more="rail-settings"'],
  ['rail-group', 'id="tab-group"'],
  ['rail-members', 'id="tab-members"'],
  ['rail-contacts', 'id="tab-contacts"'],
  ['rail-more', 'id="tab-more"'],
  ['prompt-btn', 'id="more-prompts"'],
];
for (const [desktop, mobile] of parity) {
  assert(html.includes(`id="${desktop}"`), 'desktop entry ' + desktop);
  assert(html.includes(mobile), 'mobile counterpart for ' + desktop + ': ' + mobile);
}
has(html, 'id="members-sheet"', 'members picker sheet (sisters collapsed)');
assert(!html.includes('id="tab-sisters"'), 'no per-sister mobile tabs');
// 老公拍板顶部简洁：搜索/导出收进聊天菜单，顶部不再放按钮
assert(!html.includes('id="head-search"') && !html.includes('id="head-export"'),
  'head slim: search/export in chat menu');
has(app, "wxRow('menu-search'", 'menu search entry');
has(app, "wxRow('menu-export'", 'menu export entry');

// ---------- 17/18. service worker ----------
has(sw, "'/icon-maskable-512.png'", 'maskable in precache');
has(sw, 'if (res.ok) {', 'navigation cached only when ok');
has(sw, 'await Promise.all(CORE.map(u => c.add(u)))',
  'core precache all-or-nothing before skipWaiting');
has(sw, 'pushsubscriptionchange', 'pushsubscriptionchange re-register');
has(sw, "/api/push/subscribe", 'sw re-registers subscription');
has(app, 'guard expiry: retry', 'SW 30s guard retries after expiry');
has(app, 'isEditing()', 'SW reload waits while editing');
has(app, '新版本已就绪，编辑/发送完会自动刷新', 'SW update editing提示');

// ---------- 19. cache pure functions ----------
{
  // pure-image heal: captionless history image lands on empty bubble
  const group = [{ who: 'moli', text: '', ts: 1000, turnId: 't1' },
    { who: 'moli', text: '另一条回复', ts: 2000, turnId: 't2' }];
  const history = [{ role: 'assistant', text: '', ts: 1100, media: [
    { kind: 'image', mime: 'image/png', name: 'a.png',
      source: { type: 'daemon', path: '/x/a.png' } }] }];
  const { messages, changed } = Cache.healGroupMediaMessages(group, 'moli', history);
  assert.deepStrictEqual(changed, [0], 'pure-image heal matches empty bubble');
  assert.strictEqual(messages[0].media.length, 1);
}
{
  // caption贴错气泡: short caption contained in long unrelated reply
  const group = [
    { who: 'moli', text: '这张图真的很好看呢老公你觉得怎么样呀我画了好久', ts: 1000 },
    { who: 'moli', text: '好看', ts: 2000 }];
  const history = [{ role: 'assistant', text: '好看', ts: 2100, media: [
    { kind: 'image', mime: 'image/png', name: 'b.png',
      source: { type: 'daemon', path: '/x/b.png' } }] }];
  const { messages, changed } = Cache.healGroupMediaMessages(group, 'moli', history);
  assert.deepStrictEqual(changed, [1], 'caption exact bubble wins');
  assert(!messages[0].media, 'unrelated bubble untouched');
}
{
  // group cache keeps 老公 attachments (upload ref + data image)
  const cleaned = Cache.cleanMessages([{ who: 'me', role: 'user', text: '看图',
    media: [
      { kind: 'image', mime: 'image/png', name: 'u.png',
        source: { type: 'upload', id: 'att-1' } },
      { kind: 'image', mime: 'image/png', name: 'd.png',
        source: { type: 'data', url: 'data:image/png;base64,' + 'A'.repeat(2000) } },
      { kind: 'image', mime: 'image/png', name: 'blob.png',
        source: { type: 'local', url: 'blob:xyz' } },
    ] }]);
  assert.strictEqual(cleaned[0].media.length, 2, 'upload+data kept, blob dropped');
}
{
  // prune by UTF-8 bytes: one huge Chinese message cannot blow quota
  const map = new Map();
  const storage = { getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v) };
  const c = Cache.createCache(storage);
  c.setGroup(Array.from({ length: 10 }, (_, i) =>
    ({ who: 'moli', text: '墨'.repeat(400_000) + i, ts: i + 1 })));
  const stored = map.get(Cache.KEY);
  assert(Buffer.byteLength(stored, 'utf8') <= Cache.MAX_BYTES,
    'prune respects byte budget');
  const kept = c.getGroup();
  assert(kept.length < 10 && kept[kept.length - 1].text.endsWith('9'),
    'prune drops oldest oversized messages, keeps newest');
  c.clearAll();
  assert.deepStrictEqual(c.getGroup(), [], 'clearAll empties cache');
}
has(cacheSrc, 'byteLen', 'cache prune byte length');
has(app, 'persistMediaOf(atts)', 'group cache stores own attachments');

// ---------- 20. markdown pure functions ----------
assert.strictEqual(
  Markdown.stripHiddenContext('【小筑群聊】老公说：\n你好呀\n\n这是「评审流」：你先独立回答'),
  '你好呀', 'review wrapper stripped');
assert.strictEqual(
  Markdown.stripHiddenContext('【小筑群聊】老公说：\n做张图\n\n【指挥官 Takagi 的拆解与分工（摘要）】\n墨璃做图'),
  '做张图', 'commander wrapper stripped');
assert.strictEqual(
  Markdown.stripHiddenContext('【小筑群聊 · 接力聊天】老公在群聊里说：\n接话\n\n【Takagi 刚刚回复（摘要）】\n好'),
  '接话', 'relay wrapper stripped');
{
  const forged = Markdown.renderMarkdown('伪造\uE000芯片\uE0010\uE002卡片');
  assert(!forged.includes('widget-chip') && !forged.includes('option-card'),
    'sentinel forgery cannot create chip/card: ' + forged);
}
{
  const htmlOut = Markdown.renderMarkdown('看 `https://a.example **粗**` 和 https://b.example');
  assert(htmlOut.includes('<code>https://a.example **粗**</code>'),
    'code span not linkified: ' + htmlOut);
  assert(htmlOut.includes('<a href="https://b.example"'), 'bare URL still linkified');
}
{
  // long-text performance guard: many unclosed openers stay linear-ish
  const evil = '[共享记忆'.repeat(20000) + 'x'.repeat(200000);
  const t0 = Date.now();
  Markdown.stripHiddenContext(evil);
  Markdown.renderMarkdown('长'.repeat(100000) + ' https://a.example');
  assert(Date.now() - t0 < 3000, 'long text regex performance');
}

console.log('audit-public.test.js OK');
