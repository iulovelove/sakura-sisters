/*
 * 樱璃小筑 iPhone 交互原型 · 界面层
 * 规格：kettu://artifact/art_01MASGV9BV822QHRJAHKVA5MMS（第 6 版，70 个验收场景）
 * 设计基准：画布 v4（art_01MASGPTVBTZR920EXDPXDBF94），默认演示使用画布 v4 的五张人物照片。
 * 由 test/iphone-ui.test.js 通过 window.IphoneApp.mount(options) 驱动；index.html?test=1 不自动挂载。
 *
 * 交互要点：
 *   - 头像按 custom → account → designated 顺序回退，全部失败才在原位置显示首字（不提前闪现占位）。
 *   - 会话视图按消息 ID 增量更新 DOM：流式片段不重建已完成气泡、不丢失输入焦点/光标/草稿，
 *     旧的已完成消息节点始终保持连接。
 *   - 点名面板首次打开即输出五个成员 checkbox 与 panel-person-name；面板内控件触控区 ≥44×44。
 *   - 登录过期时首页与会话统一显示「请重新登录」并隐藏内容；解锁按钮触控区 ≥44×44。
 */
(function (root) {
  'use strict';

  var Engine = root.IphoneEngine;
  var MEMBERS = (Engine && Engine.MEMBERS) || [
    { id: 'takagi', name: 'Takagi' },
    { id: 'moli', name: '墨璃' },
    { id: 'xiaolin', name: '小凛' },
    { id: 'lingshuang', name: '凌霜' },
    { id: 'mingyue', name: '溟月' }
  ];
  var ORDER = MEMBERS.map(function (m) { return m.id; });
  var NAME = {};
  MEMBERS.forEach(function (m) { NAME[m.id] = m.name; });
  var MODES = (Engine && Engine.MODES) || { parallel: '并行', relay: '接力', review: '评审', commander: '指挥官' };

  var MODE_DESC = {
    parallel: '各自回答同一个问题',
    relay: '按顺序接着上一位的话聊',
    review: '成员先答，主持人评审 · 至少 3 人',
    commander: '主持人分工并汇总 · 至少 3 人'
  };

  // 默认演示头像：画布 v4 的五张正式人物照片（离线资源，与规格的人物映射一致）。
  var DEMO_AVATARS = {
    takagi: { designated: './avatars/takagi.jpg' },
    moli: { designated: './avatars/moli.jpg' },
    xiaolin: { designated: './avatars/xiaolin.jpg' },
    lingshuang: { designated: './avatars/lingshuang.jpg' },
    mingyue: { designated: './avatars/mingyue.jpg' }
  };
  var QUICK_EMOJIS = ['😀','😂','🥰','😍','😘','🤔','😭','😡','👍','👏','❤️','💔','🌸','✨','🎉','🙏','😴','🤗','😋','😎','🥺','💕','💗','🌙'];

  function svgIcon(body, cls) {
    return '<svg class="ico' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  var ICONS = {
    blossom: '<svg class="brand-mark-svg" width="32" height="32" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="petalGrad" x2="90%" y2="90%"><stop stop-color="#ffe1f8"/><stop offset=".37" stop-color="#ff83bf"/><stop offset=".72" stop-color="#ff087f"/><stop offset="1" stop-color="#fa354d"/></linearGradient></defs><g fill="url(#petalGrad)"><path transform="rotate(0 20 20)" d="M20 20C8 16 11 -2 17 1L20 4 23 1C30 -1 32 12 20 20"/><path transform="rotate(72 20 20)" d="M20 20C8 16 11 -2 17 1L20 4 23 1C30 -1 32 12 20 20"/><path transform="rotate(144 20 20)" d="M20 20C8 16 11 -2 17 1L20 4 23 1C30 -1 32 12 20 20"/><path transform="rotate(216 20 20)" d="M20 20C8 16 11 -2 17 1L20 4 23 1C30 -1 32 12 20 20"/><path transform="rotate(288 20 20)" d="M20 20C8 16 11 -2 17 1L20 4 23 1C30 -1 32 12 20 20"/></g><circle cx="20" cy="20" r="4" fill="#ffebfb"/></svg>',
    pin: svgIcon('<path d="M8 3h8m-7 0v6l-4 5h14l-4-5V3m-3 11v7"/>'),
    arrowRight: svgIcon('<path d="M4 12h16m-6-6 6 6-6 6"/>'),
    chevronRight: svgIcon('<path d="M9 5l7 7-7 7"/>'),
    chevronUp: svgIcon('<path d="M6 15l6-6 6 6"/>'),
    chevronUpSmall: svgIcon('<path d="M6 15l6-6 6 6"/>', 'chev'),
    list: svgIcon('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
    grid: svgIcon('<path d="M3 5q0-2 2-2h3q2 0 2 2v3q0 2-2 2H5q-2 0-2-2zM14 5q0-2 2-2h3q2 0 2 2v3q0 2-2 2h-3q-2 0-2-2zM3 16q0-2 2-2h3q2 0 2 2v3q0 2-2 2H5q-2 0-2-2zM14 16q0-2 2-2h3q2 0 2 2v3q0 2-2 2h-3q-2 0-2-2z"/>'),
    home: svgIcon('<path d="M2.5 10Q2.5 8.6 4 7.5L10 3Q12 1.5 14 3l6 4.5q1.5 1 1.5 2.5v8.5q0 2.5-3 2.5h-13q-3 0-3-3zM12 14v3"/>'),
    plus: svgIcon('<path d="M5 12h14M12 5v14"/>'),
    compass: svgIcon('<path d="M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM16 8l-2 6-6 2 2-6Z"/>'),
    profile: svgIcon('<path d="M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0ZM15 9a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM6 19q0-5 6-5t6 5"/>'),
    back: svgIcon('<path d="M14 5l-7 7 7 7"/>', 'back'),
    users: svgIcon('<path d="M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M2 20q0-6 7-6t7 6m0-16q6 4 0 8m2 3q3 1 3 5"/>'),
    send: svgIcon('<path d="M21 3L10 14M21 3l-7 18-4-8-7-3Z"/>'),
    check: svgIcon('<path d="M5 12l5 5 9-10"/>'),
    chat: svgIcon('<path d="M8 4H5a3 3 0 0 0-3 3v5a3 3 0 0 0 3 3h2v4l4-4h2a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3H8Zm11 4q3 0 3 3v5q0 3-3 3h-1v3l-4-3h-2"/>'),
    relay: svgIcon('<path d="M3 7h17l-4-4M21 17H4l4 4"/>'),
    review: svgIcon('<path d="M5 3h14v18H5zM8 12l3 3 5-6"/>'),
    commander: svgIcon('<path d="M9 2h6v6H9zM2 16h6v6H2zm14 0h6v6h-6zM12 8v4M5 16v-4h14v4"/>'),
    dot: svgIcon('<circle cx="12" cy="12" r="2"/><circle cx="5" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>'),
    lock: svgIcon('<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>')
  };

  var MODE_ICON = {
    parallel: ICONS.chat,
    relay: ICONS.relay,
    review: ICONS.review,
    commander: ICONS.commander
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function firstChar(name) {
    var text = String(name == null ? '' : name);
    return text ? text.charAt(0) : '?';
  }

  function formatTime(ts) {
    if (ts == null || typeof ts !== 'number' || !isFinite(ts)) return '';
    var d = new Date(ts);
    function pad(n) { return n < 10 ? '0' + n : String(n); }
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function avatarSlotHtml(memberId, extraClass) {
    return '<span class="avatar-slot' + (extraClass ? ' ' + extraClass : '') + '" data-testid="avatar-slot" data-member-id="' + esc(memberId) + '"></span>';
  }

  function createAvatarStore(config, getShell) {
    var states = {};
    ORDER.forEach(function (id) {
      var cfg = (config && config[id]) || {};
      var candidates = [];
      ['custom', 'account', 'designated'].forEach(function (key) {
        if (typeof cfg[key] === 'string' && cfg[key]) candidates.push(cfg[key]);
      });
      states[id] = {
        candidates: candidates,
        index: 0,
        status: candidates.length ? 'loading' : 'failed',
        src: candidates.length ? candidates[0] : null
      };
    });

    function slotsFor(id) {
      var shell = getShell();
      if (!shell) return [];
      return Array.prototype.slice.call(shell.querySelectorAll('[data-testid="avatar-slot"][data-member-id="' + id + '"]'));
    }

    function applyToSlots(id) {
      slotsFor(id).forEach(fillSlot);
    }

    function fail(id) {
      states[id].status = 'failed';
      states[id].src = null;
      applyToSlots(id);
    }

    function advance(id, failedSrc) {
      var s = states[id];
      if (!s || s.status === 'failed') return;
      if (s.status === 'ok') {
        s.status = 'loading';
        s.index = s.candidates.indexOf(s.src) + 1;
      } else {
        if (s.src !== failedSrc) return; // 忽略已被替换图片的迟到 error
        s.index += 1;
      }
      if (s.index >= s.candidates.length) { fail(id); return; }
      s.src = s.candidates[s.index];
      s.status = 'loading';
      applyToSlots(id);
    }

    function markLoaded(id, loadedSrc) {
      var s = states[id];
      if (!s || s.status !== 'loading') return;
      if (s.src !== loadedSrc) return;
      s.status = 'ok';
    }

    function fillSlot(slotEl) {
      var id = slotEl.getAttribute('data-member-id');
      var s = states[id];
      slotEl.innerHTML = '';
      if (!s || s.status === 'failed' || !s.candidates.length) {
        var fb = document.createElement('span');
        fb.className = 'avatar-fallback';
        fb.setAttribute('data-testid', 'avatar-fallback');
        fb.setAttribute('data-member-id', id);
        fb.textContent = firstChar(NAME[id] || id);
        slotEl.appendChild(fb);
        return;
      }
      var img = document.createElement('img');
      img.className = 'avatar-img';
      img.setAttribute('data-testid', 'avatar');
      img.setAttribute('data-member-id', id);
      img.setAttribute('alt', NAME[id] || id || '');
      img.setAttribute('draggable', 'false');
      var src = s.status === 'ok' ? s.src : s.candidates[s.index];
      img.__avatarSrc = src;
      img.addEventListener('error', function () {
        if (img.__avatarSrc !== src) return;
        advance(id, src);
      });
      img.addEventListener('load', function () {
        if (img.__avatarSrc !== src) return;
        markLoaded(id, src);
      });
      img.setAttribute('src', src);
      slotEl.appendChild(img);
    }

    function fillWithin(scope) {
      if (!scope) return;
      Array.prototype.slice.call(scope.querySelectorAll('[data-testid="avatar-slot"]')).forEach(fillSlot);
    }

    return {
      fillSlot: fillSlot,
      fillWithin: fillWithin,
      fillAll: function () {
        var shell = getShell();
        if (shell) fillWithin(shell);
      }
    };
  }

  function recipientInner(composer, isGroup) {
    var main = isGroup ? '发给 ' + composer.recipientLabel : '私聊 · ' + composer.recipientLabel;
    var host = composer.hostLabel ? '<em>' + esc(composer.hostLabel) + '</em>' : '';
    return ICONS.users + '<span class="recipient-text"><b>' + esc(main) + '</b>' + host + '</span>' + (isGroup ? ICONS.chevronUpSmall : '');
  }

  function mediaInner(media) {
    if (!Array.isArray(media) || !media.length) return '';
    return media.map(function (item) {
      if (!item) return '';
      var src = item.src || item.url;
      if (item.kind === 'image' && src) {
        var caption = item.caption ? '<figcaption>' + esc(item.caption) + '</figcaption>' : '';
        return '<figure class="media-figure"><img class="media-photo" data-action="open-image" data-src="' + esc(src) + '" data-name="' + esc(item.caption || item.name || '图片') + '" src="' + esc(src) + '" alt="' + esc(item.caption || item.name || '图片') + '" loading="lazy" draggable="false">' + caption + '</figure>';
      }
      if (item.kind === 'audio' && src) {
        return '<div class="voice-msg" data-src="' + esc(src) + '">' +
          '<button type="button" class="voice-play-btn" data-action="voice-toggle" aria-label="播放语音">▶</button>' +
          '<div class="voice-track"><i class="voice-progress"></i></div>' +
          '<span class="voice-time">语音</span>' +
          '<audio preload="metadata" src="' + esc(src) + '"></audio>' +
        '</div>';
      }
      if (item.kind === 'video' && src) {
        return '<video class="media-video" controls playsinline webkit-playsinline preload="metadata" src="' + esc(src) + '"></video>';
      }
      if (src && item.kind === 'file') {
        return '<a class="media-file" href="' + esc(src) + '" target="_blank" rel="noopener">📎 ' + esc(item.name || '附件') + '</a>';
      }
      var label = item.kind === 'image' ? '[图片]' : (item.kind === 'audio' ? '[语音]' : (item.kind === 'video' ? '[视频]' : '[附件]'));
      return '<span class="media-chip">' + esc(label) + '</span>';
    }).join('');
  }

  function formatDateTime(ts) {
    if (ts == null) return '';
    var n = typeof ts === 'number' ? ts : Date.parse(ts);
    if (!isFinite(n)) return '';
    var d = new Date(n);
    if (String(d.getFullYear()) !== String(new Date().getFullYear())) return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + formatTime(n);
  }

  function messageBodyHtml(m, isGroup) {
    if (m.role === 'user') {
      var meta = '';
      if (isGroup && m.recipientNames && m.recipientNames.length) {
        var modeLabel = MODES[m.mode] || '';
        meta = '<div class="msg-meta">发给 ' + esc(m.recipientNames.join('、')) + (modeLabel ? ' · ' + esc(modeLabel) : '') + '</div>';
      }
      return meta +
        '<div class="bubble me-bubble' + (m.status === 'failed' ? ' failed' : '') + '"><span data-testid="message-text">' + esc(m.text || '') + '</span>' + mediaInner(m.media) + '</div>' +
        (m.notice ? '<div class="msg-notice error-text">' + esc(m.notice) + '</div>' : '') +
        (m.canRetry ? '<button type="button" class="inline-action" data-action="retry" data-id="' + esc(m.id) + '">' + esc(m.retryLabel || '重新发送') + '</button>' : '');
    }
    var name = m.name || NAME[m.memberId] || '';
    var showStage = m.stage && (m.stage !== 'reply' || isGroup);
    var stageBadge = showStage ? '<span class="stage-badge">' + esc(m.stageLabel || '回复') + '</span>' : '';
    var timeText = m.ts ? '<span class="msg-time">' + esc(formatTime(m.ts)) + '</span>' : '';
    var pending = (m.status === 'pending' || m.status === 'queued') && !(m.text && m.text.trim());
    var dots = pending ? '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>' : '';
    var actions = '';
    if (m.canLookup) {
      actions += '<button type="button" class="inline-action" data-action="lookup" data-id="' + esc(m.id) + '"' + (m.lookupPending ? ' disabled' : '') + '>' +
        esc(m.lookupPending ? '查找中…' : (m.lookupLabel || '查找剩余回复')) + '</button>';
    }
    if (m.canRetry || (m.lookupPending && m.retryLabel)) {
      // 查找与重发互斥：查询未结束时重发按钮保留但禁用（引擎同样拒绝）。
      actions += '<button type="button" class="inline-action" data-action="retry" data-id="' + esc(m.id) + '"' + (m.canRetry ? '' : ' disabled') + '>' + esc(m.retryLabel || '重新发送') + '</button>';
    }
    var optionHtml = Array.isArray(m.options) && m.options.length
      ? '<div class="option-card" data-testid="option-card">' + m.options.map(function (o) {
          return '<button type="button" class="option-btn" data-action="pick-option" data-option="' + esc(o) + '">' + esc(o) + '</button>';
        }).join('') + '</div>'
      : '';
    return '<div class="msg-sender"><span class="sender-name">' + esc(name) + '</span>' + stageBadge + timeText + '</div>' +
      '<div class="bubble bot-bubble status-' + esc(m.status || 'done') + '"><span data-testid="message-text">' + esc(m.text || '') + '</span>' + mediaInner(m.media) + dots + '</div>' +
      optionHtml +
      (m.notice ? '<div class="msg-notice">' + esc(m.notice) + '</div>' : '') +
      (m.annotation ? '<div class="annotation">' + esc(m.annotation) + '</div>' : '') +
      actions;
  }

  function renderPanel(panel) {
    var selected = panel.targets || [];
    var people = ORDER.map(function (id) {
      var checked = selected.indexOf(id) >= 0;
      return '<button type="button" class="person-btn' + (checked ? ' on' : '') + '" role="checkbox" aria-checked="' + (checked ? 'true' : 'false') + '" aria-label="' + esc(NAME[id]) + (checked ? '，已选' : '，未选') + '" data-testid="panel-person-' + id + '" data-member-id="' + id + '">' +
        avatarSlotHtml(id) +
        '<span class="panel-person-name" data-testid="panel-person-name">' + esc(NAME[id]) + '</span>' +
        (checked
          ? '<span class="panel-check" data-testid="panel-check" aria-hidden="true">' + ICONS.check + '</span>'
          : '<span class="panel-check-placeholder" aria-hidden="true"></span>') +
      '</button>';
    }).join('');

    var modes = ['parallel', 'relay', 'review', 'commander'].map(function (mode) {
      var active = panel.mode === mode;
      return '<button type="button" class="mode-btn' + (active ? ' on' : '') + '" role="radio" aria-checked="' + (active ? 'true' : 'false') + '" data-testid="panel-mode-' + mode + '">' +
        '<span class="mode-icon">' + MODE_ICON[mode] + '</span>' +
        '<span class="mode-copy"><b>' + esc(MODES[mode]) + '</b><em>' + esc(MODE_DESC[mode]) + '</em></span>' +
        '<span class="mode-radio" aria-hidden="true">' + (active ? ICONS.check : '') + '</span>' +
      '</button>';
    }).join('');

    var hostHtml = '';
    if ((panel.mode === 'review' || panel.mode === 'commander') && panel.hostOptions && panel.hostOptions.length >= 3) {
      hostHtml = '<div class="panel-section"><div class="panel-section-head"><h3>本轮主持</h3><span>候选仅含已选成员</span></div><div class="host-options">' +
        panel.hostOptions.map(function (id) {
          var active = panel.hostId === id;
          return '<button type="button" class="host-chip' + (active ? ' on' : '') + '" role="radio" aria-checked="' + (active ? 'true' : 'false') + '" data-testid="panel-host-' + id + '" data-host-id="' + id + '">' + esc(NAME[id]) + '</button>';
        }).join('') +
      '</div></div>';
    }

    return '<div class="panel-head">' +
        '<span class="panel-grab" aria-hidden="true"></span>' +
        '<div class="panel-title-row"><h2>这一轮谁来聊</h2><span class="panel-count">已选 ' + selected.length + ' 人</span></div>' +
      '</div>' +
      '<div class="panel-body">' +
        '<div class="panel-section">' +
          '<div class="panel-section-head"><h3>参与者</h3><span>点名只对一轮有效</span></div>' +
          '<div class="people-list">' + people + '</div>' +
        '</div>' +
        '<div class="panel-section">' +
          '<div class="panel-section-head"><h3>回复方式</h3><span>' + esc(panel.hint || '当前：' + MODES[panel.mode]) + '</span></div>' +
          '<div class="modes-list">' + modes + '</div>' +
        '</div>' +
        hostHtml +
      '</div>' +
      '<div class="panel-footer">' +
        '<button type="button" class="panel-cancel" data-testid="panel-cancel">' + esc(panel.cancelLabel || '取消') + '</button>' +
        '<button type="button" class="panel-done" data-testid="panel-done"' + (panel.canConfirm ? '' : ' disabled') + '>' + esc(panel.doneLabel || '完成') + '</button>' +
      '</div>';
  }

  function headerHtml(convId, snap) {
    var isGroup = convId === 'group';
    var avatar = isGroup
      ? '<span class="header-stack">' + ORDER.map(function (id) { return avatarSlotHtml(id); }).join('') + '</span>'
      : avatarSlotHtml(convId, 'header-avatar');
    return '<header class="chat-header" data-testid="chat-header">' +
      '<button type="button" class="icon-btn" data-testid="chat-back" aria-label="返回首页">' + ICONS.back + '</button>' +
      avatar +
      '<div class="chat-heading">' +
        '<span class="chat-title" data-testid="chat-title">' + esc(snap.title) + '</span>' +
        '<span class="chat-sub">' + (isGroup ? '五姐妹群聊 · 置顶' : '私聊 · 一对一续聊') + '</span>' +
      '</div>' +
      '<button type="button" class="header-dot" data-testid="chat-menu" data-action="chat-menu" aria-label="聊天详情">' + ICONS.dot + '</button>' +
    '</header>';
  }

  function composerSkeletonHtml(snap, isGroup) {
    var comp = snap.composer;
    var placeholder = isGroup ? '说点什么… 输入 @成员 可点名' : '说点什么…';
    return '<div class="composer-wrap">' +
      '<div class="composer-meta">' +
        '<button type="button" class="recipient-btn" data-testid="recipient-button" aria-label="选择参与者">' + recipientInner(comp, isGroup) + '</button>' +
      '</div>' +
      '<div class="composer" data-testid="composer">' +
        '<div class="composer-hint" data-testid="composer-hint">' + esc(comp.hint || '') + '</div>' +
        '<div class="composer-row">' +
          '<textarea class="composer-input" data-testid="composer-input" rows="1" placeholder="' + esc(placeholder) + '" aria-label="消息输入"></textarea>' +
          '<button type="button" class="emoji-btn" data-testid="emoji-button" data-action="open-emojis" aria-label="表情与表情包">😀</button>' +
          '<button type="button" class="send-btn" data-testid="send-button" aria-label="发送"' + (comp.canSend ? '' : ' disabled') + '>' + ICONS.send + '</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function homeHtml(home, filter) {
    filter = filter || 'all';
    var layout = home.layout;
    var loadState = home.loadState;
    var privates = filter === 'unread'
      ? home.privates.filter(function (row) { return row.unread > 0; })
      : home.privates;
    var showGroup = filter === 'all' || filter === 'group' || (filter === 'unread' && home.group.unread > 0);
    var showPrivates = filter !== 'group';
    var unreadAny = home.group.unread > 0 || home.privates.some(function (row) { return row.unread > 0; });
    var cards = privates.map(function (row) {
      var badge = row.unread > 0
        ? '<span class="badge" data-testid="private-unread">' + row.unread + '</span>'
        : '';
      return '<div class="private-card" data-testid="private-card" data-member-id="' + esc(row.memberId) + '" role="button" tabindex="0" aria-label="' + esc(row.name) + '">' +
        avatarSlotHtml(row.memberId) +
        '<div class="card-info">' +
          '<div class="card-row"><span class="private-name" data-testid="private-name">' + esc(row.name) + '</span>' +
          '<span class="private-time" data-testid="private-time">' + esc(row.time || '') + '</span></div>' +
          '<span class="private-summary" data-testid="private-summary">' + esc(row.lastText) + '</span>' +
        '</div>' + badge +
      '</div>';
    }).join('');
    var cover = ORDER.map(function (id, index) {
      return '<span class="cover-slot cover-slot-' + index + '">' + avatarSlotHtml(id) + '</span>';
    }).join('');
    var speaker = home.group.lastSpeakerName && home.group.lastText && home.group.lastText !== '还没有消息'
      ? home.group.lastSpeakerName + '：'
      : '';
    var loadBanner = loadState && loadState.status === 'error'
      ? '<div class="load-banner" data-testid="load-banner"><span>' + esc(loadState.message || '加载失败') + '</span>' +
        '<button type="button" class="banner-retry" data-testid="load-retry">' + esc(loadState.retryLabel || '重试') + '</button></div>'
      : '';
    function tabBtn(key, label) {
      var active = filter === key;
      return '<button type="button" class="tab' + (active ? ' active' : '') + '" role="tab" aria-selected="' + (active ? 'true' : 'false') + '" data-home-tab="' + key + '">' + label + '</button>';
    }
    var unreadLabel = '未读' + (home.unreadTotal > 0 ? ' <b>' + home.unreadTotal + '</b>' : '');
    var groupEntry = '<div class="group-entry" data-testid="group-entry" role="button" tabindex="0" aria-label="进入置顶群聊 樱璃小筑">' +
        '<div class="group-copy">' +
          '<span class="pin-chip">' + ICONS.pin + '置顶群聊</span>' +
          '<h1 class="group-title">樱璃小筑</h1>' +
          '<p class="group-summary">' + esc(speaker + home.group.lastText) + '</p>' +
          '<span class="group-open">进入群聊 ' + ICONS.chevronRight + '</span>' +
        '</div>' +
        '<div class="group-cover" data-testid="group-cover">' + cover + '</div>' +
        (home.group.unread > 0 ? '<span class="badge group-badge" data-testid="group-unread">' + home.group.unread + '</span>' : '') +
      '</div>';
    var privatesSection = '';
    if (showPrivates) {
      if (!(filter === 'unread' && !privates.length)) {
        privatesSection = '<div class="recent-head">' +
          '<h2>最近私聊</h2>' +
          '<div class="layout-toggle" role="group" aria-label="私聊布局">' +
            '<button type="button" class="layout-btn' + (layout === 'list' ? ' active' : '') + '" data-testid="layout-list" aria-pressed="' + (layout === 'list' ? 'true' : 'false') + '">' + ICONS.list + '列表</button>' +
            '<button type="button" class="layout-btn' + (layout === 'cards' ? ' active' : '') + '" data-testid="layout-cards" aria-pressed="' + (layout === 'cards' ? 'true' : 'false') + '">' + ICONS.grid + '卡片</button>' +
          '</div>' +
        '</div>' +
        (cards
          ? '<div class="private-grid' + (layout === 'list' ? ' list-layout' : '') + '">' + cards + '</div>'
          : '<div class="home-empty" data-testid="home-empty">' + (filter === 'unread' ? '暂无未读私聊' : '还没有私聊') + '</div>');
      }
    }
    return '<div class="home-view" data-testid="home" data-layout="' + esc(layout) + '">' +
      '<div class="home-scroll" data-testid="home-scroll">' +
        '<header class="home-head">' +
          '<div class="brand-row">' +
            '<span class="brand-mark">' + ICONS.blossom + '</span>' +
            '<span class="brand-name">Sakura</span>' +
            '<span class="brand-sub">樱璃小筑</span>' +
            '<button type="button" class="brand-link" data-testid="moments-entry" data-action="nav-moments">朋友圈</button>' +
            '<button type="button" class="brand-avatar" data-action="profile" aria-label="我的与设置">' + ICONS.profile + '</button>' +
          '</div>' +
          '<div class="tabs" role="tablist" aria-label="聊天筛选">' +
            tabBtn('all', '全部') +
            tabBtn('unread', unreadLabel) +
            tabBtn('group', '群聊') +
            tabBtn('private', '私聊') +
          '</div>' +
        '</header>' +
        loadBanner +
        (showGroup ? groupEntry : '') +
        (filter === 'unread' && !unreadAny ? '<div class="home-empty" data-testid="home-empty">暂无未读消息</div>' : '') +
        privatesSection +
      '</div>' +
      '<nav class="floating-nav" data-testid="floating-nav" aria-label="主导航">' +
        '<button type="button" class="nav-item active" data-action="nav-home" aria-label="首页">' + ICONS.home + '</button>' +
        '<button type="button" class="nav-item" data-action="nav-moments" aria-label="朋友圈">' + ICONS.grid + '</button>' +
        '<button type="button" class="nav-item plus" data-action="nav-plus" aria-label="新聊天">' + ICONS.plus + '</button>' +
        '<button type="button" class="nav-item" data-action="nav-compass" aria-label="状态与用量">' + ICONS.compass + '</button>' +
        '<button type="button" class="nav-item" data-action="nav-profile" aria-label="我的与设置">' + ICONS.profile + '</button>' +
      '</nav>' +
    '</div>';
  }

  function lockedHomeHtml(layout) {
    return '<div class="home-view" data-testid="home" data-layout="' + esc(layout || 'cards') + '">' +
      '<div class="lock-cover home-lock" data-testid="locked-notice">' +
        '<div class="lock-card">' +
          '<span class="lock-icon" aria-hidden="true">' + ICONS.lock + '</span>' +
          '<h2>请重新登录</h2>' +
          '<p>为保护聊天内容，解锁前不显示会话摘要。已写好的草稿仍为你保留。</p>' +
          '<button type="button" class="unlock-btn" data-action="unlock">重新解锁</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function conversationLockHtml() {
    return '<div class="lock-cover" data-testid="locked-notice">' +
      '<div class="lock-card">' +
        '<span class="lock-icon" aria-hidden="true">' + ICONS.lock + '</span>' +
        '<h2>请重新登录</h2>' +
        '<p>为保护聊天内容，解锁前不显示消息。草稿已为你保留。</p>' +
        '<button type="button" class="unlock-btn" data-action="unlock">模拟重新解锁</button>' +
      '</div>' +
    '</div>';
  }

  function isHiddenPending(m) {
    return m.role === 'assistant' && (m.status === 'pending' || m.status === 'queued') && !(m.text && m.text.trim());
  }

  function mount(options) {
    options = options || {};
    var rootEl = options.root || (typeof document !== 'undefined' ? document.getElementById('app') : null);
    if (!rootEl) throw new Error('IphoneApp.mount 需要 root 元素');
    if (!Engine) throw new Error('缺少 IphoneEngine');

    var engine = Engine.createPrototype({
      clock: options.clock,
      service: options.service,
      seed: options.seed || {}
    });

    var shell = document.createElement('div');
    shell.className = 'phone';
    shell.setAttribute('data-testid', 'iphone-app');
    shell.innerHTML = '<div class="screen"></div>';
    rootEl.innerHTML = '';
    rootEl.appendChild(shell);
    var screen = shell.querySelector('.screen');

    var state = {
      destroyed: false,
      shell: shell,
      screen: screen,
      engine: engine,
      avatarStore: createAvatarStore(options.avatars || {}, function () { return shell; }),
      keyboardInset: 0,
      textScale: 1,
      inputGuard: false,
      homeScrollTop: 0,
      homeFilter: 'all',
      scrollAnchor: null,
      viewType: null,
      convId: null,
      convEl: null,
      listEl: null,
      streamStatusEl: null,
      msgMap: new Map(),
      loadEarlierEl: null,
      streamHtml: null,
      jumpEl: null,
      panelEl: null,
      panelHtml: null,
      lockEl: null,
      composer: null,
      recipientHtml: null,
      prevListScrollTop: null,
      focusSnapshot: null,
      pendingFocusTestId: null,
      sheetEl: null,
      unsub: null
    };

    function resetConvCache() {
      state.convEl = null;
      state.listEl = null;
      state.streamStatusEl = null;
      state.msgMap = new Map();
      state.loadEarlierEl = null;
      state.streamHtml = null;
      state.jumpEl = null;
      state.panelEl = null;
      state.panelHtml = null;
      state.lockEl = null;
      state.composer = null;
      state.recipientHtml = null;
      state.prevListScrollTop = null;
    }

    /* ───────────────────────── 弹层：聊天详情 / 全部会话 / 状态用量 / 我的 ───────────────────────── */

    function blurActiveInput() {
      var active = document.activeElement;
      if (active && typeof active.blur === 'function' &&
          (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
        active.blur();
      }
    }

    function closeSheet() {
      if (state.sheetEl && state.sheetEl.parentNode) state.sheetEl.parentNode.removeChild(state.sheetEl);
      state.sheetEl = null;
    }

    function setSheetBody(html) {
      if (!state.sheetEl) return;
      var body = state.sheetEl.querySelector('.sheet-body');
      if (body) body.innerHTML = html;
    }

    function handleSheetClick(event) {
      var node = event.target;
      if (!node || !node.closest) return;
      var imgEl = node.closest('[data-action="open-image"]');
      if (imgEl) {
        openImageLightbox(imgEl.getAttribute('data-src') || imgEl.getAttribute('src'),
          imgEl.getAttribute('data-name') || '');
        return;
      }
      var el = node.closest('[data-sheet-action]');
      if (!el) return;
      var action = el.getAttribute('data-sheet-action');
      if (action === 'close') { closeSheet(); return; }
      if (action === 'insert-emoji') {
        closeSheet();
        insertIntoComposer(el.getAttribute('data-emoji') || '');
        return;
      }
      if (action === 'sticker-open') {
        openImageLightbox(el.getAttribute('data-src'), el.getAttribute('data-name') || '表情');
        return;
      }
      if (action === 'moments') { openMomentsSheet(); return; }
      if (action === 'moments-refresh') { if (state.momentsLoad) state.momentsLoad(); return; }
      if (action === 'like-moment') {
        var mid = el.getAttribute('data-id');
        var liked = el.getAttribute('data-liked') === '1';
        var svc = options.service;
        if (!mid || !svc || typeof svc.likeMoment !== 'function') return;
        el.disabled = true;
        svc.likeMoment(mid, !liked).then(function (post) {
          if (post && Array.isArray(state.momentsPosts)) {
            for (var i = 0; i < state.momentsPosts.length; i++) {
              if (state.momentsPosts[i].id === mid) { state.momentsPosts[i] = post; break; }
            }
          }
          if (state.momentsPaint) state.momentsPaint();
        }, function () { el.disabled = false; });
        return;
      }
      if (action === 'refresh') {
        closeSheet();
        try {
          var promise = engine.sync();
          if (promise && typeof promise.catch === 'function') promise.catch(function () {});
        } catch (e) { /* 同步失败由引擎提示 */ }
        return;
      }
      if (action === 'usage') { openUsageSheet(); return; }
      if (action === 'all-sessions') { openHistorySheet(); return; }
      if (action === 'open-conversation') {
        var convId = el.getAttribute('data-conv-id');
        closeSheet();
        if (convId) engine.openConversation(convId);
        return;
      }
      if (action === 'switch-session' || action === 'open-session') {
        var memberId = el.getAttribute('data-member-id');
        var sessionId = el.getAttribute('data-session-id');
        if (!memberId || !sessionId) return;
        var sheet = state.sheetEl;
        var original = el.innerHTML;
        el.disabled = true;
        el.textContent = '正在加载历史对话…';
        loadSession(memberId, sessionId, sheet).then(function () {
          if (state.sheetEl === sheet) closeSheet();
        }, function (err) {
          if (err && err.code === 'stale') return;
          if (state.sheetEl !== sheet) return;
          if (el.isConnected) {
            el.disabled = false;
            el.innerHTML = original;
          }
          setSheetBody('<p class="sheet-note">' +
            (err && err.code === 'busy' ? '正在回复中，请等回复结束后再切换历史对话。' : '历史对话加载失败，请稍后重试。') +
          '</p>');
        });
      }
    }

    function openSheet(title, bodyHtml) {
      closeSheet();
      blurActiveInput();
      var wrap = document.createElement('div');
      wrap.className = 'app-sheet';
      wrap.setAttribute('data-testid', 'app-sheet');
      wrap.innerHTML = '<div class="sheet-scrim" data-sheet-action="close"></div>' +
        '<div class="sheet-card" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
          '<div class="sheet-head"><h2>' + esc(title) + '</h2>' +
            '<button type="button" class="sheet-close" data-sheet-action="close" aria-label="关闭">×</button></div>' +
          '<div class="sheet-body">' + bodyHtml + '</div>' +
        '</div>';
      wrap.addEventListener('click', handleSheetClick);
      shell.appendChild(wrap);
      state.sheetEl = wrap;
      return wrap;
    }

    function loadSession(memberId, sessionId, sheet) {
      var service = options.service;
      if (!service || typeof service.openSession !== 'function') {
        return Promise.reject(new Error('unsupported'));
      }
      return service.openSession(memberId, sessionId, function () {
        return !sheet || state.sheetEl === sheet;
      }).then(function (list) {
        if (!engine.replaceMessages(memberId, list || [])) {
          var busy = new Error('busy');
          busy.code = 'busy';
          throw busy;
        }
        var view = engine.view();
        if (view.name !== 'conversation' || view.conversationId !== memberId) {
          engine.openConversation(memberId);
        }
      });
    }

    function openChatMenu() {
      var view = engine.view();
      if (!view || view.name !== 'conversation') return;
      var convId = view.conversationId;
      var service = options.service;
      var actions = '<div class="sheet-actions">' +
        '<button type="button" class="sheet-btn" data-sheet-action="refresh">刷新聊天</button>' +
        '<button type="button" class="sheet-btn" data-sheet-action="usage">状态与用量</button>' +
        '<button type="button" class="sheet-btn" data-sheet-action="all-sessions">全部会话</button>' +
      '</div>';
      if (convId === 'group') {
        openSheet('樱璃小筑 · 群聊详情',
          '<div class="sheet-section"><h3>群聊</h3><p class="sheet-note">五姐妹群聊；本地记录最多保留 300 条。</p></div>' +
          '<div class="sheet-section"><h3>操作</h3>' + actions + '</div>');
        return;
      }
      openSheet((NAME[convId] || convId) + ' · 聊天详情',
        '<div class="sheet-section"><h3>历史对话</h3><div class="sheet-sessions" data-testid="chat-sessions"><p class="sheet-note">加载中…</p></div></div>' +
        '<div class="sheet-section"><h3>操作</h3>' + actions + '</div>');
      var bodyEl = state.sheetEl && state.sheetEl.querySelector('[data-testid="chat-sessions"]');
      if (!bodyEl) return;
      if (!service || typeof service.listSessions !== 'function') {
        bodyEl.innerHTML = '<p class="sheet-note">演示模式不支持切换历史对话</p>';
        return;
      }
      service.listSessions(convId).then(function (sessions) {
        if (!state.sheetEl || !bodyEl.isConnected) return;
        var current = typeof service.currentSession === 'function' ? service.currentSession(convId) : null;
        if (!sessions.length) {
          bodyEl.innerHTML = '<p class="sheet-note">还没有历史对话</p>';
          return;
        }
        bodyEl.innerHTML = sessions.map(function (s) {
          var active = current && s.id === current;
          var title = s.title || (s.isPrimary ? '主聊天' : '未命名对话');
          return '<button type="button" class="session-btn' + (active ? ' active' : '') + '" data-sheet-action="switch-session" data-member-id="' + esc(convId) + '" data-session-id="' + esc(s.id) + '">' +
            '<span class="session-title">' + esc(title) + (active ? ' · 当前' : '') + '</span>' +
            '<span class="session-meta">' + (s.isPrimary ? '主聊天 · ' : '') + (s.archived ? '已归档 · ' : '') + esc(formatDateTime(s.updatedAt) || '') + '</span>' +
          '</button>';
        }).join('');
      }, function () {
        if (state.sheetEl && bodyEl.isConnected) bodyEl.innerHTML = '<p class="sheet-note">历史对话加载失败，请稍后重试</p>';
      });
    }

    function openHistorySheet() {
      var service = options.service;
      openSheet('会话与历史', '<div class="sheet-loading">正在读取全部会话…</div>');
      var bodyEl = state.sheetEl && state.sheetEl.querySelector('.sheet-body');
      if (!bodyEl) return;
      var groupBtn = '<div class="sheet-section"><h3>群聊</h3><button type="button" class="session-btn" data-sheet-action="open-conversation" data-conv-id="group">' +
        '<span class="session-title">樱璃小筑 · 五姐妹群聊</span><span class="session-meta">进入群聊</span></button></div>';
      if (!service || typeof service.listSessions !== 'function') {
        var fallback = ORDER.map(function (id) {
          return '<button type="button" class="session-btn" data-sheet-action="open-conversation" data-conv-id="' + esc(id) + '">' +
            '<span class="session-title">' + esc(NAME[id]) + '</span><span class="session-meta">进入私聊</span></button>';
        }).join('');
        bodyEl.innerHTML = groupBtn + '<div class="sheet-section"><h3>成员</h3><div class="sheet-sessions">' + fallback + '</div></div>';
        return;
      }
      Promise.all(ORDER.map(function (id) {
        return service.listSessions(id).then(function (list) {
          return { id: id, list: list || [] };
        }, function () {
          return { id: id, list: [], failed: true };
        });
      })).then(function (results) {
        if (!state.sheetEl || !bodyEl.isConnected) return;
        var html = groupBtn;
        results.forEach(function (r) {
          var current = typeof service.currentSession === 'function' ? service.currentSession(r.id) : null;
          var sessions = r.list.map(function (s) {
            var active = current && s.id === current;
            var title = s.title || (s.isPrimary ? '主聊天' : '未命名对话');
            return '<button type="button" class="session-btn' + (active ? ' active' : '') + '" data-sheet-action="open-session" data-member-id="' + esc(r.id) + '" data-session-id="' + esc(s.id) + '">' +
              '<span class="session-title">' + esc(title) + (active ? ' · 当前' : '') + '</span>' +
              '<span class="session-meta">' + (s.isPrimary ? '主聊天 · ' : '') + (s.archived ? '已归档 · ' : '') + esc(formatDateTime(s.updatedAt) || '') + '</span>' +
            '</button>';
          }).join('');
          html += '<div class="sheet-section"><h3>' + esc(NAME[r.id] || r.id) + (r.failed ? ' · 加载失败' : '') + '</h3>' +
            '<div class="sheet-sessions">' + (sessions || '<p class="sheet-note">还没有历史对话</p>') + '</div></div>';
        });
        bodyEl.innerHTML = html;
      });
    }

    function openUsageSheet() {
      var service = options.service;
      var sheet = openSheet('状态与用量', '<div class="sheet-loading">正在加载额度与用量…</div>');
      if (!service || typeof service.statusBoard !== 'function') {
        setSheetBody('<p class="sheet-note">当前模式暂不支持读取用量（需要连接真实后端）。</p>');
        return;
      }
      service.statusBoard().then(function (data) {
        if (!state.sheetEl || state.sheetEl !== sheet) return;
        data = data || {};
        var board = Array.isArray(data.board) ? data.board : [];
        var html = '<div class="sheet-section"><h3>账号额度与回复用量</h3>';
        html += board.map(function (b) {
          var name = b.name || NAME[b.id] || b.id || '';
          var q = b.quota;
          var quotaLine = q ? [q.planLabel, q.value, q.subtext].filter(Boolean).join(' · ') : '暂无额度数据';
          var used = q && q.usedPercent != null ? Number(q.usedPercent) : null;
          var bar = used != null && isFinite(used)
            ? '<div class="quota-bar"><i style="width:' + Math.max(0, Math.min(100, 100 - used)) + '%"></i></div>'
            : '';
          var statusLine;
          if (b.kind === 'external' || b.provider) {
            var ps = b.providerStatus;
            statusLine = ps === 'ready' ? '外部服务已连接'
              : ps === 'not-configured' ? '外部服务未配置'
              : ps === 'not-logged-in' ? '外部服务未登录'
              : '外部服务';
          } else if (b.hasCookie === false) {
            statusLine = '未导入 Cookie';
          } else {
            statusLine = b.recent && b.recent.title ? b.recent.title : '已连接';
          }
          return '<div class="usage-row">' +
            '<div class="usage-head"><b>' + esc(name) + '</b><span>' + esc(statusLine) + '</span></div>' +
            '<div class="usage-quota">' + esc(quotaLine) + (b.sessionCount != null ? ' · ' + esc(String(b.sessionCount)) + ' 个对话' : '') + '</div>' + bar +
          '</div>';
        }).join('') || '<p class="sheet-note">暂无状态数据</p>';
        html += '</div>';
        var days = Array.isArray(data.usage) ? data.usage : [];
        var totalSends = 0;
        var totalChars = 0;
        var byMember = {};
        days.forEach(function (day) {
          ORDER.forEach(function (id) {
            var entry = day && day[id];
            var sends = entry && Number(entry.sends) || 0;
            var chars = entry && Number(entry.chars) || 0;
            totalSends += sends;
            totalChars += chars;
            byMember[id] = (byMember[id] || 0) + sends;
          });
        });
        html += '<div class="sheet-section"><h3>近 14 天发送量</h3>' +
          '<div class="usage-quota">共 ' + totalSends + ' 条回复 · ' + totalChars + ' 字</div>' +
          '<div class="sheet-sessions">' +
          ORDER.map(function (id) {
            return '<div class="usage-quota">' + esc(NAME[id]) + '：' + (byMember[id] || 0) + ' 条</div>';
          }).join('') +
          '</div>' +
          (days.length ? '<p class="sheet-note">最近记录：' + esc(days.slice(-7).map(function (d) { return d.day || ''; }).join('、')) + '</p>' : '') +
        '</div>';
        var memoryCards = data.memoryCards == null ? 0 : data.memoryCards;
        var openTasks = data.openTasks == null ? 0 : data.openTasks;
        var favorites = data.favorites == null ? 0 : data.favorites;
        var scheduled = data.scheduled == null ? 0 : data.scheduled;
        html += '<div class="sheet-section"><h3>其他</h3><p class="sheet-note">记忆卡 ' + esc(String(memoryCards)) +
          ' 张 · 未完成任务 ' + esc(String(openTasks)) + ' 张 · 收藏 ' + esc(String(favorites)) +
          ' 条 · 定时消息 ' + esc(String(scheduled)) + ' 条</p></div>';
        setSheetBody(html);
      }, function () {
        if (state.sheetEl === sheet) setSheetBody('<p class="sheet-note">状态与用量加载失败，请检查网络或登录状态后重试。</p>');
      });
    }

    function openProfileSheet() {
      openSheet('我的',
        '<div class="sheet-section"><h3>樱璃小筑 · iPhone</h3><p class="sheet-note">原生 iOS 壳 · 当前会话与群聊记录保存在本机。</p></div>' +
        '<div class="sheet-section"><h3>操作</h3><div class="sheet-actions">' +
          '<button type="button" class="sheet-btn" data-sheet-action="moments">朋友圈</button>' +
          '<button type="button" class="sheet-btn" data-sheet-action="refresh">刷新全部会话</button>' +
          '<button type="button" class="sheet-btn" data-sheet-action="all-sessions">全部会话</button>' +
          '<button type="button" class="sheet-btn" data-sheet-action="usage">状态与用量</button>' +
          '<button type="button" class="sheet-btn" data-sheet-action="close">关闭</button>' +
        '</div></div>');
    }

    function openImageLightbox(src, name) {
      if (!src) return;
      if (state.lightboxEl && state.lightboxEl.parentNode) state.lightboxEl.parentNode.removeChild(state.lightboxEl);
      var wrap = document.createElement('div');
      wrap.className = 'image-lightbox';
      wrap.setAttribute('data-testid', 'image-lightbox');
      wrap.innerHTML = '<div class="lightbox-scrim" data-lightbox-action="close"></div>' +
        '<img class="lightbox-img" src="' + esc(src) + '" alt="' + esc(name || '图片') + '">' +
        '<div class="lightbox-bar">' +
          '<span class="lightbox-name">' + esc(name || '图片') + '</span>' +
          '<button type="button" class="lightbox-btn" data-lightbox-action="save">保存/分享</button>' +
          '<button type="button" class="lightbox-btn ghost" data-lightbox-action="close">关闭</button>' +
        '</div>';
      wrap.addEventListener('click', function (event) {
        var node = event.target;
        if (!node || !node.closest) return;
        var actEl = node.closest('[data-lightbox-action]');
        if (actEl) {
          var act = actEl.getAttribute('data-lightbox-action');
          if (act === 'close') { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); state.lightboxEl = null; return; }
          if (act === 'save') {
            var channel = root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.sakura;
            if (channel) {
              try { channel.postMessage({ type: 'saveMedia', url: src, name: name || 'image' }); return; } catch (e) {}
            }
            var a = document.createElement('a');
            a.href = src; a.download = name || 'image'; a.target = '_blank'; a.rel = 'noopener';
            document.body.appendChild(a); a.click(); a.remove();
            return;
          }
        }
        if (node.classList && node.classList.contains('lightbox-img')) node.classList.toggle('zoomed');
      });
      shell.appendChild(wrap);
      state.lightboxEl = wrap;
    }

    function insertIntoComposer(text) {
      if (!text) return;
      var view = engine.view();
      if (!view || view.name !== 'conversation') return;
      var snap = engine.conversation(view.conversationId);
      var draft = snap ? snap.draft || '' : '';
      engine.setDraft(view.conversationId, draft + text);
      refreshComposerOnly();
      if (state.composer && state.composer.inputEl) {
        try { state.composer.inputEl.focus({ preventScroll: true }); } catch (e) {}
      }
    }

    function openEmojiSheet() {
      var service = options.service;
      var sheet = openSheet('表情与表情包',
        '<div class="sheet-section"><h3>常用表情</h3><div class="emoji-grid">' +
        QUICK_EMOJIS.map(function (e) {
          return '<button type="button" class="emoji-cell" data-sheet-action="insert-emoji" data-emoji="' + esc(e) + '">' + esc(e) + '</button>';
        }).join('') +
        '</div></div>' +
        '<div class="sheet-section"><h3>我的表情包</h3><div class="emoji-grid sticker-grid" data-testid="custom-stickers">' +
        '<p class="sheet-note">加载中…</p></div></div>');
      var grid = sheet && sheet.querySelector('[data-testid="custom-stickers"]');
      if (!grid) return;
      if (!service || typeof service.stickers !== 'function') {
        grid.innerHTML = '<p class="sheet-note">当前模式暂不支持读取表情包（需要连接真实后端）。</p>';
        return;
      }
      service.stickers().then(function (list) {
        if (!state.sheetEl || state.sheetEl !== sheet || !grid.isConnected) return;
        grid.innerHTML = list.length ? list.map(function (s) {
          return '<button type="button" class="sticker-cell" data-sheet-action="sticker-open" data-src="' + esc(s.src) + '" data-name="' + esc(s.label || '表情') + '">' +
            '<img src="' + esc(s.src) + '" alt="' + esc(s.label || '表情') + '" loading="lazy"></button>';
        }).join('') : '<p class="sheet-note">还没有自定义表情包</p>';
      }, function () {
        if (state.sheetEl === sheet && grid.isConnected) grid.innerHTML = '<p class="sheet-note">表情包加载失败</p>';
      });
    }

    function openMomentsSheet() {
      var service = options.service;
      var sheet = openSheet('朋友圈', '<div class="sheet-loading">正在加载朋友圈…</div>');
      function paint() {
        if (!state.sheetEl || state.sheetEl !== sheet) return;
        var posts = state.momentsPosts || [];
        var html = '<div class="moments-top"><span class="sheet-note">樱璃小筑 · 朋友圈</span>' +
          '<button type="button" class="sheet-btn" data-sheet-action="moments-refresh">刷新</button></div>';
        if (!posts.length) html += '<p class="sheet-note">还没有朋友圈动态</p>';
        posts.forEach(function (p) {
          var author = p.author === 'me' ? '老公' : (NAME[p.author] || p.author || '');
          var likes = Array.isArray(p.likes) ? p.likes : [];
          var liked = likes.indexOf('me') >= 0;
          var media = (p.media || []).map(function (m) {
            if (m.kind === 'audio') {
              return '<div class="moment-audio"><audio class="media-audio" controls playsinline preload="metadata" src="' + esc(m.src) + '"></audio></div>';
            }
            return '<img class="moment-img" data-action="open-image" data-src="' + esc(m.src) + '" data-name="' + esc(m.name || '图片') + '" src="' + esc(m.src) + '" alt="' + esc(m.name || '图片') + '" loading="lazy">';
          }).join('');
          var comments = (p.comments || []).map(function (c) {
            var cn = c.author === 'me' ? '老公' : (NAME[c.author] || c.author || '');
            return '<div class="moment-comment"><b>' + esc(cn) + '</b> ' + esc(c.text || '') + '</div>';
          }).join('');
          html += '<div class="moment-card">' +
            '<div class="moment-head"><b>' + esc(author) + '</b><span>' + esc(formatDateTime(p.createdAt) || '') + '</span></div>' +
            (p.text ? '<div class="moment-text">' + esc(p.text) + '</div>' : '') + media +
            '<div class="moment-foot"><button type="button" class="moment-like' + (liked ? ' on' : '') + '" data-sheet-action="like-moment" data-id="' + esc(p.id) + '" data-liked="' + (liked ? '1' : '0') + '">' +
            (liked ? '♥' : '♡') + ' ' + likes.length + '</button><span>' + (p.comments || []).length + ' 条评论</span></div>' +
            comments + '</div>';
        });
        setSheetBody(html);
      }
      function load() {
        if (!service || typeof service.moments !== 'function') {
          setSheetBody('<p class="sheet-note">当前模式暂不支持朋友圈（需要连接真实后端）。</p>');
          return;
        }
        service.moments().then(function (data) {
          if (state.sheetEl !== sheet) return;
          state.momentsPosts = data && data.posts ? data.posts : [];
          paint();
        }, function () {
          if (state.sheetEl === sheet) setSheetBody('<p class="sheet-note">朋友圈加载失败，请稍后重试</p>');
        });
      }
      state.momentsPaint = paint;
      state.momentsLoad = load;
      load();
    }

    function bindMediaPlayers(scope) {
      if (!scope) return;
      var audios = scope.querySelectorAll('audio');
      for (var i = 0; i < audios.length; i++) {
        var audio = audios[i];
        if (audio.dataset.voiceBound) continue;
        audio.dataset.voiceBound = '1';
        (function (a) {
          var msg = a.closest('.voice-msg');
          if (!msg) return;
          var btn = msg.querySelector('.voice-play-btn');
          var fill = msg.querySelector('.voice-progress');
          var time = msg.querySelector('.voice-time');
          function fmt(sec) {
            if (!isFinite(sec) || sec < 0) return '语音';
            sec = Math.round(sec);
            return sec >= 60 ? Math.floor(sec / 60) + ':' + (sec % 60 < 10 ? '0' : '') + (sec % 60) : sec + '″';
          }
          a.addEventListener('loadedmetadata', function () { if (time) time.textContent = fmt(a.duration); });
          a.addEventListener('timeupdate', function () {
            var ratio = a.duration ? a.currentTime / a.duration : 0;
            if (fill) fill.style.width = Math.round(ratio * 100) + '%';
            if (time) time.textContent = fmt(Math.max(0, (a.duration || 0) - a.currentTime));
          });
          a.addEventListener('play', function () { if (btn) btn.textContent = '❚❚'; });
          a.addEventListener('pause', function () { if (btn) btn.textContent = '▶'; });
          a.addEventListener('ended', function () {
            if (btn) btn.textContent = '▶';
            if (fill) fill.style.width = '0%';
            if (time) time.textContent = fmt(a.duration);
          });
        })(audio);
      }
      var imgs = scope.querySelectorAll('img.media-photo');
      for (var j = 0; j < imgs.length; j++) {
        if (imgs[j].dataset.followBound) continue;
        imgs[j].dataset.followBound = '1';
        imgs[j].addEventListener('load', keepBottom);
        imgs[j].addEventListener('error', keepBottom);
      }
    }

    function keepBottom() {
      if (state.destroyed || state.viewType !== 'conversation' || !state.listEl) return;
      var snap = engine.conversation(state.convId);
      if (snap && snap.atBottom) state.listEl.scrollTop = state.listEl.scrollHeight;
    }

    /* ───────────────────────── 焦点与滚动 ───────────────────────── */

    function captureFocusState() {
      var active = document.activeElement;
      var info = null;
      if (active && active !== document.body && active.getAttribute) {
        var tid = active.getAttribute('data-testid');
        if (tid) {
          info = { testid: tid, selectionStart: null, selectionEnd: null };
          if (typeof active.selectionStart === 'number') {
            info.selectionStart = active.selectionStart;
            info.selectionEnd = active.selectionEnd;
          }
        }
      }
      state.focusSnapshot = info;
    }

    function restoreFocusState() {
      var pending = state.pendingFocusTestId;
      state.pendingFocusTestId = null;
      var info = pending ? { testid: pending, selectionStart: null, selectionEnd: null } : state.focusSnapshot;
      state.focusSnapshot = null;
      if (!info) return;
      var active = document.activeElement;
      if (active && active !== document.body && active.getAttribute && active.getAttribute('data-testid') === info.testid) {
        return; // 仍是同一个节点：保留其原生光标/选区
      }
      var nodes = state.screen.querySelectorAll('[data-testid="' + info.testid.replace(/"/g, '\\"') + '"]');
      var target = null;
      for (var i = 0; i < nodes.length; i++) {
        var r = nodes[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { target = nodes[i]; break; }
      }
      if (!target && nodes.length) target = nodes[0];
      if (!target) return;
      try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) { /* ignore */ } }
      if (info.selectionStart != null && typeof target.setSelectionRange === 'function') {
        try { target.setSelectionRange(info.selectionStart, info.selectionEnd); } catch (e3) { /* ignore */ }
      }
    }

    /* ───────────────────────── 首页 ───────────────────────── */

    function updateHomeDom() {
      var home = engine.home();
      if (home.locked) {
        screen.innerHTML = lockedHomeHtml(home.layout);
        return;
      }
      screen.innerHTML = homeHtml(home, state.homeFilter);
      state.avatarStore.fillAll();
      var scroller = screen.querySelector('[data-testid="home-scroll"]');
      if (scroller) scroller.scrollTop = state.homeScrollTop || 0;
    }

    /* ───────────────────────── 会话骨架 ───────────────────────── */

    function buildConversation(convId) {
      var snap = engine.conversation(convId);
      if (!snap) return;
      var isGroup = convId === 'group';
      screen.innerHTML = '<div class="conv-view' + (isGroup ? '' : ' is-private') + '" data-testid="conversation" data-conversation-id="' + esc(convId) + '">' +
        headerHtml(convId, snap) +
        '<div class="message-list" data-testid="message-list"></div>' +
        '<div class="stream-status" data-testid="stream-status"></div>' +
        composerSkeletonHtml(snap, isGroup) +
      '</div>';
      var convEl = screen.firstElementChild;
      var listEl = convEl.querySelector('[data-testid="message-list"]');
      var streamEl = convEl.querySelector('[data-testid="stream-status"]');
      var wrapEl = convEl.querySelector('.composer-wrap');
      var inputEl = convEl.querySelector('[data-testid="composer-input"]');

      state.convEl = convEl;
      state.listEl = listEl;
      state.streamStatusEl = streamEl;
      state.msgMap = new Map();
      state.loadEarlierEl = null;
      state.jumpEl = null;
      state.panelEl = null;
      state.panelHtml = null;
      state.lockEl = null;
      state.streamHtml = null;
      state.prevListScrollTop = null;
      state.composer = {
        wrap: wrapEl,
        recipientBtn: convEl.querySelector('[data-testid="recipient-button"]'),
        hintEl: convEl.querySelector('[data-testid="composer-hint"]'),
        inputEl: inputEl,
        sendBtn: convEl.querySelector('[data-testid="send-button"]')
      };
      state.recipientHtml = state.composer.recipientBtn.innerHTML;
      inputEl.value = snap.draft || '';
      state.avatarStore.fillWithin(convEl);
    }

    function updateLoadEarlier() {
      var need = engine.hasEarlier();
      if (need) {
        if (!state.loadEarlierEl) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'load-earlier';
          btn.setAttribute('data-testid', 'load-earlier');
          btn.innerHTML = ICONS.chevronUp + '加载更早的消息';
          state.loadEarlierEl = btn;
        }
        if (state.listEl.firstChild !== state.loadEarlierEl) {
          state.listEl.insertBefore(state.loadEarlierEl, state.listEl.firstChild);
        }
      } else if (state.loadEarlierEl) {
        if (state.loadEarlierEl.parentNode) state.loadEarlierEl.parentNode.removeChild(state.loadEarlierEl);
        state.loadEarlierEl = null;
      }
    }

    function createMessageNode(m, isGroup) {
      var el = document.createElement('div');
      el.className = 'msg-row' + (m.role === 'user' ? ' me' : '');
      el.setAttribute('data-testid', 'message');
      var entry = { el: el, body: null, html: null, slot: null, view: null };
      if (m.role === 'assistant') {
        var slot = document.createElement('span');
        slot.className = 'avatar-slot msg-avatar';
        slot.setAttribute('data-testid', 'avatar-slot');
        slot.setAttribute('data-member-id', m.memberId || '');
        el.appendChild(slot);
        entry.slot = slot;
      }
      var body = document.createElement('div');
      body.className = 'msg-body' + (m.role === 'user' ? ' me-body' : '');
      el.appendChild(body);
      entry.body = body;
      return entry;
    }

    function updateMessageNode(entry, m, isGroup) {
      var mediaRef = m.media || null;
      var namesKey = m.recipientNames && m.recipientNames.length
        ? m.recipientNames.join('\u0001') : '';
      var optionsKey = Array.isArray(m.options) && m.options.length ? m.options.join('\u0001') : '';
      var v = entry.view;
      if (v &&
          v.role === m.role &&
          v.memberId === (m.memberId || null) &&
          v.name === (m.name || null) &&
          v.text === m.text &&
          v.stage === (m.stage || null) &&
          v.stageLabel === (m.stageLabel || null) &&
          v.ts === (m.ts == null ? null : m.ts) &&
          v.status === m.status &&
          v.notice === (m.notice || null) &&
          v.annotation === (m.annotation || null) &&
          v.canLookup === !!m.canLookup &&
          v.lookupLabel === (m.lookupLabel || null) &&
          v.lookupPending === !!m.lookupPending &&
          v.canRetry === !!m.canRetry &&
          v.retryLabel === (m.retryLabel || null) &&
          v.isGroup === !!isGroup &&
          v.recipientNamesKey === namesKey &&
          v.mode === (m.mode || null) &&
          v.mediaRef === mediaRef &&
          v.optionsKey === optionsKey &&
          v.id === (m.id || null)) return;
      entry.el.setAttribute('data-role', m.role);
      entry.el.setAttribute('data-member-id', m.role === 'assistant' ? (m.memberId || '') : '');
      entry.el.setAttribute('data-status', m.status || (m.role === 'assistant' ? 'done' : 'sent'));
      entry.el.className = 'msg-row' + (m.role === 'user' ? ' me' : '');
      var html = messageBodyHtml(m, isGroup);
      if (html !== entry.html) {
        entry.body.innerHTML = html;
        entry.html = html;
        bindMediaPlayers(entry.body);
      }
      entry.view = {
        role: m.role,
        memberId: m.memberId || null,
        name: m.name || null,
        text: m.text,
        stage: m.stage || null,
        stageLabel: m.stageLabel || null,
        ts: m.ts == null ? null : m.ts,
        status: m.status,
        notice: m.notice || null,
        annotation: m.annotation || null,
        canLookup: !!m.canLookup,
        lookupLabel: m.lookupLabel || null,
        lookupPending: !!m.lookupPending,
        canRetry: !!m.canRetry,
        retryLabel: m.retryLabel || null,
        isGroup: !!isGroup,
        recipientNamesKey: namesKey,
        mode: m.mode || null,
        mediaRef: mediaRef,
        optionsKey: optionsKey,
        id: m.id || null
      };
    }

    function reconcileMessages(snap, isGroup) {
      var list = state.listEl;
      var desired = snap.messages.filter(function (m) { return !isHiddenPending(m); });
      var desiredIds = {};
      desired.forEach(function (m) { desiredIds[m.id] = true; });
      var toRemove = [];
      state.msgMap.forEach(function (entry, id) {
        if (!desiredIds[id]) toRemove.push(id);
      });
      toRemove.forEach(function (id) {
        var entry = state.msgMap.get(id);
        if (entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
        state.msgMap.delete(id);
      });

      var cursor = state.loadEarlierEl ? state.loadEarlierEl.nextSibling : list.firstChild;
      desired.forEach(function (m) {
        var entry = state.msgMap.get(m.id);
        var isNew = false;
        if (!entry) {
          entry = createMessageNode(m, isGroup);
          state.msgMap.set(m.id, entry);
          isNew = true;
        }
        updateMessageNode(entry, m, isGroup);
        if (entry.el !== cursor) {
          list.insertBefore(entry.el, cursor);
        } else {
          cursor = cursor.nextSibling;
        }
        if (isNew && entry.slot) state.avatarStore.fillSlot(entry.slot);
      });
    }

    function updateStreamStatus(snap) {
      var parts = [];
      if (!snap.locked) {
        if (snap.typing && snap.typing.length) {
          parts.push('<div class="typing-row" data-testid="typing-indicator">' + esc(snap.typing.join(' · ')) + '</div>');
        }
        if (snap.notice) {
          parts.push('<div class="conv-notice" data-testid="conversation-notice" role="status">' + esc(snap.notice) + '</div>');
        }
      }
      var html = parts.join('');
      if (html !== state.streamHtml) {
        state.streamStatusEl.innerHTML = html;
        state.streamHtml = html;
      }
    }

    function updateComposer(snap, isGroup) {
      if (!state.composer) return;
      state.composer.wrap.style.display = snap.locked ? 'none' : '';
      var comp = snap.composer;
      var inner = recipientInner(comp, isGroup);
      if (inner !== state.recipientHtml) {
        state.composer.recipientBtn.innerHTML = inner;
        state.recipientHtml = inner;
      }
      var hint = comp.hint || '';
      if (state.composer.hintEl.textContent !== hint) state.composer.hintEl.textContent = hint;
      if (state.composer.inputEl.value !== snap.draft) state.composer.inputEl.value = snap.draft;
      state.composer.sendBtn.disabled = !comp.canSend;
      state.composer.sendBtn.setAttribute('aria-disabled', comp.canSend ? 'false' : 'true');
    }

    function removeJumpDom() {
      if (state.jumpEl) {
        if (state.jumpEl.parentNode) state.jumpEl.parentNode.removeChild(state.jumpEl);
        state.jumpEl = null;
      } else if (state.screen) {
        var stale = state.screen.querySelector('[data-testid="new-message-entry"]');
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      }
    }

    function updateJump(snap) {
      var want = !snap.locked && !!snap.newMessageEntry && !snap.atBottom;
      if (want) {
        if (!state.jumpEl) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'new-message-btn';
          btn.setAttribute('data-testid', 'new-message-entry');
          state.convEl.appendChild(btn);
          state.jumpEl = btn;
        }
        var text = snap.newMessageEntry + ' ↓';
        if (state.jumpEl.textContent !== text) state.jumpEl.textContent = text;
      } else {
        removeJumpDom();
      }
    }

    function updatePanel(panel) {
      if (!panel) {
        if (state.panelEl) {
          if (state.panelEl.parentNode) state.panelEl.parentNode.removeChild(state.panelEl);
          state.panelEl = null;
          state.panelHtml = null;
        }
        return;
      }
      var html = renderPanel(panel);
      if (!state.panelEl) {
        var temp = document.createElement('div');
        temp.innerHTML = '<div class="mention-panel" data-testid="mention-panel" role="dialog" aria-modal="true" aria-label="这一轮谁来聊">' + html + '</div>';
        state.panelEl = temp.firstElementChild;
        state.panelHtml = html;
        state.convEl.appendChild(state.panelEl);
        state.avatarStore.fillWithin(state.panelEl);
        return;
      }
      var oldBody = state.panelEl.querySelector('.panel-body');
      var oldScroll = oldBody ? oldBody.scrollTop : 0;
      if (html !== state.panelHtml) {
        state.panelEl.innerHTML = html;
        state.panelHtml = html;
        state.avatarStore.fillWithin(state.panelEl);
      }
      var newBody = state.panelEl.querySelector('.panel-body');
      if (newBody) newBody.scrollTop = oldScroll;
    }

    function updateLock(snap) {
      if (snap.locked) {
        if (!state.lockEl) {
          var temp = document.createElement('div');
          temp.innerHTML = conversationLockHtml();
          state.lockEl = temp.firstElementChild;
          state.convEl.appendChild(state.lockEl);
        }
      } else if (state.lockEl) {
        if (state.lockEl.parentNode) state.lockEl.parentNode.removeChild(state.lockEl);
        state.lockEl = null;
      }
    }

    function applyConversationScroll(snap) {
      var list = state.listEl;
      if (!list) return;
      if (state.scrollAnchor && state.scrollAnchor.convId === state.convId) {
        list.scrollTop = Math.max(0, list.scrollHeight - state.scrollAnchor.prevH + state.scrollAnchor.prevTop);
      } else if (snap.atBottom) {
        list.scrollTop = list.scrollHeight;
      } else if (state.prevListScrollTop != null) {
        list.scrollTop = state.prevListScrollTop;
      }
    }

    function updateConversation(convId) {
      var snap = engine.conversation(convId);
      if (!snap || !state.listEl) return;
      var isGroup = convId === 'group';
      state.prevListScrollTop = state.listEl.scrollTop;
      updateLoadEarlier();
      reconcileMessages(snap, isGroup);
      updateStreamStatus(snap);
      updateComposer(snap, isGroup);
      updateJump(snap);
      updatePanel(snap.panel);
      updateLock(snap);
      applyConversationScroll(snap);
    }

    function update() {
      if (state.destroyed) return;
      captureFocusState();
      var view = engine.view();
      if (view.name === 'home') {
        state.viewType = 'home';
        state.convId = null;
        resetConvCache();
        updateHomeDom();
      } else {
        if (state.viewType !== 'conversation' || state.convId !== view.conversationId) {
          state.viewType = 'conversation';
          state.convId = view.conversationId;
          buildConversation(view.conversationId);
        }
        updateConversation(view.conversationId);
      }
      restoreFocusState();
    }

    function refreshComposerOnly() {
      var view = engine.view();
      if (view.name !== 'conversation') return;
      var snap = engine.conversation(view.conversationId);
      if (!snap || !state.composer) return;
      updateComposer(snap, view.conversationId === 'group');
    }

    /* ───────────────────────── 交互 ───────────────────────── */

    function togglePerson(memberId) {
      var panel = engine.panel();
      if (!panel) return;
      var targets = panel.targets.slice();
      var index = targets.indexOf(memberId);
      if (index >= 0) targets.splice(index, 1);
      else targets.push(memberId);
      engine.setPanelTargets(targets);
    }

    function handleClick(event) {
      var node = event.target;
      if (!node || !node.closest) return;
      var el = node.closest('button, [role="button"], [role="checkbox"], [role="radio"], [data-action]');
      if (!el) return;
      var testid = el.getAttribute('data-testid') || '';
      var action = el.getAttribute('data-action') || '';

      if (el.hasAttribute && el.hasAttribute('data-home-tab')) {
        state.homeFilter = el.getAttribute('data-home-tab') || 'all';
        if (engine.view().name === 'home') updateHomeDom();
        return;
      }
      if (action === 'open-image') {
        openImageLightbox(el.getAttribute('data-src') || el.getAttribute('src'), el.getAttribute('data-name') || '');
        return;
      }
      if (action === 'voice-toggle') {
        var vmsg = el.closest('.voice-msg');
        var audio = vmsg && vmsg.querySelector('audio');
        if (!audio) return;
        if (audio.paused) {
          var all = document.querySelectorAll('audio');
          for (var ai = 0; ai < all.length; ai++) if (all[ai] !== audio) { try { all[ai].pause(); } catch (e) {} }
          var playP = audio.play();
          if (playP && typeof playP.catch === 'function') playP.catch(function () {});
        } else {
          audio.pause();
        }
        return;
      }
      if (action === 'pick-option') {
        var label = el.getAttribute('data-option') || '';
        var viewOpt = engine.view();
        if (label && viewOpt.name === 'conversation') {
          engine.setDraft(viewOpt.conversationId, label);
          engine.send();
        }
        return;
      }
      if (action === 'open-emojis') { openEmojiSheet(); return; }
      if (action === 'chat-menu') { openChatMenu(); return; }
      if (action === 'nav-home') { closeSheet(); engine.goHome(); return; }
      if (action === 'nav-grid' || action === 'nav-moments') { openMomentsSheet(); return; }
      if (action === 'nav-plus') {
        closeSheet();
        blurActiveInput();
        var currentView = engine.view();
        if (currentView.name !== 'conversation' || currentView.conversationId !== 'group') {
          engine.openConversation('group');
        }
        engine.openPanel();
        return;
      }
      if (action === 'nav-compass') { openUsageSheet(); return; }
      if (action === 'nav-profile' || action === 'profile') { openProfileSheet(); return; }
      if (action === 'lookup') { engine.lookup(el.getAttribute('data-id')); return; }
      if (action === 'retry') { engine.retry(el.getAttribute('data-id')); return; }
      if (action === 'unlock') { engine.unlock(); return; }

      if (testid === 'group-entry') { engine.openConversation('group'); return; }
      if (testid === 'private-card') { engine.openConversation(el.getAttribute('data-member-id')); return; }
      if (testid === 'layout-cards') { engine.setLayout('cards'); return; }
      if (testid === 'layout-list') { engine.setLayout('list'); return; }
      if (testid === 'load-retry') {
        var promise = engine.sync();
        if (promise && typeof promise.catch === 'function') promise.catch(function () {});
        return;
      }
      if (testid === 'chat-back') { closeSheet(); engine.goHome(); return; }
      if (testid === 'send-button') { engine.send(); return; }
      if (testid === 'recipient-button') {
        var view = engine.view();
        if (view.name === 'conversation' && view.conversationId === 'group') {
          blurActiveInput();
          engine.openPanel();
        }
        return;
      }
      if (testid === 'load-earlier') {
        var list = state.listEl;
        if (list) state.scrollAnchor = { convId: state.convId, prevH: list.scrollHeight, prevTop: list.scrollTop };
        engine.loadEarlier();
        state.scrollAnchor = null;
        return;
      }
      if (testid === 'new-message-entry') { engine.jumpToLatest(); return; }
      if (testid === 'panel-cancel') { engine.cancelPanel(); return; }
      if (testid === 'panel-done') { if (!el.disabled) engine.confirmPanel(); return; }
      if (testid.indexOf('panel-person-') === 0) {
        state.pendingFocusTestId = testid;
        togglePerson(el.getAttribute('data-member-id'));
        return;
      }
      if (testid.indexOf('panel-mode-') === 0) {
        state.pendingFocusTestId = testid;
        engine.setPanelMode(testid.slice('panel-mode-'.length));
        return;
      }
      if (testid.indexOf('panel-host-') === 0) {
        state.pendingFocusTestId = testid;
        engine.setPanelHost(el.getAttribute('data-host-id'));
        return;
      }
    }

    function handleInput(event) {
      var el = event.target;
      if (!el || el.getAttribute('data-testid') !== 'composer-input') return;
      var view = engine.view();
      if (view.name !== 'conversation') return;
      state.inputGuard = true;
      engine.setDraft(view.conversationId, el.value);
      state.inputGuard = false;
      refreshComposerOnly();
    }

    function handleKeydown(event) {
      var el = event.target;
      if (!el || !el.getAttribute) return;
      var testid = el.getAttribute('data-testid');
      if (testid === 'composer-input') {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          engine.send();
        }
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        if (testid === 'group-entry') { event.preventDefault(); engine.openConversation('group'); }
        else if (testid === 'private-card') { event.preventDefault(); engine.openConversation(el.getAttribute('data-member-id')); }
      }
    }

    function handleScroll(event) {
      var target = event.target;
      if (!target || !target.classList) return;
      if (target.classList.contains('home-scroll')) {
        state.homeScrollTop = target.scrollTop;
        return;
      }
      if (target.classList.contains('message-list')) {
        var view = engine.view();
        if (view.name !== 'conversation') return;
        if (target !== state.listEl) return;
        var nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight <= 24;
        engine.setAtBottom(nearBottom, { silent: true });
        if (nearBottom) {
          removeJumpDom();
          state.prevListScrollTop = target.scrollTop;
        }
        if (!nearBottom && target.scrollTop <= 2 && engine.hasEarlier() && !state.scrollAnchor) {
          state.scrollAnchor = { convId: view.conversationId, prevH: target.scrollHeight, prevTop: target.scrollTop };
          engine.loadEarlier();
          state.scrollAnchor = null;
        }
      }
    }

    screen.addEventListener('click', handleClick);
    screen.addEventListener('input', handleInput);
    screen.addEventListener('keydown', handleKeydown);
    screen.addEventListener('scroll', handleScroll, true);

    state.unsub = engine.subscribe(function () {
      if (state.inputGuard) return;
      update();
    });

    update();

    if (options.syncOnMount !== false) {
      try {
        var syncPromise = engine.sync();
        if (syncPromise && typeof syncPromise.catch === 'function') syncPromise.catch(function () {});
      } catch (e) { /* 同步失败由引擎状态呈现 */ }
    }

    function unmount() {
      if (state.destroyed) return;
      state.destroyed = true;
      if (state.unsub) state.unsub();
      screen.removeEventListener('click', handleClick);
      screen.removeEventListener('input', handleInput);
      screen.removeEventListener('keydown', handleKeydown);
      screen.removeEventListener('scroll', handleScroll, true);
      rootEl.innerHTML = '';
    }

    function setKeyboardInset(px) {
      var value = Number(px);
      if (!isFinite(value) || value < 0) value = 0;
      state.keyboardInset = value;
      shell.style.setProperty('--keyboard-inset', value + 'px');
      shell.classList.toggle('keyboard-open', value > 0);
      if (state.viewType === 'conversation' && state.listEl) {
        var snap = engine.conversation(state.convId);
        if (snap && snap.atBottom) state.listEl.scrollTop = state.listEl.scrollHeight;
      }
    }

    function setTextScale(scale) {
      var value = Number(scale);
      if (!isFinite(value) || value <= 0) value = 1;
      state.textScale = value;
      shell.style.setProperty('--ts', String(value));
    }

    var app = {
      engine: engine,
      unmount: unmount,
      setKeyboardInset: setKeyboardInset,
      setTextScale: setTextScale
    };
    root.__iphoneApp = app;
    return app;
  }

  /* ───────────────────────── 演示数据与模拟服务 ───────────────────────── */

  function createDemoSeed() {
    var now = Date.now();
    function ago(min) { return now - min * 60000; }
    return {
      history: {
        group: [
          { id: 'demo-g1', role: 'assistant', memberId: 'mingyue', text: '周日我们去哪儿玩？', ts: ago(16) },
          { id: 'demo-g2', role: 'assistant', memberId: 'moli', text: '京都吧，清水寺附近的街景很美。', ts: ago(13) },
          { id: 'demo-g3', role: 'user', text: '好呀，那几点出发？', ts: ago(9), targets: ORDER.slice(), recipientNames: ORDER.map(function (id) { return NAME[id]; }) },
          { id: 'demo-g4', role: 'assistant', memberId: 'xiaolin', text: '我订了周六早上的新干线，记得带伞。', ts: ago(6) },
          { id: 'demo-g5', role: 'assistant', memberId: 'lingshuang', text: '八点出发，路线我来列。', ts: ago(2) }
        ],
        moli: [
          { id: 'demo-m1', role: 'user', text: '周末去京都吧？', ts: ago(46) },
          {
            id: 'demo-m2', role: 'assistant', memberId: 'moli', text: '', ts: ago(38),
            media: [{ kind: 'image', key: 'kyoto', name: 'kyoto-street.svg', src: './assets/kyoto-street.svg', caption: '京都 · 清水寺附近的街景' }]
          },
          { id: 'demo-m3', role: 'assistant', memberId: 'moli', text: '八点到，街上还没什么人。', ts: ago(27) }
        ],
        xiaolin: [
          { id: 'demo-x1', role: 'user', text: '新干线订好了吗？', ts: ago(53) },
          { id: 'demo-x2', role: 'assistant', memberId: 'xiaolin', text: '', ts: ago(48), media: [{ kind: 'image', key: 'ticket', name: 'shinkansen.webp' }] }
        ],
        lingshuang: [
          { id: 'demo-l1', role: 'assistant', memberId: 'lingshuang', text: '订好车票了，记得带伞。', ts: ago(72) }
        ],
        takagi: [
          { id: 'demo-t1', role: 'assistant', memberId: 'takagi', text: '我找到了两条散步路线，晚上发你。', ts: ago(96) }
        ],
        mingyue: [
          { id: 'demo-y1', role: 'assistant', memberId: 'mingyue', text: '想吃那家店的抹茶冰！', ts: ago(42) }
        ]
      },
      unread: { group: 2, moli: 1 }
    };
  }

  var DEMO_LINES = {
    takagi: '我查了两条散步路线，傍晚沿鸭川走很舒服。',
    moli: '清水寺早上人少，锦市场中午可以边逛边吃。',
    xiaolin: '车票和伞我都准备好了，随时可以出发。',
    lingshuang: '路线这样排：上午清水寺，中午锦市场，下午伏见稻荷。',
    mingyue: '那家抹茶冰就在祇园附近，逛完顺路去吃！'
  };

  function demoReplyFor(req) {
    if (req.stage === 'plan') return '分工：墨璃查天气和穿搭，溟月查路线和美食，其他人随时补位。';
    if (req.stage === 'review') return '评审结论：综合大家的意见，周六去京都最合适，记得带伞。';
    if (req.stage === 'summary') return '汇总：周六八点出发去京都，上午清水寺，下午伏见稻荷，晚上鸭川散步。';
    var line = DEMO_LINES[req.memberId] || '好呀，我没问题。';
    if (req.stage === 'execute') {
      var planHint = req.context && req.context.plan ? '按分工完成：' : '';
      return planHint + line;
    }
    if (/几点|出发/.test(req.prompt || req.text || '')) return line + ' 八点出发刚好。';
    if (/吃|午饭|中午/.test(req.prompt || req.text || '')) return '中午去锦市场吧，' + line;
    return line;
  }

  // 演示用模拟服务：同一成员严格串行（模拟服务端队列），并偶尔在溟月的回复中途断线，
  // 供「查找剩余回复」原位补齐；输入含「断线」「中断」时也会触发中断演示。
  function createDemoService() {
    var attached = null;
    var queues = {};
    var counters = {};
    var records = {};

    function startJob(memberId) {
      var q = queues[memberId];
      if (!q || !q.length) return;
      var job = q[0];
      var req = job.req;
      var full = job.full;
      var rec = records[req.id];
      var total = job.interrupt ? 6 : 10;
      var denom = job.interrupt ? 6 : total;
      var step = 0;
      setTimeout(function () {
        if (!attached) return;
        var timer = setInterval(function () {
          if (!attached) { clearInterval(timer); return; }
          step += 1;
          if (job.interrupt && step === 3) {
            clearInterval(timer);
            if (rec) { rec.interrupted = true; rec.received = full.slice(0, Math.max(1, Math.ceil(full.length * 2 / denom))); }
            attached.receive({ type: 'error', requestId: req.id, code: 'stream_error' });
            finishJob(memberId);
            return;
          }
          var text = full.slice(0, Math.max(1, Math.ceil(full.length * Math.min(step, total) / denom)));
          if (rec) rec.received = text;
          attached.receive({ type: 'chunk', requestId: req.id, text: text });
          if (step >= total) {
            clearInterval(timer);
            if (rec) { rec.done = true; rec.received = full; }
            attached.receive({ type: 'done', requestId: req.id, text: full });
            finishJob(memberId);
          }
        }, 140);
      }, 320 + Math.floor(Math.random() * 280));
    }

    function finishJob(memberId) {
      var q = queues[memberId];
      if (!q) return;
      q.shift();
      if (q.length) startJob(memberId);
    }

    return {
      attach: function (engine) { attached = engine; },
      send: function (req) {
        var full = demoReplyFor(req);
        counters[req.memberId] = (counters[req.memberId] || 0) + 1;
        var wantsInterrupt = /断线|中断|故意/.test(req.text || '');
        var interrupt = wantsInterrupt || (req.memberId === 'mingyue' && counters[req.memberId] % 2 === 1);
        records[req.id] = { full: full, interrupted: false, done: false, received: '' };
        if (!queues[req.memberId]) queues[req.memberId] = [];
        queues[req.memberId].push({ req: req, full: full, interrupt: !!interrupt });
        if (queues[req.memberId].length === 1) startJob(req.memberId);
      },
      lookup: function (query) {
        setTimeout(function () {
          if (!attached) return;
          var rec = records[query.requestId];
          if (rec && rec.interrupted) {
            rec.interrupted = false;
            rec.done = true;
            attached.receive({ type: 'lookupResult', lookupId: query.id, status: 'found', text: rec.full });
          } else {
            attached.receive({ type: 'lookupResult', lookupId: query.id, status: 'not_found' });
          }
        }, 620);
      },
      sync: function () { return Promise.resolve({ ok: true }); }
    };
  }

  var realClock = {
    now: function () { return Date.now(); },
    setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
    clearTimeout: function (id) { clearTimeout(id); }
  };

  root.IphoneApp = { mount: mount, DEMO_AVATARS: DEMO_AVATARS };

  if (typeof document !== 'undefined' && !root.SAKURA_REAL && !/[?&]test=1(?:&|$)/.test(root.location.search || '')) {
    document.addEventListener('DOMContentLoaded', function () {
      var appEl = document.getElementById('app');
      if (!appEl) return;
      var demoService = createDemoService();
      var app = mount({
        root: appEl,
        seed: createDemoSeed(),
        service: demoService,
        clock: realClock,
        avatars: DEMO_AVATARS
      });
      demoService.attach(app.engine);
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
