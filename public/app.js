const $ = id => document.getElementById(id);
const SISTERS = [
  { id: 'takagi', name: 'Takagi', desc: '银白发姐姐', av: 'av-takagi', initial: 'T', img: '/avatars/takagi.jpg' },
  { id: 'moli', name: '墨璃', desc: '墨色长发 · 琥珀眼', av: 'av-moli', initial: '璃', img: '/avatars/moli.jpg' },
  { id: 'xiaolin', name: '小凛', desc: '深蓝中发 · 黄蝴蝶结', av: 'av-xiaolin', initial: '凛', img: '/avatars/xiaolin.jpg' },
];
let accounts = {};
// Instant-render cache: session lists + histories + group chat in localStorage.
// Render cached first, refresh in background; never blank on switch.
const chatCache = SistersCache.createCache(window.localStorage);
let view = chatCache.getView() || 'takagi'; // sister id or 'group'
let currentSession = { ...chatCache.getCurrent() }; // sisterId -> sessionId
let sessionsCache = {};
for (const s of SISTERS) {
  const cached = chatCache.getSessions(s.id);
  if (cached) sessionsCache[s.id] = cached;
}
let renderSeq = 0; // guards async renders against fast view switching
let busy = false;
let sharedData = { notes: [], skills: [] };
let attachedNoteIds = new Set(JSON.parse(localStorage.getItem('sisters-attached-notes') || '[]'));
let sentSkillKeys = new Set(JSON.parse(localStorage.getItem('sisters-sent-skills') || '[]'));
let pendingAttachments = []; // {localId,id,name,mime,size,kind,url,progress,error}
// Send is enabled with text OR any ready attachment (image-only counts);
// disabled while busy or while an attachment is still uploading.
function canSend(text, atts, isBusy) {
  if (isBusy) return false;
  if ((atts || []).some(x => !x.id && !x.error)) return false;
  return !!(String(text || '').trim() || (atts || []).some(x => x.id && !x.error));
}
function updateSendState() {
  const btn = document.getElementById('send-btn');
  if (!btn) return;
  const text = document.getElementById('composer')?.value || '';
  // Fully disabled only when there is nothing at all / busy. While an
  // attachment uploads or failed, keep it tappable (dimmed) so tapping
  // explains why instead of silently doing nothing.
  btn.disabled = busy || (!text.trim() && !pendingAttachments.length);
  btn.classList.toggle('not-ready', !canSend(text, pendingAttachments, busy));
}
let unread = { takagi: 0, moli: 0, xiaolin: 0, group: 0 };
let approvalCounts = {};
let lastGroupReplies = {};
let ttsOn = localStorage.getItem('sisters-tts') === '1';
let groupMode = localStorage.getItem('sisters-group-mode') ||
  (localStorage.getItem('sisters-relay') === '1' ? 'relay' : 'parallel');
let groupLead = localStorage.getItem('sisters-group-lead') || 'takagi';
let relayOn = groupMode === 'relay'; // legacy flag kept in sync
const GROUP_MODE_LABEL = { parallel: '并行：三位姐姐同时回', relay: '接力：依次回复，能互相接话',
  review: '评审流：两位先答，主持评审汇总', commander: '指挥官：主持拆解指挥，另两位执行后汇总' };
let notifyState = { enabled: false, hasKey: false, keySource: null };
let deferredInstallPrompt = null;
const MAX_UPLOAD_MB = 100;

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Only the site session check may kick back to login. Per-account Muse
    // auth failures (expired/not-imported cookie) must stay in the app.
    if (res.status === 401 && path === '/api/state') showLogin();
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status; err.code = data.code;
    throw err;
  }
  return data;
}
function showLogin() { $('login').classList.remove('hidden'); $('app').classList.add('hidden'); }
function showApp() { $('login').classList.add('hidden'); $('app').classList.remove('hidden'); }

$('login-btn').onclick = login;
$('login-password').addEventListener('keydown', e => {
  if (e.key === 'Enter') login();
  if (e.getModifierState) $('caps-hint').classList.toggle('hidden', !e.getModifierState('CapsLock'));
});
$('login-password').addEventListener('keyup', e => {
  if (e.getModifierState) $('caps-hint').classList.toggle('hidden', !e.getModifierState('CapsLock'));
});
$('login-eye').onclick = () => {
  const input = $('login-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('login-eye').querySelector('.eye-open').classList.toggle('hidden', show);
  $('login-eye').querySelector('.eye-closed').classList.toggle('hidden', !show);
  input.focus();
};
async function login() {
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('login-password').value }) });
    $('login-error').textContent = '';
    await boot();
  } catch (e) {
    $('login-error').textContent = e.message;
    const card = $('login-card');
    card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake');
  }
}

async function boot() {
  const deepSister = new URLSearchParams(location.search).get('sister');
  if (deepSister && SISTERS.some(s => s.id === deepSister)) view = deepSister;
  if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  const state = await api('/api/state');
  accounts = Object.fromEntries(state.accounts.map(a => [a.id, a]));
  if (state.notify) notifyState = state.notify;
  showApp(); renderRail(); selectView(view);
  startPresence();
  loadShared(); pollApprovals(); updateTtsBtn();
  if (!window.__approvalTimer) window.__approvalTimer = setInterval(pollApprovals, 20000);
  warmUpAll(); // preload every sister so switching is instant
  if (!window.__warmTimer) window.__warmTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && !busy) warmUpAll();
  }, 60000);
  // refresh quota/status in background for accounts with cookie
  for (const s of SISTERS) if (accounts[s.id]?.hasCookie)
    api(`/api/accounts/${s.id}/validate`, { method: 'POST', body: '{}' })
      .then(a => { accounts[s.id] = { ...accounts[s.id], ...a }; renderRail(); renderSide(); }).catch(() => {});
}

function renderRail() {
  $('rail-sisters').innerHTML = SISTERS.map(s => {
    const a = accounts[s.id] || {};
    const badge = (unread[s.id] || 0) + (approvalCounts[s.id] || 0);
    const dot = badge ? `<span class="badge">${badge > 9 ? '9+' : badge}</span>`
      : (a.hasCookie && a.status !== 'ok' ? '<span class="dot"></span>' : '');
    return `<button class="rail-btn ${view === s.id ? 'active' : ''}" data-sister="${s.id}" title="${s.name}">
      ${avatarHtml(s, dot)}<span class="rail-label">${s.name}</span></button>`;
  }).join('');
  document.querySelectorAll('[data-sister]').forEach(b => b.onclick = () => selectView(b.dataset.sister));
  $('rail-group').classList.toggle('active', view === 'group');
  renderTabbar();
}

// Mobile bottom tab bar mirrors the rail (same badges / active state).
function renderTabbar() {
  const el = $('tab-sisters');
  if (!el) return;
  el.innerHTML = SISTERS.map(s => {
    const a = accounts[s.id] || {};
    const badge = (unread[s.id] || 0) + (approvalCounts[s.id] || 0);
    const dot = badge ? `<span class="badge">${badge > 9 ? '9+' : badge}</span>`
      : (a.hasCookie && a.status !== 'ok' ? '<span class="dot"></span>' : '');
    return `<button class="tab-btn ${view === s.id ? 'active' : ''}" data-tab-sister="${s.id}" title="${s.name}">
      <span class="tab-av-wrap">${avatarHtml(s, dot)}</span><span class="tab-label">${s.name}</span></button>`;
  }).join('');
  el.querySelectorAll('[data-tab-sister]').forEach(b => b.onclick = () => { closeOverlays(); selectView(b.dataset.tabSister); });
  $('tab-group').classList.toggle('active', view === 'group');
  const gBadge = unread.group || 0;
  $('tab-group-badge').innerHTML = gBadge ? `<span class="badge">${gBadge > 9 ? '9+' : gBadge}</span>` : '';
}
const isMobile = () => window.matchMedia('(max-width:768px)').matches;
function closeOverlays() {
  document.body.classList.remove('drawer-open', 'more-open');
  $('tab-more')?.setAttribute('aria-expanded', 'false');
}

function sister(id) { return SISTERS.find(s => s.id === id); }
function avatarHtml(s, extra = '') {
  // Current Muse avatar via authenticated endpoint; static image as fallback.
  const v = accounts[s.id]?.avatarVersion;
  const src = `/api/accounts/${s.id}/avatar${v ? '?v=' + v : ''}`;
  // Full-body Muse avatar: zoom background to face/upper body in the circle.
  return `<span class="avatar ${s.av}">${s.initial}<span class="avatar-img avatar-face" role="img" aria-label="${s.name}" style="background-image:url('${src}')"></span>${extra}</span>`;
}
function groupAvatarHtml(extra = '') {
  return `<span class="avatar av-group">群<img class="avatar-img" src="/avatars/group.jpg" alt="小筑群聊" loading="lazy" onerror="this.remove()">${extra}</span>`;
}


async function selectView(v) {
  view = v; unread[v] = 0; chatCache.setView(v);
  const seq = ++renderSeq;
  renderRail(); renderSide();
  $('distill-btn').classList.toggle('hidden', v !== 'group');
  $('group-mode-wrap').classList.toggle('hidden', v !== 'group');
  updateGroupModeUi();
  restoreDraft(v);
  renderApprovals();
  if (v === 'group') {
    $('main-title').textContent = '小筑群聊';
    $('main-subtitle').textContent = GROUP_MODE_LABEL[groupMode] + ' · 输入 @ 可点名';
    $('composer').placeholder = isMobile() ? '跟姐妹们说点什么…（@点名）' : '跟 Takagi、墨璃、小凛说点什么…（@点名只让她回，@所有人一起回）';
    const cachedGroup = chatCache.getGroup();
    lastGroupReplies = {};
    for (const m of cachedGroup) if (m.who && m.who !== 'me') lastGroupReplies[m.who] = m.text;
    $('messages').innerHTML = '';
    if (cachedGroup.length) {
      for (const m of cachedGroup)
        addMsg(m.who === 'me' ? 'me' : m.who, m.text, { media: m.media, ts: m.ts, sisterId: m.who });
      scrollBottom();
    } else {
      addSys('群聊模式：' + GROUP_MODE_LABEL[groupMode] + '。右上角可切换并行/接力/评审流/指挥官');
    }
    return;
  }
  const s = sister(v), a = accounts[v] || {};
  $('main-title').textContent = s.name;
  $('main-subtitle').textContent = a.hasCookie ? (a.status === 'ok' ? '已连接' : '状态：' + statusText(a)) : '尚未导入 Cookie，去设置里导入';
  $('composer').placeholder = isMobile() ? `给 ${s.name} 发消息…` : `给 ${s.name} 发消息…（Enter 发送，Shift+Enter 换行）`;
  // Instant render from cache (if any) — no blank/loading flash on switch.
  const cachedHistory = currentSession[v] ? chatCache.getHistory(v, currentSession[v]) : null;
  if (cachedHistory && cachedHistory.length) renderHistoryMessages(v, cachedHistory);
  else $('messages').innerHTML = '';
  if (!a.hasCookie) {
    if (!cachedHistory?.length)
      addSys(`还没有导入 ${s.name} 的 Cookie：先在浏览器里登录她的 muse.ai 账号，再用一键导入扩展选「${s.name}」导入，或点左下角「设置」手动导入`);
    return;
  }
  if (a.status === 'expired')
    toast(`${s.name} 的登录已过期，显示的是缓存记录；重新导入 Cookie 即可恢复`);
  // Background refresh: sessions first (may pick a session), then history.
  await loadSessions(v, seq);
  if (seq !== renderSeq || view !== v) return;
  if (currentSession[v]) await loadHistory(v, seq);
  else if (!cachedHistory?.length) addSys(`选一个对话，或者点「新对话」跟 ${s.name} 聊`);
}

function renderHistoryMessages(id, messages, { preserveScroll = false } = {}) {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const prevTop = box.scrollTop;
  box.innerHTML = '';
  if (!messages.length) { addSys('这个对话还没有消息'); return; }
  for (const m of messages)
    addMsg(m.role === 'user' ? 'me' : id, m.text, { media: m.media, ts: m.ts, sisterId: id });
  if (preserveScroll && !nearBottom) box.scrollTop = prevTop;
  else scrollBottom();
}

function activityLabel(code) {
  if (!code || code === 'replied' || code === 'timeout' || code === 'error') return null;
  if (code === 'thinking' || code.includes('respond')) return '思考中…';
  if (code.includes('tool')) return '正在用工具干活…';
  if (code.includes('subagent') || code.includes('wait')) return '等小助手忙完…';
  if (code.includes('approv') || code.includes('permission')) return '等老公确认授权…';
  if (code.includes('search') || code.includes('browse')) return '正在查资料…';
  return '忙碌中…';
}
function statusText(a) {
  return { ok: '正常', expired: '登录已过期', error: '连接异常', unknown: '未验证', 'no-cookie': '未导入' }[a.status] || a.status;
}

function renderSide() {
  const id = view === 'group' ? 'takagi' : view;
  const s = sister(id), a = accounts[id] || {};
  $('side-name').textContent = view === 'group' ? '小筑群聊' : s.name;
  $('side-avatar').innerHTML = view === 'group' ? groupAvatarHtml() : avatarHtml(s);
  $('main-avatar').innerHTML = view === 'group' ? groupAvatarHtml() : avatarHtml(s);
  $('side-desc').textContent = view === 'group' ? '群聊 · 一键群发' : s.desc;
  $('side-status').className = 'status-dot ' + (a.status || '');
  const q = a.quota;
  $('quota-label').textContent = q?.planLabel || '额度';
  $('quota-value').textContent = q?.value || '—';
  $('quota-fill').style.width = (q?.usedPercent != null ? 100 - q.usedPercent : 0) + '%';
  $('quota-sub').textContent = q?.subtext || (!a.hasCookie ? '导入 Cookie 后显示'
    : a.checkedAt ? '额度暂未取到，稍后刷新重试' : '额度获取中…');
  renderSessionList();
}

function renderSessionList() {
  const list = $('session-list');
  if (view === 'group') {
    list.innerHTML = SISTERS.map(s => {
      const a = accounts[s.id] || {};
      return `<div class="session-item session-sister">${avatarHtml(s)}<span>${s.name} · ${a.hasCookie ? statusText(a) : '未导入'}</span></div>`;
    }).join('');
    return;
  }
  const sessions = sessionsCache[view];
  if (!sessions) { list.innerHTML = '<div class="session-empty">加载中…</div>'; return; }
  if (!sessions.length) { list.innerHTML = '<div class="session-empty">暂无对话，点「新对话」开始</div>'; return; }
  list.innerHTML = sessions.map(s =>
    `<button class="session-item ${currentSession[view] === s.id ? 'active' : ''}" data-session="${s.id}">${escapeHtml(s.title)}</button>`).join('');
  list.querySelectorAll('[data-session]').forEach(b => b.onclick = async () => {
    closeOverlays();
    currentSession[view] = b.dataset.session;
    chatCache.setCurrent(view, b.dataset.session);
    renderSessionList();
    const cached = chatCache.getHistory(view, b.dataset.session);
    if (cached && cached.length) renderHistoryMessages(view, cached);
    await loadHistory(view, ++renderSeq);
  });
}

async function loadSessions(id, seq, { quiet = false } = {}) {
  try {
    const { sessions } = await api(`/api/accounts/${id}/sessions`);
    sessionsCache[id] = sessions;
    chatCache.setSessions(id, sessions);
    if (!currentSession[id] && sessions.length) {
      currentSession[id] = sessions[0].id;
      chatCache.setCurrent(id, sessions[0].id);
    }
  } catch (e) {
    // Keep cached list on failure (expired cookie etc.) — never wipe.
    if (!sessionsCache[id]) sessionsCache[id] = [];
    if (e.code === 'account_auth') {
      accounts[id] = { ...accounts[id], status: 'expired' };
      renderRail();
      if (!quiet) toast(`${sister(id).name} 的登录已过期，显示缓存记录；重新登录后用扩展重新导入即可（不要退出账号）`);
    } else if (!quiet && (seq === undefined || seq === renderSeq)) {
      toast('刷新对话列表失败，先看缓存：' + e.message);
    }
  }
  if (view === id) renderSessionList();
}

async function loadHistory(id, seq, { quiet = false } = {}) {
  const sessionId = currentSession[id];
  if (!sessionId) return;
  const cached = chatCache.getHistory(id, sessionId);
  const hadCache = !!(cached && cached.length);
  if (!hadCache && view === id)
    $('messages').innerHTML = '<div class="sys">加载历史记录…</div>';
  try {
    const { messages } = await api(`/api/accounts/${id}/history?session_id=${encodeURIComponent(sessionId)}`);
    const changed = !hadCache || chatCache.signature(messages) !== chatCache.signature(cached);
    chatCache.setHistory(id, sessionId, messages);
    if (changed && view !== id && hadCache) { unread[id] = (unread[id] || 0) + 1; renderRail(); }
    if (view !== id || currentSession[id] !== sessionId) return;
    if (seq !== undefined && seq !== renderSeq) return;
    // Only re-render if the fresh history actually differs from what's shown.
    if (changed) renderHistoryMessages(id, messages, { preserveScroll: hadCache });
  } catch (e) {
    if (view !== id || currentSession[id] !== sessionId) return;
    if (hadCache) {
      if (!quiet) toast(e.code === 'account_auth'
        ? `${sister(id).name} 登录已过期，显示缓存记录；重新导入 Cookie 即可`
        : '刷新历史失败，先看缓存：' + e.message);
    } else if (!quiet) {
      $('messages').innerHTML = '';
      addSys('拉取历史失败：' + e.message);
    }
  }
}

let warming = false;
async function warmUpAll() {
  if (warming) return;
  warming = true;
  $('sync-indicator')?.classList.remove('hidden');
  try {
    for (const s of SISTERS) {
      if (!accounts[s.id]?.hasCookie) continue;
      await loadSessions(s.id, undefined, { quiet: true });
      if (currentSession[s.id]) await loadHistory(s.id, undefined, { quiet: true });
    }
  } finally {
    warming = false;
    $('sync-indicator')?.classList.add('hidden');
  }
}

$('new-chat').onclick = async () => {
  if (view === 'group') return;
  try {
    const { sessionId } = await api(`/api/accounts/${view}/new-session`, { method: 'POST', body: '{}' });
    currentSession[view] = sessionId;
    chatCache.setCurrent(view, sessionId);
    sessionsCache[view] = [{ id: sessionId, title: '新对话' }, ...(sessionsCache[view] || [])];
    chatCache.setSessions(view, sessionsCache[view]);
    chatCache.setHistory(view, sessionId, []);
    renderSessionList();
    closeOverlays();
    $('messages').innerHTML = '';
    addSys('新对话已创建');
  } catch (e) { addSys('创建失败：' + e.message); }
};

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function addSys(text) {
  const d = document.createElement('div'); d.className = 'sys'; d.textContent = text;
  $('messages').appendChild(d); scrollBottom(); return d;
}
function fmtTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') +
    String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function setBubble(bubble, text) {
  bubble.dataset.raw = text || '';
  bubble.innerHTML = text ? SistersMarkdown.renderMarkdown(text) : '';
  bubble.querySelectorAll('.copy-code').forEach(btn => btn.onclick = () => {
    navigator.clipboard?.writeText(btn.closest('.code-block').querySelector('code').textContent);
    toast('代码已复制');
  });
  bubble.querySelectorAll('img.md-img').forEach(img => img.onclick = () => openLightbox(img.src));
}
const STAGE_LABEL = { plan: ' · 拆解指挥', work: ' · 执行', review: ' · 评审汇总', summary: ' · 汇总' };
function addMsg(who, text, opts = {}) {
  const wrap = document.createElement('div');
  const name = who === 'me' ? '老公' : sister(who).name;
  const suffix = STAGE_LABEL[opts.stage] || '';
  if (who === 'me') {
    wrap.className = 'msg me';
    wrap.innerHTML = `<div class="msg-body"><div class="msg-name">${name} <span class="msg-time">${fmtTime(opts.ts)}</span></div><div class="bubble"></div><div class="media-area"></div>
      <div class="msg-actions"><button class="mini-btn act-quote">引用</button></div></div>`;
  } else {
    const s = sister(who);
    wrap.className = 'msg';
    wrap.innerHTML = `${avatarHtml(s)}<div class="msg-body"><div class="msg-name">${s.name}${suffix} <span class="msg-time">${fmtTime(opts.ts)}</span></div><div class="bubble"></div><div class="media-area"></div>
      <div class="msg-actions"><button class="mini-btn act-copy">复制</button><button class="mini-btn act-tts">朗读</button><button class="mini-btn act-fav">☆ 收藏</button><button class="mini-btn act-quote">引用</button></div></div>`;
  }
  const bubble = wrap.querySelector('.bubble');
  setBubble(bubble, text);
  if (!text) bubble.classList.add('hidden');
  const area = wrap.querySelector('.media-area');
  for (const m of opts.media || []) area.appendChild(renderMedia(m, opts.sisterId || who));
  wrap.querySelector('.act-copy')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '')); toast('已复制');
  });
  wrap.querySelector('.act-tts')?.addEventListener('click', () => speak(bubble.dataset.raw || ''));
  wrap.querySelector('.act-fav')?.addEventListener('click', async e => {
    const text = SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '').trim();
    if (!text) { toast('这条还没有内容'); return; }
    try {
      await api('/api/favorites', { method: 'POST', body: JSON.stringify({
        sisterId: who, name, text, sessionId: currentSession[who] || null }) });
      e.target.textContent = '★ 已收藏'; toast('收藏好啦，在「更多 → 收藏消息」里看');
    } catch (err) { toast('收藏失败：' + err.message); }
  });
  wrap.querySelector('.act-quote')?.addEventListener('click', () => {
    const text = SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '').trim();
    if (!text) return;
    const quoted = text.split('\n').slice(0, 6).map(l => '> ' + l).join('\n');
    const box = $('composer');
    box.value = quoted + '\n\n' + box.value;
    autoGrow(); saveDraft(); updateSendState(); box.focus();
  });
  $('messages').appendChild(wrap); scrollBottom();
  bubble._mediaArea = area; bubble._wrap = wrap;
  return bubble;
}
function appendMedia(bubble, mediaItem, sisterId) {
  if (!bubble?._mediaArea) return;
  bubble._mediaArea.appendChild(renderMedia(mediaItem, sisterId));
  scrollBottom();
}
function scrollBottom() { const m = $('messages'); m.scrollTop = m.scrollHeight; }

async function sse(path, body, handlers) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'HTTP ' + res.status); }
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
      const ev = /event: (.+)/.exec(chunk)?.[1];
      const data = /data: (.+)/s.exec(chunk)?.[1];
      if (ev && data) handlers[ev]?.(JSON.parse(data));
    }
  }
}

async function send() {
  const text = $('composer').value.trim();
  const atts = pendingAttachments.filter(a => a.id && !a.error);
  if (busy) return;
  if (pendingAttachments.some(a => !a.id && !a.error)) { toast('附件还在上传，等它变成「已就绪」再发送'); return; }
  if (!text && !atts.length) {
    if (pendingAttachments.some(a => a.error)) toast('附件上传失败，点 ✕ 删掉后重新选择');
    return;
  }
  busy = true; updateSendState();
  $('composer').value = ''; autoGrow(); clearDraft(view);
  const attIds = atts.map(a => a.id);
  const localMedia = atts.map(a => ({ kind: a.kind, mime: a.mime, name: a.name, source: { type: 'local', url: a.url } }));
  pendingAttachments = []; renderAttachTray();
  addMsg('me', text, { media: localMedia });
  const sharedPayload = { noteIds: [...attachedNoteIds], sentSkillKeys: [...sentSkillKeys] };
  const sentView = view, sentSession = currentSession[view];
  try {
    if (view === 'group') {
      const bubbles = {}; lastGroupReplies = {};
      const groupMedia = {};
      const mention = SistersMention.parseMentions(text);
      if (mention.targets)
        addSys(`点名 ${mention.mentioned.join('、')}：这条只发给${mention.targets.length > 1 ? '她们' : '她'}`);
      chatCache.appendGroup([{ who: 'me', text, ts: Date.now() }]);
      const bubbleFor = d => {
        const key = d.id + ':' + (d.stage || '');
        bubbles[key] ??= addMsg(d.id, '', { stage: d.stage });
        return bubbles[key];
      };
      await sse('/api/group', { text, sessionIds: currentSession, attachmentIds: attIds,
        mode: groupMode, leadId: groupLead, relay: groupMode === 'relay',
        targets: mention.targets, roundId: crypto.randomUUID(), ...sharedPayload }, {
        phase: d => addSys(d.text),
        status: d => {
          const b = bubbleFor(d);
          b.classList.remove('hidden');
          const label = activityLabel(d.state);
          if (label && !b.dataset.hasText) { b.classList.add('thinking'); setBubble(b, label); }
          else if (!label) b.classList.remove('thinking');
          scrollBottom();
        },
        delta: d => { const b = bubbleFor(d); b.dataset.hasText = '1'; b.classList.remove('hidden', 'thinking'); setBubble(b, d.text); scrollBottom(); },
        media: d => { const b = bubbleFor(d); (groupMedia[d.id] ??= []).push(d.media); appendMedia(b, d.media, d.id); },
        approval: d => { showApprovalCard(d.id, d.approval); },
        result: d => {
          const b = bubbleFor(d);
          b.classList.remove('hidden', 'thinking');
          setBubble(b, d.error
            ? (d.code === 'REPLY_TIMEOUT' ? '（回复超时，已发送，可稍后点她的头像在历史记录中查看）' : '（' + d.error + '）')
            : d.text);
          if (!d.error) {
            lastGroupReplies[d.id] = d.text;
            chatCache.appendGroup([{ who: d.id, text: d.text, ts: Date.now(), media: groupMedia[d.id] }]);
            if (ttsOn) speak(d.text);
          }
          scrollBottom();
        },
        done: d => { mergeSentSkillKeys(d.sentSkillKeys); },
      });
      // Their own session histories changed too; refresh lists in background.
      for (const s of SISTERS) if (accounts[s.id]?.hasCookie) loadSessions(s.id);
    } else {
      const bubble = addMsg(view, '思考中…');
      let replyText = null; const replyMedia = [];
      await sse(`/api/accounts/${view}/chat`, { sessionId: currentSession[view] || null, text, attachmentIds: attIds, clientMsgId: crypto.randomUUID(), ...sharedPayload }, {
        status: d => { const label = activityLabel(d.state); if (label && !bubble.dataset.hasText) setBubble(bubble, label); },
        delta: d => { bubble.dataset.hasText = '1'; setBubble(bubble, d.text); scrollBottom(); },
        media: d => { replyMedia.push(d.media); appendMedia(bubble, d.media, view); },
        approval: d => showApprovalCard(view, d.approval),
        done: d => { replyText = d.text; setBubble(bubble, d.text); mergeSentSkillKeys({ [view]: d.sentSkillKeys }); if (ttsOn) speak(d.text); scrollBottom(); },
        error: d => { setBubble(bubble, '（发送失败：' + d.error + '）'); toast('发送失败：' + d.error); },
      });
      if (replyText != null && sentSession)
        chatCache.appendHistory(sentView, sentSession, [
          { role: 'user', text, ts: Date.now() },
          { role: 'assistant', text: replyText, ts: Date.now(), media: replyMedia },
        ]);
      loadSessions(view);
      if (sentSession) loadHistory(view); // reconcile with server copy in background
    }
  } catch (e) { addSys('发送失败：' + e.message); toast('发送失败：' + e.message); }
  busy = false; updateSendState();
  $('composer').focus();
}
function mergeSentSkillKeys(byId) {
  if (!byId) return;
  for (const keys of Object.values(byId)) for (const k of keys || []) sentSkillKeys.add(k);
  localStorage.setItem('sisters-sent-skills', JSON.stringify([...sentSkillKeys].slice(-500)));
}
$('send-btn').onclick = send;
updateSendState();
$('composer').addEventListener('keydown', e => {
  if (mentionPopupOpen()) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveMentionSelection(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
      e.preventDefault(); pickMention(mentionSel); return;
    }
    if (e.key === 'Escape') { hideMentionPopup(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
function autoGrow() {
  const t = $('composer');
  if (!t.value) { t.style.height = ''; return; } // placeholder must not inflate height on narrow screens
  t.style.height = 'auto';
  t.style.height = Math.min(120, t.scrollHeight) + 'px';
}
$('composer').addEventListener('input', () => { autoGrow(); updateMentionPopup(); saveDraft(); updateSendState(); });
$('composer').addEventListener('click', updateMentionPopup);
$('composer').addEventListener('blur', () => setTimeout(hideMentionPopup, 150));

// ---- @mention autocomplete (group chat only) ----
let mentionItems = [], mentionSel = 0, mentionStart = -1;
function mentionPopupOpen() { return !$('mention-popup').classList.contains('hidden'); }
function hideMentionPopup() { $('mention-popup').classList.add('hidden'); mentionItems = []; }
function updateMentionPopup() {
  if (view !== 'group') return hideMentionPopup();
  const t = $('composer');
  const q = SistersMention.mentionQuery(t.value, t.selectionStart);
  if (!q) return hideMentionPopup();
  mentionItems = SistersMention.mentionCandidates(q.query);
  if (!mentionItems.length) return hideMentionPopup();
  mentionStart = q.start;
  mentionSel = Math.min(mentionSel, mentionItems.length - 1);
  renderMentionPopup();
}
function renderMentionPopup() {
  const pop = $('mention-popup');
  pop.innerHTML = '<div class="mention-head">点名谁回复？（不点名 = 三位一起回）</div>' +
    mentionItems.map((item, i) => {
      const av = item.id === 'all'
        ? groupAvatarHtml() : avatarHtml(sister(item.id));
      const desc = item.id === 'all' ? '三位姐姐一起回' : sister(item.id).desc;
      return `<button type="button" class="mention-item ${i === mentionSel ? 'active' : ''}" data-mention="${i}" role="option">${av}
        <span class="grow"><span class="mention-name">@${item.name}</span>
        <span class="mention-desc">${desc}</span></span></button>`;
    }).join('');
  pop.classList.remove('hidden');
  pop.querySelectorAll('[data-mention]').forEach(b => {
    b.onmousedown = e => { e.preventDefault(); pickMention(Number(b.dataset.mention)); };
    b.onmouseenter = () => { mentionSel = Number(b.dataset.mention); renderMentionPopup(); };
  });
}
function moveMentionSelection(delta) {
  mentionSel = (mentionSel + delta + mentionItems.length) % mentionItems.length;
  renderMentionPopup();
}
function pickMention(i) {
  const item = mentionItems[i];
  if (!item) return hideMentionPopup();
  const t = $('composer');
  const caret = t.selectionStart;
  t.value = t.value.slice(0, mentionStart) + item.insert + t.value.slice(caret);
  const pos = mentionStart + item.insert.length;
  t.setSelectionRange(pos, pos);
  hideMentionPopup();
  autoGrow(); t.focus();
}

// ---- presence heartbeat (suppress Bark while tab is in front of user) ----
function startPresence() {
  const beat = () => api('/api/presence', { method: 'POST',
    body: JSON.stringify({ visible: document.visibilityState === 'visible' }) }).catch(() => {});
  beat();
  if (!window.__presenceTimer) window.__presenceTimer = setInterval(beat, 30000);
  if (!window.__presenceVis) {
    window.__presenceVis = true;
    document.addEventListener('visibilitychange', beat);
  }
}

// ---- PWA: service worker + install prompt ----
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  // A new SW taking over means a new deploy: reload once to pick up the
  // fresh shell (guarded so it can never loop; first install doesn't reload).
  const hadController = !!navigator.serviceWorker.controller;
  let swReloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    const last = Number(sessionStorage.getItem('yingli-sw-reloaded') || 0);
    if (Date.now() - last < 30000) return; // loop guard, still allows later deploys
    swReloading = true;
    sessionStorage.setItem('yingli-sw-reloaded', String(Date.now()));
    location.reload();
  });
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    } catch {}
  });
}
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

// ---- Web Push: 小筑自己的 App 通知 ----
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches ||
  navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window &&
  'Notification' in window;
function urlB64ToUint8(base64) {
  const pad = '='.repeat((4 - base64.length % 4) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function currentPushSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
async function refreshPushUi() {
  const status = $('push-status'), btn = $('push-toggle'),
    test = $('push-test'), unsub = $('push-unsubscribe');
  if (!status) return;
  const set = (text, { toggle, toggleLabel, showTest, showUnsub } = {}) => {
    status.textContent = text;
    btn.disabled = !toggle; if (toggleLabel) btn.textContent = toggleLabel;
    test.classList.toggle('hidden', !showTest);
    unsub.classList.toggle('hidden', !showUnsub);
  };
  if (isIOS() && !isStandalone()) {
    set('iPhone 要先把小筑添加到主屏幕：在 Safari 里点分享 →「添加到主屏幕」，' +
      '然后从主屏幕图标打开小筑，再来这里开启（iOS 16.4+）。', { toggleLabel: '开启 App 通知' });
    return;
  }
  if (!pushSupported()) {
    set('这个浏览器不支持 App 通知，换 Safari / Chrome 打开小筑试试。', { toggleLabel: '开启 App 通知' });
    return;
  }
  if (Notification.permission === 'denied') {
    set('通知权限被拒绝了：去系统设置里找到樱璃小筑，允许通知后再回来开启。',
      { toggleLabel: '开启 App 通知' });
    return;
  }
  const sub = await currentPushSub().catch(() => null);
  const serverOn = notifyState.webPush?.enabled !== false;
  if (sub && serverOn) {
    set(`已开启 ✅ 这台设备会收到姐妹的新消息通知（共 ${notifyState.webPush?.subscriptions || 1} 台设备）。`,
      { showTest: true, showUnsub: true, toggleLabel: '已开启' });
  } else if (sub && !serverOn) {
    set('这台设备已订阅，但服务器开关关着，点开启就能恢复。',
      { toggle: true, toggleLabel: '开启 App 通知', showUnsub: true });
  } else {
    set('还没开启。点下面按钮，允许通知后，姐妹主动发消息就会以「樱璃小筑」的名字提醒老公。',
      { toggle: true, toggleLabel: '开启 App 通知' });
  }
}
async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('没有拿到通知权限🥺'); return refreshPushUi(); }
  const reg = await navigator.serviceWorker.ready;
  let publicKey = notifyState.webPush?.publicKey;
  if (!publicKey) publicKey = (await api('/api/push/vapid-public-key')).publicKey;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: urlB64ToUint8(publicKey) });
  const r = await api('/api/push/subscribe', { method: 'POST',
    body: JSON.stringify({ subscription: sub.toJSON() }) });
  if (r.webPush) notifyState.webPush = r.webPush;
  await api('/api/notify', { method: 'POST', body: JSON.stringify({ webPushEnabled: true }) })
    .then(s => { notifyState = s; }).catch(() => {});
  toast('App 通知开启啦💕');
  refreshPushUi();
}
// Notification click deep link: SW posts {type:'yingli-navigate', url}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type !== 'yingli-navigate') return;
    const sisterId = new URL(e.data.url).searchParams.get('sister');
    if (sisterId && sister(sisterId)) selectView(sisterId);
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  });
}

$('rail-group').onclick = () => selectView('group');

// ---- mobile navigation: drawer (session list) + bottom tabs + more sheet ----
$('drawer-btn').onclick = () => {
  const open = document.body.classList.toggle('drawer-open');
  document.body.classList.remove('more-open');
  if (!open) $('tab-more')?.setAttribute('aria-expanded', 'false');
};
$('tab-group').onclick = () => { closeOverlays(); selectView('group'); };
$('tab-more').onclick = () => {
  const open = document.body.classList.toggle('more-open');
  document.body.classList.remove('drawer-open');
  $('tab-more').setAttribute('aria-expanded', String(open));
};
$('scrim').onclick = closeOverlays;
document.querySelectorAll('[data-more]').forEach(b => b.onclick = () => {
  closeOverlays();
  $(b.dataset.more)?.click(); // reuse the rail actions (broadcast/shared/tts/theme/settings)
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeOverlays(); });
// Track the visual viewport so the on-screen keyboard never covers the
// composer: shrink the app to the visible height and hide the tab bar
// while typing on a phone.
(function trackViewport() {
  const vv = window.visualViewport;
  const apply = () => {
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', h + 'px');
    // iOS pans the visual viewport (offsetTop > 0) to reveal the focused
    // composer; anchor the fixed app to it so the composer hugs the
    // keyboard instead of floating detached above it.
    document.documentElement.style.setProperty('--app-top', (vv ? vv.offsetTop : 0) + 'px');
    const kb = isMobile() && vv && vv.height < window.innerHeight * 0.78;
    const wasKb = document.body.classList.contains('kb-open');
    document.body.classList.toggle('kb-open', !!kb);
    if (kb && !wasKb) { autoGrow(); scrollBottom(); }
  };
  if (vv) { vv.addEventListener('resize', apply); vv.addEventListener('scroll', apply); }
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', () => setTimeout(apply, 60));
  apply();
})();
$('rail-theme').onclick = () => {
  document.body.classList.toggle('dark');
  localStorage.setItem('sisters-theme', document.body.classList.contains('dark') ? 'dark' : 'light');
};
if (localStorage.getItem('sisters-theme') === 'dark') document.body.classList.add('dark');

// ---- modals ----
function openModal(html) { $('modal-box').innerHTML = html; $('modal-mask').classList.remove('hidden'); }
function closeModal() { $('modal-mask').classList.add('hidden'); }
$('modal-mask').addEventListener('click', e => { if (e.target === $('modal-mask')) closeModal(); });

$('rail-broadcast').onclick = () => {
  openModal(`<h2>一键群发</h2><div class="sub">当前群聊模式：${GROUP_MODE_LABEL[groupMode]}（在群聊右上角切换）。</div><div class="bc-avatars">${SISTERS.map(s => avatarHtml(s)).join('')}</div>
    <textarea id="bc-text" rows="4" placeholder="要群发的内容…"></textarea>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="bc-send">群发给她们</button></div>`);
  $('bc-send').onclick = async () => {
    const text = $('bc-text').value.trim();
    if (!text) return;
    closeModal();
    await selectView('group');
    $('composer').value = text;
    send();
  };
};

$('rail-settings').onclick = () => {
  const rows = SISTERS.map(s => {
    const a = accounts[s.id] || {};
    return `<div class="account-row">${avatarHtml(s)}
      <div class="grow"><div class="name">${s.name}</div>
      <div class="meta">${a.hasCookie ? '状态：' + statusText(a) + (a.quota ? ' · ' + a.quota.planLabel + ' ' + a.quota.value : '') + (a.error ? '<br>' + escapeHtml(a.error) : '') : '尚未导入 Cookie'}</div></div>
      <button class="btn btn-ghost" data-import="${s.id}">${a.hasCookie ? '更新' : '导入'}</button>
      ${a.hasCookie ? `<button class="btn btn-danger" data-remove="${s.id}">移除</button>` : ''}
      </div><div class="cookie-box hidden" id="cookie-box-${s.id}">
      <textarea id="cookie-input-${s.id}" placeholder="把 ${s.name} 账号的 Cookie 粘贴到这里（只存在你自己的服务器上，加密保存）"></textarea>
      <div class="modal-actions"><button class="btn btn-primary" data-save="${s.id}">保存并验证</button></div></div>`;
  }).join('');
  openModal(`<h2>设置 · 账号</h2>
    <div class="sub">推荐用「一键导入扩展」：在浏览器里登录 muse.ai 后点一下就导入，之后每天自动刷新，不用再手动复制。手动复制也可以：F12 → Network → 任意请求 → 复制 Request Headers 里的 Cookie 整行（Firefox 要先打开「原始」开关，否则会被截断）。Cookie 只保存在这台服务器上并加密，不会发到任何聊天里。</div>
    <div class="account-row"><div class="grow"><div class="name">🌸 一键导入扩展</div>
      <div class="meta">Firefox：下载 zip 解压 → 地址栏打开 about:debugging → 此 Firefox → 临时载入附加组件 → 选解压出的 manifest.json（临时扩展在 Firefox 重启后会消失，需重新载入；想永久安装要走 Mozilla 签名/自签名，暂时先这样用）。<br>
      Chrome：下载 zip 解压 → chrome://extensions → 打开开发者模式 → 加载已解压的扩展程序 → 选解压文件夹（重启后还在）。<br>
      装好后：登录 muse.ai → 点扩展图标 → 选姐姐 → 填本站密码 → 一键导入。导入过的姐姐会在浏览器开着时每天自动刷新。</div></div>
      <a class="btn btn-primary" href="/yingli-extension.zip" download>下载扩展</a></div>
    ${rows}
    <div class="account-row"><div class="grow"><div class="name">🌸 小筑 App 通知（推荐）</div>
      <div class="meta">姐妹主动发消息时，以「樱璃小筑」的名字直接推到这台设备，点开直达小筑，不用经过 Bark。
      老公正在小筑里看时不推，自己发的消息回复也不推。<br>
      iPhone：先在 Safari 分享 →「添加到主屏幕」，从主屏幕图标打开小筑（iOS 16.4+），再点开启并允许通知。</div>
      <div class="meta" id="push-status">正在检查这台设备的通知状态…</div>
      <div class="notify-key-row">
        <button class="btn btn-primary" id="push-toggle">开启 App 通知</button>
        <button class="btn btn-ghost hidden" id="push-test">发测试</button>
        <button class="btn btn-ghost hidden" id="push-unsubscribe">关闭这台设备</button>
      </div></div></div>
    <div class="account-row"><div class="grow"><div class="name">🔔 新消息 Bark 通知（备选）</div>
      <div class="meta">姐妹主动发消息（比如心跳找老公）时，推一条 Bark 到手机，点开直达小筑。
      老公正在小筑里看时不推，自己发的消息回复也不推。${notifyState.hasKey
        ? (notifyState.keySource === 'env' ? '已自动接上服务器上现有的 Bark Key。' : '已保存 Bark Key。')
        : '还没配置 Bark Key：在 Bark App 里复制 Key 粘到下面保存。'}</div>
      <label class="check-row"><input type="checkbox" id="notify-enabled" ${notifyState.enabled ? 'checked' : ''}>
      开启新消息通知</label>
      <div class="notify-key-row">
        <input id="notify-key" class="modal-input" type="password" autocomplete="off"
          placeholder="${notifyState.hasKey ? '已配置（留空不改，填新 Key 则替换）' : '粘贴 Bark Key'}">
        <button class="btn btn-ghost" id="notify-save">保存</button>
        <button class="btn btn-ghost" id="notify-test" ${notifyState.hasKey ? '' : 'disabled'}>发测试</button>
      </div></div></div>
    <div class="account-row"><div class="grow"><div class="name">📱 安装到手机 / 电脑（PWA）</div>
      <div class="meta">iPhone：Safari 打开本站 → 分享 → 「添加到主屏幕」，之后像 App 一样全屏打开。
      Android / Chrome：菜单 → 「安装应用 / 添加到主屏幕」。装好后打开更快，离线也能看到界面。</div></div>
      <button class="btn btn-primary" id="pwa-install">安装小筑</button></div>
    <div class="account-row"><div class="grow"><div class="name">🌸 小筑功能一览</div>
      <div class="meta">已有：三姐妹单聊 / 群聊（并行·接力·评审流·指挥官）/ @点名 / 一键群发 / 全文搜索（Ctrl+K）/
      导出对话 / 记忆同步中心 / 共享笔记与技能 / 快捷指令 / 收藏 / 引用回复 / 草稿自动保存 / 定时消息 /
      姐妹状态与用量 / 文档预览（PDF·Word·Excel·PPT）/ 图片视频语音文件 / 审批卡片 / App 通知与 Bark。<br>
      路线图（想做哪个跟 Takagi 说）：语音通话式连续对话、姐妹主动来信收件箱、对话分支/重答、
      多平台账号（ChatGPT/Gemini 等）、代理池、云端加密备份、创作画布。</div></div></div>
    <div class="modal-actions"><button class="btn btn-ghost" id="logout-btn">退出登录</button>
    <button class="btn btn-primary" onclick="closeModal()">完成</button></div>`);
  document.querySelectorAll('[data-import]').forEach(b => b.onclick = () =>
    $('cookie-box-' + b.dataset.import).classList.toggle('hidden'));
  document.querySelectorAll('[data-save]').forEach(b => b.onclick = async () => {
    const id = b.dataset.save;
    b.disabled = true; b.textContent = '验证中…';
    try {
      const a = await api(`/api/accounts/${id}/cookie`, {
        method: 'POST', body: JSON.stringify({ cookie: $('cookie-input-' + id).value }),
      });
      accounts[id] = { ...accounts[id], ...a };
      // Keep cached history (same sister); it refreshes in background on view.
      loadSessions(id);
      renderRail(); renderSide();
      $('rail-settings').click();
      if (a.status !== 'ok') alert(sister(id).name + '：' + (a.error || statusText(a)));
    } catch (e) { alert(e.message); b.disabled = false; b.textContent = '保存并验证'; }
  });
  document.querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
    if (!confirm('移除 ' + sister(b.dataset.remove).name + ' 的 Cookie？')) return;
    const a = await api(`/api/accounts/${b.dataset.remove}/cookie`, { method: 'DELETE' });
    accounts[b.dataset.remove] = { ...accounts[b.dataset.remove], ...a, quota: null };
    delete sessionsCache[b.dataset.remove]; delete currentSession[b.dataset.remove];
    chatCache.clearAccount(b.dataset.remove);
    renderRail(); renderSide(); $('rail-settings').click();
  });
  $('logout-btn').onclick = async () => { await api('/api/logout', { method: 'POST', body: '{}' }); closeModal(); showLogin(); };
  $('notify-enabled').onchange = async e => {
    try {
      notifyState = await api('/api/notify', { method: 'POST',
        body: JSON.stringify({ enabled: e.target.checked }) });
      toast(notifyState.enabled ? '已开启 Bark 新消息通知' : '已关闭 Bark 通知');
    } catch (err) { toast(err.message); e.target.checked = notifyState.enabled; }
  };
  $('notify-save').onclick = async () => {
    const key = $('notify-key').value.trim();
    if (!key) { toast('先粘贴 Bark Key 再保存'); return; }
    try {
      notifyState = await api('/api/notify', { method: 'POST',
        body: JSON.stringify({ barkKey: key, enabled: true }) });
      toast('Bark Key 已保存并开启通知');
      $('rail-settings').click();
    } catch (err) { toast(err.message); }
  };
  $('notify-test').onclick = async () => {
    try { await api('/api/notify/test', { method: 'POST', body: '{}' }); toast('测试通知已发，看手机 Bark'); }
    catch (err) { toast('发送失败：' + err.message); }
  };
  refreshPushUi().catch(() => {});
  $('push-toggle').onclick = async e => {
    e.target.disabled = true;
    try { await enablePush(); }
    catch (err) { toast('开启失败：' + err.message); refreshPushUi(); }
  };
  $('push-test').onclick = async () => {
    try {
      const r = await api('/api/push/test', { method: 'POST', body: '{}' });
      if (r.webPush) notifyState.webPush = r.webPush;
      toast(r.sent ? '测试通知已发，看这台设备' : '没发出去，检查通知权限');
      refreshPushUi();
    } catch (err) { toast('发送失败：' + err.message); }
  };
  $('push-unsubscribe').onclick = async () => {
    try {
      const sub = await currentPushSub();
      if (sub) {
        await api('/api/push/unsubscribe', { method: 'POST',
          body: JSON.stringify({ endpoint: sub.endpoint }) })
          .then(r => { if (r.webPush) notifyState.webPush = r.webPush; });
        await sub.unsubscribe();
      }
      toast('这台设备的 App 通知已关闭');
      refreshPushUi();
    } catch (err) { toast('关闭失败：' + err.message); }
  };
  $('pwa-install').onclick = async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      deferredInstallPrompt = null;
      toast(choice?.outcome === 'accepted' ? '安装好啦，去主屏幕找樱璃小筑' : '没关系，随时回来装');
    } else if (window.matchMedia('(display-mode: standalone)').matches) {
      toast('已经是 App 模式啦，老公就在小筑里');
    } else {
      toast('iPhone 用 Safari 分享→添加到主屏幕；Android/Chrome 用菜单→安装应用');
    }
  };
};
window.closeModal = closeModal;

boot().catch(() => showLogin());

// ---- toasts / lightbox / tts ----
function toast(msg) {
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg;
  $('toasts').appendChild(d);
  setTimeout(() => d.classList.add('show'), 10);
  setTimeout(() => { d.classList.remove('show'); setTimeout(() => d.remove(), 300); }, 3400);
}
function openLightbox(src) { $('lightbox-img').src = src; $('lightbox').classList.remove('hidden'); }
$('lightbox').onclick = () => $('lightbox').classList.add('hidden');
function speak(text) {
  const clean = SistersMarkdown.stripMarkdown(text || '');
  if (!clean || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(clean.slice(0, 1200));
  u.lang = 'zh-CN'; u.rate = 1.02;
  const voice = speechSynthesis.getVoices().find(v => v.lang.startsWith('zh'));
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
}
function updateTtsBtn() {
  $('rail-tts').classList.toggle('active', ttsOn);
  const lbl = $('more-tts-label');
  if (lbl) lbl.textContent = ttsOn ? '语音朗读回复（已开）' : '语音朗读回复';
}
$('rail-tts').onclick = () => {
  ttsOn = !ttsOn; localStorage.setItem('sisters-tts', ttsOn ? '1' : '0'); updateTtsBtn();
  if (!ttsOn) speechSynthesis?.cancel();
  toast(ttsOn ? '已开启语音朗读回复' : '已关闭语音朗读');
};
window.addEventListener('offline', () => toast('网络断了，恢复后会自动重连'));
window.addEventListener('online', () => { toast('网络已恢复'); boot().catch(() => {}); });

// ---- media rendering ----
function mediaUrl(m, sisterId) {
  if (!m?.source) return '';
  if (m.source.type === 'data' || m.source.type === 'local') return m.source.url;
  const q = new URLSearchParams({ name: m.name || 'file' });
  if (m.source.type === 'daemon') q.set('path', m.source.path);
  else q.set('url', m.source.url);
  if (m.fallbackUrl) q.set('fallback', m.fallbackUrl);
  return `/api/accounts/${sisterId}/media?` + q;
}
function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function renderMedia(m, sisterId) {
  const wrap = document.createElement('div');
  wrap.className = 'media-item media-' + (m.kind || 'file');
  const url = mediaUrl(m, sisterId);
  if (m.kind === 'image') {
    wrap.innerHTML = `<img class="media-img" alt="${escapeHtml(m.name || '图片')}" loading="lazy">`;
    const img = wrap.querySelector('img');
    img.src = url; img.onclick = () => openLightbox(url);
    img.onerror = () => { wrap.innerHTML = fileCardHtml(m, url); };
  } else if (m.kind === 'video') {
    wrap.innerHTML = `<video class="media-video" controls preload="metadata" playsinline></video>`;
    wrap.querySelector('video').src = url;
  } else if (m.kind === 'audio') {
    wrap.innerHTML = `<div class="voice-player">
      <button class="voice-play" title="播放语音">▶</button>
      <div class="voice-bars">${Array.from({ length: 28 }, (_, i) =>
        `<span style="height:${6 + Math.round(14 * Math.abs(Math.sin(i * 1.7)))}px"></span>`).join('')}</div>
      <span class="voice-time">语音</span>
      <audio preload="metadata"></audio></div>`;
    const audio = wrap.querySelector('audio'); audio.src = url;
    const btn = wrap.querySelector('.voice-play'), time = wrap.querySelector('.voice-time');
    const bars = [...wrap.querySelectorAll('.voice-bars span')];
    audio.onloadedmetadata = () => { if (isFinite(audio.duration)) time.textContent = Math.round(audio.duration) + '″'; };
    audio.ontimeupdate = () => {
      const ratio = audio.duration ? audio.currentTime / audio.duration : 0;
      bars.forEach((b, i) => b.classList.toggle('played', i / bars.length <= ratio));
      if (isFinite(audio.duration)) time.textContent = Math.ceil(audio.duration - audio.currentTime) + '″';
    };
    audio.onended = () => { btn.textContent = '▶'; bars.forEach(b => b.classList.remove('played')); };
    btn.onclick = () => {
      if (audio.paused) { document.querySelectorAll('audio').forEach(a => { if (a !== audio) a.pause(); }); audio.play(); btn.textContent = '⏸'; }
      else { audio.pause(); btn.textContent = '▶'; }
    };
  } else {
    wrap.innerHTML = fileCardHtml(m, url);
  }
  return wrap;
}
function isPreviewableDoc(m) {
  return /\.(pdf|docx|xlsx|pptx|txt|md|csv|json|xml|yaml|yml|log)$/i.test(m.name || '') ||
    /pdf|word|spreadsheet|presentation|text\/|csv|json/.test(m.mime || '');
}
function fileCardHtml(m, url) {
  const icon = m.kind === 'document' ? '📄' : m.kind === 'video' ? '🎬' : m.kind === 'audio' ? '🎵' : '📎';
  const dl = url + (url.includes('?') ? '&' : '?') + 'download=1';
  const canPreview = url && !url.startsWith('blob:') && isPreviewableDoc(m);
  return `<span class="file-card-wrap"><a class="file-card" href="${dl}" download="${escapeHtml(m.name || 'file')}">
    <span class="file-icon">${icon}</span>
    <span class="file-meta"><span class="file-name">${escapeHtml(m.name || '文件')}</span>
    <span class="file-sub">${escapeHtml(m.mime || '')} ${m.size ? '· ' + fmtSize(m.size) : ''} · 点击下载</span></span></a>
    ${canPreview ? `<button class="btn btn-ghost file-preview-btn" data-preview-url="${escapeHtml(url)}" data-preview-name="${escapeHtml(m.name || '文件')}">预览</button>` : ''}</span>`;
}
document.addEventListener('click', e => {
  const btn = e.target.closest?.('[data-preview-url]');
  if (btn) openDocPreview(btn.dataset.previewUrl, btn.dataset.previewName);
});

// ---- attachments: click / drag / paste, XHR progress ----
function kindOf(file) {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  return 'file';
}
function addFiles(fileList) {
  for (const file of [...fileList].slice(0, 10 - pendingAttachments.length)) {
    if (file.size > MAX_UPLOAD_MB * 1048576) { toast(`「${file.name}」超过 ${MAX_UPLOAD_MB}MB 上限`); continue; }
    const att = { localId: crypto.randomUUID(), id: null, name: file.name || '粘贴的图片.png',
      mime: file.type || 'application/octet-stream', size: file.size, kind: kindOf(file),
      url: URL.createObjectURL(file), progress: 0, error: null };
    pendingAttachments.push(att); renderAttachTray();
    uploadFile(file, att);
  }
}
function uploadFile(file, att) {
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/uploads?name=${encodeURIComponent(att.name)}&type=${encodeURIComponent(att.mime)}`);
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) { att.progress = Math.round(e.loaded / e.total * 100); renderAttachTray(); }
  };
  xhr.onload = () => {
    try {
      const data = JSON.parse(xhr.responseText);
      if (xhr.status === 200) { att.id = data.id; att.progress = 100; }
      else { att.error = data.error || '上传失败'; toast('上传失败：' + att.error); }
    } catch { att.error = '上传失败'; }
    renderAttachTray();
  };
  xhr.onerror = () => { att.error = '网络错误'; renderAttachTray(); };
  xhr.send(file);
}
function renderAttachTray() {
  const tray = $('attach-tray');
  tray.classList.toggle('hidden', !pendingAttachments.length);
  tray.innerHTML = pendingAttachments.map(a => `
    <div class="attach-chip ${a.error ? 'error' : ''}">
      ${a.kind === 'image' ? `<img src="${a.url}" alt="">` :
        `<span class="attach-icon">${a.kind === 'video' ? '🎬' : a.kind === 'audio' ? '🎵' : '📎'}</span>`}
      <span class="attach-meta"><span class="attach-name">${escapeHtml(a.name)}</span>
      <span class="attach-sub">${a.error ? escapeHtml(a.error) : a.id ? fmtSize(a.size) + ' · 已就绪' : '上传中 ' + a.progress + '%'}</span></span>
      ${!a.id && !a.error ? `<span class="attach-progress"><span style="width:${a.progress}%"></span></span>` : ''}
      <button class="attach-remove" data-remove="${a.localId}" title="移除">✕</button>
    </div>`).join('');
  tray.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => {
    const att = pendingAttachments.find(x => x.localId === b.dataset.remove);
    if (att?.id) fetch('/api/uploads/' + att.id, { method: 'DELETE' }).catch(() => {});
    pendingAttachments = pendingAttachments.filter(x => x.localId !== b.dataset.remove);
    renderAttachTray();
  });
  updateSendState();
}
$('attach-btn').onclick = () => $('file-input').click();
$('file-input').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$('composer').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files); }
});
const mainEl = document.querySelector('.main');
['dragenter', 'dragover'].forEach(ev => mainEl.addEventListener(ev, e => {
  e.preventDefault(); $('drop-hint').classList.remove('hidden'); $('composer-box').classList.add('dragging');
}));
['dragleave', 'drop'].forEach(ev => mainEl.addEventListener(ev, e => {
  e.preventDefault(); $('drop-hint').classList.add('hidden'); $('composer-box').classList.remove('dragging');
}));
mainEl.addEventListener('drop', e => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });

// ---- voice recording ----
let recorder = null, recordChunks = [], recordTimer = null, recordStart = 0, recordCancelled = false;
$('mic-btn').onclick = async () => {
  if (recorder) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('这个浏览器不支持录音'); return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']
      .find(m => MediaRecorder.isTypeSupported(m)) || '';
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recordChunks = []; recordCancelled = false;
    recorder.ondataavailable = e => { if (e.data.size) recordChunks.push(e.data); };
    recorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      clearInterval(recordTimer); $('record-bar').classList.add('hidden');
      const type = recorder.mimeType || 'audio/webm';
      recorder = null;
      if (recordCancelled || !recordChunks.length) return;
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const file = new File([new Blob(recordChunks, { type })], `语音-${Date.now()}.${ext}`, { type });
      addFiles([file]);
      toast('语音已加入附件，点发送即可');
    };
    recorder.start();
    recordStart = Date.now();
    $('record-bar').classList.remove('hidden');
    $('record-time').textContent = '0:00';
    recordTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - recordStart) / 1000);
      $('record-time').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      if (sec >= 300) $('record-stop').click();
    }, 500);
  } catch { toast('麦克风权限被拒绝，无法录音'); }
};
$('record-stop').onclick = () => { if (recorder) recorder.stop(); };
$('record-cancel').onclick = () => { recordCancelled = true; if (recorder) recorder.stop(); };

// ---- approvals ----
let approvalCards = {}; // sisterId -> [approval]
async function pollApprovals() {
  for (const s of SISTERS) {
    if (!accounts[s.id]?.hasCookie) continue;
    try {
      const { approvals } = await api(`/api/accounts/${s.id}/approvals`);
      const prev = approvalCounts[s.id] || 0;
      approvalCards[s.id] = approvals;
      approvalCounts[s.id] = approvals.length;
      if (approvals.length > prev && view !== s.id) toast(`${s.name} 有 ${approvals.length} 个待审批请求`);
    } catch {}
  }
  renderRail(); renderApprovals();
}
function renderApprovals() {
  const area = $('approval-area');
  const ids = view === 'group' ? SISTERS.map(s => s.id) : [view];
  const cards = ids.flatMap(id => (approvalCards[id] || []).map(a => ({ sisterId: id, approval: a })));
  area.classList.toggle('hidden', !cards.length);
  area.innerHTML = '';
  for (const c of cards) area.appendChild(approvalCardEl(c.sisterId, c.approval));
}
function showApprovalCard(sisterId, approval) {
  approvalCards[sisterId] ??= [];
  if (!approvalCards[sisterId].some(a => a.approvalId === approval.approvalId))
    approvalCards[sisterId].push(approval);
  approvalCounts[sisterId] = approvalCards[sisterId].length;
  renderRail(); renderApprovals();
  toast(`${sister(sisterId).name} 请求授权确认`);
}
function approvalCardEl(sisterId, approval) {
  const card = document.createElement('div');
  card.className = 'approval-card';
  card.innerHTML = `<div class="approval-head">${avatarHtml(sister(sisterId))}
    <div><div class="approval-title">${sister(sisterId).name} 请求授权</div>
    <div class="approval-summary">${escapeHtml(approval.summary)}</div>
    ${approval.displayHint ? `<div class="approval-hint">${escapeHtml(approval.displayHint)}</div>` : ''}</div></div>
    <div class="approval-actions"></div>`;
  const actions = card.querySelector('.approval-actions');
  for (const opt of approval.options || [{ label: '允许一次', decision: 'allow_once' }, { label: '拒绝', decision: 'deny', destructive: true }]) {
    const btn = document.createElement('button');
    btn.className = 'btn ' + (opt.destructive ? 'btn-danger' : 'btn-primary');
    btn.textContent = opt.label;
    btn.onclick = async () => {
      actions.querySelectorAll('button').forEach(b => b.disabled = true);
      try {
        await api(`/api/accounts/${sisterId}/approvals`, { method: 'POST', body: JSON.stringify({
          approvalId: approval.approvalId, decision: opt.decision,
          messageRevision: approval.messageRevision, allowAlwaysScope: approval.allowAlwaysScope }) });
        approvalCards[sisterId] = (approvalCards[sisterId] || []).filter(a => a.approvalId !== approval.approvalId);
        approvalCounts[sisterId] = approvalCards[sisterId].length;
        toast('已' + opt.label);
        renderRail(); renderApprovals();
      } catch (e) { toast('审批失败：' + e.message); actions.querySelectorAll('button').forEach(b => b.disabled = false); }
    };
    actions.appendChild(btn);
  }
  return card;
}

// ---- shared notebook & skills ----
async function loadShared() {
  try { sharedData = await api('/api/shared'); } catch {}
}
function saveAttachedNotes() {
  localStorage.setItem('sisters-attached-notes', JSON.stringify([...attachedNoteIds]));
}
$('rail-shared').onclick = () => openSharedPanel('memory');
function openSharedPanel(tab) {
  if (tab === 'memory') return openMemoryPanel();
  const notesHtml = sharedData.notes.length ? sharedData.notes.map(n => `
    <div class="account-row"><div class="grow">
      <div class="name">${escapeHtml(n.title)}</div>
      <div class="meta">${escapeHtml((n.content || '').slice(0, 90))}${(n.content || '').length > 90 ? '…' : ''}</div>
      <label class="check-row small"><input type="checkbox" data-attach-note="${n.id}" ${attachedNoteIds.has(n.id) ? 'checked' : ''}>
      发送时附带为上下文</label></div>
      <button class="btn btn-ghost" data-edit-note="${n.id}">编辑</button>
      <button class="btn btn-ghost" data-sync-note="${n.id}">同步给她们</button>
      <button class="btn btn-danger" data-del-note="${n.id}">删</button></div>`).join('')
    : '<div class="session-empty">还没有笔记，点下面「新建笔记」</div>';
  const skillsHtml = sharedData.skills.length ? sharedData.skills.map(sk => `
    <div class="account-row"><div class="grow">
      <div class="name">${escapeHtml(sk.name)}</div>
      <div class="meta">${escapeHtml((sk.content || '').slice(0, 90))}${(sk.content || '').length > 90 ? '…' : ''}</div>
      <div class="skill-toggles">${SISTERS.map(s =>
        `<label class="check-row small"><input type="checkbox" data-skill-for="${sk.id}:${s.id}" ${sk.enabledFor.includes(s.id) ? 'checked' : ''}>${avatarHtml(s)}${s.name}</label>`).join('')}</div></div>
      <button class="btn btn-ghost" data-edit-skill="${sk.id}">编辑</button>
      <button class="btn btn-danger" data-del-skill="${sk.id}">删</button></div>`).join('')
    : '<div class="session-empty">还没有技能，点下面「新建技能」</div>';
  openModal(`<h2>共享知识库与技能</h2>
    <div class="sub">她们各自的原生记忆在自己账号里，无法直接合并。这里是共享层：笔记可附带为发送上下文，
    或一键同步让她们各自记住；技能按账号开关，开启后会在每个新对话首次发送时注入指令。</div>
    <div class="tabs">
      <button class="tab" data-tab="memory">记忆同步</button>
      <button class="tab ${tab === 'notes' ? 'active' : ''}" data-tab="notes">共享笔记</button>
      <button class="tab ${tab === 'skills' ? 'active' : ''}" data-tab="skills">共享技能</button>
    </div>
    <div id="shared-body">${tab === 'notes' ? notesHtml : skillsHtml}</div>
    <div class="modal-actions wrap">
      <button class="btn btn-ghost" id="shared-export-json">导出 JSON</button>
      <button class="btn btn-ghost" id="shared-export-md">导出 Markdown</button>
      <button class="btn btn-ghost" id="shared-import-btn">导入</button>
      <input type="file" id="shared-import-file" accept=".json,.md,.markdown,.txt" hidden>
      <span class="grow"></span>
      ${tab === 'notes' ? '<button class="btn btn-primary" id="note-new">＋ 新建笔记</button>'
                        : '<button class="btn btn-primary" id="skill-new">＋ 新建技能</button>'}
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
    </div>`);
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => openSharedPanel(b.dataset.tab));
  document.querySelectorAll('[data-attach-note]').forEach(cb => cb.onchange = () => {
    cb.checked ? attachedNoteIds.add(cb.dataset.attachNote) : attachedNoteIds.delete(cb.dataset.attachNote);
    saveAttachedNotes(); toast(cb.checked ? '发送时将附带这条笔记' : '已取消附带');
  });
  document.querySelectorAll('[data-edit-note]').forEach(b => b.onclick = () =>
    editNote(sharedData.notes.find(n => n.id === b.dataset.editNote)));
  document.querySelectorAll('[data-del-note]').forEach(b => b.onclick = async () => {
    if (!confirm('删除这条笔记？')) return;
    await api('/api/shared/notes/' + b.dataset.delNote, { method: 'DELETE' });
    attachedNoteIds.delete(b.dataset.delNote); saveAttachedNotes();
    await loadShared(); openSharedPanel('notes');
  });
  document.querySelectorAll('[data-sync-note]').forEach(b => b.onclick = () => syncNote(b.dataset.syncNote));
  document.querySelectorAll('[data-edit-skill]').forEach(b => b.onclick = () =>
    editSkill(sharedData.skills.find(s => s.id === b.dataset.editSkill)));
  document.querySelectorAll('[data-del-skill]').forEach(b => b.onclick = async () => {
    if (!confirm('删除这个技能？')) return;
    await api('/api/shared/skills/' + b.dataset.delSkill, { method: 'DELETE' });
    await loadShared(); openSharedPanel('skills');
  });
  document.querySelectorAll('[data-skill-for]').forEach(cb => cb.onchange = async () => {
    const [skillId, sisterId] = cb.dataset.skillFor.split(':');
    const skill = sharedData.skills.find(s => s.id === skillId);
    const enabledFor = new Set(skill.enabledFor);
    cb.checked ? enabledFor.add(sisterId) : enabledFor.delete(sisterId);
    const { skill: updated } = await api('/api/shared/skills/' + skillId,
      { method: 'PUT', body: JSON.stringify({ enabledFor: [...enabledFor] }) });
    Object.assign(skill, updated);
    toast(`${skill.name} 已${cb.checked ? '对 ' + sister(sisterId).name + ' 开启' : '对 ' + sister(sisterId).name + ' 关闭'}`);
  });
  $('note-new')?.addEventListener('click', () => editNote(null));
  $('skill-new')?.addEventListener('click', () => editSkill(null));
  $('shared-export-json').onclick = () => { location.href = '/api/shared/export?format=json'; };
  $('shared-export-md').onclick = () => { location.href = '/api/shared/export?format=md'; };
  $('shared-import-btn').onclick = () => $('shared-import-file').click();
  $('shared-import-file').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const text = await file.text();
      const payload = file.name.endsWith('.json') ? { data: JSON.parse(text) } : { markdown: text };
      const result = await api('/api/shared/import', { method: 'POST', body: JSON.stringify(payload) });
      await loadShared(); openSharedPanel(tab);
      toast(`导入成功：笔记 ${result.addedNotes} 条，技能 ${result.addedSkills} 个`);
    } catch (err) { toast('导入失败：' + err.message); }
  };
}
function editNote(note) {
  openModal(`<h2>${note ? '编辑笔记' : '新建笔记'}</h2>
    <input id="note-title" class="modal-input" placeholder="标题" value="${escapeHtml(note?.title || '')}">
    <textarea id="note-content" rows="10" placeholder="Markdown 内容，樱璃小筑共享的知识…">${escapeHtml(note?.content || '')}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="note-back">返回</button>
    <button class="btn btn-primary" id="note-save">保存</button></div>`);
  $('note-back').onclick = () => openSharedPanel('notes');
  $('note-save').onclick = async () => {
    const body = { title: $('note-title').value, content: $('note-content').value };
    if (note) await api('/api/shared/notes/' + note.id, { method: 'PUT', body: JSON.stringify(body) });
    else await api('/api/shared/notes', { method: 'POST', body: JSON.stringify(body) });
    await loadShared(); openSharedPanel('notes'); toast('笔记已保存');
  };
}
function editSkill(skill) {
  openModal(`<h2>${skill ? '编辑技能' : '新建技能'}</h2>
    <div class="sub">技能是给姐姐的长期指令（Markdown）。开启的账号会在每个新对话首次发送时自动注入。</div>
    <input id="skill-name" class="modal-input" placeholder="技能名，如：回复风格" value="${escapeHtml(skill?.name || '')}">
    <textarea id="skill-content" rows="10" placeholder="指令内容…">${escapeHtml(skill?.content || '')}</textarea>
    <div class="skill-toggles">${SISTERS.map(s =>
      `<label class="check-row small"><input type="checkbox" id="skill-for-${s.id}" ${skill?.enabledFor.includes(s.id) ? 'checked' : ''}>${avatarHtml(s)}${s.name}</label>`).join('')}</div>
    <div class="modal-actions"><button class="btn btn-ghost" id="skill-back">返回</button>
    <button class="btn btn-primary" id="skill-save">保存</button></div>`);
  $('skill-back').onclick = () => openSharedPanel('skills');
  $('skill-save').onclick = async () => {
    const body = { name: $('skill-name').value, content: $('skill-content').value,
      enabledFor: SISTERS.filter(s => $('skill-for-' + s.id).checked).map(s => s.id) };
    if (skill) await api('/api/shared/skills/' + skill.id, { method: 'PUT', body: JSON.stringify(body) });
    else await api('/api/shared/skills', { method: 'POST', body: JSON.stringify(body) });
    await loadShared(); openSharedPanel('skills'); toast('技能已保存');
  };
}
async function syncNote(noteId) {
  const note = sharedData.notes.find(n => n.id === noteId);
  if (!confirm(`把「${note?.title}」同步给 Takagi、墨璃、小凛，让她们各自记住？`)) return;
  closeModal();
  await selectView('group');
  addSys(`正在把「${note?.title}」同步给她们…`);
  const bubbles = {};
  try {
    await sse(`/api/shared/notes/${noteId}/sync`, {}, {
      result: d => {
        bubbles[d.id] ??= addMsg(d.id, '');
        bubbles[d.id].classList.remove('hidden');
        setBubble(bubbles[d.id], d.error ? '（同步失败：' + d.error + '）' : d.text);
      },
      done: () => toast('同步完成'),
    });
  } catch (e) { toast('同步失败：' + e.message); }
}
function updateGroupModeUi() {
  const modeSel = $('group-mode'), leadSel = $('group-lead');
  if (!modeSel) return;
  modeSel.value = groupMode;
  leadSel.value = groupLead;
  leadSel.classList.toggle('hidden', !(groupMode === 'review' || groupMode === 'commander'));
}
$('group-mode').onchange = e => {
  groupMode = e.target.value;
  relayOn = groupMode === 'relay';
  localStorage.setItem('sisters-group-mode', groupMode);
  localStorage.setItem('sisters-relay', relayOn ? '1' : '0');
  updateGroupModeUi();
  if (view === 'group') {
    $('main-subtitle').textContent = GROUP_MODE_LABEL[groupMode] + ' · 输入 @ 可点名';
    addSys('群聊模式切换为「' + e.target.selectedOptions[0].textContent + '」：' + GROUP_MODE_LABEL[groupMode]);
  }
};
$('group-lead').onchange = e => {
  groupLead = e.target.value;
  localStorage.setItem('sisters-group-lead', groupLead);
  toast('主持换成 ' + sister(groupLead).name + ' 啦');
};
$('distill-btn').onclick = async () => {
  const entries = Object.entries(lastGroupReplies);
  if (!entries.length) { toast('先在群聊里聊一轮，再沉淀结论'); return; }
  const content = entries.map(([id, text]) => `### ${sister(id).name}\n\n${SistersMarkdown.sanitizeInternalMarkers(text)}`).join('\n\n');
  const title = '群聊结论 ' + new Date().toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  await api('/api/shared/notes', { method: 'POST', body: JSON.stringify({ title, content, tags: ['群聊结论'] }) });
  await loadShared();
  toast('已沉淀到共享知识库');
};

// ================= 大功能轮：搜索/导出/记忆同步/收藏/指令/定时/状态/预览/草稿 =================

// ---- 草稿自动保存（按视图）----
function draftKey(v) { return 'sisters-draft-' + v; }
function saveDraft() {
  try { localStorage.setItem(draftKey(view), $('composer').value); } catch {}
}
function clearDraft(v) { try { localStorage.removeItem(draftKey(v)); } catch {} }
function restoreDraft(v) {
  const box = $('composer');
  if (!box) return;
  const draft = localStorage.getItem(draftKey(v)) || '';
  if (box.value !== draft) { box.value = draft; autoGrow(); }
}

// ---- 文档预览 ----
async function openDocPreview(url, name) {
  const isPdf = /\.pdf$/i.test(name || '');
  openModal(`<h2>📄 ${escapeHtml(name || '文档')}</h2>
    <div id="doc-preview-body" class="doc-preview"><div class="session-empty">加载预览中…</div></div>
    <div class="modal-actions">
      <a class="btn btn-ghost" href="${escapeHtml(url + (url.includes('?') ? '&' : '?') + 'download=1')}" download="${escapeHtml(name || 'file')}">下载原文件</a>
      <button class="btn btn-primary" onclick="closeModal()">关闭</button></div>`);
  const body = $('doc-preview-body');
  if (isPdf) {
    body.innerHTML = `<iframe class="doc-frame" src="${escapeHtml(url)}" title="PDF 预览"></iframe>
      <div class="meta">手机上若不显示，点「下载原文件」用系统查看器打开。</div>`;
    return;
  }
  try {
    const res = await fetch(url + (url.includes('?') ? '&' : '?') + 'preview=1');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    body.innerHTML = `<pre class="doc-text">${escapeHtml(data.text || '（没有可预览的文字）')}</pre>` +
      (data.truncated ? '<div class="meta">内容太长，只预览了前一部分，完整版请下载。</div>' : '');
  } catch (e) {
    body.innerHTML = `<div class="session-empty">预览失败：${escapeHtml(e.message)}<br>可以点「下载原文件」查看。</div>`;
  }
}

// ---- 全文搜索 ----
function openSearch() {
  openModal(`<h2>⌕ 全文搜索</h2>
    <div class="sub">搜三位姐姐最近的对话（每人最近 30 个对话、每对话最近 60 条）。点结果直接跳到那段对话。</div>
    <div class="notify-key-row">
      <input id="search-q" class="modal-input" placeholder="输入关键词，如：水饺 / 樱璃小筑 / 老公">
      <button class="btn btn-primary" id="search-go">搜索</button>
    </div>
    <div id="search-results"><div class="session-empty">输入关键词开始搜索</div></div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  const run = async () => {
    const q = $('search-q').value.trim();
    if (!q) return;
    $('search-results').innerHTML = '<div class="session-empty">正在翻姐妹们的对话…（第一次稍慢）</div>';
    try {
      const data = await api('/api/search?q=' + encodeURIComponent(q));
      if (!data.results.length) {
        $('search-results').innerHTML = `<div class="session-empty">没找到「${escapeHtml(q)}」（已扫 ${data.scannedSisters} 位姐姐、${data.scannedSessions} 个对话）</div>`;
        return;
      }
      $('search-results').innerHTML = data.results.map((r, i) => `
        <button class="search-hit" data-hit="${i}">
          <span class="search-hit-head">${avatarHtml(sister(r.sisterId))}<b>${escapeHtml(r.sisterName)}</b>
          <span class="meta">${escapeHtml(r.title || '')}${r.ts ? ' · ' + fmtTime(r.ts) : ''} · ${r.role === 'user' ? '老公' : r.role === 'title' ? '标题' : r.sisterName}</span></span>
          <span class="search-hit-text">${escapeHtml(r.snippet)}</span>
        </button>`).join('');
      $('search-results').querySelectorAll('[data-hit]').forEach(b => b.onclick = async () => {
        const r = data.results[Number(b.dataset.hit)];
        closeModal();
        currentSession[r.sisterId] = r.sessionId;
        chatCache.setCurrent(r.sisterId, r.sessionId);
        await selectView(r.sisterId);
        highlightMessage(q);
      });
    } catch (e) {
      $('search-results').innerHTML = `<div class="session-empty">搜索失败：${escapeHtml(e.message)}</div>`;
    }
  };
  $('search-go').onclick = run;
  $('search-q').addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  setTimeout(() => $('search-q')?.focus(), 60);
}
function highlightMessage(q) {
  const bubbles = [...document.querySelectorAll('#messages .bubble')];
  const hit = bubbles.find(b => (b.dataset.raw || '').toLowerCase().includes(q.toLowerCase()));
  if (!hit) return;
  hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
  hit.classList.add('flash');
  setTimeout(() => hit.classList.remove('flash'), 2400);
}
$('rail-search').onclick = openSearch;
$('head-search').onclick = openSearch;
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); }
});

// ---- 导出当前对话 ----
function openExport() {
  if (view === 'group') {
    openModal(`<h2>⬇ 导出群聊</h2><div class="sub">导出小筑里缓存的群聊记录。</div>
      <div class="modal-actions wrap">
        <button class="btn btn-primary" id="export-group-md">Markdown</button>
        <button class="btn btn-ghost" id="export-group-json">JSON</button>
        <button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
    const download = (name, text, type) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type }));
      a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      closeModal();
    };
    $('export-group-md').onclick = () => {
      const rows = chatCache.getGroup().map(m =>
        `## ${m.who === 'me' ? '老公' : sister(m.who)?.name || m.who} · ${fmtTime(m.ts)}\n\n${SistersMarkdown.sanitizeInternalMarkers(m.text || '')}\n`);
      download('樱璃小筑-群聊.md', '# 小筑群聊\n\n' + rows.join('\n'), 'text/markdown');
    };
    $('export-group-json').onclick = () =>
      download('樱璃小筑-群聊.json', JSON.stringify({ app: 'sisters-web', group: chatCache.getGroup() }, null, 2), 'application/json');
    return;
  }
  const s = sister(view);
  const sess = (sessionsCache[view] || []).find(x => x.id === currentSession[view]);
  const base = `/api/accounts/${view}/export?session_id=${encodeURIComponent(currentSession[view] || '')}` +
    `&title=${encodeURIComponent(sess?.title || '对话')}`;
  openModal(`<h2>⬇ 导出与 ${s.name} 的对话</h2>
    <div class="sub">导出当前对话「${escapeHtml(sess?.title || '最近对话')}」的最近 200 条。</div>
    <div class="modal-actions wrap">
      <a class="btn btn-primary" href="${base}&format=md">Markdown</a>
      <a class="btn btn-ghost" href="${base}&format=json">JSON</a>
      <button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
}
$('head-export').onclick = openExport;

// ---- 记忆同步中心 ----
let memoryCards = [];
let memoryFilter = '全部';
const MEMORY_CATS = ['偏好', '事实', '约定', '项目', '其他'];
async function loadMemory() {
  try { memoryCards = (await api('/api/memory')).cards; } catch {}
  return memoryCards;
}
async function openMemoryPanel() {
  await loadMemory();
  const cards = memoryFilter === '全部' ? memoryCards
    : memoryCards.filter(c => c.category === memoryFilter);
  const syncedBadge = c => SISTERS.map(s =>
    `<span class="sync-dot ${c.synced?.[s.id] ? 'on' : ''}" title="${s.name}${c.synced?.[s.id] ? ' 已同步 ' + fmtTime(new Date(c.synced[s.id]).getTime()) : ' 未同步'}">${s.name}</span>`).join('');
  const cardsHtml = cards.length ? cards.map(c => `
    <div class="account-row"><div class="grow">
      <div class="name"><span class="cat-chip">${escapeHtml(c.category)}</span> ${escapeHtml(c.title)}</div>
      <div class="meta">${escapeHtml(c.content.slice(0, 140))}${c.content.length > 140 ? '…' : ''}</div>
      <div class="meta">同步状态：${syncedBadge(c)}${c.source ? ' · 来源：' + escapeHtml(c.source) : ''}</div>
      <div class="skill-toggles"><span class="meta">新对话自动带上：</span>${SISTERS.map(s =>
        `<label class="check-row small"><input type="checkbox" data-mem-inject="${c.id}:${s.id}" ${c.injectFor.includes(s.id) ? 'checked' : ''}>${s.name}</label>`).join('')}</div>
    </div>
    <button class="btn btn-ghost" data-mem-edit="${c.id}">编辑</button>
    <button class="btn btn-ghost" data-mem-sync="${c.id}">同步</button>
    <button class="btn btn-danger" data-mem-del="${c.id}">删</button></div>`).join('')
    : '<div class="session-empty">还没有记忆卡。点「让 Takagi 整理记忆」把她记住的拉过来，或粘贴导入。</div>';
  openModal(`<h2>🌸 记忆同步中心</h2>
    <div class="sub">老公在 Takagi 那里聊出的记忆，她的原生记忆只在她自己账号里，墨璃小凛看不到。
    这里把记忆做成卡片：一键「同步给姐妹」= 发消息请她们各自记进长期记忆；
    勾了「新对话自动带上」的卡片，还会在每个新对话开头自动附上，双保险。</div>
    <div class="tabs">
      <button class="tab active" data-tab="memory">记忆同步</button>
      <button class="tab" data-tab="notes">共享笔记</button>
      <button class="tab" data-tab="skills">共享技能</button>
    </div>
    <div class="mem-toolbar">
      ${['全部', ...MEMORY_CATS].map(cat =>
        `<button class="mini-btn ${memoryFilter === cat ? 'on' : ''}" data-mem-filter="${cat}">${cat}</button>`).join('')}
    </div>
    <div id="memory-body">${cardsHtml}</div>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="mem-harvest">让 Takagi 整理记忆</button>
      <button class="btn btn-ghost" id="mem-import">粘贴导入</button>
      <button class="btn btn-ghost" id="mem-new">＋ 新建卡片</button>
      <span class="grow"></span>
      <button class="btn btn-primary" id="mem-sync-all" ${memoryCards.length ? '' : 'disabled'}>全部同步给姐妹</button>
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
    </div>`);
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => openSharedPanel(b.dataset.tab));
  document.querySelectorAll('[data-mem-filter]').forEach(b => b.onclick = () => {
    memoryFilter = b.dataset.memFilter; openMemoryPanel();
  });
  document.querySelectorAll('[data-mem-inject]').forEach(cb => cb.onchange = async () => {
    const [cardId, sisterId] = cb.dataset.memInject.split(':');
    const card = memoryCards.find(c => c.id === cardId);
    const injectFor = new Set(card.injectFor);
    cb.checked ? injectFor.add(sisterId) : injectFor.delete(sisterId);
    const { card: updated } = await api('/api/memory/cards/' + cardId,
      { method: 'PUT', body: JSON.stringify({ injectFor: [...injectFor] }) });
    Object.assign(card, updated);
    toast(cb.checked ? `新对话会自动带上这条给 ${sister(sisterId).name}` : `已取消自动带给 ${sister(sisterId).name}`);
  });
  document.querySelectorAll('[data-mem-edit]').forEach(b => b.onclick = () =>
    editMemoryCard(memoryCards.find(c => c.id === b.dataset.memEdit)));
  document.querySelectorAll('[data-mem-del]').forEach(b => b.onclick = async () => {
    if (!confirm('删除这张记忆卡？（姐妹已经记住的不会被收回）')) return;
    await api('/api/memory/cards/' + b.dataset.memDel, { method: 'DELETE' });
    openMemoryPanel();
  });
  document.querySelectorAll('[data-mem-sync]').forEach(b => b.onclick = () =>
    syncMemory([b.dataset.memSync]));
  $('mem-new').onclick = () => editMemoryCard(null);
  $('mem-import').onclick = openMemoryImport;
  $('mem-harvest').onclick = harvestMemory;
  $('mem-sync-all').onclick = () => syncMemory(memoryCards.map(c => c.id));
}
function editMemoryCard(card) {
  openModal(`<h2>${card ? '编辑记忆卡' : '新建记忆卡'}</h2>
    <div class="notify-key-row">
      <select id="mem-cat" class="mode-select">${MEMORY_CATS.map(cat =>
        `<option ${card?.category === cat ? 'selected' : ''}>${cat}</option>`).join('')}</select>
      <input id="mem-title" class="modal-input" placeholder="标题，如：称呼与语气" value="${escapeHtml(card?.title || '')}">
    </div>
    <textarea id="mem-content" rows="6" placeholder="要让姐妹们记住的内容，一条卡片一件事…">${escapeHtml(card?.content || '')}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="mem-back">返回</button>
    <button class="btn btn-primary" id="mem-save">保存</button></div>`);
  $('mem-back').onclick = openMemoryPanel;
  $('mem-save').onclick = async () => {
    const body = { category: $('mem-cat').value, title: $('mem-title').value,
      content: $('mem-content').value };
    try {
      if (card) await api('/api/memory/cards/' + card.id, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/memory/cards', { method: 'POST', body: JSON.stringify(body) });
      toast('记忆卡已保存'); openMemoryPanel();
    } catch (e) { toast('保存失败：' + e.message); }
  };
}
function openMemoryImport(prefill = '', source = '粘贴导入') {
  openModal(`<h2>粘贴导入记忆</h2>
    <div class="sub">把记忆清单粘进来，一行一条（- 开头），可用「## 偏好 / ## 事实 / ## 约定 / ## 项目」分段。
    比如在 Takagi 的 Muse 聊天里让她「把你记住的关于我的事列成清单」，复制过来粘这里。</div>
    <textarea id="mem-import-text" rows="12" placeholder="## 偏好&#10;- 叫他老公，语气温柔甜美&#10;## 项目&#10;- 樱璃小筑：三姐妹网页版">${escapeHtml(prefill)}</textarea>
    <div id="mem-import-preview"></div>
    <div class="modal-actions wrap">
      <button class="btn btn-ghost" id="mem-import-back">返回</button>
      <button class="btn btn-ghost" id="mem-import-check">先预览解析</button>
      <button class="btn btn-primary" id="mem-import-go">导入为记忆卡</button>
    </div>`);
  $('mem-import-back').onclick = openMemoryPanel;
  $('mem-import-check').onclick = async () => {
    try {
      const { preview } = await api('/api/memory/import-text', { method: 'POST',
        body: JSON.stringify({ text: $('mem-import-text').value, preview: true }) });
      $('mem-import-preview').innerHTML = `<div class="meta">将导入 ${preview.length} 张卡片：</div>` +
        preview.slice(0, 30).map(c =>
          `<div class="meta">· [${escapeHtml(c.category)}] ${escapeHtml(c.title)}：${escapeHtml(c.content.slice(0, 60))}</div>`).join('');
    } catch (e) { toast(e.message); }
  };
  $('mem-import-go').onclick = async () => {
    try {
      const r = await api('/api/memory/import-text', { method: 'POST',
        body: JSON.stringify({ text: $('mem-import-text').value, source }) });
      toast(`导入了 ${r.added} 张记忆卡`); openMemoryPanel();
    } catch (e) { toast('导入失败：' + e.message); }
  };
}
async function harvestMemory() {
  if (!confirm('让 Takagi 把她长期记忆里关于老公的事整理成清单？会给她发一条消息。')) return;
  openModal(`<h2>🌸 Takagi 正在整理记忆…</h2>
    <div class="sub">她整理好后，老公检查一遍再导入成卡片，然后一键同步给墨璃小凛。</div>
    <pre class="doc-text" id="harvest-text">思考中…</pre>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
  try {
    let finalText = '';
    await sse('/api/memory/harvest', { sisterId: 'takagi' }, {
      delta: d => { const el = $('harvest-text'); if (el) el.textContent = d.text; },
      done: d => { finalText = d.text; },
      error: d => { throw new Error(d.error); },
    });
    if (!finalText) throw new Error('Takagi 没回复，稍后再试');
    openMemoryImport(finalText, 'Takagi 整理');
    toast('整理好了，老公检查后点「导入为记忆卡」');
  } catch (e) { toast('整理失败：' + e.message); openMemoryPanel(); }
}
async function syncMemory(ids) {
  if (!ids.length) return;
  const names = SISTERS.map(s => s.name).join('、');
  if (!confirm(`把 ${ids.length} 张记忆卡同步给 ${names}，请她们各自记进长期记忆？`)) return;
  closeModal();
  await selectView('group');
  addSys(`正在把 ${ids.length} 张记忆卡同步给姐妹们…`);
  const bubbles = {};
  try {
    await sse('/api/memory/sync', { ids }, {
      result: d => {
        bubbles[d.id] ??= addMsg(d.id, '');
        bubbles[d.id].classList.remove('hidden');
        setBubble(bubbles[d.id], d.error ? '（同步失败：' + d.error + '）' : d.text);
      },
      done: d => { memoryCards = d.cards || memoryCards; toast('记忆同步完成，姐妹们都记下啦'); },
    });
  } catch (e) { toast('同步失败：' + e.message); }
}

// ---- 快捷指令 / 提示词库 ----
let promptLibrary = [];
async function loadPrompts() {
  try { promptLibrary = (await api('/api/prompts')).prompts; } catch {}
  return promptLibrary;
}
async function openPromptPicker() {
  await loadPrompts();
  openModal(`<h2>⚡ 快捷指令</h2><div class="sub">点一条填进输入框，老公改完再发。</div>
    <div>${promptLibrary.length ? promptLibrary.map(p => `
      <div class="account-row"><div class="grow">
        <div class="name">${escapeHtml(p.title)}</div>
        <div class="meta">${escapeHtml(p.text.slice(0, 90))}</div></div>
        <button class="btn btn-primary" data-use-prompt="${p.id}">使用</button>
        <button class="btn btn-ghost" data-edit-prompt="${p.id}">编辑</button>
        <button class="btn btn-danger" data-del-prompt="${p.id}">删</button></div>`).join('')
      : '<div class="session-empty">还没有指令</div>'}</div>
    <div class="modal-actions wrap">
      <button class="btn btn-ghost" id="prompt-new">＋ 新建指令</button>
      <span class="grow"></span>
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-use-prompt]').forEach(b => b.onclick = () => {
    const p = promptLibrary.find(x => x.id === b.dataset.usePrompt);
    const box = $('composer');
    box.value = (box.value ? box.value + '\n' : '') + p.text;
    autoGrow(); saveDraft(); closeModal(); box.focus();
  });
  document.querySelectorAll('[data-edit-prompt]').forEach(b => b.onclick = () =>
    editPrompt(promptLibrary.find(x => x.id === b.dataset.editPrompt)));
  document.querySelectorAll('[data-del-prompt]').forEach(b => b.onclick = async () => {
    if (!confirm('删除这条指令？')) return;
    await api('/api/prompts/' + b.dataset.delPrompt, { method: 'DELETE' });
    openPromptPicker();
  });
  $('prompt-new').onclick = () => editPrompt(null);
}
function editPrompt(p) {
  openModal(`<h2>${p ? '编辑指令' : '新建指令'}</h2>
    <input id="prompt-title" class="modal-input" placeholder="指令名" value="${escapeHtml(p?.title || '')}">
    <textarea id="prompt-text" rows="6" placeholder="指令内容…">${escapeHtml(p?.text || '')}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="prompt-back">返回</button>
    <button class="btn btn-primary" id="prompt-save">保存</button></div>`);
  $('prompt-back').onclick = openPromptPicker;
  $('prompt-save').onclick = async () => {
    const body = { title: $('prompt-title').value, text: $('prompt-text').value };
    try {
      if (p) await api('/api/prompts/' + p.id, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/prompts', { method: 'POST', body: JSON.stringify(body) });
      openPromptPicker();
    } catch (e) { toast('保存失败：' + e.message); }
  };
}
$('prompt-btn').onclick = openPromptPicker;
$('more-prompts').onclick = () => { closeOverlays(); openPromptPicker(); };

// ---- 收藏消息 ----
async function openFavorites() {
  let favorites = [];
  try { favorites = (await api('/api/favorites')).favorites; } catch (e) { toast(e.message); return; }
  openModal(`<h2>☆ 收藏消息</h2><div class="sub">消息下面点「☆ 收藏」就能收进来。</div>
    <div>${favorites.length ? favorites.map(f => `
      <div class="account-row"><div class="grow">
        <div class="name">${f.sisterId ? avatarHtml(sister(f.sisterId)) : ''} ${escapeHtml(f.name || '')}
          <span class="meta">${fmtTime(new Date(f.createdAt).getTime())}</span></div>
        <div class="meta fav-text">${escapeHtml(f.text.slice(0, 300))}${f.text.length > 300 ? '…' : ''}</div></div>
        <button class="btn btn-ghost" data-fav-copy="${f.id}">复制</button>
        ${f.sisterId ? `<button class="btn btn-ghost" data-fav-jump="${f.id}">去对话</button>` : ''}
        <button class="btn btn-danger" data-fav-del="${f.id}">删</button></div>`).join('')
      : '<div class="session-empty">还没有收藏</div>'}</div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-fav-copy]').forEach(b => b.onclick = () => {
    navigator.clipboard?.writeText(favorites.find(f => f.id === b.dataset.favCopy).text);
    toast('已复制');
  });
  document.querySelectorAll('[data-fav-jump]').forEach(b => b.onclick = async () => {
    const f = favorites.find(x => x.id === b.dataset.favJump);
    closeModal();
    if (f.sessionId) { currentSession[f.sisterId] = f.sessionId; chatCache.setCurrent(f.sisterId, f.sessionId); }
    await selectView(f.sisterId);
    highlightMessage(f.text.slice(0, 24));
  });
  document.querySelectorAll('[data-fav-del]').forEach(b => b.onclick = async () => {
    await api('/api/favorites/' + b.dataset.favDel, { method: 'DELETE' });
    openFavorites();
  });
}
$('rail-favorites').onclick = () => openFavorites();
$('more-favorites').onclick = () => { closeOverlays(); openFavorites(); };

// ---- 定时消息 ----
async function openScheduled() {
  let items = [];
  try { items = (await api('/api/scheduled')).scheduled; } catch (e) { toast(e.message); return; }
  const targetName = t => t === 'group' ? '小筑群聊（三位姐姐）' : sister(t)?.name || t;
  openModal(`<h2>⏰ 定时消息</h2>
    <div class="sub">到点服务器自动发给姐姐（老公不用开着小筑），发完推一条通知。适合早安、提醒、定时汇报。</div>
    <div>${items.length ? items.map(it => `
      <div class="account-row"><div class="grow">
        <div class="name">${escapeHtml(it.text.slice(0, 60))}</div>
        <div class="meta">${targetName(it.target)} · ${new Date(it.at).toLocaleString('zh-CN')}
          · ${it.repeat === 'daily' ? '每天' : it.repeat === 'weekly' ? '每周' : '一次'}
          ${it.enabled ? '' : '· 已停用'}${it.lastResult ? '<br>上次：' + escapeHtml(it.lastResult) : ''}</div></div>
        <button class="btn btn-ghost" data-sched-toggle="${it.id}">${it.enabled ? '停用' : '启用'}</button>
        <button class="btn btn-danger" data-sched-del="${it.id}">删</button></div>`).join('')
      : '<div class="session-empty">还没有定时消息</div>'}</div>
    <textarea id="sched-text" rows="3" placeholder="到点要发的内容…"></textarea>
    <div class="notify-key-row wrap">
      <select id="sched-target" class="mode-select">
        <option value="group">群聊（三位）</option>
        ${SISTERS.map(s => `<option value="${s.id}">${s.name}</option>`).join('')}
      </select>
      <input id="sched-at" type="datetime-local" class="modal-input">
      <select id="sched-repeat" class="mode-select">
        <option value="once">一次</option><option value="daily">每天</option><option value="weekly">每周</option>
      </select>
    </div>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="sched-new">＋ 添加定时消息</button>
      <span class="grow"></span>
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  const at = $('sched-at');
  const soon = new Date(Date.now() + 3600e3);
  soon.setMinutes(0, 0, 0);
  at.value = new Date(soon.getTime() - soon.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
  document.querySelectorAll('[data-sched-toggle]').forEach(b => b.onclick = async () => {
    const it = items.find(x => x.id === b.dataset.schedToggle);
    await api('/api/scheduled/' + it.id, { method: 'PUT', body: JSON.stringify({ enabled: !it.enabled }) });
    openScheduled();
  });
  document.querySelectorAll('[data-sched-del]').forEach(b => b.onclick = async () => {
    if (!confirm('删除这条定时消息？')) return;
    await api('/api/scheduled/' + b.dataset.schedDel, { method: 'DELETE' });
    openScheduled();
  });
  $('sched-new').onclick = async () => {
    try {
      await api('/api/scheduled', { method: 'POST', body: JSON.stringify({
        text: $('sched-text').value, target: $('sched-target').value,
        at: new Date($('sched-at').value).toISOString(), repeat: $('sched-repeat').value }) });
      toast('定时消息已添加'); openScheduled();
    } catch (e) { toast('添加失败：' + e.message); }
  };
}
$('rail-scheduled').onclick = () => openScheduled();
$('more-scheduled').onclick = () => { closeOverlays(); openScheduled(); };

// ---- 姐妹状态页 + 用量统计 ----
async function openStatusBoard() {
  openModal('<h2>❀ 姐妹状态</h2><div class="session-empty">正在汇总…</div>');
  try {
    const data = await api('/api/status-board');
    const maxSends = Math.max(1, ...data.usage.map(d =>
      SISTERS.reduce((n, s) => n + (d[s.id]?.sends || 0), 0)));
    const bars = data.usage.map(d => {
      const total = SISTERS.reduce((n, s) => n + (d[s.id]?.sends || 0), 0);
      return `<div class="usage-col" title="${d.day}：${total} 条">
        <div class="usage-bar" style="height:${Math.max(3, total / maxSends * 64)}px"></div>
        <div class="usage-day">${d.day.slice(8)}</div></div>`;
    }).join('');
    openModal(`<h2>❀ 姐妹状态与用量</h2>
      <div>${data.board.map(b => `
        <div class="account-row">${avatarHtml(sister(b.id))}<div class="grow">
          <div class="name">${b.name} <span class="meta">${b.hasCookie ? statusText(b) : '未导入 Cookie'}</span></div>
          <div class="meta">${b.quota ? escapeHtml(b.quota.planLabel + ' ' + b.quota.value + ' · ' + (b.quota.subtext || '')) : '额度暂无'}
            ${b.sessionCount != null ? ` · ${b.sessionCount} 个对话` : ''}
            ${b.recent ? `<br>最近：${escapeHtml(b.recent.title || '')}` : ''}</div>
          ${b.quota?.usedPercent != null ? `<div class="quota-bar"><div style="width:${100 - b.quota.usedPercent}%"></div></div>` : ''}
        </div>
        <button class="btn btn-ghost" data-board-go="${b.id}">去聊天</button></div>`).join('')}</div>
      <div class="side-section">近 14 天小筑发送量（姐妹回复条数）</div>
      <div class="usage-chart">${bars}</div>
      <div class="meta">记忆卡 ${data.memoryCards} 张 · 收藏 ${data.favorites} 条 · 定时消息 ${data.scheduled} 条启用中</div>
      <div class="modal-actions wrap">
        <button class="btn btn-ghost" id="board-favorites">☆ 收藏</button>
        <button class="btn btn-ghost" id="board-scheduled">⏰ 定时消息</button>
        <button class="btn btn-ghost" id="board-prompts">⚡ 快捷指令</button>
        <span class="grow"></span>
        <button class="btn btn-primary" onclick="closeModal()">关闭</button></div>`);
    document.querySelectorAll('[data-board-go]').forEach(b => b.onclick = () => {
      closeModal(); selectView(b.dataset.boardGo);
    });
    $('board-favorites').onclick = openFavorites;
    $('board-scheduled').onclick = openScheduled;
    $('board-prompts').onclick = openPromptPicker;
  } catch (e) { toast('状态汇总失败：' + e.message); closeModal(); }
}
$('rail-status').onclick = openStatusBoard;
