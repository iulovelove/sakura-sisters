// 樱璃小筑 iPhone 交互原型 · 界面验收（规格 v6 第 05 章 + 首页与人物形象 H08、H11–H15，共 11 个界面场景）
// 规格：art_01MASGV9BV822QHRJAHKVA5MMS（v6）/ 画布 v4：art_01MASGPTVBTZR920EXDPXDBF94
// 引擎/状态场景 59 个见 test/iphone-behavior.test.js；合计 70 个验收场景，每个编号一个独立测试。
// 零依赖：启动本机 Chromium/Chrome/Edge 无头浏览器，经 CDP 驱动真实 DOM、布局与输入。
// 测试通过 public/iphone/app.js 顶部契约约定的 data-testid / aria 属性定位元素。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ALL = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const NAMES = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛', lingshuang: '凌霜', mingyue: '溟月' };
// 画布 v4 style.css 的离线照片基准（独立于 public/iphone 下原型自带的头像文件）：
// Takagi=--p1、墨璃=--p0、小凛=--p3、凌霜=--p4、溟月=--p2。
const V4_PHOTO_INDEX = { takagi: 1, moli: 0, xiaolin: 3, lingshuang: 4, mingyue: 2 };
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'iphone-v4');
const V4_BYTES = {};
const V4_SHA = {};
for (const id of ALL) {
  const file = path.join(FIXTURE_DIR, `${id}.jpg`);
  const buf = fs.readFileSync(file);
  assert.ok(buf[0] === 0xff && buf[1] === 0xd8, `画布 v4 ${id} 离线照片应为 JPEG 基准`);
  V4_BYTES[id] = buf;
  V4_SHA[id] = crypto.createHash('sha256').update(buf).digest('hex');
}

// 固定本地时刻，避免时区影响 HH:MM。
function at(h, m) { return new Date(2026, 11, 27, h, m, 0, 0).getTime(); }

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* ───────────────────────── 静态服务与模拟图片 ───────────────────────── */

const STATIC_ROOT = path.join(__dirname, '..', 'public', 'iphone');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch (e) { res.writeHead(400); res.end(); return; }
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.startsWith('/__missing/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('missing');
        return;
      }
      if (pathname.startsWith('/__v4/')) {
        const m = /^\/__v4\/([a-z]+)\.jpg$/.exec(pathname);
        if (!m || !V4_BYTES[m[1]]) {
          res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end('missing photo');
          return;
        }
        const body = V4_BYTES[m[1]];
        const delay = Math.max(0, Math.min(5000, Number(url.searchParams.get('delay') || 0) || 0));
        const send = () => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
          res.end(body);
        };
        if (delay) setTimeout(send, delay); else send();
        return;
      }
      const rel = pathname === '/' ? '/index.html' : pathname;
      const file = path.resolve(STATIC_ROOT, '.' + rel);
      if (!file.startsWith(STATIC_ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const body = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => r());
        })
      });
    });
  });
}

/* ───────────────────────── 无头浏览器 + CDP ───────────────────────── */

function findBrowser() {
  const candidates = [];
  if (process.env.IPHONE_TEST_BROWSER) candidates.push(process.env.IPHONE_TEST_BROWSER);
  const pushPlaywrightDir = (base) => {
    if (!base || !fs.existsSync(base)) return;
    let entries = [];
    try { entries = fs.readdirSync(base); } catch (e) { return; }
    for (const dir of entries.sort().reverse()) {
      if (!dir.startsWith('chromium')) continue;
      for (const rel of [
        'chrome-win/headless_shell.exe', 'chrome-win/chrome.exe',
        'chrome-linux/headless_shell', 'chrome-linux64/headless_shell',
        'chrome-linux/chrome', 'chrome-linux64/chrome',
        'chrome-mac/headless_shell', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'
      ]) candidates.push(path.join(base, dir, rel));
    }
  };
  if (process.platform === 'win32') {
    pushPlaywrightDir(path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'));
    for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (!base) continue;
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    pushPlaywrightDir(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    pushPlaywrightDir(path.join(os.homedir(), '.cache', 'ms-playwright'));
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code})`));
      else resolve(msg.result || {});
    });
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }
  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
}

async function launchBrowser() {
  const exe = findBrowser();
  assert.ok(exe, '找不到可用的 Chromium/Chrome/Edge（可用 IPHONE_TEST_BROWSER 指定浏览器路径）');
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iphone-ui-'));
  const args = [
    '--remote-debugging-port=0', `--user-data-dir=${userDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--disable-dev-shm-usage', '--no-sandbox', '--mute-audio', '--window-size=800,900', 'about:blank'
  ];
  if (!/headless_shell/i.test(path.basename(exe))) args.unshift('--headless=new');
  const child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动无头浏览器超时：${stderr.slice(-500)}`)), 15000);
    child.stderr.on('data', () => {
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`无头浏览器提前退出（${code}）：${stderr.slice(-500)}`)); });
  });
  const port = new URL(wsUrl).port;
  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page');
    } catch (e) { /* 浏览器尚未就绪 */ }
    if (!page) await sleep(50);
  }
  assert.ok(page, '未能连接到无头浏览器页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败'))); });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return {
    cdp,
    close: async () => {
      try { ws.close(); } catch (e) { /* ignore */ }
      try { child.kill(); } catch (e) { /* ignore */ }
      await sleep(80);
      try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) { /* Windows 可能仍占用 */ }
    }
  };
}

/* ───────────────────────── 页面驱动helpers ───────────────────────── */

async function evaluate(cdp, fn, ...args) {
  const expression = `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`;
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) {
    const ex = res.exceptionDetails.exception;
    const desc = (ex && (ex.description || ex.value)) || res.exceptionDetails.text || '未知异常';
    throw new Error(`页面脚本异常：${desc}`);
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(cdp, fn, args, opts) {
  const timeout = (opts && opts.timeout) || 5000;
  const label = (opts && opts.label) || '条件';
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await evaluate(cdp, fn, ...(args || []));
      if (value) return value;
    } catch (e) {
      lastErr = e;
    }
    await sleep(25);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（最后错误：${lastErr.message}）` : ''}`);
}

async function openPage(ctx, opts) {
  const { cdp, baseUrl } = ctx;
  ctx.navSeq = (ctx.navSeq || 0) + 1;
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: opts.width || 393, height: opts.height || 852, deviceScaleFactor: 1, mobile: true
  });
  await cdp.send('Page.navigate', {
    url: `${baseUrl}/index.html?test=1&case=${encodeURIComponent(opts.id)}&n=${ctx.navSeq}`
  });
  await waitFor(cdp, () => document.readyState === 'complete' && !!window.IphoneApp && !!window.IphoneEngine && !!document.getElementById('app'),
    [], { timeout: 10000, label: '页面加载' });
  await evaluate(cdp, () => {
    window.__ui = {
      log: { requests: [], lookups: [], syncCalls: 0 },
      mount(config) {
        const log = window.__ui.log;
        const service = {
          requests: log.requests,
          lookups: log.lookups,
          send(req) { log.requests.push(JSON.parse(JSON.stringify(req))); },
          lookup(q) { log.lookups.push(JSON.parse(JSON.stringify(q))); },
          listSessions(id) {
            log.sessionLists = log.sessionLists || 0;
            log.sessionLists++;
            return Promise.resolve([
              { id: 's-' + id + '-primary', title: '主聊天', isPrimary: true, updatedAt: Date.now() - 60000 },
              { id: 's-' + id + '-older', title: '旧对话', updatedAt: Date.now() - 3600000 }
            ]);
          },
          currentSession() { return 's-moli-primary'; },
          openSession(memberId, sessionId) {
            log.switchSession = { memberId, sessionId };
            return Promise.resolve([
              { id: 'h-' + sessionId + '-1', role: 'user', text: '旧对话里的问题', ts: Date.now() - 7200000 },
              { id: 'h-' + sessionId + '-2', role: 'assistant', memberId, text: '旧对话里的回答', ts: Date.now() - 7100000 }
            ]);
          },
          statusBoard() {
            return Promise.resolve({
              board: [{ id: 'takagi', name: 'Takagi', hasCookie: true,
                quota: { planLabel: 'Pro', value: '80%', subtext: '剩余额度', usedPercent: 20 },
                sessionCount: 2, recent: { title: '主聊天' } }],
              usage: [{ day: '2026-12-27', takagi: { sends: 3, chars: 90 } }],
              memoryCards: 2, openTasks: 1, favorites: 4, scheduled: 5
            });
          },
          stickers() {
            return Promise.resolve([
              { id: 'stk-1', label: '收藏表情', src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }
            ]);
          },
          moments() {
            return Promise.resolve({ posts: [{
              id: 'moment-1', author: 'moli', text: '今天喝茶', createdAt: Date.now() - 60000,
              media: [{ id: 'mm-1', kind: 'image', name: '茶.jpg', src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }],
              likes: ['takagi'], comments: [{ author: 'takagi', text: '好喝' }]
            }] });
          },
          likeMoment(id, liked) {
            log.likes = (log.likes || []).concat([[id, liked]]);
            return Promise.resolve({ id: 'moment-1', author: 'moli', text: '今天喝茶', createdAt: Date.now() - 60000,
              media: [], likes: liked ? ['takagi', 'me'] : ['takagi'], comments: [] });
          },
          sync() {
            log.syncCalls++;
            if (config.syncMode === 'pending5s') {
              return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 5000));
            }
            if (config.syncMode === 'fail') return Promise.resolve({ ok: false });
            return Promise.resolve({ ok: true });
          }
        };
        const clock = {
          now: () => Date.now(),
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (id) => clearTimeout(id)
        };
        const root = document.querySelector(config.rootSelector || '#app');
        const app = window.IphoneApp.mount({
          root,
          seed: JSON.parse(JSON.stringify(config.seed || {})),
          service,
          clock,
        avatars: config.useDemoAvatars
          ? JSON.parse(JSON.stringify(window.IphoneApp.DEMO_AVATARS || {}))
          : JSON.parse(JSON.stringify(config.avatars || {}))
        });
        window.__iphoneApp = app;
        window.__ui.app = app;
        return true;
      }
    };
  });
  await sleep(15);
}

async function mount(ctx, config) {
  await evaluate(ctx.cdp, (cfg) => window.__ui.mount(cfg), config);
  await sleep(30);
}

async function rectOf(ctx, selector, label) {
  const info = await evaluate(ctx.cdp, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height,
      text: (el.textContent || '').trim()
    };
  }, selector);
  assert.ok(info, `未找到元素 ${label || selector}`);
  assert.ok(info.width > 0 && info.height > 0, `元素不可见 ${label || selector}`);
  return info;
}

async function textOf(ctx, selector, label) {
  const info = await evaluate(ctx.cdp, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return { text: (el.textContent || '').trim(), width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height };
  }, selector);
  assert.ok(info, `未找到元素 ${label || selector}`);
  return info.text;
}

async function countOf(ctx, selector) {
  return evaluate(ctx.cdp, (sel) => document.querySelectorAll(sel).length, selector);
}

async function fill(ctx, selector, value) {
  const ok = await evaluate(ctx.cdp, (sel, text) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!desc || !desc.set) return false;
    desc.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value);
  assert.ok(ok, `未找到可输入元素 ${selector}`);
  await sleep(25);
}

async function click(ctx, selector) {
  const target = await evaluate(ctx.cdp, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height,
      vw: window.innerWidth, vh: window.innerHeight
    };
  }, selector);
  assert.ok(target, `未找到可点击元素 ${selector}`);
  assert.ok(target.width > 0 && target.height > 0, `元素不可见，无法点击 ${selector}`);
  assert.ok(target.x >= 0 && target.x <= target.vw && target.y >= 0 && target.y <= target.vh,
    `元素中心不在视口内，无法点击 ${selector}`);
  await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y, button: 'none' });
  await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await sleep(30);
}

async function pressEnter(ctx) {
  await ctx.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  });
  await ctx.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  });
  await sleep(60);
}

async function waitImages(ctx, selector, minCount) {
  await waitFor(ctx.cdp, (sel, n) => {
    const imgs = Array.from(document.querySelectorAll(sel));
    return imgs.length >= n && imgs.every((img) => img.complete && img.naturalWidth > 0);
  }, [selector, minCount || 1], { timeout: 6000, label: `图片加载 ${selector}` });
}

async function openConversation(ctx, convId) {
  if (convId === 'group') {
    await click(ctx, '[data-testid="group-entry"]');
  } else {
    await click(ctx, `[data-testid="private-card"][data-member-id="${convId}"]`);
  }
  await waitFor(ctx.cdp, (id) => {
    const el = document.querySelector('[data-testid="conversation"]');
    return !!el && el.getAttribute('data-conversation-id') === id;
  }, [convId], { timeout: 3000, label: `进入会话 ${convId}` });
}

// 把页面里实际渲染的图片源取回 Node 计算 SHA-256，与画布 v4 离线照片基准逐字节比较。
// 这样即使原型换了文件名、把图片内嵌成 data URL 或只改 CSS 裁切，也骗不过基准。
const SRC_HASH_CACHE = new Map();
async function sha256OfImageSrc(ctx, src) {
  assert.ok(typeof src === 'string' && src.length > 0, '头像图片 src 非空');
  if (SRC_HASH_CACHE.has(src)) return SRC_HASH_CACHE.get(src);
  let hash;
  if (/^data:/i.test(src)) {
    const comma = src.indexOf(',');
    const meta = src.slice(5, comma);
    const payload = src.slice(comma + 1);
    const buf = /;base64/i.test(meta) ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload));
    hash = crypto.createHash('sha256').update(buf).digest('hex');
  } else {
    const abs = new URL(src, `${ctx.baseUrl}/index.html`).href;
    const res = await fetch(abs);
    assert.ok(res.ok, `无法读取头像图片 ${src}（HTTP ${res.status}）`);
    const buf = Buffer.from(await res.arrayBuffer());
    hash = crypto.createHash('sha256').update(buf).digest('hex');
  }
  SRC_HASH_CACHE.set(src, hash);
  return hash;
}

async function assertSrcUsesV4Photo(ctx, src, memberId, label) {
  const actual = await sha256OfImageSrc(ctx, src);
  assert.strictEqual(actual, V4_SHA[memberId],
    `${label} 应使用画布 v4 的 ${NAMES[memberId]} 人像（--p${V4_PHOTO_INDEX[memberId]}），而非替换插画/样图`);
}

/* ───────────────────────── 场景 ───────────────────────── */

const tests = [];
function test(id, name, fn) { tests.push({ id, name, fn }); }

/* ── 首页与人物形象（H08、H11–H15） ── */

test('H08', '溟月三种头像来源均不可用：原位显示「溟」和姓名，仍可进入会话', async (ctx) => {
  await openPage(ctx, { id: 'H08' });
  const avatars = {};
  for (const id of ALL) {
    if (id === 'mingyue') {
      avatars[id] = {
        custom: `${ctx.baseUrl}/__missing/mingyue-custom.png`,
        account: `${ctx.baseUrl}/__missing/mingyue-account.png`,
        designated: `${ctx.baseUrl}/__missing/mingyue-designated.png`
      };
    } else {
      avatars[id] = { designated: ctx.asset(id, 'designated') };
    }
  }
  await mount(ctx, { seed: {}, avatars });
  const card = '[data-testid="private-card"][data-member-id="mingyue"]';
  await waitFor(ctx.cdp, (sel) => {
    const cardEl = document.querySelector(sel);
    if (!cardEl) return false;
    const fb = cardEl.querySelector('[data-testid="avatar-slot"][data-member-id="mingyue"] [data-testid="avatar-fallback"]');
    return !!fb && (fb.textContent || '').trim() === '溟';
  }, [card], { timeout: 4000, label: '溟月头像回退占位' });
  assert.strictEqual(await textOf(ctx, `${card} [data-testid="private-name"]`), '溟月', '卡片保留姓名');
  const slot = await evaluate(ctx.cdp, (sel) => {
    const cardEl = document.querySelector(sel);
    const slotEl = cardEl && cardEl.querySelector('[data-testid="avatar-slot"][data-member-id="mingyue"]');
    if (!slotEl) return null;
    const fb = slotEl.querySelector('[data-testid="avatar-fallback"]');
    const img = slotEl.querySelector('img');
    return {
      fallback: fb ? (fb.textContent || '').trim() : null,
      fallbackVisible: !!fb && fb.getBoundingClientRect().width > 0 && fb.getBoundingClientRect().height > 0,
      hasImg: !!img
    };
  }, card);
  assert.ok(slot, '溟月卡片应有头像位');
  assert.strictEqual(slot.fallback, '溟', '原位置显示首字「溟」');
  assert.strictEqual(slot.fallbackVisible, true, '回退占位可见');
  assert.strictEqual(slot.hasImg, false, '全部来源失败后不保留坏图');
  await click(ctx, card);
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="conversation"]');
    return !!el && el.getAttribute('data-conversation-id') === 'mingyue';
  }, [], { timeout: 3000, label: '点击溟月卡片进入私聊' });
  const header = await evaluate(ctx.cdp, () => {
    const h = document.querySelector('[data-testid="chat-header"]');
    if (!h) return null;
    const fb = h.querySelector('[data-testid="avatar-slot"][data-member-id="mingyue"] [data-testid="avatar-fallback"]');
    return { text: (h.textContent || '').trim(), fallback: fb ? (fb.textContent || '').trim() : null };
  });
  assert.ok(header, '应显示会话顶部');
  assert.strictEqual(header.fallback, '溟', '会话顶部同位置仍显示「溟」');
  assert.ok(header.text.includes('溟月'), '会话顶部显示姓名');
});

test('H11', '首页默认双列人像卡，点「列表」再点「卡片」：只切布局，群置顶/次序/摘要/时间/未读不变', async (ctx) => {
  await openPage(ctx, { id: 'H11' });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  const seed = {
    history: {
      group: [{ id: 'g1', role: 'assistant', memberId: 'moli', text: '群里的新消息', ts: at(9, 38) }],
      moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '墨璃消息', ts: at(9, 40) }],
      xiaolin: [{ id: 'x1', role: 'assistant', memberId: 'xiaolin', text: '小凛消息', ts: at(9, 30) }],
      lingshuang: [{ id: 'l1', role: 'assistant', memberId: 'lingshuang', text: '凌霜消息', ts: at(9, 30) }]
    },
    unread: { group: 2, moli: 1 }
  };
  await mount(ctx, { seed, avatars });
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '首页' });

  const snapshot = () => evaluate(ctx.cdp, () => {
    const home = document.querySelector('[data-testid="home"]');
    if (!home) return null;
    const groupEl = document.querySelector('[data-testid="group-entry"]');
    const badges = document.querySelectorAll('[data-testid="private-card"] [data-testid="private-unread"]');
    const groupBadge = document.querySelector('[data-testid="group-unread"]');
    const cards = Array.from(document.querySelectorAll('[data-testid="private-card"]'));
    const gRect = groupEl ? groupEl.getBoundingClientRect() : null;
    const firstCardRect = cards[0] ? cards[0].getBoundingClientRect() : null;
    return {
      layout: home.getAttribute('data-layout'),
      groupFirst: !!(gRect && firstCardRect && gRect.top < firstCardRect.top),
      group: groupEl ? {
        text: (groupEl.innerText || '').replace(/\s+/g, ' ').trim(),
        unread: groupBadge ? (groupBadge.textContent || '').trim() : null
      } : null,
      privates: cards.map((c) => {
        const name = c.querySelector('[data-testid="private-name"]');
        const summary = c.querySelector('[data-testid="private-summary"]');
        const time = c.querySelector('[data-testid="private-time"]');
        const unread = c.querySelector('[data-testid="private-unread"]');
        const r = c.getBoundingClientRect();
        return {
          id: c.getAttribute('data-member-id'),
          name: name ? (name.textContent || '').trim() : null,
          summary: summary ? (summary.textContent || '').trim() : null,
          time: time ? (time.textContent || '').trim() : null,
          unread: unread ? (unread.textContent || '').trim() : null,
          left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width
        };
      }),
      conversationOpen: !!document.querySelector('[data-testid="conversation"]'),
      unreadTotal: window.__iphoneApp.engine.home().unreadTotal,
      scrollWidth: document.querySelector('[data-testid="home-scroll"]') ? document.querySelector('[data-testid="home-scroll"]').clientWidth : null
    };
  });

  const initial = await snapshot();
  assert.ok(initial, '首页应已渲染');
  assert.strictEqual(initial.layout, 'cards', '首页默认打开双列人像卡');
  assert.deepStrictEqual(initial.privates.map((p) => p.id), ['moli', 'xiaolin', 'lingshuang', 'takagi', 'mingyue'], '私聊按最近活动排序');
  assert.strictEqual(initial.groupFirst, true, '群聊置顶在私聊之前');
  assert.ok(initial.privates[0].unread === '1' && initial.group.unread === '2', '未读角标初始存在');

  // 双列几何：前两张卡同一行、左右并排，单卡宽度小于容器宽度的 60%。
  assert.ok(Math.abs(initial.privates[0].top - initial.privates[1].top) <= 2, '双列卡片首行顶端对齐');
  assert.ok(initial.privates[0].left !== initial.privates[1].left, '双列卡片分列左右');
  assert.ok(initial.privates[0].width < initial.scrollWidth * 0.6, '双列卡片宽度小于容器 60%');

  await click(ctx, '[data-testid="layout-list"]');
  await waitFor(ctx.cdp, () => {
    const home = document.querySelector('[data-testid="home"]');
    return !!home && home.getAttribute('data-layout') === 'list';
  }, [], { timeout: 3000, label: '切换到列表' });
  await sleep(50);
  const list = await snapshot();
  assert.strictEqual(list.layout, 'list');
  assert.strictEqual(list.groupFirst, true, '列表布局群聊仍置顶');
  assert.deepStrictEqual(list.group, initial.group, '群聊摘要/未读不变');
  const strip = (s) => s.privates.map(({ left, top, right, bottom, width, ...rest }) => rest);
  assert.deepStrictEqual(strip(list), strip(initial), '列表布局成员次序、摘要、时间、未读不变');
  assert.strictEqual(list.conversationOpen, false, '切换布局不打开会话');
  assert.strictEqual(list.unreadTotal, initial.unreadTotal, '切换布局不标记已读');
  // 单列几何：卡片左对齐、纵向排列，卡片宽度占满大部分容器。
  for (let i = 0; i < list.privates.length; i++) {
    assert.ok(Math.abs(list.privates[i].left - list.privates[0].left) <= 2, '列表卡片左对齐');
    if (i > 0) assert.ok(list.privates[i].top >= list.privates[i - 1].top, '列表卡片纵向排列');
    assert.ok(list.privates[i].width > list.scrollWidth * 0.75, '列表卡片为单列摘要宽度');
  }

  await click(ctx, '[data-testid="layout-cards"]');
  await waitFor(ctx.cdp, () => {
    const home = document.querySelector('[data-testid="home"]');
    return !!home && home.getAttribute('data-layout') === 'cards';
  }, [], { timeout: 3000, label: '切回卡片' });
  await sleep(50);
  const back = await snapshot();
  assert.strictEqual(back.layout, 'cards');
  assert.strictEqual(back.groupFirst, true, '切回卡片群聊仍置顶');
  assert.deepStrictEqual(back.group, initial.group, '切回卡片群聊摘要/未读不变');
  assert.deepStrictEqual(strip(back), strip(initial), '切回卡片成员次序、摘要、时间、未读不变');
  assert.strictEqual(back.conversationOpen, false, '切回卡片不打开会话');
  assert.strictEqual(back.unreadTotal, initial.unreadTotal, '切回卡片不标记已读');
  assert.ok(Math.abs(back.privates[0].top - back.privates[1].top) <= 2, '切回后恢复双列');
});

test('H12', '393×852 五条私聊均有消息，滚到卡片底部：最后一张卡片姓名和摘要完全露出且不被悬浮导航遮挡', async (ctx) => {
  await openPage(ctx, { id: 'H12', width: 393, height: 852 });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  const seed = {
    history: {
      moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '八点到，街上还没什么人。', ts: at(9, 40) }],
      mingyue: [{ id: 'y1', role: 'assistant', memberId: 'mingyue', text: '想吃那家店的抹茶冰！', ts: at(9, 35) }],
      xiaolin: [{ id: 'x1', role: 'assistant', memberId: 'xiaolin', text: '我订了周六早上的新干线，记得带伞。', ts: at(9, 30) }],
      lingshuang: [{ id: 'l1', role: 'assistant', memberId: 'lingshuang', text: '订好车票了，记得带伞。', ts: at(9, 25) }],
      takagi: [{ id: 't1', role: 'assistant', memberId: 'takagi', text: '我找到了两条散步路线，晚上发你。', ts: at(9, 20) }]
    }
  };
  await mount(ctx, { seed, avatars });
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '首页' });
  await waitImages(ctx, '[data-testid="private-card"] [data-testid="avatar-slot"] img', 5);

  const scroll = await evaluate(ctx.cdp, () => {
    const sc = document.querySelector('[data-testid="home-scroll"]');
    if (!sc) return null;
    const before = { scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight };
    sc.scrollTop = sc.scrollHeight;
    sc.dispatchEvent(new Event('scroll'));
    return { ...before, scrollTop: sc.scrollTop, clientWidth: sc.clientWidth, scrollWidth: sc.scrollWidth };
  });
  assert.ok(scroll, '未找到首页滚动容器 home-scroll');
  assert.ok(scroll.scrollHeight > scroll.clientHeight + 10, '五条私聊应可纵向滚动');
  assert.ok(scroll.scrollTop > 0, '滚到卡片底部后 scrollTop 应大于 0');
  assert.ok(scroll.scrollWidth <= scroll.clientWidth + 1, '首页不应横向溢出');
  await sleep(80);

  const scRect = await rectOf(ctx, '[data-testid="home-scroll"]', '首页滚动容器');
  const navRect = await rectOf(ctx, '[data-testid="floating-nav"]', '悬浮导航');
  assert.ok(navRect.top < 852 && navRect.bottom <= 852 + 1, '悬浮导航应固定在视口底部');
  assert.ok(navRect.width > 0 && navRect.height > 0, '悬浮导航可见');

  const cards = await evaluate(ctx.cdp, () => {
    return Array.from(document.querySelectorAll('[data-testid="private-card"]')).map((c) => {
      const name = c.querySelector('[data-testid="private-name"]');
      const summary = c.querySelector('[data-testid="private-summary"]');
      const r = c.getBoundingClientRect();
      const nr = name ? name.getBoundingClientRect() : null;
      const sr = summary ? summary.getBoundingClientRect() : null;
      let hitSummary = false;
      if (summary && sr && sr.width > 0 && sr.height > 0) {
        const x = Math.min(window.innerWidth - 1, Math.max(0, sr.left + sr.width / 2));
        const y = Math.min(window.innerHeight - 1, Math.max(0, sr.top + sr.height / 2));
        const hit = document.elementFromPoint(x, y);
        hitSummary = !!hit && (hit === summary || summary.contains(hit) || hit.contains(summary));
      }
      return {
        id: c.getAttribute('data-member-id'),
        card: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        name: name ? { text: (name.textContent || '').trim(), rect: nr && { left: nr.left, top: nr.top, right: nr.right, bottom: nr.bottom, width: nr.width, height: nr.height } } : null,
        summary: summary ? { text: (summary.textContent || '').trim(), rect: sr && { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height } } : null,
        hitSummary
      };
    });
  });
  assert.strictEqual(cards.length, 5, '五条私聊卡都在');
  const visibleTop = Math.max(scRect.top, 0);
  const visibleBottom = Math.min(scRect.bottom, 852);
  for (const card of cards) {
    assert.ok(card.name && card.name.rect && card.name.rect.width > 0 && card.name.rect.height > 0, `${card.id} 姓名可见`);
    assert.ok(card.summary && card.summary.rect && card.summary.rect.width > 0 && card.summary.rect.height > 0, `${card.id} 摘要可见`);
    for (const [label, r] of [['姓名', card.name.rect], ['摘要', card.summary.rect]]) {
      assert.ok(r.left >= -0.5 && r.right <= 393.5, `${card.id} ${label}横向完整露出`);
      assert.ok(r.top >= visibleTop - 0.5 && r.bottom <= visibleBottom + 0.5, `${card.id} ${label}在滚动可视区内完全露出`);
      assert.ok(r.bottom <= navRect.top + 0.5, `${card.id} ${label}不被悬浮导航遮挡`);
    }
  }
  const last = cards[cards.length - 1];
  assert.ok(last.name.text.length > 0 && last.summary.text.length > 0, '最后一张卡片姓名与摘要非空');
  assert.strictEqual(last.hitSummary, true, '最后一张卡片摘要未被悬浮导航遮住（命中测试）');
});

test('H13', '五张指定图片可用：置顶群封面拼贴五人各一次，未读角标不遮挡脸部', async (ctx) => {
  const avatars = {};
  const expected = {};
  for (const id of ALL) {
    expected[id] = ctx.asset(id, 'designated');
    avatars[id] = { designated: expected[id] };
  }
  const seed = { history: { group: [{ id: 'g1', role: 'assistant', memberId: 'mingyue', text: '周日我们去哪儿玩？', ts: at(9, 38) }] }, unread: { group: 2 } };
  await openPage(ctx, { id: 'H13' });
  await mount(ctx, { seed, avatars });
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="group-cover"] [data-testid="avatar-slot"]').length >= 5,
    [], { timeout: 4000, label: '群封面拼贴' });
  // 先等五张图都真实加载完，再读取快照断言 loaded。
  await waitImages(ctx, '[data-testid="group-cover"] [data-testid="avatar-slot"] img', 5);
  const cover = await evaluate(ctx.cdp, () => {
    const coverEl = document.querySelector('[data-testid="group-cover"]');
    if (!coverEl) return null;
    const slots = Array.from(coverEl.querySelectorAll('[data-testid="avatar-slot"]'));
    return {
      slotCount: slots.length,
      imgCount: coverEl.querySelectorAll('img').length,
      slots: slots.map((s) => {
        const id = s.getAttribute('data-member-id');
        const img = s.querySelector('img[data-testid="avatar"]');
        const r = s.getBoundingClientRect();
        return {
          id,
          src: img ? img.getAttribute('src') : null,
          loaded: !!img && img.complete && img.naturalWidth > 0,
          hasFallback: !!s.querySelector('[data-testid="avatar-fallback"]'),
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        };
      })
    };
  });
  assert.ok(cover, '未找到群封面 group-cover');
  assert.strictEqual(cover.slotCount, 5, '拼贴中只出现五个头像位');
  assert.strictEqual(cover.imgCount, 5, '拼贴中只出现五张成员照片');
  for (const id of ALL) {
    const rows = cover.slots.filter((s) => s.id === id);
    assert.strictEqual(rows.length, 1, `${NAMES[id]} 在拼贴中出现且只出现一次`);
    const row = rows[0];
    assert.strictEqual(row.src, expected[id], `${NAMES[id]} 使用本人指定形象图`);
    assert.strictEqual(row.loaded, true, `${NAMES[id]} 图片已实际加载`);
    assert.strictEqual(row.hasFallback, false, `${NAMES[id]} 不显示占位`);
    assert.ok(row.rect.width > 0 && row.rect.height > 0, `${NAMES[id]} 拼贴照片可见`);
    assert.ok(row.rect.left >= -0.5 && row.rect.right <= 393.5 && row.rect.top >= -0.5 && row.rect.bottom <= 852.5,
      `${NAMES[id]} 拼贴照片在视口内`);
  }
  const badge = await evaluate(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="group-unread"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return { text: (el.textContent || '').trim(), rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }, display: style.display, visibility: style.visibility };
  });
  assert.ok(badge, '未找到群未读角标');
  assert.strictEqual(badge.text, '2', '群封面显示未读数 2');
  assert.ok(badge.rect.width > 0 && badge.rect.height > 0 && badge.display !== 'none' && badge.visibility !== 'hidden', '未读角标可见');
  const b = badge.rect;
  for (const slot of cover.slots) {
    const r = slot.rect;
    // 脸部中心区域：头像水平/垂直各取中间 50%。
    const face = { left: r.left + r.width * 0.25, right: r.left + r.width * 0.75, top: r.top + r.height * 0.25, bottom: r.top + r.height * 0.75 };
    const overlaps = b.right > face.left && b.left < face.right && b.bottom > face.top && b.top < face.bottom;
    assert.strictEqual(overlaps, false, `未读角标不得遮挡 ${NAMES[slot.id]} 的脸部中心区域`);
  }

  // 默认载入（不传 avatars 覆盖，使用原型自带的 DEMO_AVATARS）的群封面也必须是画布 v4 的五张真实照片。
  await openPage(ctx, { id: 'H13-default' });
  await mount(ctx, { seed, useDemoAvatars: true });
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="group-cover"] [data-testid="avatar-slot"]').length >= 5,
    [], { timeout: 4000, label: '默认演示群封面拼贴' });
  await waitImages(ctx, '[data-testid="group-cover"] [data-testid="avatar-slot"] img', 5);
  const demoCover = await evaluate(ctx.cdp, () => {
    const coverEl = document.querySelector('[data-testid="group-cover"]');
    if (!coverEl) return null;
    return Array.from(coverEl.querySelectorAll('[data-testid="avatar-slot"]')).map((s) => {
      const img = s.querySelector('img[data-testid="avatar"]');
      return {
        id: s.getAttribute('data-member-id'),
        src: img ? img.getAttribute('src') : null,
        loaded: !!img && img.complete && img.naturalWidth > 0,
        hasFallback: !!s.querySelector('[data-testid="avatar-fallback"]')
      };
    });
  });
  assert.ok(demoCover && demoCover.length === 5, '默认演示群封面应出现五个头像');
  for (const id of ALL) {
    const rows = demoCover.filter((s) => s.id === id);
    assert.strictEqual(rows.length, 1, `默认演示群封面 ${NAMES[id]} 出现一次`);
    assert.strictEqual(rows[0].loaded, true, `默认演示群封面 ${NAMES[id]} 已加载`);
    assert.strictEqual(rows[0].hasFallback, false, `默认演示群封面 ${NAMES[id]} 不显示占位`);
    await assertSrcUsesV4Photo(ctx, rows[0].src, id, `默认演示群封面 ${NAMES[id]}`);
  }
});

test('H14', '使用五张成员人像：溟月最新排首位，卡片/列表/私聊/点名面板/群聊发言头像始终按成员 ID 对应', async (ctx) => {
  const avatars = {};
  const expected = {};
  for (const id of ALL) {
    expected[id] = ctx.asset(id, 'designated');
    avatars[id] = { designated: expected[id] };
  }
  const seed = {
    history: {
      takagi: [{ id: 't1', role: 'assistant', memberId: 'takagi', text: 'Takagi 的消息', ts: at(9, 20) }],
      moli: [{ id: 'm1', role: 'assistant', memberId: 'moli', text: '墨璃的消息', ts: at(9, 10) }],
      xiaolin: [{ id: 'x1', role: 'assistant', memberId: 'xiaolin', text: '小凛的消息', ts: at(9, 30) }],
      lingshuang: [{ id: 'l1', role: 'assistant', memberId: 'lingshuang', text: '凌霜的消息', ts: at(9, 40) }],
      mingyue: [{ id: 'y1', role: 'assistant', memberId: 'mingyue', text: '溟月最新消息', ts: at(9, 50) }],
      group: ALL.map((id, i) => ({ id: `g-${id}`, role: 'assistant', memberId: id, text: `群发言-${NAMES[id]}`, ts: at(9, i) }))
    }
  };

  async function runFlow(useDemoAvatars) {
    const tag = useDemoAvatars ? '默认演示' : '指定图片';
    await openPage(ctx, { id: useDemoAvatars ? 'H14-default' : 'H14' });
    await mount(ctx, useDemoAvatars ? { seed, useDemoAvatars: true } : { seed, avatars });
    await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '首页' });
    const expectAvatar = async (src, id, label) => {
      if (useDemoAvatars) await assertSrcUsesV4Photo(ctx, src, id, label);
      else assert.strictEqual(src, expected[id], label);
    };

    // 卡片视图：溟月排首位，五人各用本人图。（先等图加载完再读快照）
    await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="private-card"]').length === 5,
      [], { label: `${tag}五张私聊卡` });
    await waitImages(ctx, '[data-testid="private-card"] [data-testid="avatar-slot"] img', 5);
    const cardCheck = await evaluate(ctx.cdp, () => {
      return Array.from(document.querySelectorAll('[data-testid="private-card"]')).map((c) => {
        const slot = c.querySelector('[data-testid="avatar-slot"]');
        const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
        const name = c.querySelector('[data-testid="private-name"]');
        return {
          id: c.getAttribute('data-member-id'),
          slotId: slot ? slot.getAttribute('data-member-id') : null,
          src: img ? img.getAttribute('src') : null,
          loaded: !!img && img.complete && img.naturalWidth > 0,
          name: name ? (name.textContent || '').trim() : null
        };
      });
    });
    assert.strictEqual(cardCheck.length, 5, '五张私聊卡都在');
    assert.strictEqual(cardCheck[0].id, 'mingyue', '溟月收到最新私聊后排在首位');
    assert.strictEqual(cardCheck[0].name, '溟月');
    for (const row of cardCheck) {
      assert.strictEqual(row.slotId, row.id, `卡片 ${row.id} 头像位绑定成员 ID`);
      assert.strictEqual(row.loaded, true, `卡片 ${row.id} 图片已加载`);
      await expectAvatar(row.src, row.id, `${tag}卡片 ${row.id}`);
    }

    // 列表视图：顺序不变、头像仍一一对应。
    await click(ctx, '[data-testid="layout-list"]');
    await waitFor(ctx.cdp, () => {
      const home = document.querySelector('[data-testid="home"]');
      return !!home && home.getAttribute('data-layout') === 'list';
    }, [], { label: '列表布局' });
    await sleep(60);
    await waitImages(ctx, '[data-testid="private-card"] [data-testid="avatar-slot"] img', 5);
    const listCheck = await evaluate(ctx.cdp, () => {
      return Array.from(document.querySelectorAll('[data-testid="private-card"]')).map((c) => {
        const slot = c.querySelector('[data-testid="avatar-slot"]');
        const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
        return {
          id: c.getAttribute('data-member-id'),
          slotId: slot ? slot.getAttribute('data-member-id') : null,
          src: img ? img.getAttribute('src') : null,
          loaded: !!img && img.complete && img.naturalWidth > 0
        };
      });
    });
    assert.strictEqual(listCheck.length, 5);
    assert.strictEqual(listCheck[0].id, 'mingyue', '列表首位仍是溟月');
    for (const row of listCheck) {
      assert.strictEqual(row.slotId, row.id, `列表 ${row.id} 头像位绑定成员 ID`);
      assert.strictEqual(row.loaded, true, `列表 ${row.id} 图片已加载`);
      await expectAvatar(row.src, row.id, `${tag}列表 ${row.id}`);
    }

    // 私聊页顶部头像：点击首位溟月进入。
    await click(ctx, '[data-testid="private-card"][data-member-id="mingyue"]');
    await waitFor(ctx.cdp, () => {
      const el = document.querySelector('[data-testid="conversation"]');
      return !!el && el.getAttribute('data-conversation-id') === 'mingyue';
    }, [], { label: '进入溟月私聊' });
    await waitImages(ctx, '[data-testid="chat-header"] [data-testid="avatar-slot"] img', 1);
    const headerCheck = await evaluate(ctx.cdp, () => {
      const header = document.querySelector('[data-testid="chat-header"]');
      if (!header) return null;
      const slot = header.querySelector('[data-testid="avatar-slot"]');
      const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
      return {
        text: (header.textContent || '').trim(),
        slotId: slot ? slot.getAttribute('data-member-id') : null,
        src: img ? img.getAttribute('src') : null,
        loaded: !!img && img.complete && img.naturalWidth > 0
      };
    });
    assert.ok(headerCheck, '私聊顶部应显示');
    assert.strictEqual(headerCheck.slotId, 'mingyue', '私聊顶部头像位属于溟月');
    assert.strictEqual(headerCheck.loaded, true, '私聊顶部头像已加载');
    await expectAvatar(headerCheck.src, 'mingyue', `${tag}私聊顶部`);
    assert.ok(headerCheck.text.includes('溟月'), '私聊顶部标明会话对象溟月');

    // 返回首页进群聊：每条发言头像按发言人对应。
    await click(ctx, '[data-testid="chat-back"]');
    await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '返回首页' });
    await openConversation(ctx, 'group');
    await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"][data-role="assistant"]').length >= 5,
      [], { timeout: 4000, label: '群聊历史消息' });
    await waitImages(ctx, '[data-testid="message"] [data-testid="avatar-slot"] img', 5);
    const groupCheck = await evaluate(ctx.cdp, () => {
      return Array.from(document.querySelectorAll('[data-testid="message"][data-role="assistant"]')).map((m) => {
        const id = m.getAttribute('data-member-id');
        const slot = m.querySelector('[data-testid="avatar-slot"]');
        const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
        return {
          id,
          slotId: slot ? slot.getAttribute('data-member-id') : null,
          src: img ? img.getAttribute('src') : null,
          loaded: !!img && img.complete && img.naturalWidth > 0
        };
      });
    });
    for (const id of ALL) {
      const row = groupCheck.find((r) => r.id === id);
      assert.ok(row, `群聊中应有 ${NAMES[id]} 的发言`);
      assert.strictEqual(row.slotId, id, `群聊发言 ${id} 的头像位随发言人`);
      assert.strictEqual(row.loaded, true, `群聊发言 ${id} 头像已加载`);
      await expectAvatar(row.src, id, `${tag}群聊发言 ${id}`);
    }

    // 点名面板：固定成员顺序 + 五人头像对应。只枚举成员 checkbox，姓名节点可始终存在。
    await click(ctx, '[data-testid="recipient-button"]');
    await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="mention-panel"]'), [], { label: '打开点名面板' });
    await waitImages(ctx, '[data-testid="mention-panel"] [data-testid="avatar-slot"] img', 5);
    const panelCheck = await evaluate(ctx.cdp, () => {
      return Array.from(document.querySelectorAll('[data-testid="mention-panel"] [role="checkbox"][data-testid^="panel-person-"]')).map((el) => {
        const id = el.getAttribute('data-member-id');
        const slot = el.querySelector('[data-testid="avatar-slot"]');
        const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
        return {
          id,
          slotId: slot ? slot.getAttribute('data-member-id') : null,
          src: img ? img.getAttribute('src') : null,
          loaded: !!img && img.complete && img.naturalWidth > 0,
          testid: el.getAttribute('data-testid')
        };
      });
    });
    assert.strictEqual(panelCheck.length, 5, '点名面板只应有五个成员 checkbox');
    assert.deepStrictEqual(panelCheck.map((p) => p.id), ALL, '点名面板按固定成员顺序排列');
    assert.deepStrictEqual(panelCheck.map((p) => p.testid), ALL.map((id) => `panel-person-${id}`), '点名面板按钮命名');
    for (const row of panelCheck) {
      assert.strictEqual(row.slotId, row.id, `面板 ${row.id} 头像位绑定成员 ID`);
      assert.strictEqual(row.loaded, true, `面板 ${row.id} 头像已加载`);
      await expectAvatar(row.src, row.id, `${tag}面板 ${row.id}`);
    }
  }

  await runFlow(false);
  await runFlow(true);
});

test('H15', '墨璃自定义头像读取失败→账号返回指定形象图：原位显示指定照片与姓名，可进会话，其他成员不变，不提前显示首字占位', async (ctx) => {
  await openPage(ctx, { id: 'H15' });
  const avatars = {};
  const moliDesignated = ctx.asset('moli', 'designated') + '&delay=400';
  for (const id of ALL) {
    if (id === 'moli') {
      avatars[id] = {
        custom: `${ctx.baseUrl}/__missing/moli-custom.png`,
        account: moliDesignated,
        designated: ctx.asset('moli', 'designated')
      };
    } else {
      avatars[id] = {
        custom: ctx.asset(id, 'account'),
        account: ctx.asset(id, 'designated')
      };
    }
  }
  // 挂载前布下观察器：墨璃头像位若在任何时刻渲染过首字占位即记录。
  await evaluate(ctx.cdp, () => {
    window.__sawMoliFallback = false;
    const root = document.getElementById('app');
    const check = () => {
      if (document.querySelector('[data-testid="avatar-slot"][data-member-id="moli"] [data-testid="avatar-fallback"]')) {
        window.__sawMoliFallback = true;
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
    window.__moliObserver = observer;
  });
  await mount(ctx, { seed: {}, avatars });
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="private-card"][data-member-id="moli"]'),
    [], { label: '首页墨璃卡片' });
  // 墨璃图片仍在延迟加载时，不得提前显示首字占位。
  const immediate = await evaluate(ctx.cdp, () => {
    const card = document.querySelector('[data-testid="private-card"][data-member-id="moli"]');
    const slot = card && card.querySelector('[data-testid="avatar-slot"][data-member-id="moli"]');
    const fb = slot ? slot.querySelector('[data-testid="avatar-fallback"]') : null;
    const img = slot ? slot.querySelector('img') : null;
    return { hasSlot: !!slot, hasFallback: !!fb, fallbackVisible: !!fb && fb.getBoundingClientRect().width > 0, hasImg: !!img };
  });
  assert.strictEqual(immediate.hasSlot, true, '墨璃卡片应有头像位');
  assert.strictEqual(immediate.hasFallback, false, '账号图尚未返回时不得提前渲染首字占位');
  assert.strictEqual(immediate.hasImg, true, '加载期间应保留图片元素等待账号图');

  // 等墨璃账号图（指定形象图）加载成功，同时等其他人正常图加载。
  await waitFor(ctx.cdp, (expected) => {
    const card = document.querySelector('[data-testid="private-card"][data-member-id="moli"]');
    const img = card && card.querySelector('[data-testid="avatar-slot"][data-member-id="moli"] img');
    return !!img && img.getAttribute('src') === expected && img.complete && img.naturalWidth > 0;
  }, [moliDesignated], { timeout: 6000, label: '墨璃指定形象图回退加载' });
  await waitImages(ctx, '[data-testid="private-card"] [data-testid="avatar-slot"] img', 5);
  const othersBefore = await evaluate(ctx.cdp, () => {
    const out = {};
    for (const card of document.querySelectorAll('[data-testid="private-card"]')) {
      const id = card.getAttribute('data-member-id');
      if (id === 'moli') continue;
      const slot = card.querySelector('[data-testid="avatar-slot"]');
      const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
      out[id] = { src: img ? img.getAttribute('src') : null, loaded: !!img && img.complete && img.naturalWidth > 0, fallback: !!slot && !!slot.querySelector('[data-testid="avatar-fallback"]') };
    }
    return out;
  });
  const moliState = await evaluate(ctx.cdp, () => {
    const card = document.querySelector('[data-testid="private-card"][data-member-id="moli"]');
    const slot = card && card.querySelector('[data-testid="avatar-slot"][data-member-id="moli"]');
    const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
    const fb = slot ? slot.querySelector('[data-testid="avatar-fallback"]') : null;
    const name = card ? card.querySelector('[data-testid="private-name"]') : null;
    return {
      src: img ? img.getAttribute('src') : null,
      loaded: !!img && img.complete && img.naturalWidth > 0,
      hasFallback: !!fb,
      name: name ? (name.textContent || '').trim() : null,
      sawFallback: window.__sawMoliFallback
    };
  });
  assert.strictEqual(moliState.src, moliDesignated, '原头像位显示账号返回的墨璃指定形象图');
  assert.strictEqual(moliState.loaded, true, '墨璃指定形象图实际可见');
  assert.strictEqual(moliState.hasFallback, false, '墨璃不显示首字占位');
  assert.strictEqual(moliState.sawFallback, false, '加载全过程中未曾闪现首字占位');
  assert.strictEqual(moliState.name, '墨璃', '墨璃姓名保留');
  for (const id of ALL) {
    if (id === 'moli') continue;
    assert.ok(othersBefore[id], `其他成员 ${id} 卡片存在`);
    assert.strictEqual(othersBefore[id].src, avatars[id].custom, `其他成员 ${id} 使用自己的可用图片`);
    assert.strictEqual(othersBefore[id].loaded, true, `其他成员 ${id} 图片正常`);
    assert.strictEqual(othersBefore[id].fallback, false, `其他成员 ${id} 不显示占位`);
  }
  await sleep(150);
  const still = await evaluate(ctx.cdp, () => {
    const out = { moliFallbackNow: !!document.querySelector('[data-testid="avatar-slot"][data-member-id="moli"] [data-testid="avatar-fallback"]'), sawFallback: window.__sawMoliFallback, others: {} };
    for (const card of document.querySelectorAll('[data-testid="private-card"]')) {
      const id = card.getAttribute('data-member-id');
      if (id === 'moli') continue;
      const img = card.querySelector('[data-testid="avatar-slot"] img');
      out.others[id] = img ? img.getAttribute('src') : null;
    }
    return out;
  });
  assert.strictEqual(still.moliFallbackNow, false, '落定后仍无首字占位');
  assert.strictEqual(still.sawFallback, false, '全过程无首字占位记录');
  for (const id of ALL) {
    if (id === 'moli') continue;
    assert.strictEqual(still.others[id], othersBefore[id].src, `其他成员 ${id} 图片未受影响`);
  }
  await click(ctx, '[data-testid="private-card"][data-member-id="moli"]');
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="conversation"]');
    return !!el && el.getAttribute('data-conversation-id') === 'moli';
  }, [], { timeout: 3000, label: '点击墨璃会话仍能进入' });
  const header = await evaluate(ctx.cdp, () => {
    const h = document.querySelector('[data-testid="chat-header"]');
    if (!h) return null;
    const slot = h.querySelector('[data-testid="avatar-slot"]');
    const img = slot ? slot.querySelector('img[data-testid="avatar"]') : null;
    return {
      text: (h.textContent || '').trim(),
      src: img ? img.getAttribute('src') : null,
      fallback: !!h.querySelector('[data-testid="avatar-fallback"]')
    };
  });
  assert.ok(header, '应显示墨璃私聊顶部');
  assert.strictEqual(header.src, moliDesignated, '墨璃私聊顶部使用同一指定形象图');
  assert.strictEqual(header.fallback, false, '墨璃私聊顶部无占位');
  assert.ok(header.text.includes('墨璃'), '墨璃私聊顶部显示姓名');
});

/* ── 手机阅读与响应（P01–P05） ── */

test('P01', '393×852 键盘占底部 320 点：输入框、收件人、发送键都在键盘上方，滚到末尾完整看到最后一条', async (ctx) => {
  await openPage(ctx, { id: 'P01', width: 393, height: 852 });
  const history = [];
  for (let i = 1; i <= 24; i++) {
    history.push({
      id: `g-${i}`, role: 'assistant', memberId: 'moli',
      text: `群聊历史消息 ${i}`, ts: at(9, i % 60)
    });
  }
  history.push({ id: 'g-last', role: 'assistant', memberId: 'mingyue', text: '最后一条消息：周日早上八点出发。', ts: at(9, 59) });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  await mount(ctx, { seed: { history: { group: history } }, avatars });
  await openConversation(ctx, 'group');
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"]').length >= 25, [], { timeout: 4000, label: '群聊消息渲染' });
  const setOk = await evaluate(ctx.cdp, () => {
    const app = window.__iphoneApp;
    if (!app || typeof app.setKeyboardInset !== 'function') return false;
    app.setKeyboardInset(320);
    return true;
  });
  assert.strictEqual(setOk, true, '原型实例应提供 setKeyboardInset');
  await sleep(120);
  const keyboardTop = 852 - 320;
  const input = await rectOf(ctx, '[data-testid="composer-input"]', '输入框');
  const recipient = await rectOf(ctx, '[data-testid="recipient-button"]', '收件人');
  const send = await rectOf(ctx, '[data-testid="send-button"]', '发送键');
  const composer = await rectOf(ctx, '[data-testid="composer"]', '输入区');
  for (const [label, r] of [['输入框', input], ['收件人', recipient], ['发送键', send]]) {
    assert.ok(r.width >= 44 && r.height >= 44, `${label}触控区至少 44×44`);
    assert.ok(r.top >= 0 && r.bottom <= keyboardTop + 0.5, `${label}在键盘上方（bottom=${r.bottom.toFixed(1)}, 键盘顶=${keyboardTop}）`);
    assert.ok(r.left >= -0.5 && r.right <= 393.5, `${label}横向在视口内`);
  }
  assert.ok(composer.bottom <= keyboardTop + 0.5, '输入区整体在键盘上方');

  // 滚到消息列表末尾，最后一条完整可见且位于输入区上方。
  const scrolled = await evaluate(ctx.cdp, () => {
    const list = document.querySelector('[data-testid="message-list"]');
    if (!list) return null;
    list.scrollTop = list.scrollHeight;
    list.dispatchEvent(new Event('scroll'));
    return { scrollTop: list.scrollTop, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
  });
  assert.ok(scrolled, '未找到消息滚动容器 message-list');
  assert.ok(scrolled.scrollHeight > scrolled.clientHeight, '长历史消息列表应可滚动');
  await sleep(80);
  const listRect = await rectOf(ctx, '[data-testid="message-list"]', '消息列表');
  const lastMsg = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    if (!msgs.length) return null;
    const el = msgs[msgs.length - 1];
    const textEl = el.querySelector('[data-testid="message-text"]') || el;
    const r = el.getBoundingClientRect();
    const tr = textEl.getBoundingClientRect();
    return {
      text: (textEl.textContent || '').trim(),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      textRect: { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom, width: tr.width, height: tr.height }
    };
  });
  assert.ok(lastMsg, '应有最后一条消息');
  assert.ok(lastMsg.text.includes('最后一条消息'), '最后一条应为最新消息');
  const listVisibleTop = Math.max(listRect.top, 0);
  const listVisibleBottom = Math.min(listRect.bottom, 852);
  assert.ok(lastMsg.rect.left >= -0.5 && lastMsg.rect.right <= 393.5, '最后一条横向完整可见');
  assert.ok(lastMsg.rect.top >= listVisibleTop - 0.5, '最后一条顶部未被消息列表裁切');
  assert.ok(lastMsg.rect.bottom <= Math.min(composer.top, listVisibleBottom) + 0.5,
    `最后一条完整显示在输入区/键盘上方（bottom=${lastMsg.rect.bottom.toFixed(1)}, 输入区顶=${composer.top.toFixed(1)}）`);
  assert.ok(lastMsg.textRect.bottom <= composer.top + 0.5, '最后一条文字不被输入区遮挡');
});

test('P02', '320 宽、正文 200% 且选中四人：名单可换行/展开，完成与取消可触达，无横向页面滚动', async (ctx) => {
  await openPage(ctx, { id: 'P02', width: 320, height: 852 });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  await mount(ctx, { seed: { history: { group: [{ id: 'g1', role: 'assistant', memberId: 'moli', text: '周日去哪儿？', ts: at(9, 38) }] } }, avatars });
  const scaled = await evaluate(ctx.cdp, () => {
    const app = window.__iphoneApp;
    if (!app || typeof app.setTextScale !== 'function') return false;
    app.setTextScale(2);
    return true;
  });
  assert.strictEqual(scaled, true, '原型实例应提供 setTextScale');
  await sleep(60);
  await openConversation(ctx, 'group');
  await click(ctx, '[data-testid="recipient-button"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="mention-panel"]'), [], { label: '打开点名面板' });
  await sleep(60);
  // 面板首次打开（尚未交互）姓名节点就必须存在，不依赖 panelTouched 之类的延迟补挂。
  const initialNames = await evaluate(ctx.cdp, () => {
    return Array.from(document.querySelectorAll('[data-testid="mention-panel"] [role="checkbox"][data-testid^="panel-person-"]')).map((el) => {
      const nameEl = el.querySelector('[data-testid="panel-person-name"]');
      return { id: el.getAttribute('data-member-id'), name: nameEl ? (nameEl.textContent || '').trim() : null };
    });
  });
  assert.deepStrictEqual(initialNames.map((x) => x.id), ALL, '面板首次打开有五个成员 checkbox');
  for (const row of initialNames) {
    assert.ok(row.name, `面板首次打开 ${NAMES[row.id]} 即存在 panel-person-name`);
    assert.strictEqual(row.name.trim(), NAMES[row.id], `面板首次打开 ${NAMES[row.id]} 姓名完整`);
  }

  const selected = ALL.slice(0, 4); // Takagi、墨璃、小凛、凌霜；溟月不选
  for (const id of ALL) {
    const want = selected.includes(id);
    const state = await evaluate(ctx.cdp, (pid) => {
      const el = document.querySelector(`[data-testid="panel-person-${pid}"]`);
      if (!el) return null;
      const label = el.getAttribute('aria-label') || '';
      const checked = el.getAttribute('aria-checked') === 'true' || /已选$/.test(label);
      return { checked, label };
    }, id);
    assert.ok(state, `点名面板应有成员 ${id}`);
    if (state.checked !== want) {
      await click(ctx, `[data-testid="panel-person-${id}"]`);
      await sleep(40);
    }
  }
  await sleep(80);
  const doneLabel = await textOf(ctx, '[data-testid="panel-done"]', '完成按钮');
  for (const id of selected) {
    assert.ok(doneLabel.includes(NAMES[id]), `完成按钮应列出已选成员 ${NAMES[id]}（实际：${doneLabel}）`);
  }
  assert.ok(!doneLabel.includes(NAMES.mingyue), '未选中的溟月不应出现在完成按钮里');

  const pageMetrics = await evaluate(ctx.cdp, () => {
    const panel = document.querySelector('[data-testid="mention-panel"]');
    const pr = panel ? panel.getBoundingClientRect() : null;
    return {
      innerWidth: window.innerWidth,
      scrollX: window.scrollX,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      panel: panel ? { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width, height: pr.height, clientWidth: panel.clientWidth, scrollWidth: panel.scrollWidth, clientHeight: panel.clientHeight, scrollHeight: panel.scrollHeight } : null
    };
  });
  assert.strictEqual(pageMetrics.innerWidth, 320, '视口宽 320');
  assert.ok(pageMetrics.docScrollWidth <= 320 + 1, `页面不得横向滚动（docScrollWidth=${pageMetrics.docScrollWidth}）`);
  assert.ok(pageMetrics.bodyScrollWidth <= 320 + 1, `body 不得横向溢出（bodyScrollWidth=${pageMetrics.bodyScrollWidth}）`);
  assert.ok(pageMetrics.panel, '点名面板可见');
  assert.ok(pageMetrics.panel.left >= -0.5 && pageMetrics.panel.right <= 320.5, '面板不超出 320 宽视口');
  assert.ok(pageMetrics.panel.scrollWidth <= pageMetrics.panel.clientWidth + 1,
    `面板内部不得横向滚动（scrollWidth=${pageMetrics.panel.scrollWidth}, clientWidth=${pageMetrics.panel.clientWidth}）`);

  // 四位选中成员：可滚动到、姓名完整可见/可换行、无横向裁切。
  for (const id of selected) {
    const info = await evaluate(ctx.cdp, (pid) => {
      const btn = document.querySelector(`[data-testid="panel-person-${pid}"]`);
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      const nameEl = btn.querySelector('[data-testid="panel-person-name"]');
      const br = btn.getBoundingClientRect();
      const nr = nameEl ? nameEl.getBoundingClientRect() : null;
      const cs = nameEl ? getComputedStyle(nameEl) : null;
      return {
        label: btn.getAttribute('aria-label'),
        text: (btn.textContent || '').trim(),
        btn: { left: br.left, top: br.top, right: br.right, bottom: br.bottom, width: br.width, height: br.height },
        name: nameEl ? {
          text: (nameEl.textContent || '').trim(),
          left: nr.left, top: nr.top, right: nr.right, bottom: nr.bottom, width: nr.width, height: nr.height,
          clientWidth: nameEl.clientWidth, scrollWidth: nameEl.scrollWidth,
          overflowX: cs.overflowX, whiteSpace: cs.whiteSpace
        } : null,
        scrollX: window.scrollX
      };
    }, id);
    assert.ok(info, `未找到成员 ${id} 按钮`);
    assert.ok((info.label || '').includes('已选') && !(info.label || '').includes('未选'), `${NAMES[id]} 应处于已选状态`);
    assert.ok(info.btn.left >= -0.5 && info.btn.right <= 320.5, `${NAMES[id]} 按钮横向在 320 视口内`);
    assert.ok(info.btn.top >= -0.5 && info.btn.bottom <= 852.5, `${NAMES[id]} 按钮滚动后可触达`);
    assert.ok(info.btn.width >= 44 && info.btn.height >= 44, `${NAMES[id]} 触控区至少 44×44`);
    assert.ok(info.text.includes(NAMES[id]), `${NAMES[id]} 姓名可见`);
    assert.ok(info.name, `${NAMES[id]} 应有 panel-person-name 节点`);
    assert.strictEqual(info.name.text.trim(), NAMES[id], `${NAMES[id]} 姓名文本完整`);
    assert.ok(info.name.width > 0 && info.name.height > 0, `${NAMES[id]} 姓名可见`);
    assert.ok(info.name.left >= -0.5 && info.name.right <= 320.5, `${NAMES[id]} 姓名横向在视口内`);
    assert.ok(info.name.left >= info.btn.left - 1 && info.name.right <= info.btn.right + 1, `${NAMES[id]} 姓名不超出按钮`);
    if (info.name.clientWidth > 0) {
      assert.ok(info.name.scrollWidth <= info.name.clientWidth + 1,
        `${NAMES[id]} 姓名无横向裁切（scrollWidth=${info.name.scrollWidth}, clientWidth=${info.name.clientWidth}）`);
    }
    assert.ok(info.name.overflowX !== 'hidden' || info.name.scrollWidth <= info.name.clientWidth + 1,
      `${NAMES[id]} 姓名被裁切`);
    assert.strictEqual(info.scrollX, 0, '滚动面板不应产生横向页面滚动');
  }

  // 取消可触达并生效。
  const reach = async (selector, label) => {
    const info = await evaluate(ctx.cdp, (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, scrollX: window.scrollX, docScrollWidth: document.documentElement.scrollWidth };
    }, selector);
    assert.ok(info, `未找到 ${label}`);
    assert.ok(info.width >= 44 && info.height >= 44, `${label}触控区至少 44×44`);
    assert.ok(info.left >= -0.5 && info.right <= 320.5, `${label}横向在 320 视口内`);
    assert.ok(info.top >= -0.5 && info.bottom <= 852.5, `${label}滚动后可触达且完整可见`);
    assert.strictEqual(info.scrollX, 0, `${label}触达时无横向页面滚动`);
    assert.ok(info.docScrollWidth <= 321, `${label}触达时页面无横向滚动`);
  };
  await reach('[data-testid="panel-cancel"]', '取消按钮');
  await click(ctx, '[data-testid="panel-cancel"]');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="mention-panel"]'), [], { timeout: 2000, label: '取消关闭面板' });

  // 重新打开，恢复四人选择，确认「完成」可触达并生效。
  await click(ctx, '[data-testid="recipient-button"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="mention-panel"]'), [], { label: '再次打开点名面板' });
  for (const id of ALL) {
    const want = selected.includes(id);
    const state = await evaluate(ctx.cdp, (pid) => {
      const el = document.querySelector(`[data-testid="panel-person-${pid}"]`);
      if (!el) return null;
      const label = el.getAttribute('aria-label') || '';
      return { checked: el.getAttribute('aria-checked') === 'true' || /已选$/.test(label) };
    }, id);
    assert.ok(state, `再次打开后应有成员 ${id}`);
    if (state.checked !== want) { await click(ctx, `[data-testid="panel-person-${id}"]`); await sleep(40); }
  }
  await sleep(60);
  await reach('[data-testid="panel-done"]', '完成按钮');
  await click(ctx, '[data-testid="panel-done"]');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="mention-panel"]'), [], { timeout: 2000, label: '完成关闭面板' });
  const after = await evaluate(ctx.cdp, () => ({
    scrollX: window.scrollX,
    docScrollWidth: document.documentElement.scrollWidth,
    recipients: window.__iphoneApp.engine.conversation('group').composer.recipients
  }));
  assert.strictEqual(after.scrollX, 0, '关闭面板后无横向页面滚动');
  assert.ok(after.docScrollWidth <= 321, '关闭面板后页面仍无横向滚动');
  assert.deepStrictEqual(after.recipients.slice().sort(), selected.slice().sort(), '完成写入四位参与者');
});

test('P03', '屏幕阅读器选中溟月宣读「溟月，已选」，勾选标记可见，主要操作触控区至少 44×44 点', async (ctx) => {
  await openPage(ctx, { id: 'P03', width: 393, height: 852 });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  await mount(ctx, {
    seed: {
      history: {
        group: [{ id: 'g1', role: 'assistant', memberId: 'moli', text: '周日去哪儿？', ts: at(9, 38) }],
        moli: [{ id: 'p3-m', role: 'assistant', memberId: 'moli', text: '私密摘要：八点到', ts: at(9, 30) }]
      }
    },
    avatars
  });
  await openConversation(ctx, 'group');

  const assertTouch = async (selector, label) => {
    const info = await evaluate(ctx.cdp, (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    }, selector);
    assert.ok(info, `未找到 ${label}`);
    assert.ok(info.width >= 43.5 && info.height >= 43.5,
      `${label}触控区至少 44×44 点（实际 ${info.width.toFixed(1)}×${info.height.toFixed(1)}）`);
  };
  await assertTouch('[data-testid="composer-input"]', '输入框');
  await assertTouch('[data-testid="recipient-button"]', '收件人按钮');
  await assertTouch('[data-testid="send-button"]', '发送按钮');

  await click(ctx, '[data-testid="recipient-button"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="mention-panel"]'), [], { label: '打开点名面板' });

  // 面板内所有可见交互控件（成员、模式、完成、取消等）触控区至少 44×44。
  const controls = await evaluate(ctx.cdp, () => {
    const panel = document.querySelector('[data-testid="mention-panel"]');
    if (!panel) return null;
    const els = Array.from(panel.querySelectorAll('button, [role="button"], [role="checkbox"], [role="radio"]'));
    return els.map((el) => {
      const style = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        testid: el.getAttribute('data-testid'), role: el.getAttribute('role'), tag: el.tagName,
        width: r.width, height: r.height, display: style.display, visibility: style.visibility,
        text: (el.textContent || '').trim().slice(0, 30)
      };
    }).filter((x) => x.width > 0 && x.height > 0 && x.display !== 'none' && x.visibility !== 'hidden');
  });
  assert.ok(controls && controls.length >= 7, '点名面板应有成员、模式、完成与取消等可交互控件');
  const personControls = controls.filter((c) => /^panel-person-/.test(c.testid || ''));
  assert.strictEqual(personControls.length, 5, '五位成员均为可交互控件');
  for (const c of controls) {
    assert.ok(c.width >= 43.5 && c.height >= 43.5,
      `面板控件 ${c.testid || c.text} 触控区至少 44×44 点（实际 ${c.width.toFixed(1)}×${c.height.toFixed(1)}）`);
  }
  await assertTouch('[data-testid="panel-cancel"]', '取消按钮');
  await assertTouch('[data-testid="panel-done"]', '完成按钮');

  const mingyueBtn = '[data-testid="panel-person-mingyue"]';
  const readMingyue = () => evaluate(ctx.cdp, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const check = el.querySelector('[data-testid="panel-check"]');
    const cr = check ? check.getBoundingClientRect() : null;
    const cs = check ? getComputedStyle(check) : null;
    return {
      role: el.getAttribute('role'),
      ariaChecked: el.getAttribute('aria-checked'),
      ariaLabel: el.getAttribute('aria-label'),
      pressed: el.getAttribute('aria-pressed'),
      hasCheck: !!check,
      checkRect: cr ? { width: cr.width, height: cr.height, left: cr.left, top: cr.top, right: cr.right, bottom: cr.bottom } : null,
      checkVisible: !!check && cr.width > 0 && cr.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0
    };
  }, mingyueBtn);

  // 先确保溟月未选，再选中，验证宣读文案与勾选标记。
  let state = await readMingyue();
  assert.ok(state, '点名面板应有溟月成员按钮');
  if (state.ariaChecked === 'true' || /已选$/.test(state.ariaLabel || '')) {
    await click(ctx, mingyueBtn);
    await sleep(50);
    state = await readMingyue();
    assert.strictEqual(state.ariaLabel, '溟月，未选', '取消选中后读作「溟月，未选」');
    assert.strictEqual(state.ariaChecked, 'false', '未选时 aria-checked=false');
  }
  assert.notStrictEqual(state.checkVisible, true, '未选中时不显示勾选标记');
  await click(ctx, mingyueBtn);
  await sleep(60);
  state = await readMingyue();
  assert.strictEqual(state.role, 'checkbox', '成员按钮角色为 checkbox');
  assert.strictEqual(state.ariaChecked, 'true', '选中时 aria-checked=true');
  assert.strictEqual(state.ariaLabel, '溟月，已选', '屏幕阅读器宣读「溟月，已选」');
  assert.strictEqual(state.checkVisible, true, '选中状态同时显示可见勾选标记');
  assert.ok(state.checkRect.left >= 0 && state.checkRect.top >= 0 && state.checkRect.right <= 393.5 && state.checkRect.bottom <= 852.5,
    '勾选标记在视口内');
  await assertTouch(mingyueBtn, '溟月成员按钮');

  // 点选成员后焦点保留在刚操作的控件上，不得掉到 BODY。
  const focusAfterSelect = await evaluate(ctx.cdp, () => {
    const el = document.activeElement;
    return el ? { testid: el.getAttribute && el.getAttribute('data-testid'), tag: el.tagName } : null;
  });
  assert.ok(focusAfterSelect, '应有活动焦点');
  assert.strictEqual(focusAfterSelect.testid, 'panel-person-mingyue', '点选溟月后焦点仍停留在成员按钮上');

  // 关闭面板后触发查找/重发状态：恢复类操作触控区也至少 44×44 点。
  await click(ctx, '[data-testid="panel-cancel"]');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="mention-panel"]'), [], { timeout: 2000, label: '关闭点名面板' });
  await fill(ctx, '[data-testid="composer-input"]', '测试恢复按钮');
  await click(ctx, '[data-testid="send-button"]');
  await waitFor(ctx.cdp, () => window.__ui.log.requests.length >= 5, [], { timeout: 2000, label: '群发请求' });
  await evaluate(ctx.cdp, () => {
    const reqs = window.__ui.log.requests;
    const moliReq = reqs.find((r) => r.memberId === 'moli');
    const xiaolinReq = reqs.find((r) => r.memberId === 'xiaolin');
    const lingshuangReq = reqs.find((r) => r.memberId === 'lingshuang');
    const engine = window.__iphoneApp.engine;
    engine.receive({ type: 'chunk', requestId: moliReq.id, text: '半句' });
    engine.receive({ type: 'error', requestId: moliReq.id, code: 'stream_error' });
    engine.receive({ type: 'error', requestId: xiaolinReq.id, code: 'rejected', delivered: false });
    window.__ui.lingshuangReq = lingshuangReq;
    return true;
  });
  await waitFor(ctx.cdp, () => {
    const btns = Array.from(document.querySelectorAll('button[data-action="lookup"], button[data-action="retry"]'));
    return btns.some((b) => (b.textContent || '').includes('查找剩余回复')) &&
      btns.some((b) => (b.textContent || '').includes('重新发送'));
  }, [], { timeout: 2000, label: '查找/重发按钮出现' });
  const recoveryBtns = await evaluate(ctx.cdp, () => {
    return Array.from(document.querySelectorAll('button[data-action="lookup"], button[data-action="retry"]')).map((b) => {
      const r = b.getBoundingClientRect();
      return { action: b.getAttribute('data-action'), text: (b.textContent || '').trim(), width: r.width, height: r.height };
    });
  });
  for (const action of ['lookup', 'retry']) {
    const btn = recoveryBtns.find((b) => b.action === action);
    assert.ok(btn, `应有 ${action} 恢复按钮`);
    assert.ok(btn.width >= 43.5 && btn.height >= 43.5,
      `${btn.text} 恢复按钮触控区至少 44×44 点（实际 ${btn.width.toFixed(1)}×${btn.height.toFixed(1)}）`);
  }

  // 登录过期后各视图统一锁定：会话隐藏内容，返回首页显示重新登录并隐藏摘要，可解锁恢复。
  await evaluate(ctx.cdp, () => {
    window.__iphoneApp.engine.receive({ type: 'error', requestId: window.__ui.lingshuangReq.id, code: 'auth_expired' });
    return true;
  });
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="locked-notice"]');
    return !!el && (el.textContent || '').includes('请重新登录') && el.getBoundingClientRect().width > 0;
  }, [], { timeout: 2000, label: '会话锁屏提示' });
  const lockedConv = await evaluate(ctx.cdp, () => ({
    messages: document.querySelectorAll('[data-testid="conversation"] [data-testid="message"]').length,
    bodyText: document.body.innerText
  }));
  assert.strictEqual(lockedConv.messages, 0, '锁定后会话隐藏消息');
  assert.ok(!lockedConv.bodyText.includes('半句'), '锁定后不显示已收到的半句');
  await click(ctx, '[data-testid="chat-back"]');
  await waitFor(ctx.cdp, () => window.__iphoneApp.engine.view().name === 'home', [], { label: '锁屏时返回首页' });
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="locked-notice"]');
    return !!el && (el.textContent || '').includes('请重新登录') && el.getBoundingClientRect().width > 0;
  }, [], { timeout: 2000, label: '首页锁屏提示' });
  const lockedHome = await evaluate(ctx.cdp, () => {
    const notice = document.querySelector('[data-testid="locked-notice"]');
    const r = notice ? notice.getBoundingClientRect() : null;
    return {
      hasConversation: !!document.querySelector('[data-testid="conversation"]'),
      noticeRect: r ? { width: r.width, height: r.height } : null,
      bodyText: document.body.innerText
    };
  });
  assert.strictEqual(lockedHome.hasConversation, false, '返回首页后不残留会话');
  assert.ok(lockedHome.noticeRect && lockedHome.noticeRect.width > 0 && lockedHome.noticeRect.height > 0, '首页显示重新登录提示');
  assert.ok(!lockedHome.bodyText.includes('周日去哪儿？'), '锁定首页隐藏群聊摘要');
  assert.ok(!lockedHome.bodyText.includes('私密摘要：八点到'), '锁定首页隐藏私聊摘要');
  const unlockBtn = '[data-testid="locked-notice"] [data-action="unlock"]';
  await assertTouch(unlockBtn, '解锁按钮');
  await click(ctx, unlockBtn);
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="locked-notice"]'), [], { timeout: 2000, label: '解锁' });
  await waitFor(ctx.cdp, () => {
    const text = document.body.innerText;
    // 群聊摘要是最新一条回复：解锁前测试发的新回复时间晚于 09:38 的种子消息时显示「墨璃：半句」。
    return text.includes('私密摘要：八点到') && (text.includes('墨璃：半句') || text.includes('周日去哪儿？'));
  }, [], { timeout: 2000, label: '解锁后摘要恢复' });
});

test('P04', '已缓存 1,000 条历史、同步暂停 5 秒：立即展示最近消息且能返回，首屏不超过 60 条，向上可加载更早记录', async (ctx) => {
  await openPage(ctx, { id: 'P04', width: 393, height: 852 });
  const history = [];
  const base = at(8, 0);
  for (let i = 0; i < 1000; i++) {
    const n = i + 1;
    if (i % 2 === 0) {
      history.push({ id: `h-${n}`, role: 'user', text: `历史消息 ${n}`, ts: base + i * 30000 });
    } else {
      history.push({ id: `h-${n}`, role: 'assistant', memberId: 'moli', text: `历史消息 ${n}`, ts: base + i * 30000 });
    }
  }
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  await mount(ctx, { seed: { history: { moli: history } }, avatars, syncMode: 'pending5s' });
  // 挂载不得等待 5 秒的同步：首屏立即出现，且后台已发起 sync。
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { timeout: 1200, label: '同步暂停时首页立即显示' });
  await waitFor(ctx.cdp, () => window.__ui.log.syncCalls >= 1, [], { timeout: 1200, label: '后台发起 sync' });

  const started = Date.now();
  await click(ctx, '[data-testid="private-card"][data-member-id="moli"]');
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="conversation"]');
    return !!el && el.getAttribute('data-conversation-id') === 'moli';
  }, [], { timeout: 1500, label: '同步暂停时立即进入会话' });
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"]').length > 0, [], { timeout: 1500, label: '显示缓存消息' });
  assert.ok(Date.now() - started < 2500, '进入会话与首屏消息不得被 5 秒同步阻塞');

  const firstView = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const list = document.querySelector('[data-testid="message-list"]');
    const last = msgs[msgs.length - 1];
    const textEl = last ? (last.querySelector('[data-testid="message-text"]') || last) : null;
    const lr = last ? last.getBoundingClientRect() : null;
    const listRect = list ? list.getBoundingClientRect() : null;
    const firstTextEl = msgs[0] ? (msgs[0].querySelector('[data-testid="message-text"]') || msgs[0]) : null;
    return {
      count: msgs.length,
      firstText: firstTextEl ? (firstTextEl.textContent || '').trim() : null,
      lastText: textEl ? (textEl.textContent || '').trim() : null,
      lastRect: lr ? { left: lr.left, top: lr.top, right: lr.right, bottom: lr.bottom } : null,
      listRect: listRect ? { left: listRect.left, top: listRect.top, right: listRect.right, bottom: listRect.bottom } : null,
      viewport: { width: window.innerWidth, height: window.innerHeight }
    };
  });
  assert.ok(firstView.count >= 1, '首屏应展示最近消息');
  assert.ok(firstView.count <= 60, `初始加载的消息视图不超过 60 条（实际 ${firstView.count}）`);
  assert.ok(firstView.lastText.includes('历史消息 1000'), `最后一条为最近消息（实际：${firstView.lastText}）`);
  assert.ok(firstView.firstText !== '历史消息 1', '首屏不应把 1,000 条全部塞入视图');
  assert.ok(firstView.lastRect.left >= -0.5 && firstView.lastRect.right <= 393.5, '最近消息横向完整可见');
  assert.ok(firstView.lastRect.top >= 0 && firstView.lastRect.bottom <= 852.5, '最近消息纵向可见');

  // 可返回首页。
  await click(ctx, '[data-testid="chat-back"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]') && !document.querySelector('[data-testid="conversation"]'),
    [], { timeout: 2000, label: '从长历史会话返回首页' });

  // 再次进入，向上取更早记录。
  await openConversation(ctx, 'moli');
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"]').length > 0, [], { label: '再次显示缓存消息' });
  const beforeCount = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const first = msgs[0];
    const textEl = first ? (first.querySelector('[data-testid="message-text"]') || first) : null;
    return { count: msgs.length, firstText: textEl ? (textEl.textContent || '').trim() : null };
  });
  const idxOf = (text) => {
    const m = /历史消息\s*(\d+)/.exec(text || '');
    return m ? Number(m[1]) : null;
  };
  const firstIndexBefore = idxOf(beforeCount.firstText);
  assert.ok(firstIndexBefore > 1, '初始窗口应从最近记录开始，不包含最早消息');

  await evaluate(ctx.cdp, () => {
    const list = document.querySelector('[data-testid="message-list"]');
    if (!list) return false;
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));
    return true;
  });
  await sleep(80);
  const hasLoadEarlier = await evaluate(ctx.cdp, () => {
    const btn = document.querySelector('[data-testid="load-earlier"]');
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  if (hasLoadEarlier) {
    await click(ctx, '[data-testid="load-earlier"]');
  }
  await waitFor(ctx.cdp, (n) => document.querySelectorAll('[data-testid="message"]').length > n,
    [beforeCount.count], { timeout: 2500, label: '向上加载更早记录' });
  const afterLoad = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const first = msgs[0];
    const textEl = first ? (first.querySelector('[data-testid="message-text"]') || first) : null;
    return { count: msgs.length, firstText: textEl ? (textEl.textContent || '').trim() : null };
  });
  assert.ok(afterLoad.count > beforeCount.count, '加载更早记录后消息数量增加');
  const firstIndexAfter = idxOf(afterLoad.firstText);
  assert.ok(firstIndexAfter !== null && firstIndexAfter < firstIndexBefore,
    `向上加载后可见更早的消息（之前 ${beforeCount.firstText}，之后 ${afterLoad.firstText}）`);

  // 读过更早记录后返回再进入：首屏窗口必须恢复初始 ≤60 条上限，不能把加载过的 100+ 条全留在视图。
  await click(ctx, '[data-testid="chat-back"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]') && !document.querySelector('[data-testid="conversation"]'),
    [], { timeout: 2000, label: '加载更早记录后返回首页' });
  await openConversation(ctx, 'moli');
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"]').length > 0, [], { label: '重新进入会话显示缓存' });
  const reenter = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const first = msgs[0];
    const last = msgs[msgs.length - 1];
    const firstText = first ? ((first.querySelector('[data-testid="message-text"]') || first).textContent || '').trim() : null;
    const lastText = last ? ((last.querySelector('[data-testid="message-text"]') || last).textContent || '').trim() : null;
    return { count: msgs.length, firstText, lastText };
  });
  assert.ok(reenter.count >= 1 && reenter.count <= 60,
    `重新进入会话首屏恢复不超过 60 条（实际 ${reenter.count}）`);
  assert.ok(reenter.lastText.includes('历史消息 1000'), '重新进入后最后一条仍是最近消息');
  assert.ok(reenter.firstText !== '历史消息 1', '重新进入不保留已加载的全部更早记录');

  // 群聊一千条历史 + 接力：墨璃输出时上翻，墨璃完成后新增溟月待回复占位不得挤掉当前阅读的首条消息（S08/P04）。
  const groupHistory = [];
  for (let i = 0; i < 1000; i++) {
    const n = i + 1;
    if (i % 2 === 0) {
      groupHistory.push({ id: `gh-u-${n}`, role: 'user', text: `问题 ${n}`, ts: at(8, 0) + i * 1000 });
    } else {
      groupHistory.push({ id: `gh-a-${n}`, role: 'assistant', memberId: 'moli', text: `回答 ${n}`, ts: at(8, 0) + i * 1000 });
    }
  }
  await openPage(ctx, { id: 'P04-group', width: 393, height: 852 });
  await mount(ctx, { seed: { history: { group: groupHistory } }, avatars });
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '群聊长历史首页' });
  await openConversation(ctx, 'group');
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-testid="message"]').length > 0, [], { timeout: 2000, label: '群聊缓存消息' });
  const groupInitial = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const textOf = (m) => ((m.querySelector('[data-testid="message-text"]') || m).textContent || '').trim();
    const list = document.querySelector('[data-testid="message-list"]');
    return {
      count: msgs.length,
      firstText: msgs[0] ? textOf(msgs[0]) : null,
      lastText: msgs[msgs.length - 1] ? textOf(msgs[msgs.length - 1]) : null,
      scrollable: !!list && list.scrollHeight > list.clientHeight
    };
  });
  assert.ok(groupInitial.count >= 1 && groupInitial.count <= 60,
    `群聊首次打开首屏不超过 60 条（实际 ${groupInitial.count}）`);
  assert.ok(groupInitial.lastText.includes('1000'), '群聊首屏显示最近消息');
  assert.ok(groupInitial.scrollable, '群聊长历史应可滚动');

  // 通过引擎设置「墨璃→溟月」接力并发送，服务记录墨璃首棒请求。
  await evaluate(ctx.cdp, () => {
    const engine = window.__iphoneApp.engine;
    engine.setDraft('group', '接力问题');
    engine.openPanel();
    engine.setPanelTargets(['moli', 'mingyue']);
    engine.setPanelMode('relay');
    engine.confirmPanel();
    engine.send();
    return true;
  });
  await waitFor(ctx.cdp, () => window.__ui.log.requests.some((r) => r.memberId === 'moli' && r.mode === 'relay'),
    [], { timeout: 2000, label: '接力首棒墨璃请求' });
  const relayReq = await evaluate(ctx.cdp, () => {
    const reqs = window.__ui.log.requests;
    return reqs[reqs.length - 1];
  });
  assert.strictEqual(relayReq.memberId, 'moli');

  // 上翻到指定位置，记录顶端可见消息及其相对列表顶部的像素偏移。
  const groupScrollState = () => {
    const list = document.querySelector('[data-testid="message-list"]');
    if (!list) return null;
    const listRect = list.getBoundingClientRect();
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const textOf = (m) => ((m.querySelector('[data-testid="message-text"]') || m).textContent || '').trim();
    let top = null;
    for (const m of msgs) {
      const r = m.getBoundingClientRect();
      if (r.bottom > listRect.top + 1) {
        top = { text: textOf(m), offset: r.top - listRect.top, connected: m.isConnected };
        break;
      }
    }
    return {
      scrollTop: list.scrollTop,
      top,
      count: msgs.length,
      firstText: msgs[0] ? textOf(msgs[0]) : null,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight
    };
  };
  const topBefore = await evaluate(ctx.cdp, () => {
    const list = document.querySelector('[data-testid="message-list"]');
    if (!list) return null;
    const max = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = Math.min(590, max);
    list.dispatchEvent(new Event('scroll'));
    const listRect = list.getBoundingClientRect();
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const textOf = (m) => ((m.querySelector('[data-testid="message-text"]') || m).textContent || '').trim();
    let top = null;
    for (const m of msgs) {
      const r = m.getBoundingClientRect();
      if (r.bottom > listRect.top + 1) {
        top = { text: textOf(m), offset: r.top - listRect.top };
        break;
      }
    }
    return { scrollTop: list.scrollTop, top, count: msgs.length, firstText: msgs[0] ? textOf(msgs[0]) : null };
  });
  assert.ok(topBefore && topBefore.top, '应能上翻到可见历史消息');
  assert.ok(topBefore.scrollTop > 0, '已上翻离开底部');

  // 墨璃先流式输出半句：阅读锚点与偏移不变。
  await evaluate(ctx.cdp, (reqId) => {
    window.__iphoneApp.engine.receive({ type: 'chunk', requestId: reqId, text: '墨璃正在整理要点' });
    return true;
  }, relayReq.id);
  await sleep(50);
  const topDuring = await evaluate(ctx.cdp, groupScrollState);
  assert.ok(topDuring && topDuring.top, '流式输出时仍有可见历史消息');
  assert.strictEqual(topDuring.top.text, topBefore.top.text, '墨璃流式输出时上翻的阅读锚点保持');
  assert.ok(Math.abs(topDuring.top.offset - topBefore.top.offset) <= 4, '流式输出不移动阅读位置');

  // 墨璃完成：接力启动溟月，新增待回复占位，不得挤掉当前阅读的首条消息或造成跳动。
  await evaluate(ctx.cdp, (reqId) => {
    window.__iphoneApp.engine.receive({ type: 'done', requestId: reqId, text: '墨璃完整要点' });
    return true;
  }, relayReq.id);
  await waitFor(ctx.cdp, () => window.__ui.log.requests.some((r) => r.memberId === 'mingyue'),
    [], { timeout: 2000, label: '接力第二棒溟月请求' });
  await sleep(90);
  const topAfter = await evaluate(ctx.cdp, groupScrollState);
  assert.ok(topAfter && topAfter.top, '墨璃完成后仍有可见历史消息');
  assert.strictEqual(topAfter.top.text, topBefore.top.text,
    '墨璃完成后新增下一位待回复占位不得挤掉当前阅读的首条消息');
  assert.strictEqual(topAfter.top.connected, true, '阅读锚点消息 DOM 保持连接');
  assert.ok(Math.abs(topAfter.top.offset - topBefore.top.offset) <= 4, '新增待回复占位后阅读位置不跳动');
});

test('P05', '连续 100 个累计文本片段：始终只有一个对应回复气泡，已完成气泡保持原位，最终文本等于完整答案', async (ctx) => {
  await openPage(ctx, { id: 'P05', width: 393, height: 852 });
  const avatars = {};
  for (const id of ALL) avatars[id] = { designated: ctx.asset(id, 'designated') };
  const seedMessages = [];
  const seededAssistantTexts = [];
  for (let i = 1; i <= 6; i++) {
    const userText = i === 6 ? '昨天的问题' : `旧问题 ${i}`;
    const assistantText = i === 6 ? '较早的回答' : `较早的回答 ${i}`;
    seedMessages.push({ id: `old-u-${i}`, role: 'user', text: userText, ts: at(9, 10 + i) });
    seedMessages.push({ id: `old-a-${i}`, role: 'assistant', memberId: 'moli', text: assistantText, ts: at(9, 10 + i) + 500 });
    seededAssistantTexts.push(assistantText);
  }
  const seed = {
    history: { moli: seedMessages }
  };
  await mount(ctx, { seed, avatars });
  await openConversation(ctx, 'moli');
  await fill(ctx, '[data-testid="composer-input"]', '请回答');
  await click(ctx, '[data-testid="send-button"]');
  await waitFor(ctx.cdp, () => window.__ui.log.requests.length >= 1, [], { timeout: 2000, label: '发送请求' });
  const reqId = await evaluate(ctx.cdp, () => {
    const list = window.__ui.log.requests;
    return list.length ? list[list.length - 1].id : null;
  });
  assert.ok(reqId, '服务应记录到请求 id');

  // 回复进行中：输入下一句并按回车尝试发送，应保留草稿、提示等待、保持输入焦点与光标，且不补发。
  await fill(ctx, '[data-testid="composer-input"]', '下一句');
  const caretState = await evaluate(ctx.cdp, () => {
    const input = document.querySelector('[data-testid="composer-input"]');
    const active = document.activeElement;
    if (!input) return null;
    input.focus();
    input.setSelectionRange(1, 1);
    return {
      activeTestid: active && active.getAttribute ? active.getAttribute('data-testid') : null,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd
    };
  });
  assert.ok(caretState, '应存在输入框');
  assert.strictEqual(caretState.activeTestid, 'composer-input', '输入下一句后焦点在输入框');
  assert.strictEqual(caretState.selectionStart, 1);
  assert.strictEqual(caretState.selectionEnd, 1);
  await pressEnter(ctx);
  const afterAttempt = await evaluate(ctx.cdp, () => {
    const input = document.querySelector('[data-testid="composer-input"]');
    const active = document.activeElement;
    const hint = [
      document.querySelector('[data-testid="composer-hint"]'),
      document.querySelector('[data-testid="conversation-notice"]'),
      document.querySelector('[data-testid="typing-indicator"]')
    ].map((el) => (el ? el.textContent : '')).join(' ').trim();
    const engine = window.__iphoneApp.engine;
    return {
      value: input ? input.value : null,
      activeTestid: active && active.getAttribute ? active.getAttribute('data-testid') : null,
      selectionStart: input ? input.selectionStart : null,
      selectionEnd: input ? input.selectionEnd : null,
      hint,
      draft: engine.conversation('moli').draft,
      requests: window.__ui.log.requests.length
    };
  });
  assert.strictEqual(afterAttempt.value, '下一句', '回复进行中保留新草稿');
  assert.strictEqual(afterAttempt.draft, '下一句', '引擎草稿未被清空');
  assert.strictEqual(afterAttempt.requests, 1, '上一轮未结束不产生新请求/不自动补发');
  assert.ok(/等待|正在回复|请稍候/.test(afterAttempt.hint),
    `回复中尝试发送应显示等待提示（实际：${afterAttempt.hint}）`);
  assert.strictEqual(afterAttempt.activeTestid, 'composer-input', '等待提示出现后输入框不失焦');
  assert.strictEqual(afterAttempt.selectionStart, 1, '重渲染后光标位置保持');
  assert.strictEqual(afterAttempt.selectionEnd, 1, '重渲染后选区保持');

  // 记录已完成气泡的 DOM 节点，后续流式片段应按消息更新而不是整屏重建。
  const oldCapture = await evaluate(ctx.cdp, () => {
    window.__oldAssistantEls = Array.from(document.querySelectorAll('[data-testid="message"][data-role="assistant"]'));
    window.__streamEl = null;
    return {
      count: window.__oldAssistantEls.length,
      texts: window.__oldAssistantEls.map((el) => ((el.querySelector('[data-testid="message-text"]') || el).textContent || '').trim())
    };
  });
  assert.strictEqual(oldCapture.count, 6, '六条已完成旧回复都在');
  assert.deepStrictEqual(oldCapture.texts, seededAssistantTexts);

  const finalText = '完整答案：' + '樱'.repeat(200) + '。';
  const expectedOrder = [];
  for (let k = 0; k < 6; k++) expectedOrder.push('user:', 'assistant:moli');
  expectedOrder.push('user:', 'assistant:moli');
  for (let i = 1; i <= 100; i++) {
    const text = finalText.slice(0, Math.max(1, Math.ceil(finalText.length * i / 100)));
    if (i === 21) {
      // 流式中途上翻查看旧消息。
      const scrolledUp = await evaluate(ctx.cdp, () => {
        const list = document.querySelector('[data-testid="message-list"]');
        if (!list) return null;
        list.scrollTop = 0;
        list.dispatchEvent(new Event('scroll'));
        return {
          atBottom: window.__iphoneApp.engine.conversation('moli').atBottom,
          scrollHeight: list.scrollHeight,
          clientHeight: list.clientHeight
        };
      });
      assert.ok(scrolledUp, '未找到消息列表');
      assert.ok(scrolledUp.scrollHeight > scrolledUp.clientHeight, '长历史会话应可滚动');
      assert.strictEqual(scrolledUp.atBottom, false, '流式中途上翻后离开底部');
    }
    if (i === 26) {
      // 手动滚回底部：新消息入口应立即消失，不得残留到下一次事件。
      const scrolledDown = await evaluate(ctx.cdp, () => {
        const list = document.querySelector('[data-testid="message-list"]');
        list.scrollTop = list.scrollHeight;
        list.dispatchEvent(new Event('scroll'));
        return {
          atBottom: window.__iphoneApp.engine.conversation('moli').atBottom,
          entry: window.__iphoneApp.engine.conversation('moli').newMessageEntry,
          domEntry: !!document.querySelector('[data-testid="new-message-entry"]')
        };
      });
      assert.strictEqual(scrolledDown.atBottom, true, '手动滚到底回到底部');
      assert.strictEqual(scrolledDown.entry, null, '手动滚到底清除新消息提示状态');
      assert.strictEqual(scrolledDown.domEntry, false, '手动滚到底后 DOM 不残留「新消息」按钮');
    }
    const step = await evaluate(ctx.cdp, async (requestId, chunkText, stepNo) => {
      const engine = window.__iphoneApp.engine;
      engine.receive({ type: 'chunk', requestId, text: chunkText });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
      const assistantEls = msgs.filter((m) => m.getAttribute('data-role') === 'assistant');
      const current = assistantEls[assistantEls.length - 1];
      if (!window.__streamEl && stepNo === 1) window.__streamEl = current;
      const input = document.querySelector('[data-testid="composer-input"]');
      const active = document.activeElement;
      const entryEl = document.querySelector('[data-testid="new-message-entry"]');
      return {
        step: stepNo,
        order: msgs.map((m) => `${m.getAttribute('data-role')}:${m.getAttribute('data-member-id') || ''}`),
        texts: msgs.map((m) => ((m.querySelector('[data-testid="message-text"]') || m).textContent || '').trim()),
        oldConnected: window.__oldAssistantEls.every((el) => el.isConnected),
        oldTexts: window.__oldAssistantEls.map((el) => ((el.querySelector('[data-testid="message-text"]') || el).textContent || '').trim()),
        streamSameNode: !!current && current === window.__streamEl && current.isConnected,
        activeTestid: active && active.getAttribute ? active.getAttribute('data-testid') : null,
        inputValue: input ? input.value : null,
        selectionStart: input ? input.selectionStart : null,
        selectionEnd: input ? input.selectionEnd : null,
        entryText: entryEl ? (entryEl.textContent || '').trim() : null
      };
    }, reqId, text, i);
    assert.strictEqual(step.order.length, 14, `第 ${i} 个片段后仍为 14 条消息（6 组已完成 + 新提问 + 一个回复气泡）`);
    assert.deepStrictEqual(step.order, expectedOrder, `第 ${i} 个片段后已完成气泡与角色顺序不变`);
    assert.strictEqual(step.oldConnected, true, `第 ${i} 个片段后已完成气泡 DOM 未被移除重建`);
    assert.deepStrictEqual(step.oldTexts, seededAssistantTexts, `第 ${i} 个片段后已完成气泡原文不变`);
    assert.strictEqual(step.streamSameNode, true, `第 ${i} 个片段后当前回复气泡复用同一节点`);
    assert.strictEqual(step.texts[step.texts.length - 1], text, `第 ${i} 个片段后唯一回复气泡文本为累计全文`);
    assert.strictEqual(step.activeTestid, 'composer-input', `第 ${i} 个片段后输入框仍保持焦点`);
    assert.strictEqual(step.inputValue, '下一句', `第 ${i} 个片段后下一句草稿仍在输入框`);
    assert.strictEqual(step.selectionStart, 1, `第 ${i} 个片段后光标位置保持`);
    assert.strictEqual(step.selectionEnd, 1, `第 ${i} 个片段后选区保持`);
    if (i >= 21 && i <= 25) {
      assert.ok(step.entryText && step.entryText.includes('新消息'), `第 ${i} 个片段时上翻状态应显示「新消息」入口`);
    }
    if (i >= 26) {
      assert.strictEqual(step.entryText, null, `第 ${i} 个片段时已回底，不残留「新消息」入口`);
    }
  }
  await evaluate(ctx.cdp, (requestId, full) => {
    window.__iphoneApp.engine.receive({ type: 'done', requestId, text: full });
  }, reqId, finalText);
  await sleep(60);
  const finalState = await evaluate(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message"]'));
    const assistants = msgs.filter((m) => m.getAttribute('data-role') === 'assistant');
    const last = assistants[assistants.length - 1];
    const input = document.querySelector('[data-testid="composer-input"]');
    const active = document.activeElement;
    const sendBtn = document.querySelector('[data-testid="send-button"]');
    const hint = [
      document.querySelector('[data-testid="composer-hint"]'),
      document.querySelector('[data-testid="conversation-notice"]'),
      document.querySelector('[data-testid="typing-indicator"]')
    ].map((el) => (el ? el.textContent : '')).join(' ').trim();
    const snap = window.__iphoneApp.engine.conversation('moli');
    return {
      total: msgs.length,
      assistantCount: assistants.length,
      lastText: last ? ((last.querySelector('[data-testid="message-text"]') || last).textContent || '').trim() : null,
      lastStatus: last ? last.getAttribute('data-status') : null,
      oldConnected: window.__oldAssistantEls.every((el) => el.isConnected),
      oldTexts: window.__oldAssistantEls.map((el) => ((el.querySelector('[data-testid="message-text"]') || el).textContent || '').trim()),
      streamSameNode: !!last && last === window.__streamEl && last.isConnected,
      hint,
      activeTestid: active && active.getAttribute ? active.getAttribute('data-testid') : null,
      inputValue: input ? input.value : null,
      selectionStart: input ? input.selectionStart : null,
      selectionEnd: input ? input.selectionEnd : null,
      sendDisabled: sendBtn ? sendBtn.disabled : null,
      draft: snap.draft,
      canSend: snap.composer.canSend,
      typing: snap.typing,
      requests: window.__ui.log.requests.length,
      entry: !!document.querySelector('[data-testid="new-message-entry"]')
    };
  });
  assert.strictEqual(finalState.total, 14, '最终仍只有 14 条消息');
  assert.strictEqual(finalState.assistantCount, 7, '最终仅七个墨璃回复气泡：六条已完成 + 一条新回复');
  assert.strictEqual(finalState.lastText, finalText, '最后文本等于完整答案');
  assert.strictEqual(finalState.lastStatus, 'done', '完成后状态为 done');
  assert.strictEqual(finalState.oldConnected, true, '完成后已完成气泡仍在原位');
  assert.deepStrictEqual(finalState.oldTexts, seededAssistantTexts, '完成后已完成气泡原文不变');
  assert.strictEqual(finalState.streamSameNode, true, '完成后新回复仍复用同一气泡');
  assert.ok(!/等待|正在回复|请稍候/.test(finalState.hint),
    `回复完成后不得残留等待提示（实际：${finalState.hint}）`);
  assert.deepStrictEqual(finalState.typing, [], '完成后结束等待');
  assert.strictEqual(finalState.inputValue, '下一句', '完成后保留下一句草稿');
  assert.strictEqual(finalState.draft, '下一句', '引擎保留下一句草稿');
  assert.strictEqual(finalState.activeTestid, 'composer-input', '完成后输入框仍有焦点');
  assert.strictEqual(finalState.selectionStart, 1, '完成后光标位置保持');
  assert.strictEqual(finalState.selectionEnd, 1, '完成后选区保持');
  assert.strictEqual(finalState.requests, 1, '等待期间没有自动补发下一句');
  assert.strictEqual(finalState.canSend, true, '上一轮结束后恢复发送');
  assert.strictEqual(finalState.sendDisabled, false, '发送键恢复可用');
  assert.strictEqual(finalState.entry, false, '回底后不残留新消息按钮');
});

test('F01', 'iPhone 17 尺寸：无横向溢出、未读不显示 0、选项卡/导航/三点菜单可点、音视频媒体可见', async (ctx) => {
  await openPage(ctx, { id: 'F01', width: 402, height: 874 });
  const seed = {
    history: {
      moli: [
        { id: 'u-m1', role: 'user', text: '给我发个语音和视频', ts: at(10, 1) },
        { id: 'a-m1', role: 'assistant', memberId: 'moli', text: '', ts: at(10, 2),
          media: [{ kind: 'audio', mime: 'audio/mp4', name: '语音.m4a', src: 'data:audio/mp4;base64,AAAA' }] },
        { id: 'a-m2', role: 'assistant', memberId: 'moli', text: '视频在这里', ts: at(10, 3),
          media: [{ kind: 'video', mime: 'video/mp4', name: 'clip.mp4', src: 'data:video/mp4;base64,AAAA' }] }
      ]
    }
  };
  await mount(ctx, { seed, avatars: {} });
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="home"]'), [], { label: '首页' });
  const homeState = await evaluate(ctx.cdp, () => ({
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    tabUnreadBadge: document.querySelector('.tabs [data-home-tab="unread"] b') ? document.querySelector('.tabs [data-home-tab="unread"] b').textContent : null,
    navButtons: document.querySelectorAll('[data-testid="floating-nav"] button').length,
    navTags: Array.from(document.querySelectorAll('[data-testid="floating-nav"] .nav-item')).map((el) => el.tagName)
  }));
  assert.strictEqual(homeState.width, 402);
  assert.ok(homeState.scrollWidth <= homeState.width + 0.5, '首页不得横向溢出');
  assert.strictEqual(homeState.tabUnreadBadge, null, '未读为 0 时不渲染数字徽标');
  assert.strictEqual(homeState.navButtons, 5, '底部五个导航按钮应可点击');
  assert.ok(homeState.navTags.every((tag) => tag === 'BUTTON'), '底部导航必须是 button');

  // 首页选项卡可筛选
  await click(ctx, '[data-home-tab="group"]');
  assert.strictEqual(await countOf(ctx, '[data-testid="private-card"]'), 0, '群聊选项卡隐藏私聊卡片');
  assert.strictEqual(await countOf(ctx, '[data-testid="group-entry"]'), 1, '群聊选项卡显示群入口');
  await click(ctx, '[data-home-tab="private"]');
  assert.strictEqual(await countOf(ctx, '[data-testid="group-entry"]'), 0, '私聊选项卡隐藏群入口');
  assert.strictEqual(await countOf(ctx, '[data-testid="private-card"][data-member-id="moli"]'), 1);
  await click(ctx, '[data-home-tab="unread"]');
  assert.ok(await evaluate(ctx.cdp, () => !!document.querySelector('[data-testid="home-empty"]')), '无未读时显示空态');
  await click(ctx, '[data-home-tab="all"]');
  assert.strictEqual(await countOf(ctx, '[data-testid="private-card"]'), 5, '全部选项卡恢复五位成员');

  // 底部导航与三点菜单都能打开弹层
  await click(ctx, '[data-action="nav-profile"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="app-sheet"]'), [], { label: '我的弹层' });
  assert.ok((await textOf(ctx, '[data-testid="app-sheet"]', '我的弹层')).includes('我的'));
  await click(ctx, '[data-testid="app-sheet"] .sheet-close');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="app-sheet"]'), [], { label: '关闭弹层' });
  await click(ctx, '[data-action="nav-compass"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="app-sheet"]'), [], { label: '状态弹层' });
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="app-sheet"]');
    return !!el && el.textContent.includes('近 14 天发送量') && el.textContent.includes('Pro · 80%');
  }, [], { label: '状态与用量数据渲染' });
  await click(ctx, '[data-testid="app-sheet"] .sheet-close');
  await click(ctx, '[data-action="nav-moments"]');
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="app-sheet"]');
    return !!el && el.textContent.includes('朋友圈') && el.textContent.includes('今天喝茶') &&
      el.querySelectorAll('[data-sheet-action="like-moment"]').length === 1;
  }, [], { label: '朋友圈弹层' });
  await click(ctx, '[data-sheet-action="like-moment"]');
  await waitFor(ctx.cdp, () => window.__ui.log.likes && window.__ui.log.likes.length === 1, [], { label: '朋友圈点赞' });
  await click(ctx, '[data-testid="app-sheet"] .sheet-close');

  // 聊天详情三点菜单可用
  await click(ctx, '[data-testid="private-card"][data-member-id="moli"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="conversation"]'), [], { label: '进入私聊' });
  const convOverflow = await evaluate(ctx.cdp, () => ({
    scrollWidth: document.documentElement.scrollWidth,
    width: window.innerWidth,
    rect: (() => { const r = document.querySelector('.conv-view').getBoundingClientRect(); return { left: r.left, right: r.right }; })(),
    headerMenu: !!document.querySelector('[data-testid="chat-menu"]')
  }));
  assert.ok(convOverflow.scrollWidth <= convOverflow.width + 0.5, '会话页不得横向溢出');
  assert.ok(convOverflow.rect.left >= -0.5 && convOverflow.rect.right <= convOverflow.width + 0.5, '会话页宽度与视口一致');
  assert.strictEqual(convOverflow.headerMenu, true, '右上角三点应为可点击按钮');
  await waitFor(ctx.cdp, () => document.querySelectorAll('.voice-msg audio, video.media-video').length >= 2, [],
    { label: '语音/视频媒体渲染' });
  const mediaState = await evaluate(ctx.cdp, () => ({
    audioSrc: document.querySelector('.voice-msg audio') ? document.querySelector('.voice-msg audio').getAttribute('src') : null,
    videoSrc: document.querySelector('video.media-video') ? document.querySelector('video.media-video').getAttribute('src') : null,
    audioWidth: document.querySelector('.voice-msg') ? document.querySelector('.voice-msg').getBoundingClientRect().width : 0
  }));
  assert.ok(mediaState.audioSrc && mediaState.audioSrc.startsWith('data:audio/'), '语音播放器应有可用 src');
  assert.ok(mediaState.videoSrc && mediaState.videoSrc.startsWith('data:video/'), '视频播放器应有可用 src');
  assert.ok(mediaState.audioWidth > 0, '语音播放器可见');
  // 表情面板与图片预览
  await click(ctx, '[data-testid="emoji-button"]');
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="app-sheet"]');
    return !!el && el.textContent.includes('我的表情包') && el.querySelectorAll('.sticker-cell').length === 1;
  }, [], { label: '表情与自定义表情包' });
  await click(ctx, '.sticker-cell');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="image-lightbox"]'), [], { label: '图片放大预览' });
  assert.ok(await evaluate(ctx.cdp, () => !!document.querySelector('[data-lightbox-action="save"]')), '图片预览应有保存/分享按钮');
  await click(ctx, '.lightbox-btn[data-lightbox-action="close"]');
  await click(ctx, '[data-testid="app-sheet"] .sheet-close');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="app-sheet"]'), [], { label: '关闭表情面板' });
  await click(ctx, '[data-testid="chat-menu"]');
  await waitFor(ctx.cdp, () => {
    const el = document.querySelector('[data-testid="app-sheet"]');
    return !!el && el.textContent.includes('聊天详情');
  }, [], { label: '聊天详情菜单' });
  await waitFor(ctx.cdp, () => document.querySelectorAll('[data-sheet-action="switch-session"]').length === 2,
    [], { label: '历史对话列表' });
  await click(ctx, '[data-sheet-action="switch-session"][data-session-id="s-moli-older"]');
  await waitFor(ctx.cdp, () => !document.querySelector('[data-testid="app-sheet"]'), [], { label: '切换历史对话后关闭弹层' });
  await waitFor(ctx.cdp, () => {
    const msgs = Array.from(document.querySelectorAll('[data-testid="message-text"]'));
    return msgs.some((el) => (el.textContent || '').includes('旧对话里的回答'));
  }, [], { label: '切换到旧对话的历史消息' });
  const switched = await evaluate(ctx.cdp, () => window.__ui.log.switchSession);
  assert.deepStrictEqual(switched, { memberId: 'moli', sessionId: 's-moli-older' });

  const kb = await evaluate(ctx.cdp, () => {
    window.__iphoneApp.setKeyboardInset(320);
    return {
      hasClass: document.querySelector('.phone').classList.contains('keyboard-open'),
      composer: document.querySelector('[data-testid="composer"]').getBoundingClientRect().bottom
    };
  });
  assert.strictEqual(kb.hasClass, true, '键盘弹出时标记 keyboard-open');
  assert.ok(kb.composer <= 874 - 320 + 0.5, '输入区位于键盘上方');
  const inputFontSize = await evaluate(ctx.cdp, () =>
    parseFloat(getComputedStyle(document.querySelector('[data-testid="composer-input"]')).fontSize));
  assert.ok(inputFontSize >= 16, `输入框字号至少 16px 防 iOS 自动缩放（实际 ${inputFontSize}）`);
  await evaluate(ctx.cdp, () => window.__iphoneApp.engine.openConversation('group'));
  await click(ctx, '[data-testid="recipient-button"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('.mention-panel'), [], { label: '点名面板' });
  const panelState = await evaluate(ctx.cdp, () => {
    const panel = document.querySelector('.mention-panel');
    const r = panel.getBoundingClientRect();
    return { bottom: r.bottom, cancel: !!panel.querySelector('[data-testid="panel-cancel"]') };
  });
  assert.ok(panelState.cancel && panelState.bottom <= 874 - 320 + 0.5, '键盘弹出时点名面板应停在键盘上方');
  await click(ctx, '[data-testid="panel-cancel"]');
  await click(ctx, '[data-testid="chat-menu"]');
  await waitFor(ctx.cdp, () => !!document.querySelector('[data-testid="app-sheet"] .sheet-card'), [], { label: '群聊详情弹层' });
  const sheetBottom = await evaluate(ctx.cdp, () => document.querySelector('.sheet-card').getBoundingClientRect().bottom);
  assert.ok(sheetBottom <= 874 - 320 + 0.5, '键盘弹出时底部弹层应停在键盘上方');
});

/* ───────────────────────── 运行 ───────────────────────── */

(async () => {
  let failed = 0;
  let server = null;
  let browser = null;
  try {
    server = await startServer();
    browser = await launchBrowser();
    const ctx = {
      cdp: browser.cdp,
      baseUrl: server.baseUrl,
      asset(id, kind) { return `${server.baseUrl}/__v4/${id}.jpg?role=${encodeURIComponent(kind || 'designated')}`; }
    };
    for (const t of tests) {
      try {
        await t.fn(ctx);
        console.log(`ok ${t.id} ${t.name}`);
      } catch (err) {
        failed++;
        console.error(`FAIL ${t.id} ${t.name}\n  ${String((err && err.message) || err).split('\n')[0]}`);
      }
    }
  } catch (err) {
    failed = Math.max(failed, tests.length, 1);
    console.error(`iphone-ui 无法运行：${(err && err.stack) || err}`);
  } finally {
    if (browser) await browser.close();
    if (server) await server.close();
  }
  if (failed) {
    console.error(`iphone-ui: ${failed}/${tests.length} failed`);
    process.exit(1);
  }
  console.log(`iphone-ui ok (${tests.length} scenarios)`);
})();
