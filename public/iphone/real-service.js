/*
 * 樱璃小筑 iPhone App · 真实后端接入层
 *
 * 把原型引擎（engine.js）的 service 契约接到服务器真实 /api/*：
 *   - 登录：POST /api/login（HttpOnly sisters_session Cookie）
 *   - 启动：/api/state + 每位成员 /sessions + /history
 *   - 发送：POST /api/accounts/{id}/chat（SSE：status/delta/media/done/error）
 *   - 查找：重新拉该成员 history，找请求开始之后的新回复
 *   - 同步：重新拉所有成员 history + 本地保存的群聊记录
 * 传输有两种：
 *   - 浏览器（部署到服务器 / 本地调试）：fetch + ReadableStream（同源，Cookie 自动带）
 *   - WKWebView 原生壳：window.webkit.messageHandlers.sakura（原生 URLSession 代发请求、带 Cookie、转发 SSE）
 * 群聊按原型引擎的编排（并行/接力/评审/指挥官）逐个成员调用各自的 /chat，回复由引擎汇总展示。
 */
(function (root) {
  'use strict';

  var MEMBERS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
  var NAMES = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛', lingshuang: '凌霜', mingyue: '溟月' };
  var GROUP_KEY = 'sakura.iphone.group.v1';
  var SESSION_KEY = 'sakura.iphone.sessions';

  /* ───────────────────────── 存储（localStorage / 原生 UserDefaults） ───────────────────────── */

  var memoryStore = {};
  var nativeChannel = null;
  try {
    if (root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.sakura) {
      nativeChannel = root.webkit.messageHandlers.sakura;
    }
  } catch (e) { nativeChannel = null; }

  function storageGet(key) {
    try {
      var v = root.localStorage.getItem(key);
      if (v != null) return v;
    } catch (e) {}
    try {
      if (root.__SAKURA_STORAGE_SEED__ && Object.prototype.hasOwnProperty.call(root.__SAKURA_STORAGE_SEED__, key)) {
        return root.__SAKURA_STORAGE_SEED__[key];
      }
    } catch (e) {}
    return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
  }

  function storageSet(key, value) {
    memoryStore[key] = value;
    try { root.localStorage.setItem(key, value); } catch (e) {}
    if (nativeChannel) {
      try { nativeChannel.postMessage({ type: 'storage', key: key, value: value }); } catch (e) {}
    }
  }

  function loadSessionStore() {
    var raw = storageGet(SESSION_KEY);
    if (!raw) return {};
    try {
      var obj = JSON.parse(raw);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  }

  function saveSessionStore(store) {
    try { storageSet(SESSION_KEY, JSON.stringify(store || {})); } catch (e) {}
  }

  /* ───────────────────────── 原生桥回调 ───────────────────────── */

  var nativePending = {};
  var nativeSeq = 0;
  var nativeStreams = {};
  var nativeStreamSeq = 0;

  root.__sakuraNativeResolve = function (id, status, body, err) {
    var p = nativePending[id];
    if (!p) return;
    delete nativePending[id];
    if (err && !status) {
      var netErr = new Error(err);
      netErr.status = 0;
      netErr.network = true;
      p.reject(netErr);
      return;
    }
    p.resolve({ status: status, body: body || '' });
  };
  root.__sakuraNativeSSE = function (id, event, data) {
    var s = nativeStreams[id];
    if (!s) return;
    var parsed = data;
    try { parsed = JSON.parse(data); } catch (e) { parsed = data; }
    s.onEvent(event, parsed);
  };
  root.__sakuraNativeSSEHttpError = function (id, status, body) {
    var s = nativeStreams[id];
    if (!s) return;
    delete nativeStreams[id];
    s.onHttpError(status, body || '');
  };
  root.__sakuraNativeSSEEnd = function (id, err) {
    var s = nativeStreams[id];
    if (!s) return;
    delete nativeStreams[id];
    s.onEnd(err || '');
  };

  function nativeHttp(method, path, body) {
    return new Promise(function (resolve, reject) {
      var id = ++nativeSeq;
      nativePending[id] = { resolve: resolve, reject: reject };
      try {
        nativeChannel.postMessage({
          type: 'http', id: id, method: method, path: path,
          body: body == null ? null : JSON.stringify(body)
        });
      } catch (e) {
        delete nativePending[id];
        reject(e);
      }
    });
  }

  function http(method, path, body) {
    if (nativeChannel) return nativeHttp(method, path, body);
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined && body !== null) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return root.fetch(path, opts).then(function (res) {
      return res.text().then(function (text) { return { status: res.status, body: text }; });
    });
  }

  function apiRequest(method, path, body) {
    function run(tries) {
      return http(method, path, body).catch(function (e) {
        if (method === 'GET' && tries > 0) {
          return new Promise(function (resolve) { setTimeout(resolve, 500); })
            .then(function () { return run(tries - 1); });
        }
        throw e;
      });
    }
    return run(method === 'GET' ? 1 : 0).then(function (r) {
      var data = null;
      if (r.body) { try { data = JSON.parse(r.body); } catch (e) { data = null; } }
      if (r.status === 401) {
        var e = new Error('未登录'); e.code = 'unauthorized'; e.status = 401; throw e;
      }
      if (r.status < 200 || r.status >= 300) {
        var err = new Error((data && data.error) || ('请求失败（' + r.status + '）'));
        err.status = r.status; err.code = data && data.code; throw err;
      }
      return data || {};
    });
  }

  /* ───────────────────────── SSE 解析 ───────────────────────── */

  function parseFrame(frame, onEvent) {
    var event = 'message';
    var dataLines = [];
    var lines = frame.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
      if (line.indexOf('event:') === 0) event = line.slice(6).trim();
      else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    var raw = dataLines.join('\n');
    var d;
    try { d = JSON.parse(raw); } catch (e) { d = raw; }
    onEvent(event, d);
  }

  function createSseParser(onEvent) {
    var buf = '';
    return {
      push: function (text) {
        if (typeof text !== 'string' || !text) return;
        buf += text;
        if (buf.indexOf('\r') >= 0) buf = buf.replace(/\r\n/g, '\n');
        var start = 0;
        var idx;
        try {
          while ((idx = buf.indexOf('\n\n', start)) >= 0) {
            var frame = buf.slice(start, idx);
            start = idx + 2;
            if (frame) parseFrame(frame, onEvent);
          }
        } finally {
          if (start > 0) buf = buf.slice(start);
        }
      }
    };
  }

  function openSSE(path, body, handlers) {
    if (nativeChannel) {
      var nid = ++nativeStreamSeq;
      var nstopped = false;
      var nended = false;
      nativeStreams[nid] = {
        onEvent: function (ev, data) { if (!nstopped) handlers.onEvent(ev, data); },
        onHttpError: function (status, bodyText) {
          if (nstopped || nended) return;
          nended = true; handlers.onHttpError(status, bodyText);
        },
        onEnd: function (err) {
          if (nstopped || nended) return;
          nended = true; handlers.onEnd(err || '');
        }
      };
      try {
        nativeChannel.postMessage({ type: 'sse', id: nid, path: path, body: JSON.stringify(body || {}) });
      } catch (e) {
        delete nativeStreams[nid];
        root.setTimeout(function () { handlers.onEnd('bridge'); }, 0);
      }
      return function abort() {
        if (nstopped) return;
        nstopped = true;
        delete nativeStreams[nid];
        try { nativeChannel.postMessage({ type: 'sseClose', id: nid }); } catch (e) {}
      };
    }

    var ctrl = new AbortController();
    var stopped = false;
    root.fetch(path, {
      method: 'POST', credentials: 'same-origin', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) { if (!stopped) handlers.onHttpError(res.status, t); });
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        return res.text().then(function (t) {
          if (stopped) return;
          var parser = createSseParser(handlers.onEvent);
          parser.push(t);
          handlers.onEnd('');
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var parser2 = createSseParser(handlers.onEvent);
      function pump() {
        return reader.read().then(function (r) {
          if (stopped) return;
          if (r.done) { handlers.onEnd(''); return; }
          parser2.push(dec.decode(r.value, { stream: true }));
          return pump();
        });
      }
      return pump();
    }).catch(function (err) {
      if (stopped || ctrl.signal.aborted) return;
      handlers.onEnd((err && err.message) || 'network');
    });
    return function abort() {
      if (stopped) return;
      stopped = true;
      try { ctrl.abort(); } catch (e) {}
    };
  }

  /* ───────────────────────── 数据映射 ───────────────────────── */

  function normText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  function nameOf(id) { return NAMES[id] || id || ''; }

  function pickSession(sessions) {
    if (!Array.isArray(sessions) || !sessions.length) return null;
    return sessions.find(function (s) { return s.isPrimary && !s.archived; }) ||
      sessions.find(function (s) { return !s.archived; }) || sessions[0];
  }

  function mediaUrlFor(memberId, raw) {
    var source = raw && raw.source;
    if (!source) return '';
    if (source.type === 'data' || source.type === 'local') return source.url || '';
    // 原生壳里由 WKURLSchemeHandler（sakura-media://）带 Cookie 转发，
    // 避免 file:// 页面直接请求 https 媒体时丢 Cookie/被 WebKit 拦截。
    var base = proxyBase();
    if (source.type === 'upload') {
      return source.id ? base + '/api/uploads/' + encodeURIComponent(source.id) + '/content' : '';
    }
    var q = 'name=' + encodeURIComponent(raw.name || 'file');
    if (source.type === 'daemon') q += '&path=' + encodeURIComponent(source.path || '');
    else if (source.url) q += '&url=' + encodeURIComponent(source.url);
    else return '';
    if (raw.fallbackUrl) q += '&fallback=' + encodeURIComponent(raw.fallbackUrl);
    return base + '/api/accounts/' + encodeURIComponent(memberId) + '/media?' + q;
  }

  function proxyBase() {
    return nativeChannel ? 'sakura-media://sisters.sssuper.xyz' : '';
  }

  var TOOL_NOISE_RE = /^(?:connect Muse to\b|(?:running|using|calling|executing|starting|launching|delegating to|spawning)\b.*\b(?:tool|command|browser|device|subagent|sub-agent|agent)\b|(?:tool|browser|device|subagent|sub-agent|agent)\b.*\b(?:running|started|working|in progress)\b|(?:generating|creating|rendering|drawing|making)\b.*\b(?:image|picture|photo|video|gif|audio|file|document)\b|(?:image|video|audio) (?:generation|rendering)\b|(?:searching|browsing|reading|writing|editing|uploading|downloading|fetching|checking)\b.*(?:\.\.\.|…|:|：)?$|正在(?:运行|调用|执行|连接|生成|绘制|创建|搜索|浏览|读取|写入|上传|下载).*(?:工具|命令|浏览器|设备|图片|图像|视频|子代理|子任务|文件)?$|(?:图片|图像|视频|音频)?生成(?:中|正在进行)?$|(?:子代理|子任务)(?:运行中|执行中|已启动|工作中)$|browser|computer use|web search|terminal|shell|tool|tools|thinking|working|searching)$/i;

  function isToolNoiseLine(line) {
    var t = String(line || '').trim();
    if (!t || t.length > 90 || /[。！？.!?]$/.test(t)) return false;
    return TOOL_NOISE_RE.test(t);
  }

  function stripToolNoise(text) {
    var lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    while (lines.length && isToolNoiseLine(lines[0])) lines.shift();
    return lines.join('\n').replace(/^\n+/, '');
  }

  function extractOptionBlock(text) {
    var labels = [];
    var out = String(text || '').replace(/【选项】\s*\n([\s\S]*?)\n?\s*【\/选项】/g, function (whole, body) {
      for (var line of body.split('\n')) {
        var m = /^\s*(?:[-*•]|\d+[.)、])\s*(.+?)\s*$/.exec(line);
        if (!m) continue;
        var label = m[1].replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^「|」$/g, '').trim();
        if (label && label.length <= 80 && labels.indexOf(label) < 0) labels.push(label);
        if (labels.length >= 6) break;
      }
      return '';
    });
    return { text: out, labels: labels };
  }

  function cleanAssistantText(text) {
    var s = String(text || '');
    s = s.replace(/\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:[^\]]*\]\]/gi, '')
      .replace(/\[credential:[^\]]*\]/gi, '「已隐藏的凭证」')
      .replace(/\[\[\s*(?:hatch_[a-z0-9_]*|widget)\s*:?[^\]\n]*$/i, '')
      .replace(/\[\[\s*(?:h|ha|hat|hatc|hatch|w|wi|wid|widg|widge)?$/i, '');
    return s.trim();
  }

  function deriveOptions(rawText, rawOptions) {
    if (Array.isArray(rawOptions)) {
      var clean = rawOptions.map(function (x) { return String(x || '').trim(); })
        .filter(function (x) { return x && x.length <= 80; });
      if (clean.length) return clean.slice(0, 6);
    }
    var s = String(rawText || '');
    if (!/\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:/i.test(s)) return [];
    var quoted = [];
    var re = /[「“]([^」”]{2,40})[」”]/g;
    var m;
    while ((m = re.exec(s))) {
      var q = m[1].trim();
      if (q && quoted.indexOf(q) < 0) quoted.push(q);
    }
    return quoted.slice(0, 6);
  }

  function prepareReplyContent(rawText, rawOptions) {
    var raw = String(rawText || '');
    var block = extractOptionBlock(raw);
    var options = deriveOptions(raw, rawOptions);
    if (!options.length && block.labels.length) options = block.labels;
    if (!options.length) {
      var lines = raw.replace(/\r\n/g, '\n').split('\n');
      var best = [], run = [];
      for (var i = 0; i < lines.length; i++) {
        var lm = /^\s*(?:[-*•]|\d+[.)、])\s*(.+?)\s*$/.exec(lines[i]);
        if (lm && lm[1].trim().length <= 60) run.push(lm[1].trim());
        else { if (run.length > best.length) best = run; run = []; }
      }
      if (run.length > best.length) best = run;
      if (/\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:/i.test(raw) && best.length >= 2) options = best.slice(0, 6);
    }
    var text = cleanAssistantText(stripToolNoise(block.text));
    return { text: text, options: options };
  }

  function normalizeMediaItem(memberId, raw) {
    if (!raw || typeof raw !== 'object' || !raw.source) return null;
    var mime = raw.mime || '';
    var name = raw.name || '文件';
    var kind = raw.kind || '';
    if (!kind || kind === 'file') {
      if (/^image\//.test(mime) || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|svg)$/i.test(name)) kind = 'image';
      else if (/^video\//.test(mime) || /\.(mp4|m4v|webm|mov|mkv)$/i.test(name)) kind = 'video';
      else if (/^audio\//.test(mime) || /\.(mp3|wav|ogg|m4a|aac|flac|opus|weba|webm)$/i.test(name)) kind = 'audio';
      else kind = 'file';
    }
    var source = raw.source.type === 'data' ? { type: 'data', url: raw.source.url }
      : raw.source.type === 'daemon' ? { type: 'daemon', path: raw.source.path }
      : raw.source.type === 'upload' ? { type: 'upload', id: raw.source.id }
      : { type: raw.source.type || 'http', url: raw.source.url };
    var item = {
      kind: kind, mime: mime, name: name, size: raw.size || null,
      key: raw.key || null, source: source, fallbackUrl: raw.fallbackUrl || null
    };
    item.src = mediaUrlFor(memberId, item);
    return item;
  }

  function normalizeMediaList(memberId, rawMedia) {
    var out = [];
    if (!Array.isArray(rawMedia)) return out;
    for (var i = 0; i < rawMedia.length; i++) {
      var item = normalizeMediaItem(memberId, rawMedia[i]);
      if (item && item.src) out.push(item);
    }
    return out;
  }

  function mapHistoryMessage(memberId, raw, index) {
    if (!raw) return null;
    var isUser = raw.role === 'user';
    var rawText = typeof raw.text === 'string' ? raw.text : '';
    var prepared = isUser ? { text: cleanAssistantText(rawText), options: [] }
      : prepareReplyContent(rawText, raw.options);
    var text = prepared.text;
    if (!isUser && isToolNoiseLine(text)) text = '';
    var media = normalizeMediaList(memberId, raw.media);
    if (!text.trim() && !media.length && !prepared.options.length) return null;
    var id;
    if (raw.id != null) id = 'h:' + memberId + ':' + raw.id;
    else id = 'h:' + memberId + ':' + (raw.seq != null ? ('s' + raw.seq) : ('i' + index)) + ':' + (raw.ts || 0);
    var ts = typeof raw.ts === 'number' && isFinite(raw.ts) ? raw.ts : null;
    var mapped = isUser ? { id: id, role: 'user', text: text, ts: ts }
      : { id: id, role: 'assistant', memberId: memberId, text: text, ts: ts };
    if (media.length) mapped.media = media;
    if (!isUser && prepared.options.length) mapped.options = prepared.options;
    return mapped;
  }

  function normalizeHistory(memberId, rawMessages) {
    var out = [];
    if (!Array.isArray(rawMessages)) return out;
    for (var i = 0; i < rawMessages.length; i++) {
      var m = mapHistoryMessage(memberId, rawMessages[i], i);
      if (m) out.push(m);
    }
    return out;
  }

  function existingMessages(engine, convId) {
    if (!engine || typeof engine.conversation !== 'function') return [];
    try {
      var snap = engine.conversation(convId);
      return snap && Array.isArray(snap.messages) ? snap.messages : [];
    } catch (e) { return []; }
  }

  function buildRepresentationIndex(existing) {
    function add(map, text, memberId, ts) {
      var list = map.get(text);
      if (!list) { list = []; map.set(text, list); }
      list.push({
        memberId: memberId || null,
        ts: typeof ts === 'number' && isFinite(ts) ? ts : null
      });
    }
    var users = new Map();
    var assistants = new Map();
    var list = existing || [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      var t = normText(m.text);
      if (!t) continue;
      if (m.role === 'user') add(users, t, null, m.ts);
      else add(assistants, t, m.memberId, m.ts);
    }
    return { users: users, assistants: assistants };
  }

  function isRepresented(candidate, existing, existingIndex) {
    if (!candidate) return false;
    var t = normText(candidate.text);
    if (!t) return false;
    var index = existingIndex || buildRepresentationIndex(existing);
    var entries = (candidate.role === 'user' ? index.users : index.assistants).get(t);
    if (!entries) return false;
    var candTs = typeof candidate.ts === 'number' && isFinite(candidate.ts) ? candidate.ts : null;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (candidate.role !== 'user' && candidate.memberId && entry.memberId && candidate.memberId !== entry.memberId) continue;
      // 同文但时间明显更晚：是之后的新一轮重复发言，不是同步回来的旧副本。
      if (candTs != null && entry.ts != null && candTs > entry.ts) continue;
      return true;
    }
    return false;
  }

  function filterNewMessages(convId, list, engine) {
    if (!Array.isArray(list) || !list.length) return [];
    var existing = existingMessages(engine, convId);
    // 群聊也走每位成员的 /chat，群聊问答会出现在成员历史里；
    // 私聊同步时排除已经在群聊里出现过的消息，避免串进私聊。
    if (convId !== 'group') existing = existing.concat(existingMessages(engine, 'group'));
    if (!existing.length) return list.slice();
    var index = buildRepresentationIndex(existing);
    return list.filter(function (m) { return !isRepresented(m, existing, index); });
  }

  function mapServerError(d, hasPartial) {
    d = d || {};
    var code = String(d.code || '');
    var msg = String(d.error || d.message || '');
    var status = Number(d.status) || 0;
    if (status === 401 || code === 'UNAUTHORIZED' || code === 'AUTH_EXPIRED' || code === 'auth_expired') {
      return { code: 'auth_expired' };
    }
    if (code === 'QUEUE_FULL') return { code: 'queue_full', delivered: false };
    if (code === 'QUEUE_TIMEOUT') return { code: 'queue_timeout', delivered: false };
    if (code === 'REPLY_TIMEOUT') return { code: 'stream_error' };
    if (code === 'rate_limited' || status === 429 || /频繁|请求过多/.test(msg)) {
      return { code: 'rate_limited', retryAfterSec: 30, delivered: false };
    }
    if (code === 'account_auth' || code === 'ACCOUNT_AUTH' || code === 'PROVIDER_UNAVAILABLE' ||
        code === 'PROVIDER_ERROR' || /尚未导入|Cookie|登录已过期|登录过期|账号.*过期|暂时不在|不可用/i.test(msg)) {
      return { code: 'unavailable' };
    }
    if (code === 'ABORTED' || hasPartial) return { code: 'stream_error' };
    return { code: 'unavailable' };
  }

  /* ───────────────────────── 群聊本地记录 ───────────────────────── */

  function loadGroupHistory() {
    var raw = storageGet(GROUP_KEY);
    if (!raw) return [];
    try {
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveGroupHistory(list) {
    try { storageSet(GROUP_KEY, JSON.stringify(list.slice(-300))); } catch (e) {}
  }

  /* ───────────────────────── 真实 service ───────────────────────── */

  function createRealService(options) {
    options = options || {};
    var sessionStore = options.sessionStore || {};
    var engine = options.engine || null;
    var notifyAuthExpired = options.onAuthExpired || function () {};
    var runtime = {
      sessions: sessionStore,
      requestStart: {},
      roundRecorded: {},
      groupHistory: null,
      aborters: {},
      sessionLists: {},
      sessionOpenSeq: {},
      sessionEpoch: {},
      unread: {},
      freshSessions: options.freshSessions === true
    };

    function attach(e) { engine = e; }
    function groupHistory() {
      if (!runtime.groupHistory) runtime.groupHistory = loadGroupHistory();
      return runtime.groupHistory;
    }

    function recordGroupUser(req, ts) {
      if (req.conversationId !== 'group') return;
      if (runtime.roundRecorded[req.roundId]) return;
      runtime.roundRecorded[req.roundId] = true;
      var list = groupHistory();
      var id = 'gu:' + ts + ':' + req.roundId;
      if (list.some(function (m) { return m.id === id; })) return;
      var targets = Array.isArray(req.targets) ? req.targets.slice() : MEMBERS.slice();
      list.push({
        id: id, role: 'user', text: req.text || '', ts: ts,
        targets: targets, recipientNames: targets.map(nameOf),
        mode: req.mode || 'parallel', hostId: req.hostId || null
      });
      saveGroupHistory(list);
    }

    function recordGroupAssistant(req, text, ts, mediaList, options) {
      if (req.conversationId !== 'group') return;
      var hasMedia = Array.isArray(mediaList) && mediaList.length > 0;
      if (typeof text !== 'string') text = '';
      if (!text.trim() && !hasMedia) return;
      var list = groupHistory();
      var id = 'ga:' + ts + ':' + req.memberId + ':' + (req.stage || 'reply');
      var entry = {
        id: id, role: 'assistant', memberId: req.memberId, stage: req.stage || 'reply',
        text: text, ts: Date.now()
      };
      if (Array.isArray(mediaList) && mediaList.length) entry.media = mediaList.slice();
      if (Array.isArray(options) && options.length) entry.options = options.slice();
      var idx = -1;
      for (var i = 0; i < list.length; i++) { if (list[i].id === id) { idx = i; break; } }
      if (idx >= 0) list[idx] = entry; else list.push(entry);
      saveGroupHistory(list);
    }

    function fetchMemberHistory(memberId, forceSessions) {
      return Promise.resolve().then(function () {
        if (forceSessions || !Object.prototype.hasOwnProperty.call(runtime.sessions, memberId)) {
          return apiRequest('GET', '/api/accounts/' + memberId + '/sessions').then(function (sr) {
            var sessions = Array.isArray(sr.sessions) ? sr.sessions : [];
            runtime.sessionLists[memberId] = sessions;
            var cur = null;
            if (runtime.sessions[memberId]) {
              cur = sessions.find(function (s) { return s.id === runtime.sessions[memberId]; }) || null;
            }
            if (!cur) cur = pickSession(sessions);
            runtime.sessions[memberId] = cur ? cur.id : null;
            runtime.unread[memberId] = cur ? (Number(cur.unread) || 0) : 0;
            saveSessionStore(runtime.sessions);
            return null;
          }, function (e) {
            if (e && e.code === 'unauthorized') throw e;
            throw e;
          });
        }
        return null;
      }).then(function () {
        var sid = runtime.sessions[memberId];
        var q = 'limit=200' + (sid ? '&session_id=' + encodeURIComponent(sid) : '');
        return apiRequest('GET', '/api/accounts/' + memberId + '/history?' + q).then(function (hr) {
          return normalizeHistory(memberId, hr.messages);
        }, function (e) {
          if (e && e.code === 'unauthorized') throw e;
          throw e;
        });
      });
    }

    function send(req) {
      if (!req || !req.memberId) return;
      var ts = Date.now();
      runtime.requestStart[req.id] = ts;
      var isGroup = req.conversationId === 'group';
      if (isGroup) recordGroupUser(req, ts);
      var text = isGroup ? (req.prompt || req.text || '') : (req.text || req.prompt || '');
      var body = {
        text: text,
        sessionId: runtime.sessions[req.memberId] || null,
        clientMsgId: uuid()
      };
      var partial = '';
      var mediaList = [];
      var optionList = [];
      var closed = false;
      function emit(ev) {
        if (!engine || closed) return;
        if (ev.type === 'done' || ev.type === 'error') closed = true;
        try { engine.receive(ev); } catch (e) {}
      }
      var abort = openSSE('/api/accounts/' + req.memberId + '/chat', body, {
        onEvent: function (ev, d) {
          d = d || {};
          if (ev === 'status') {
            emit({ type: 'progress', requestId: req.id });
          } else if (ev === 'heartbeat') {
            if (!closed) emit({ type: 'progress', requestId: req.id });
          } else if (ev === 'media') {
            var media = normalizeMediaList(req.memberId, [d.media])[0];
            if (media) {
              mediaList.push(media);
              emit({ type: 'media', requestId: req.id, media: media });
            }
          } else if (ev === 'delta') {
            if (typeof d.text === 'string') {
              partial = d.text;
              emit({ type: 'chunk', requestId: req.id,
                text: cleanAssistantText(stripToolNoise(d.text)) });
            }
          } else if (ev === 'done') {
            var prepared = prepareReplyContent(typeof d.text === 'string' ? d.text : partial, d.options);
            var finalText = prepared.text;
            optionList = prepared.options;
            if (isGroup) recordGroupAssistant(req, finalText, ts, mediaList, optionList);
            emit({ type: 'done', requestId: req.id, text: finalText,
              options: optionList.length ? optionList : undefined });
          } else if (ev === 'error') {
            var mapped = mapServerError(d, partial.trim().length > 0);
            if (mapped.code === 'auth_expired') notifyAuthExpired();
            emit({
              type: 'error', requestId: req.id, code: mapped.code,
              message: mapped.message, retryAfterSec: mapped.retryAfterSec, delivered: mapped.delivered
            });
          }
          // approval 事件暂不在 v1 处理
        },
        onHttpError: function (status, bodyText) {
          var data = {};
          try { data = JSON.parse(bodyText || '{}') || {}; } catch (e) { data = {}; }
          data.status = status;
          if (status === 401) {
            notifyAuthExpired();
            emit({ type: 'error', requestId: req.id, code: 'auth_expired' });
            return;
          }
          var mapped = mapServerError(data, partial.trim().length > 0);
          if (mapped.code === 'auth_expired') notifyAuthExpired();
          emit({
            type: 'error', requestId: req.id, code: mapped.code,
            message: mapped.message, retryAfterSec: mapped.retryAfterSec, delivered: mapped.delivered
          });
        },
        onEnd: function () {
          if (closed) return;
          emit({ type: 'error', requestId: req.id, code: 'stream_error', delivered: false });
        }
      });
      runtime.aborters[req.id] = abort;
      return abort;
    }

    function lookup(query) {
      if (!query) return;
      var lookupId = query.id;
      function finish(status, text) {
        if (!engine) return;
        try { engine.receive({ type: 'lookupResult', lookupId: lookupId, status: status, text: text }); } catch (e) {}
      }
      fetchMemberHistory(query.memberId, false).then(function (list) {
        var existing = existingMessages(engine, query.conversationId);
        var others = existing.filter(function (m) { return m && m.requestId !== query.requestId; });
        var otherIndex = buildRepresentationIndex(others);
        var startTs = runtime.requestStart[query.requestId] || 0;
        var slotText = normText(query.text || '');
        var candidates = list.filter(function (m) {
          if (!m || m.role !== 'assistant') return false;
          if (!m.text || !m.text.trim()) return false;
          if (normText(m.text) === slotText) return false;
          if (startTs && typeof m.ts === 'number' && m.ts < startTs - 10 * 60000) return false;
          if (isRepresented(m, others, otherIndex)) return false;
          return true;
        });
        var found = candidates.length ? candidates[candidates.length - 1] : null;
        if (found) finish('found', found.text);
        else finish('not_found');
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        finish('network_error');
      });
    }

    function sync() {
      var history = { group: [], unread: {} };
      var skipSessions = runtime.freshSessions;
      runtime.freshSessions = false;
      var epochAtStart = {};
      MEMBERS.forEach(function (id) { epochAtStart[id] = runtime.sessionEpoch[id] || 0; });
      return Promise.all(MEMBERS.map(function (id) {
        var forceSessions = !(skipSessions && runtime.sessions[id]);
        return fetchMemberHistory(id, forceSessions).then(function (list) {
          return { id: id, list: list };
        }, function (e) {
          if (e && e.code === 'unauthorized') return { unauthorized: true };
          return { id: id, failed: true };
        });
      })).then(function (results) {
        var failed = 0;
        var unauthorized = false;
        for (var i = 0; i < results.length; i++) {
          var r = results[i];
          if (r.unauthorized) { unauthorized = true; continue; }
          if (r.failed) { failed++; history[r.id] = []; continue; }
          if ((runtime.sessionEpoch[r.id] || 0) !== epochAtStart[r.id]) {
            history[r.id] = [];
            continue;
          }
          history[r.id] = filterNewMessages(r.id, r.list, engine);
        }
        if (unauthorized) { notifyAuthExpired(); return { ok: false }; }
        if (failed === MEMBERS.length) return { ok: false };
        history.group = filterNewMessages('group', groupHistory(), engine);
        var unread = {};
        MEMBERS.forEach(function (id) { unread[id] = Number(runtime.unread[id]) || 0; });
        return { ok: true, history: history, unread: unread };
      });
    }

    function listSessions(memberId, force) {
      if (!force && runtime.sessionLists[memberId]) return Promise.resolve(runtime.sessionLists[memberId]);
      return apiRequest('GET', '/api/accounts/' + memberId + '/sessions').then(function (sr) {
        var sessions = Array.isArray(sr.sessions) ? sr.sessions : [];
        runtime.sessionLists[memberId] = sessions;
        return sessions;
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    function currentSession(memberId) {
      return runtime.sessions[memberId] || null;
    }

    function conversationBusy(memberId) {
      if (!engine || typeof engine.conversation !== 'function') return false;
      try {
        var snap = engine.conversation(memberId);
        if (!snap) return false;
        if (Array.isArray(snap.typing) && snap.typing.length) return true;
        var messages = Array.isArray(snap.messages) ? snap.messages : [];
        for (var i = 0; i < messages.length; i++) {
          var m = messages[i];
          if (m && m.role === 'assistant' && (m.status === 'pending' || m.status === 'queued')) return true;
        }
      } catch (e) {}
      return false;
    }

    function openSession(memberId, sessionId, isActive) {
      var seq = (runtime.sessionOpenSeq[memberId] || 0) + 1;
      runtime.sessionOpenSeq[memberId] = seq;
      if (conversationBusy(memberId)) {
        var busyErr = new Error('正在回复中，请稍后再切换历史对话');
        busyErr.code = 'busy';
        return Promise.reject(busyErr);
      }
      var q = 'limit=200' + (sessionId ? '&session_id=' + encodeURIComponent(sessionId) : '');
      return apiRequest('GET', '/api/accounts/' + memberId + '/history?' + q).then(function (hr) {
        if (runtime.sessionOpenSeq[memberId] !== seq ||
            (typeof isActive === 'function' && !isActive()) ||
            conversationBusy(memberId)) {
          var stale = new Error('会话切换已取消');
          stale.code = 'stale';
          throw stale;
        }
        // 只有历史加载成功且仍是最新一次切换时才提交指针，失败/过期不污染当前会话。
        runtime.sessions[memberId] = sessionId || null;
        runtime.sessionEpoch[memberId] = (runtime.sessionEpoch[memberId] || 0) + 1;
        saveSessionStore(runtime.sessions);
        runtime.sessionLists[memberId] = null;
        return normalizeHistory(memberId, hr.messages);
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    function statusBoard() {
      return apiRequest('GET', '/api/status-board').then(function (data) {
        return data;
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    function stickers() {
      return apiRequest('GET', '/api/stickers').then(function (data) {
        var list = Array.isArray(data.stickers) ? data.stickers : [];
        return list.map(function (s) {
          return {
            id: s.id, label: s.label || '表情',
            src: proxyBase() + '/api/stickers/' + encodeURIComponent(s.id)
          };
        }).filter(function (s) { return s.id; });
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    function normalizeMoments(data) {
      var posts = data && Array.isArray(data.posts) ? data.posts : [];
      return posts.map(function (p) {
        var post = Object.assign({}, p);
        post.media = (Array.isArray(p.media) ? p.media : []).map(function (m) {
          return Object.assign({}, m, {
            src: proxyBase() + '/api/moments/media/' + encodeURIComponent(m.id)
          });
        });
        return post;
      });
    }

    function moments() {
      return apiRequest('GET', '/api/moments?viewer=me&limit=30').then(function (data) {
        return { posts: normalizeMoments(data) };
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    function likeMoment(id, liked) {
      return apiRequest('POST', '/api/moments/' + encodeURIComponent(id) + '/like', {
        author: 'me', liked: !!liked
      }).then(function (data) {
        return data && data.post ? normalizeMoments({ posts: [data.post] })[0] : null;
      }, function (e) {
        if (e && e.code === 'unauthorized') notifyAuthExpired();
        throw e;
      });
    }

    return {
      attach: attach,
      send: send,
      lookup: lookup,
      sync: sync,
      listSessions: listSessions,
      currentSession: currentSession,
      openSession: openSession,
      statusBoard: statusBoard,
      stickers: stickers,
      moments: moments,
      likeMoment: likeMoment,
      _runtime: runtime
    };
  }

  function uuid() {
    try {
      if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      var v = c === 'x' ? r : ((r & 0x3) | 0x8);
      return v.toString(16);
    });
  }

  /* ───────────────────────── 启动与登录界面 ───────────────────────── */

  async function loadAllHistory(sessionStore, stats) {
    var history = {};
    var unread = {};
    var failed = 0;
    async function loadMember(id) {
      try {
        var sr = await apiRequest('GET', '/api/accounts/' + id + '/sessions');
        var sessions = Array.isArray(sr.sessions) ? sr.sessions : [];
        var cur = null;
        if (sessionStore[id]) {
          cur = sessions.find(function (s) { return s.id === sessionStore[id]; }) || null;
        }
        if (!cur) cur = pickSession(sessions);
        sessionStore[id] = cur ? cur.id : null;
        unread[id] = cur ? (Number(cur.unread) || 0) : 0;
        var q = 'limit=200' + (sessionStore[id] ? '&session_id=' + encodeURIComponent(sessionStore[id]) : '');
        var hr = await apiRequest('GET', '/api/accounts/' + id + '/history?' + q);
        return normalizeHistory(id, hr.messages);
      } catch (e) {
        if (e && e.code === 'unauthorized') throw e;
        failed++;
        sessionStore[id] = sessionStore[id] || null;
        return [];
      }
    }
    var results = await Promise.all(MEMBERS.map(loadMember));
    for (var i = 0; i < MEMBERS.length; i++) history[MEMBERS[i]] = results[i];
    saveSessionStore(sessionStore);
    if (stats) { stats.failed = failed; stats.unread = unread; }
    return history;
  }

  var OVERLAY_CSS = [
    '#sakura-login{position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;overflow-y:auto;padding:max(24px,env(safe-area-inset-top)) 24px max(24px,env(safe-area-inset-bottom));',
    'background:radial-gradient(circle at 15% 10%,#3d1735 0%,#160d19 45%,#08070b 100%);',
    'font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;color:#fff;',
    '-webkit-tap-highlight-color:transparent;}',
    '#sakura-login .sk-card{width:100%;max-width:340px;margin:auto 0;padding:28px 22px 22px;border-radius:28px;border:1px solid rgba(255,255,255,.1);',
    'background:rgba(255,255,255,.065);box-shadow:0 24px 60px rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;text-align:center;}',
    '#sakura-login .sk-logo{width:64px;height:64px;border-radius:20px;display:grid;place-items:center;font-size:30px;font-weight:800;',
    'background:linear-gradient(135deg,#ff2b89 0%,#ff7a6b 100%);box-shadow:0 12px 30px rgba(254,3,119,.32);margin-bottom:16px;color:#fff;}',
    '#sakura-login h1{font-size:24px;font-weight:800;letter-spacing:.06em;margin:0 0 6px;}',
    '#sakura-login .sk-sub{color:#c5bccb;font-size:13px;margin:0 0 22px;}',
    '#sakura-login form{width:100%;display:flex;flex-direction:column;gap:12px;margin:0;}',
    '#sakura-login input{width:100%;height:50px;border-radius:15px;border:1px solid rgba(255,255,255,.14);',
    'background:rgba(18,16,22,.72);color:#fff;padding:0 16px;font-size:16px;outline:none;-webkit-appearance:none;appearance:none;}',
    '#sakura-login input:focus{border-color:rgba(255,101,104,.8);box-shadow:0 0 0 3px rgba(254,3,119,.16);}',
    '#sakura-login button{width:100%;height:50px;border-radius:15px;border:none;font-size:16px;font-weight:700;color:#fff;',
    'background:linear-gradient(106deg,#fe0377 0%,#ff6568 100%);box-shadow:0 8px 22px rgba(254,3,119,.28);cursor:pointer;}',
    '#sakura-login button:disabled{opacity:.6;box-shadow:none;}',
    '#sakura-login .sk-error{min-height:20px;margin-top:12px;font-size:13px;line-height:1.5;color:#ff9eb5;white-space:pre-wrap;}',
    '#sakura-login .sk-splash{display:flex;flex-direction:column;align-items:center;gap:16px;color:#c5bccb;font-size:14px;}',
    '#sakura-login .sk-dot{width:34px;height:34px;border-radius:50%;border:3px solid rgba(255,255,255,.16);border-top-color:#fe0377;animation:sk-spin .9s linear infinite;}',
    '@keyframes sk-spin{to{transform:rotate(360deg)}}',
    '#sakura-login .sk-hint{margin-top:14px;color:#8a8294;font-size:12px;line-height:1.6;}',
    '@media (prefers-color-scheme: light){#sakura-login{background:radial-gradient(circle at 15% 10%,#ffe1ef 0%,#f7f4f8 55%,#efeaf3 100%);color:#1d1822;}',
    '#sakura-login .sk-card{background:rgba(255,255,255,.82);border-color:rgba(0,0,0,.06);box-shadow:0 20px 50px rgba(70,30,80,.12);}',
    '#sakura-login .sk-sub,#sakura-login .sk-splash{color:#6f6878;}#sakura-login input{background:#fff;color:#1d1822;border-color:rgba(0,0,0,.1);}',
    '#sakura-login .sk-error{color:#c6284a;}#sakura-login .sk-hint{color:#8b8493;}}'
  ].join('');

  function injectOverlayStyles() {
    if (typeof document === 'undefined' || document.getElementById('sakura-login-style')) return;
    var st = document.createElement('style');
    st.id = 'sakura-login-style';
    st.textContent = OVERLAY_CSS;
    document.head.appendChild(st);
  }

  function friendlyLoginError(err) {
    if (!err) return '登录失败，请重试';
    if (err.code === 'unauthorized') return '密码不对';
    if (err.status === 429) return err.message || '尝试次数过多，10 分钟后再试';
    if (err.status === 0 ||
        /network|fetch|load failed|offline|bridge|断开|互联网|连接|timed out|超时/i.test(String(err.message || ''))) {
      return '网络连接失败，请检查网络后重试';
    }
    if (err.status >= 500) return '服务器暂时连不上，稍后再试';
    if (err.message && /[\u4e00-\u9fff]/.test(err.message) && err.message.length <= 60) return err.message;
    return '登录失败，请重试';
  }

  function boot() {
    if (typeof document === 'undefined' || booted) return;
    booted = true;
    injectOverlayStyles();
    showOverlay('splash', '正在连接…');
    apiRequest('GET', '/api/state').then(function () {
      startApp();
    }, function (err) {
      if (err && err.code === 'unauthorized') showOverlay('login', '');
      else showOverlay('login', friendlyLoginError(err));
    });
  }

  var booted = false;
  var appRunning = false;
  var currentApp = null;
  var overlay = null;
  var overlayMode = '';

  function showOverlay(mode, message) {
    if (typeof document === 'undefined') return;
    overlayMode = mode;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'sakura-login';
      overlay.innerHTML =
        '<div class="sk-card">' +
          '<div class="sk-logo">樱</div>' +
          '<h1>樱璃小筑</h1>' +
          '<div class="sk-sub">五姐妹都在这里</div>' +
          '<form id="sk-login-form" autocomplete="off" novalidate>' +
            '<input id="sk-login-password" type="password" placeholder="输入密码" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false">' +
            '<button id="sk-login-submit" type="submit">进入</button>' +
          '</form>' +
          '<div class="sk-splash"><div class="sk-dot"></div><span>正在连接…</span></div>' +
          '<div class="sk-error" id="sk-login-error"></div>' +
          '<div class="sk-hint">登录密码与主站相同</div>' +
        '</div>';
      document.body.appendChild(overlay);
      var form = overlay.querySelector('#sk-login-form');
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        submitLogin();
      });
    }
    var form = overlay.querySelector('#sk-login-form');
    var splash = overlay.querySelector('.sk-splash');
    var errEl = overlay.querySelector('#sk-login-error');
    var hint = overlay.querySelector('.sk-hint');
    if (mode === 'splash') {
      form.style.display = 'none';
      splash.style.display = 'flex';
      hint.style.display = 'none';
      errEl.textContent = '';
      return;
    }
    form.style.display = 'flex';
    splash.style.display = 'none';
    hint.style.display = '';
    errEl.textContent = message || '';
    var input = overlay.querySelector('#sk-login-password');
    var btn = overlay.querySelector('#sk-login-submit');
    btn.disabled = false;
    btn.textContent = '进入';
    if (input) { input.value = ''; }
  }

  function hideOverlay() {
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
    overlayMode = '';
  }

  function submitLogin() {
    if (!overlay) return;
    var input = overlay.querySelector('#sk-login-password');
    var btn = overlay.querySelector('#sk-login-submit');
    var errEl = overlay.querySelector('#sk-login-error');
    var password = input ? input.value : '';
    if (!password) { errEl.textContent = '请输入密码'; return; }
    btn.disabled = true;
    btn.textContent = '登录中…';
    errEl.textContent = '';
    apiRequest('POST', '/api/login', { password: password }).then(function () {
      if (input) input.value = '';
      if (currentApp) {
        // 登录过期后重新登录：刷新页面，用新的会话重新加载
        try { root.location.reload(); } catch (e) { showOverlay('login', ''); }
      } else {
        startApp();
      }
    }, function (err) {
      btn.disabled = false;
      btn.textContent = '进入';
      errEl.textContent = friendlyLoginError(err);
    });
  }

  function handleAuthExpired() {
    if (!appRunning) return;
    appRunning = false;
    showOverlay('login', '登录已过期，请重新输入密码');
  }

  function mountApp(history, sessionStore, skipInitialSync, unread) {
    hideOverlay();
    var clock = {
      now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); }
    };
    var service = createRealService({
      sessionStore: sessionStore,
      engine: null,
      onAuthExpired: handleAuthExpired,
      freshSessions: !skipInitialSync
    });
    var rootEl = document.getElementById('app');
    if (!rootEl) return;
    var app = root.IphoneApp.mount({
      root: rootEl,
      seed: { history: history || {}, unread: unread || {} },
      service: service,
      clock: clock,
      avatars: root.IphoneApp.DEMO_AVATARS,
      syncOnMount: !skipInitialSync
    });
    service.attach(app.engine);
    currentApp = app;
    appRunning = true;
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && appRunning && currentApp) {
        try { currentApp.engine.onForeground(); } catch (e) {}
      }
    });
    root.addEventListener('online', function () {
      if (!appRunning || !currentApp) return;
      try { currentApp.engine.setNetwork('online'); currentApp.engine.sync(); } catch (e) {}
    });
    root.addEventListener('offline', function () {
      if (!appRunning || !currentApp) return;
      try { currentApp.engine.setNetwork('offline'); } catch (e) {}
    });
  }

  function startApp() {
    var sessionStore = loadSessionStore();
    var stats = { failed: 0 };
    loadAllHistory(sessionStore, stats).then(function (history) {
      history.group = loadGroupHistory();
      // 刚在启动时完整拉过全部历史，无需挂载后立刻重复请求一遍；
      // 只有部分成员加载失败时才让初始 sync 立即补拉并呈现错误/重试。
      mountApp(history, sessionStore, stats.failed === 0, stats.unread || {});
    }, function (err) {
      if (err && err.code === 'unauthorized') { showOverlay('login', ''); return; }
      mountApp({ group: loadGroupHistory() }, sessionStore, false, {});
    });
  }

  var exported = {
    createRealService: createRealService,
    loadAllHistory: loadAllHistory,
    mapHistoryMessage: mapHistoryMessage,
    normalizeHistory: normalizeHistory,
    pickSession: pickSession,
    createSseParser: createSseParser,
    mapServerError: mapServerError,
    filterNewMessages: filterNewMessages,
    isRepresented: isRepresented,
    loadGroupHistory: loadGroupHistory,
    storage: { get: storageGet, set: storageSet },
    boot: boot
  };

  if (typeof module === 'object' && module.exports) module.exports = exported;
  root.SakuraReal = exported;

  if (typeof document !== 'undefined' && root.SAKURA_REAL) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
