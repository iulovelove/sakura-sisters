// Noise_XX_25519_AESGCM_SHA256 initiator + responder (responder for tests).
// Ported from the Noise spec as used by Diehao's protocol_muse.rs (snow crate).
const crypto = require('crypto');

const PROTOCOL = 'Noise_XX_25519_AESGCM_SHA256';

function sha256(b) { return crypto.createHash('sha256').update(b).digest(); }
function hmac(key, data) { return crypto.createHmac('sha256', key).update(data).digest(); }
function hkdf2(ck, ikm) {
  const temp = hmac(ck, ikm);
  const out1 = hmac(temp, Buffer.from([1]));
  const out2 = hmac(temp, Buffer.concat([out1, Buffer.from([2])]));
  return [out1, out2];
}
function nonceBuf(n) {
  // Noise AESGCM nonce: 32 zero bits + 64-bit BIG-endian counter (spec 12.3).
  // Little-endian here silently passed msg2 (all nonces 0) and broke msg3.
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE(BigInt(n), 4);
  return b;
}
function aeadEncrypt(k, n, ad, pt) {
  const c = crypto.createCipheriv('aes-256-gcm', k, nonceBuf(n));
  c.setAAD(ad);
  return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
}
function aeadDecrypt(k, n, ad, ct) {
  const tag = ct.subarray(ct.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', k, nonceBuf(n));
  d.setAAD(ad); d.setAuthTag(tag);
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
}

function genKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { pub, priv: privateKey };
}
function pubKeyObject(raw) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') }, format: 'jwk' });
}
function dh(priv, rawPub) {
  return crypto.diffieHellman({ privateKey: priv, publicKey: pubKeyObject(rawPub) });
}

class Symmetric {
  constructor() {
    const name = Buffer.from(PROTOCOL);
    this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.ck = this.h;
    this.k = null; this.n = 0;
    this.mixHash(Buffer.alloc(0)); // empty prologue
  }
  mixHash(data) { this.h = sha256(Buffer.concat([this.h, data])); }
  mixKey(ikm) { const [ck, k] = hkdf2(this.ck, ikm); this.ck = ck; this.k = k; this.n = 0; }
  encryptAndHash(pt) {
    const ct = this.k ? aeadEncrypt(this.k, this.n++, this.h, pt) : Buffer.from(pt);
    this.mixHash(ct); return ct;
  }
  decryptAndHash(ct) {
    const pt = this.k ? aeadDecrypt(this.k, this.n++, this.h, ct) : Buffer.from(ct);
    this.mixHash(ct); return pt;
  }
  split() { return hkdf2(this.ck, Buffer.alloc(0)); }
}

class NoiseXX {
  constructor(initiator) {
    this.initiator = initiator;
    this.sym = new Symmetric();
    this.s = genKeypair();
    this.e = null; this.re = null; this.rs = null;
    this.sendKey = null; this.recvKey = null;
    this.sendNonce = 0; this.recvNonce = 0;
  }
  // XX: -> e ; <- e, ee, s, es ; -> s, se
  writeMsg1() {
    this.e = genKeypair();
    this.sym.mixHash(this.e.pub);
    return Buffer.concat([this.e.pub, this.sym.encryptAndHash(Buffer.alloc(0))]);
  }
  readMsg1(msg) {
    this.re = msg.subarray(0, 32);
    this.sym.mixHash(this.re);
    this.sym.decryptAndHash(msg.subarray(32));
  }
  writeMsg2() {
    this.e = genKeypair();
    this.sym.mixHash(this.e.pub);
    this.sym.mixKey(dh(this.e.priv, this.re)); // ee
    const encS = this.sym.encryptAndHash(this.s.pub);
    this.sym.mixKey(dh(this.s.priv, this.re)); // es = DH(e_init, s_resp)
    return Buffer.concat([this.e.pub, encS, this.sym.encryptAndHash(Buffer.alloc(0))]);
  }
  // responder needs rs set from msg1? In XX responder doesn't know initiator s until msg3.
  // es for responder = DH(e_resp, s_init) -- but s_init unknown yet... Actually XX pattern:
  // msg2 tokens: e, ee, s, es where es = DH(e_resp, s_init)?? No: es means DH between
  // initiator's ephemeral and responder's static from initiator perspective naming:
  // first letter = initiator key, second = responder key. es = DH(e_init, s_resp).
  readMsg2(msg) {
    this.re = msg.subarray(0, 32);
    this.sym.mixHash(this.re);
    this.sym.mixKey(dh(this.e.priv, this.re)); // ee
    this.rs = this.sym.decryptAndHash(msg.subarray(32, 80));
    this.sym.mixKey(dh(this.e.priv, this.rs)); // es
    return this.sym.decryptAndHash(msg.subarray(80));
  }
  writeMsg2Responder(initiatorStaticKnown) { throw new Error('use writeMsg2 with rs preset'); }
  writeMsg3() {
    const encS = this.sym.encryptAndHash(this.s.pub);
    this.sym.mixKey(dh(this.s.priv, this.re)); // se
    return Buffer.concat([encS, this.sym.encryptAndHash(Buffer.alloc(0))]);
  }
  readMsg3(msg) {
    this.rs = this.sym.decryptAndHash(msg.subarray(0, 48));
    this.sym.mixKey(dh(this.e.priv, this.rs)); // se from responder: DH(e_resp, s_init)
    return this.sym.decryptAndHash(msg.subarray(48));
  }
  finish() {
    const [k1, k2] = this.sym.split();
    this.sendKey = this.initiator ? k1 : k2;
    this.recvKey = this.initiator ? k2 : k1;
  }
  encrypt(pt) { return aeadEncrypt(this.sendKey, this.sendNonce++, Buffer.alloc(0), pt); }
  decrypt(ct) { return aeadDecrypt(this.recvKey, this.recvNonce++, Buffer.alloc(0), ct); }
}

module.exports = { NoiseXX, genKeypair, dh, hkdf2, _nonceBuf: nonceBuf };
