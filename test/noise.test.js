const assert = require('assert');
const { NoiseXX, _nonceBuf } = require('../lib/noise');
// Noise AESGCM nonce = 4 zero bytes + 64-bit big-endian counter (regression:
// little-endian broke live msg3 while msg2 with nonce 0 still passed).
assert.strictEqual(_nonceBuf(1).toString('hex'), '000000000000000000000001');
assert.strictEqual(_nonceBuf(258).toString('hex'), '000000000000000000000102');
const init = new NoiseXX(true);
const resp = new NoiseXX(false);
resp.readMsg1(init.writeMsg1());
const payload2 = init.readMsg2(resp.writeMsg2());
assert.strictEqual(payload2.length, 0);
const payload3 = resp.readMsg3(init.writeMsg3());
assert.strictEqual(payload3.length, 0);
init.finish(); resp.finish();
assert.deepStrictEqual(resp.decrypt(init.encrypt(Buffer.from('hello sisters'))).toString(), 'hello sisters');
assert.deepStrictEqual(init.decrypt(resp.encrypt(Buffer.from('hi back'))).toString(), 'hi back');
assert.deepStrictEqual(resp.decrypt(init.encrypt(Buffer.from('second'))).toString(), 'second');
console.log('noise XX handshake + transport roundtrip OK');
