const assert = require('assert');
const { sanitizeCookie, assertHeaderSafe } = require('../lib/cookie');

// Firefox truncated copy with ellipsis -> friendly Chinese error
let r = sanitizeCookie('session=abc123…xyz; other=1');
assert.strictEqual(r.ok, false);
assert(r.error.includes('截断') && r.error.includes('原始'), r.error);
r = sanitizeCookie('a=' + 'x'.repeat(512) + '…');
assert.strictEqual(r.ok, false);
// non-Latin1 garbage
assert.strictEqual(sanitizeCookie('session=中文值').ok, false);
// Cookie: prefix + newlines + extra spaces
r = sanitizeCookie('Cookie:  session=abc;\n other=1 ;\n theme=dark ');
assert.deepStrictEqual(r, { ok: true, cookie: 'session=abc; other=1; theme=dark' });
// JSON export
r = sanitizeCookie('[{"name":"session","value":"abc"},{"name":"x","value":1}]');
assert.deepStrictEqual(r, { ok: true, cookie: 'session=abc; x=1' });
// invalid pairs
assert.strictEqual(sanitizeCookie('noequalsign').ok, false);
assert.strictEqual(sanitizeCookie('').ok, false);
assert.strictEqual(sanitizeCookie('a=b c').ok, false);
// header guard never throws raw ByteString error
assert.strictEqual(assertHeaderSafe('session=abc'), 'session=abc');
assert.throws(() => assertHeaderSafe('session=…'), e => e.code === 'COOKIE_TRUNCATED' && !/ByteString/.test(e.message));
console.log('cookie sanitize tests OK');
