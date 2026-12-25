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
