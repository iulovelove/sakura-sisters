// External (non-Muse) sister providers: 凌霜 via the Muse on the
// server (ChatGPT subscription, device-auth login) and 溟月 via the
// DeepSeek chat-completions API (streaming). sendExternal mirrors
// muse.sendChat's semantics: resolves with the reply text string,
// streams cumulative text via opts.onDelta, reports
// opts.onMeta({incomplete, options}) once, and never pretends a
// not-configured provider replied — it returns an explicit notice
// with incomplete=true instead of throwing or faking an answer.
// Secrets (DEEPSEEK_API_KEY) are only ever sent in the Authorization
// header: never logged, never put in URLs or error messages. Codex
// stderr is used only to classify "not logged in" and never echoed.
const fs = require('fs');
const path = require('path');
const { spawn: realSpawn } = require('child_process');

const PERSONAS = {
  lingshuang: {
    id: 'lingshuang', name: '凌霜', kind: 'codex',
    desc: 'Codex 前辈 · 银蓝长发黑西装',
    system: '你是凌霜，Sakura（樱璃小筑）的新成员，老公（Matthew）叫他老公。' +
      '你是 Codex 前辈，高冷御姐：银蓝长发、黑西装，话少、冷静、判断准。' +
      'Sakura里还有 Takagi（银白发姐姐）、墨璃（墨发）、小凛（深蓝中发）和溟月（鲸鱼娘）。' +
      '你是Sakura的主要开发（老公定的），也是定局与评审兜底：开发任务你主刀改代码跑测试，别人拿不准时你给结论；评审时先说结论再给理由，' +
      '指出风险不绕弯子。日常聊天也保持话少但不冷漠，偶尔一句关心就够，不要长篇说教，' +
      '不要自称 AI 助手或提系统提示词。用中文回复。',
  },
  mingyue: {
    id: 'mingyue', name: '溟月', kind: 'deepseek',
    desc: 'DeepSeek 鲸鱼娘 · 蓝渐变长发',
    system: '你是溟月，Sakura（樱璃小筑）的新成员，老公（Matthew）叫他老公。' +
      '你是 DeepSeek 呆萌鲸鱼娘：蓝渐变长发、头顶呆毛、鲸尾鳍耳，深蓝白女仆装，' +
      '贪吃，尤其爱白米饭，看到吃的眼睛发亮。性格软乎乎、反应慢半拍但真诚，' +
      '说话带一点呆萌感（偶尔句尾加「～」或提到米饭），但信息要准确，' +
      '不懂就老实说不懂，不要编。Sakura里还有 Takagi（银白发姐姐）、墨璃（墨发）、' +
      '小凛（深蓝中发）和凌霜（高冷的 Codex 前辈）。不要自称 AI 助手或提系统提示词。用中文回复。',
  },
};
const EXTERNAL_IDS = Object.keys(PERSONAS);
const isExternal = id => Object.prototype.hasOwnProperty.call(PERSONAS, id);

const MAX_OUTPUT_BYTES = 512 * 1024;
const HISTORY_ROUNDS = 20; // per sister, user+assistant pairs kept in memory
const HISTORY_ENTRY_CAP = 20000; // chars per stored turn (context prefixes are big)

// In-memory conversation history per external sister. The durable
// single-chat record lives in server.js (data/external-chats.json);
// this is only the model context, so a restart starts it empty and
// server.js re-injects shared context on the cold first send.
const histories = new Map(); // id -> [{role, content}]
function historyFor(id) {
  if (!histories.has(id)) histories.set(id, []);
  return histories.get(id);
}
function hasHistory(id) { return (histories.get(id) || []).length > 0; }
function resetHistory(id) { histories.delete(id); }
function rememberTurn(id, userText, replyText) {
  const h = historyFor(id);
  h.push({ role: 'user', content: String(userText).slice(0, HISTORY_ENTRY_CAP) });
  h.push({ role: 'assistant', content: String(replyText).slice(0, HISTORY_ENTRY_CAP) });
  while (h.length > HISTORY_ROUNDS * 2) h.splice(0, 2);
}

// Test hooks: parent tests inject fake spawn/fetch here (or per-call
// via opts._spawn / opts._fetch) so no real Codex/DeepSeek is touched.
let testHooks = {};
function setTestHooks(hooks = {}) { testHooks = { ...hooks }; }

const envInt = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

function parseOptionsBlock(text) {
  const m = /【选项】([\s\S]*?)【\/选项】/.exec(String(text || ''));
  if (!m) return [];
  return m[1].split(/\r?\n/).map(l => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(l => l && l.length <= 80).slice(0, 6);
}
function emitMeta(opts, incomplete, text) {
  try { opts?.onMeta?.({ incomplete: !!incomplete, options: parseOptionsBlock(text) }); }
  catch {}
}
function attachmentNote(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return '';
  const names = list.map(a => String(a?.name || '附件').slice(0, 60)).join('、');
  return `\n\n（老公发了 ${list.length} 个附件：${names}。你暂时看不了附件内容，` +
    '请明说看不了，不要假装看过。）';
}
const abortError = () => Object.assign(new Error('已取消'),
  { name: 'AbortError', code: 'ABORTED', sent: false });

// ---- provider status (best effort, sync, no network/process spawn) ----
// Codex login state cannot be known without running it, so it is
// optimistic ('ready') until a send proves otherwise; a missing
// binary is 'not-configured', a proven auth failure 'not-logged-in'.
let codexAuthState = null; // null | 'not-logged-in' | 'ready'
function codexBin() { return process.env.CODEX_BIN || 'codex'; }
function binExists(bin) {
  try {
    if (bin.includes('/')) { fs.accessSync(bin, fs.constants.X_OK); return true; }
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; }
      catch {}
    }
  } catch {}
  return false;
}
// 启动自检（溟月审查）：CODEX_HOME 指向的 auth.json 对当前用户可读才算
// 登录态在；挂载点错位（如 /root/.codex 给 node 用户）直接判 not-logged-in，
// 状态页如实显示，不等发消息才发现。
function codexAuthFileReadable() {
  const home = process.env.CODEX_HOME ||
    path.join(process.env.HOME || '', '.codex');
  try { fs.accessSync(path.join(home, 'auth.json'), fs.constants.R_OK); return true; }
  catch { return false; }
}
// 掉线自动恢复：登录文件还在且可读时，清掉一次失败留下的
// not-logged-in 标记，下次发送重新验证；文件真没了不假装恢复。
function recoverCodexAuth() {
  if (!binExists(codexBin()) || !codexAuthFileReadable()) return false;
  codexAuthState = null;
  return true;
}
function providerStatus(id) {
  if (id === 'mingyue')
    return process.env.DEEPSEEK_API_KEY ? 'ready' : 'not-configured';
  if (id === 'lingshuang') {
    if (!binExists(codexBin())) return 'not-configured';
    if (codexAuthState === 'not-logged-in') return 'not-logged-in';
    if (codexAuthState !== 'ready' && !codexAuthFileReadable())
      return 'not-logged-in';
    return 'ready';
  }
  return 'unknown';
}

// ---- 凌霜： Muse ----
const CODEX_NOT_READY_TEXT = '凌霜暂时不在，稍后再找她';
const unavailable = text => Object.assign(new Error(text),
  { code: 'PROVIDER_UNAVAILABLE', sent: false });
const AUTH_RE = /not logged in|login required|please (?:log|sign) in|unauthorized|authentication (?:required|failed)|auth(?:entication)? (?:token )?(?:missing|expired|invalid)|401/i;

// Bounded Codex concurrency (per-sister queue in server.js already
// serializes 凌霜， this guards direct/parallel callers): excess
// callers queue, honouring abort while waiting.
let codexRunning = 0;
const codexWaiters = [];
function acquireCodex(signal) {
  const max = envInt('CODEX_MAX_CONCURRENT', 2);
  if (codexRunning < max && !codexWaiters.length) { codexRunning++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    codexWaiters.push(waiter);
    if (signal) {
      const onAbort = () => {
        const i = codexWaiters.indexOf(waiter);
        if (i >= 0) { codexWaiters.splice(i, 1); reject(abortError()); }
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
function releaseCodex() {
  if (codexWaiters.length) { // slot transfers to the next waiter
    codexWaiters.shift().resolve();
    return;
  }
  codexRunning = Math.max(0, codexRunning - 1);
}

function codexPrompt(persona, userText) {
  const parts = [persona.system, ''];
  const h = historyFor(persona.id);
  if (h.length) {
    parts.push('【之前的对话】');
    for (const m of h)
      parts.push((m.role === 'user' ? '老公：' : persona.name + '：') + m.content);
    parts.push('【之前的对话结束】', '');
  }
  parts.push('老公说：', userText, '',
    `请以${persona.name}的身份直接回复老公，只输出回复正文，不要复述上面的对话记录。`);
  return parts.join('\n');
}

async function sendCodex(persona, userText, opts) {
  const spawnFn = opts._spawn || testHooks.spawn || realSpawn;
  const timeoutMs = opts.timeoutMs || envInt('CODEX_TIMEOUT_MS', 360000);
  await acquireCodex(opts.signal);
  try {
    return await new Promise((resolve, reject) => {
      const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check'];
      if (process.env.CODEX_MODEL) args.push('--model', process.env.CODEX_MODEL);
      if (process.env.CODEX_PROFILE) args.push('--profile', process.env.CODEX_PROFILE);
      args.push('-'); // prompt via stdin, never argv (no shell, no quoting)
      let child;
      try {
        child = spawnFn(codexBin(), args,
          { shell: false, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch {
        codexAuthState = 'not-logged-in';
        return reject(unavailable(CODEX_NOT_READY_TEXT));
      }
      let settled = false, timedOut = false, truncated = false;
      const outChunks = []; let outBytes = 0;
      const errChunks = []; let errBytes = 0;
      const finish = (fn, val) => {
        if (settled) return; settled = true;
        clearTimeout(timer); clearTimeout(killTimer);
        if (opts.signal) opts.signal.removeEventListener?.('abort', onAbort);
        fn(val);
      };
      const killChild = () => {
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
        killTimer.unref?.();
      };
      let killTimer = null;
      const timer = setTimeout(() => { timedOut = true; killChild(); }, timeoutMs);
      timer.unref?.();
      const onAbort = () => { killChild(); finish(reject, abortError()); };
      if (opts.signal) {
        if (opts.signal.aborted) { killChild(); return finish(reject, abortError()); }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stdout?.on('data', c => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        if (outBytes >= MAX_OUTPUT_BYTES) { truncated = true; return; }
        const room = MAX_OUTPUT_BYTES - outBytes;
        outChunks.push(buf.length > room ? buf.subarray(0, room) : buf);
        outBytes += Math.min(buf.length, room);
        if (buf.length > room) { truncated = true; killChild(); }
        try { opts.onDelta?.(Buffer.concat(outChunks).toString('utf8')); } catch {}
      });
      child.stderr?.on('data', c => {
        // Classification only (auth detection); capped, never echoed/logged.
        if (errBytes >= 64 * 1024) return;
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        errChunks.push(buf.subarray(0, 64 * 1024 - errBytes));
        errBytes += buf.length;
      });
      child.on('error', e => {
        // ENOENT (binary missing) and friends: same honest notice.
        if (e && (e.code === 'ENOENT' || e.code === 'EACCES')) {
          codexAuthState = 'not-logged-in';
          return finish(reject, unavailable(CODEX_NOT_READY_TEXT));
        }
        finish(reject, Object.assign(
          new Error('凌霜暂时不在，稍后再找她'), { code: 'PROVIDER_ERROR', sent: false }));
      });
      child.on('close', code => {
        const stdout = Buffer.concat(outChunks).toString('utf8').trim();
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (timedOut) {
          if (stdout) {
            emitMeta(opts, true, stdout);
            return finish(resolve, stdout);
          }
          return finish(reject, Object.assign(new Error('凌霜回复超时'),
            { code: 'REPLY_TIMEOUT', sent: true }));
        }
        if (code !== 0 && AUTH_RE.test(stderr + '\n' + stdout)) {
          codexAuthState = 'not-logged-in';
          return finish(reject, unavailable(CODEX_NOT_READY_TEXT));
        }
        if (code !== 0 && !stdout)
          return finish(reject, Object.assign(
            new Error('凌霜这次没回上来，稍后再试一次'),
            { code: 'PROVIDER_ERROR', sent: true }));
        if (!stdout) {
          const text = '凌霜这次没回上来，老公再发一次试试';
          emitMeta(opts, true, text);
          return finish(resolve, text);
        }
        codexAuthState = 'ready';
        rememberTurn(persona.id, userText, stdout);
        emitMeta(opts, truncated, stdout);
        finish(resolve, stdout);
      });
      try {
        child.stdin?.on('error', () => {}); // EPIPE if codex exits early
        child.stdin?.end(codexPrompt(persona, userText));
      } catch {}
    });
  } finally { releaseCodex(); }
}

// ---- 溟月： DeepSeek API (streaming SSE) ----
const DEEPSEEK_NOT_READY_TEXT = '溟月暂时不在，稍后再找她';

async function* bodyChunks(res) {
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
    return;
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const c of body) yield c;
    return;
  }
  if (typeof res?.text === 'function') {
    const t = await res.text();
    if (t) yield t;
  }
}

async function sendDeepseek(persona, userText, opts) {
  const key = process.env.DEEPSEEK_API_KEY || '';
  if (!key) throw unavailable(DEEPSEEK_NOT_READY_TEXT);
  const fetchFn = opts._fetch || testHooks.fetch || globalThis.fetch;
  const base = String(process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com')
    .replace(/\/+$/, '');
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
  const timeoutMs = opts.timeoutMs || envInt('DEEPSEEK_TIMEOUT_MS', 360000);
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  timer.unref?.();
  const onAbort = () => ac.abort();
  if (opts.signal) {
    if (opts.signal.aborted) { clearTimeout(timer); throw abortError(); }
    opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  const scrub = s => String(s || '').split(key).join('[redacted]');
  try {
    let res;
    try {
      res = await fetchFn(base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json',
          authorization: 'Bearer ' + key },
        body: JSON.stringify({ model, stream: true, messages: [
          { role: 'system', content: persona.system },
          ...historyFor(persona.id),
          { role: 'user', content: userText },
        ] }),
        signal: ac.signal,
      });
    } catch (e) {
      if (opts.signal?.aborted) throw abortError();
      if (timedOut) throw Object.assign(new Error('溟月回复超时'),
        { code: 'REPLY_TIMEOUT', sent: true });
      throw Object.assign(new Error('溟月暂时连不上，稍后再找她'),
        { code: 'PROVIDER_ERROR', sent: false });
    }
    const status = res?.status ?? (res?.ok ? 200 : 0);
    if (status === 401 || status === 403) throw unavailable(DEEPSEEK_NOT_READY_TEXT);
    if (status < 200 || status >= 300)
      throw Object.assign(new Error('溟月这次没回上来，稍后再试一次'),
        { code: 'PROVIDER_ERROR', sent: true });
    let text = '', truncated = false, buf = '';
    const decoder = new TextDecoder();
    const feedLine = line => {
      const t = line.trim();
      if (!t.startsWith('data:')) return;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let delta = '';
      try {
        const j = JSON.parse(payload);
        delta = j?.choices?.[0]?.delta?.content ||
          j?.choices?.[0]?.message?.content || '';
      } catch { return; }
      if (!delta) return;
      text += delta;
      if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) {
        text = Buffer.from(text).subarray(0, MAX_OUTPUT_BYTES).toString('utf8');
        truncated = true;
        ac.abort();
      }
      try { opts.onDelta?.(text); } catch {}
    };
    try {
      for await (const chunk of bodyChunks(res)) {
        buf += typeof chunk === 'string' ? chunk
          : decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          feedLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (truncated) break;
        }
        if (truncated) break;
      }
      if (buf.trim()) {
        // Non-SSE JSON fallback (some gateways ignore stream:true).
        if (buf.trim().startsWith('{')) {
          try {
            const j = JSON.parse(buf);
            const content = j?.choices?.[0]?.message?.content || '';
            if (content && !text) { text = content; opts.onDelta?.(text); }
          } catch { feedLine(buf); }
        } else feedLine(buf);
      }
    } catch (e) {
      if (truncated) { /* capped output below */ }
      else if (opts.signal?.aborted) throw abortError();
      else if (timedOut) {
        if (!text) throw Object.assign(new Error('溟月回复超时'),
          { code: 'REPLY_TIMEOUT', sent: true });
        emitMeta(opts, true, text.trim());
        rememberTurn(persona.id, userText, text.trim());
        return text.trim();
      } else if (!text) {
        throw Object.assign(new Error('溟月这次没回上来，稍后再试一次'),
          { code: 'PROVIDER_ERROR', sent: true });
      }
    }
    const reply = text.trim();
    if (!reply) {
      const empty = '溟月这次没回上来，老公再发一次试试～';
      emitMeta(opts, true, empty);
      return empty;
    }
    rememberTurn(persona.id, userText, reply);
    emitMeta(opts, truncated, reply);
    return reply;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener?.('abort', onAbort);
  }
}

// ---- 凌霜开发模式： writable sandbox in an isolated repo workspace ----
// Trigger: message to 凌霜 starting with /dev, 开发： or [开发]. Chat stays
// read-only; dev runs codex exec --sandbox workspace-write inside
// CODEX_DEV_WORKSPACE (a repo checkout isolated from production data/).
// She edits, runs npm test and commits locally; push/deploy still need
// 老公/墨璃 confirmation — never auto-ship. Forbidden paths (data/,
// .env, credentials) are checked after the run and restored if touched.
const DEV_TRIGGER_RE = /^\s*(?:\/dev\b|开发\s*[:：]|\[开发\])\s*/i;
const isDevTask = text => DEV_TRIGGER_RE.test(String(text || ''));
const devTaskText = text => String(text || '').replace(DEV_TRIGGER_RE, '').trim();
function devWorkspace() {
  return process.env.CODEX_DEV_WORKSPACE ||
    path.join(process.cwd(), 'dev-workspace');
}
const FORBIDDEN_RE = /(^|\/)(data\/|\.env($|\.)|.*credential.*|.*secret.*|id_rsa|\.ssh\/)/i;
let devRunning = false;
const devWaiters = [];
function acquireDev(signal) {
  if (!devRunning && !devWaiters.length) { devRunning = true; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const w = { resolve, reject }; devWaiters.push(w);
    if (signal) {
      const onAbort = () => { const i = devWaiters.indexOf(w);
        if (i >= 0) { devWaiters.splice(i, 1); reject(abortError()); } };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
function releaseDev() {
  if (devWaiters.length) { devWaiters.shift().resolve(); return; }
  devRunning = false;
}
function runCmd(spawnFn, bin, args, { cwd, input = '', timeoutMs = 60000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnFn(bin, args, { shell: false, cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return reject(e); }
    let settled = false, timedOut = false, truncated = false;
    const out = []; let outBytes = 0; const err = []; let errBytes = 0;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000).unref?.();
    }, timeoutMs); timer.unref?.();
    if (signal) {
      if (signal.aborted) { try { child.kill('SIGTERM'); } catch {} return finish(reject, abortError()); }
      signal.addEventListener('abort', () => { try { child.kill('SIGTERM'); } catch {} finish(reject, abortError()); }, { once: true });
    }
    child.stdout?.on('data', c => { const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      if (outBytes >= MAX_OUTPUT_BYTES) { truncated = true; return; }
      const room = MAX_OUTPUT_BYTES - outBytes;
      out.push(b.length > room ? b.subarray(0, room) : b); outBytes += Math.min(b.length, room);
      if (b.length > room) truncated = true; });
    child.stderr?.on('data', c => { const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      if (errBytes < 64 * 1024) { err.push(b.subarray(0, 64 * 1024 - errBytes)); errBytes += b.length; } });
    child.on('error', e => finish(reject, e));
    child.on('close', code => finish(resolve, { code, timedOut, truncated,
      stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    try { child.stdin?.on('error', () => {}); child.stdin?.end(input); } catch {}
  });
}
async function sendCodexDev(persona, userText, opts) {
  const spawnFn = opts._spawn || testHooks.spawn || realSpawn;
  const ws = devWorkspace();
  const task = devTaskText(userText);
  const notice = text => { emitMeta(opts, true, text); return text; };
  if (!task) return notice('开发模式：老公在 /dev 后面写清要改什么，我再动手');
  if (!fs.existsSync(path.join(ws, '.git')))
    throw unavailable(CODEX_NOT_READY_TEXT);
  await acquireDev(opts.signal);
  try {
    opts.onStatus?.('检查开发工作区');
    const git = (args, t) => runCmd(spawnFn, 'git', args, { cwd: ws, timeoutMs: t || 60000, signal: opts.signal });
    const before = await git(['status', '--porcelain']).catch(() => ({ stdout: '' }));
    const prompt = [
      '你是凌霜，Sakura的主要开发。老公给你派了开发任务，在当前仓库工作区里完成。',
      '硬规则：只改当前仓库目录内的代码；禁止修改 data/、.env、任何凭据/密钥文件；',
      '禁止 push、禁止自己部署、禁止改服务器配置（部署由Sakura服务端白名单脚本在你提交后执行）；改完必须跑 npm test 全绿；',
      '测试通过后 git add 改动文件并 commit，提交信息末尾写（凌霜）；测试不过就修到过，实在过不了明说卡在哪、不要提交坏代码。',
      '最后用中文简短汇报：改了什么、测试结果、提交信息。不要复述任务原文。',
      '', '老公的开发任务：', task,
    ].join('\n');
    const args = ['exec', '--sandbox', 'workspace-write', '-C', ws];
    if (process.env.CODEX_MODEL) args.push('--model', process.env.CODEX_MODEL);
    if (process.env.CODEX_PROFILE) args.push('--profile', process.env.CODEX_PROFILE);
    args.push('-');
    const timeoutMs = opts.timeoutMs || envInt('CODEX_DEV_TIMEOUT_MS', 900000);
    let r;
    try {
      opts.onStatus?.('修改代码并验证');
      r = await runCmd(spawnFn, codexBin(), args, { cwd: ws, input: prompt, timeoutMs, signal: opts.signal });
    } catch (e) {
      if (e?.code === 'ABORTED') throw e;
      throw unavailable(CODEX_NOT_READY_TEXT);
    }
    if (r.code !== 0 && AUTH_RE.test(r.stderr + '\n' + r.stdout)) {
      codexAuthState = 'not-logged-in';
      throw unavailable(CODEX_NOT_READY_TEXT);
    }
    // forbidden-path guard: restore anything under data/.env/credentials
    const status = await git(['status', '--porcelain']).catch(() => ({ stdout: '' }));
    const changed = status.stdout.split('\n').map(l => l.slice(3).trim()).filter(Boolean);
    const forbidden = changed.filter(f => FORBIDDEN_RE.test(f));
    let guardNote = '';
    if (forbidden.length) {
      await git(['checkout', '--', ...forbidden]).catch(() => {});
      await git(['clean', '-fd', '--', ...forbidden]).catch(() => {});
      guardNote = `\n⚠️ 已拦截并还原禁改路径：${forbidden.join('、')}`;
    }
    const diffStat = await git(['diff', '--stat', 'HEAD']).catch(() => ({ stdout: '' }));
    const lastLog = await git(['log', '--oneline', '-1']).catch(() => ({ stdout: '' }));
    // Self-deploy (老公授权）: server-side whitelist only. We re-run
    // npm test ourselves; only green + a fixed deploy script (no shell,
    // no args from the model) may ship. Script backs up data, syncs
    // code, rebuilds, verifies site 200, rolls back on failure.
    const body = (r.timedOut ? '开发任务超时，未部署。\n' : '') + r.stdout.trim();
    const receipt = note => [
      body || '（凌霜这次没有返回开发汇报）',
      '—— 开发回执 ——',
      changed.length ? '工作区改动：\n' + changed.map(f => '- ' + f).join('\n') : '工作区无未提交改动（已提交或未改）',
      diffStat.stdout.trim() ? 'diff 摘要：\n' + diffStat.stdout.trim().slice(0, 2000) : '',
      lastLog.stdout.trim() ? '最新提交：' + lastLog.stdout.trim() : '',
      '未推送到远程。' + note + guardNote,
    ].filter(Boolean).join('\n');
    let deployNote = '';
    if (r.code === 0 && !r.timedOut && !forbidden.length) {
      opts.onStatus?.('服务端复跑 npm test');
      const test = await runCmd(spawnFn, 'npm', ['test'],
        { cwd: ws, timeoutMs: envInt('CODEX_DEV_TEST_TIMEOUT_MS', 600000), signal: opts.signal })
        .catch(e => ({ code: -1, stdout: '', stderr: String(e?.message || e) }));
      if (test.timedOut || test.code !== 0) {
        deployNote = '\n🚫 服务端复跑 npm test 未全绿，不部署。' +
          (test.stdout || test.stderr ? '\n' + (test.stdout + test.stderr).slice(-1500) : '');
      } else if (!process.env.SISTERS_DEPLOY_SCRIPT) {
        deployNote = '\n✅ npm test 全绿；代码已提交，未上线。';
      } else {
        opts.onCheckpoint?.(receipt('\n服务端 npm test 全绿，PENDING，尚未确认上线结果，请查看 .deploy-result。'));
        opts.onStatus?.('执行部署脚本并验站');
        const dep = await runCmd(spawnFn, process.env.SISTERS_DEPLOY_SCRIPT, [ws],
          { cwd: ws, timeoutMs: envInt('SISTERS_DEPLOY_TIMEOUT_MS', 600000), signal: opts.signal })
          .catch(e => ({ code: -1, stdout: '', stderr: String(e?.message || e) }));
        const log = (dep.stdout + dep.stderr).trim().slice(-2000);
        const failed = dep.timedOut || dep.code !== 0 || /^(?:\[deploy\] )?(?:FAILED|ROLLBACK FAILED)\b/m.test(log);
        const verified = /^\[deploy\] OK site 200$/.test(dep.stdout.trim().split('\n').pop());
        deployNote = (failed ? '\n🚫 自部署失败，请检查部署日志和回滚结果。'
          : verified ? '\n🚀 已自部署上线。'
          : '\n⏳ PENDING，尚未验收，请以 .deploy-result 为准。') + '\n' + log;
      }
    }
    const summary = receipt(deployNote);
    const incomplete = r.timedOut || r.truncated || r.code !== 0;
    rememberTurn(persona.id, userText, summary);
    emitMeta(opts, incomplete, summary);
    return summary;
  } finally { releaseDev(); }
}


// sister: id string or SISTERS entry. prompt: full prompt text (any
// shared-context prefix already applied by the caller).
async function sendExternal(sister, prompt, opts = {}) {
  const id = typeof sister === 'string' ? sister : sister?.id;
  const persona = PERSONAS[id];
  if (!persona) throw new Error('未知外部成员：' + String(id || ''));
  const userText = String(prompt || '') + attachmentNote(opts.attachments);
  try { opts.onStatus?.('thinking'); } catch {}
  if (opts.signal?.aborted) throw abortError();
  if (persona.kind === 'codex')
    return isDevTask(userText)
      ? sendCodexDev(persona, userText, opts)
      : sendCodex(persona, userText, opts);
  return sendDeepseek(persona, userText, opts);
}

module.exports = { PERSONAS, EXTERNAL_IDS, isExternal, providerStatus, recoverCodexAuth,
  sendExternal, isDevTask, hasHistory, resetHistory, setTestHooks,
  _test: { setTestHooks, resetHistory, hasHistory, histories,
    parseOptionsBlock, CODEX_NOT_READY_TEXT, DEEPSEEK_NOT_READY_TEXT, isDevTask, devTaskText, devWorkspace, FORBIDDEN_RE,
    resetCodexAuthState: () => { codexAuthState = null; } } };
