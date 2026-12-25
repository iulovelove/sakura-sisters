// Stateless signed session tokens: survive container restarts/deploys.
// Format: v1.<expiryMs>.<nonceHex>.<hmacBase64url>
// HMAC-SHA256 keyed by a key derived from SISTERS_SECRET.
const crypto = require('crypto');

const TTL_MS = 7 * 86400e3;

function key(secret) {
  return crypto.createHash('sha256').update('sisters-session:' + secret).digest();
}
function sign(secret, payload) {
  return crypto.createHmac('sha256', key(secret)).update(payload).digest('base64url');
}
function createToken(secret, now = Date.now()) {
  const exp = now + TTL_MS;
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = `v1.${exp}.${nonce}`;
  return `${payload}.${sign(secret, payload)}`;
}
function verifyToken(secret, token, now = Date.now()) {
  if (typeof token !== 'string') return false;
  const m = /^v1\.(\d{10,16})\.([0-9a-f]{32})\.([A-Za-z0-9_-]{20,})$/.exec(token);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp <= now) return false;
  const expected = Buffer.from(sign(secret, `v1.${m[1]}.${m[2]}`));
  const given = Buffer.from(m[3]);
  if (expected.length !== given.length) return false;
  return crypto.timingSafeEqual(expected, given);
}
function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = { createToken, verifyToken, tokenHash, TTL_MS };
