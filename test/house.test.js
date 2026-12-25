const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('../lib/storage');
for (const folder of ['public', 'extension']) {
  for (const name of fs.readdirSync(folder, { recursive: true })) {
    if (!/\.(js|html)$/.test(name)) continue;
    const source = fs.readFileSync(path.join(folder, name), 'utf8');
    assert.doesNotMatch(source, /<select\b|createElement\(\s*['"]select['"]/i, name);
    assert.doesNotMatch(source, /(?:\b(?:window|globalThis)\s*\.\s*|(?<![.\w]))(?:confirm|prompt|alert)\s*\(/, name);
  }
}
const app = fs.readFileSync('public/app.js', 'utf8');
assert.match(app, /askHouse\('确定' \+ btn.textContent/);
assert.match(app, /dialog\.showModal\(\)/);
for (const id of ['menu-clear', 'settings-clear', 'clear-chat'])
  assert(app.includes("$('" + id + "').onclick = openClearChat"));
assert.match(fs.readFileSync('public/index.html', 'utf8'), /<house-picker id="group-mode"/);
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'house-'));
const file = path.join(dir, 'nested', 'record.json');
const rename = fs.renameSync;
try {
  let lost = false;
  fs.renameSync = (src, dest) => {
    if (!lost) {
      lost = true;
      fs.rmSync(path.dirname(file), { recursive: true });
    }
    return rename(src, dest);
  };
  atomicWrite(file, 'first');
  atomicWrite(file, 'second', true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'second');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'first');
} finally {
  fs.renameSync = rename;
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('house.test.js OK');
