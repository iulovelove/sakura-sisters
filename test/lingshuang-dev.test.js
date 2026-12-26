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

let deployOutput = "[deploy] OK site 200";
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
  else if (bin.endsWith('deploy-from-dev.sh')) out = deployOutput;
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

  const stages = [];
  let receipt;
  const reply = await providers.sendExternal('lingshuang', '/dev 修按钮',
    { _spawn: fakeSpawn, onCheckpoint: text => { receipt = text; }, onStatus: stage => stages.push(stage) });
  assert.deepStrictEqual(stages.slice(-4), ['检查开发工作区', '修改代码并验证', '服务端复跑 npm test', '执行部署脚本并验站']);
  assert(receipt.includes('abc1234') && receipt.includes('尚未确认上线结果'));
  const codexCall = calls.find(c => c.bin === 'codex');
  assert(codexCall.args.includes('workspace-write'), 'writable sandbox');
  assert(codexCall.args.includes('-C') && codexCall.args.includes(ws), 'isolated workspace');
  assert(calls.some(c => c.bin === 'npm' && c.args[0] === 'test'), 'server reruns tests');
  const dep = calls.find(c => c.bin.endsWith('deploy-from-dev.sh'));
  assert(dep && dep.args.length === 1 && dep.args[0] === ws, 'whitelist deploy script fixed arg');
  assert(reply.includes('已自部署上线'), 'deploy reported');
  assert(reply.includes('public/app.js'), 'diff summary in bubble');
  assert(reply.includes('未推送'), 'no auto push');

  deployOutput = "[deploy] PENDING helper started";
  const pending = await providers.sendExternal("lingshuang", "/dev 验站", { _spawn: fakeSpawn });
  assert(pending.includes("尚未验收") && !pending.includes("已自部署上线"));

  deployOutput = "FAILED activate exit=1 log=.deploy-test.log, rolling back\nROLLBACK FAILED test";
  const failed = await providers.sendExternal("lingshuang", "/dev 验站", { _spawn: fakeSpawn });
  assert(failed.includes("自部署失败") && failed.includes(".deploy-test.log") && !failed.includes("已自部署上线"));

  // A timed out child can still have stdout. Keep it and report the timeout.
  calls.length = 0;
  function stalled(bin, args, opts) {
    if (bin !== 'codex') return fakeSpawn(bin, args, opts);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    const keepAlive = setTimeout(() => child.emit('close', 1), 500);
    child.kill = () => {
      clearTimeout(keepAlive);
      child.stdout.emit('data', Buffer.from('已完成一部分'));
      child.emit('close', 1);
    };
    return child;
  }
  const timed = await providers.sendExternal('lingshuang', '/dev 超时测试',
    { _spawn: stalled, timeoutMs: 20 });
  assert(timed.includes('超时') && timed.includes('已完成一部分') && timed.includes('开发回执'));
  assert(!calls.some(c => c.bin === 'npm' || c.bin.endsWith('deploy-from-dev.sh')));

  // chat stays read-only
  calls.length = 0;
  await providers.sendExternal('lingshuang', '陪我聊天', { _spawn: fakeSpawn });
  assert(calls.find(c => c.bin === 'codex').args.includes('read-only'), 'chat read-only');

  // no workspace -> friendly unavailable, no server path/instructions leak
  process.env.CODEX_DEV_WORKSPACE = path.join(ws, 'nope');
  await assert.rejects(providers.sendExternal('lingshuang', '/dev 修按钮',
    { _spawn: fakeSpawn }),
    e => e.code === 'PROVIDER_UNAVAILABLE' && !e.message.includes(ws));

  console.log('lingshuang-dev.test.js OK');
})().catch(e => { console.error(e); process.exit(1); });

// Run the verifier in an isolated fixture. All Docker and network calls are stubs.
{
  const { spawnSync } = require('node:child_process');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-check-'));
  const write = (name, body) => fs.writeFileSync(path.join(fixture, name), body, { mode: 0o700 });
  fs.mkdirSync(path.join(fixture, 'public'));
  fs.mkdirSync(path.join(fixture, '.code-bak-test'));
  write('docker-compose.yml', '');
  const appBody = "const APP_BUILD = '__BUILD__';\ncurrent";
  write('public/app.js', appBody);
  const hash = require('node:crypto').createHash('sha256').update(appBody).digest('hex');
  write('docker', `#!/bin/sh
case "$*" in
  tag*) exit 0 ;;
  build*) tar -tf - | grep -q public/app.js || exit 2
    if [ "$BODY" = broken ]; then echo "fixture build error" >&2; exit 3; fi ;;
  compose*) cat >> activations; if [ "$BODY" = denied ]; then exit 7; fi; exit 0 ;;
  inspect*Running*) echo true ;;
  inspect*Id*) if [ "$BODY" = broken ]; then echo old; else echo new; fi ;;
  inspect*Mounts*Destination*data*) echo "$PWD/data" ;;
  inspect*Mounts*Destination*) echo "/data /home/node/.codex" ;;
  inspect*Mounts*) echo "$PWD/data" ;;
  inspect*) echo new ;;
  exec*"codex login"*) echo "Logged in using ChatGPT" ;;
  exec*"sh -c"*) exit 0 ;;
  exec*) sha256sum public/app.js ;;
  *) exit 1 ;;
esac`);
  write('curl', '#!/bin/sh\ncase "$*" in *app.js*) if [ "$BODY" = current ]; then printf "const APP_BUILD = \'abcdef012345\';\\ncurrent"; else printf "%s" "$BODY"; fi;; *) echo 200;; esac');
  write('sleep', '#!/bin/sh\nexit 0');
  for (const name of ['public', 'lib', 'scripts', 'server.js', 'package.json', 'Dockerfile']) {
    if (name === 'public') fs.cpSync(path.join(fixture, name), path.join(fixture, '.code-bak-test', name), { recursive: true });
    else { write(name, ''); write('.code-bak-test/' + name, ''); }
  }
  for (const BODY of ['broken', 'denied', 'old', 'current']) {
    const result = spawnSync('sh', [path.resolve(__dirname, '../scripts/verify-deploy.sh'),
      'mock', 'old', hash, 'https://fixture.invalid', 'test', '0'], {
      cwd: fixture, env: { PATH: fixture + ':' + process.env.PATH, BODY }, encoding: 'utf8',
    });
    assert.equal(result.status, BODY === 'current' ? 0 : 1, result.stderr);
    const log = fs.readFileSync(path.join(fixture, '.deploy-result'), 'utf8');
    if (BODY === 'broken') {
      assert.match(log, /^FAILED build exit=3 log=.deploy-test.log/);
      assert.match(fs.readFileSync(path.join(fixture, '.deploy-test.log'), 'utf8'), /fixture build error/);
      assert.match(log, /ROLLED BACK/);
      assert(!fs.existsSync(path.join(fixture, 'activations')));
      continue;
    }
    if (BODY === 'denied') {
      assert.match(log, /^FAILED activate exit=7 log=.deploy-test.log, rolling back\nROLLBACK FAILED test/);
      continue;
    }
    if (BODY === 'old') assert.match(fs.readFileSync(path.join(fixture, 'activations'), 'utf8'), /previous-test/);
    assert.match(log, BODY === 'old' ? /^FAILED site.*\nROLLED BACK/ : /^OK test new HTTP 200/);
  }
  fs.rmSync(fixture, { recursive: true });
}

{
  const { finalReceipt } = require('../lib/deploy-result');
  const script = fs.readFileSync(path.resolve(__dirname, '../scripts/deploy-from-dev.sh'), 'utf8');
  assert.match(script, /docker run .*--user 0 .*--name sisters-deploy-helper/);
  const stamp = '20261225-010203';
  const rows = [{ role: 'assistant', text: '—— 开发回执 ——\n[deploy] PENDING ' + stamp + ' helper started' }];
  const writeResult = body => fs.writeFileSync(path.join(ws, '.deploy-result'), body);
  writeResult('PENDING ' + stamp);
  assert(!finalReceipt(rows, ws));
  writeResult('OK other abc HTTP 200 ' + 'a'.repeat(64));
  assert(!finalReceipt(rows, ws));
  writeResult('OK ' + stamp + ' abc HTTP 200 ' + 'a'.repeat(64));
  assert.match(finalReceipt(rows, ws), /已上线/);
  writeResult('FAILED activate exit=1 log=.deploy-' + stamp + '.log, rolling back\nROLLBACK FAILED ' + stamp);
  const text = finalReceipt(rows, ws);
  assert.match(text, /失败.*activate.*回滚失败.*\.deploy-/);
  assert(!finalReceipt([...rows, { role: 'assistant', text }], ws));
}
