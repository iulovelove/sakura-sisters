'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function dataDirectory(config = process.env.DATA_DIR) {
  const dir = path.resolve(__dirname, '..', config?.trim() ||
    (process.env.NODE_ENV === 'production' ? '/data' : 'data'));
  // 旧版回滚可能删除了 /data 所绑定的目录。只在挂载失效时使用生产目录中的新目录。
  if (dir === '/data' && fs.existsSync('/sisters-prod/data') &&
      !fs.statSync(dir, { throwIfNoEntry: false })?.nlink) return '/sisters-prod/data';
  return dir;
}

function atomicWrite(file, bytes, backup = false, retry = true) {
  const tmp = file + '.tmp-' + randomUUID();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    if (backup && fs.existsSync(file)) {
      try { fs.copyFileSync(file, file + '.bak'); } catch {}
    }
    fs.renameSync(tmp, file);
    return true;
  } catch (cause) {
    try { fs.unlinkSync(tmp); } catch {}
    // A directory replacement or cleanup can invalidate the temp path after mkdir.
    if (retry && cause.code === 'ENOENT') return atomicWrite(file, bytes, backup, false);
    console.error('[storage]', file, cause.syscall, cause.code);
    throw Object.assign(new Error(cause.code === 'ENOSPC'
      ? '存储空间不足，保存失败，请清理空间后重试'
      : '保存失败，请检查数据目录挂载和写入权限后重试', { cause }), { status: 503 });
  }
}
module.exports = { dataDirectory, atomicWrite };
