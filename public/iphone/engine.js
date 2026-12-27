/*
 * 樱璃小筑 iPhone 交互原型 · 纯逻辑引擎
 *
 * 规格：kettu://artifact/art_01MASGV9BV822QHRJAHKVA5MMS（第 6 版，70 个验收场景）
 * 测试：test/iphone-behavior.test.js（59 个引擎场景）、test/iphone-ui.test.js（11 个界面场景）
 *
 * 运行环境：Node 直接 require（CommonJS）及浏览器 <script>（挂到 window.IphoneEngine）。
 * 不依赖 DOM、网络或真实时间；所有异步交互都通过注入的 clock / service 完成，便于确定性验收。
 *
 * ── 契约摘要 ─────────────────────────────────────────────────────────────
 * createPrototype({ clock, service, seed }) -> p
 *   clock:   { now(), setTimeout(fn, ms), clearTimeout(id) }
 *   service: {
 *     send(request),            // 每次向某成员某阶段发出请求时同步调用并记录
 *     lookup(query),            // 点击「查找剩余回复」时调用；结果通过 p.receive 回传
 *     sync()                    // 返回同步结果（或 Promise）：{ ok:true, history?, unread? } | { ok:false }
 *   }
 *   seed: { history:{ [convId]: msg[] }, unread:{ [convId]: n }, drafts?:{...}, layout?, network? }
 *   会话 id：群聊 'group'；私聊为成员 id：takagi / moli / xiaolin / lingshuang / mingyue（固定顺序）
 *   成员：Takagi、墨璃、小凛、凌霜、溟月；群名「樱璃小筑」；默认主持凌霜。
 *
 * 首页 p.home() -> {
 *   layout: 'cards'|'list',
 *   group: { id:'group', title:'樱璃小筑', pinned:true, lastText, lastSpeakerId, lastSpeakerName, ts, time, unread },
 *   privates: [{ id, memberId, name, lastText, ts, time, unread }],  // 按最后活动倒序，同时间按固定成员顺序，空会话靠后
 *   unreadTotal,
 *   loadState: { status:'ready'|'loading'|'error', message:null|'加载失败'|'同步失败', retryLabel:null|'重试' }
 * }
 *   空会话 lastText='还没有消息'、ts=null、time=null、unread=0；无文字图片摘要 '[图片]'，语音 '[语音]'。
 *   时间格式为本地 'HH:MM'。群始终置顶。
 *
 * 视图 p.view() -> { name:'home' } | { name:'conversation', conversationId }
 * 会话 p.conversation(convId) -> {
 *   id, title, memberId|null, locked,
 *   messages: [...可见消息...], totalMessages,      // 初始只暴露最近窗口（<=60 条），p.loadEarlier() 取更早
 *   draft,
 *   composer: { text, recipients:[ids], recipientLabel, mode, modeLabel, hostId, hostName, hostLabel, canSend, hint },
 *   typing: ['墨璃正在回复'|'等待墨璃'...],
 *   notice: string|null, atBottom:boolean, newMessageEntry:'新消息'|null,
 *   panel: null | { open, targets, mode, hostId, hostOptions, hint, canConfirm, doneLabel:'完成', cancelLabel:'取消' }
 * }
 *   群聊 recipientLabel 形如 '全员 · 5 人 / 并行'，子集为 '墨璃、溟月 · 2 人 / 并行'；模式标签：并行/接力/评审/指挥官。
 *   消息：
 *     user:      { id, role:'user', text, targets, recipientNames, status:'sent'|'failed', notice, canRetry, retryLabel, mode, hostId }
 *     assistant: { id, role:'assistant', memberId, name, text, ts, stage, stageLabel, status, notice, annotation,
 *                  canLookup, lookupLabel, canRetry, retryLabel, lookupPending, requestId, roundId }
 *   assistant status: pending | queued | done | error | interrupted | unconfirmed | empty | abnormal
 *   stageLabel: reply→回复、plan→分工、execute→执行、review→评审、summary→汇总
 *   查找入口文案 lookupLabel='查找剩余回复'；重试入口文案 retryLabel='重新发送'。
 *
 * 操作：openConversation(id)（清该会话未读）、goHome()、setDraft(convId,text)、send()、retry(id)、lookup(id)、
 *   setNetwork('online'|'offline')、unlock()、setLayout('cards'|'list')、setAtBottom(bool)、jumpToLatest()、
 *   openPanel()、setPanelTargets(ids)、setPanelMode(mode)、setPanelHost(id)、confirmPanel()、cancelPanel()、
 *   panel()、preferences()（{ mode, hostId } 会话内保留）、loadEarlier()、sync()、onForeground()、receive(event)。
 *
 * 服务事件 p.receive(event)：
 *   { type:'chunk', requestId, text }        // text 为累计全文；完成后迟到的短片段忽略
 *   { type:'done', requestId, text? }        // 无正文 -> empty「没有收到内容」
 *   { type:'progress', requestId }           // 重置 60 秒无进度计时
 *   { type:'error', requestId, code, message?, retryAfterSec?, delivered? }
 *       code: rejected(私聊明确拒收→用户消息 failed, 可重试), auth_expired(锁定隐藏内容, 保留草稿),
 *             unavailable(只显示「{name}暂时不可用」, 绝不泄露 message), rate_limited(retryAfterSec 秒内不能重试),
 *             stream_error(有半句则保留并允许查找), queue_full(「{name}排队消息太多，请稍后再发」),
 *             queue_timeout(「排队超时，未发送」), 其他未知错误→「回复异常」
 *   { type:'lookupResult', lookupId, status:'found'|'not_found'|'network_error', text? }
 *   未知事件类型不得抛错：对应请求置 abnormal「回复异常」，保留已有文字并允许查找。
 *
 * 请求对象 service.send(request)：
 *   { id, conversationId, roundId, memberId, stage, mode, hostId, text, prompt, targets, context }
 *   私聊/并行/接力成员回答 stage='reply'；评审主持 stage='review'；指挥官阶段 plan/execute/summary。
 *   context: 评审/汇总 { answers:[{memberId,name,text}], missing:[{memberId,name}] }；
 *            接力 { prior:{memberId,name,text}|null }；指挥官执行 { plan:string|null }。
 *
 * 计时：非排队请求自开始起 60 秒无 chunk/progress 即 unconfirmed「尚未确认送达」（只可查找，不自动重发）。
 *   成员忙时新请求标 queued（typing「等待X」，不计回复超时），前序结束后转 pending 才开始计时。
 * 查找：同一入口在结果返回前只调用一次 service.lookup；found 原位替换并移除入口；not_found「还没查到，稍后再试」；
 *   network_error「查找失败」。评审/汇总开始后才补到的内容加 annotation='未计入本次结论'，不重启任何阶段。
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IphoneEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MEMBERS = [
    { id: 'takagi', name: 'Takagi' },
    { id: 'moli', name: '墨璃' },
    { id: 'xiaolin', name: '小凛' },
    { id: 'lingshuang', name: '凌霜' },
    { id: 'mingyue', name: '溟月' }
  ];

  var ORDER = MEMBERS.map(function (m) { return m.id; });
  var NAME = {};
  MEMBERS.forEach(function (m) { NAME[m.id] = m.name; });

  var MODES = {
    parallel: '并行',
    relay: '接力',
    review: '评审',
    commander: '指挥官'
  };

  var STAGE_LABELS = {
    reply: '回复',
    plan: '分工',
    execute: '执行',
    review: '评审',
    summary: '汇总'
  };

  var DEFAULT_HOST = 'lingshuang';
  var WINDOW = 60;
  var TIMEOUT_MS = 60000;
  var OFFLINE_NOTICE = '当前离线，尚未发送';

  // 点名识别：正式姓名与成员 id 别名都算；@所有人 覆盖其他点名。
  var MENTION_ALIASES = {
    'takagi': 'takagi',
    'moli': 'moli',
    'xiaolin': 'xiaolin',
    'lingshuang': 'lingshuang',
    'mingyue': 'mingyue',
    '墨璃': 'moli',
    '小凛': 'xiaolin',
    '凌霜': 'lingshuang',
    '溟月': 'mingyue'
  };

  function nameOf(id) { return NAME[id] || id || ''; }

  function clone(value) {
    if (value == null) return value;
    return JSON.parse(JSON.stringify(value));
  }
  var mediaSnapshotCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function snapshotMedia(media) {
    if (!Array.isArray(media)) return null;
    if (mediaSnapshotCache) {
      var cached = mediaSnapshotCache.get(media);
      if (cached) return cached;
      var copy = clone(media);
      mediaSnapshotCache.set(media, copy);
      return copy;
    }
    return clone(media);
  }

  function isActiveStatus(status) {
    return status === 'pending' || status === 'queued';
  }

  function emptyLoadState() {
    return { status: 'ready', message: null, retryLabel: null };
  }

  function formatTime(ts) {
    if (ts == null || typeof ts !== 'number' || !isFinite(ts)) return null;
    var d = new Date(ts);
    function pad(n) { return n < 10 ? '0' + n : String(n); }
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function mediaSummary(media) {
    if (!Array.isArray(media) || !media.length) return null;
    for (var i = 0; i < media.length; i++) {
      if (media[i] && media[i].kind === 'image') return '[图片]';
    }
    for (var j = 0; j < media.length; j++) {
      if (media[j] && media[j].kind === 'audio') return '[语音]';
    }
    for (var k = 0; k < media.length; k++) {
      if (media[k] && media[k].kind === 'video') return '[视频]';
    }
    return '[附件]';
  }

  /* ───────────────────────── 点名解析 ───────────────────────── */

  function readMentionToken(line, start) {
    var m = /^([A-Za-z0-9_]+|[\u4e00-\u9fff]+)/.exec(line.slice(start));
    if (!m) return null;
    return { text: m[1], end: start + m[1].length };
  }

  function isMentionBoundary(line, index) {
    if (index === 0) return true;
    return !/[A-Za-z0-9_.%+\-]/.test(line.charAt(index - 1));
  }

  function resolveMentionToken(token) {
    if (token === '所有人') return { all: true };
    var key = String(token).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MENTION_ALIASES, token)) return { memberId: MENTION_ALIASES[token] };
    if (Object.prototype.hasOwnProperty.call(MENTION_ALIASES, key)) return { memberId: MENTION_ALIASES[key] };
    return null;
  }

  function scanMentions(text) {
    var all = false;
    var found = [];
    var unknown = [];
    String(text == null ? '' : text).split('\n').forEach(function (line) {
      if (/^\s*>/.test(line)) return; // 引用行中的 @ 不算点名
      var i = 0;
      while (i < line.length) {
        if (line.charAt(i) === '@' && isMentionBoundary(line, i)) {
          var tok = readMentionToken(line, i + 1);
          if (tok) {
            var resolved = resolveMentionToken(tok.text);
            if (resolved && resolved.all) all = true;
            else if (resolved && resolved.memberId) {
              if (found.indexOf(resolved.memberId) < 0) found.push(resolved.memberId);
            } else if (unknown.indexOf(tok.text) < 0) {
              unknown.push(tok.text);
            }
            i = tok.end;
            continue;
          }
        }
        i++;
      }
    });
    return { all: all, found: found, unknown: unknown };
  }

  // 删除正文中的有效路由标记（保留未知点名、普通文字、引用行与邮箱）。
  function stripMentions(text) {
    var lines = String(text == null ? '' : text).split('\n').map(function (line) {
      if (/^\s*>/.test(line)) return line.trim();
      var out = '';
      var i = 0;
      while (i < line.length) {
        if (line.charAt(i) === '@' && isMentionBoundary(line, i)) {
          var tok = readMentionToken(line, i + 1);
          if (tok && resolveMentionToken(tok.text)) {
            i = tok.end;
            continue;
          }
        }
        out += line.charAt(i);
        i++;
      }
      return out.replace(/[ \t]+/g, ' ').trim();
    });
    while (lines.length && lines[0] === '') lines.shift();
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n').trim();
  }

  function parseDraft(text) {
    var scan = scanMentions(text);
    var recipients;
    if (scan.all) recipients = ORDER.slice();
    else if (scan.found.length) recipients = ORDER.filter(function (id) { return scan.found.indexOf(id) >= 0; });
    else recipients = ORDER.slice();
    return {
      all: scan.all,
      found: scan.found,
      unknown: scan.unknown,
      recipients: recipients,
      body: stripMentions(text)
    };
  }

  // 把正文改写为指定收件人的路由草稿：路由标记与引用行分开，保留引用、正文与邮箱。
  function composeRouteDraft(draft, targets) {
    var body = stripMentions(draft);
    var prefix = '';
    if (targets && targets.length) {
      prefix = targets.length === ORDER.length
        ? '@所有人'
        : targets.map(function (id) { return '@' + nameOf(id); }).join(' ');
    }
    if (!prefix) return body;
    var firstLine = body ? body.split('\n')[0] : '';
    if (body && /^\s*>/.test(firstLine)) return prefix + '\n' + body;
    return prefix + (body ? ' ' + body : '');
  }

  function createPrototype(options) {
    options = options || {};
    var clock = options.clock || {
      now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
      clearTimeout: function (id) { clearTimeout(id); }
    };
    var service = options.service || {};
    var seed = options.seed || {};

    var state = {
      seq: 0,
      actSeq: 0,
      view: { name: 'home' },
      layout: seed.layout === 'list' ? 'list' : 'cards',
      network: seed.network === 'offline' ? 'offline' : 'online',
      locked: false,
      prefs: { mode: 'parallel', hostId: DEFAULT_HOST },
      loadState: emptyLoadState(),
      conversations: {},
      unread: {},
      panel: null,
      rounds: {},
      requestMap: {},
      lookups: {}
    };
    var memberQueues = {};
    ORDER.forEach(function (id) { memberQueues[id] = []; });
    var listeners = [];
    var usedIds = {};

    function nextId(prefix) {
      var id;
      do {
        state.seq += 1;
        id = prefix + '-' + state.seq;
      } while (usedIds[id]);
      usedIds[id] = true;
      return id;
    }

    function markUsed(id) {
      if (id != null) usedIds[String(id)] = true;
    }

    function notify() {
      var snapshot = listeners.slice();
      for (var i = 0; i < snapshot.length; i++) {
        try { snapshot[i](); } catch (e) { /* 界面监听器异常不应影响引擎 */ }
      }
    }

    /* ───────────────────────── 种子数据 ───────────────────────── */

    function normalizeSeedMessage(convId, isGroup, raw) {
      var m = raw || {};
      if (m.id != null) markUsed(m.id);
      if (m.roundId != null) markUsed(m.roundId);
      if (m.requestId != null) markUsed(m.requestId);
      if (m.role === 'user') {
        return {
          id: m.id || nextId('u'),
          role: 'user',
          text: m.text == null ? '' : String(m.text),
          ts: typeof m.ts === 'number' ? m.ts : null,
          media: Array.isArray(m.media) ? clone(m.media) : null,
          targets: Array.isArray(m.targets) ? m.targets.slice() : null,
          recipientNames: Array.isArray(m.recipientNames) ? m.recipientNames.slice() : null,
          status: 'sent',
          notice: null,
          canRetry: false,
          retryLabel: null,
          mode: m.mode || null,
          hostId: m.hostId || null,
          roundId: m.roundId || null,
          options: Array.isArray(m.options) && m.options.length ? m.options.slice(0, 6) : null,
          act: ++state.actSeq,
          seed: true
        };
      }
      var memberId = m.memberId || (isGroup ? null : convId);
      var stage = m.stage && STAGE_LABELS[m.stage] ? m.stage : 'reply';
      return {
        id: m.id || nextId('a'),
        role: 'assistant',
        memberId: memberId,
        name: nameOf(memberId),
        text: m.text == null ? '' : String(m.text),
        ts: typeof m.ts === 'number' ? m.ts : null,
        media: Array.isArray(m.media) ? clone(m.media) : null,
        stage: stage,
        stageLabel: STAGE_LABELS[stage],
        status: m.status || 'done',
        notice: null,
        annotation: null,
        canLookup: false,
        lookupLabel: null,
        canRetry: false,
        retryLabel: null,
        lookupPending: false,
        requestId: m.requestId || null,
        roundId: m.roundId || null,
        options: Array.isArray(m.options) && m.options.length ? m.options.slice(0, 6) : null,
        act: ++state.actSeq,
        seed: true
      };
    }

    ['group'].concat(ORDER).forEach(function (id) {
      var isGroup = id === 'group';
      var rawList = seed.history && Array.isArray(seed.history[id]) ? seed.history[id] : [];
      var messages = rawList.map(function (raw) { return normalizeSeedMessage(id, isGroup, raw); });
      state.conversations[id] = {
        id: id,
        isGroup: isGroup,
        memberId: isGroup ? null : id,
        messages: messages,
        draft: seed.drafts && typeof seed.drafts[id] === 'string' ? seed.drafts[id] : '',
        notice: null,
        atBottom: true,
        newMessageEntry: null,
        windowStart: null,
        windowCount: null,
        read: false,
        readAnchorId: null,
        readAnchorTs: null,
        unreadReplyIds: {}
      };
      var unreadSeed = seed.unread ? Number(seed.unread[id]) : 0;
      state.unread[id] = isFinite(unreadSeed) && unreadSeed > 0 ? Math.floor(unreadSeed) : 0;
    });

    /* ───────────────────────── 基础查询 ───────────────────────── */

    function convOf(id) { return state.conversations[id] || null; }

    function currentConv() {
      return state.view.name === 'conversation' ? convOf(state.view.conversationId) : null;
    }

    function findMessage(conv, id) {
      if (!conv || id == null) return null;
      for (var i = conv.messages.length - 1; i >= 0; i--) {
        if (conv.messages[i].id === id) return conv.messages[i];
      }
      return null;
    }

    function hasAnyMessages() {
      var ids = ['group'].concat(ORDER);
      for (var i = 0; i < ids.length; i++) {
        if (state.conversations[ids[i]].messages.length > 0) return true;
      }
      return false;
    }

    function hasActiveSlot(conv) {
      for (var i = 0; i < conv.messages.length; i++) {
        var m = conv.messages[i];
        if (m.role === 'assistant' && isActiveStatus(m.status)) return true;
      }
      return false;
    }

    function locateRequest(requestId) {
      if (requestId == null) return null;
      var map = state.requestMap[requestId];
      if (!map) return null;
      var conv = convOf(map.convId);
      if (!conv) return null;
      var slot = findMessage(conv, map.slotId);
      if (!slot || slot.role !== 'assistant') return null;
      if (slot.requestId !== requestId) return null;
      return { conv: conv, slot: slot };
    }

    /* ───────────────────────── 消息窗口 ───────────────────────── */

    function normalizeWindow(conv) {
      var len = conv.messages.length;
      if (conv.windowStart == null) {
        conv.windowCount = Math.min(WINDOW, len);
        conv.windowStart = len - conv.windowCount;
        return;
      }
      var cap = Math.max(WINDOW, conv.windowCount || 0);
      // 只有跟随底部时才按上限滑动窗口；上翻阅读时新增消息只扩展尾部，不挤掉当前阅读的首条。
      if (conv.atBottom !== false && len - conv.windowStart > cap) {
        conv.windowStart = len - cap;
        conv.windowCount = cap;
      }
      if (conv.windowStart < 0) conv.windowStart = 0;
      if (conv.windowStart > len) conv.windowStart = len;
    }

    function visibleMessages(conv) {
      normalizeWindow(conv);
      return conv.messages.slice(conv.windowStart);
    }

    /* ───────────────────────── 快照 ───────────────────────── */

    function snapshotMessage(m) {
      if (m.role === 'user') {
        return {
          id: m.id,
          role: 'user',
          text: m.text,
          ts: m.ts,
          media: m.media ? snapshotMedia(m.media) : null,
          targets: m.targets ? m.targets.slice() : null,
          recipientNames: m.recipientNames ? m.recipientNames.slice() : null,
          status: m.status,
          notice: m.notice || null,
          canRetry: !!m.canRetry,
          retryLabel: m.canRetry ? (m.retryLabel || '重新发送') : null,
          mode: m.mode || null,
          hostId: m.hostId || null,
          roundId: m.roundId || null,
          options: m.options && m.options.length ? m.options.slice(0, 6) : null
        };
      }
      var canLookup = !!m.canLookup;
      var retryAllowed = !!m.canRetry && (m.retryAt == null || clock.now() >= m.retryAt);
      // 查找与重发互斥：查询未结束时不能重发，但保留 retryLabel 供界面展示禁用态。
      var canRetry = retryAllowed && !m.lookupPending;
      return {
        id: m.id,
        role: 'assistant',
        memberId: m.memberId,
        name: m.name || nameOf(m.memberId),
        text: m.text,
        ts: m.ts,
        media: m.media ? snapshotMedia(m.media) : null,
        stage: m.stage,
        stageLabel: STAGE_LABELS[m.stage] || '回复',
        status: m.status,
        notice: m.notice || null,
        annotation: m.annotation || null,
        canLookup: canLookup,
        lookupLabel: canLookup ? '查找剩余回复' : null,
        canRetry: canRetry,
        retryLabel: retryAllowed ? (m.retryLabel || '重新发送') : null,
        lookupPending: !!m.lookupPending,
        requestId: m.requestId || null,
        roundId: m.roundId || null,
        options: m.options && m.options.length ? m.options.slice(0, 6) : null
      };
    }

    function snapshotTyping(conv) {
      if (state.locked) return [];
      var out = [];
      for (var i = 0; i < conv.messages.length; i++) {
        var m = conv.messages[i];
        if (m.role !== 'assistant') continue;
        if (m.status === 'pending') out.push((m.name || nameOf(m.memberId)) + '正在回复');
        else if (m.status === 'queued') out.push('等待' + (m.name || nameOf(m.memberId)));
      }
      return out;
    }

    function resolveGroupRouting(conv) {
      var parsed = parseDraft(conv.draft);
      var targets = parsed.recipients.slice();
      var prefMode = state.prefs.mode;
      var mode = prefMode;
      var hint = null;
      if (parsed.unknown.length) {
        hint = '未识别 @' + parsed.unknown[0];
      } else if (prefMode === 'review' && targets.length < 3) {
        mode = 'relay';
        hint = '评审至少 3 人，本轮改为接力';
      } else if (prefMode === 'commander' && targets.length < 3) {
        mode = 'relay';
        hint = '指挥官至少 3 人，本轮改为接力';
      }
      var hostId = null;
      if ((mode === 'review' || mode === 'commander') && targets.length >= 3) {
        hostId = targets.indexOf(state.prefs.hostId) >= 0 ? state.prefs.hostId : targets[0];
      }
      return {
        parsed: parsed,
        targets: targets,
        prefMode: prefMode,
        mode: mode,
        hostId: hostId,
        hostName: hostId ? nameOf(hostId) : null,
        hint: hint,
        body: parsed.body
      };
    }

    function computeComposer(conv) {
      if (!conv.isGroup) {
        var memberId = conv.memberId;
        var body = conv.draft.trim();
        var busy = hasActiveSlot(conv);
        return {
          text: conv.draft,
          recipients: [memberId],
          recipientLabel: nameOf(memberId),
          mode: 'parallel',
          modeLabel: MODES.parallel,
          hostId: null,
          hostName: null,
          hostLabel: null,
          canSend: !state.locked && body !== '' && !busy,
          hint: null
        };
      }
      var routing = resolveGroupRouting(conv);
      var targets = routing.targets;
      var labelNames = targets.length === ORDER.length && targets.every(function (id, i) { return id === ORDER[i]; })
        ? '全员'
        : targets.map(nameOf).join('、');
      var hostId = routing.hostId;
      var hostName = routing.hostName;
      var busyGroup = hasActiveSlot(conv);
      var validBody = routing.body.trim() !== '';
      return {
        text: conv.draft,
        recipients: targets.slice(),
        recipientLabel: labelNames + ' · ' + targets.length + ' 人 / ' + MODES[routing.prefMode],
        mode: routing.prefMode,
        modeLabel: MODES[routing.prefMode],
        hostId: hostId,
        hostName: hostName,
        hostLabel: hostId ? hostName + ' 主持' : null,
        canSend: !state.locked && !routing.parsed.unknown.length && validBody && !busyGroup,
        hint: routing.hint
      };
    }

    function snapshotPanel() {
      var panel = state.panel;
      if (!panel) return null;
      var targets = panel.targets.slice();
      var mode = panel.mode;
      var hostId = null;
      if ((mode === 'review' || mode === 'commander') && targets.length) {
        if (panel.explicitHost && targets.indexOf(panel.explicitHost) >= 0) hostId = panel.explicitHost;
        else if (targets.indexOf(state.prefs.hostId) >= 0) hostId = state.prefs.hostId;
        else hostId = targets[0];
      }
      var hint = null;
      if (!targets.length) hint = '至少选一人';
      else if (mode === 'review' && targets.length < 3) hint = '评审至少 3 人，本轮改为接力';
      else if (mode === 'commander' && targets.length < 3) hint = '指挥官至少 3 人，本轮改为接力';
      return {
        open: true,
        targets: targets,
        mode: mode,
        hostId: hostId,
        hostOptions: mode === 'review' || mode === 'commander' ? targets.slice() : [],
        hint: hint,
        canConfirm: targets.length > 0,
        doneLabel: targets.length ? '完成 · ' + targets.map(nameOf).join('、') : '完成',
        cancelLabel: '取消'
      };
    }

    function snapshotConversation(conv) {
      var messages;
      if (state.locked) messages = [];
      else messages = visibleMessages(conv).map(snapshotMessage);
      var notice = state.locked ? '请重新登录' : (conv.notice || null);
      return {
        id: conv.id,
        title: conv.isGroup ? '樱璃小筑' : nameOf(conv.memberId),
        memberId: conv.isGroup ? null : conv.memberId,
        locked: state.locked,
        messages: messages,
        totalMessages: conv.messages.length,
        draft: conv.draft,
        composer: computeComposer(conv),
        typing: snapshotTyping(conv),
        notice: notice,
        atBottom: !!conv.atBottom,
        newMessageEntry: conv.newMessageEntry || null,
        panel: conv.isGroup && !state.locked ? snapshotPanel() : null
      };
    }

    /* ───────────────────────── 首页摘要 ───────────────────────── */

    function hasContent(m) {
      var hasText = typeof m.text === 'string' && m.text.trim() !== '';
      var hasMedia = Array.isArray(m.media) && m.media.length > 0;
      return hasText || hasMedia;
    }

    // 摘要取实际最近活动的内容消息：ts 优先，ts 相同（可控时钟同一刻）时按活动序号，
    // 这样并行回复里后完成的那条（而不是预建气泡顺序靠后的）成为群摘要。
    function latestContentMessage(conv) {
      var best = null;
      var bestTs = -Infinity;
      var bestAct = -1;
      for (var i = 0; i < conv.messages.length; i++) {
        var m = conv.messages[i];
        if (!hasContent(m)) continue;
        var ts = typeof m.ts === 'number' && isFinite(m.ts) ? m.ts : -Infinity;
        var act = typeof m.act === 'number' ? m.act : 0;
        if (!best || ts > bestTs || (ts === bestTs && act >= bestAct)) {
          best = m;
          bestTs = ts;
          bestAct = act;
        }
      }
      return best;
    }

    function summarize(last) {
      if (!last) {
        return { text: '还没有消息', ts: null, speakerId: null, speakerName: null };
      }
      var text = typeof last.text === 'string' && last.text.trim() !== '' ? last.text : (mediaSummary(last.media) || '还没有消息');
      var speakerId = null;
      var speakerName = null;
      if (last.role === 'assistant' && last.memberId) {
        speakerId = last.memberId;
        speakerName = nameOf(last.memberId);
      }
      return { text: text, ts: last.ts == null ? null : last.ts, speakerId: speakerId, speakerName: speakerName };
    }

    function orderIndexOf(id) { return ORDER.indexOf(id); }

    function buildHome() {
      if (state.locked) {
        return {
          layout: state.layout,
          locked: true,
          notice: '请重新登录',
          lockNotice: '请重新登录',
          group: {
            id: 'group',
            title: '樱璃小筑',
            pinned: true,
            lastText: '',
            lastSpeakerId: null,
            lastSpeakerName: null,
            ts: null,
            time: null,
            unread: 0
          },
          privates: ORDER.map(function (id) {
            return { id: id, memberId: id, name: nameOf(id), lastText: '', ts: null, time: null, unread: 0 };
          }),
          unreadTotal: 0,
          loadState: {
            status: state.loadState.status,
            message: state.loadState.message,
            retryLabel: state.loadState.retryLabel
          }
        };
      }
      var groupConv = state.conversations.group;
      var groupSummary = summarize(latestContentMessage(groupConv));
      var rows = ORDER.map(function (id, index) {
        var conv = state.conversations[id];
        var summary = summarize(latestContentMessage(conv));
        return {
          id: id,
          memberId: id,
          name: nameOf(id),
          lastText: summary.text,
          ts: summary.ts,
          time: formatTime(summary.ts),
          unread: state.unread[id] || 0,
          _index: index
        };
      });
      rows.sort(function (a, b) {
        var aEmpty = a.ts == null;
        var bEmpty = b.ts == null;
        if (aEmpty && bEmpty) return a._index - b._index;
        if (aEmpty) return 1;
        if (bEmpty) return -1;
        if (b.ts !== a.ts) return b.ts - a.ts;
        return a._index - b._index;
      });
      var privates = rows.map(function (r) {
        return { id: r.id, memberId: r.memberId, name: r.name, lastText: r.lastText, ts: r.ts, time: r.time, unread: r.unread };
      });
      var unreadTotal = (state.unread.group || 0);
      privates.forEach(function (row) { unreadTotal += row.unread; });
      return {
        layout: state.layout,
        locked: false,
        notice: null,
        lockNotice: null,
        group: {
          id: 'group',
          title: '樱璃小筑',
          pinned: true,
          lastText: groupSummary.text,
          lastSpeakerId: groupSummary.speakerId,
          lastSpeakerName: groupSummary.speakerName,
          ts: groupSummary.ts,
          time: formatTime(groupSummary.ts),
          unread: state.unread.group || 0
        },
        privates: privates,
        unreadTotal: unreadTotal,
        loadState: {
          status: state.loadState.status,
          message: state.loadState.message,
          retryLabel: state.loadState.retryLabel
        }
      };
    }

    /* ───────────────────────── 队列与计时 ───────────────────────── */

    function clearSlotTimer(slot) {
      if (slot.timerId != null) {
        clock.clearTimeout(slot.timerId);
        slot.timerId = null;
      }
    }

    function startTimer(conv, slot) {
      clearSlotTimer(slot);
      var requestId = slot.requestId;
      slot.timerId = clock.setTimeout(function () {
        slot.timerId = null;
        var loc = locateRequest(requestId);
        if (!loc || loc.slot !== slot || slot.status !== 'pending') return;
        slot.status = 'unconfirmed';
        slot.notice = '尚未确认送达';
        slot.canLookup = true;
        slot.lookupLabel = '查找剩余回复';
        slot.lookupPending = false;
        slot.canRetry = false;
        slot.retryLabel = null;
        finishSlot(loc.conv, slot);
        notify();
      }, TIMEOUT_MS);
    }

    function resetTimer(conv, slot) {
      if (slot.status === 'pending') startTimer(conv, slot);
    }

    function releaseMemberSlot(slot) {
      var q = memberQueues[slot.memberId];
      if (!q) return;
      var index = -1;
      for (var i = 0; i < q.length; i++) {
        if (q[i].slotId === slot.id && q[i].requestId === slot.requestId) { index = i; break; }
      }
      if (index < 0) return;
      q.splice(index, 1);
      if (index === 0) {
        while (q.length) {
          var entry = q[0];
          var loc = locateRequest(entry.requestId);
          if (loc && loc.slot.id === entry.slotId && loc.slot.status === 'queued') {
            loc.slot.status = 'pending';
            startTimer(loc.conv, loc.slot);
            break;
          }
          q.shift();
        }
      }
    }

    function cloneSpec(req) {
      return {
        conversationId: req.conversationId,
        roundId: req.roundId,
        memberId: req.memberId,
        stage: req.stage,
        mode: req.mode,
        hostId: req.hostId,
        text: req.text,
        prompt: req.prompt,
        targets: req.targets.slice(),
        context: req.context ? clone(req.context) : null
      };
    }

    function makeRequest(conv, round, fields) {
      return {
        id: nextId('req'),
        conversationId: conv.id,
        roundId: round.id,
        memberId: fields.memberId,
        stage: fields.stage,
        mode: fields.mode,
        hostId: fields.hostId || null,
        text: fields.text,
        prompt: fields.prompt,
        targets: (fields.targets || round.targets).slice(),
        context: fields.context ? clone(fields.context) : null
      };
    }

    function registerSlot(conv, slot, req) {
      slot.requestId = req.id;
      slot.roundId = req.roundId;
      slot.spec = cloneSpec(req);
      slot.resolvedRequestId = null;
      slot.timerId = null;
      slot.dispatched = false;
      state.requestMap[req.id] = { convId: conv.id, slotId: slot.id };
      var q = memberQueues[slot.memberId];
      q.push({ slotId: slot.id, requestId: req.id });
      if (q.length === 1) {
        slot.status = 'pending';
        startTimer(conv, slot);
      } else {
        slot.status = 'queued';
      }
    }

    function dispatchRequest(req) {
      if (state.locked) return false;
      var loc = null;
      if (req && req.id != null) {
        loc = locateRequest(req.id);
        if (!loc || !isActiveStatus(loc.slot.status)) return false;
      }
      if (loc && loc.slot) loc.slot.dispatched = true;
      if (service && typeof service.send === 'function') service.send(req);
      return true;
    }

    // 两阶段派发：先登记本阶段全部回复位与队列，再逐个调用 service.send。
    // 这样即使 service.send 内同步回传 done，也不会在其余执行者登记前提前进入主持阶段；
    // 每次实际提交前都检查是否已锁定、请求是否仍有效，锁定后不再提交本批剩余请求。
    function dispatchPrepared(conv, entries) {
      entries.forEach(function (item) { registerSlot(conv, item.slot, item.req); });
      for (var i = 0; i < entries.length; i++) {
        if (state.locked) break;
        if (dispatchRequest(entries[i].req) === false && state.locked) break;
      }
    }

    function enqueueSlot(conv, slot, req) {
      dispatchPrepared(conv, [{ slot: slot, req: req }]);
    }

    /* ───────────────────────── 轮次与阶段 ───────────────────────── */

    function createSlot(conv, round, memberId, stage) {
      var slot = {
        id: nextId('a'),
        role: 'assistant',
        memberId: memberId,
        name: nameOf(memberId),
        text: '',
        ts: null,
        media: null,
        stage: stage,
        stageLabel: STAGE_LABELS[stage] || '回复',
        status: 'queued',
        notice: null,
        annotation: null,
        canLookup: false,
        lookupLabel: null,
        lookupPending: false,
        canRetry: false,
        retryLabel: null,
        retryAt: null,
        retryTimerId: null,
        timerId: null,
        spec: null,
        requestId: null,
        roundId: round.id,
        unreadCounted: false,
        resolvedRequestId: null,
        dispatched: false,
        seed: false
      };
      conv.messages.push(slot);
      return slot;
    }

    function createRound(conv, routing) {
      var round = {
        id: nextId('r'),
        conversationId: conv.id,
        kind: conv.isGroup ? 'group' : 'private',
        mode: routing.mode,
        prefMode: state.prefs.mode,
        hostId: routing.hostId || null,
        targets: routing.targets.slice(),
        body: routing.body,
        userMsgId: null,
        stage: conv.isGroup ? '' : 'private',
        pending: {},
        stageSlots: {},
        currentSlot: null,
        planSlot: null,
        plan: null,
        relayIndex: 0,
        relayLastSuccess: null,
        hostStageStarted: false,
        finishedNoHost: false,
        finished: false,
        originalDraft: ''
      };
      state.rounds[round.id] = round;
      return round;
    }

    function addPending(round, slot) {
      round.pending[slot.id] = slot.memberId;
    }

    function prepareParallel(conv, round) {
      var entries = round.targets.map(function (memberId) {
        var slot = createSlot(conv, round, memberId, 'reply');
        addPending(round, slot);
        var req = makeRequest(conv, round, {
          memberId: memberId,
          stage: 'reply',
          mode: 'parallel',
          hostId: null,
          text: round.body,
          prompt: round.body,
          context: null,
          targets: round.targets
        });
        return { slot: slot, req: req };
      });
      dispatchPrepared(conv, entries);
    }

    function dispatchRelayNext(conv, round) {
      if (round.relayIndex >= round.targets.length) {
        round.finished = true;
        return;
      }
      var memberId = round.targets[round.relayIndex];
      var prior = round.relayLastSuccess;
      var prompt = round.body;
      var context = null;
      if (prior) {
        context = { prior: { memberId: prior.memberId, name: prior.name, text: prior.text } };
        prompt = round.body + '\n\n上一位' + prior.name + '说：' + prior.text;
      }
      var slot = createSlot(conv, round, memberId, 'reply');
      round.currentSlot = slot;
      addPending(round, slot);
      var req = makeRequest(conv, round, {
        memberId: memberId,
        stage: 'reply',
        mode: 'relay',
        hostId: null,
        text: round.body,
        prompt: prompt,
        context: context,
        targets: round.targets
      });
      dispatchPrepared(conv, [{ slot: slot, req: req }]);
    }

    function prepareReviewExecutors(conv, round) {
      round.stageSlots = {};
      var execs = round.targets.filter(function (id) { return id !== round.hostId; });
      var entries = execs.map(function (memberId) {
        var slot = createSlot(conv, round, memberId, 'reply');
        round.stageSlots[memberId] = slot;
        addPending(round, slot);
        var req = makeRequest(conv, round, {
          memberId: memberId,
          stage: 'reply',
          mode: 'review',
          hostId: round.hostId,
          text: round.body,
          prompt: round.body,
          context: null,
          targets: round.targets
        });
        return { slot: slot, req: req };
      });
      dispatchPrepared(conv, entries);
      return execs.length;
    }

    function dispatchCommanderPlan(conv, round) {
      round.stage = 'commander-plan';
      var slot = createSlot(conv, round, round.hostId, 'plan');
      round.planSlot = slot;
      round.currentSlot = slot;
      addPending(round, slot);
      var req = makeRequest(conv, round, {
        memberId: round.hostId,
        stage: 'plan',
        mode: 'commander',
        hostId: round.hostId,
        text: round.body,
        prompt: round.body,
        context: null,
        targets: round.targets
      });
      dispatchPrepared(conv, [{ slot: slot, req: req }]);
    }

    function prepareCommanderExecutors(conv, round, plan) {
      round.stageSlots = {};
      var execs = round.targets.filter(function (id) { return id !== round.hostId; });
      var prompt = round.body + (plan ? '\n\n分工：' + plan : '');
      var context = plan ? { plan: plan } : null;
      var entries = execs.map(function (memberId) {
        var slot = createSlot(conv, round, memberId, 'execute');
        round.stageSlots[memberId] = slot;
        addPending(round, slot);
        var req = makeRequest(conv, round, {
          memberId: memberId,
          stage: 'execute',
          mode: 'commander',
          hostId: round.hostId,
          text: round.body,
          prompt: prompt,
          context: context,
          targets: round.targets
        });
        return { slot: slot, req: req };
      });
      dispatchPrepared(conv, entries);
      return execs.length;
    }

    function startGroupRound(conv, round, routing) {
      if (routing.mode === 'parallel') {
        round.stage = 'parallel';
        prepareParallel(conv, round);
        if (!Object.keys(round.pending).length) round.finished = true;
      } else if (routing.mode === 'relay') {
        round.stage = 'relay';
        round.relayIndex = 0;
        round.relayLastSuccess = null;
        dispatchRelayNext(conv, round);
      } else if (routing.mode === 'review') {
        round.stage = 'review-exec';
        if (!round.targets.some(function (id) { return id !== round.hostId; })) {
          finishNoAnswers(conv, round);
          return;
        }
        prepareReviewExecutors(conv, round);
      } else if (routing.mode === 'commander') {
        dispatchCommanderPlan(conv, round);
      }
    }

    function collectAnswers(round) {
      var answers = [];
      var missing = [];
      round.targets.forEach(function (id) {
        if (id === round.hostId) return;
        var slot = round.stageSlots[id];
        if (!slot) return;
        if (slot.status === 'done' && slot.text && slot.text.trim() !== '') {
          answers.push({ memberId: id, name: nameOf(id), text: slot.text });
        } else {
          missing.push({ memberId: id, name: nameOf(id) });
        }
      });
      return { answers: answers, missing: missing };
    }

    function missingAnnotation(missing) {
      if (!missing || !missing.length) return null;
      return '缺少' + missing.map(function (m) { return m.name; }).join('、') + '的意见';
    }

    function buildHostPrompt(body, answers, missing, plan) {
      var lines = [body, ''];
      if (plan) lines.push('分工：' + plan, '');
      lines.push('成员回答：');
      answers.forEach(function (a) { lines.push(a.name + '：' + a.text); });
      if (missing && missing.length) {
        lines.push('缺席：' + missing.map(function (m) { return m.name; }).join('、'));
      }
      return lines.join('\n');
    }

    function finishNoAnswers(conv, round) {
      conv.notice = '本轮没有收到有效回答';
      round.finished = true;
      round.finishedNoHost = true;
    }

    function completeStage(conv, round, slot) {
      switch (round.stage) {
        case 'private':
        case 'parallel':
        case 'review-host':
        case 'commander-summary':
          round.finished = true;
          break;
        case 'relay':
          if (slot && slot.status === 'done' && slot.text && slot.text.trim() !== '') {
            round.relayLastSuccess = { memberId: slot.memberId, name: slot.name, text: slot.text };
          }
          round.relayIndex += 1;
          if (round.relayIndex < round.targets.length) dispatchRelayNext(conv, round);
          else round.finished = true;
          break;
        case 'review-exec': {
          var collected = collectAnswers(round);
          if (!collected.answers.length) { finishNoAnswers(conv, round); break; }
          round.hostStageStarted = true;
          round.stage = 'review-host';
          var hostSlot = createSlot(conv, round, round.hostId, 'review');
          hostSlot.annotation = missingAnnotation(collected.missing);
          addPending(round, hostSlot);
          var reviewReq = makeRequest(conv, round, {
            memberId: round.hostId,
            stage: 'review',
            mode: 'review',
            hostId: round.hostId,
            text: round.body,
            prompt: buildHostPrompt(round.body, collected.answers, collected.missing, null),
            context: { answers: collected.answers, missing: collected.missing },
            targets: round.targets
          });
          dispatchPrepared(conv, [{ slot: hostSlot, req: reviewReq }]);
          break;
        }
        case 'commander-plan': {
          var planSlot = round.planSlot || slot;
          var ok = planSlot && planSlot.status === 'done' && planSlot.text && planSlot.text.trim() !== '';
          var planText = ok ? planSlot.text : null;
          if (!ok) conv.notice = '未能分工，成员按原问题回答';
          round.plan = planText;
          round.stage = 'commander-exec';
          if (!round.targets.some(function (id) { return id !== round.hostId; })) {
            finishNoAnswers(conv, round);
            break;
          }
          prepareCommanderExecutors(conv, round, planText);
          break;
        }
        case 'commander-exec': {
          var collectedExec = collectAnswers(round);
          if (!collectedExec.answers.length) { finishNoAnswers(conv, round); break; }
          round.hostStageStarted = true;
          round.stage = 'commander-summary';
          var summarySlot = createSlot(conv, round, round.hostId, 'summary');
          summarySlot.annotation = missingAnnotation(collectedExec.missing);
          addPending(round, summarySlot);
          var summaryReq = makeRequest(conv, round, {
            memberId: round.hostId,
            stage: 'summary',
            mode: 'commander',
            hostId: round.hostId,
            text: round.body,
            prompt: buildHostPrompt(round.body, collectedExec.answers, collectedExec.missing, round.plan),
            context: { answers: collectedExec.answers, missing: collectedExec.missing },
            targets: round.targets
          });
          dispatchPrepared(conv, [{ slot: summarySlot, req: summaryReq }]);
          break;
        }
        default:
          round.finished = true;
      }
    }

    function finishSlot(conv, slot) {
      clearSlotTimer(slot);
      if (slot.requestId != null && slot.resolvedRequestId === slot.requestId) return;
      if (slot.requestId != null) slot.resolvedRequestId = slot.requestId;
      releaseMemberSlot(slot);
      var round = state.rounds[slot.roundId];
      if (round && !round.finished && round.pending[slot.id]) {
        delete round.pending[slot.id];
        if (!Object.keys(round.pending).length) completeStage(conv, round, slot);
      }
      maybeClearBusyNotice(conv);
    }

    function maybeClearBusyNotice(conv) {
      if (!conv || !conv.notice) return;
      if (/正在回复|请稍候|等待/.test(conv.notice) && !hasActiveSlot(conv)) {
        conv.notice = null;
      }
    }

    function markContentUnread(conv, slot) {
      if (!slot || slot.unreadCounted) return;
      var hasMedia = Array.isArray(slot.media) && slot.media.length > 0;
      if ((!slot.text || slot.text.trim() === '') && !hasMedia) return;
      slot.unreadCounted = true;
      var viewing = state.view.name === 'conversation' && state.view.conversationId === conv.id;
      if (!viewing) state.unread[conv.id] = (state.unread[conv.id] || 0) + 1;
    }

    function updateReadAnchor(conv) {
      if (!conv) return;
      var last = conv.messages.length ? conv.messages[conv.messages.length - 1] : null;
      conv.readAnchorId = last ? last.id : null;
      var maxTs = null;
      for (var i = 0; i < conv.messages.length; i++) {
        var ts = conv.messages[i].ts;
        if (typeof ts === 'number' && isFinite(ts) && (maxTs == null || ts > maxTs)) maxTs = ts;
      }
      conv.readAnchorTs = maxTs;
    }

    // 正在前台会话底部看到新内容时，把已读位置推进到最新消息。
    function noteLiveContent(conv) {
      if (!conv || !conv.read) return;
      var viewing = state.view.name === 'conversation' && state.view.conversationId === conv.id;
      if (viewing && conv.atBottom !== false) updateReadAnchor(conv);
    }

    function applyLateAnnotation(slot) {
      var round = state.rounds[slot.roundId];
      if (!round || round.kind !== 'group') return;
      if (round.mode !== 'review' && round.mode !== 'commander') return;
      if (slot.stage === 'review' || slot.stage === 'summary' || slot.stage === 'plan') return;
      if (round.hostStageStarted || round.finished || round.finishedNoHost) {
        slot.annotation = '未计入本次结论';
      }
    }

    function handleRejectedPrivate(conv, slot) {
      clearSlotTimer(slot);
      if (slot.requestId != null) slot.resolvedRequestId = slot.requestId;
      releaseMemberSlot(slot);
      var round = state.rounds[slot.roundId];
      if (round) {
        delete round.pending[slot.id];
        round.finished = true;
      }
      var idx = conv.messages.indexOf(slot);
      if (idx >= 0) conv.messages.splice(idx, 1);
      if (slot.requestId != null && state.requestMap[slot.requestId]) delete state.requestMap[slot.requestId];
      var userMsg = round && round.userMsgId ? findMessage(conv, round.userMsgId) : null;
      if (!userMsg) {
        for (var i = conv.messages.length - 1; i >= 0; i--) {
          if (conv.messages[i].role === 'user') { userMsg = conv.messages[i]; break; }
        }
      }
      if (userMsg) {
        userMsg.status = 'failed';
        userMsg.notice = '未发出，可重新发送';
        userMsg.canRetry = true;
        userMsg.retryLabel = '重新发送';
      }
      maybeClearBusyNotice(conv);
    }

    function stopAllActiveRequests() {
      state.lookups = {};
      ['group'].concat(ORDER).forEach(function (id) {
        var conv = state.conversations[id];
        if (!conv) return;
        conv.messages.forEach(function (m) {
          if (m.role !== 'assistant') return;
          clearSlotTimer(m);
          if (m.retryTimerId != null) { clock.clearTimeout(m.retryTimerId); m.retryTimerId = null; }
          if (m.lookupPending) {
            m.lookupPending = false;
            m.canLookup = true;
            m.lookupLabel = '查找剩余回复';
          }
          if (isActiveStatus(m.status)) {
            // 已提交但被登录过期打断的回复不算「明确未发出」：保留可查询路径。
            m.status = hasContent(m) ? 'interrupted' : 'error';
            m.notice = '回复中断';
            m.canLookup = true;
            m.lookupLabel = '查找剩余回复';
            m.lookupPending = false;
            m.canRetry = false;
            m.retryLabel = null;
            m.retryAt = null;
          }
          if (m.requestId != null) {
            if (m.resolvedRequestId == null) m.resolvedRequestId = m.requestId;
            delete state.requestMap[m.requestId];
          }
        });
      });
      ORDER.forEach(function (mid) { memberQueues[mid] = []; });
      Object.keys(state.rounds).forEach(function (rid) {
        var r = state.rounds[rid];
        r.pending = {};
        r.finished = true;
      });
    }

    function isHostStageSlot(slot) {
      return !!slot && (slot.stage === 'review' || slot.stage === 'summary' || slot.stage === 'plan');
    }

    function sameMemberSet(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (b.indexOf(a[i]) < 0) return false;
      return true;
    }

    function handleAuthExpired(conv, slot, event) {
      clearSlotTimer(slot);
      state.locked = true;
      var authMaybeDelivered = !!(event && event.delivered === true);
      // 已收到非空片段本身就是送达证据：此时即便没有 delivered 字段也不再允许重发。
      var triggerHadContent = hasContent(slot);
      var round = state.rounds[slot.roundId];
      var keptIds = {};
      var keptCount = 0;
      if (round) {
        conv.messages.forEach(function (m) {
          if (m.roundId !== round.id || m.role !== 'assistant') return;
          var keep = false;
          var isTrigger = (m === slot);
          if ((m.status === 'done' && hasContent(m)) || m.canLookup || isHostStageSlot(m)) {
            keep = true;
          } else if (isTrigger) {
            // 触发过期的请求：已收到片段或可能已送达时保留原回复位（只可查询）；否则进入待补发草稿。
            if (hasContent(m) || authMaybeDelivered) keep = true;
          } else if (isActiveStatus(m.status) && m.dispatched) {
            // 已派发但尚未确认（含正在输出、排队中）的其他请求：保留原回复位与查询路径，不放回待补发名单。
            keep = true;
          }
          if (keep) {
            keptIds[m.id] = true;
            keptCount += 1;
          }
        });
      }
      var resendTargets = [];
      if (round) {
        if (round.kind === 'private') {
          var keptPrivate = false;
          conv.messages.forEach(function (m) { if (m.roundId === round.id && keptIds[m.id]) keptPrivate = true; });
          if (!keptPrivate) resendTargets = [conv.memberId];
        } else if (round.mode === 'review' || round.mode === 'commander') {
          round.targets.forEach(function (id) {
            if (id === round.hostId) return;
            var hadSlot = false;
            var hasKeptSlot = false;
            conv.messages.forEach(function (m) {
              if (m.roundId !== round.id || m.role !== 'assistant' || m.memberId !== id) return;
              hadSlot = true;
              if (keptIds[m.id]) hasKeptSlot = true;
            });
            if (!hasKeptSlot && (hadSlot || round.stage === 'review-exec' || round.stage === 'commander-exec')) {
              resendTargets.push(id);
            }
          });
          resendTargets = ORDER.filter(function (id) { return resendTargets.indexOf(id) >= 0; });
        } else {
          round.targets.forEach(function (id) {
            var hasKeptSlot = false;
            conv.messages.forEach(function (m) {
              if (m.roundId !== round.id || m.role !== 'assistant' || m.memberId !== id) return;
              if (keptIds[m.id]) hasKeptSlot = true;
            });
            if (!hasKeptSlot) resendTargets.push(id);
          });
        }
      }
      // 只有用户尚未写新草稿时才恢复草稿；只把没有保留回复位/可恢复状态的目标放回待补发草稿。
      if (round && conv.draft.trim() === '' && typeof round.originalDraft === 'string' && round.originalDraft !== '') {
        if (round.kind === 'private') {
          if (resendTargets.length) conv.draft = round.originalDraft;
        } else if (resendTargets.length && sameMemberSet(resendTargets, round.targets)) {
          conv.draft = round.originalDraft;
        } else if (resendTargets.length) {
          conv.draft = composeRouteDraft(round.originalDraft, resendTargets);
        }
      }
      stopAllActiveRequests();
      if (round) {
        // 保留已完成、已带回半句/查找入口与主持阶段的回复位；移除待补发目标对应的回复位。
        for (var i = conv.messages.length - 1; i >= 0; i--) {
          var m = conv.messages[i];
          if (m.roundId !== round.id || m.role !== 'assistant') continue;
          if (!keptIds[m.id]) conv.messages.splice(i, 1);
        }
        if (keptCount === 0) {
          for (var j = conv.messages.length - 1; j >= 0; j--) {
            if (conv.messages[j].roundId === round.id) conv.messages.splice(j, 1);
          }
        }
        // 受影响的主持阶段（评审/汇总/分工）保留为可恢复状态：保留原气泡与原文、可查找原记录；
        // 只有明确未发出（delivered:false）且没有已收内容时，才额外允许手动重发该阶段。
        if (isHostStageSlot(slot) && conv.messages.indexOf(slot) >= 0) {
          slot.status = hasContent(slot) ? 'interrupted' : 'error';
          slot.notice = '回复中断';
          slot.canLookup = true;
          slot.lookupLabel = '查找剩余回复';
          slot.lookupPending = false;
          var hostCanRetry = !!(event && event.delivered === false) && !triggerHadContent;
          slot.canRetry = hostCanRetry;
          slot.retryLabel = hostCanRetry ? '重新发送' : null;
          slot.retryAt = null;
        }
        round.pending = {};
        round.finished = true;
        // 指挥官的首个分工尚未执行就被明确过期：保留可恢复轮次，手动重试分工成功后继续执行与汇总各一次；
        // 已经进入/结束的评审、汇总阶段重试只补该阶段，不会重跑前面的阶段。
        if (isHostStageSlot(slot) && slot.stage === 'plan' && round.stage === 'commander-plan' && slot.canRetry) {
          round.finished = false;
          round.pending = {};
        }
      }
      state.panel = null;
      ['group'].concat(ORDER).forEach(function (id) {
        if (state.conversations[id]) state.conversations[id].notice = '请重新登录';
      });
    }

    function markAbnormal(conv, slot) {
      clearSlotTimer(slot);
      slot.status = 'abnormal';
      slot.notice = '回复异常';
      slot.canLookup = true;
      slot.lookupLabel = '查找剩余回复';
      slot.lookupPending = false;
      slot.canRetry = false;
      slot.retryLabel = null;
      finishSlot(conv, slot);
    }

    function handleUnknownEvent(event) {
      var loc = locateRequest(event.requestId);
      if (!loc) return;
      if (!isActiveStatus(loc.slot.status)) return;
      markAbnormal(loc.conv, loc.slot);
    }

    /* ───────────────────────── 服务事件 ───────────────────────── */

    function receive(event) {
      if (!event || typeof event !== 'object') return;
      var type = event.type;

      if (type === 'chunk') {
        var locC = locateRequest(event.requestId);
        if (locC && isActiveStatus(locC.slot.status)) {
          if (typeof event.text !== 'string') {
            // 畸形 chunk 与未知事件同等处理：保留已收文字、允许查找、结束等待。
            markAbnormal(locC.conv, locC.slot);
          } else if (locC.slot.status === 'pending') {
            var nextText = event.text;
            var prevText = locC.slot.text || '';
            // 重复片段或迟到的较短旧前缀都不算新内容：不回退、不续时。
            var stalePrefix = nextText === prevText ||
              (prevText !== '' && nextText.length < prevText.length && prevText.indexOf(nextText) === 0);
            if (!stalePrefix) {
              locC.slot.text = nextText;
              locC.slot.ts = clock.now();
              locC.slot.act = ++state.actSeq;
              if (locC.slot.text.trim() !== '') {
                markContentUnread(locC.conv, locC.slot);
                if (locC.conv.atBottom === false) locC.conv.newMessageEntry = '新消息';
                noteLiveContent(locC.conv);
                resetTimer(locC.conv, locC.slot);
              }
            }
          }
        }
      } else if (type === 'media') {
        var locM = locateRequest(event.requestId);
        if (locM && isActiveStatus(locM.slot.status)) {
          if (event.media && typeof event.media === 'object') {
            if (!Array.isArray(locM.slot.media)) locM.slot.media = [];
            locM.slot.media = locM.slot.media.concat([clone(event.media)]);
            locM.slot.ts = clock.now();
            locM.slot.act = ++state.actSeq;
            markContentUnread(locM.conv, locM.slot);
            if (locM.conv.atBottom === false) locM.conv.newMessageEntry = '新消息';
            noteLiveContent(locM.conv);
            resetTimer(locM.conv, locM.slot);
          } else {
            markAbnormal(locM.conv, locM.slot);
          }
        }
      } else if (type === 'progress') {
        var locP = locateRequest(event.requestId);
        if (locP && locP.slot.status === 'pending') resetTimer(locP.conv, locP.slot);
      } else if (type === 'done') {
        var locD = locateRequest(event.requestId);
        if (locD && locD.slot.status === 'pending') {
          var slotD = locD.slot;
          var convD = locD.conv;
          var rawDoneText = event.text;
          if (rawDoneText !== undefined && rawDoneText !== null && typeof rawDoneText !== 'string') {
            // done.text 为对象/数字等非字符串：按畸形事件处理，已有半句不算成功。
            markAbnormal(convD, slotD);
          } else {
            clearSlotTimer(slotD);
            var finalText = rawDoneText !== undefined && rawDoneText !== null && rawDoneText.trim() !== '' ? rawDoneText : slotD.text;
            var doneHasMedia = Array.isArray(slotD.media) && slotD.media.length > 0;
            if (typeof finalText === 'string' && (finalText.trim() !== '' || doneHasMedia)) {
              slotD.text = finalText;
              slotD.ts = clock.now();
              slotD.act = ++state.actSeq;
              slotD.status = 'done';
              if (Array.isArray(event.options) && event.options.length) {
                slotD.options = event.options.map(function (x) { return String(x || '').trim(); })
                  .filter(Boolean).slice(0, 6);
              }
              slotD.notice = null;
              slotD.canLookup = false;
              slotD.lookupLabel = null;
              slotD.lookupPending = false;
              slotD.canRetry = false;
              slotD.retryLabel = null;
              slotD.retryAt = null;
              markContentUnread(convD, slotD);
              if (convD.atBottom === false) convD.newMessageEntry = '新消息';
              noteLiveContent(convD);
              applyLateAnnotation(slotD);
            } else {
              slotD.text = '';
              slotD.status = 'empty';
              slotD.notice = '没有收到内容';
              slotD.canLookup = true;
              slotD.lookupLabel = '查找剩余回复';
              slotD.lookupPending = false;
              slotD.canRetry = false;
              slotD.retryLabel = null;
            }
            finishSlot(convD, slotD);
          }
        }
      } else if (type === 'error') {
        var locE = locateRequest(event.requestId);
        if (locE && isActiveStatus(locE.slot.status)) {
          var convE = locE.conv;
          var slotE = locE.slot;
          var code = event.code;
          if (code === 'rejected') {
            var rejectedUndelivered = event.delivered !== true;
            if (!rejectedUndelivered) {
              clearSlotTimer(slotE);
              slotE.status = 'error';
              slotE.notice = '未确认是否送达';
              slotE.canRetry = false;
              slotE.retryLabel = null;
              slotE.canLookup = true;
              slotE.lookupLabel = '查找剩余回复';
              finishSlot(convE, slotE);
            } else if (convE.isGroup) {
              clearSlotTimer(slotE);
              slotE.status = 'error';
              slotE.notice = rejectedUndelivered ? '未发出' : '未确认是否送达';
              slotE.canRetry = rejectedUndelivered;
              slotE.retryLabel = rejectedUndelivered ? '重新发送' : null;
              slotE.canLookup = !rejectedUndelivered;
              slotE.lookupLabel = rejectedUndelivered ? null : '查找剩余回复';
              finishSlot(convE, slotE);
            } else {
              handleRejectedPrivate(convE, slotE);
            }
          } else if (code === 'auth_expired') {
            handleAuthExpired(convE, slotE, event);
          } else {
            clearSlotTimer(slotE);
            if (code === 'unavailable') {
              slotE.text = '';
              slotE.status = 'error';
              slotE.notice = nameOf(slotE.memberId) + '暂时不可用';
              slotE.canLookup = false;
              slotE.lookupLabel = null;
              slotE.lookupPending = false;
              slotE.canRetry = false;
              slotE.retryLabel = null;
            } else if (code === 'rate_limited') {
              var sec = Number(event.retryAfterSec);
              if (!isFinite(sec) || sec < 0) sec = 30;
              slotE.status = 'error';
              slotE.notice = nameOf(slotE.memberId) + '请求过多，' + sec + ' 秒后再试';
              if (slotE.retryTimerId != null) { clock.clearTimeout(slotE.retryTimerId); slotE.retryTimerId = null; }
              if (event.delivered === true) {
                // 可能已送达：即使等待时间到期也不恢复重新发送，只允许查询原记录。
                slotE.canRetry = false;
                slotE.retryLabel = null;
                slotE.retryAt = null;
                slotE.canLookup = true;
                slotE.lookupLabel = '查找剩余回复';
                slotE.lookupPending = false;
              } else {
                slotE.canRetry = true;
                slotE.retryLabel = '重新发送';
                slotE.retryAt = clock.now() + sec * 1000;
                slotE.canLookup = false;
                slotE.lookupLabel = null;
                slotE.lookupPending = false;
                slotE.retryTimerId = clock.setTimeout(function () {
                  slotE.retryTimerId = null;
                  slotE.retryAt = null;
                  notify();
                }, sec * 1000);
              }
            } else if (code === 'stream_error') {
              var hasPartial = typeof slotE.text === 'string' && slotE.text.trim() !== '';
              slotE.status = hasPartial ? 'interrupted' : 'error';
              slotE.notice = '回复中断';
              slotE.canLookup = true;
              slotE.lookupLabel = '查找剩余回复';
              slotE.lookupPending = false;
              slotE.canRetry = false;
              slotE.retryLabel = null;
            } else if (code === 'queue_full') {
              slotE.status = 'error';
              slotE.notice = nameOf(slotE.memberId) + '排队消息太多，请稍后再发';
              slotE.canRetry = event.delivered !== true;
              slotE.retryLabel = slotE.canRetry ? '重新发送' : null;
              slotE.retryAt = null;
              slotE.canLookup = !slotE.canRetry;
              slotE.lookupLabel = slotE.canLookup ? '查找剩余回复' : null;
              slotE.lookupPending = false;
            } else if (code === 'queue_timeout') {
              slotE.status = 'error';
              var timeoutUndelivered = event.delivered === false;
              slotE.notice = timeoutUndelivered ? '排队超时，未发送' : '排队超时，未确认送达';
              slotE.canRetry = timeoutUndelivered;
              slotE.retryLabel = timeoutUndelivered ? '重新发送' : null;
              slotE.retryAt = null;
              slotE.canLookup = !timeoutUndelivered;
              slotE.lookupLabel = slotE.canLookup ? '查找剩余回复' : null;
              slotE.lookupPending = false;
            } else {
              markAbnormal(convE, slotE);
            }
            // 已知错误码走统一收尾；未知错误码已在 markAbnormal 中收尾（finishSlot 幂等）。
            finishSlot(convE, slotE);
          }
        }
      } else if (type === 'lookupResult') {
        var map = state.lookups[event.lookupId];
        if (map) {
          delete state.lookups[event.lookupId];
          var convL = convOf(map.convId);
          var slotL = convL ? findMessage(convL, map.slotId) : null;
          // 查找结果写回前核对保存的 requestId 与当前回复位请求：被重试替换过的旧结果直接丢弃，避免抢占新请求。
          if (convL && slotL && slotL.requestId === map.requestId && slotL.lookupPending && !isActiveStatus(slotL.status)) {
            slotL.lookupPending = false;
            if (event.status === 'found') {
              var foundText = typeof event.text === 'string' ? event.text : '';
              if (foundText.trim() !== '') {
                slotL.text = foundText;
                slotL.ts = clock.now();
                slotL.act = ++state.actSeq;
                slotL.status = 'done';
                slotL.notice = null;
                slotL.canLookup = false;
                slotL.lookupLabel = null;
                slotL.lookupPending = false;
                slotL.canRetry = false;
                slotL.retryLabel = null;
                slotL.retryAt = null;
                if (slotL.retryTimerId != null) { clock.clearTimeout(slotL.retryTimerId); slotL.retryTimerId = null; }
                applyLateAnnotation(slotL);
                noteLiveContent(convL);
              }
            } else if (event.status === 'not_found') {
              slotL.notice = '还没查到，稍后再试';
              slotL.canLookup = true;
              slotL.lookupLabel = '查找剩余回复';
              slotL.lookupPending = false;
            } else if (event.status === 'network_error') {
              slotL.notice = '查找失败';
              slotL.canLookup = true;
              slotL.lookupLabel = '查找剩余回复';
              slotL.lookupPending = false;
            }
          }
        }
      } else {
        handleUnknownEvent(event);
      }
      notify();
    }

    /* ───────────────────────── 同步 ───────────────────────── */

    function mergeHistory(history) {
      var merged = { addedById: {}, newerRepliesById: {}, newerContentById: {} };
      if (!history || typeof history !== 'object') return merged;
      ['group'].concat(ORDER).forEach(function (id) {
        var list = history[id];
        if (!Array.isArray(list)) return;
        var conv = state.conversations[id];
        var existing = {};
        conv.messages.forEach(function (m) { existing[m.id] = true; });
        list.forEach(function (raw) {
          if (!raw || raw.id == null || existing[raw.id]) return;
          existing[raw.id] = true;
          merged.addedById[id] = (merged.addedById[id] || 0) + 1;
          var msg = normalizeSeedMessage(id, conv.isGroup, raw);
          // 按消息时间顺序插入：远端补入的较早提问应排在已有回答之前。
          var insertAt = conv.messages.length;
          if (typeof msg.ts === 'number') {
            for (var i = 0; i < conv.messages.length; i++) {
              var em = conv.messages[i];
              if (typeof em.ts === 'number' && em.ts > msg.ts) { insertAt = i; break; }
            }
          }
          // 判断新消息相对已读位置是「新回复」还是「历史补录」：时间不同按时间，同一时间按相对已读锚点的顺序。
          var newer = true;
          if (conv.read) {
            var msgTs = typeof msg.ts === 'number' && isFinite(msg.ts) ? msg.ts : null;
            var anchorIdx = -1;
            if (conv.readAnchorId != null) {
              for (var a = 0; a < conv.messages.length; a++) {
                if (conv.messages[a].id === conv.readAnchorId) { anchorIdx = a; break; }
              }
            }
            if (msgTs != null && conv.readAnchorTs != null && msgTs !== conv.readAnchorTs) {
              newer = msgTs > conv.readAnchorTs;
            } else if (anchorIdx >= 0) {
              // 同一时间戳（或缺少时间）时结合顺序：插在已读锚点之后才算新回复。
              newer = insertAt > anchorIdx;
            } else if (msgTs != null && conv.readAnchorTs != null) {
              newer = msgTs > conv.readAnchorTs;
            } else {
              newer = true;
            }
          }
          conv.messages.splice(insertAt, 0, msg);
          if (msg.role === 'assistant') {
            if (!merged.newerRepliesById[id]) merged.newerRepliesById[id] = [];
            if (newer) merged.newerRepliesById[id].push(msg.id);
            if (newer && hasContent(msg)) merged.newerContentById[id] = true;
          }
        });
      });
      return merged;
    }

    function applySyncResult(result) {
      var changed = false;
      var previous = state.loadState;
      if (result && result.ok) {
        var merged = mergeHistory(result.history);
        var addedById = merged.addedById;
        Object.keys(addedById).forEach(function (id) {
          if (addedById[id] > 0) changed = true;
        });
        ['group'].concat(ORDER).forEach(function (id) {
          var conv = state.conversations[id];
          if (!conv) return;
          if (merged.newerContentById[id] && conv.atBottom === false) {
            conv.newMessageEntry = '新消息';
            changed = true;
          }
          var freshReplies = merged.newerRepliesById[id] || [];
          if (freshReplies.length) {
            var viewing = state.view.name === 'conversation' && state.view.conversationId === id;
            var freshCount = 0;
            freshReplies.forEach(function (mid) {
              if (conv.unreadReplyIds[mid]) return;
              conv.unreadReplyIds[mid] = true;
              freshCount += 1;
            });
            if (freshCount > 0 && conv.read && !viewing) {
              state.unread[id] = (state.unread[id] || 0) + freshCount;
              changed = true;
            }
          }
          var viewingNow = state.view.name === 'conversation' && state.view.conversationId === id;
          if (viewingNow && conv.read && conv.atBottom !== false && (addedById[id] || 0) > 0) {
            // 正在底部看到同步新内容：已读位置随实际读到底推进，之后补录更早历史不再算新回复。
            updateReadAnchor(conv);
          }
        });
        if (result.unread && typeof result.unread === 'object') {
          ['group'].concat(ORDER).forEach(function (id) {
            if (result.unread[id] == null) return;
            var conv = state.conversations[id];
            if (!conv) return;
            if (conv.read) return;
            var n = Number(result.unread[id]);
            if (!isFinite(n) || n <= 0) return;
            n = Math.floor(n);
            if (n > (state.unread[id] || 0)) {
              state.unread[id] = n;
              changed = true;
            }
          });
        }
        state.loadState = emptyLoadState();
      } else {
        state.loadState = {
          status: 'error',
          message: hasAnyMessages() ? '同步失败' : '加载失败',
          retryLabel: '重试'
        };
      }
      if (changed || previous.status !== state.loadState.status ||
          previous.message !== state.loadState.message ||
          previous.retryLabel !== state.loadState.retryLabel) {
        notify();
      }
    }

    function runSync() {
      var result;
      try {
        result = service && typeof service.sync === 'function' ? service.sync() : { ok: true };
      } catch (e) {
        result = { ok: false };
      }
      if (result && typeof result.then === 'function') {
        return result.then(function (value) {
          applySyncResult(value);
        }, function () {
          applySyncResult({ ok: false });
        });
      }
      applySyncResult(result);
      return Promise.resolve();
    }

    /* ───────────────────────── 发送与操作 ───────────────────────── */

    function send() {
      var conv = currentConv();
      if (!conv) return false;
      if (state.locked) return false;
      if (state.network === 'offline') {
        conv.notice = OFFLINE_NOTICE;
        notify();
        return false;
      }
      if (!conv.isGroup) {
        var body = conv.draft.trim();
        if (!body) return false;
        if (hasActiveSlot(conv)) {
          conv.notice = nameOf(conv.memberId) + '正在回复，请稍候';
          notify();
          return false;
        }
        var originalPrivateDraft = conv.draft;
        conv.notice = null;
        conv.draft = '';
        var memberId = conv.memberId;
        var routingPrivate = { mode: 'parallel', prefMode: state.prefs.mode, hostId: null, targets: [memberId], body: body };
        var roundPrivate = createRound(conv, routingPrivate);
        roundPrivate.originalDraft = originalPrivateDraft;
        var userMsg = {
          id: nextId('u'),
          role: 'user',
          text: body,
          ts: clock.now(),
          media: null,
          targets: [memberId],
          recipientNames: [nameOf(memberId)],
          status: 'sent',
          notice: null,
          canRetry: false,
          retryLabel: null,
          mode: 'parallel',
          hostId: null,
          roundId: roundPrivate.id,
          act: ++state.actSeq,
          seed: false
        };
        conv.messages.push(userMsg);
        roundPrivate.userMsgId = userMsg.id;
        conv.atBottom = true;
        conv.newMessageEntry = null;
        var slotPrivate = createSlot(conv, roundPrivate, memberId, 'reply');
        addPending(roundPrivate, slotPrivate);
        var reqPrivate = makeRequest(conv, roundPrivate, {
          memberId: memberId,
          stage: 'reply',
          mode: 'parallel',
          hostId: null,
          text: body,
          prompt: body,
          context: null,
          targets: [memberId]
        });
        enqueueSlot(conv, slotPrivate, reqPrivate);
        notify();
        return true;
      }

      var routing = resolveGroupRouting(conv);
      if (routing.parsed.unknown.length) return false;
      var bodyGroup = routing.body.trim();
      if (!bodyGroup) return false;
      if (hasActiveSlot(conv)) {
        conv.notice = '正在回复中，请稍候';
        notify();
        return false;
      }
      var originalGroupDraft = conv.draft;
      conv.notice = routing.hint || null;
      conv.draft = '';
      routing.body = bodyGroup;
      var targets = routing.targets.slice();
      var round = createRound(conv, routing);
      round.originalDraft = originalGroupDraft;
      var userMsgGroup = {
        id: nextId('u'),
        role: 'user',
        text: bodyGroup,
        ts: clock.now(),
        media: null,
        targets: targets.slice(),
        recipientNames: targets.map(nameOf),
        status: 'sent',
        notice: null,
        canRetry: false,
        retryLabel: null,
        mode: routing.mode,
        hostId: routing.hostId || null,
        roundId: round.id,
        act: ++state.actSeq,
        seed: false
      };
      conv.messages.push(userMsgGroup);
      round.userMsgId = userMsgGroup.id;
      conv.atBottom = true;
      conv.newMessageEntry = null;
      startGroupRound(conv, round, routing);
      notify();
      return true;
    }

    function findMessageAnywhere(id) {
      var cur = currentConv();
      if (cur) {
        var m = findMessage(cur, id);
        if (m) return { conv: cur, msg: m };
      }
      var ids = ['group'].concat(ORDER);
      for (var i = 0; i < ids.length; i++) {
        var conv = state.conversations[ids[i]];
        var found = findMessage(conv, id);
        if (found) return { conv: conv, msg: found };
      }
      return null;
    }

    function stageAcceptsRetry(round, slot) {
      if (!round || round.finished) return false;
      if (round.stage === 'parallel') {
        return slot.stage === 'reply' && round.targets.indexOf(slot.memberId) >= 0;
      }
      if (round.stage === 'review-exec') {
        return slot.stage === 'reply' && round.stageSlots[slot.memberId] === slot;
      }
      if (round.stage === 'commander-exec') {
        return slot.stage === 'execute' && round.stageSlots[slot.memberId] === slot;
      }
      if (round.stage === 'commander-plan') {
        return slot.stage === 'plan' && round.planSlot === slot;
      }
      return false;
    }

    function retry(id) {
      if (state.locked || state.network === 'offline') return false;
      var found = findMessageAnywhere(id);
      if (!found) return false;
      var conv = found.conv;
      var msg = found.msg;

      if (msg.role === 'user') {
        if (!msg.canRetry) return false;
        var targetId = msg.targets && msg.targets.length ? msg.targets[0] : conv.memberId;
        if (!targetId) return false;
        msg.status = 'sent';
        msg.notice = null;
        msg.canRetry = false;
        msg.retryLabel = null;
        var body = msg.text;
        if (conv.isGroup) {
          var routingRetry = { mode: 'parallel', prefMode: state.prefs.mode, hostId: null, targets: (msg.targets || ORDER.slice()).slice(), body: body };
          var roundRetryG = createRound(conv, routingRetry);
          roundRetryG.originalDraft = body;
          msg.roundId = roundRetryG.id;
          roundRetryG.userMsgId = msg.id;
          prepareParallel(conv, roundRetryG);
          if (!Object.keys(roundRetryG.pending).length) roundRetryG.finished = true;
        } else {
          var routingRetry = { mode: 'parallel', prefMode: state.prefs.mode, hostId: null, targets: [targetId], body: body };
          var roundRetry = createRound(conv, routingRetry);
          roundRetry.originalDraft = body;
          msg.roundId = roundRetry.id;
          roundRetry.userMsgId = msg.id;
          var slotRetryNew = createSlot(conv, roundRetry, targetId, 'reply');
          addPending(roundRetry, slotRetryNew);
          var reqRetryNew = makeRequest(conv, roundRetry, {
            memberId: targetId,
            stage: 'reply',
            mode: 'parallel',
            hostId: null,
            text: body,
            prompt: body,
            context: null,
            targets: [targetId]
          });
          enqueueSlot(conv, slotRetryNew, reqRetryNew);
        }
        notify();
        return true;
      }

      // 助手回复位重试（限流、排队已满、排队超时等）
      if (msg.lookupPending) return false; // 查找与重发互斥
      var allowed = !!msg.canRetry && (msg.retryAt == null || clock.now() >= msg.retryAt);
      if (!allowed) return false;
      if (!msg.spec) return false;
      Object.keys(state.lookups).forEach(function (lid) {
        if (state.lookups[lid] && state.lookups[lid].slotId === msg.id) delete state.lookups[lid];
      });
      if (msg.retryTimerId != null) { clock.clearTimeout(msg.retryTimerId); msg.retryTimerId = null; }
      msg.text = '';
      msg.ts = null;
      msg.notice = null;
      msg.canLookup = false;
      msg.lookupLabel = null;
      msg.lookupPending = false;
      msg.canRetry = false;
      msg.retryLabel = null;
      msg.retryAt = null;
      msg.unreadCounted = false;
      msg.act = 0;
      var spec = msg.spec;
      var reqRetry = {
        id: nextId('req'),
        conversationId: conv.id,
        roundId: spec.roundId,
        memberId: spec.memberId,
        stage: spec.stage,
        mode: spec.mode,
        hostId: spec.hostId,
        text: spec.text,
        prompt: spec.prompt,
        targets: spec.targets.slice(),
        context: spec.context ? clone(spec.context) : null
      };
      var retryRound = state.rounds[msg.roundId];
      if (retryRound && stageAcceptsRetry(retryRound, msg)) {
        // 主持尚未开始前，重试的执行者重新计入本轮待完成集合。
        retryRound.pending[msg.id] = msg.memberId;
      }
      enqueueSlot(conv, msg, reqRetry);
      notify();
      return true;
    }

    function lookup(id) {
      if (state.locked) return false;
      var found = findMessageAnywhere(id);
      if (!found) return false;
      var conv = found.conv;
      var slot = found.msg;
      if (slot.role !== 'assistant') return false;
      if (isActiveStatus(slot.status)) return false;
      if (!slot.canLookup || slot.lookupPending) return false;
      slot.lookupPending = true;
      var lookupId = nextId('lk');
      state.lookups[lookupId] = { convId: conv.id, slotId: slot.id, requestId: slot.requestId };
      var query = {
        id: lookupId,
        conversationId: conv.id,
        memberId: slot.memberId,
        stage: slot.stage,
        requestId: slot.requestId,
        roundId: slot.roundId,
        text: slot.text
      };
      if (service && typeof service.lookup === 'function') {
        try {
          service.lookup(query);
        } catch (e) {
          // 同步抛错等价于网络失败：退出查询中、保留入口并提示「查找失败」。
          delete state.lookups[lookupId];
          slot.lookupPending = false;
          slot.notice = '查找失败';
          slot.canLookup = true;
          slot.lookupLabel = '查找剩余回复';
          notify();
          return true;
        }
      }
      notify();
      return true;
    }

    /* ───────────────────────── 公开接口 ───────────────────────── */

    var api = {
      home: function () { return buildHome(); },
      view: function () {
        return state.view.name === 'home'
          ? { name: 'home' }
          : { name: 'conversation', conversationId: state.view.conversationId };
      },
      conversation: function (id) {
        var conv = convOf(id);
        return conv ? snapshotConversation(conv) : null;
      },
      panel: function () { return snapshotPanel(); },
      preferences: function () { return { mode: state.prefs.mode, hostId: state.prefs.hostId }; },

      openConversation: function (id) {
        var conv = convOf(id);
        if (!conv) return;
        state.view = { name: 'conversation', conversationId: id };
        state.unread[id] = 0;
        conv.read = true;
        conv.unreadReplyIds = {};
        updateReadAnchor(conv);
        conv.atBottom = true;
        conv.newMessageEntry = null;
        conv.windowStart = null;
        conv.windowCount = null;
        state.panel = null;
        notify();
      },
      goHome: function () {
        state.view = { name: 'home' };
        state.panel = null;
        notify();
      },
      setDraft: function (convId, text) {
        var conv = convOf(convId);
        if (!conv) return;
        conv.draft = text == null ? '' : String(text);
        notify();
      },
      send: send,
      retry: retry,
      lookup: lookup,
      setNetwork: function (network) {
        state.network = network === 'offline' ? 'offline' : 'online';
        if (state.network === 'online') {
          var ids = ['group'].concat(ORDER);
          ids.forEach(function (id) {
            var conv = state.conversations[id];
            if (conv.notice === OFFLINE_NOTICE) conv.notice = null;
          });
        }
        notify();
      },
      unlock: function () {
        state.locked = false;
        var ids = ['group'].concat(ORDER);
        ids.forEach(function (id) {
          var conv = state.conversations[id];
          if (conv.notice === '请重新登录') conv.notice = null;
        });
        notify();
      },
      setLayout: function (layout) {
        if (layout !== 'cards' && layout !== 'list') return;
        state.layout = layout;
        notify();
      },
      setAtBottom: function (flag, opts) {
        var conv = currentConv();
        if (!conv) return;
        conv.atBottom = !!flag;
        if (conv.atBottom) {
          conv.newMessageEntry = null;
          if (conv.read) updateReadAnchor(conv);
        }
        if (!(opts && opts.silent)) notify();
      },
      jumpToLatest: function () {
        var conv = currentConv();
        if (!conv) return;
        conv.atBottom = true;
        conv.newMessageEntry = null;
        if (conv.read) updateReadAnchor(conv);
        notify();
      },
      openPanel: function () {
        var conv = currentConv();
        if (!conv || !conv.isGroup) return;
        var parsed = parseDraft(conv.draft);
        state.panel = {
          convId: conv.id,
          targets: parsed.recipients.slice(),
          mode: state.prefs.mode,
          explicitHost: null
        };
        notify();
      },
      setPanelTargets: function (ids) {
        var panel = state.panel;
        if (!panel) return;
        var list = Array.isArray(ids) ? ids : [];
        var normalized = ORDER.filter(function (id) { return list.indexOf(id) >= 0; });
        panel.targets = normalized;
        if (panel.explicitHost && normalized.indexOf(panel.explicitHost) < 0) panel.explicitHost = null;
        notify();
      },
      setPanelMode: function (mode) {
        var panel = state.panel;
        if (!panel || !MODES[mode]) return;
        panel.mode = mode;
        notify();
      },
      setPanelHost: function (id) {
        var panel = state.panel;
        if (!panel) return;
        if (panel.targets.indexOf(id) < 0) return;
        panel.explicitHost = id;
        notify();
      },
      confirmPanel: function () {
        var panel = state.panel;
        if (!panel) return false;
        if (!panel.targets.length) return false;
        var conv = convOf(panel.convId);
        if (!conv) { state.panel = null; return false; }
        var targets = panel.targets.slice();
        state.prefs.mode = panel.mode;
        if (panel.explicitHost && targets.indexOf(panel.explicitHost) >= 0) {
          state.prefs.hostId = panel.explicitHost;
        }
        conv.draft = composeRouteDraft(conv.draft, targets);
        state.panel = null;
        notify();
        return true;
      },
      cancelPanel: function () {
        if (!state.panel) return;
        state.panel = null;
        notify();
      },
      loadEarlier: function () {
        var conv = currentConv();
        if (!conv || state.locked) return 0;
        normalizeWindow(conv);
        if (conv.windowStart <= 0) return 0;
        var load = Math.min(WINDOW, conv.windowStart);
        conv.windowStart -= load;
        conv.windowCount = conv.messages.length - conv.windowStart;
        notify();
        return load;
      },
      hasEarlier: function () {
        var conv = currentConv();
        if (!conv) return false;
        normalizeWindow(conv);
        return conv.windowStart > 0;
      },
      replaceMessages: function (convId, list) {
        var conv = convOf(convId);
        if (!conv) return false;
        for (var j = 0; j < conv.messages.length; j++) {
          var existing = conv.messages[j];
          if (existing && existing.role === 'assistant' && isActiveStatus(existing.status)) return false;
        }
        var messages = [];
        var rawList = Array.isArray(list) ? list : [];
        for (var i = 0; i < rawList.length; i++) {
          var m = normalizeSeedMessage(convId, conv.isGroup, rawList[i]);
          if (m) messages.push(m);
        }
        conv.messages = messages;
        conv.windowStart = null;
        conv.windowCount = null;
        conv.atBottom = true;
        conv.newMessageEntry = null;
        conv.notice = null;
        conv.unreadReplyIds = {};
        state.unread[convId] = 0;
        updateReadAnchor(conv);
        notify();
        return true;
      },
      sync: function () { return runSync(); },
      onForeground: function () { return runSync(); },
      receive: receive,
      subscribe: function (fn) {
        if (typeof fn !== 'function') return function () {};
        listeners.push(fn);
        return function () {
          var i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      }
    };

    return api;
  }

  return {
    MEMBERS: MEMBERS,
    MODES: MODES,
    ORDER: ORDER,
    createPrototype: createPrototype
  };
});
