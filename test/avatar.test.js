// museProfile avatar parsing (escaped RSC + plain JSON), fake URLs only.
const assert = require('assert');
const { parseMuseProfiles } = require('../lib/muse');
const esc = String.raw`\"museProfile\":{\"name\":\"墨璃\",\"profilePictureUrl\":\"https://cdn.example/a.jpg?x=1\u0026y=2\"}`;
const plain = JSON.stringify({ museProfile: { name: 'Takagi', profilePictureUrl: 'https://cdn.example/b.jpg' } });
const out = parseMuseProfiles(esc + ' ' + plain);
assert.strictEqual(out['墨璃'], 'https://cdn.example/a.jpg?x=1&y=2');
assert.strictEqual(out['Takagi'], 'https://cdn.example/b.jpg');
assert.deepStrictEqual(parseMuseProfiles('<html>no profiles</html>'), {});
console.log('avatar test OK');


// 小凛 design override: server prefers public/avatars/<id>.override.jpg
// and refresh skips overridden sisters. The override jpeg binary lives
// on the server/local only (not in the repo), so the binary checks run
// only where the file exists.
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const srv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
assert.ok(srv.includes('hasAvatarOverride') && srv.includes('.override.jpg'), 'override logic');
assert.ok(/if \(hasAvatarOverride\(sis\.id\)\) continue/.test(srv), 'refresh skips override');
for (const id of ['xiaolin', 'takagi', 'moli', 'lingshuang', 'mingyue']) {
  const ovFile = path.join(root, 'public/avatars/' + id + '.override.jpg');
  if (fs.existsSync(ovFile)) {
    const ov = fs.readFileSync(ovFile);
    const st = fs.readFileSync(path.join(root, 'public/avatars/' + id + '.jpg'));
    assert.ok(ov.length > 10000 && ov[0] === 0xff && ov[1] === 0xd8, id + ' override jpeg');
    assert.ok(ov.equals(st), id + ' static fallback matches override');
  }
}
