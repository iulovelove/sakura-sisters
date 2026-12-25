const assert = require('assert');
const { createToken, verifyToken, TTL_MS } = require('../lib/session');

const secret = 'test-secret-at-least-16-chars';
const now = Date.now();
const token = createToken(secret, now);

// valid now, and "after restart" = fresh verify with only the secret
assert.strictEqual(verifyToken(secret, token, now), true);
assert.strictEqual(verifyToken(secret, token, now + 86400e3), true, 'survives restart/next day');

// tampered payload / signature / wrong secret rejected
const parts = token.split('.');
const tamperedExp = ['v1', String(now + TTL_MS * 10), parts[2], parts[3]].join('.');
assert.strictEqual(verifyToken(secret, tamperedExp, now), false, 'tampered expiry');
const badSig = parts.slice(0, 3).join('.') + '.' + parts[3].split('').reverse().join('');
assert.strictEqual(verifyToken(secret, badSig, now), false, 'tampered signature');
assert.strictEqual(verifyToken('other-secret-0123456789', token, now), false, 'wrong secret');

// expired rejected
assert.strictEqual(verifyToken(secret, token, now + TTL_MS + 1), false, 'expired');

// garbage / legacy hex token rejected
assert.strictEqual(verifyToken(secret, 'deadbeef'.repeat(8), now), false);
assert.strictEqual(verifyToken(secret, '', now), false);
assert.strictEqual(verifyToken(secret, null, now), false);

console.log('session test OK: signed token verifies statelessly, tamper/expiry rejected');
