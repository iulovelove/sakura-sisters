// iOS Safari video: Range probe must get 206, not 200 full-body.
const assert = require('assert');
const fs = require('fs');
const { parseRange, sendBytes, sendFile } = require('../lib/range');

assert.strictEqual(parseRange(undefined, 100), null);
assert.strictEqual(parseRange('bytes=0-1', 100).end, 1);
assert.deepStrictEqual(parseRange('bytes=10-', 100), { start: 10, end: 99 });
assert.deepStrictEqual(parseRange('bytes=-5', 100), { start: 95, end: 99 });
assert.deepStrictEqual(parseRange('bytes=90-999', 100), { start: 90, end: 99 });
assert.strictEqual(parseRange('bytes=100-', 100), 'unsatisfiable');
assert.strictEqual(parseRange('bytes=0-1,5-6', 100), null);

function fakeRes() {
  return { status: null, headers: null, body: null,
    writeHead(s, h) { this.status = s; this.headers = h; },
    end(b) { this.body = b || Buffer.alloc(0); } };
}
const bytes = Buffer.from('0123456789');
let res = fakeRes();
sendBytes({ headers: { range: 'bytes=0-1' } }, res, bytes, { 'content-type': 'video/mp4' });
assert.strictEqual(res.status, 206);
assert.strictEqual(res.headers['content-range'], 'bytes 0-1/10');
assert.strictEqual(res.headers['accept-ranges'], 'bytes');
assert.strictEqual(res.body.toString(), '01');

res = fakeRes();
sendBytes({ headers: {} }, res, bytes, {});
assert.strictEqual(res.status, 200);
assert.strictEqual(res.body.length, 10);

res = fakeRes();
sendBytes({ headers: { range: 'bytes=99-' } }, res, bytes, {});
assert.strictEqual(res.status, 416);

// server routes must use range-aware senders
const server = fs.readFileSync(__dirname + '/../server.js', 'utf8');
assert.ok((server.match(/rangeLib\.send(File|Bytes)/g) || []).length >= 3,
  'uploads/media-proxy/moments-media all range-aware');
const app = fs.readFileSync(__dirname + '/../public/app.js', 'utf8');
assert.ok(app.includes('webkit-playsinline') && app.includes('media-video-fallback'));
console.log('video-range test OK');
