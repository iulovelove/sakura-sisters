// 凌霜掉线防复发回归（2026-12-26）：部署覆盖 compose/.env 丢
// codex-home 挂载。守卫：部署前校验+配置不变断言、部署后验
// 登录态回滚、运行时看门狗自动恢复+告警。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
const deploy = fs.readFileSync(path.join(root, 'scripts/deploy-from-dev.sh'), 'utf8');
const verify = fs.readFileSync(path.join(root, 'scripts/verify-deploy.sh'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
for (const pat of ['codex-home:/home/node/.codex', 'CODEX_HOME', 'env_file: .env',
  'codex-home/auth.json', 'GUARD_SUMS', 'public/stickers', 'public/avatars'])
  assert(deploy.includes(pat), `deploy guard missing ${pat}`);
assert(!/cp .*docker-compose\.yml \.|rsync.*docker-compose/.test(deploy),
  'deploy must never overwrite production compose');
for (const pat of ['codex login status', 'DEEPSEEK_API_KEY', '/home/node/.codex'])
  assert(verify.includes(pat), `verify guard missing ${pat}`);
assert(server.includes('providerWatchdogTick') && server.includes('recoverCodexAuth'),
  'watchdog missing');
// recoverCodexAuth: auth 文件在才恢复，不在不假装
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
process.env.CODEX_HOME = tmp;
process.env.CODEX_BIN = process.execPath;
delete require.cache[require.resolve('../lib/providers')];
const providers = require('../lib/providers');
assert.strictEqual(providers.recoverCodexAuth(), false, 'no auth file -> no fake recovery');
assert.strictEqual(providers.providerStatus('lingshuang'), 'not-logged-in');
fs.writeFileSync(path.join(tmp, 'auth.json'), '{}');
assert.strictEqual(providers.recoverCodexAuth(), true);
assert.strictEqual(providers.providerStatus('lingshuang'), 'ready');
console.log('deploy-guard ok');
