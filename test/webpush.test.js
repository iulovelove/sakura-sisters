// Web Push zero-dep implementation: VAPID JWT signature + aes128gcm
// payload encryption roundtrip (simulating the browser UA side).
const assert = require('assert');
const crypto = require('crypto');
const WP = require('../lib/webpush');

// VAPID keys: public is 65B uncompressed point, base64url
const keys = WP.generateVapidKeys();
const pub = WP.fromB64url(keys.publicKey);
assert.strictEqual(pub.length, 65);
assert.strictEqual(pub[0], 0x04);

// JWT: ES256 signature verifies against the public key, claims sane
const jwt = WP.vapidJwt(keys, 'https://web.push.apple.com/abc123', 'https://sisters.example/');
const [h, c, s] = jwt.split('.');
assert.deepStrictEqual(JSON.parse(WP.fromB64url(h)), { typ: 'JWT', alg: 'ES256' });
const claims = JSON.parse(WP.fromB64url(c));
assert.strictEqual(claims.aud, 'https://web.push.apple.com');
assert.strictEqual(claims.sub, 'https://sisters.example/');
assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600);
const pubKeyObj = crypto.createPublicKey({
  key: { kty: 'EC', crv: 'P-256', x: keys.privateJwk.x, y: keys.privateJwk.y }, format: 'jwk',
});
assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`),
  { key: pubKeyObj, dsaEncoding: 'ieee-p1363' }, WP.fromB64url(s)), 'JWT signature must verify');

// Payload encryption roundtrip with a fake UA subscription
const ua = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const uaJwk = ua.privateKey.export({ format: 'jwk' });
const uaPublic = Buffer.concat([Buffer.from([0x04]),
  WP.fromB64url(uaJwk.x), WP.fromB64url(uaJwk.y)]);
const authSecret = crypto.randomBytes(16);
const sub = {
  endpoint: 'https://web.push.apple.com/QMtest-endpoint',
  keys: { p256dh: WP.b64url(uaPublic), auth: WP.b64url(authSecret) },
};
const payload = JSON.stringify({ title: '墨璃发来消息', body: '老公，圣诞快乐🎄', url: '/?sister=moli' });
const body = WP.encryptPayload(sub, payload);
// aes128gcm header: salt(16) rs(4) idlen(1)=65 keyid(65)
assert.strictEqual(body.readUInt32BE(16), 4096);
assert.strictEqual(body[20], 65);
assert.strictEqual(body[21], 0x04);
assert.strictEqual(WP.decryptPayload(ua.privateKey, sub.keys.auth, body), payload,
  'payload must decrypt back exactly');
// tampered ciphertext must fail GCM auth
const bad = Buffer.from(body); bad[bad.length - 1] ^= 1;
assert.throws(() => WP.decryptPayload(ua.privateKey, sub.keys.auth, bad));
// wrong auth secret must fail too
assert.throws(() => WP.decryptPayload(ua.privateKey, WP.b64url(crypto.randomBytes(16)), body));

// subscription validation
assert.ok(WP.validateSubscription(sub));
assert.strictEqual(WP.validateSubscription({ endpoint: 'http://x.example/', keys: sub.keys }), null);
assert.strictEqual(WP.validateSubscription({ endpoint: sub.endpoint, keys: { p256dh: 'AA', auth: sub.keys.auth } }), null);
assert.strictEqual(WP.validateSubscription(null), null);

// sendPush: headers + encrypted body via mock fetch (no network)
(async () => {
  let seen = null;
  const res = await WP.sendPush(keys, sub, { title: 't', body: 'b' }, {
    subject: 'https://sisters.example/',
    fetchImpl: async (url, opts) => { seen = { url, opts }; return { status: 201 }; },
  });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(seen.url, sub.endpoint);
  assert.ok(seen.opts.headers.authorization.startsWith('vapid t='));
  assert.ok(seen.opts.headers.authorization.includes(', k=' + keys.publicKey));
  assert.strictEqual(seen.opts.headers['content-encoding'], 'aes128gcm');
  assert.strictEqual(
    WP.decryptPayload(ua.privateKey, sub.keys.auth, seen.opts.body),
    JSON.stringify({ title: 't', body: 'b' }));
  console.log('webpush test OK');
})().catch(e => { console.error(e); process.exit(1); });
