'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The helper survives a web restart. Match only its own receipt and expose
// the stage and log name, never arbitrary build output or Compose settings.
function finalReceipt(rows, directory = process.env.SISTERS_PROD_DIR || '/sisters-prod') {
  const pending = rows.findLast(m => m.role === 'assistant' &&
    m.text.includes('—— 开发回执 ——') && m.text.includes('[deploy] PENDING '));
  const stamp = pending?.text.match(/\[deploy\] PENDING (\d{8}-\d{6}) helper started/)?.[1];
  if (!stamp) return;
  const prefix = '自部署验收 ' + stamp + ' ';
  if (rows.some(m => m.role === 'assistant' && m.text.startsWith(prefix))) return;
  let result;
  try { result = fs.readFileSync(path.join(directory, '.deploy-result'), 'utf8').trim(); }
  catch { return; }
  const success = result.match(/^OK (\S+) [a-f0-9]+ HTTP 200 [a-f0-9]{64}$/);
  if (success?.[1] === stamp) return prefix + '已上线，站点和脚本校验通过。';
  const failure = result.match(/^FAILED (\w+) exit=(\d+) log=\.deploy-([\d-]+)\.log, rolling back\n(ROLLED BACK|ROLLBACK FAILED) ([\d-]+)$/);
  if (failure?.[3] === stamp && failure[5] === stamp)
    return prefix + '失败，阶段 ' + failure[1] + '，退出码 ' + failure[2] +
      (failure[4] === 'ROLLED BACK' ? '，已回滚。' : '，回滚失败。') + '日志 .deploy-' + stamp + '.log';
}
module.exports = { finalReceipt };
