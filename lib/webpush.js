// Web Push (RFC 8030/8291/8292) with zero dependencies: VAPID ES256 JWT +
// aes128gcm payload encryption via Node crypto (ECDH P-256 + HKDF-SHA256 +
// AES-128-GCM). The VAPID private key is a secret: generated/persisted by
// the server in DATA_DIR (0600), never logged or sent to the browser
// (only the public key is exposed, as the protocol requires).
const crypto = require('crypto');

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(String(s), 'base64url');

// ---- VAPID keys ----
// Stored form: { publicKey: base64url(65B uncompressed point),
//                privateJwk: {kty,crv,x,y,d} }
function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([0x04]), fromB64url(jwk.x), fromB64url(jwk.y)]);
  return { publicKey: b64url(pub), privateJwk: jwk };
}
function vapidPrivateKey(keys) {
  return crypto.createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
}
// RFC 8292 JWT: aud = push service origin, exp <= 24h, sub = contact URI.
function vapidJwt(keys, endpoint, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({
    aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject,
  }));
  const signingInput = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapidPrivateKey(keys), dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${b64url(sig)}`;
}

// ---- RFC 8291 aes128gcm encryption ----
function hkdf(ikm, salt, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}
function deriveKeys(sharedSecret, authSecret, uaPublic, asPublic, salt) {
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = hkdf(sharedSecret, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  return { cek, nonce };
}
// subscription: { endpoint, keys: { p256dh, auth } } (base64url strings)
// Returns the aes128gcm body: salt|rs|idlen|as_public|ciphertext.
function encryptPayload(subscription, payload) {
  const uaPublic = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('bad p256dh key');
  if (authSecret.length < 16) throw new Error('bad auth secret');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(null, 'uncompressed');
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const { cek, nonce } = deriveKeys(shared, authSecret, uaPublic, asPublic, salt);
  const plain = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}
// Inverse of encryptPayload given the UA private key (for tests; a real
// browser does this internally). uaPrivateKey: KeyObject (EC P-256).
function decryptPayload(uaPrivateKey, authSecretB64, body) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const jwk = uaPrivateKey.export({ format: 'jwk' });
  const uaPublic = Buffer.concat([Buffer.from([0x04]), fromB64url(jwk.x), fromB64url(jwk.y)]);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(fromB64url(jwk.d));
  const shared = ecdh.computeSecret(asPublic);
  const { cek, nonce } = deriveKeys(shared, fromB64url(authSecretB64), uaPublic, asPublic, salt);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
  // Strip padding: last non-zero byte is the 0x02 record delimiter.
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--;
  if (plain[end - 1] !== 0x02) throw new Error('bad padding delimiter');
  return plain.subarray(0, end - 1).toString('utf8');
}

// Push endpoints are fetched server-side: refuse private/internal
// targets (SSRF via a crafted subscription) at subscribe AND send time.
const net = require('net');
function isPrivateIp(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) || a >= 224;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    if (mapped) return isPrivateIp(mapped[1]);
    const head = parseInt((clean.split(':').filter(Boolean)[0] || '0').padStart(4, '0'), 16);
    return (head & 0xffc0) === 0xfe80 || (head & 0xfe00) === 0xfc00 ||
      (head & 0xff00) === 0xff00 || clean.startsWith('2001:db8:') ||
      clean.startsWith('64:ff9b:');
  }
  return true;
}
function isPrivateEndpointHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (net.isIP(host)) return isPrivateIp(host);
  return host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host.endsWith('.internal') ||
    host.endsWith('.intranet') || host.endsWith('.home') ||
    host.endsWith('.lan') || host.endsWith('.corp') || !host.includes('.');
}
function validateSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string') return null;
  let url;
  try { url = new URL(sub.endpoint); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (isPrivateEndpointHost(url.hostname)) return null;
  const p256dh = sub.keys?.p256dh, auth = sub.keys?.auth;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  try {
    if (fromB64url(p256dh).length !== 65) return null;
    if (fromB64url(auth).length < 16) return null;
  } catch { return null; }
  return { endpoint: sub.endpoint, keys: { p256dh, auth } };
}

// Send one push. Returns {status}; caller prunes on 404/410.
async function sendPush(keys, subscription, payloadObj, opts = {}) {
  // Re-validate at send time: a stored subscription pointing at a
  // private address must never be fetched.
  if (!validateSubscription(subscription))
    throw new Error('推送订阅地址不允许（内网或格式不对）');
  if (!opts.fetchImpl) {
    // Hostname must not resolve to a private address either.
    const host = new URL(subscription.endpoint).hostname;
    if (!net.isIP(host.replace(/^\[|\]$/g, ''))) {
      const answers = await require('dns').promises
        .lookup(host, { all: true, verbatim: true }).catch(() => null);
      if (!answers || !answers.length ||
          answers.some(a => isPrivateIp(a.address)))
        throw new Error('推送订阅地址不允许（内网或格式不对）');
    }
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const subject = opts.subject || 'https://sisters.sssuper.xyz/';
  const body = encryptPayload(subscription, JSON.stringify(payloadObj));
  const jwt = vapidJwt(keys, subscription.endpoint, subject);
  const res = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers: {
      authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(opts.ttl ?? 3600),
      urgency: opts.urgency || 'normal',
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, ok: res.status >= 200 && res.status < 300 };
}

module.exports = {
  generateVapidKeys, vapidJwt, encryptPayload, decryptPayload,
  validateSubscription, sendPush, b64url, fromB64url, isPrivateEndpointHost,
};
