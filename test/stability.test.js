// Stability regressions: sync must settle, sends must survive transient
// network failure via idempotent reattach, SW reload must not kill sends.
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
// api timeout + GET retry + friendly error
assert(app.includes('AbortSignal.timeout(timeoutMs)'), 'api timeout');
assert(app.includes("method === 'GET' ? 5 : 1"), 'GET retry only, through deploy window');
assert(app.includes('SakuraChat.friendlyError'), 'friendly error mapping (sakura.js)');
assert(!app.includes("toast('发送失败：' + e.message)"), 'no raw error toast');
// sync: parallel, incremental, capped, backoff, hidden pause, settles
assert(app.includes('Promise.allSettled(jobs)'), 'parallel sisters');
assert(app.includes('lastSyncSig'), 'incremental history');
assert(app.includes('sleepMs(30000)'), 'sync hard cap');
assert(app.includes('warmFailStreak'), 'sync backoff');
assert(app.includes("setSyncState(failed ? '同步未完成"), 'sync settles with state');
assert(!app.includes('await loadSessions(s.id, undefined, { quiet: true });\n      if (currentSession[s.id]) await loadHistory'), 'no sequential warm');
// sse retry same body + stall watchdog
assert(app.includes('maxAttempts'), 'sse retries');
assert(app.includes('连接停滞'), 'sse stall watchdog');
// SW reload deferred while busy
assert(app.includes('if (busy) return setTimeout(tryReload, 2000)'), 'SW reload defer');
// server: replay, health, graceful, cache, keepalive, slow log
assert(srv.includes('replayRound'), 'round replay');
assert(srv.includes("p === '/healthz'"), 'health endpoint');
assert(srv.includes('gracefulShutdown'), 'graceful shutdown');
assert(srv.includes('listSessionsCached'), 'sessions cache');
assert(srv.includes('setInterval(warmConns, 4 * 60e3)'), 'conn keepalive');
assert(srv.includes('[req]'), 'slow request log');
console.log('stability.test.js ok');
