// 凌霜开发模式 + 自部署 mock 测试（墨璃）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { EventEmitter } = require('events');
const providers = require('../lib/providers.js');

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lingshuang-dev-'));
fs.mkdirSync(path.join(ws, '.git'));
process.env.CODEX_DEV_WORKSPACE = ws;
process.env.SISTERS_DEPLOY_SCRIPT = '/opt/sisters/deploy-from-dev.sh';

const calls = [];
function fakeSpawn(bin, args, opts) {
  calls.push({ bin, args, cwd: opts.cwd });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { on() {}, end() {} };
  child.kill = () => {};
  let out = '', code = 0;
  if (bin === 'codex') out = '改好了，npm test 全绿，已提交（凌霜）';
  else if (bin === 'git' && args[0] === 'status') out = ' M public/app.js\n';
  else if (bin === 'git' && args[0] === 'diff') out = ' public/app.js | 2 +-\n';
  else if (bin === 'git' && args[0] === 'log') out = 'abc1234 修复（凌霜）\n';
  else if (bin === 'npm') out = 'all tests ok';
  else if (bin.endsWith('deploy-from-dev.sh')) out = '[deploy] OK site 200';
  setImmediate(() => {
    if (out) child.stdout.emit('data', Buffer.from(out));
    child.emit('close', code);
  });
  return child;
}

(async () => {
  assert(providers._test.isDevTask('/dev 修按钮'));
  assert(providers._test.isDevTask('开发：修按钮'));
  assert(!providers._test.isDevTask('陪我聊天'));
  assert(providers._test.FORBIDDEN_RE.test('data/moments.json'));
  assert(providers._test.FORBIDDEN_RE.test('.env'));
  assert(!providers._test.FORBIDDEN_RE.test('public/app.js'));

  const reply = await providers.sendExternal('lingshuang', '/dev 修按钮',
    { _spawn: fakeSpawn });
  const codexCall = calls.find(c => c.bin === 'codex');
  assert(codexCall.args.includes('workspace-write'), 'writable sandbox');
  assert(codexCall.args.includes('-C') && codexCall.args.includes(ws), 'isolated workspace');
  assert(calls.some(c => c.bin === 'npm' && c.args[0] === 'test'), 'server reruns tests');
  const dep = calls.find(c => c.bin.endsWith('deploy-from-dev.sh'));
  assert(dep && dep.args.length === 1 && dep.args[0] === ws, 'whitelist deploy script fixed arg');
  assert(reply.includes('已自部署上线'), 'deploy reported');
  assert(reply.includes('public/app.js'), 'diff summary in bubble');
  assert(reply.includes('未推送'), 'no auto push');

  // chat stays read-only
  calls.length = 0;
  await providers.sendExternal('lingshuang', '陪我聊天', { _spawn: fakeSpawn });
  assert(calls.find(c => c.bin === 'codex').args.includes('read-only'), 'chat read-only');

  // no workspace -> honest notice
  process.env.CODEX_DEV_WORKSPACE = path.join(ws, 'nope');
  const notice = await providers.sendExternal('lingshuang', '/dev 修按钮',
    { _spawn: fakeSpawn });
  assert(notice.includes('开发工作区还没准备好'), 'honest workspace notice');

  console.log('lingshuang-dev.test.js OK');
})().catch(e => { console.error(e); process.exit(1); });
