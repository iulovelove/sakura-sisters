// 小凛 UX checklist: login skeleton/form semantics + cheap gaps (static + extras).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

assert.ok(html.includes('id="boot-skeleton"'), 'boot skeleton instead of bare gradient');
assert.ok(html.includes('正在打开Sakura'), 'skeleton loading text');
assert.ok(html.includes('<form id="login-form"'), 'login is a real form (Enter submits)');
assert.ok(html.includes('<label class="login-label" for="login-password">访问密码</label>'), 'persistent visible label');
assert.ok(html.includes('autocomplete="current-password"'), 'autocomplete semantics');
assert.ok(html.includes('aria-pressed="false"'), 'eye aria-pressed');
assert.ok(html.includes('role="alert"'), 'error area announced');
assert.ok(html.includes('忘记密码了？请联系Sakura主人重置'), 'help text is process-only');
assert.ok((html.match(/width="26" height="26"/g) || []).length >= 3, 'fixed-size avatar placeholders');
assert.ok(html.includes('id="mention-hint"'), '@ will-reply hint mount');
assert.ok(/\.login-chips\{[^}]*flex-wrap:wrap/.test(css), 'login chips wrap for five members');
assert.ok(css.includes('#login-eye{right:4px;width:44px;height:44px'), 'eye 44px hit area');
assert.ok(app.includes("请输入访问密码"), 'empty password clear error');
assert.ok(app.includes('密码不对，再检查一下（注意大小写）'), 'wrong password generic error');
assert.ok(app.includes('正在进入…') && app.includes('btn.disabled = true'), 'button loading+disabled');
assert.ok(app.includes('updateMentionHint'), '@ will-reply hint wired');
assert.ok(app.includes('att.xhr.abort()'), 'attachment upload cancel');
assert.ok(app.includes('data-retry'), 'attachment retry');
assert.ok(app.includes('<mark>'), 'search snippet highlight');
assert.ok(app.includes('resolvedOptions().timeZone'), 'scheduled timezone label');
assert.ok(app.includes('更新于 '), 'memory updated time shown');

const { ExtrasStore } = require('../lib/extras');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sisters-login-'));
const ex = new ExtrasStore(dir);
const fav = ex.addFavorite({ sisterId: 'moli', name: '墨璃', text: '记住这句', sessionId: 's1', sessionTitle: '旁聊一' });
assert.strictEqual(fav.sessionTitle, '旁聊一', 'favorite keeps source session title');
fs.rmSync(dir, { recursive: true, force: true });
console.log('loginux test OK');
