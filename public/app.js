const $ = id => document.getElementById(id);
const SISTERS = [
  { id: 'takagi', name: 'Takagi', desc: '棕发高马尾姐姐', av: 'av-takagi', initial: 'T', img: '/avatars/takagi.jpg', provider: 'muse' },
  { id: 'moli', name: '墨璃', desc: '墨色长发', av: 'av-moli', initial: '璃', img: '/avatars/moli.jpg', provider: 'muse' },
  { id: 'xiaolin', name: '小凛', desc: '黑长发侧麻花辫', av: 'av-xiaolin', initial: '凛', img: '/avatars/xiaolin.jpg', provider: 'muse' },
  // External members: no muse.ai cookie. The backend accountState gives
  // provider + status (ok / not-configured / not-logged-in); they stay
  // clickable and sendable, and the backend states any degradation.
  { id: 'lingshuang', name: '凌霜', desc: 'Codex 前辈 · 棕长发', av: 'av-lingshuang', initial: '凌', img: '/avatars/lingshuang.jpg', provider: 'codex', external: true },
  { id: 'mingyue', name: '溟月', desc: 'DeepSeek · 短发波波头', av: 'av-mingyue', initial: '溟', img: '/avatars/mingyue.jpg', provider: 'deepseek', external: true },
];
let accounts = {};
const PROVIDER_LABEL = { muse: 'Muse', codex: 'Codex', deepseek: 'DeepSeek' };
function isExternal(id) { return !!sister(id)?.external; }
function providerLabel(id, a) {
  return PROVIDER_LABEL[a?.provider || sister(id)?.provider] || '';
}
// Display label for an account row/subtitle: external members never read
// as 未导入 just because hasCookie is false.
function accountLabel(s, a, unimported = '未导入') {
  return (s.external || a?.hasCookie) ? statusText(a, s.id) : unimported;
}
// Background sync (warm-up / history heal / post-group refresh) only for
// accounts that can actually answer; a not-ready external member is
// skipped quietly instead of failing every sync round. Sending to her
// is still allowed — the backend replies with the explicit degradation.
// Backend accountState status is 'ok' when ready; tolerate 'ready' too.
function isReady(a) { return a?.status === 'ok' || a?.status === 'ready'; }
function canSync(id) {
  const a = accounts[id] || {};
  return isExternal(id) ? isReady(a) : !!a.hasCookie;
}
// All localStorage access goes through safeStore: private mode / quota /
// disabled storage must never throw into the UI.
const safeStore = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  remove(k) { try { localStorage.removeItem(k); } catch {} },
};
const safeSession = {
  get(k, d = null) { try { const v = sessionStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
};
const deviceId = (() => {
  let id = safeStore.get('sisters-device-id');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID()
      : 'dev-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
    safeStore.set('sisters-device-id', id);
  }
  return id;
})();
// Instant-render cache: session lists + histories + group chat in localStorage.
// Render cached first, refresh in background; never blank on switch.
const chatCache = SistersCache.createCache((() => {
  try { return window.localStorage; } catch { return null; }
})());
let view = chatCache.getView() || 'takagi'; // sister id or 'group'
// Slim nav: the five sisters share one 成员 entry (rail + tab bar); it
// shows the current/last single-chat sister's avatar + summed badge.
let lastSingleView = SISTERS.some(s => s.id === view) ? view : 'takagi';
let currentSession = { ...chatCache.getCurrent() }; // sisterId -> sessionId
let sessionsCache = {};
let showArchived = false;
for (const s of SISTERS) {
  const cached = chatCache.getSessions(s.id);
  if (cached) sessionsCache[s.id] = cached;
}
let clearEpoch = 0;
function applyChatClears(markers) {
  if (!chatCache.applyClears(markers)) return;
  clearEpoch++;
  renderedKey = null;
  if (markers.all || markers.group) lastGroupReplies = {};
}
// ---- Sakura chat prefs: pin / mute / status / quote / recall (local) ----
const loadJsonSet = k => { try { return new Set(JSON.parse(safeStore.get(k) || '[]')); } catch { return new Set(); } };
let pinnedChats = loadJsonSet('sakura-pinned-chats');
let mutedChats = loadJsonSet('sakura-muted-chats');
let statusOverrides = (() => { try { return JSON.parse(safeStore.get('sakura-status') || '{}'); } catch { return {}; } })();
let recalledKeys = loadJsonSet('sakura-recalled');
let pendingQuote = null; // {view, name, text}
// ---- 微信式资料层（服务端同步、跨设备；本机只作缓存 + 离线队列）----
// 状态/签名/挂件/生日/群昵称/群公告/纪念日/表情收藏/皮肤/聊天背景/投票
// 的真相源在服务端 data/prefs.json（/api/prefs，登录门禁）：先按本机
// 缓存即时渲染，登录后拉服务端覆盖；改动先落缓存、再只 PUT 改动的分区
// （别的设备改的分区不被冲掉）；推失败记 dirty 分区，联网/回前台补推。
// 首次打开把本机旧值走 /api/prefs/migrate 合并上去（服务端已有值优先、
// 列表并集，每台设备只迁一次，已删除的不会被旧缓存复活）。
const WX_KEY = 'sakura-wechat-v1';
const wxDefaults = () => ({ profiles: {}, anniversaries: [], stickers: [],
  groupAnnounce: '', skin: 'auto', uiSkin: 'a', chatBg: {}, votes: {} });
let wxData = (() => {
  try {
    const d = JSON.parse(safeStore.get(WX_KEY) || '{}');
    return { ...wxDefaults(), ...(d && typeof d === 'object' ? d : {}) };
  } catch { return wxDefaults(); }
})();
document.body.dataset.uiskin = ['a','b','c'].includes(wxData.uiSkin) ? wxData.uiSkin : 'a';
const PREF_SECTIONS = ['profiles', 'anniversaries', 'stickers',
  'groupAnnounce', 'skin', 'uiSkin', 'chatBg', 'votes', 'statusOverrides'];
const prefsDoc = () => ({ ...wxData, statusOverrides });
const prefsClone = v => JSON.parse(JSON.stringify(v));
// 首次拉取完成前的改动以开机快照为基准算 dirty，不拿旧缓存冲服务端。
const prefsBootSnapshot = prefsClone(prefsDoc());
let prefsSynced = null;   // 服务端已确认的整份资料
let prefsRevision = 0;
let prefsLoaded = false;  // 首次拉取/迁移完成前不推
let prefsLoading = false, prefsSyncing = false, prefsSyncTimer = 0;
let prefsSyncWarned = false, prefsRefreshAt = 0;
function wxCache() {
  safeStore.set(WX_KEY, JSON.stringify(wxData));
  safeStore.set('sakura-status', JSON.stringify(statusOverrides));
}
function wxSave() { wxCache(); schedulePrefsSync(); }
function dirtySections() {
  try {
    const v = JSON.parse(safeStore.get('sakura-prefs-dirty') || '[]');
    return Array.isArray(v) ? v.filter(x => PREF_SECTIONS.includes(x)) : [];
  } catch { return []; }
}
function setDirtySections(list) {
  const uniq = [...new Set(list)];
  if (uniq.length) safeStore.set('sakura-prefs-dirty', JSON.stringify(uniq));
  else safeStore.remove('sakura-prefs-dirty');
}
function changedSections() {
  const base = prefsSynced || prefsBootSnapshot;
  const doc = prefsDoc();
  return PREF_SECTIONS.filter(sec =>
    JSON.stringify(doc[sec]) !== JSON.stringify(base[sec]));
}
function adoptPrefsSection(sec, value) {
  if (sec === 'statusOverrides') statusOverrides = prefsClone(value || {});
  else wxData[sec] = prefsClone(value);
}
function adoptPrefs(prefs, revision) {
  const doc = { ...wxDefaults(), statusOverrides: {}, ...(prefs || {}) };
  wxData = { profiles: doc.profiles, anniversaries: doc.anniversaries,
    stickers: doc.stickers, groupAnnounce: doc.groupAnnounce,
    skin: doc.skin, uiSkin: doc.uiSkin || 'a', chatBg: doc.chatBg, votes: doc.votes };
  statusOverrides = doc.statusOverrides || {};
  prefsSynced = prefsClone(doc);
  prefsRevision = revision || 0;
  wxCache();
}
function renderPrefsUi() {
  renderRail(); renderSide(); renderMainStatus();
  applySkin(); applyChatBg(); renderGroupAnnounce();
}
function schedulePrefsSync() {
  if (!prefsLoaded) {
    setDirtySections([...dirtySections(), ...changedSections()]);
    return;
  }
  clearTimeout(prefsSyncTimer);
  prefsSyncTimer = setTimeout(syncPrefs, 250);
}
async function syncPrefs() {
  if (prefsSyncing || !prefsLoaded) return;
  const changed = changedSections();
  if (!changed.length) { setDirtySections([]); return; }
  setDirtySections(changed);
  prefsSyncing = true;
  const doc = prefsDoc(), sent = {};
  for (const sec of changed) sent[sec] = prefsClone(doc[sec]);
  let ok = false;
  try {
    const r = await api('/api/prefs', { method: 'PUT', retries: 2,
      timeoutMs: 10000, body: JSON.stringify(sent) });
    prefsSynced = prefsClone(r.prefs); prefsRevision = r.revision;
    // 服务端规范化修剪过的值（空字段等）：本机没再改就以服务端为准，
    // 免得同一分区反复推。
    let adopted = false;
    for (const sec of changed) {
      if (JSON.stringify(prefsDoc()[sec]) === JSON.stringify(sent[sec]) &&
          JSON.stringify(r.prefs[sec]) !== JSON.stringify(sent[sec])) {
        adoptPrefsSection(sec, r.prefs[sec]); adopted = true;
      }
    }
    if (adopted) { wxCache(); renderPrefsUi(); }
    setDirtySections(changedSections());
    prefsSyncWarned = false; ok = true;
  } catch (e) {
    setDirtySections([...dirtySections(), ...changed]);
    if (!prefsSyncWarned && e.status !== 401) {
      prefsSyncWarned = true;
      toast('资料已存本机，联网后会自动同步到其他设备');
    }
  } finally { prefsSyncing = false; }
  if (ok && changedSections().length) schedulePrefsSync(); // 推送期间又改了
}
function prefsMeaningful(doc) {
  return JSON.stringify(doc) !== JSON.stringify(
    { ...wxDefaults(), statusOverrides: {} });
}
async function loadPrefs() {
  if (prefsLoading) return;
  prefsLoading = true;
  try {
    const dirty = dirtySections();
    const localDoc = prefsClone(prefsDoc());
    const migrate = () => api('/api/prefs/migrate', { method: 'POST',
      retries: 2, timeoutMs: 10000,
      body: JSON.stringify({ deviceId, prefs: localDoc }) });
    let r;
    if (safeStore.get('sakura-prefs-migrated') !== '1') {
      r = await migrate(); // 首次：本机旧值合并上服务端
    } else {
      r = await api('/api/prefs', { retries: 1, timeoutMs: 10000 });
      // 服务端还没有资料（新部署/数据重置）：本机旧值迁上去，
      // 不能被服务端的空值覆盖掉。
      if (!r.revision && prefsMeaningful(localDoc)) r = await migrate();
    }
    adoptPrefs(r.prefs, r.revision);
    // 上次没推成功 / 拉取前刚改的分区以本机为准，其余以服务端为准。
    for (const sec of dirty) adoptPrefsSection(sec, localDoc[sec]);
    if (dirty.length) wxCache();
    safeStore.set('sakura-prefs-migrated', '1');
    prefsLoaded = true;
    renderPrefsUi();
    if (changedSections().length) schedulePrefsSync();
    else setDirtySections([]);
  } catch (e) {
    // 拉不到先用本机缓存；迁移/dirty 标记都不动，回前台/联网再试。
  } finally { prefsLoading = false; }
}
// 回到前台时看一眼别的设备有没有改过（有未推改动则先推自己的）。
async function refreshPrefs() {
  if (!appBooted) return;
  if (!prefsLoaded) { loadPrefs(); return; }
  if (prefsSyncing) return;
  if (changedSections().length) { schedulePrefsSync(); return; }
  if (Date.now() - prefsRefreshAt < 10000) return;
  prefsRefreshAt = Date.now();
  try {
    const r = await api('/api/prefs', { retries: 1, timeoutMs: 8000 });
    if (r.revision !== prefsRevision && !changedSections().length) {
      adoptPrefs(r.prefs, r.revision); renderPrefsUi();
    }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshPrefs();
});
window.addEventListener('focus', refreshPrefs);
window.addEventListener('online', refreshPrefs);
const wxProfile = id => wxData.profiles[id] || {};
function wxSetProfile(id, patch) {
  wxData.profiles[id] = { ...wxProfile(id), ...patch }; wxSave();
  return wxData.profiles[id];
}
const pendantOf = id => wxProfile(id).pendant || '';
const groupNickOf = id => (wxProfile(id).groupNick || '').trim();
const displayName = (id, inGroup) =>
  (inGroup && groupNickOf(id)) || sister(id)?.name || id;
let busyView = null;
const saveSet = (k, set) => safeStore.set(k, JSON.stringify([...set].slice(-200)));
function toggleInSet(set, key, storeKey) {
  if (set.has(key)) set.delete(key); else set.add(key);
  saveSet(storeKey, set); return set.has(key);
}
function presenceFor(id) {
  const a = accounts[id] || {};
  return SakuraChat.presenceStatus({ override: statusOverrides[id],
    ready: isReady(a), busy: busy && (busyView === id || busyView === 'group') });
}
function badgeHtml(count, muted) {
  const b = SakuraChat.badgeFor(count, muted);
  if (b.label) return `<span class="badge">${b.label}</span>`;
  if (b.dot) return '<span class="badge badge-muted" aria-label="免打扰未读"></span>';
  return '';
}
function renderMainStatus() {
  const el = $('main-status'); if (!el) return;
  if (view === 'group') { el.textContent = ''; el.className = 'status-pill hidden'; return; }
  const st = presenceFor(view);
  el.textContent = st.label;
  el.className = 'status-pill status-' + st.key;
}
$('chat-menu').onclick = openChatMenu;
// 微信聊天详情页（老公 12-26：照微信样子、圆形头像）：整页、圆形
// 头像格+名字+加号、圆角卡片分组整行、真开关；红包/转账/拍一拍/
// 位置是发送动作，归加号面板/双击头像，不进详情页。
const wxSwitch = (id, on, label) =>
  `<button class="wx-row" id="${id}" role="switch" aria-checked="${!!on}" aria-label="${label}">
     <span class="wx-row-label">${label}</span>
     <span class="wx-switch${on ? ' on' : ''}" aria-hidden="true"><i></i></span></button>`;
const wxRow = (id, label, value = '') =>
  `<button class="wx-row" id="${id}"><span class="wx-row-label">${label}</span>
     ${value ? `<span class="wx-row-value">${escapeHtml(value)}</span>` : ''}
     <span class="wx-chev" aria-hidden="true">›</span></button>`;
function openChatMenu() {
  const isGroup = view === 'group';
  const title = isGroup ? SakuraChat.BRAND.group : sister(view).name;
  const pinned = pinnedChats.has(view), muted = mutedChats.has(view);
  const st = isGroup ? null : presenceFor(view);
  const members = isGroup ? SISTERS : [sister(view)];
  const memberCells = members.map(s =>
    `<button class="wx-member" data-detail-member="${s.id}" aria-label="看${escapeHtml(s.name)}的资料">
       <span class="wx-member-av">${avatarHtml(s)}</span>
       <span class="wx-member-name">${escapeHtml(displayName(s.id, isGroup))}</span></button>`).join('') +
    (isGroup ? `<button class="wx-member" data-detail-member="me" aria-label="我的资料">
       <span class="wx-member-av">${myAvatarHtml()}</span>
       <span class="wx-member-name">老公</span></button>` : '') +
    `<button class="wx-member wx-member-add" id="menu-add" aria-label="添加成员">
       <span class="wx-member-av wx-add-circle">＋</span>
       <span class="wx-member-name">&nbsp;</span></button>`;
  openModal(`<div class="chat-detail chat-detail-page">
    <div class="wx-detail-head">
      <button class="wx-back" id="menu-back" aria-label="返回">‹</button>
      <h2>${isGroup ? `群聊信息（${SISTERS.length + 1}）` : '聊天信息'}</h2>
      <span class="wx-head-spacer"></span>
    </div>
    <div class="wx-detail-scroll">
      <section class="wx-card wx-members-card"><div class="wx-members">${memberCells}</div></section>
      ${isGroup ? `<section class="wx-card">
        ${wxRow('menu-group-name', '群聊名称', title)}
        ${wxRow('menu-group', '群公告', wxData.groupAnnounce || '未设置')}
        ${wxRow('menu-group-nick', '我在本群的昵称', '老公')}
      </section>` : `<section class="wx-card">
        ${wxRow('menu-profile', '个人信息 / 她的朋友圈', st.label)}
        <div class="wx-row wx-row-static"><span class="wx-row-label">她的状态</span>
          <span class="wx-status-seg">${['', 'online', 'busy', 'sleep'].map(v =>
            `<button class="mini-btn ${(statusOverrides[view] || '') === v ? 'on' : ''}" data-status="${v}">${v ? SakuraChat.STATUS_LABEL[v] : '自动'}</button>`).join('')}</span></div>
      </section>`}
      <section class="wx-card">
        ${wxRow('menu-search', '查找聊天内容')}
      </section>
      <section class="wx-card">
        ${wxSwitch('menu-pin', pinned, '置顶聊天')}
        ${wxSwitch('menu-mute', muted, '消息免打扰')}
      </section>
      <section class="wx-card">
        ${wxRow('menu-bg', '设置当前聊天背景')}
        ${wxRow('menu-export', '导出当前对话')}
        ${isGroup ? wxRow('menu-distill', '沉淀结论') : ''}
      </section>
      <section class="wx-card">
        <button class="wx-row wx-row-danger" id="menu-clear">清空聊天记录</button>
      </section>
    </div></div>`);
  $('menu-back').onclick = closeModal;
  document.querySelectorAll('[data-detail-member]').forEach(b =>
    b.onclick = () => openProfile(b.dataset.detailMember));
  $('menu-add').onclick = () => toast(isGroup ? '五姐妹都在这个群里啦' : '想拉姐妹一起聊，去群聊吧');
  if ($('menu-profile')) $('menu-profile').onclick = () => openProfile(view);
  if ($('menu-group')) $('menu-group').onclick = () => openGroupDetail();
  if ($('menu-group-name')) $('menu-group-name').onclick = () =>
    toast('群名是 Sakura · 樱璃小筑，老公定的');
  if ($('menu-group-nick')) $('menu-group-nick').onclick = () => openProfile('me');
  $('menu-bg').onclick = () => openChatBg();
  $('menu-search').onclick = () => openSearch(isGroup ? 'all' : view);
  $('menu-export').onclick = () => openExport();
  if ($('menu-distill')) $('menu-distill').onclick = e => distillGroup(e.currentTarget);
  $('menu-pin').onclick = () => {
    const on = toggleInSet(pinnedChats, view, 'sakura-pinned-chats');
    renderRail(); toast(on ? '已置顶这个聊天' : '已取消置顶'); openChatMenu();
  };
  $('menu-mute').onclick = () => {
    const on = toggleInSet(mutedChats, view, 'sakura-muted-chats');
    renderRail(); toast(on ? '已免打扰：本机不再红点提醒' : '已取消免打扰'); openChatMenu();
  };
  document.querySelectorAll('[data-status]').forEach(b => b.onclick = () => {
    if (b.dataset.status) statusOverrides[view] = b.dataset.status;
    else delete statusOverrides[view];
    wxSave();
    renderMainStatus(); renderSide(); openChatMenu();
  });
  $('menu-clear').onclick = openClearChat;
}
$('clear-chat').onclick = openClearChat;
function openClearChat() {
  const target = view, sessionId = currentSession[target] || (isExternal(target) ? 'default' : null);
  const label = target === 'group' ? SakuraChat.BRAND.group : sister(target).name + '的当前对话';
  openModal(`<h2>清除聊天记录</h2><p>仅清除Sakura记录和缓存，保留姐妹账号记忆。</p>
    <button class="btn btn-danger" data-clear="${target}">清除${escapeHtml(label)}</button>
    <button class="btn" data-clear="all">清除所有单聊和群聊</button>`);
  document.querySelectorAll('[data-clear]').forEach(btn => btn.onclick = async () => {
    if (busy) return toast('请等本轮回复结束再清除');
    const scope = btn.dataset.clear;
    if (scope !== 'all' && scope !== 'group' && !sessionId)
      return toast('请先选择要清除的对话');
    if (!await askHouse('确定' + btn.textContent + '？清除后无法恢复。')) return;
    if (busy || view !== target || (scope !== 'all' && scope !== 'group' &&
        !isExternal(target) && currentSession[target] !== sessionId))
      return toast('对话状态已变化，请重新选择');
    btn.disabled = true;
    try {
      const { cleared } = await api('/api/chat/clear', { method: 'POST',
        body: JSON.stringify({ scope, sessionId }) });
      applyChatClears(cleared);
      $('messages').replaceChildren();
      selectView(view);
      toast('聊天记录已清除');
    } catch (e) { toast(friendlyNetError(e)); btn.disabled = false; }
  });
}
let renderSeq = 0; // guards async renders against fast view switching
let renderedKey = null; // view/session currently painted in #messages (incremental sync)
let followBottom = true; // pinned to bottom; user scrolling up unpins
let followRaf = 0;
let busy = false;
let nextSendForceTargetsNull = false; // broadcast: ignore @ routing once
let sharedData = { notes: [], skills: [] };
function loadStoredSet(key){try{const v=JSON.parse(safeStore.get(key)||'[]');return new Set(Array.isArray(v)?v.filter(x=>typeof x==='string'):[])}catch{return new Set()}}
let attachedNoteIds = loadStoredSet('sisters-attached-notes');
let sentSkillKeys = loadStoredSet('sisters-sent-skills');
let pendingAttachments = []; // current view's {localId,id,name,mime,size,kind,url,progress,error}
const attachmentsByView = Object.fromEntries(
  [...SISTERS.map(s => [s.id, []]), ['group', []]]); // per-view isolation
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
const freshUnread = () => Object.fromEntries(
  [...SISTERS.map(s => [s.id, 0]), ['group', 0]]);
let unread = freshUnread();
let approvalCounts = {};
let lastGroupReplies = {};
let ttsOn = safeStore.get('sisters-tts') === '1';
let groupMode = safeStore.get('sisters-group-mode') ||
  (safeStore.get('sisters-relay') === '1' ? 'relay' : 'parallel');
if (!['parallel','relay','review','commander'].includes(groupMode)) groupMode = 'parallel';
let groupLead = safeStore.get('sisters-group-lead') || 'lingshuang'; // 凌霜主开发，指挥官默认她主持
if (!SISTERS.some(s => s.id === groupLead)) groupLead = 'lingshuang';
let relayOn = groupMode === 'relay'; // legacy flag kept in sync
const GROUP_MODE_LABEL = { parallel: '并行：大家同时回', relay: '接力：依次回复，能互相接话',
  review: '评审流：其他人先答，主持评审汇总', commander: '指挥官：主持拆解指挥，其他人执行后汇总' };
let notifyState = { enabled: false, hasKey: false, keySource: null };
let deferredInstallPrompt = null;
const MAX_UPLOAD_MB = 100;

// Raw errors NEVER reach 老公: every surface goes through friendlyError.
function friendlyError(e, fallback) { return SakuraChat.friendlyError(e, fallback); }
function friendlyNetError(e) { return SakuraChat.friendlyError(e); }
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
let authExpired = false, appBooted = false, preservedDraft = null;
function resetPasswordField() {
  const input = $('login-password'), eye = $('login-eye');
  if (input) { input.value = ''; input.type = 'password'; }
  if (eye) {
    eye.querySelector('.eye-open')?.classList.remove('hidden');
    eye.querySelector('.eye-closed')?.classList.add('hidden');
    eye.setAttribute('aria-pressed', 'false');
    eye.title = '显示密码'; eye.setAttribute('aria-label', '显示密码');
  }
  $('caps-hint')?.classList.add('hidden');
}
// Logout / 401: wipe cached chats, stored drafts and message DOM so the
// next person at this browser sees nothing. A 401 keeps the in-progress
// composer draft in memory only, restored after re-login.
function clearSessionUi({ preserveDraft = false } = {}) {
  const box = $('composer');
  preservedDraft = preserveDraft && box?.value
    ? { view, text: box.value } : null;
  resetPasswordField();
  try { chatCache.clearAll(); } catch {}
  for (const v of [...SISTERS.map(x => x.id), 'group']) safeStore.remove(draftKey(v));
  sessionsCache = {}; currentSession = {};
  unread = freshUnread();
  approvalCards = {}; approvalCounts = {}; approvalStale = {};
  for (const list of Object.values(attachmentsByView))
    for (const a of list) { try { a.xhr?.abort(); } catch {} }
  for (const v of Object.keys(attachmentsByView)) attachmentsByView[v] = [];
  pendingAttachments = [];
  if (box) { box.value = ''; delete box.dataset.draftView; }
  const msgs = $('messages'); if (msgs) msgs.innerHTML = '';
  renderedKey = null;
  $('approval-area')?.classList.add('hidden');
  if ($('approval-area')) $('approval-area').innerHTML = '';
  sharedData = { notes: [], skills: [] };
  stopSpeak();
  closeAllOverlays({ fromPop: true });
  appBooted = false;
  showLogin();
}
function handleUnauthorized() {
  if (authExpired) return;
  authExpired = true;
  clearSessionUi({ preserveDraft: true });
  const err = $('login-error');
  if (err) err.textContent = '登录已过期，请重新输入密码（草稿已保留）';
}
async function api(path, opts = {}) {
  const { timeoutMs = 20000, retries, skipAuthRedirect, ...fetchOpts } = opts;
  const method = (fetchOpts.method || 'GET').toUpperCase();
  // Only idempotent reads auto-retry; writes rely on their own idempotency
  // keys (chat/group SSE) or explicit user action.
  const maxTry = retries ?? (method === 'GET' ? 5 : 1); // deploy/502 window: keep retrying reads
  let lastErr;
  for (let attempt = 0; attempt < maxTry; attempt++) {
    if (attempt) await sleepMs(Math.min(6000, 700 * 2 ** (attempt - 1)) + Math.random() * 300);
    try {
      const res = await fetch(path, { headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs), ...fetchOpts });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && !skipAuthRedirect) handleUnauthorized();
        const err = new Error(SakuraChat.friendlyError(
          { message: data.error, status: res.status, code: data.code }));
        err.status = res.status; err.code = data.code; err.rawMessage = data.error;
        if (![502, 503, 504].includes(res.status)) throw err;
        lastErr = err; continue; // deploy restart window: retry reads
      }
      return data;
    } catch (e) {
      if (e.code === 'ATTACHMENT_EXPIRED') throw e;
      if (e.status && ![502, 503, 504].includes(e.status)) throw e;
      lastErr = e;
    }
  }
  const err = new Error(SakuraChat.friendlyError(lastErr));
  err.status = lastErr?.status; err.code = lastErr?.code; err.cause = lastErr;
  throw err;
}
function hideBootSkeleton() { $('boot-skeleton')?.classList.add('hidden'); }
function showLogin() { hideBootSkeleton(); resetPasswordField();
  $('login').classList.remove('hidden'); $('app').classList.add('hidden');
  setTimeout(() => $('login-password')?.focus(), 60); }
function showBootOffline(message) {
  // Network / 5xx at boot is NOT a password problem: say so, offer retry,
  // and do not dump the user on the login form.
  $('login').classList.add('hidden'); $('app').classList.add('hidden');
  const sk = $('boot-skeleton'); sk?.classList.remove('hidden');
  const text = $('boot-text');
  if (text) text.textContent = message || '连不上Sakura服务器（网络或服务器更新中），不是密码问题';
  const retry = $('boot-retry');
  if (retry) { retry.classList.remove('hidden');
    retry.onclick = () => { retry.classList.add('hidden');
      if (text) text.textContent = '正在打开Sakura…';
      boot().catch(() => {}); }; }
}
function showApp() { hideBootSkeleton(); $('login').classList.add('hidden'); $('app').classList.remove('hidden'); }

let loginBusy = false;
$('login-form').addEventListener('submit', e => { e.preventDefault(); login(); });
$('login-password').addEventListener('input', () => { $('login-error').textContent = ''; });
for (const ev of ['keydown', 'keyup']) $('login-password').addEventListener(ev, e => {
  if (e.getModifierState) $('caps-hint').classList.toggle('hidden', !e.getModifierState('CapsLock'));
});
$('login-eye').onclick = () => {
  const input = $('login-password'), eye = $('login-eye');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  eye.querySelector('.eye-open').classList.toggle('hidden', show);
  eye.querySelector('.eye-closed').classList.toggle('hidden', !show);
  eye.setAttribute('aria-pressed', String(show));
  eye.title = show ? '隐藏密码' : '显示密码';
  eye.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  input.focus();
};
function shakeLogin() {
  const card = $('login-card');
  card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake');
}
async function login() {
  if (loginBusy) return;
  const password = $('login-password').value;
  if (!password) {
    $('login-error').textContent = '请输入访问密码';
    shakeLogin(); $('login-password').focus(); return;
  }
  loginBusy = true;
  const btn = $('login-btn');
  btn.disabled = true; btn.setAttribute('aria-busy', 'true');
  btn.querySelector('.login-spinner').classList.remove('hidden');
  $('login-btn-text').textContent = '正在进入…';
  $('login-error').textContent = '';
  try {
    await api('/api/login', { method: 'POST', skipAuthRedirect: true, body: JSON.stringify({ password }) });
    resetPasswordField(); authExpired = false;
    await boot();
  } catch (e) {
    $('login-error').textContent = e.status === 401
      ? '密码不对，再检查一下（注意大小写）'
      : e.status === 429 ? '尝试次数过多，请 10 分钟后再试'
      : '暂时进不去，请检查网络后重试';
    shakeLogin();
  } finally {
    loginBusy = false;
    btn.disabled = false; btn.removeAttribute('aria-busy');
    btn.querySelector('.login-spinner').classList.add('hidden');
    $('login-btn-text').textContent = '进入Sakura';
  }
}

async function boot() {
  const deepSister = new URLSearchParams(location.search).get('sister');
  if (deepSister && SISTERS.some(s => s.id === deepSister)) view = deepSister;
  if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  let state;
  try {
    state = await api('/api/state');
  } catch (e) {
    if (e.status === 401) { handleUnauthorized(); return; }
    if (appBooted) { toast('网络暂时连不上，先看缓存'); return; }
    showBootOffline(e.status >= 500
      ? 'Sakura服务正在更新，稍后会自动重试，不是密码问题'
      : '连不上Sakura服务器（网络问题），不是密码问题');
    return;
  }
  applyChatClears(state.cleared);
  authExpired = false; appBooted = true;
  accounts = Object.fromEntries(state.accounts.map(a => [a.id, a]));
  if (state.notify) notifyState = state.notify;
  showApp(); renderRail(); selectView(view);
  applySkin(); refreshMomentsNotify(); refreshCustomAvatars();
  setTimeout(warmMoments, 1500); // idle warm: moments opens instantly
  loadPrefs().finally(() => checkBirthdayReminders());
  if (preservedDraft) {
    const { view: dv, text } = preservedDraft; preservedDraft = null;
    safeStore.set(draftKey(dv), text);
    if (dv === view) restoreDraft(view);
    toast('草稿已恢复');
  }
  if (location.hash === '#tasks') openTasksPanel(); // task-card bubble link
  startPresence();
  loadShared(); pollApprovals(); updateTtsBtn();
  if (!window.__approvalTimer) window.__approvalTimer = setInterval(pollApprovals, 20000);
  warmUpAll(); // preload every sister so switching is instant
  scheduleWarm();
  // refresh quota/status in background for cookie accounts (external
  // members have no cookie; their provider status comes from /api/state)
  for (const s of SISTERS) if (accounts[s.id]?.hasCookie)
    api(`/api/accounts/${s.id}/validate`, { method: 'POST', body: '{}' })
      .then(a => { accounts[s.id] = { ...accounts[s.id], ...a }; renderRail(); renderSide(); }).catch(() => {});
}

function chatBadge(id) {
  const count = (unread[id] || 0) + (approvalCounts[id] || 0);
  return badgeHtml(count, mutedChats.has(id));
}
// Summed single-chat badge for the collapsed 成员 entry: a number while
// any sister with unread is unmuted, a muted dot when only muted chats
// have unread (same rule chatBadge applies per sister).
function membersBadge() {
  let total = 0, loud = 0;
  for (const s of SISTERS) {
    const n = (unread[s.id] || 0) + (approvalCounts[s.id] || 0);
    total += n;
    if (n && !mutedChats.has(s.id)) loud += n;
  }
  return badgeHtml(total, total > 0 && loud === 0);
}
function currentMember() {
  if (sister(view)) lastSingleView = view;
  return sister(lastSingleView) || SISTERS[0];
}
function renderRail() {
  const cur = currentMember();
  const rm = $('rail-members');
  if (rm) {
    rm.classList.toggle('active', view !== 'group');
    rm.title = `成员单聊 · 当前 ${cur.name}`;
    $('rail-members-av').innerHTML = avatarHtml(cur, membersBadge());
  }
  $('rail-group').classList.toggle('active', view === 'group');
  const gb = $('rail-group-badge'); if (gb) gb.innerHTML = chatBadge('group');
  renderMembersSheet();
  renderTabbar();
}

// 成员 picker sheet (shared by rail popover + mobile sheet): one row per
// sister, tap = enter her single chat. Pin/mute marks, presence and
// per-sister unread badges carry over from the old per-sister tabs.
function renderMembersSheet() {
  const el = $('members-list');
  if (!el) return;
  el.innerHTML = SakuraChat.sortChats(SISTERS, pinnedChats).map(s => {
    const st = presenceFor(s.id);
    const dot = chatBadge(s.id) ||
      `<span class="presence-dot presence-${st.key}" title="${st.label}"></span>`;
    const marks = (pinnedChats.has(s.id) ? '📌' : '') + (mutedChats.has(s.id) ? '🔕' : '');
    return `<button class="more-item member-item ${view === s.id ? 'active' : ''}" data-member="${s.id}" title="跟${s.name}单聊">
      ${avatarHtml(s, dot)}
      <span class="member-meta"><span class="member-name">${marks}${escapeHtml(s.name)}</span><span class="member-sub">${st.label}</span></span>
      ${view === s.id ? '<span class="member-cur">当前</span>' : ''}</button>`;
  }).join('');
  el.querySelectorAll('[data-member]').forEach(b =>
    b.onclick = () => { closeOverlays(); selectView(b.dataset.member); });
}

// 成员 = 微信式会话列表页 （老公 2026-12-26 纠正）: 五位成员每人一行
// （头像/名字/最后一条摘要/时间/未读），点一行进她的单聊。不是
// 选择器弹窗，也不直接跳上次成员；换人就在这页点行。通讯录是
// 联系人列表（资料/朋友圈），与这里分工清楚。
function memberChatSummary(s) {
  const hist = currentSession[s.id]
    ? chatCache.getHistory(s.id, currentSession[s.id]) : null;
  const last = hist && hist.length ? hist[hist.length - 1] : null;
  if (last) {
    const media = (last.media || [])[0];
    const text = (last.text || '').replace(/\s+/g, ' ').trim();
    const summary = text || (media
      ? (media.kind === 'audio' ? '[语音]' : media.kind === 'image' ? '[图片]'
        : media.kind === 'video' ? '[视频]' : '[文件]') : '');
    if (summary) return { summary: (last.role === 'user' || last.who === 'me' ? '我：' : '') + summary,
      ts: last.ts || null };
  }
  const sess = (sessionsCache[s.id] || [])
    .find(x => x.id === currentSession[s.id]) || (sessionsCache[s.id] || [])[0];
  return { summary: presenceFor(s.id).label, ts: sess?.updatedAt || null };
}
function chatListTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400e3);
  if (diff === 0) return hm;
  if (diff === 1) return '昨天';
  if (d.getFullYear() === now.getFullYear())
    return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });
}
function openMembersPage() {
  closeOverlays();
  const rows = SISTERS.map(s => ({ s, ...memberChatSummary(s) }))
    .sort((a, b) => (pinnedChats.has(b.s.id) - pinnedChats.has(a.s.id)) ||
      ((b.ts || 0) - (a.ts || 0)));
  openModal(`<div class="contacts-page members-page">
    <div class="page-bar"><button class="page-back" id="members-back" aria-label="返回">‹</button>
      <span class="page-title">成员</span></div>
    <div class="contacts-list chat-list">
      <button class="contact-row chat-row" id="members-my-moments" title="我的朋友圈">
        <span class="tab-more-icon">❀</span>
        <span class="grow chat-row-main"><span class="chat-row-top"><b>我的朋友圈</b>
        <span class="wx-dot more-dot hidden" id="members-moments-dot"></span></span>
        <span class="meta chat-row-summary">姐妹的新动态、点赞评论都在这里看</span></span></button>
      ${rows.map(({ s, summary, ts }) => `
      <button class="contact-row chat-row" data-chat-member="${s.id}"
        title="跟${escapeHtml(s.name)}单聊">${avatarHtml(s, chatBadge(s.id))}
        <span class="grow chat-row-main">
          <span class="chat-row-top"><b>${pinnedChats.has(s.id) ? '📌 ' : ''}${escapeHtml(s.name)}</b>
          <span class="meta chat-row-time">${chatListTime(ts)}</span></span>
          <span class="meta chat-row-summary">${mutedChats.has(s.id) ? '🔕 ' : ''}${escapeHtml(summary)}</span>
        </span></button>`).join('')}</div></div>`);
  $('members-back').onclick = () => closeModal();
  $('members-my-moments').onclick = () => openMoments('');
  paintMomentsDots();
  document.querySelectorAll('[data-chat-member]').forEach(b =>
    b.onclick = () => { closeModal(); selectView(b.dataset.chatMember); });
}

// Mobile bottom tab bar mirrors the rail: 成员 / 群聊 / 通讯录 / 更多
// (same badges / active state; 通讯录 + 更多 are static buttons).
function renderTabbar() {
  const cur = currentMember();
  const tm = $('tab-members');
  if (tm) {
    tm.classList.toggle('active', view !== 'group');
    tm.title = `成员单聊 · 当前 ${cur.name}`;
    $('tab-members-av').innerHTML = avatarHtml(cur, membersBadge());
  }
  $('tab-group').classList.toggle('active', view === 'group');
  $('tab-group-badge').innerHTML = chatBadge('group');
  try { paintMomentsDots(); } catch {} // 单聊顶部红点随当前姐妹变
}
const isMobile = () => window.matchMedia('(max-width:768px)').matches;
let overlayHistoryPushed = false, suppressPopClose = false, pendingHistoryConsume = null;
function anyOverlayOpen() {
  return document.body.classList.contains('drawer-open') ||
    document.body.classList.contains('more-open') ||
    document.body.classList.contains('members-open') ||
    !$('modal-mask')?.classList.contains('hidden') ||
    !$('lightbox')?.classList.contains('hidden');
}
function noteOverlayOpened() {
  // Reopened within the same tick (close -> open another modal): reuse
  // the history entry instead of back()+pushState() racing each other.
  if (pendingHistoryConsume) { clearTimeout(pendingHistoryConsume); pendingHistoryConsume = null; }
  if (overlayHistoryPushed) return;
  try { history.pushState({ yingliOverlay: 1 }, ''); overlayHistoryPushed = true; } catch {}
}
function closeOverlays() {
  document.body.classList.remove('drawer-open', 'more-open', 'members-open');
  $('tab-more')?.setAttribute('aria-expanded', 'false');
  $('rail-more')?.setAttribute('aria-expanded', 'false');
  $('tab-members')?.setAttribute('aria-expanded', 'false');
  $('rail-members')?.setAttribute('aria-expanded', 'false');
  $('drawer-btn')?.setAttribute('aria-expanded', 'false');
}
// Close drawer + more sheet + modal + lightbox and clear every scrim.
// Internal transitions (more sheet -> modal) keep the history entry so
// the back button still closes the modal; user closes consume it.
function closeAllOverlays({ keepHistory = false, fromPop = false } = {}) {
  const wasOpen = anyOverlayOpen();
  closeOverlays();
  $('modal-mask')?.classList.add('hidden');
  $('lightbox')?.classList.add('hidden');
  if (fromPop) { overlayHistoryPushed = false; return; }
  // Even if already closed (more-sheet action opened nothing), a pushed
  // history entry must still be consumed or back becomes a dead press.
  if (!wasOpen && !overlayHistoryPushed) return;
  if (!keepHistory && overlayHistoryPushed && !pendingHistoryConsume) {
    pendingHistoryConsume = setTimeout(() => {
      pendingHistoryConsume = null;
      if (anyOverlayOpen() || !overlayHistoryPushed) return;
      overlayHistoryPushed = false; suppressPopClose = true;
      try { history.back(); } catch { suppressPopClose = false; }
    }, 60);
  }
}

// Drawer portal: sidebar lives inside #app, scrim is a body-level sibling.
// On iOS Safari the scrim's backdrop-filter composites over the drawer
// (whole page incl. conversation list blurred) despite z-index 60 > 58,
// because they sit in different stacking contexts. At drawer widths move
// the sidebar to body level so z-order is honoured; restore on desktop.
const drawerMq = window.matchMedia('(max-width:900px)');
function placeDrawer() {
  const sidebar = document.querySelector('.sidebar');
  const appEl = $('app');
  if (!sidebar || !appEl) return;
  if (drawerMq.matches) {
    if (sidebar.parentElement !== document.body) document.body.appendChild(sidebar);
  } else if (sidebar.parentElement === document.body) {
    appEl.insertBefore(sidebar, appEl.querySelector('.main'));
    closeAllOverlays({ fromPop: true });
  }
}
drawerMq.addEventListener?.('change', placeDrawer);
placeDrawer();

// bfcache restore can resurrect body.drawer-open from before navigation,
// stranding the blurred scrim over the chat. Always start clean.
window.addEventListener('pageshow', () => closeAllOverlays({ fromPop: true }));
window.addEventListener('popstate', () => {
  if (suppressPopClose) { suppressPopClose = false; return; }
  if (anyOverlayOpen()) closeAllOverlays({ fromPop: true });
  else overlayHistoryPushed = false;
});

const APP_BUILD = '__BUILD__'; // stamped by server at serve time
// 自定义头像（老公+五姐妹，服务端存）：版本表本机缓存，启动后向服务端校准。
let customAvatars = (() => { try {
  return JSON.parse(safeStore.get('sakura-custom-avatars') || '{}') || {};
} catch { return {}; } })();
const customAvatarSrc = id => customAvatars[id]
  ? '/api/moments/profiles/' + id + '/avatar?v=' + customAvatars[id] : '';
function noteCustomAvatar(id, version) {
  if (version) customAvatars[id] = version; else delete customAvatars[id];
  safeStore.set('sakura-custom-avatars', JSON.stringify(customAvatars));
}
async function refreshCustomAvatars() {
  const ids = ['me', ...SISTERS.map(s => s.id)];
  const got = await Promise.all(ids.map(id =>
    api('/api/moments/profiles/' + id).then(r => [id, r.avatarVersion])
      .catch(() => [id, customAvatars[id]])));
  let changed = false;
  for (const [id, v] of got)
    if ((v || '') !== (customAvatars[id] || '')) { noteCustomAvatar(id, v); changed = true; }
  if (changed) { renderRail(); renderSide(); refreshMsgAvatars(); }
}
function sister(id) { return SISTERS.find(s => s.id === id); }
// 头像回退链（老公 15:15：墨璃头像看不到）：单层 background-image 一旦
// 自定义版本失效/接口 404 就整张空白且无从补救。改 <img> + onerror 逐级
// 回退：自定义头像 → 账号真头像接口 → 静态图 → 首字渐变底，任一层挂了
// 自动下一层，全站（聊天/成员/通讯录/资料/朋友圈/群聊）共用这一条链。
function avatarChainFor(id) {
  const chain = [customAvatarSrc(id)];
  if (id === 'me') {
    chain.push('/api/moments/profiles/me/avatar', '/portraits/me.svg');
  } else {
    const sis = sister(id);
    const v = accounts[id]?.avatarVersion;
    chain.push(`/api/accounts/${id}/avatar${v ? '?v=' + v : ''}`);
    if (sis?.img) chain.push(sis.img);
    if (['takagi', 'moli', 'xiaolin'].includes(id))
      chain.push('/portraits/' + id + '.svg');
  }
  return [...new Set(chain.filter(Boolean))];
}
function avatarImgHtml(id, name) {
  const chain = avatarChainFor(id);
  const rest = chain.slice(1).join('|');
  return `<img class="avatar-img" src="${escapeHtml(chain[0])}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" data-avatar-fallbacks="${escapeHtml(rest)}" onerror="avatarImgError(this)">`;
}
// inline onerror 入口：逐级换下一层，全挂才移除露首字（绝不空白一片）
window.avatarImgError = function (img) {
  const rest = (img.dataset.avatarFallbacks || '').split('|').filter(Boolean);
  if (!rest.length) { if (img.id === 'lightbox-img') { img.onerror = null; img.removeAttribute('src'); } else img.remove(); return; }
  img.dataset.avatarFallbacks = rest.slice(1).join('|');
  img.src = rest[0];
  const dl = document.getElementById('lightbox-download');
  if (dl && img.id === 'lightbox-img') dl.href = rest[0];
};
// 微信式点头像放大：资料页/朋友圈封面头像单击全屏看大图（黑底，
// 点任意处或 × 关闭，可保存大图）；聊天头像仍是单击进资料、双击拍一拍。
function openAvatarZoom(id) {
  const a = id === 'me' ? { name: '老公' } : (sister(id) || { name: id });
  const chain = avatarChainFor(id);
  openLightbox(chain[0], { fallbacks: chain.slice(1),
    downloadName: a.name + '的头像.jpg', alt: a.name + '的头像' });
}
function avatarHtml(s, extra = '') {
  const pendant = pendantOf(s.id);
  return `<span class="avatar ${s.av}">${s.initial}${avatarImgHtml(s.id, s.name)}${pendant ? `<span class="avatar-pendant" aria-hidden="true">${escapeHtml(pendant)}</span>` : ''}${extra}</span>`;
}
// 头像版本变化后，聊天里已渲染的气泡头像同步换新图（不用刷新页面）。
// 按 wrap 的 data-who 找对应成员重建头像节点，并恢复单击/双击绑定。
function refreshMsgAvatars() {
  document.querySelectorAll('.msg[data-who] > .avatar').forEach(av => {
    const who = av.parentElement?.dataset.who;
    const html = who === 'me' ? myAvatarHtml()
      : sister(who) ? avatarHtml(sister(who)) : '';
    if (!html) return;
    const t = document.createElement('template'); t.innerHTML = html;
    const fresh = t.content.firstElementChild;
    av.replaceWith(fresh);
    if (who === 'me') { fresh.title = '我的资料'; fresh.onclick = () => openProfile('me'); }
    else bindAvatarTap(fresh, who, sister(who).name);
  });
}
function myAvatarHtml() {
  const pendant = pendantOf('me');
  return `<span class="avatar av-group my-avatar">公${avatarImgHtml('me', '老公')}${pendant ? `<span class="avatar-pendant" aria-hidden="true">${escapeHtml(pendant)}</span>` : ''}</span>`;
}
function groupAvatarHtml(extra = '') {
  return `<span class="avatar av-group">群<img class="avatar-img" src="/avatars/group.jpg" alt="Sakura群聊" loading="lazy" data-avatar-fallbacks="/portraits/me.svg" onerror="avatarImgError(this)">${extra}</span>`;
}


async function selectView(v) {
  closeAllOverlays();
  followBottom = true; hideNewMsgPill();
  // Draft + attachments are per-view: stash the old view's, restore the
  // new view's, never carry one sister's files into another's chat.
  if (v !== view) {
    const box = $('composer');
    if (box && box.dataset.draftView === view) saveDraft();
    attachmentsByView[view] = pendingAttachments;
    if (pendingAttachments.length)
      toast('附件先留在' + (view === 'group' ? '群聊' : sister(view).name) + '，回来还在');
    pendingAttachments = attachmentsByView[v] || [];
  }
  view = v; unread[v] = 0; chatCache.setView(v);
  renderAttachTray();
  const seq = ++renderSeq;
  renderRail(); renderSide(); renderMainStatus(); renderQuoteBar();
  applyChatBg(); renderGroupAnnounce();
  $('group-mode-wrap').classList.toggle('hidden', v !== 'group');
  updateGroupModeUi();
  restoreDraft(v);
  updateMentionHint();
  renderApprovals();
  if (v === 'group') {
    $('main-title').textContent = SakuraChat.BRAND.group;
    renderMainStatus();
    $('composer').placeholder = '';
    const cachedGroup = chatCache.getGroup();
    lastGroupReplies = {};
    for (const m of cachedGroup) if (m.who && m.who !== 'me') lastGroupReplies[m.who] = m.text;
    $('messages').innerHTML = ''; renderedKey = 'group';
    if (cachedGroup.length) {
      for (const m of SistersCache.dedupeMessages(cachedGroup))
        addMsg(m.who === 'me' ? 'me' : m.who, m.text, { media: m.media, ts: m.ts, sisterId: m.who, clientMsgId: m.clientMsgId, id: m.id, turnId: m.turnId, stage: m.stage, seq: m.seq, pendingReply: m.pendingReply, options: m.options, noScroll: true });
      scrollBottom({ force: true, notify: false });
    } else {
      addSys('群聊模式：' + GROUP_MODE_LABEL[groupMode] + '。右上角可切换并行/接力/评审流/指挥官');
    }
    healGroupMedia(); // images that only exist in history heal on reopen
    return;
  }
  const s = sister(v), a = accounts[v] || {};
  $('main-title').textContent = s.name;
  renderMainStatus(); // status pill only — no intro/desc in header
  $('composer').placeholder = '';
  // Instant render from cache (if any) — no blank/loading flash on switch.
  const cachedHistory = currentSession[v] ? chatCache.getHistory(v, currentSession[v]) : null;
  if (cachedHistory && cachedHistory.length) renderHistoryMessages(v, cachedHistory);
  else $('messages').innerHTML = '';
  if (!s.external && !a.hasCookie) {
    if (!cachedHistory?.length)
      addSys(`还没有导入 ${s.name} 的 Cookie：先在浏览器里登录她的 muse.ai 账号，再用一键导入扩展选「${s.name}」导入，或点左下角「设置」手动导入`);
    return;
  }
  if (s.external && a.status && !isReady(a) && !cachedHistory?.length)
    addSys(`${s.name} ${statusText(a, v)}：可以直接发消息，她会明确告诉你还差哪一步，不会假装已连接`);
  if (a.status === 'expired')
    toast(`${s.name} 的登录已过期，显示的是缓存记录；重新导入 Cookie 即可恢复`);
  // Background refresh: sessions first (may pick a session), then history.
  await loadSessions(v, seq);
  if (seq !== renderSeq || view !== v) return;
  markSessionRead(v); renderSessionList(); // entering clears badge + persists cursor
  if (currentSession[v]) await loadHistory(v, seq);
  else if (!cachedHistory?.length && !(s.external && !isReady(a)))
    addSys(`选一个对话，或者点「新对话」跟 ${s.name} 聊`);
}

function renderHistoryMessages(id, messages, { preserveScroll = false, incremental = false } = {}) {
  const box = $('messages');
  const nearBottom = isNearBottom(box);
  const wasFollowing = followBottom || nearBottom;
  const prevTop = box.scrollTop;
  const key = id + ':' + (currentSession[id] || '');
  // Incremental sync (send reconcile / background warm): already-rendered
  // bubbles are updated in place by stable key, only genuinely new
  // messages append — old history never re-pops or resets scroll.
  const appendOnly = incremental && renderedKey === key && box.querySelector('.msg');
  if (!appendOnly) { box.innerHTML = ''; renderedKey = key; }
  if (!messages.length) { if (!appendOnly) addSys('这个对话还没有消息'); return; }
  const wrapsInOrder = [];
  for (const m of SistersCache.dedupeMessages(messages)) {
    const b = addMsg(m.role === 'user' || m.who === 'me' ? 'me' : (m.who || id), m.text,
      { media: m.media, ts: m.ts, sisterId: m.who || id, clientMsgId: m.clientMsgId,
        id: m.id, turnId: m.turnId, stage: m.stage, seq: m.seq,
        pendingReply: m.pendingReply, options: m.options, noScroll: true });
    if (b?._wrap) wrapsInOrder.push(b._wrap);
  }
  // Incremental render appends genuinely new bubbles at the bottom; an
  // OLD message syncing back must slot into its chronological place,
  // not strand below the user's newest message. Reorder DOM to match
  // the merged list when it differs (existing bubbles just move).
  if (appendOnly)
    // 只移动错位节点，无长度条件：旧气泡单独移回原位，不整列重排、
    // 不新弹额外气泡（见 SistersCache.reorderDomWraps）。
    SistersCache.reorderDomWraps(box, wrapsInOrder);
  if (!appendOnly && !preserveScroll) scrollBottom({ force: true, notify: false });
  else if (wasFollowing) scrollBottom();
  else { box.scrollTop = prevTop; if (appendOnly) showNewMsgPill(); }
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
function statusText(a, id) {
  const provider = a?.provider || sister(id)?.provider;
  const label = PROVIDER_LABEL[provider];
  if (a?.status === 'not-logged-in') return '待登录' + (label ? ' ' + label : '');
  if (a?.status === 'not-configured') return '待配置' + (label ? ' ' + label : '');
  // Defensive: an external member reported as no-cookie still reads as
  // her provider's setup step, never as 未导入.
  if (a?.status === 'no-cookie' && isExternal(id))
    return provider === 'codex' ? '待登录 Codex' : '待配置' + (label ? ' ' + label : '');
  return { ok: '正常', ready: '正常', expired: '登录已过期', error: '连接异常', unknown: '未验证', 'no-cookie': '未导入' }[a?.status]
    || a?.status || '未验证';
}

function renderSide() {
  const id = view === 'group' ? 'takagi' : view;
  const s = sister(id), a = accounts[id] || {};
  $('side-name').textContent = view === 'group' ? SakuraChat.BRAND.group : s.name;
  $('side-avatar').innerHTML = view === 'group' ? groupAvatarHtml() : avatarHtml(s);
  $('main-avatar').innerHTML = view === 'group' ? groupAvatarHtml() : avatarHtml(s);
  $('side-desc').textContent = view === 'group' ? '' : presenceFor(id).label;
  $('side-status').className = 'status-dot ' + (a.status || '');
  const q = a.quota;
  $('quota-label').textContent = q?.planLabel || (s.external ? providerLabel(id, a) : '额度');
  $('quota-value').textContent = q?.value || '—';
  $('quota-fill').style.width = (q?.usedPercent != null ? 100 - q.usedPercent : 0) + '%';
  $('quota-sub').textContent = q?.subtext || (s.external
    ? (isReady(a) ? '已连接，可以直接聊天' : statusText(a, id) + ' · 不用导入 Cookie')
    : !a.hasCookie ? '导入 Cookie 后显示'
    : a.checkedAt ? '额度暂未取到，稍后刷新重试' : '额度获取中…');
  renderSessionList();
}

// Entering a session clears its badge and persists the read cursor
// (upstream unread_count alone never clears from inside 小筑).
function markSessionRead(id, sessionId = currentSession[id], seq) {
  if (!id || !sessionId) return;
  const sess = (sessionsCache[id] || []).find(x => x.id === sessionId);
  chatCache.markRead(id, sessionId, sess, seq);
}
function renderSessionList() {
  const list = $('session-list');
  if (view === 'group') {
    const section = $('side-section'); if (section) section.textContent = '姐妹';
    list.innerHTML = SakuraChat.sortChats(SISTERS, pinnedChats).map(s => {
      return `<div class="session-item session-sister">${avatarHtml(s)}<span>${pinnedChats.has(s.id) ? '📌 ' : ''}${mutedChats.has(s.id) ? '🔕 ' : ''}${s.name} · ${presenceFor(s.id).label}</span></div>`;
    }).join('');
    return;
  }
  const sessions = sessionsCache[view];
  const section = $('side-section');
  if (!sessions) { list.innerHTML = '<div class="session-empty">加载中…</div>'; return; }
  if (!sessions.length) { list.innerHTML = '<div class="session-empty">暂无对话，点「新对话」开始</div>'; return; }
  const active = sessions.filter(s => !s.archived);
  const archived = sessions.filter(s => s.archived);
  if (section) section.textContent = `对话 · 共 ${active.length} 个（主聊天+旁聊）`;
  const item = s => {
    const badge = s.isPrimary ? '<span class="sess-badge primary">主聊天</span>'
      : s.isThread ? '<span class="sess-badge">旁聊</span>' : '';
    const unreadN = currentSession[view] === s.id ? 0
      : SistersCache.displayUnread(s, chatCache.getReadCursor(view, s.id));
    const unread = unreadN ? `<span class="sess-unread">${unreadN > 99 ? '99+' : unreadN}</span>` : '';
    const when = s.updatedAt ? new Date(s.updatedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';
    return `<button class="session-item ${currentSession[view] === s.id ? 'active' : ''}" data-session="${s.id}" title="${escapeHtml(s.title)}">
      <span class="sess-title">${s.pinned ? '📌 ' : ''}${escapeHtml(s.title)}</span>
      <span class="sess-meta">${badge}${when ? `<span class="sess-when">${when}</span>` : ''}${unread}</span></button>`;
  };
  list.innerHTML = active.map(item).join('') + (archived.length
    ? `<button class="session-archived-toggle" id="archived-toggle">${showArchived ? '▾' : '▸'} 已归档（${archived.length}）</button>`
      + (showArchived ? archived.map(item).join('') : '')
    : '');
  const tog = $('archived-toggle');
  if (tog) tog.onclick = () => { showArchived = !showArchived; renderSessionList(); };
  list.querySelectorAll('[data-session]').forEach(b => b.onclick = async () => {
    closeAllOverlays(); // opening a conversation force-clears drawer+scrim
    currentSession[view] = b.dataset.session;
    chatCache.setCurrent(view, b.dataset.session);
    markSessionRead(view, b.dataset.session);
    renderSessionList();
    const cached = chatCache.getHistory(view, b.dataset.session);
    if (cached && cached.length) renderHistoryMessages(view, cached);
    await loadHistory(view, ++renderSeq);
  });
}

async function loadSessions(id, seq, { quiet = false, markRead = false } = {}) {
  try {
    const { sessions } = await api(`/api/accounts/${id}/sessions`);
    sessionsCache[id] = sessions;
    chatCache.setSessions(id, sessions);
    if (markRead) markSessionRead(id);
    if (!currentSession[id] && sessions.length) {
      currentSession[id] = (sessions.find(x => x.isPrimary && !x.archived)
        || sessions.find(x => !x.archived) || sessions[0]).id;
      chatCache.setCurrent(id, sessions[0].id);
    }
    if (markRead) markSessionRead(id);
    return true;
  } catch (e) {
    // Keep cached list on failure (expired cookie etc.) — never wipe.
    if (!sessionsCache[id]) sessionsCache[id] = [];
    if (isExternal(id) && !isReady(accounts[id])) {
      // Not configured / not logged in yet: selectView already explained
      // it; a 刷新失败 toast on top would just mislead.
    } else if (e.code === 'account_auth') {
      accounts[id] = { ...accounts[id], status: 'expired' };
      renderRail();
      if (!quiet) toast(`${sister(id).name} 的登录已过期，显示缓存记录；重新登录后用扩展重新导入即可（不要退出账号）`);
    } else if (!quiet && (seq === undefined || seq === renderSeq)) {
      toast('刷新对话列表没成功，先看缓存，稍后自动重试');
    }
  }
  if (view === id) renderSessionList();
  return false;
}

// Group bubbles only received live SSE media; a sister's image that
// exists solely as a history entry (shown-item after her text) never
// rendered — not live, not on reopen. Pull each sister's current
// session history and merge missing media into matching group bubbles
// (caption match, dedupe keeps one). Throttled; failures stay silent.
let lastGroupHealAt = 0, groupHealing = false;
async function healGroupMedia(force = false) {
  const epoch = clearEpoch;
  if (groupHealing || busy) return;
  if (!force && Date.now() - lastGroupHealAt < 60000) return;
  if (!chatCache.getGroup().some(m => m.who && m.who !== 'me')) return;
  groupHealing = true; lastGroupHealAt = Date.now();
  try {
    for (const s of SISTERS) {
      if (!canSync(s.id)) continue;
      if (!currentSession[s.id]) await loadSessions(s.id, undefined, { quiet: true });
      const sid = currentSession[s.id];
      if (!sid) continue;
      const { messages } = await api(
        `/api/accounts/${s.id}/history?session_id=${encodeURIComponent(sid)}`).catch(() => ({ messages: [] }));
      if (epoch !== clearEpoch) return;
      if (!messages?.length) continue;
      const { messages: healed, changed } =
        SistersCache.healGroupMediaMessages(chatCache.getGroup(), s.id, messages);
      if (!changed.length) continue;
      chatCache.setGroup(healed);
      if (view === 'group' && !busy)
        for (const i of changed) {
          const m = healed[i];
          addMsg(m.who, m.text, { media: m.media, ts: m.ts, sisterId: m.who,
            clientMsgId: m.clientMsgId, id: m.id, turnId: m.turnId,
            stage: m.stage, seq: m.seq, options: m.options, noScroll: true });
        }
    }
  } catch {} finally { groupHealing = false; }
}

const historyRetryTimers = {};
function scheduleHistoryRetry(id, sessionId, attempt) {
  // Deploy restart window: proxy 502s for a few seconds. Retry quietly
  // with backoff instead of toasting 刷新历史失败原始报错 （老公 23:12).
  const delays = [3000, 8000, 20000, 45000];
  if (attempt >= delays.length) return false;
  clearTimeout(historyRetryTimers[id]);
  setSyncState('服务更新中，自动重试…');
  historyRetryTimers[id] = setTimeout(() => {
    if (currentSession[id] === sessionId)
      loadHistory(id, undefined, { quiet: true, attempt: attempt + 1 });
  }, delays[attempt]);
  return true;
}
async function loadHistory(id, seq, { quiet = false, attempt = 0 } = {}) {
  const sessionId = currentSession[id];
  if (!sessionId) return false;
  const epoch = clearEpoch;
  const cached = chatCache.getHistory(id, sessionId);
  const hadCache = !!(cached && cached.length);
  if (!hadCache && view === id)
    $('messages').innerHTML = '<div class="sys">加载历史记录…</div>';
  try {
    // Cursor-incremental: only ask for seq beyond what cache already has;
    // merge (never overwrite) so optimistic bubbles adopt server ids
    // instead of duplicating, and the cursor actually advances.
    const cursor = SistersCache.historyCursor(cached || []);
    // Overlap window: an image entry can land after the text entry that
    // advanced the cursor; a strict seq>cursor filter would never fetch
    // it. Merge dedupe makes refetching the tail harmless.
    const after = cursor.maxSeq != null ? `&after_seq=${cursor.maxSeq - 1000}` : '';
    let { messages: incoming, degraded } = await api(
      `/api/accounts/${id}/history?session_id=${encodeURIComponent(sessionId)}${after}`);
    // 溟月 M5 gap 检测: 窗口首条 seq 与本地游标不衔接（离线新增超
    // 窗口/缓存不连续）时全量补拉，绝不静默缺口。
    if (after && cursor.maxSeq != null && Array.isArray(incoming) && incoming.length) {
      // 溟月 M5: 分页循环补拉（limit 递增）直到与本地游标衔接或到上限
      for (const lim of [120, 300, 500]) {
        const seqs = incoming.map(x => x.seq).filter(Number.isFinite);
        if (!seqs.length || Math.min(...seqs) <= cursor.maxSeq + 1) break;
        const full = await api(`/api/accounts/${id}/history?session_id=${
          encodeURIComponent(sessionId)}&limit=${lim}`);
        if (Array.isArray(full.messages) && full.messages.length > incoming.length)
          incoming = full.messages;
        else break; // 到达最早边界仍不衔接: merge 后由下轮同步继续，不静默丢弃本地
      }
    }
    if (epoch !== clearEpoch) return false;
    if (degraded) scheduleHistoryRetry(id, sessionId, attempt);
    const fresh = SistersCache.messagesAfter(incoming, after ? cursor : null);
    const merged = SistersCache.mergeMessages(cached || [], incoming);
    const changed = !hadCache || chatCache.signature(merged) !== chatCache.signature(cached);
    chatCache.setHistory(id, sessionId, merged);
    const freshAssistant = SistersCache.countNewAssistant(fresh);
    if (changed && freshAssistant && view !== id && view !== 'group' && hadCache) {
      unread[id] = (unread[id] || 0) + freshAssistant; renderRail();
    }
    if (view === id && currentSession[id] === sessionId) {
      markSessionRead(id, sessionId, SistersCache.historyCursor(merged).maxSeq);
      if (unread[id]) { unread[id] = 0; renderRail(); }
      renderSessionList();
    }
    if (view === id && currentSession[id] === sessionId &&
        (seq === undefined || seq === renderSeq) && changed)
      renderHistoryMessages(id, merged, { preserveScroll: hadCache, incremental: hadCache });
    return true;
  } catch (e) {
    if (view !== id || currentSession[id] !== sessionId) return false;
    // Transient (proxy 502/503/504 during deploy, network, timeout):
    // keep showing cache, retry with backoff, no error toast. Only a
    // persistent failure after retries (or auth expiry) is surfaced.
    const transient = e.code !== 'account_auth' &&
      (!e.status || [502, 503, 504].includes(e.status));
    if (transient && scheduleHistoryRetry(id, sessionId, attempt))
      return false;
    if (hadCache) {
      if (!quiet || attempt > 0) toast(e.code === 'account_auth'
        ? `${sister(id).name} 登录已过期，显示缓存记录；重新导入 Cookie 即可`
        : '刷新历史没成功，先看缓存，稍后自动重试');
    } else if (!quiet || attempt > 0) {
      $('messages').innerHTML = '';
      addSys('历史记录暂时拉不到（' + friendlyError(e) + '），稍后会自动重试');
    }
    return false;
  }
}

let warming = false, warmFailStreak = 0;
const lastSyncSig = {}; // sisterId -> sessions signature at last history sync
function setSyncState(text, hideAfterMs = 0) {
  const el = $('sync-indicator'); if (!el) return;
  el.textContent = text; el.classList.remove('hidden');
  clearTimeout(setSyncState._t);
  if (hideAfterMs) setSyncState._t = setTimeout(() => el.classList.add('hidden'), hideAfterMs);
}
function scheduleWarm() {
  clearTimeout(window.__warmTimer);
  // 60s when healthy; back off to 2m/4m on repeated failure so a sick
  // server/network is not hammered. Hidden tabs pause entirely.
  const delay = Math.min(240000, 60000 * 2 ** Math.min(warmFailStreak, 2));
  window.__warmTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible' && !busy) await warmUpAll();
    scheduleWarm();
  }, delay);
  if (!window.__warmVis) {
    window.__warmVis = true;
    // 溟月审查 M6: 统一 resume 入口——切后台回来所有路径
    // (visibility/pageshow bfcache/focus/online) 走同一防抖串行锁，
    // warmUpAll 自带 warming 锁，重复触发只增量对账不重放。
    let resumeT = 0;
    const resumeSync = () => {
      if (document.visibilityState !== 'visible' || busy) return;
      const now = Date.now();
      if (now - resumeT < 3000) return;
      resumeT = now;
      warmUpAll();
    };
    document.addEventListener('visibilitychange', resumeSync);
    window.addEventListener('pageshow', resumeSync);
    window.addEventListener('focus', resumeSync);
    window.addEventListener('online', resumeSync);
  }
}
let warmPending = false;
async function warmUpAll() {
  // 溟月 M6: 并发调用不丢需求——置 pending，锁释放后补跑一轮
  if (warming) { warmPending = true; return; }
  if (document.visibilityState !== 'visible') return;
  warming = true;
  setSyncState('同步中…');
  const started = Date.now();
  try {
    // Sisters in parallel (staggered 300ms to avoid a thundering herd),
    // each step time-boxed by api() timeouts; history only refetched when
    // the session list actually changed (incremental sync).
    const jobs = SISTERS.filter(s => canSync(s.id)).map((s, i) =>
      (async () => {
        if (i) await sleepMs(i * 300);
        const before = JSON.stringify((sessionsCache[s.id] || [])
          .map(x => [x.id, x.updatedAt, x.unread]));
        const ok = await loadSessions(s.id, undefined, { quiet: true });
        const after = JSON.stringify((sessionsCache[s.id] || [])
          .map(x => [x.id, x.updatedAt, x.unread]));
        const changed = before !== after || lastSyncSig[s.id] !== after;
        if (ok && currentSession[s.id] && changed) {
          const hOk = await loadHistory(s.id, undefined, { quiet: true });
          if (hOk) lastSyncSig[s.id] = after;
          return hOk;
        }
        if (ok) lastSyncSig[s.id] = after;
        return ok;
      })());
    // Hard cap: indicator must settle even if a sister hangs.
    const results = await Promise.race([
      Promise.allSettled(jobs),
      sleepMs(30000).then(() => null),
    ]);
    const failed = !results || results.some(r => r.status === 'rejected' || r.value === false);
    warmFailStreak = failed ? warmFailStreak + 1 : 0;
    setSyncState(failed ? '同步未完成 · 先看缓存' : '已同步', failed ? 4000 : 1500);
  } catch {
    warmFailStreak++;
    setSyncState('同步未完成 · 先看缓存', 4000);
  } finally {
    warming = false;
    console.debug('[sync]', Date.now() - started, 'ms');
    if (warmPending) { warmPending = false; warmUpAll(); }
  }
}

$('new-chat').onclick = async () => {
  closeAllOverlays();
  if (view === 'group') return;
  try {
    const { sessionId } = await api(`/api/accounts/${view}/new-session`, { method: 'POST', body: '{}' });
    currentSession[view] = sessionId;
    chatCache.setCurrent(view, sessionId);
    sessionsCache[view] = [{ id: sessionId, title: '新对话' }, ...(sessionsCache[view] || [])];
    chatCache.setSessions(view, sessionsCache[view]);
    chatCache.setHistory(view, sessionId, []);
    renderSessionList();
    $('messages').innerHTML = ''; followBottom = true; hideNewMsgPill();
    addSys('新对话已创建');
  } catch (e) { addSys('创建失败：' + friendlyError(e)); }
};

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function addSys(text) {
  const d = document.createElement('div'); d.className = 'sys'; d.textContent = text;
  $('messages').appendChild(d); scrollBottom(); return d;
}
function fmtTime(ts) {
  // 原始发送时间：没有时间戳就留空，绝不拿现在时间冒充旧消息
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') +
    String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
// ---- Microsoft Fluent Emoji 3D（Teams 风格）----
// Fluent Emoji © Microsoft, MIT License。img 加载失败回退原生 glyph，
// 绝不裂图；alt/data-emoji 保留原 emoji，复制走 dataset.raw 原文不变。
window.__fluentFallback = img => {
  const span = document.createElement('span');
  span.className = 'fluent-fallback';
  span.textContent = img.dataset.emoji || img.alt || '';
  img.replaceWith(span);
};
function fluentImgHtml(emoji, cls = '') {
  const url = SakuraChat.fluentUrl(emoji);
  if (!url) return escapeHtml(emoji);
  return `<img class="fluent-emoji ${cls}" src="${url}" alt="${escapeHtml(emoji)}"
    data-emoji="${escapeHtml(emoji)}" loading="lazy" draggable="false"
    onerror="window.__fluentFallback(this)">`;
}
// 气泡内 emoji -> Fluent 图：只动文本节点，跳过代码/链接/选项按钮，
// markdown 结构与 dataset.raw 原文都不变（复制/收藏/引用照旧）。
function applyFluent(root) {
  if (!root || typeof Intl.Segmenter !== 'function') return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.parentElement?.closest(
      'code,pre,a,button,.option-card,.chat-card,.chat-card-money,script,style')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const seg = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  for (const node of nodes) {
    const text = node.textContent;
    if (!text || ![...seg.segment(text)].some(x =>
      SakuraChat.isEmojiCluster(x.segment))) continue;
    const frag = document.createDocumentFragment();
    for (const { segment } of seg.segment(text)) {
      const fluentSrc = SakuraChat.isEmojiCluster(segment)
        ? SakuraChat.fluentUrl(segment) : '';
      if (fluentSrc) {
        const img = document.createElement('img');
        img.className = 'fluent-emoji fluent-inline';
        img.src = fluentSrc;
        img.alt = segment; img.dataset.emoji = segment;
        img.loading = 'lazy'; img.draggable = false;
        img.onerror = () => window.__fluentFallback(img);
        frag.appendChild(img);
      } else frag.appendChild(document.createTextNode(segment));
    }
    node.replaceWith(frag);
  }
}
// 动作回执/卡片与回复内容分离（老公 12-26）：气泡只看内容，
// 拍一拍/表情包/相册/朋友圈等回执单独系统小条/卡片，标记原文剥离。
const ACTION_LINE_RE = /^(\[Sakura(?:拍一拍|表情包|红包|转账|位置|接龙|投票)\].*|🌸 (?:已|这条|想评论|签名|状态|群昵称|群公告|朋友圈这次|评论这次|这个标记).*|🖼 .*|❤️ .*|💬 .*|📢 .*)$/;
function splitActionText(text) {
  let s = String(text || '')
    .replace(/【朋友圈评论[:：][^】]*】[\s\S]*?【\/朋友圈评论】/g, '')
    .replace(/【朋友圈】[\s\S]*?【\/朋友圈】/g, '')
    .replace(/【相册】[\s\S]*?【\/相册】/g, '')
    .replace(/【私聊[:：][^】]*】[\s\S]*?【\/私聊】/g, '')
    .replace(/【(?:朋友圈)?点赞[:：][^】]*】/g, '')
    .replace(/【(?:红包|转账|拍一拍|位置|表情包|接龙|投票|签名|状态|群公告|群昵称)[:：][^】]*】/g, '');
  const actions = [], keep = [];
  for (const line of s.split('\n')) {
    const t = line.trim();
    if (t && ACTION_LINE_RE.test(t)) actions.push(t); else keep.push(line);
  }
  return { content: keep.join('\n').replace(/\n{3,}/g, '\n\n').trim(), actions };
}
function renderActionStrip(bubble, actions) {
  bubble.parentElement?.querySelector(':scope > .action-strip')?.remove();
  if (!actions.length || !bubble.parentElement) return;
  const strip = document.createElement('div');
  strip.className = 'action-strip';
  for (const line of actions) {
    if (SakuraChat.parseCard(line)) {
      const card = document.createElement('div');
      card.className = 'action-card';
      paintCard(card, line);
      strip.appendChild(card);
    } else {
      const d = document.createElement('div');
      d.className = 'sys action-sys'; d.textContent = line;
      strip.appendChild(d);
    }
  }
  bubble.after(strip);
}
// 单个/几个 emoji 就是大表情（微信式裸显示，不套气泡框）；
// 文字+emoji 混合仍是正常气泡。表情包卡片本来就裸显示。
function emojiOnlyClusters(content) {
  const t = String(content || '').trim();
  if (!t || t.length > 24) return null;
  let clusters;
  if (typeof Intl.Segmenter === 'function')
    clusters = [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(t)]
      .map(x => x.segment).filter(x => x.trim());
  else clusters = [...t].filter(x => x.trim());
  if (!clusters.length || clusters.length > 3) return null;
  return clusters.every(c => SakuraChat.isEmojiCluster(c)) ? clusters : null;
}
function setBubble(bubble, text) {
  bubble.dataset.raw = text || '';
  bubble.classList.remove('sticker-bubble', 'money-bubble', 'emoji-bubble', 'poke-bubble');
  const { content, actions } = splitActionText(text);
  renderActionStrip(bubble, actions);
  if (!content) {
    bubble.innerHTML = '';
    bubble.classList.add('hidden');
    return;
  }
  bubble.classList.remove('hidden');
  if (paintCard(bubble, content)) return;
  const emojiOnly = emojiOnlyClusters(content);
  if (emojiOnly) {
    bubble.classList.add('emoji-bubble');
    bubble.innerHTML = emojiOnly.map(c =>
      fluentImgHtml(c, 'emoji-big')).join('');
    return;
  }
  bubble.innerHTML = SistersMarkdown.renderMarkdown(content);
  applyFluent(bubble);
  bubble.querySelectorAll('.copy-code').forEach(btn => btn.onclick = () => {
    navigator.clipboard?.writeText(btn.closest('.code-block').querySelector('code').textContent);
    toast('代码已复制');
  });
  bubble.querySelectorAll('img.md-img').forEach(img => { img.onclick = () => openLightbox(img.src); img.onload = () => scheduleFollow(); });
  applyOptionStates();
}
// ---- 选项卡片：点选即把文案作为老公的回复发送（单聊/群聊一致） ----
// 已选记录按气泡原文哈希存 localStorage，刷新/重开仍标记已选；
// 老公在选项之后打过字（手动回复）则旧选项自动失效，不重复点。
function optionPickKey(raw) {
  let h = 5381; const s = String(raw || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36) + ':' + s.length;
}
function loadOptionPicks() {
  try { return JSON.parse(safeStore.get('sisters-option-picks') || '{}'); } catch { return {}; }
}
function applyOptionStates() {
  const picks = loadOptionPicks();
  for (const card of document.querySelectorAll('#messages .option-card')) {
    const wrap = card.closest('.msg');
    const raw = wrap?.querySelector('.bubble')?.dataset.raw || '';
    const picked = picks[optionPickKey(raw)];
    let answered = false;
    if (wrap) {
      let n = wrap.nextElementSibling;
      while (n) { if (n.classList?.contains('msg') && n.dataset.who === 'me') { answered = true; break; } n = n.nextElementSibling; }
    }
    card.classList.toggle('answered', !!picked || answered);
    for (const btn of card.querySelectorAll('.option-btn')) {
      const isPicked = picked && btn.dataset.option === picked;
      btn.classList.toggle('selected', !!isPicked);
      btn.disabled = !!picked || answered;
    }
  }
}
// Structured options arriving with history entries (if the runtime ever
// sends them) render the same card as the 【选项】 text convention.
function appendOptionCard(bubble, options) {
  if (!bubble || !Array.isArray(options) || !options.length) return;
  if (bubble.querySelector('.option-card')) return;
  bubble.insertAdjacentHTML('beforeend', SistersMarkdown.renderOptionCard(options));
  applyOptionStates();
}
$('messages').addEventListener('click', e => {
  const btn = e.target.closest?.('.option-btn');
  if (!btn || btn.disabled) return;
  if (busy) { toast('等姐姐回完这条再点选项'); return; }
  const label = btn.dataset.option || '';
  if (!label) return;
  const card = btn.closest('.option-card');
  const raw = card?.closest('.msg')?.querySelector('.bubble')?.dataset.raw || '';
  const picks = loadOptionPicks();
  picks[optionPickKey(raw)] = label;
  const keys = Object.keys(picks);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete picks[k];
  safeStore.set('sisters-option-picks', JSON.stringify(picks));
  applyOptionStates();
  send({ overrideText: label, consumeDraft: false });
});
// Muse-style typing indicator: three animated dots while she is
// generating, then the complete reply appears at once. No partial
// streaming text, no ⏳ placeholder bubble (user explicitly asked).
function setTyping(bubble) {
  bubble.dataset.raw = '';
  bubble.classList.remove('hidden');
  bubble.classList.add('thinking', 'typing');
  bubble.innerHTML = '<span class="typing-dots" aria-label="正在回复"><span></span><span></span><span></span></span>';
}
// Message action icons (老公: 去掉朗读，其余只留图标不要文字）.
// Inline SVG, currentColor, aria-label carries the text for a11y.
const ACT_ICONS = {
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
  fav: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.5 5.2 5.7.7-4.2 4 1.1 5.6L12 16.4l-5.1 2.7L8 13.5l-4.2-4 5.7-.7z"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 7 3 3H7l3-3z"/><path d="M12 14v7"/></svg>',
  recall: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
  quote: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6L4 11l5 5"/><path d="M4 11h9a7 7 0 0 1 0 14h-3" transform="translate(0,-4)"/></svg>',
};
const actBtn = (cls, label) =>
  `<button class="mini-btn act-icon ${cls}" aria-label="${label}" title="${label}">${ACT_ICONS[cls.slice(4)]}</button>`;
const STAGE_LABEL = { plan: ' · 拆解指挥', work: ' · 执行', review: ' · 评审汇总', summary: ' · 汇总' };
// Identity stored on the DOM node: media refs only, never data: payloads.
function slimIdentity(c) {
  return { ...c, media: SistersCache.dedupeMedia(c.media || []).map(m => ({
    kind: m.kind, name: m.name, key: SistersCache.mediaKey(m),
    fallbackUrl: m.fallbackUrl || null,
    source: (m.source?.type === 'data' || m.source?.type === 'local')
      ? { type: m.source.type, url: '' } : m.source })) };
}
function recallKey(text, opts = {}) {
  return String(opts.clientMsgId || opts.id || ((opts.ts || '') + ':' + String(text || '').slice(0, 80)));
}
function sysNode(text) {
  const d = document.createElement('div'); d.className = 'sys'; d.textContent = text;
  return d;
}
function renderQuoteBar() {
  const bar = $('quote-bar'); if (!bar) return;
  const show = pendingQuote && pendingQuote.view === view;
  bar.classList.toggle('hidden', !show);
  if (show) $('quote-text').textContent =
    SakuraChat.quoteText({ name: pendingQuote.name, text: pendingQuote.text });
}
$('quote-cancel').onclick = () => { pendingQuote = null; renderQuoteBar(); $('composer').focus(); };
// Fake-interaction card inside a bubble (poke/redpacket/transfer/location).
function paintCard(bubble, text) {
  const card = SakuraChat.parseCard(text);
  if (!card) return false;
  const icons = { poke: '👉', redpacket: '🧧', transfer: '💸', location: '📍',
    sticker: card.emoji || '🌸', chain: '🔗', vote: '🗳' };
  const titles = { poke: (card.actor || '老公') + '拍了拍' + card.target, redpacket: '红包 ¥' + card.amount,
    transfer: '转账 ¥' + card.amount + (card.target ? ' 给' + card.target : ''),
    location: card.place, sticker: card.label || '表情包',
    chain: '接龙：' + card.title, vote: '投票：' + card.question };
  const subs = { poke: '', redpacket: (card.note || '恭喜发财'),
    transfer: card.note || '转账',
    location: card.lat != null ? card.lat.toFixed(4) + ', ' + card.lng.toFixed(4) : '位置卡',
    sticker: '表情包，点开可收藏', chain: '点开参与接龙',
    vote: (card.options || []).join(' / ') + ' · 点开投票' };
  if (card.kind === 'poke') {
    // 微信式一行系统小条：「小凛拍了拍老公」，不要两行卡片。
    bubble.classList.add('poke-bubble');
    bubble.innerHTML = `<span class="poke-line">${escapeHtml(titles.poke)}</span>`;
    return true;
  }
  if (card.kind === 'sticker') {
    // 微信式大表情：无气泡底，Fluent 大图/自定义图片/GIF/姐妹头像，
    // 入场弹跳动画；点开可收藏/管理。
    bubble.classList.add('sticker-bubble');
    const big = card.packId && SakuraChat.packUrl(card.packId)
      ? `<img class="sticker-img" src="${SakuraChat.packUrl(card.packId)}"
           alt="${escapeHtml(card.label || '表情包')}" loading="lazy"
           onerror="this.outerHTML='<span class=sticker-gone>🌸</span>'">`
      : card.imageId
      ? `<img class="sticker-img" src="/api/stickers/${escapeHtml(card.imageId)}"
           alt="${escapeHtml(card.label || '表情包')}" loading="lazy"
           onerror="this.outerHTML='<span class=sticker-gone>🌸</span>'">`
      : card.avatarId && sister(card.avatarId)
        ? `<span class="sticker-avatar">${avatarHtml(sister(card.avatarId))}</span>`
        : fluentImgHtml(card.emoji || '🌸', 'sticker-fluent');
    bubble.innerHTML = `<button type="button" class="chat-card chat-card-sticker sticker-pop"
      title="${escapeHtml(card.label || '表情包')}">${big}</button>`;
  } else if (card.kind === 'redpacket' || card.kind === 'transfer') {
    bubble.classList.add('money-bubble');
    const headEmoji = card.kind === 'redpacket' ? '🧧' : '💸';
    const headLabel = card.kind === 'redpacket' ? '红包'
      : '转账' + (card.target ? '给' + card.target : '');
    bubble.innerHTML = `<button type="button" class="chat-card-money money-${card.kind}">
      <span class="money-head">${fluentImgHtml(headEmoji, 'fluent-card')} ${escapeHtml(headLabel)}</span>
      <span class="money-amt">¥${escapeHtml(card.amount)}</span>
      <span class="money-note">${escapeHtml(subs[card.kind])}</span></button>`;
  } else if (card.kind === 'location') {
    bubble.innerHTML = `<button type="button" class="chat-card chat-card-location loc">
      <span class="locmap">${fluentImgHtml('📍', 'fluent-loc')}</span>
      <span class="chat-card-main loc-body"><b>${escapeHtml(card.place)}</b>
      <small>${escapeHtml(subs.location)}</small></span></button>`;
  } else if (card.kind === 'vote') {
    const tallyRaw = (wxData.votes || {})[card.question + '|' + (card.options || []).join('|')];
    const tally = { counts: (tallyRaw && typeof tallyRaw.counts === 'object' && tallyRaw.counts) || {} };
    bubble.innerHTML = `<button type="button" class="chat-card chat-card-vote">
      <span class="chat-card-icon">${fluentImgHtml('🗳', 'fluent-card')}</span>
      <span class="chat-card-main"><b>${escapeHtml(titles.vote)}</b>
      <span class="vote">${(card.options || []).map(o => {
        const n = tally.counts[o] || 0;
        const total = Math.max(1, Object.values(tally.counts).reduce((a, b) => a + b, 0));
        return `<span class="vote-opt"><i style="width:${Math.round(n / total * 100)}%"></i><b>${escapeHtml(o)}${n ? ' · ' + n + '票' : ''}</b></span>`;
      }).join('')}</span><small>点开投票</small></span></button>`;
  } else {
    bubble.innerHTML = `<button type="button" class="chat-card chat-card-${card.kind}">
    <span class="chat-card-icon">${fluentImgHtml(icons[card.kind], 'fluent-card')}</span>
    <span class="chat-card-main"><b>${escapeHtml(titles[card.kind])}</b>
    <small>${escapeHtml(subs[card.kind])}</small></span></button>`;
  }
  bubble.querySelector('.chat-card, .chat-card-money').onclick =
    () => openCardModal(card);
  return true;
}
function openCardModal(card) {
  if (card.kind === 'redpacket') {
    openModal(`<div class="redpacket-open"><div class="rp-icon">🧧</div>
      <h2>¥${escapeHtml(card.amount)}</h2><p>${escapeHtml(card.note || '恭喜发财')}</p>
      <p class="meta">姐妹们抢到的是好心情💕</p>
      <button class="btn btn-primary" onclick="closeModal()">收下好心情</button></div>`);
  } else if (card.kind === 'transfer') {
    openModal(`<h2>💸 转账 ¥${escapeHtml(card.amount)}</h2>
      <p>${card.target ? '给' + escapeHtml(card.target) + ' · ' : ''}${escapeHtml(card.note || '')}</p>
      <p class="meta">心意到啦💕</p>
      <button class="btn btn-primary" onclick="closeModal()">知道了</button>`);
  } else if (card.kind === 'location') {
    openModal(`<h2>📍 ${escapeHtml(card.place)}</h2>
      <p class="meta">${card.lat != null ? '坐标 ' + card.lat.toFixed(4) + ', ' + card.lng.toFixed(4) : '位置卡（未读取真实定位）'}</p>
      <button class="btn btn-primary" onclick="closeModal()">知道了</button>`);
  } else if (card.kind === 'sticker') {
    const big = card.packId && SakuraChat.packUrl(card.packId)
      ? `<img class="sticker-img sticker-img-big" src="${SakuraChat.packUrl(card.packId)}"
           alt="${escapeHtml(card.label || '表情包')}"
           onerror="this.outerHTML='<div class=sticker-big>🌸</div>'">`
      : card.imageId
      ? `<img class="sticker-img sticker-img-big" src="/api/stickers/${escapeHtml(card.imageId)}"
           alt="${escapeHtml(card.label || '表情包')}"
           onerror="this.outerHTML='<div class=sticker-big>🌸</div>'">`
      : card.avatarId && sister(card.avatarId)
        ? `<span class="sticker-avatar sticker-avatar-big">${avatarHtml(sister(card.avatarId))}</span>`
        : `<div class="sticker-big">${fluentImgHtml(card.emoji || '🌸', 'sticker-fluent-big')}</div>`;
    const mine = card.imageId && (wxData.stickers || [])
      .some(x => x.imageId === card.imageId);
    openModal(`<div class="sticker-open">${big}
      <h2>${escapeHtml(card.label || '表情包')}</h2>
      <div class="modal-actions wrap">
        <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
        ${mine ? '<button class="btn btn-danger" id="sticker-delete">删除这个表情</button>' : ''}
        <button class="btn btn-primary" id="sticker-collect">☆ 收藏这个表情</button>
      </div></div>`);
    $('sticker-collect').onclick = () => {
      if (card.imageId) collectImageSticker(card.imageId, card.label);
      else if (card.packId || card.avatarId) toast('姐妹表情包在表情面板「姐妹」里随时发 ☆');
      else collectSticker(card.emoji, card.label);
      closeModal();
    };
    const del = $('sticker-delete');
    if (del) del.onclick = async () => {
      await deleteCustomSticker(card.imageId); closeModal();
    };
  } else if (card.kind === 'chain') {
    openChainJoin(card);
  } else if (card.kind === 'vote') {
    openVoteCast(card);
  } else {
    toast('拍了拍' + card.target + ' 👉');
  }
}
function addMsg(who, text, opts = {}) {
  // Already rendered? Update that bubble in place — never pop a second
  // copy. Identity spans live/history/cache shapes: turnId vs server
  // id/seq vs media identity (same image + caption), so an image
  // message delivered three ways still renders once.
  if (who === 'me' && text && recalledKeys.has(recallKey(text, opts))) {
    const ghost = document.createElement('div');
    ghost.className = 'bubble hidden'; ghost.dataset.raw = text;
    ghost._wrap = null; ghost._mediaArea = document.createElement('div');
    return ghost;
  }
  const candidate = { who, role: who === 'me' ? 'user' : 'assistant', text: text || '',
    media: opts.media || [], ts: opts.ts, clientMsgId: opts.clientMsgId,
    id: opts.id, turnId: opts.turnId, stage: opts.stage, seq: opts.seq,
    pendingReply: !!opts.pendingReply };
  const msgKey = SistersCache.messageKey(candidate);
  {
    const wraps = [...$('messages').querySelectorAll('.msg')];
    let existing = wraps.find((w, wi) => {
      if (w.dataset.who !== who) return false;
      try { if (!w.dataset.identity) return false;
        const prev = JSON.parse(w.dataset.identity);
        return SistersCache.sameMessage(prev, candidate) ||
          SistersCache.isTextCopy(prev, candidate) ||
          SistersCache.isPrefixCopy(prev, candidate) ||
          // 切后台回来增量渲染: 长回复重放/同图短标题/语音条副本/
          // 转写回声都必须更新原气泡，绝不新弹一条（老公 12-26）。
          SistersCache.isReplayCopy(prev, candidate, []) ||
          SistersCache.isMediaReplayCopy(prev, candidate,
            wraps.slice(wi + 1).map(x => { try { return JSON.parse(x.dataset.identity || '{}'); } catch { return {}; } })) ||
          SistersCache.isDuplicateVoiceBar(prev, candidate) ||
          (SistersCache.isVoiceTranscriptEcho(candidate) &&
            (prev.role === 'user' || prev.who === 'me') &&
            (prev.media || []).some(x => x.kind === 'audio' || /^audio\//.test(x.mime || '')) &&
            (!prev.ts || !candidate.ts || Math.abs(prev.ts - candidate.ts) <= 30 * 60e3)); }
      catch { return false; }
    });
    if (!existing && msgKey) existing = wraps.find(w => w.dataset.msgKey === msgKey);
    if (!existing && text && (opts.id || opts.seq != null))
      existing = [...wraps].reverse().find(w => w.dataset.who === who &&
        w.querySelector('.bubble')?.dataset.raw === text &&
        (w.dataset.clientMsgId || w.dataset.turnId));
    if (existing) {
      if (msgKey) existing.dataset.msgKey = msgKey;
      if (opts.clientMsgId) existing.dataset.clientMsgId = opts.clientMsgId;
      if (opts.turnId) existing.dataset.turnId = opts.turnId;
      if (opts.id) existing.dataset.messageId = opts.id;
      if (opts.ts) {
        const prevTs = Number(existing.dataset.ts) || 0;
        const origTs = prevTs ? Math.min(prevTs, opts.ts) : opts.ts;
        existing.dataset.ts = String(origTs);
        const timeEl = existing.querySelector('.msg-time');
        if (timeEl) timeEl.textContent = fmtTime(origTs);
      }
      const b = existing.querySelector('.bubble');
      if ((existing.dataset.pendingReply && !opts.pendingReply && (text || opts.media?.length)) ||
          (text && b.dataset.raw !== text && text.length >= (b.dataset.raw || '').length)) {
        b.classList.remove('thinking', 'typing'); setBubble(b, text);
      }
      appendOptionCard(b, opts.options);
      if (!opts.pendingReply && (text || (opts.media || []).length)) {
        delete existing.dataset.pendingReply; delete existing.dataset.pendingSince;
        existing.querySelector('.act-retry-one')?.remove();
      }
      // Merge media, appending only items not already in the bubble.
      const area = existing.querySelector('.media-area');
      if (area) for (const m of SistersCache.dedupeMedia(opts.media || [])) {
        const keys = SistersCache.mediaKeys(m);
        const present = [...area.querySelectorAll('.media-item')]
          .some(el => keys.includes(el.dataset.mediaKey) ||
            (el.dataset.mediaKeys || '').split('|').some(k => keys.includes(k)));
        if (!present) area.appendChild(renderMedia(m, opts.sisterId || who));
      }
      try {
        const prev = JSON.parse(existing.dataset.identity || '{}');
        existing.dataset.identity = JSON.stringify(slimIdentity({ ...prev, ...candidate,
          text: (candidate.text || '').length >= (prev.text || '').length ? candidate.text : prev.text,
          media: SistersCache.dedupeMedia([...(prev.media || []), ...(candidate.media || [])]),
          clientMsgId: prev.clientMsgId || candidate.clientMsgId,
          turnId: prev.turnId || candidate.turnId, id: prev.id || candidate.id,
          seq: prev.seq ?? candidate.seq, ts: prev.ts && candidate.ts ? Math.min(prev.ts, candidate.ts) : (prev.ts || candidate.ts) }));
      } catch {}
      b._mediaArea = area; b._wrap = existing;
      return b;
    }
  }
  // Late reply arrived (sync/history) for a delivered-but-timed-out
  // send: the stale ⏳ waiting bubble must go, not sit above her real
  // replies. Match by turnId, else same sister within the time window.
  if (who !== 'me' && !opts.pendingReply && (text || (opts.media || []).length)) {
    for (const w of [...$('messages').querySelectorAll('.msg[data-pending-reply]')]) {
      if (w.dataset.who !== who) continue;
      const since = Number(w.dataset.pendingSince) || 0;
      const ts = opts.ts || Date.now();
      if (w.dataset.turnId && opts.turnId && w.dataset.turnId === opts.turnId ||
          !since || (ts >= since - 5 * 60e3 && ts - since <= 6 * 3600e3))
        w.remove();
    }
  }
  const wrap = document.createElement('div');
  wrap.dataset.who = who;
  if (SakuraChat.isDispatchProgress(text)) wrap.dataset.dispatchProgress = '1';
  wrap.dataset.identity = JSON.stringify(slimIdentity(candidate));
  if (msgKey) wrap.dataset.msgKey = msgKey;
  if (opts.turnId) wrap.dataset.turnId = opts.turnId;
  const sender = sister(who) || { id: who, name: who, av: 'av-group', initial: String(who)[0] || '?', img: '' };
  const name = who === 'me' ? '老公' : sender.name;
  const suffix = STAGE_LABEL[opts.stage] || '';
  if (who === 'me') {
    wrap.className = 'msg me';
    wrap.innerHTML = `${myAvatarHtml()}<div class="msg-body"><div class="msg-name">${name} <span class="msg-time">${fmtTime(opts.ts || (opts.noScroll ? null : Date.now()))}</span></div><div class="bubble"></div><div class="media-area"></div>
      <div class="msg-actions">${actBtn('act-pin', '钉选')}${actBtn('act-quote', '引用回复')}${actBtn('act-recall', '撤回')}</div></div>`;
  } else {
    const s = sender;
    wrap.className = 'msg' + (wrap.dataset.dispatchProgress ? ' dispatch-progress' : '');
    wrap.innerHTML = `${avatarHtml(s)}<div class="msg-body"><div class="msg-name">${escapeHtml(displayName(who, view === 'group'))}${suffix} <span class="msg-time">${fmtTime(opts.ts || (opts.noScroll ? null : Date.now()))}</span></div><div class="bubble"></div><div class="media-area"></div>
      <div class="msg-actions">${actBtn('act-copy', '复制')}${actBtn('act-fav', '收藏')}${actBtn('act-pin', '钉选')}${actBtn('act-quote', '引用回复')}</div></div>`;
  }
  const bubble = wrap.querySelector('.bubble');
  wrap.dataset.ts = String(opts.ts || (opts.noScroll ? '' : Date.now()));
  if (opts.clientMsgId) wrap.dataset.clientMsgId = opts.clientMsgId;
  if (opts.id) wrap.dataset.messageId = opts.id;
  if (opts.pendingReply) {
    wrap.dataset.pendingReply = opts.turnId || opts.clientMsgId || '1';
    wrap.dataset.pendingSince = String(opts.ts || Date.now());
  }
  if (opts.pendingReply && view === 'group') {
    setBubble(bubble, text || '已送达，等待历史补全');
    bubble._wrap = wrap;
    addRetryButton(bubble, who, opts.stage || '', opts.turnId);
    scheduleGroupRecovery(candidate);
  } else if (opts.pendingReply && !text) setBubble(bubble, '已送达，等待历史补全');
  else { setBubble(bubble, text); if (!text) bubble.classList.add('hidden'); }
  appendOptionCard(bubble, opts.options);
  const area = wrap.querySelector('.media-area');
  for (const m of SistersCache.dedupeMedia(opts.media || [])) area.appendChild(renderMedia(m, opts.sisterId || who));
  wrap.querySelector('.act-copy')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '')); toast('已复制');
  });
  wrap.querySelector('.act-fav')?.addEventListener('click', async e => {
    const favBtn = e.currentTarget;
    const text = SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '').trim() ||
      mediaPlaceholderText(area);
    if (!text) { toast('这条还没有内容'); return; }
    try {
      const mediaTypes = [...new Set([...area.querySelectorAll('.media-item')]
        .map(el => el.className.includes('media-image') ? 'image'
          : el.className.includes('media-audio') ? 'audio' : 'file'))];
      await api('/api/favorites', { method: 'POST', body: JSON.stringify({
        sisterId: who, name, text, sessionId: currentSession[who] || null, mediaTypes,
        sessionTitle: (sessionsCache[who] || []).find(x => x.id === currentSession[who])?.title || '' }) });
      favBtn.classList.add('on'); favBtn.setAttribute('aria-label', '已收藏'); toast('收藏好啦，在「更多 → 收藏消息」里看');
    } catch (err) { toast('收藏失败：' + friendlyError(err)); }
  });
  wrap.querySelector('.act-pin')?.addEventListener('click', e => {
    const text = SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '').trim() ||
      mediaPlaceholderText(area);
    if (!text) { toast('这条还没有内容，钉不了'); return; }
    openPinModal({ who, name, text, wrap, btn: e.currentTarget });
  });
  wrap.querySelector('.act-quote')?.addEventListener('click', () => {
    const text = SistersMarkdown.sanitizeInternalMarkers(bubble.dataset.raw || '').trim() ||
      mediaPlaceholderText(area);
    if (!text) { toast('这条还没有内容，引用不了'); return; }
    pendingQuote = { view, name, text };
    renderQuoteBar(); $('composer').focus();
  });
  wrap.querySelector('.act-recall')?.addEventListener('click', async () => {
    const ts = Number(wrap.dataset.ts) || opts.ts || 0;
    if (busy) { toast('正在发送中，等这轮结束再撤回'); return; }
    if (!SakuraChat.canRecall(ts)) { toast('超过2分钟啦，撤回不了'); return; }
    if (!await askHouse('撤回这条消息？仅本机隐藏，姐姐可能已经看到了。')) return;
    recalledKeys.add(recallKey(bubble.dataset.raw || text, {
      clientMsgId: wrap.dataset.clientMsgId, id: wrap.dataset.messageId, ts }));
    saveSet('sakura-recalled', recalledKeys);
    wrap.replaceWith(sysNode('你撤回了一条消息'));
    toast('已撤回（本机隐藏）');
  });
  if (who === 'me') {
    const av = wrap.querySelector(':scope > .avatar');
    if (av) { av.title = '我的资料'; av.onclick = () => openProfile('me'); }
  }
  // 微信式：单击头像看资料，双击头像拍一拍
  if (who !== 'me') {
    const av = wrap.querySelector(':scope > .avatar');
    if (av) bindAvatarTap(av, who, name);
  }
  $('messages').appendChild(wrap);
  if (!opts.noScroll) { if (who === 'me') scrollBottom({ force: true }); else scheduleFollow(); }
  bubble._mediaArea = area; bubble._wrap = wrap;
  return bubble;
}
function mediaPlaceholderText(area) {
  if (!area) return '';
  const labels = [...area.querySelectorAll('.media-item')].map(el => {
    const kind = el.dataset.kind || 'file';
    const name = el.dataset.name || '';
    return kind === 'image' ? '[图片]' : kind === 'video' ? '[视频]'
      : kind === 'audio' ? '[语音]' : '[文件' + (name ? '：' + name : '') + ']';
  });
  return labels.join(' ');
}
function appendMedia(bubble, mediaItem, sisterId) {
  if (!bubble?._mediaArea || !mediaItem) return;
  // Live event + SSE replay + history extras must not stack the same
  // image in one bubble.
  const keys = SistersCache.mediaKeys(mediaItem);
  const present = [...bubble._mediaArea.querySelectorAll('.media-item')]
    .some(el => keys.includes(el.dataset.mediaKey) ||
      (el.dataset.mediaKeys || '').split('|').some(k => keys.includes(k)));
  if (present) return;
  bubble._mediaArea.appendChild(renderMedia(mediaItem, sisterId));
  scheduleFollow();
}
function pushMediaUnique(list, mediaItem) {
  const keys = SistersCache.mediaKeys(mediaItem);
  if (!list.some(m => SistersCache.mediaKeys(m).some(k => keys.includes(k))))
    list.push(mediaItem);
  return list;
}
// ---- scroll management ----
// Bug: .messages had scroll-behavior:smooth and every streaming delta
// called scrollBottom() unconditionally — each smooth animation was
// restarted toward a taller target, so the view lagged then snapped
// （回滚动一下）, and users reading history got yanked to the bottom.
// Now: instant follow, coalesced per animation frame, only while the
// user is pinned near the bottom (<=120px) or hasn't scrolled away
// during the reply; otherwise keep position and offer a 新消息 pill.
const NEAR_BOTTOM_PX = 120;
function distToBottom(box) { return box.scrollHeight - box.scrollTop - box.clientHeight; }
function isNearBottom(box) { return distToBottom(box || $('messages')) <= NEAR_BOTTOM_PX; }
function showNewMsgPill() { $('new-msg-pill')?.classList.remove('hidden'); }
function hideNewMsgPill() { $('new-msg-pill')?.classList.add('hidden'); }
let lastProgrammaticScroll = 0;
function scrollBottom(opts = {}) {
  const box = $('messages'); if (!box) return false;
  if (!opts.force && !followBottom && !isNearBottom(box)) {
    if (opts.notify !== false) showNewMsgPill();
    return false;
  }
  followBottom = true; hideNewMsgPill();
  lastProgrammaticScroll = Date.now();
  box.scrollTop = box.scrollHeight; // instant; CSS smooth removed
  // Layout may still settle (image decode, tray collapse, font swap):
  // re-pin next frame so we land exactly at the bottom, not near it.
  requestAnimationFrame(() => {
    if (!followBottom) return;
    lastProgrammaticScroll = Date.now();
    box.scrollTop = box.scrollHeight;
  });
  return true;
}
function scheduleFollow() {
  if (followRaf) return;
  followRaf = requestAnimationFrame(() => { followRaf = 0; scrollBottom(); });
}
$('messages').addEventListener('scroll', () => {
  // Programmatic scrolls must not unpin themselves: scrollTop set before
  // layout settles reads as >120px from bottom, followBottom flipped
  // false, streaming stopped following, then a forced jump landed
  // elsewhere （发消息/图片后莫名滚动）. Only user gestures unpin.
  if (Date.now() - lastProgrammaticScroll < 250) return;
  followBottom = isNearBottom();
  if (followBottom) hideNewMsgPill();
}, { passive: true });
for (const ev of ['wheel', 'touchmove'])
  $('messages').addEventListener(ev, () => {
    lastProgrammaticScroll = 0; // genuine user scroll: allow unpin
  }, { passive: true });
$('new-msg-pill').onclick = () => {
  followBottom = true; hideNewMsgPill();
  const box = $('messages');
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
};

async function sse(path, body, handlers, opts = {}) {
  // Transient network failure (Safari 'Load failed', deploy restart, SW
  // update) retries with the SAME body: clientMsgId/roundId make the
  // server dedupe/replay instead of double-sending. Events already seen
  // are not replayed to handlers twice (server replays from the start on
  // reattach, so track a high-water mark per event type+identity).
  let lastErr, sawTerminal = false;
  const seenKeys = new Set();
  const wrapped = {};
  for (const [ev, fn] of Object.entries(handlers)) wrapped[ev] = d => {
    const rawKey = ev === 'media'
      ? 'media:' + (d.id || '') + ':' + (d.stage || '') + ':' +
        (SistersCache.mediaKey(d.media) || JSON.stringify(d.media))
      : ev + ':' + JSON.stringify(d);
    let kh = 5381; for (let i = 0; i < rawKey.length; i++)
      kh = ((kh << 5) + kh + rawKey.charCodeAt(i)) >>> 0;
    const key = ev === 'result' ? rawKey : rawKey.length + ':' + kh.toString(36);
    // phase too: reattach replay re-sent 指挥官模式/正在汇总 sys
    // lines, duplicating them in the group view (老公 22:48 重复）.
    const dedupe = ['done', 'error', 'result', 'media', 'phase'].includes(ev);
    if (dedupe && seenKeys.has(key)) return;
    fn(d);
    if (dedupe) seenKeys.add(key);
    if (ev === 'done' || ev === 'error') sawTerminal = true;
  };
  // Only idempotency-keyed sends (chat/group) may auto-retry; note/memory
  // sync endpoints have no dedupe key, retrying could double-send.
  const maxAttempts = (body.clientMsgId || body.roundId) ? 4 : 1;
  for (let attempt = 0; attempt < maxAttempts && !sawTerminal; attempt++) {
    if (attempt) { handlers.status?.({ state: 'thinking' }); await sleepMs(800 * 2 ** (attempt - 1)); }
    try {
      const res = await fetch(path, { method: 'POST', signal: opts.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        const err = new Error(SakuraChat.friendlyError({ message: d.error, status: res.status, code: d.code }));
        err.status = res.status; err.code = d.code;
        if (res.status === 401) handleUnauthorized();
        if (![502, 503, 504].includes(res.status)) throw err;
        lastErr = err; continue;
      }
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      while (true) {
        // Stall watchdog: server pings every 15s; 45s of silence = dead.
        const { done, value } = await Promise.race([
          reader.read(),
          sleepMs(45000).then(() => { throw new Error('连接停滞'); }),
        ]);
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const ev = /event: (.+)/.exec(chunk)?.[1];
          const data = /data: (.+)/s.exec(chunk)?.[1];
          if (ev && data) wrapped[ev]?.(JSON.parse(data));
        }
      }
      if (sawTerminal) return;
      // Stream ended without done/error (server restart mid-reply):
      // reattach with same idempotency key; server replays the round.
      lastErr = new Error('连接中断');
    } catch (e) {
      if (opts.signal?.aborted || e.name === 'AbortError') throw e; // user cancel: no retry
      if (e.code === 'ATTACHMENT_EXPIRED') throw e;
      if (e.status && ![502, 503, 504].includes(e.status)) throw e;
      lastErr = e;
    }
  }
  if (!sawTerminal) throw new Error(friendlyNetError(lastErr) + '；消息可能已送达，先看历史记录，别重复发');
}

// A: SSE callbacks must validate the user is still looking at the view /
// session the send started in before rendering into the message list.
// Replies still land in cache/history; they just don't paint over
// whatever view the user switched to mid-stream.
function viewGuard(sentView, sentSession) {
  return () => view === sentView &&
    (sentView === 'group' || currentSession[sentView] === sentSession);
}
// Timeout/incomplete: retry ONE sister by checking history server-side.
// The original message was already delivered, so this never resends it.
const recoveringGroup = new Set();
function scheduleGroupRecovery(row) {
  const epoch = clearEpoch;
  const key = SistersCache.messageKey(row);
  if (!key || recoveringGroup.has(key)) return;
  recoveringGroup.add(key);
  const delays = [1000, 10000, 30000, 60000];
  async function check() {
    const current = chatCache.getGroup().find(m => SistersCache.messageKey(m) === key);
    if (!current || (row.pendingReply && !current.pendingReply)) return recoveringGroup.delete(key);
    try {
      const r = await api('/api/group/retry', { method: 'POST', body: JSON.stringify({
        sisterId: row.who, stage: row.stage, turnId: row.turnId, sessionId: currentSession[row.who] }) });
      if (epoch !== clearEpoch) return recoveringGroup.delete(key);
      if (r.found && r.text.length >= current.text.length) {
        const media = SistersCache.dedupeMedia([...(current.media || []), ...(r.media || [])]);
        const next = { ...current, pendingReply: false, text: r.text, media, options: r.options };
        chatCache.appendGroup([next]);
        if (view === 'group') {
          const b = addMsg(row.who, r.text, next);
          b.classList.remove('typing', 'thinking', 'hidden');
          setBubble(b, r.text);
          lastGroupReplies[row.who] = r.text;
          scheduleFollow();
        }
        if (!r.incomplete) return recoveringGroup.delete(key);
        row = next;
      }
    } catch {} // transient failure, bounded retries below
    if (delays.length) setTimeout(check, delays.shift());
    else recoveringGroup.delete(key);
  }
  setTimeout(check, delays.shift());
}
function addRetryButton(bubble, sisterId, stage, turnId) {
  const wrap = bubble._wrap; if (!wrap || wrap.querySelector('.act-retry-one')) return;
  const btn = document.createElement('button');
  btn.className = 'mini-btn act-retry-one';
  btn.textContent = '单独重试（不重复发送）';
  btn.onclick = async () => {
    const epoch = clearEpoch;
    btn.disabled = true; btn.textContent = '正在查历史补全…';
    try {
      const r = await api('/api/group/retry', { method: 'POST',
        body: JSON.stringify({ sisterId, stage, turnId, sessionId: currentSession[sisterId] || null }) });
      if (epoch !== clearEpoch) return;
      if (r.found) {
        bubble.classList.remove('hidden', 'thinking', 'typing');
        for (const item of r.media || []) appendMedia(bubble, item, sisterId);
        setBubble(bubble, r.text); // final full text replaces, never appends
        lastGroupReplies[sisterId] = r.text;
        if (wrap) { delete wrap.dataset.pendingReply; delete wrap.dataset.pendingSince; }
        chatCache.appendGroup([{ who: sisterId, text: r.text, media: r.media, options: r.options, ts: Date.now(), turnId, stage: stage || '', replaced: true }]);
        btn.remove(); toast(sister(sisterId).name + ' 的回复补全啦');
      } else {
        btn.disabled = false; btn.textContent = '单独重试（不重复发送）';
        toast(r.message || '还没回复，稍后再试');
      }
    } catch (e) {
      btn.disabled = false; btn.textContent = '单独重试（不重复发送）';
      toast('重试失败：' + friendlyError(e));
    }
    scrollBottom();
  };
  wrap.querySelector('.msg-actions')?.appendChild(btn);
}
function detachedBubble() {
  const b = document.createElement('div');
  b.className = 'bubble hidden'; b._mediaArea = document.createElement('div');
  return b;
}

// Attachment liveness: server restart / long compose used to surface as
// '附件已过期' and kill the whole message. Verify before send; a stale
// attachment whose File we still hold is re-uploaded automatically, one
// we no longer hold is dropped with a clear message (text still sends).
async function ensureAttachments(atts) {
  const ready = []; let dropped = 0, reuploaded = 0;
  for (const att of atts) {
    let alive = false;
    try {
      const r = await fetch('/api/uploads/' + att.id);
      if (r.status === 401) { handleUnauthorized(); throw new Error('登录已过期'); }
      alive = r.ok;
    } catch { alive = true; } // network hiccup: let the send itself decide
    if (alive) { ready.push(att); continue; }
    if (att.file) {
      toast(`附件「${att.name}」已过期，正在自动重新上传…`);
      try { await uploadFile(att.file, att), await att._done; ready.push(att); reuploaded++; }
      catch { dropped++; }
    } else dropped++;
  }
  return { ready, dropped, reuploaded };
}

// Persistable copy of 老公's own attachments for the chat cache:
// upload ref always; small images also as data: so they still render
// after a refresh (blob: URLs die with the page).
function persistMediaOf(atts) {
  return atts.map(a => ({ kind: a.kind, mime: a.mime, name: a.name, size: a.size,
    source: { type: 'upload', id: a.id } }));
}
function enrichPersistMedia(atts, apply) {
  const epoch = clearEpoch;
  for (const a of atts) {
    if (a.kind !== 'image' || !a.file || a.file.size > 600 * 1024) continue;
    const reader = new FileReader();
    reader.onload = () => epoch === clearEpoch && apply({ kind: a.kind, mime: a.mime, name: a.name,
      size: a.size, source: { type: 'data', url: String(reader.result || '') } });
    try { reader.readAsDataURL(a.file); } catch {}
  }
}

// D: broadcast passes overrideText + consumeDraft:false + forceTargets:null
// so it never eats the composer's draft/attachments and never routes by
// an @ typed in the broadcast text. Entry freezes view/session/draft/
// attachments/mode: switching views mid-send cannot reroute the message.
async function send(opts = {}) {
  const sentView = opts.targetView || view;
  const sentSession = opts.targetSession !== undefined
    ? opts.targetSession : currentSession[sentView];
  const consumeDraft = opts.consumeDraft !== false && sentView === view;
  const draftSnapshot = consumeDraft ? $('composer').value : '';
  let text = (opts.overrideText !== undefined ? opts.overrideText : draftSnapshot).trim();
  const quote = (opts.overrideText === undefined && pendingQuote &&
    pendingQuote.view === sentView && text) ? pendingQuote : null;
  if (quote) text = SakuraChat.quoteText(quote) + '\n' + text;
  const attsSnapshot = opts._atts ? [...opts._atts]
    : consumeDraft ? [...pendingAttachments] : [];
  let atts = consumeDraft ? pendingAttachments.filter(a => a.id && !a.error)
    : attsSnapshot.filter(a => a.id && !a.error);
  const forceTargets = opts.forceTargets !== undefined ? opts.forceTargets
    : nextSendForceTargetsNull ? null : undefined;
  nextSendForceTargetsNull = false;
  const modeSnapshot = groupMode, leadSnapshot = groupLead;
  const sessionIdsSnapshot = { ...currentSession };
  const sharedPayload = { noteIds: [...attachedNoteIds], sentSkillKeys: [...sentSkillKeys] };
  if (busy) {
    toast(opts.busyMessage || '上一条还在发送，等姐姐回完再发（文字已保留，不会丢）');
    return false;
  }
  if (consumeDraft && attsSnapshot.some(a => !a.id && !a.error)) {
    toast('附件还在上传，等它变成「已就绪」再发送'); return false;
  }
  if (!text && !atts.length) {
    if (consumeDraft && attsSnapshot.some(a => a.error))
      toast('附件上传失败，点 ✕ 删掉后重新选择');
    return false;
  }
  busy = true; busyView = sentView; updateSendState(); renderMainStatus(); renderRail();
  // 发送时刻只捕获一次：乐观气泡/缓存/重试全程复用 sentAt，
  // 完成时绝不重打戳（晚 ts 会把问题排到回复后面）。
  const sentAt = opts._sentAt || Date.now();
  if (quote) { pendingQuote = null; renderQuoteBar(); }
  opts.onAccepted?.();
  if (atts.length) {
    const checked = await ensureAttachments(atts);
    atts = checked.ready;
    if (checked.dropped) {
      const keep = a => atts.includes(a) || a.error;
      attachmentsByView[sentView] = (attachmentsByView[sentView] || []).filter(keep);
      if (view === sentView) { pendingAttachments = attachmentsByView[sentView]; renderAttachTray(); }
      if (!text && !atts.length) {
        busy = false; busyView = null; updateSendState(); renderMainStatus();
        toast('附件已过期且无法恢复，请重新选择文件');
        return false;
      }
      toast('有个附件已过期无法恢复，已移除，先把文字发出去');
    }
  }
  // Consume only the frozen snapshot: text typed / files added while the
  // attachment check ran belong to the next message, not this one.
  if (consumeDraft && view === sentView) {
    const box = $('composer');
    if (box.value === draftSnapshot) box.value = '';
    else if (draftSnapshot && box.value.startsWith(draftSnapshot))
      box.value = box.value.slice(draftSnapshot.length).replace(/^\n+/, '');
    autoGrow();
    if (box.value) saveDraft(); else clearDraft(sentView);
    updateMentionHint();
  } else if (consumeDraft) {
    clearDraft(sentView);
  }
  const attIds = atts.map(a => a.id);
  const localMedia = atts.map(a => ({ kind: a.kind, mime: a.mime, name: a.name, source: { type: 'local', url: a.url } }));
  const persistMedia = persistMediaOf(atts);
  if (atts.length) {
    attachmentsByView[sentView] = (attachmentsByView[sentView] || [])
      .filter(a => !attsSnapshot.includes(a));
    if (view === sentView) { pendingAttachments = attachmentsByView[sentView]; renderAttachTray(); }
  }
  const clientMsgId = opts._clientMsgId || crypto.randomUUID(); // client_msg_id: idempotency key end-to-end
  const turnId = clientMsgId; // relay/group turn_id reuses it: retry reattaches, never resends
  const stillHere = viewGuard(sentView, sentSession);
  if (stillHere()) addMsg('me', text, { media: localMedia, clientMsgId, ts: sentAt });
  try {
    if (sentView === 'group') {
      const bubbles = {}; lastGroupReplies = {};
      const groupMedia = {}, completed = {};
      const mention = SistersMention.parseMentions(text);
      const targets = forceTargets !== undefined ? forceTargets : mention.targets;
      if (targets && stillHere())
        addSys(`点名 ${mention.mentioned.join('、')}：这条只发给${targets.length > 1 ? '她们' : '她'}`);
      chatCache.appendGroup([{ who: 'me', text, ts: sentAt, clientMsgId, media: persistMedia }]);
      enrichPersistMedia(atts, m => chatCache.appendGroup(
        [{ who: 'me', text, ts: sentAt, clientMsgId, media: [m] }]));
      const bubbleFor = d => {
        const key = d.id + ':' + (d.stage || '');
        const cur = bubbles[key];
        // View switched away and back during a long tool turn: the
        // cached bubble node was destroyed by re-render; writing the
        // result into it lost the reply on screen (cache had it).
        if (cur && stillHere() && !cur._wrap?.isConnected) {
          const nb = addMsg(d.id, cur._fullText || '', { stage: d.stage, turnId });
          nb._fullText = cur._fullText || '';
          bubbles[key] = nb;
          if (!nb._fullText && !completed[key]) setTyping(nb);
          for (const item of groupMedia[key] || []) appendMedia(nb, item, d.id);
        }
        if (!bubbles[key]) {
          bubbles[key] = stillHere() ? addMsg(d.id, '', { stage: d.stage, turnId }) : detachedBubble();
          if (stillHere()) setTyping(bubbles[key]);
        }
        return bubbles[key];
      };
      await sse('/api/group', { text, sessionIds: sessionIdsSnapshot, attachmentIds: attIds,
        mode: modeSnapshot, leadId: leadSnapshot, relay: modeSnapshot === 'relay',
        targets, roundId: turnId, turnId, clientMsgId, ...sharedPayload }, {
        phase: d => { if (stillHere()) addSys(d.text); },
        status: d => {
          if (!d.id || completed[d.id + ':' + (d.stage || '')]) return;
          bubbleFor(d);
          if (stillHere()) scheduleFollow();
        },
        delta: d => {
          if (completed[d.id + ':' + (d.stage || '')]) return;
          const b = bubbleFor(d);
          if (!d.text || d.text.length <= (b._fullText || '').length) return;
          b._fullText = d.text;
          // Buffer only: dots stay until the complete reply lands in other modes.
          if (modeSnapshot === 'relay' && stillHere()) {
            b.classList.remove('hidden', 'thinking', 'typing');
            setBubble(b, d.text);
            scheduleFollow();
          }
        },
        media: d => {
          const key = d.id + ':' + (d.stage || '');
          const media = pushMediaUnique(groupMedia[d.id + ':' + (d.stage || '')] ??= [], d.media);
          if (completed[key]) {
            const row = chatCache.getGroup().find(m => m.turnId === turnId && m.who === d.id &&
              (m.stage || '') === (d.stage || ''));
            if (row) chatCache.appendGroup([{ ...row, media }]);
          }
          if (stillHere()) appendMedia(bubbleFor(d), d.media, d.id);
        },
        approval: d => { showApprovalCard(d.id, d.approval); },
        result: d => {
          const key = d.id + ':' + (d.stage || '');
          const media = groupMedia[key] ??= [];
          for (const item of d.media || []) pushMediaUnique(media, item);
          const b = bubbleFor(d);
          const timeout = d.code === 'REPLY_TIMEOUT';
          const buffered = b._fullText || '';
          const finalText = !d.replaced && (timeout || d.incomplete) && buffered.length > (d.text || '').length
            ? buffered : d.text || '';
          const incomplete = timeout || d.incomplete;
          if (!d.error || timeout) {
            const row = { who: d.id, text: finalText, ts: Date.now(), media, options: d.options,
              turnId, stage: d.stage || '', replaced: !!d.replaced, pendingReply: timeout };
            chatCache.appendGroup([row]);
            completed[key] = row;
            b._fullText = finalText;
            if (incomplete && !d.replaced) scheduleGroupRecovery(row);
          }
          b.classList.remove('hidden', 'thinking', 'typing');
          setBubble(b, timeout ? finalText || '已送达，正在查历史补全…'
            : d.error ? '（' + friendlyError({ message: d.error, code: d.code }) + '）' : finalText);
          if (timeout && b._wrap) {
            b._wrap.dataset.pendingReply = turnId;
            b._wrap.dataset.pendingSince = String(Date.now());
          }
          if (stillHere()) for (const item of media) appendMedia(b, item, d.id);
          if (incomplete && !d.replaced) addRetryButton(b, d.id, d.stage || '', turnId);
          if (!d.error) {
            lastGroupReplies[d.id] = finalText;
            appendOptionCard(b, d.options);
            if (ttsOn) speak(finalText, { queue: true });
          }
          if (stillHere()) scheduleFollow();
        },
        done: d => { mergeSentSkillKeys(d.sentSkillKeys); },
      });
      // Their own session histories changed too; refresh lists in background.
      for (const s of SISTERS) if (canSync(s.id)) loadSessions(s.id, undefined, { quiet: true, markRead: true });
    } else {
      let bubble = stillHere() ? addMsg(sentView, '', { turnId: clientMsgId }) : detachedBubble();
      if (stillHere()) setTyping(bubble);
      let replyText = null, timedOut = false, replyOptions = []; const replyMedia = [];
      const started = Date.now();
      const dev = sentView === 'lingshuang' && /^\s*(?:\/dev\b|开发\s*[:：]|\[开发\])/i.test(text);
      let stage = '等待执行', buffered = '';
      function reconnectBubble() {
        if (stillHere() && !bubble._wrap?.isConnected)
          bubble = addMsg(sentView, '', { turnId: clientMsgId });
      }
      function showProgress() {
        if (!stillHere()) return;
        reconnectBubble();
        bubble.classList.remove('hidden', 'thinking', 'typing');
        setBubble(bubble, '开发中 · ' + stage + ' · 已用 ' + Math.floor((Date.now() - started) / 1000) + ' 秒');
        scheduleFollow();
      }
      if (dev) showProgress();
      const timer = dev && setInterval(showProgress, 1000);
      try {
        await sse(`/api/accounts/${sentView}/chat`, { sessionId: sentSession || null, text, attachmentIds: attIds, clientMsgId, ...sharedPayload }, {
          status: d => {
            if (dev && d.state !== 'thinking') { stage = d.state; showProgress(); }
          },
          delta: d => { if (d.text?.length > buffered.length) buffered = d.text; }, // buffered server-side; full reply renders once on done
          media: d => { pushMediaUnique(replyMedia, d.media); },
          approval: d => showApprovalCard(sentView, d.approval),
          done: d => {
            clearInterval(timer);
            reconnectBubble();
            if (d.incomplete && !d.replaced && buffered.length > d.text.length) d.text = buffered;
            if (d.incomplete && !dev && sentSession) {
              for (const delay of [5000, 20000, 60000])
                setTimeout(() => {
                  if (!busy && currentSession[sentView] === sentSession)
                    loadHistory(sentView, undefined, { quiet: true });
                }, delay);
            }
            replyText = d.text; replyOptions = d.options || []; bubble.classList.remove('hidden', 'thinking', 'typing');
            setBubble(bubble, d.text + (d.incomplete && !dev ? '\n\n（这条可能还没说完，稍后刷新历史可看完整版）' : ''));
            if (stillHere()) for (const mItem of replyMedia) appendMedia(bubble, mItem, sentView);
            appendOptionCard(bubble, replyOptions);
            mergeSentSkillKeys({ [sentView]: d.sentSkillKeys }); if (ttsOn) speak(d.text, { queue: true }); if (stillHere()) scheduleFollow(); },
          error: d => {
            clearInterval(timer);
            reconnectBubble();
            if (d.code === 'REPLY_TIMEOUT') {
              // Delivered, just slow: waiting state, not 发送失败. The
              // placeholder is replaced when her late reply syncs in.
              timedOut = true;
              bubble.classList.remove('hidden', 'thinking', 'typing');
              setBubble(bubble, buffered + (buffered ? '\n\n' : '') + '她还在忙，继续等她…'); bubble.classList.add('typing');
              if (bubble._wrap) { bubble._wrap.dataset.pendingReply = clientMsgId;
                bubble._wrap.dataset.pendingSince = String(Date.now()); }
              toast('已发送，等她回复…');
              return;
            }
            const m = friendlyNetError(new Error(d.error));
            bubble.classList.remove('hidden', 'thinking', 'typing');
            setBubble(bubble, '（发送失败：' + m + '）'); toast('发送失败：' + m);
          },
        });
      } catch (e) {
        bubble.classList.remove('hidden', 'thinking', 'typing');
        setBubble(bubble, '连接中断，请稍后查看历史记录。');
        throw e;
      } finally { clearInterval(timer); }
      if (replyText != null && sentSession)
        chatCache.appendHistory(sentView, sentSession, [
          { role: 'user', text, ts: sentAt, clientMsgId, media: persistMedia },
          { role: 'assistant', who: sentView, text: replyText, ts: Date.now(), media: replyMedia, options: replyOptions, turnId: clientMsgId },
        ]);
      else if (timedOut && sentSession) {
        // Persist the placeholder so reopening still shows 等待中, and
        // the history merge swaps it for her real reply when it lands.
        chatCache.appendHistory(sentView, sentSession, [
          { role: 'user', text, ts: sentAt, clientMsgId, media: persistMedia },
          { role: 'assistant', who: sentView, text: buffered, pendingReply: true,
            ts: Date.now(), turnId: clientMsgId },
        ]);
        for (const delay of [10000,20000,35000,55000,85000,125000,185000,275000,395000,545000])
          setTimeout(() => {
            if (!busy && view === sentView && currentSession[sentView] === sentSession)
              loadHistory(sentView, undefined, { quiet: true });
          }, delay);
      }
      if (sentSession) enrichPersistMedia(atts, m => chatCache.appendHistory(
        sentView, sentSession, [{ role: 'user', text, ts: sentAt, clientMsgId, media: [m] }]));
      loadSessions(sentView);
      if (sentSession && stillHere()) loadHistory(sentView); // reconcile with server copy
    }
  } catch (e) {
    if (e.code === 'ATTACHMENT_EXPIRED' && !opts._attRetry && atts.some(a => a.file)) {
      // Lost the race (expired between check and send): re-upload the
      // files we still hold and resend to the SAME frozen view/session.
      busy = false;
      toast('附件过期了，正在自动重新上传并重发…');
      for (const a of atts) if (a.file) { try { uploadFile(a.file, a); await a._done; } catch {} }
      return send({ ...opts, _attRetry: true, _clientMsgId: clientMsgId, _sentAt: sentAt,
        targetView: sentView, targetSession: sentSession,
        overrideText: text, consumeDraft: false,
        _atts: atts.filter(a => a.id && !a.error) });
    }
    const msg = e.code === 'ATTACHMENT_EXPIRED'
      ? '附件已过期，请重新选择文件（文字已保留在输入框）' : friendlyNetError(e);
    if (stillHere()) addSys('发送失败：' + msg + '。草稿已保留，点发送可重试');
    toast('发送失败：' + msg);
    if (text && consumeDraft) {
      if (view === sentView) {
        const box = $('composer');
        if (!box.value) box.value = text;
        else if (!box.value.includes(text)) box.value = text + '\n' + box.value;
        autoGrow(); saveDraft(); updateSendState();
      } else {
        const prev = safeStore.get(draftKey(sentView)) || '';
        safeStore.set(draftKey(sentView), prev && !prev.includes(text) ? text + '\n' + prev : text);
      }
    }
  }
  busy = false; busyView = null; updateSendState(); renderMainStatus(); renderRail();
  if (sentView === 'group') healGroupMedia(true);
  if (stillHere()) $('composer').focus();
  return true;
}
function mergeSentSkillKeys(byId) {
  if (!byId) return;
  for (const keys of Object.values(byId)) for (const k of keys || []) sentSkillKeys.add(k);
  safeStore.set('sisters-sent-skills', JSON.stringify([...sentSkillKeys].slice(-500)));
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
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    // Phone: Enter = newline, send via button (setting can opt back in).
    if (isMobile() && safeStore.get('sisters-enter-send') !== '1') return;
    e.preventDefault(); send();
  }
});
function autoGrow() {
  const t = $('composer');
  if (!t.value) { t.style.height = ''; return; } // placeholder must not inflate height on narrow screens
  t.style.height = 'auto';
  t.style.height = Math.min(120, t.scrollHeight) + 'px';
}
$('composer').addEventListener('input', () => { autoGrow(); updateMentionPopup(); updateMentionHint(); saveDraft(); updateSendState(); });
$('composer').addEventListener('click', updateMentionPopup);
$('composer').addEventListener('blur', () => setTimeout(hideMentionPopup, 150));

// ---- @mention autocomplete (group chat only) ----
let mentionItems = [], mentionSel = 0, mentionStart = -1;
function mentionPopupOpen() { return !$('mention-popup').classList.contains('hidden'); }
function hideMentionPopup() { $('mention-popup').classList.add('hidden'); mentionItems = []; }
// Clear-mention pattern built from mention.js so new members/aliases
// are covered automatically (longest alias first: 鲸鱼娘 before 鲸鱼).
const MENTION_CLEAR_RE = new RegExp(
  '(^|[\\s，。！？、；：,.!?;:\\n])@(' +
  [...new Set([...SistersMention.SISTERS.flatMap(s => [s.name, ...s.aliases]),
    '所有人', '大家', 'all', 'everyone'])]
    .sort((x, y) => y.length - x.length)
    .map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
  ')\\s?', 'gi');
function updateMentionHint() {
  const hint = $('mention-hint');
  if (!hint) return;
  if (view !== 'group') { hint.classList.add('hidden'); hint.innerHTML = ''; return; }
  const m = SistersMention.parseMentions($('composer').value);
  hint.classList.remove('hidden');
  hint.innerHTML = m.targets
    ? `<span>✦ 这条将由 ${m.mentioned.join('、')} 回复</span><button type="button" id="mention-clear">取消点名</button>`
    : '<span>✦ 这条将由大家一起回复（输入 @ 可只点名一位）</span>';
  const clear = $('mention-clear');
  if (clear) clear.onclick = () => {
    const box = $('composer');
    // Loop: each match eats its trailing space, which is the next
    // mention's prefix — one pass would skip every second @ in a row.
    let prev;
    do { prev = box.value; box.value = box.value.replace(MENTION_CLEAR_RE, '$1'); }
    while (box.value !== prev);
    autoGrow(); saveDraft(); updateSendState(); updateMentionHint(); box.focus();
  };
}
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
  pop.innerHTML = '<div class="mention-head">点名谁回复？（不点名 = 大家一起回）</div>' +
    mentionItems.map((item, i) => {
      const av = item.id === 'all'
        ? groupAvatarHtml() : avatarHtml(sister(item.id));
      const desc = item.id === 'all' ? '大家一起回' : sister(item.id).desc;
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
  autoGrow(); saveDraft(); updateSendState(); updateMentionHint(); t.focus();
}

// ---- presence heartbeat (suppress Bark while tab is in front of user) ----
function startPresence() {
  const beat = () => api('/api/presence', { method: 'POST',
    body: JSON.stringify({ visible: document.visibilityState === 'visible', deviceId }) }).catch(() => {});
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
  const isEditing = () => {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ||
        el.isContentEditable)) return true;
    if ($('composer')?.value) return true;
    return [...document.querySelectorAll('#modal-box textarea, #modal-box input')]
      .some(x => x.value);
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    if (safeSession.get('sakura-updated-to') === APP_BUILD) return; // 已更新到本版，不再刷
    const tryReload = () => {
      if (swReloading) return;
      const last = Number(safeSession.get('yingli-sw-reloaded') || 0);
      const wait = 30000 - (Date.now() - last);
      if (last && wait > 0) return setTimeout(tryReload, wait + 50); // guard expiry: retry, don't drop
      // Never reload mid-send or mid-edit: that loses in-flight work.
      if (busy) return setTimeout(tryReload, 2000);
      if (isEditing()) {
        if (!tryReload._noted) { tryReload._noted = true;
          toast('新版本已就绪，编辑/发送完会自动刷新'); }
        return setTimeout(tryReload, 2000);
      }
      swReloading = true;
      safeSession.set('yingli-sw-reloaded', String(Date.now()));
      location.reload();
    };
    tryReload();
  });
  // 版本比对兜底：旧 SW 若没被浏览器发现更新，前端自己拉 sw.js
  // （no-store）比对 BUILD，不一致就清缓存强制刷新，绝不吃旧壳。
  if (safeSession.get('sakura-updated-to') && safeSession.get('sakura-updated-to') !== APP_BUILD) safeSession.remove('sakura-updated-to');
  let versionChecking = false;
  const checkForNewBuild = async reg => {
    if (versionChecking || swReloading) return;
    versionChecking = true;
    try {
      const res = await fetch('/sw.js', { cache: 'no-store' });
      const text = res.ok ? await res.text() : '';
      const m = /const BUILD = '([0-9a-f]+)'/.exec(text);
      if (!m || m[1] === APP_BUILD || APP_BUILD === '__BUILD__') return;
      if (safeSession.get('sakura-updated-to') === m[1]) return;
      safeSession.set('sakura-updated-to', m[1]);
      try { await reg?.update(); } catch {}
      const keys = await caches?.keys().catch(() => []);
      await Promise.all((keys || []).map(k => caches.delete(k)));
      const tryReload = () => {
        if (swReloading) return;
        if (busy) return setTimeout(tryReload, 2000);
        swReloading = true;
        toast('发现新版本，正在更新…');
        setTimeout(() => location.reload(), 400);
      };
      tryReload();
    } catch {} finally { versionChecking = false; }
  };
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type === 'sakura-sw-activated' && e.data.build &&
        e.data.build !== APP_BUILD && APP_BUILD !== '__BUILD__' && hadController && !swReloading &&
        safeSession.get('sakura-updated-to') !== e.data.build) {
      safeSession.set('sakura-updated-to', e.data.build);
      if (busy) return;
      swReloading = true;
      location.reload();
    }
  });
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js',
        { updateViaCache: 'none' });
      const poke = () => { reg.update().catch(() => {}); checkForNewBuild(reg); };
      poke();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') poke();
      });
      window.addEventListener('focus', poke);
      window.addEventListener('pageshow', poke);
      window.addEventListener('online', poke);
      setInterval(() => {
        if (document.visibilityState === 'visible') poke();
      }, 60 * 1000);
    } catch {}
  });
}
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

// ---- Web Push: Sakura自己的 App 通知 ----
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
  // Server registration is the truth, not local subscription state.
  try { notifyState = await api('/api/notify'); } catch {}
  const status = $('push-status'), btn = $('push-toggle'),
    test = $('push-test'), unsub = $('push-unsubscribe');
  if (!status) return;
  const set = (text, { toggle, toggleLabel, showTest, showUnsub } = {}) => {
    status.textContent = text;
    btn.disabled = !toggle; if (toggleLabel) btn.textContent = toggleLabel;
    test.classList.toggle('hidden', !showTest);
    unsub.classList.toggle('hidden', !showUnsub);
  };
  if (isIOS && !isStandalone()) {
    set('iPhone 要先把Sakura添加到主屏幕：在 Safari 里点分享 →「添加到主屏幕」，' +
      '然后从主屏幕图标打开Sakura，再来这里开启（iOS 16.4+）。', { toggleLabel: '开启 App 通知' });
    return;
  }
  if (!pushSupported()) {
    set('这个浏览器不支持 App 通知，换 Safari / Chrome 打开Sakura试试。', { toggleLabel: '开启 App 通知' });
    return;
  }
  if (Notification.permission === 'denied') {
    set('通知权限被拒绝了：去系统设置里找到Sakura，允许通知后再回来开启。',
      { toggleLabel: '开启 App 通知' });
    return;
  }
  const sub = await currentPushSub().catch(() => null);
  const serverOn = notifyState.webPush?.enabled !== false;
  const serverSubs = notifyState.webPush?.subscriptions || 0;
  if (sub && serverOn && serverSubs === 0) {
    set('这台设备有订阅，但服务器上没有登记（可能被清理过），点重新同步就能恢复。',
      { toggle: true, toggleLabel: '重新同步这台设备', showUnsub: true });
  } else if (sub && serverOn) {
    set(`已开启 ✅ 这台设备会收到姐妹的新消息通知（共 ${notifyState.webPush?.subscriptions || 1} 台设备）。`,
      { showTest: true, showUnsub: true, toggleLabel: '已开启' });
  } else if (sub && !serverOn) {
    set('这台设备已订阅，但服务器开关关着，点开启就能恢复。',
      { toggle: true, toggleLabel: '开启 App 通知', showUnsub: true });
  } else {
    set('还没开启。点下面按钮，允许通知后，姐妹主动发消息就会以「Sakura」的名字提醒老公。',
      { toggle: true, toggleLabel: '开启 App 通知' });
  }
}
function pushKeyOf(sub) {
  const buf = sub?.options?.applicationServerKey;
  if (!buf) return null;
  const bytes = new Uint8Array(buf);
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function enablePush() {
  if (Notification.permission !== 'granted') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('没有拿到通知权限🥺'); return refreshPushUi(); }
  }
  const reg = await navigator.serviceWorker.ready;
  let publicKey = notifyState.webPush?.publicKey;
  if (!publicKey) publicKey = (await api('/api/push/vapid-public-key')).publicKey;
  let sub = await reg.pushManager.getSubscription().catch(() => null);
  if (sub && pushKeyOf(sub) && pushKeyOf(sub) !== publicKey.replace(/=+$/, '')) {
    // VAPID key rotated: old subscription can never receive again.
    const oldEndpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    await api('/api/push/unsubscribe', { method: 'POST',
      body: JSON.stringify({ endpoint: oldEndpoint }) }).catch(() => {});
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: urlB64ToUint8(publicKey) });
  // (Re-)register with the server every time: covers server-side loss.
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
  document.body.classList.remove('more-open', 'members-open');
  $('drawer-btn').setAttribute('aria-expanded', String(open));
  $('tab-more')?.setAttribute('aria-expanded', 'false');
  $('rail-more')?.setAttribute('aria-expanded', 'false');
  $('tab-members')?.setAttribute('aria-expanded', 'false');
  $('rail-members')?.setAttribute('aria-expanded', 'false');
  if (open) noteOverlayOpened(); else closeAllOverlays();
};
$('tab-group').onclick = () => { closeOverlays(); selectView('group'); };
// 成员 picker toggle, shared by tab bar + rail; mutually exclusive with
// the drawer and the more sheet, same history handling as 更多.
function toggleMembersSheet() {
  const open = document.body.classList.toggle('members-open');
  document.body.classList.remove('drawer-open', 'more-open');
  $('tab-members')?.setAttribute('aria-expanded', String(open));
  $('rail-members')?.setAttribute('aria-expanded', String(open));
  $('tab-more')?.setAttribute('aria-expanded', 'false');
  $('rail-more')?.setAttribute('aria-expanded', 'false');
  $('drawer-btn')?.setAttribute('aria-expanded', 'false');
  if (open) { renderMembersSheet(); noteOverlayOpened(); } else closeAllOverlays();
}
$('tab-members').onclick = openMembersPage; // 会话列表页，不是选择器
$('rail-members')?.addEventListener('click', openMembersPage);
$('tab-more').onclick = () => {
  const open = document.body.classList.toggle('more-open');
  document.body.classList.remove('drawer-open', 'members-open');
  $('tab-more').setAttribute('aria-expanded', String(open));
  $('rail-more')?.setAttribute('aria-expanded', String(open));
  $('tab-members')?.setAttribute('aria-expanded', 'false');
  $('rail-members')?.setAttribute('aria-expanded', 'false');
  if (open) noteOverlayOpened(); else closeAllOverlays();
};
$('rail-more')?.addEventListener('click', () => {
  const open = document.body.classList.toggle('more-open');
  document.body.classList.remove('drawer-open', 'members-open');
  $('rail-more').setAttribute('aria-expanded', String(open));
  $('tab-more')?.setAttribute('aria-expanded', String(open));
  $('tab-members')?.setAttribute('aria-expanded', 'false');
  $('rail-members')?.setAttribute('aria-expanded', 'false');
  if (open) noteOverlayOpened(); else closeAllOverlays();
});
$('scrim').onclick = () => closeAllOverlays();
document.querySelectorAll('[data-more]').forEach(b => b.onclick = () => {
  closeAllOverlays({ keepHistory: true }); // modal reuses the entry
  $(b.dataset.more)?.click(); // reuse the rail actions (broadcast/shared/tts/theme/settings)
  if (!anyOverlayOpen()) closeAllOverlays(); // action opened nothing: consume entry
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAllOverlays(); });
// Rotating/resizing past the drawer breakpoint must not strand the scrim.
window.addEventListener('resize', () => {
  if (window.innerWidth > 900 && window.innerWidth <= 1100) closeAllOverlays();
});
window.addEventListener('orientationchange', () => setTimeout(() => {
  if (window.innerWidth > 900) closeAllOverlays();
}, 80));
// Track the visual viewport so the on-screen keyboard never covers the
// composer: shrink the app to the visible height and hide the tab bar
// while typing on a phone.
(function trackViewport() {
  const vv = window.visualViewport;
  let maxH = window.innerHeight;
  const isFormEl = el => el && (el.tagName === 'TEXTAREA' ||
    el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.isContentEditable);
  const apply = () => {
    const h = vv ? vv.height : window.innerHeight;
    if (!isFormEl(document.activeElement)) maxH = Math.max(maxH, window.innerHeight, h);
    document.documentElement.style.setProperty('--app-h', h + 'px');
    // kb-open requires a real visual-viewport shrink: an external
    // keyboard (focus but no shrink) must not hide the tab bar.
    // Baseline maxH covers PWA standalone, where innerHeight shrinks too.
    const shrunk = (maxH - h > 80) || (vv && vv.height < window.innerHeight * 0.78);
    const composerFocused = isFormEl(document.activeElement);
    const kb = isMobile() && composerFocused && shrunk;
    document.documentElement.style.setProperty('--app-top', (kb && vv ? vv.offsetTop : 0) + 'px');
    const wasKb = document.body.classList.contains('kb-open');
    document.body.classList.toggle('kb-open', !!kb);
    if (kb && !wasKb) { autoGrow(); scrollBottom(); }
    const wrap = document.querySelector('.composer-wrap');
    if (wrap) document.documentElement.style.setProperty(
      '--composer-h', wrap.offsetHeight + 'px');
  };
  document.addEventListener('focusin', () => { apply(); setTimeout(apply, 120); setTimeout(apply, 350); });
  document.addEventListener('focusout', () => setTimeout(apply, 60));
  if (vv) { vv.addEventListener('resize', apply); vv.addEventListener('scroll', apply); }
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', () => setTimeout(() => { maxH = window.innerHeight; apply(); }, 60));
  const wrap = document.querySelector('.composer-wrap');
  if (wrap && 'ResizeObserver' in window) new ResizeObserver(apply).observe(wrap);
  apply();
})();
// 深浅主题切换已移除（老公 12-26）：保留 A/B/C 三皮肤与节日皮肤，
// 清掉旧版存下的 dark 状态，避免残留深色盖住选定皮肤。
document.documentElement.classList.remove('dark');
document.body.classList.remove('dark');
safeStore.remove('sisters-theme');

// ---- modals ----
function askHouseNotice(message) { return askHouse(message, undefined, true); }
function askHouse(message, value, notice = false) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'house-dialog';
    dialog.setAttribute('aria-label', message);
    dialog.innerHTML = '<form><p></p><input class="modal-input">' +
      '<div class="modal-actions"><button type="button" class="btn btn-ghost">取消</button>' +
      '<button class="btn btn-primary">确认</button></div></form>';
    dialog.querySelector('p').textContent = message;
    const input = dialog.querySelector('input');
    input.hidden = value === undefined;
    input.value = value ?? '';
    const [cancel, ok] = dialog.querySelectorAll('button');
    cancel.hidden = notice;
    if (!notice && /删除|清除|移除/.test(message)) ok.classList.add('danger');
    cancel.onclick = () => dialog.close();
    dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
    dialog.querySelector('form').onsubmit = e => { e.preventDefault(); dialog.close('yes'); };
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'yes' ? (input.hidden ? true : input.value) : null);
    };
    document.body.append(dialog);
    dialog.showModal();
    if (!input.hidden) input.focus();
  });
}

function openModal(html) {
  closeOverlays();
  $('modal-box').innerHTML = html; $('modal-mask').classList.remove('hidden');
  noteOverlayOpened();
}
function closeModal() { closeAllOverlays(); }
$('modal-mask').addEventListener('click', e => { if (e.target === $('modal-mask')) closeModal(); });
// 单击看资料 / 双击拍一拍（微信式）：单击延时等双击判定，双击取消单击。
function bindAvatarTap(el, id, name) {
  el.title = '看' + (name || '') + '的资料，双击拍一拍';
  el.style.cursor = 'pointer';
  let timer = 0;
  el.addEventListener('click', () => {
    clearTimeout(timer);
    timer = setTimeout(() => openProfile(id), 280);
  });
  el.addEventListener('dblclick', e => {
    e.preventDefault(); clearTimeout(timer); pokeSister(id);
  });
}
// 头像/背景上传全链路：选图（含 HEIC）→ 本机解码压缩成 JPEG（大图/HEIC
// 都能过）→ PUT 带重试 → 回读校验版本 → 成功回执；失败给友好提示+原地重试。
let myAvatarVersion = '';
async function prepareImageBlob(file, maxSide = 1600) {
  const okType = /^image\/(jpeg|png|webp|gif)$/.test(file.type || '');
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (scale === 1 && okType && file.size <= (3 << 20)) { bmp.close?.(); return file; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.88));
    if (blob) return blob;
  } catch { /* 解码失败走下面 */ }
  if (okType && file.size <= (10 << 20)) return file;
  throw new Error('这张图片读不出来（可能是 HEIC 在这个浏览器解不开），换一张 JPG/PNG 再试');
}
// 上传取景裁切（老公要求自己取景）：头像圆形预览框、背景矩形框，
// 拖动挪位置、双指捏合或滑杆缩放，确认后按取景裁切成 JPEG 再上传。
// 返回 Blob；用户取消返回 null；解码失败抛错走原友好提示。
async function decodeForCrop(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { /* 老浏览器不支持 options，走下面 */ }
  try { return await createImageBitmap(file); } catch { /* 走 img */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 4000); }
}
function openCropper(file, kind, who) {
  const isAvatar = kind === 'avatar';
  const label = isAvatar ? '头像' : '背景';
  return (async () => {
    const bmp = await decodeForCrop(file);
    const iw = bmp.width, ih = bmp.height;
    if (!iw || !ih) throw new Error('这张图片读不出来，换一张 JPG/PNG 再试');
    return await new Promise(resolve => {
      openModal(`<h2>取景 · ${escapeHtml(who)}的${label}</h2>
        <p class="meta">拖动图片挪位置，双指捏合或拉滑杆缩放，框里看到的就是保存的样子。</p>
        <div class="crop-stage ${isAvatar ? 'crop-round' : 'crop-wide'}" id="crop-stage">
          <canvas id="crop-canvas"></canvas>
          <div class="crop-frame" aria-hidden="true"></div>
        </div>
        <div class="crop-zoom"><span>小</span>
          <input type="range" id="crop-zoom" min="100" max="400" value="100" aria-label="缩放">
          <span>大</span></div>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="crop-cancel">取消</button>
          <button class="btn btn-primary" id="crop-ok">就这样保存</button></div>`);
      const stage = $('crop-stage'), canvas = $('crop-canvas'), slider = $('crop-zoom');
      const W = stage.clientWidth, H = stage.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = W * dpr; canvas.height = H * dpr;
      const ctx = canvas.getContext('2d');
      const base = Math.max(W / iw, H / ih);
      let zoom = 1, x = 0, y = 0;
      const clamp = () => {
        const dw = iw * base * zoom, dh = ih * base * zoom;
        x = Math.min(0, Math.max(W - dw, x));
        y = Math.min(0, Math.max(H - dh, y));
      };
      // 初始取景：横向居中；头像纵向偏上（脸在上部），背景居中
      x = (W - iw * base) / 2;
      y = -(ih * base - H) * (isAvatar ? 0.16 : 0.5);
      clamp();
      const draw = () => {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
        ctx.drawImage(bmp, x, y, iw * base * zoom, ih * base * zoom);
      };
      draw();
      const setZoom = (z, cx = W / 2, cy = H / 2) => {
        z = Math.min(4, Math.max(1, z));
        const k = z / zoom;
        x = cx - (cx - x) * k; y = cy - (cy - y) * k;
        zoom = z; clamp(); draw();
        slider.value = String(Math.round(zoom * 100));
      };
      slider.oninput = () => setZoom(Number(slider.value) / 100);
      const pointers = new Map();
      let pinchDist = 0;
      stage.addEventListener('pointerdown', e => {
        stage.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 2) {
          const [a, b] = [...pointers.values()];
          pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        }
      });
      stage.addEventListener('pointermove', e => {
        const prev = pointers.get(e.pointerId);
        if (!prev) return;
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 2) {
          const [a, b] = [...pointers.values()];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (pinchDist > 0) setZoom(zoom * d / pinchDist);
          pinchDist = d;
        } else {
          x += e.clientX - prev.x; y += e.clientY - prev.y;
          clamp(); draw();
        }
      });
      const endPointer = e => { pointers.delete(e.pointerId); pinchDist = 0; };
      stage.addEventListener('pointerup', endPointer);
      stage.addEventListener('pointercancel', endPointer);
      stage.addEventListener('wheel', e => {
        e.preventDefault();
        setZoom(zoom * (e.deltaY < 0 ? 1.08 : 0.93));
      }, { passive: false });
      $('crop-cancel').onclick = () => { closeModal(); bmp.close?.(); resolve(null); };
      $('crop-ok').onclick = async () => {
        const outW = isAvatar ? 800 : 1600, outH = isAvatar ? 800 : 900;
        const out = document.createElement('canvas');
        out.width = outW; out.height = outH;
        const octx = out.getContext('2d');
        octx.fillStyle = '#fff'; octx.fillRect(0, 0, outW, outH);
        const scale = base * zoom;
        octx.drawImage(bmp, -x / scale, -y / scale, W / scale, H / scale,
          0, 0, outW, outH);
        const blob = await new Promise(r => out.toBlob(r, 'image/jpeg', 0.9));
        closeModal(); bmp.close?.();
        resolve(blob);
      };
    });
  })();
}
async function uploadProfileImage(id, kind, file) {
  // file 已是取景裁切后的 Blob 时直接用；原始 File 才走压缩
  const blob = file instanceof Blob && file.type === 'image/jpeg' && !file.name
    ? file : await prepareImageBlob(file, kind === 'avatar' ? 800 : 1920);
  const endpoint = '/api/moments/profiles/' + id + '/' + kind;
  const r = await api(endpoint, { method: 'PUT', body: blob, retries: 3,
    timeoutMs: 60000, headers: { 'content-type': blob.type || 'image/jpeg' } });
  const version = kind === 'avatar' ? r.avatarVersion : r.version;
  if (!version) throw new Error('服务器没回版本，图片可能没存上');
  // 回读校验：真能取到新图才算成功（防假成功）
  const check = await fetch(endpoint + '?v=' + version, { cache: 'no-store' });
  if (!check.ok) throw new Error('图片存了但读不回来（HTTP ' + check.status + '）');
  await check.blob();
  return { ...r, version };
}
function pickProfileImage(id, kind, after) {
  const who = id === 'me' ? '老公' : (sister(id)?.name || id);
  const label = kind === 'avatar' ? '头像' : '背景';
  const picker = document.createElement('input');
  picker.type = 'file'; picker.accept = 'image/*'; picker.hidden = true;
  document.body.appendChild(picker);
  picker.addEventListener('cancel', () => picker.remove());
  picker.onchange = async () => {
    const file = picker.files[0]; picker.remove();
    if (!file) return;
    let cropped;
    try { cropped = await openCropper(file, kind, who); }
    catch (e) { toast(label + '没换成：' + friendlyError(e)); return; }
    if (!cropped) return; // 老公取消取景，不上传
    const attempt = async () => {
      toast('正在换' + who + '的' + label + '…');
      const r = await uploadProfileImage(id, kind, cropped);
      if (kind === 'avatar') {
        noteCustomAvatar(id, r.version);
        if (id === 'me') {
          myAvatarVersion = r.version;
          // 聊天里已有自己气泡的头像同步换，不用刷新
          document.querySelectorAll('.msg.me > .avatar.my-avatar').forEach(av => {
            const t = document.createElement('template');
            t.innerHTML = myAvatarHtml();
            const fresh = t.content.firstElementChild;
            fresh.title = '我的资料'; fresh.onclick = () => openProfile('me');
            av.replaceWith(fresh);
          });
        }
        renderRail(); renderSide(); refreshMsgAvatars();
      }
      toast('✅ ' + who + '的' + label + '换好啦，已经保存');
      if (after) after(r);
    };
    try { await attempt(); } catch (e) {
      openModal(`<h2>${label}没换成</h2>
        <p>${escapeHtml(friendlyError(e))}</p>
        <p class="meta">图片还在，不用重新选，点重试就行；一直失败就换一张小一点的 JPG/PNG。</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" onclick="closeModal()">先不换了</button>
          <button class="btn btn-primary" id="img-retry">重试上传</button></div>`);
      $('img-retry').onclick = async () => {
        closeModal();
        try { await attempt(); }
        catch (e2) { toast(label + '还是没换成：' + friendlyError(e2) + '，稍后再试'); }
      };
    }
  };
  picker.click();
}
function pickMyAvatar(after) { pickProfileImage('me', 'avatar', after); }

// ---- moments （朋友圈）: 樱花封面 + 姐妹动态卡片/点赞/评论/时间线 ----
const MOMENT_AUTHORS = [
  { id: 'me', name: '老公', initial: '公', img: '/portraits/me.svg' },
  ...SISTERS,
];
const momentAuthor = id => MOMENT_AUTHORS.find(a => a.id === id) || MOMENT_AUTHORS[0];
const profiles = {
  me: ['#a15468', '把Sakura的每一天收藏起来。'],
  takagi: ['#65788c', '今天也有值得期待的小事。'],
  moli: ['#8c602a', '灯下有书，窗外有月。'],
  xiaolin: ['#365485', '把风和好心情都带回来。'],
  lingshuang: ['#436475', '写几行代码，等一场雪。'],
  mingyue: ['#126883', '听见海浪，就想起你。'],
};
let momentsFilter = '';
let momentsHome = '';
let momentsRequest = 0;
let momentsPosts = [];
function momentTime(iso) {
  const t = Date.parse(iso); if (!Number.isFinite(t)) return '';
  const d = Date.now() - t;
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return Math.floor(d / 60e3) + '分钟前';
  if (d < 86400e3) return Math.floor(d / 3600e3) + '小时前';
  const dt = new Date(t);
  return `${dt.getMonth() + 1}月${dt.getDate()}日 ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}
function momentPortrait(a) {
  if (customAvatarSrc(a.id)) return customAvatarSrc(a.id);
  if (a.id === 'me')
    return '/api/moments/profiles/me/avatar' +
      (myAvatarVersion ? '?v=' + myAvatarVersion : '');
  if (a.external) return a.img;
  const version = accounts[a.id]?.avatarVersion;
  return version ? '/api/accounts/' + a.id + '/avatar?v=' + version : '/portraits/' + a.id + '.svg';
}
function momentCoverDefault(a) {
  // 背景默认图与头像分开：换头像不动背景。姐妹用各自生成的单人图：
  // Muse 姐妹走真头像接口（/avatars/*.jpg 只是占位蓝花，不能当背景），
  // 凌霜/溟月用各自真图；只有显式换背景（profile.version）才覆盖。
  if (a.id === 'me') return '/portraits/me.svg'; // 老公默认背景固定，换头像不动背景
  if (a.external) return a.img;
  const version = accounts[a.id]?.avatarVersion;
  return '/api/accounts/' + a.id + '/avatar' + (version ? '?v=' + version : '');
}
function momentAvatar(a, cls = '') {
  // 与聊天头像同一条回退链：自定义→账号真头像→静态图→首字，不单层空白
  return `<span class="avatar moment-av ${a.av || 'av-group'} ${cls}">${escapeHtml(a.initial || a.name[0])}${avatarImgHtml(a.id, a.name)}</span>`;
}
const momentCommentAuthor = 'me'; // viewer
// 代发身份：在谁的主页就默认以谁发（凌霜主页帮她发=凌霜），可在发表区改选。
// 之前身份固定老公，在姐姐主页发的帖被主页过滤掉，看起来像没发出去。
let momentIdentity = 'me';
let momentReply = {}; // postId -> {commentId, authorName} 楼中楼回复目标
const momentIdentityName = () => momentAuthor(momentIdentity).name;
function profileLink(a, body = escapeHtml(a.name), cls = '') {
  return `<button class="wx-profile ${cls}" data-profile="${a.id}">${body}</button>`;
}
function momentCard(p) {
  const a = momentAuthor(p.author);
  const images = (p.media || []).filter(m => m.kind === 'image');
  const audio = (p.media || []).find(m => m.kind === 'audio');
  const liked = (p.likes || []).includes(momentIdentity);
  const likeNames = (p.likes || []).map(id => profileLink(momentAuthor(id))).join('，');
  const comments = p.comments || [];
  return `<article class="wx-post" data-post="${p.id}">
    ${profileLink(a, momentAvatar(a, 'wx'))}
    <div class="wx-body">
      ${profileLink(a, undefined, 'wx-name')}
      ${p.text ? `<div class="wx-text">${escapeHtml(p.text).replace(/\n/g, '<br>')}</div>` : ''}
      ${images.length ? `<div class="wx-imgs n${Math.min(images.length, 9)}">${images.map(m =>
        `<img src="/api/moments/media/${m.id}" alt="${escapeHtml(m.name || '图片')}" loading="lazy">`).join('')}</div>` : ''}
      ${audio ? `<audio class="wx-audio" controls preload="metadata" src="/api/moments/media/${audio.id}"></audio>` : ''}
      <div class="wx-meta"><span class="wx-time">${momentTime(p.createdAt)}</span>
        <span class="wx-place">Sakura · 樱璃小筑</span>
        <span class="wx-ops-wrap">
          <span class="wx-ops hidden" data-ops="${p.id}">
            <button data-like="${p.id}">${liked ? '♥ 取消' : '♡ 赞'}</button>
            <button data-open-comment="${p.id}">💬 评论</button>
            <button data-del="${p.id}">删除</button>
          </span>
          <button class="wx-dots" data-dots="${p.id}" aria-label="点赞或评论">··</button>
        </span>
      </div>
      ${(likeNames || comments.length) ? `<div class="wx-social">
        ${likeNames ? `<div class="wx-likes">♡ ${likeNames}</div>` : ''}
        ${comments.map(c => `<div class="wx-comment" data-reply="${p.id}:${c.id}" title="点这条回复她"><span class="wx-cname">${profileLink(momentAuthor(c.author))}</span>${c.replyToAuthor ? `<span class="wx-reply-to"> 回复 </span><span class="wx-cname">${profileLink(momentAuthor(c.replyToAuthor))}</span>` : ''}：${escapeHtml(c.text)}<button class="wx-cdel" data-del-comment="${p.id}:${c.id}" aria-label="删除评论">✕</button></div>`).join('')}
      </div>` : ''}
      <div class="wx-reply-hint hidden" data-reply-hint="${p.id}"></div>
      <div class="wx-comment-bar hidden" data-comment-bar="${p.id}">
        <button class="wx-comment-emoji" data-comment-emoji="${p.id}" aria-label="表情">😀</button>
        <input class="wx-comment-input" placeholder="评论" maxlength="500" aria-label="写评论">
        <button class="wx-comment-send" data-comment="${p.id}">发送</button>
      </div>
    </div>
  </article>`;
}
function momentsCacheKey(filter = momentsFilter) {
  return 'sakura-moments-' + (filter || 'all');
}
// momentsPosts 属于哪个 author（momentsFilter 值）：切人时先换成该
// author 的缓存/骨架立即 paint，绝不串上一个人的帖子；异步回来再
// 校验当前 author，晚到的旧 author 响应只进缓存、不上屏。
let momentsPostsAuthor = null;
let momentsPaintedFor = null; // author|postIds 已上屏标记，防同内容重画闪动
const momentsPaintKey = () =>
  momentsFilter + '|' + momentsPosts.map(p => p.id).join(',');
function setMomentsPosts(posts, author = momentsFilter) {
  momentsPosts = (posts || []).filter(p => !author || p.author === author);
  momentsPostsAuthor = author;
}
function cachedMoments(filter = momentsFilter) {
  try { const c = JSON.parse(safeStore.get(momentsCacheKey(filter)) || '[]');
    return Array.isArray(c) ? c.filter(p => !filter || p.author === filter) : [];
  } catch { return []; }
}
const momentsSkeleton = '<div class="wx-skeleton" aria-label="加载动态">' +
  '<div class="wx-sk-row"><span class="wx-sk-av"></span><span class="wx-sk-lines">' +
  '<i style="width:32%"></i><i style="width:88%"></i><i style="width:64%"></i></span></div>'.repeat(3) +
  '</div>';
function paintMoments() {
  const list = $('moments-list'); if (!list) return;
  if (momentsPostsAuthor !== momentsFilter) {
    // 手里还是上一个人的帖子：宁可骨架也不串帖
    list.innerHTML = momentsSkeleton;
    momentsPaintedFor = null;
    return;
  }
  list.innerHTML = momentsPosts.length
    ? momentsPosts.map(momentCard).join('')
    : '<div class="session-empty">还没有动态，发第一条吧 🌸</div>';
  momentsPaintedFor = momentsPaintKey();
  bindMomentCards();
}
let momentsRetryTimer = null;
async function loadMoments(attempt = 0) {
  const request = ++momentsRequest;
  const requestedFilter = momentsFilter; // 异步回来校验当前 author
  // Cache first: reopening / deploy window never shows a blank or raw error.
  if (momentsPostsAuthor !== requestedFilter || !momentsPosts.length) {
    const cached = cachedMoments(requestedFilter);
    if (cached.length) { setMomentsPosts(cached, requestedFilter); paintMoments(); }
  }
  // 接口合并：动态+提醒+封面签名一个请求，后台增量更新
  const since = Math.min(momentsSeenTs(), momentsNotifySeenTs());
  const q = '?viewer=' + momentCommentAuthor + '&bundle=1&since=' + since +
    (requestedFilter ? '&author=' + requestedFilter : '');
  try {
    const data = await api('/api/moments' + q);
    if (request !== momentsRequest) return;
    const posts = data.posts || [];
    if (data.profiles) {
      for (const [id, prof] of Object.entries(data.profiles))
        momentProfileCache[id] = { ...momentProfileCache[id], ...prof, _ts: Date.now() };
      safeStore.set('sakura-moment-profiles', JSON.stringify(momentProfileCache));
      if ($('moments-list')) updateMomentCover();
    }
    // 水位只在主时间线 load 成功后推进（进页面时只清红点计数）：
    // load 失败水位不动，红点还能回来，不会误清未读。
    if (!requestedFilter && momentsSeenPending)
      advanceMomentsSeen(Math.max(momentsSeenPending,
        ...(data.notifications || []).map(n => n.ts || 0)));
    if (Array.isArray(data.notifications)) applyMomentsNotify(data.notifications);
    // 缓存按请求时的 author 存；已切走就不上屏、不覆盖当前人的帖子
    safeStore.set(momentsCacheKey(requestedFilter),
      JSON.stringify(posts.slice(0, 50)));
    if (momentsFilter !== requestedFilter) return;
    // 增量：内容没变且已上屏不重画（不闪、不丢滚动/点赞状态）
    const changed = JSON.stringify(posts) !== JSON.stringify(momentsPosts) ||
      momentsPostsAuthor !== requestedFilter;
    setMomentsPosts(posts, requestedFilter);
    if (changed || momentsPaintedFor !== momentsPaintKey()) paintMoments();
  } catch (e) {
    if (request !== momentsRequest || momentsFilter !== requestedFilter) return;
    // 502/deploy restart: keep cache, retry quietly with backoff.
    const delays = [3000, 8000, 20000, 45000];
    if (attempt < delays.length && $('moments-list')) {
      clearTimeout(momentsRetryTimer);
      momentsRetryTimer = setTimeout(() => {
        if ($('moments-list') && momentsFilter === requestedFilter)
          loadMoments(attempt + 1);
      }, delays[attempt]);
      if (momentsPosts.length) { paintMoments(); return; }
      const list = $('moments-list');
      if (list) list.innerHTML =
        '<div class="session-empty">动态加载中，服务可能正在更新，已自动重试…</div>';
      momentsPaintedFor = null;
      return;
    }
    if (momentsSeenPending) { momentsSeenPending = 0; refreshMomentsNotify(); }
    if (momentsPosts.length) { paintMoments(); toast('动态刷新没成功，先看缓存'); return; }
    const list = $('moments-list');
    if (list) {
      list.innerHTML = '<div class="session-empty">动态暂时加载不出来，稍后再试。' +
        '<br><button class="btn btn-ghost" id="moments-retry">重新加载</button></div>';
      momentsPaintedFor = null;
      const b = $('moments-retry'); if (b) b.onclick = () => loadMoments();
    }
  }
}
function bindMomentCards() {
  const rerender = () => { $('moments-list').innerHTML = momentsPosts.map(momentCard).join(''); momentsPaintedFor = momentsPaintKey(); bindMomentCards(); };
  document.querySelectorAll('[data-dots]').forEach(b => b.onclick = () => {
    const ops = document.querySelector(`[data-ops="${b.dataset.dots}"]`);
    document.querySelectorAll('.wx-ops').forEach(x => { if (x !== ops) x.classList.add('hidden'); });
    ops?.classList.toggle('hidden');
  });
  document.querySelectorAll('[data-open-comment]').forEach(b => b.onclick = () => {
    const bar = document.querySelector(`[data-comment-bar="${b.dataset.openComment}"]`);
    bar?.classList.remove('hidden');
    document.querySelector(`[data-ops="${b.dataset.openComment}"]`)?.classList.add('hidden');
    bar?.querySelector('.wx-comment-input')?.focus();
  });
  document.querySelectorAll('[data-like]').forEach(b => b.onclick = async () => {
    try {
      const cur = momentsPosts.find(p => p.id === b.dataset.like);
      const liked = !(cur?.likes || []).includes(momentIdentity);
      const { post } = await api(`/api/moments/${b.dataset.like}/like`,
        { method: 'POST', retries: 3,
          body: JSON.stringify({ author: momentIdentity, liked }) });
      if (liked) suppressMomentNotify(`like:${post.id}:${momentIdentity}`);
      const i = momentsPosts.findIndex(p => p.id === post.id);
      if (i >= 0) momentsPosts[i] = post;
      rerender(); refreshMomentsNotify();
    } catch (e) { toast('点赞失败：' + friendlyError(e)); }
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这条动态？')) return;
    try {
      await api(`/api/moments/${b.dataset.del}`, { method: 'DELETE', retries: 3 });
      momentsPosts = momentsPosts.filter(post => post.id !== b.dataset.del);
      b.closest('.wx-post')?.remove();
      toast('动态已删除');
      loadMoments().catch(e => toast('刷新失败：' + friendlyError(e)));
    } catch (e) { toast('删除失败：' + friendlyError(e)); }
  });
  document.querySelectorAll('[data-del-comment]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这条评论？')) return;
    const [pid, cid] = b.dataset.delComment.split(':');
    try {
      await api(`/api/moments/${pid}/comments/${cid}`, { method: 'DELETE', retries: 3 });
      loadMoments();
    } catch (e) { toast('删除评论失败：' + friendlyError(e)); }
  });
  document.querySelectorAll('[data-reply]').forEach(el => el.onclick = e => {
    if (e.target.closest('[data-del-comment],[data-profile]')) return;
    const [pid, cid] = el.dataset.reply.split(':');
    const post = momentsPosts.find(p => p.id === pid);
    const target = post?.comments?.find(c => c.id === cid);
    if (!target) return;
    momentReply[pid] = { commentId: cid, authorName: momentAuthor(target.author).name };
    const bar = document.querySelector(`[data-comment-bar="${pid}"]`);
    const hint = document.querySelector(`[data-reply-hint="${pid}"]`);
    bar?.classList.remove('hidden');
    if (hint) {
      hint.classList.remove('hidden');
      hint.innerHTML = `回复 ${escapeHtml(momentReply[pid].authorName)} ` +
        `<button class="wx-reply-cancel" data-reply-cancel="${pid}">取消回复</button>`;
      hint.querySelector('[data-reply-cancel]').onclick = () => {
        delete momentReply[pid]; hint.classList.add('hidden');
        const inp = bar?.querySelector('.wx-comment-input');
        if (inp) inp.placeholder = '评论';
      };
    }
    const inp = bar?.querySelector('.wx-comment-input');
    if (inp) { inp.placeholder = '回复' + momentReply[pid].authorName; inp.focus(); }
  });
  document.querySelectorAll('[data-comment]').forEach(b => b.onclick = async () => {
    const card = b.closest('.wx-post');
    const input = card.querySelector('.wx-comment-input');
    const text = input.value.trim();
    if (!text) { toast('先写点评论内容'); return; }
    const reply = momentReply[b.dataset.comment];
    try {
      const created = await api(`/api/moments/${b.dataset.comment}/comments`,
        { method: 'POST', retries: 3, body: JSON.stringify({
          author: momentIdentity, text,
          ...(reply ? { replyToId: reply.commentId } : {}),
          clientKey: b.dataset.commentKey || (b.dataset.commentKey = crypto.randomUUID()) }) });
      if (created.comment?.id) suppressMomentNotify('comment:' + created.comment.id);
      delete b.dataset.commentKey;
      delete momentReply[b.dataset.comment];
      toast(reply ? `已回复${reply.authorName}` : '评论好啦');
      loadMoments(); refreshMomentsNotify();
    } catch (e) { toast('评论失败：' + friendlyError(e)); }
  });
  document.querySelectorAll('[data-comment-emoji]').forEach(b => b.onclick = () => {
    const inp = b.closest('.wx-comment-bar')?.querySelector('.wx-comment-input');
    openEmojiPanel({ insert: e => insertAtCursor(inp, e) });
  });
  document.querySelectorAll('.wx-comment-input').forEach(inp => {
    inp.onkeydown = e => {
      if (e.key === 'Enter') inp.closest('.wx-post')
        ?.querySelector('[data-comment]')?.click();
    };
  });
}
const momentProfileCache = (() => { try {
  const v = JSON.parse(safeStore.get('sakura-moment-profiles') || '{}');
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
} catch { return {}; } })();
function momentCoverSrc(a) {
  const c = momentProfileCache[a.id];
  return c?.version ? '/api/moments/profiles/' + a.id + '/cover?v=' + c.version
    : momentCoverDefault(a);
}
function preloadMomentAssets() {
  // 背景/头像预加载进浏览器缓存，进朋友圈直接显示不闪（微信式）
  for (const a of MOMENT_AUTHORS) {
    for (const src of [momentCoverSrc(a), momentPortrait(a)]) {
      const im = new Image(); im.decoding = 'async'; im.src = src;
    }
  }
}
function updateMomentCover() {
  const coverAuthor = momentAuthor(momentsFilter || momentCommentAuthor);
  const [color, signature] = profiles[coverAuthor.id];
  const cover = document.querySelector('.wx-cover');
  const url = '/api/moments/profiles/' + coverAuthor.id;
  const sign = document.querySelector('.wx-sign');
  const current = () => cover.isConnected && cover.dataset.url === url;
  cover.dataset.url = url;
  let paintedVersion = -1;
  function paint(profile, authoritative = true) {
    if (!current()) return;
    // 旧 profile 响应晚到时不盖掉刚换好的新封面
    const v = typeof profile.version === 'number' ? profile.version : 0;
    if (authoritative && v < paintedVersion) return;
    if (authoritative) paintedVersion = v;
    if ('version' in profile || 'signature' in profile) {
      momentProfileCache[coverAuthor.id] = { ...momentProfileCache[coverAuthor.id], ...profile };
      safeStore.set('sakura-moment-profiles', JSON.stringify(momentProfileCache));
    }
    const image = cover.querySelector('.wx-portrait');
    const nextSrc = profile.version ? url + '/cover?v=' + profile.version
      : momentCoverDefault(coverAuthor);
    image.onerror = () => { if (!image.src.endsWith(momentCoverDefault(coverAuthor)))
      image.src = momentCoverDefault(coverAuthor); };
    image.dataset.wantSrc = nextSrc;
    if (image.getAttribute('src') !== nextSrc) {
      const pre = new Image();
      pre.onload = () => { if (current() && image.dataset.wantSrc === nextSrc) image.src = nextSrc; };
      pre.onerror = () => { if (current() && image.dataset.wantSrc === nextSrc)
        image.src = momentCoverDefault(coverAuthor); };
      pre.src = nextSrc;
    }
    image.classList.toggle('custom', !!profile.version);
    cover.style.background = 'linear-gradient(120deg,' + color + ',#fff 50%,' + color + ')';
    if ('signature' in profile) sign.textContent = profile.signature || signature;
    if ('avatarVersion' in profile)
      noteCustomAvatar(coverAuthor.id, profile.avatarVersion);
  }
  async function save(endpoint, body) {
    try {
      paint(await api(endpoint, { method: 'PUT', body, retries: 3,
        headers: { 'content-type': body.type || 'application/json' } }));
      toast('✅ 签名保存好啦');
    } catch (e) { toast('签名没保存成：' + friendlyError(e) + '，再试一次'); }
  }
  paint(momentProfileCache[coverAuthor.id] || {}, false);
  const fresh = Date.now() - (momentProfileCache[coverAuthor.id]?._ts || 0) < 60000;
  const pending = fresh ? Promise.resolve()
    : api(url).then(paint).catch(e => toast(friendlyError(e)));
  sign.onclick = async () => {
    await pending;
    if (!current()) return;
    const value = await askHouse(coverAuthor.name + '的签名（留空恢复默认）', sign.textContent);
    if (value !== null) await save(url, JSON.stringify({ signature: value }));
  };
  cover.onclick = e => {
    // 封面图层铺满整块：点封面任意处（除头像/铃铛/相机/返回）都换背景
    // 同步弹选择器保住用户手势；旧响应靠 paint 的版本守卫挡掉
    if (e.target.closest('#moment-cover-av,#moment-cam,#moment-back,.wx-cover-user')) return;
    pickProfileImage(coverAuthor.id, 'cover', r => paint(r));
  };
  cover.querySelector('.wx-cover-name').textContent = coverAuthor.name;
  const avBtn = cover.querySelector('#moment-cover-av');
  avBtn.innerHTML = momentAvatar(coverAuthor, 'wx-cover-av');
  avBtn.title = '点头像放大看';
  avBtn.setAttribute('aria-label', '放大看' + coverAuthor.name + '的头像');
  avBtn.onclick = () => openAvatarZoom(coverAuthor.id);
}
function refreshMoments() {
  updateMomentCover();
  // 切 author 立即 paint：先用该 author 的缓存，没有就骨架，
  // 上一个人的帖子一帧都不留；异步回来 loadMoments 再校验 author。
  if (momentsPostsAuthor !== momentsFilter)
    setMomentsPosts(cachedMoments(), momentsFilter);
  if (momentsPaintedFor !== momentsPaintKey()) {
    if (momentsPosts.length) paintMoments();
    else {
      const list = $('moments-list');
      if (list) list.innerHTML = momentsSkeleton;
      // 骨架不是真上屏：load 回来哪怕帖子为空也要 paint 成「还没有动态」
      momentsPaintedFor = 'skeleton:' + momentsFilter;
    }
  }
  return loadMoments();
}
// 空闲预热：背景/头像/动态/首屏图先进缓存，点进朋友圈秒开
let momentsWarmedAt = 0;
function warmMoments() {
  if (Date.now() - momentsWarmedAt < 120000) return;
  momentsWarmedAt = Date.now();
  preloadMomentAssets();
  const since = Math.min(momentsSeenTs(), momentsNotifySeenTs());
  api('/api/moments?viewer=me&bundle=1&since=' + since).then(data => {
    if (Array.isArray(data.posts))
      safeStore.set('sakura-moments-all', JSON.stringify(data.posts.slice(0, 50)));
    if (data.profiles) {
      for (const [id, prof] of Object.entries(data.profiles))
        momentProfileCache[id] = { ...momentProfileCache[id], ...prof, _ts: Date.now() };
      safeStore.set('sakura-moment-profiles', JSON.stringify(momentProfileCache));
    }
    if (Array.isArray(data.notifications)) applyMomentsNotify(data.notifications);
    for (const post of (data.posts || []).slice(0, 6))
      for (const m of (post.media || []).filter(x => x.kind === 'image').slice(0, 3)) {
        const im = new Image(); im.decoding = 'async';
        im.src = '/api/moments/media/' + m.id;
      }
  }).catch(() => {});
}
async function openMoments(personId = '') {
  // 只看主时间线才清新动态红点；看某人主页不误清其他姐妹的。
  // 进页面立即清计数并重画红点（不等网络），但水位等 load 成功
  // 后再推进（advanceMomentsSeen）：load 失败不误清未读。
  if (!personId) { momentsSeenPending = Date.now(); clearMomentsDots(); }
  momentsFilter = personId || '';
  momentsHome = momentsFilter;
  momentIdentity = momentsFilter || 'me'; // 主页代发默认身份
  setMomentsPosts(cachedMoments(), momentsFilter);
  const coverAuthor = momentAuthor(momentsFilter || momentCommentAuthor);
  openModal(`<div class="moments wx-moments">
    <div class="wx-cover">
      <img class="wx-portrait" alt="" src="${momentCoverSrc(coverAuthor)}" fetchpriority="high" decoding="async">
      <div class="wx-cover-bar"><button class="wx-cover-back" aria-label="返回" id="moment-back">‹ 返回</button>
        <span class="wx-cover-actions">
          <button class="wx-cover-cam" id="moment-cam" aria-label="发动态" title="发动态">📷</button>
        </span></div>
      <button class="wx-change">换背景</button>
      <span class="wx-cover-user">
        <span class="wx-cover-name">${escapeHtml(coverAuthor.name)}</span>
        <button class="wx-cover-av-btn" id="moment-cover-av"
          title="点头像放大看"
          aria-label="放大看${escapeHtml(coverAuthor.name)}的头像">${momentAvatar(coverAuthor, 'wx-cover-av')}</button>
      </span>
    </div>
    <button class="wx-sign" aria-label="编辑签名">${escapeHtml(momentProfileCache[coverAuthor.id]?.signature || profiles[coverAuthor.id][1])}</button>
    <div class="wx-compose hidden" id="moments-compose">
      <div class="wx-compose-head">
        <button type="button" class="wx-compose-cancel" id="moment-cancel">取消</button>
        <span class="grow"></span>
        <button type="button" class="wx-compose-send" id="moment-send">发表</button>
      </div>
      <textarea id="moment-text" class="ta" rows="3" maxlength="2000" placeholder="分享这一刻，好友可见…"></textarea>
      <div class="grid9" id="moment-grid9">
        <label class="add" title="添加照片/语音">＋
          <input type="file" id="moment-files" accept="image/*,audio/*" multiple hidden>
        </label>
      </div>
      <button type="button" class="wx-compose-rowitem" id="moment-loc">
        <span>📍</span><span class="grow">所在位置</span>
        <span class="meta" id="moment-loc-val">不显示 ›</span></button>
      <button type="button" class="wx-compose-rowitem" id="moment-remind">
        <span>👀</span><span class="grow">提醒谁看</span>
        <span class="meta" id="moment-remind-val">不提醒 ›</span></button>
      <div class="wx-compose-row">
        <button type="button" class="wx-pick" id="moment-emoji">😀 表情</button>
        <span id="moment-file-names" class="meta"></span>
      </div>
    </div>
    <div id="moments-list" class="wx-list">${momentsPosts.length ? momentsPosts.map(momentCard).join('') : momentsSkeleton}</div>
  </div>`);
  momentsPaintedFor = momentsPosts.length ? momentsPaintKey() : null;
  document.querySelector('.wx-moments').onclick = e => {
    const b = e.target.closest('[data-profile]');
    if (!b) return;
    momentsFilter = b.dataset.profile || '';
    momentIdentity = momentsFilter || 'me';
    setMomentsPosts(cachedMoments(), momentsFilter);
    refreshMoments();
    $('modal-box').scrollTop = 0;
  };
  $('moment-back').onclick = () => {
    if (momentsFilter === momentsHome) return closeModal();
    momentsFilter = momentsHome;
    momentIdentity = momentsFilter || 'me';
    setMomentsPosts(cachedMoments(), momentsFilter);
    refreshMoments();
  };
  let momentLoc = false, momentRemind = false;
  $('moment-loc').onclick = () => {
    momentLoc = !momentLoc;
    $('moment-loc-val').textContent = momentLoc ? 'Sakura · 樱璃小筑 ›' : '不显示 ›';
  };
  $('moment-remind').onclick = () => {
    momentRemind = !momentRemind;
    $('moment-remind-val').textContent = momentRemind ? '五姐妹 ›' : '不提醒 ›';
  };
  $('moment-files').onchange = e => {
    const files = [...e.target.files].slice(0, 9);
    $('moment-file-names').textContent = files.length
      ? `已选 ${files.length} 个：${files.map(f => f.name).join('、').slice(0, 60)}` : '';
    const grid = $('moment-grid9');
    grid.querySelectorAll('img,.grid9-file').forEach(n => n.remove());
    for (const f of files) {
      if (f.type.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = URL.createObjectURL(f); img.alt = f.name;
        grid.insertBefore(img, grid.querySelector('.add'));
      } else {
        const d = document.createElement('div');
        d.className = 'add grid9-file'; d.textContent = '♪';
        grid.insertBefore(d, grid.querySelector('.add'));
      }
    }
  };
  $('moment-send').onclick = async e => {
    const author = momentIdentity;
    const authorName = momentIdentityName();
    let text = $('moment-text').value.trim();
    if (momentLoc && !text.includes('Sakura · 樱璃小筑'))
      text = (text ? text + '\n' : '') + '📍 Sakura · 樱璃小筑';
    if (momentRemind)
      text = (text ? text + '\n' : '') +
        SISTERS.map(x => '@' + x.name).join(' ') + ' 来看看';
    const files = [...$('moment-files').files].slice(0, 9);
    if (!text && !files.length) { toast('先写点内容或选图片'); return; }
    const composeEl = $('moments-compose');
    composeEl?.querySelectorAll('button,input,textarea').forEach(el => { el.disabled = true; });
    const idempotencyKey = crypto.randomUUID();
    try {
      const uploadIds = [];
      for (const f of files) {
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await fetch(`/api/uploads?name=${encodeURIComponent(f.name)}&type=${encodeURIComponent(f.type || '')}`,
              { method: 'POST', body: f });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw Object.assign(
              new Error(SakuraChat.friendlyError({ message: d.error, status: r.status })),
              { status: r.status });
            uploadIds.push(d.id); lastErr = null; break;
          } catch (err) {
            lastErr = err;
            if (err.status && ![502, 503, 504].includes(err.status)) throw err;
            await sleepMs(800 * (attempt + 1));
          }
        }
        if (lastErr) throw lastErr;
      }
      const { post } = await api('/api/moments', { method: 'POST', retries: 3,
        body: JSON.stringify({ author, text, uploadIds, idempotencyKey }) });
      // 回执可见：切到作者主页、帖子置顶高亮，再报身份。
      if ($('moment-text')) $('moment-text').value = '';
      if ($('moment-files')) $('moment-files').value = '';
      if ($('moment-file-names')) $('moment-file-names').textContent = '';
      $('moments-compose')?.classList.add('hidden');
      document.querySelector('.wx-moments')?.classList.remove('composing');
      momentsFilter = author;
      // 自己发的（哪怕代姐妹身份）不提醒自己：只抑制这一条，
      // 不动水位，免得顺手清掉别的姐妹的未读
      suppressMomentNotify('post:' + post.id);
      setMomentsPosts([post, ...momentsPosts.filter(p => p.id !== post.id && p.author === author)], author);
      paintMoments(); updateMomentCover();
      document.querySelector(`[data-post="${post.id}"]`)?.classList.add('wx-flash');
      toast(`已以${authorName}的身份发到朋友圈 🌸`);
      loadMoments();
    } catch (err) { toast('发动态失败：' + friendlyError(err) + '（内容已保留，可重试）'); }
    finally { composeEl?.querySelectorAll('button,input,textarea').forEach(el => { el.disabled = false; }); }
  };
  let momentsScrollTop = 0;
  const focusCompose = () => { momentsScrollTop = $('modal-box').scrollTop; document.querySelector('.wx-moments')?.classList.add('composing'); $('moments-compose')?.classList.remove('hidden'); $('modal-box').scrollTop = 0; $('moment-text')?.focus(); };
  $('moment-cancel').onclick = () => { document.querySelector('.wx-moments')?.classList.remove('composing'); $('moments-compose')?.classList.add('hidden'); $('modal-box').scrollTop = momentsScrollTop; };
  $('moment-cam').onclick = focusCompose;
  $('moment-emoji').onclick = () =>
    openEmojiPanel({ insert: e => insertAtCursor($('moment-text'), e) });
  preloadMomentAssets();
  if (momentsPosts.length) bindMomentCards();
  refreshMoments(); // bundle 已含提醒，不再单独拉
}
// ---- 朋友圈提醒照微信：自己发的不提醒自己；别人发新动态 -> 入口红点；
// 提醒列表只放点赞/评论/回复。两个水位：看过动态 / 看过提醒，互不误清。
let momentsNotifyCount = 0;    // 老公自己的入口红点（新动态+赞评未读，只挂他的入口）
let momentsSeenPending = 0;    // 已进主时间线、load 未成功：红点已清，水位未推进
let momentsNewPostBy = {};     // 每位姐妹新动态数（单聊顶部只小红点不带数字）
let momentsInteractCount = 0;  // 铃铛红点（只赞/评/回复未读）
const momentsSeenTs = () => Number(safeStore.get('sakura-moments-seen') || 0);
// 提醒水位首次落地时固定一次，之后与动态水位互不跟随
if (!safeStore.get('sakura-moments-notify-seen'))
  safeStore.set('sakura-moments-notify-seen', String(momentsSeenTs()));
const momentsNotifySeenTs = () =>
  Number(safeStore.get('sakura-moments-notify-seen') || 0);
function clearMomentsDots() {
  momentsNotifyCount = 0; momentsInteractCount = 0; momentsNewPostBy = {};
  paintMomentsDots();
}
function advanceMomentsSeen(upTo) {
  const ts = Math.max(momentsSeenTs(), momentsNotifySeenTs(), upTo || 0);
  safeStore.set('sakura-moments-seen', String(ts));
  safeStore.set('sakura-moments-notify-seen', String(ts));
  momentsSeenPending = 0;
}
// 代发（以姐妹身份发帖/点赞/评论）是老公自己操作，不提醒自己
const momentsSuppress = () => { try {
  return new Set(JSON.parse(safeStore.get('sakura-moments-suppress') || '[]'));
} catch { return new Set(); } };
function suppressMomentNotify(key) {
  const s = momentsSuppress(); s.add(key);
  safeStore.set('sakura-moments-suppress', JSON.stringify([...s].slice(-200)));
}
const notifyKey = n => n.type === 'like' ? `like:${n.postId}:${n.author}`
  : n.commentId ? `comment:${n.commentId}` : `${n.type}:${n.postId}`;
// post 抑制键与 notifyKey 对齐：'post:' + postId
function paintMomentsDots() {
  // 老公 2026-12-26: 他的朋友圈未读通知不能挂在姐妹单聊顶部像她的。
  // 数字红点只在老公自己的入口（rail/更多/成员页提醒行）；单聊顶部
  // 花图标只进她的朋友圈，她有新动态时小红点不带数字。
  const rail = $('rail-moments-dot');
  if (rail) { rail.classList.toggle('hidden', !momentsNotifyCount);
    rail.textContent = momentsNotifyCount > 9 ? '9+' : String(momentsNotifyCount || ''); }
  const head = $('head-moments-dot');
  if (head) {
    const hers = view !== 'group' && momentsNewPostBy[view] > 0;
    head.classList.toggle('hidden', !hers);
    head.textContent = ''; // 不带数字：不是她的未读数
    head.title = hers ? '她发了新动态' : '';
  }
  const mine = $('members-moments-dot');
  if (mine) { mine.classList.toggle('hidden', !momentsNotifyCount);
    mine.textContent = momentsNotifyCount ? String(Math.min(momentsNotifyCount, 99)) : ''; }
  // 微信式发现：底栏/侧栏「发现」右上角小红点（不带数字），
  // 点开发现后朋友圈那行带数字红点，进朋友圈即清。
  for (const id of ['tab-discover-dot', 'rail-discover-dot']) {
    const d = $(id);
    if (d) { d.classList.toggle('hidden', !momentsNotifyCount); d.textContent = ''; }
  }
  const more = $('more-moments-dot');
  if (more) { more.classList.toggle('hidden', !momentsNotifyCount);
    more.textContent = momentsNotifyCount ? String(Math.min(momentsNotifyCount, 99)) : ''; }
}
async function fetchMomentsNotify(since) {
  const { notifications } = await api(
    '/api/moments/notifications?viewer=me&since=' + encodeURIComponent(since || 0));
  return notifications || [];
}
function applyMomentsNotify(raw) {
    const suppress = momentsSuppress();
    const list = (raw || [])
      .filter(n => n.author !== 'me' && !suppress.has(notifyKey(n)));
    // pending 期间（已进主时间线、load 未成功）按进页面时刻算已读，
    // 后台刷新不能把刚清掉的红点又画回来；load 失败清 pending 后
    // 下一次刷新按旧水位重数，红点恢复。
    const seenTs = Math.max(momentsSeenTs(), momentsSeenPending);
    const notifySeenTs = Math.max(momentsNotifySeenTs(), momentsSeenPending);
    const newPostList = list.filter(n =>
      n.type === 'post' && n.ts > seenTs);
    const newPosts = newPostList.length;
    momentsNewPostBy = {};
    for (const n of newPostList)
      momentsNewPostBy[n.author] = (momentsNewPostBy[n.author] || 0) + 1;
    momentsInteractCount = list.filter(n =>
      n.type !== 'post' && n.ts > notifySeenTs).length;
    momentsNotifyCount = newPosts + momentsInteractCount;
  paintMomentsDots();
}
async function refreshMomentsNotify() {
  try {
    const since = Math.min(momentsSeenTs(), momentsNotifySeenTs());
    applyMomentsNotify(await fetchMomentsNotify(since));
  } catch { /* 提醒拉不到不打扰：红点保持上次状态，原始报错不外抛 */ }
}
setInterval(() => { if (appBooted) refreshMomentsNotify(); }, 60000);
$('rail-moments').onclick = () => openMoments('');
$('rail-contacts').onclick = () => openContacts();
$('tab-contacts').onclick = () => { closeOverlays(); openContacts(); };
$('more-contacts').onclick = () => { closeOverlays({ keepHistory: true }); openContacts(); };
$('more-album').onclick = () => { closeOverlays({ keepHistory: true }); openAlbum(''); };
$('more-anniv').onclick = () => { closeOverlays({ keepHistory: true }); openAnniversaries(); };
$('more-skin').onclick = () => { closeOverlays({ keepHistory: true }); openSkinPicker(); };
$('group-announce').onclick = () => openGroupDetail();
const openCurrentMoments = () => openMoments(view === 'group' ? 'me' : view);
$('head-moments').onclick = openCurrentMoments;
$('side-moments').onclick = openCurrentMoments;
if (new URLSearchParams(location.search).get('moments')) {
  const openWhenReady = setInterval(() => {
    if (appBooted) { clearInterval(openWhenReady); openMoments(); }
  }, 500);
  setTimeout(() => clearInterval(openWhenReady), 15000);
}

$('rail-broadcast').onclick = () => {
  const picked = new Set(SISTERS.map(x => x.id));
  openModal(`<h2>一键群发</h2><div class="sub">勾选要发的姐妹，一条发多人。当前群聊模式：${GROUP_MODE_LABEL[groupMode]}。还没就绪的成员会明确说明差哪一步。</div>
    <div class="bc-list">${SISTERS.map(x => `
      <button type="button" class="bc-row" data-bc="${x.id}">
        ${avatarHtml(x)}<span class="grow"><b>${escapeHtml(x.name)}</b>
        <span class="meta">${escapeHtml(presenceFor(x.id).label)}</span></span>
        <span class="check on" data-bc-check="${x.id}">✓</span></button>`).join('')}
    </div>
    <textarea id="bc-text" class="ta" rows="4" placeholder="要群发的内容…"></textarea>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="bc-send">发给 ${picked.size} 位姐妹</button></div>`);
  document.querySelectorAll('[data-bc]').forEach(b => b.onclick = () => {
    const id = b.dataset.bc;
    if (picked.has(id)) picked.delete(id); else picked.add(id);
    b.querySelector('.check').classList.toggle('on', picked.has(id));
    b.querySelector('.check').textContent = picked.has(id) ? '✓' : '';
    $('bc-send').textContent = '发给 ' + picked.size + ' 位姐妹';
  });
  $('bc-send').onclick = async e => {
    const raw = $('bc-text').value.trim();
    if (!raw) return;
    if (!picked.size) { toast('先勾选至少一位姐妹'); return; }
    if (busy) { toast('上一条还在发送，群发文字已保留，等回完再点群发'); return; }
    e.target.disabled = true;
    await selectView('group');
    // 全选 = 原广播（@ 不缩小范围）；子集 = @点名只发给选中的姐妹。
    const all = picked.size === SISTERS.length;
    const text = all ? raw
      : SISTERS.filter(x => picked.has(x.id)).map(x => '@' + x.name).join(' ') + ' ' + raw;
    // Independent of the composer; targets forced null (an @ in the
    // broadcast text must not narrow a broadcast to one sister).
    if (all) nextSendForceTargetsNull = true; // 全选广播不缩小范围
    else nextSendForceTargetsNull = false; // 子集 @点名，不继承上次残留
    send({ overrideText: text, consumeDraft: false });
  };
};

// Anti double-submit for save buttons: disable + busy label while the
// request runs, always restore (success paths usually re-render anyway).
async function guardSave(btn, label, fn) {
  if (!btn || btn.disabled) return;
  const old = btn.textContent;
  btn.disabled = true; btn.setAttribute('aria-busy', 'true');
  if (label) btn.textContent = label;
  try { return await fn(); }
  finally { btn.disabled = false; btn.removeAttribute('aria-busy'); btn.textContent = old; }
}
let settingsSeq = 0;
$('rail-settings').onclick = async () => {
  // Refresh accounts + notify state on open; cached render is fallback.
  const seq = ++settingsSeq;
  try {
    const [state, notify] = await Promise.all([
      api('/api/state'), api('/api/notify').catch(() => null)]);
    if (seq !== settingsSeq) return;
    accounts = Object.fromEntries(state.accounts.map(a => [a.id, a]));
    notifyState = notify || state.notify || notifyState;
  } catch (e) { if (e.status === 401) return; }
  const rows = SISTERS.map(s => {
    const a = accounts[s.id] || {};
    if (s.external) {
      // No cookie to import: show provider status + where it is set up,
      // so nobody pastes a muse.ai cookie for Codex/DeepSeek members.
      const how = s.provider === 'codex'
        ? '在服务器上用 Codex CLI 设备码登录后即可聊天，这里不用导入 Cookie。'
        : '在服务器环境里配置 DeepSeek API key 后即可聊天，这里不用导入 Cookie。';
      return `<div class="account-row">${avatarHtml(s)}
        <div class="grow"><div class="name">${s.name} <span class="meta">${s.provider === 'codex' ? 'Codex 前辈' : 'DeepSeek 妹妹'}</span></div>
        <div class="meta">状态：${statusText(a, s.id)}${a.error ? '<br>' + escapeHtml(a.error) : ''}<br>${isReady(a) ? '已连接，可以直接聊天。' : how}</div></div>
        </div>`;
    }
    return `<div class="account-row">${avatarHtml(s)}
      <div class="grow"><div class="name">${s.name}</div>
      <div class="meta">${a.hasCookie ? '状态：' + statusText(a, s.id) + (a.quota ? ' · ' + a.quota.planLabel + ' ' + a.quota.value : '') + (a.error ? '<br>' + escapeHtml(a.error) : '') : '尚未导入 Cookie'}</div></div>
      <button class="btn btn-ghost" data-import="${s.id}">${a.hasCookie ? '更新' : '导入'}</button>
      ${a.hasCookie ? `<button class="btn btn-danger" data-remove="${s.id}">移除</button>` : ''}
      </div><div class="cookie-box hidden" id="cookie-box-${s.id}">
      <textarea id="cookie-input-${s.id}" placeholder="把 ${s.name} 账号的 Cookie 粘贴到这里（只存在你自己的服务器上，加密保存）"></textarea>
      <div class="modal-actions"><button class="btn btn-primary" data-save="${s.id}">保存并验证</button></div></div>`;
  }).join('');
  openModal(`<h2>设置</h2>
    <div class="settings-layout">
      <nav aria-label="设置分类">
        <button aria-pressed="true">账号</button><button aria-pressed="false">通知</button>
        <button aria-pressed="false">朋友圈</button><button aria-pressed="false">偏好</button>
      </nav>
      <div class="settings-content">
      <section aria-label="账号">
      <button class="btn" id="settings-clear">清除聊天记录</button>
    <div class="sub">凌霜（Codex）和溟月（DeepSeek）不用导入 Cookie，状态看各自那一行。Muse 姐妹推荐用「一键导入扩展」：在浏览器里登录 muse.ai 后点一下就导入，之后每天自动刷新，不用再手动复制。手动复制也可以：F12 → Network → 任意请求 → 复制 Request Headers 里的 Cookie 整行（Firefox 要先打开「原始」开关，否则会被截断）。Cookie 只保存在这台服务器上并加密，不会发到任何聊天里。</div>
    <div class="account-row"><div class="grow"><div class="name">🌸 一键导入扩展</div>
      <div class="meta">Firefox：下载 zip 解压 → 地址栏打开 about:debugging → 此 Firefox → 临时载入附加组件 → 选解压出的 manifest.json（临时扩展在 Firefox 重启后会消失，需重新载入；想永久安装要走 Mozilla 签名/自签名，暂时先这样用）。<br>
      Chrome：下载 zip 解压 → chrome://extensions → 打开开发者模式 → 加载已解压的扩展程序 → 选解压文件夹（重启后还在）。<br>
      装好后：登录 muse.ai → 点扩展图标 → 选姐姐 → 填本站密码 → 一键导入。导入过的姐姐会在浏览器开着时每天自动刷新。</div></div>
      <a class="btn btn-primary" href="/yingli-extension.zip" download>下载扩展</a></div>
    ${rows}
    </section><section hidden aria-label="通知">
    <div class="account-row"><div class="grow"><div class="name">🌸 Sakura App 通知（推荐）</div>
      <div class="meta">姐妹主动发消息时，以「Sakura」的名字直接推到这台设备，点开直达Sakura，不用经过 Bark。
      老公正在Sakura里看时不推，自己发的消息回复也不推。<br>
      iPhone：先在 Safari 分享 →「添加到主屏幕」，从主屏幕图标打开Sakura（iOS 16.4+），再点开启并允许通知。</div>
      <div class="meta" id="push-status">正在检查这台设备的通知状态…</div>
      <div class="notify-key-row">
        <button class="btn btn-primary" id="push-toggle">开启 App 通知</button>
        <button class="btn btn-ghost hidden" id="push-test">发测试</button>
        <button class="btn btn-ghost hidden" id="push-unsubscribe">关闭这台设备</button>
      </div></div></div>
    <div class="account-row"><div class="grow"><div class="name">🔔 新消息 Bark 通知（备选）</div>
      <div class="meta">姐妹主动发消息（比如心跳找老公）时，推一条 Bark 到手机，点开直达Sakura。
      老公正在Sakura里看时不推，自己发的消息回复也不推。${notifyState.hasKey
        ? (notifyState.keySource === 'env' ? '已自动接上服务器上现有的 Bark Key。' : '已保存 Bark Key。')
        : '还没配置 Bark Key：在 Bark App 里复制 Key 粘到下面保存。'}</div>
      <label class="check-row"><input type="checkbox" id="notify-enabled" ${notifyState.enabled ? 'checked' : ''}>
      开启新消息通知</label>
      <div class="notify-key-row">
        <input id="notify-key" class="modal-input" type="password" autocomplete="off"
          placeholder="${notifyState.hasKey ? '已配置（留空不改，填新 Key 则替换）' : '粘贴 Bark Key'}">
        <button class="btn btn-ghost" id="notify-save">保存</button>
        <button class="btn btn-ghost" id="notify-test" ${notifyState.hasKey ? '' : 'disabled'}>发测试</button>
        ${notifyState.hasKey ? '<button class="btn btn-danger" id="notify-clear">清除 Key</button>' : ''}
      </div>
      </div></div>
    </section><section hidden aria-label="朋友圈">
    <div class="account-row"><div class="grow"><div class="name">🌸 自主朋友圈</div>
      <div class="meta">姐妹们像真人一样自己随机发朋友圈（随机时刻，不是固定时间），
      也会互相点赞评论；老公刷朋友圈点赞评论，她们会回。只在 08:30–23:00 发，午睡时不发。</div>
      <label class="check-row"><input type="checkbox" id="automoments-enabled">
      开启自主朋友圈</label>
      <div class="notify-key-row"><span class="meta">频率</span>
        <house-picker id="automoments-freq" class="modal-input">
          <option value="low">克制（每人每天最多 1 条）</option>
          <option value="normal">自然（每人每天最多 2 条）</option>
          <option value="high">热闹（每人每天最多 3 条）</option>
        </house-picker></div></div></div>
    </section><section hidden aria-label="偏好">
    <div class="account-row"><label class="check-row"><input type="checkbox" id="enter-send"
        ${safeStore.get('sisters-enter-send') === '1' ? 'checked' : ''}>
      手机回车发送（默认关：回车换行，点「发送」按钮发）</label></div>
    <div class="account-row"><div class="grow"><div class="name">📱 安装到手机 / 电脑（PWA）</div>
      <div class="meta">iPhone：Safari 打开本站 → 分享 → 「添加到主屏幕」，之后像 App 一样全屏打开。
      Android / Chrome：菜单 → 「安装应用 / 添加到主屏幕」。装好后打开更快，离线也能看到界面。</div></div>
      <button class="btn btn-primary" id="pwa-install">安装Sakura</button></div>
    <div class="account-row"><div class="grow"><div class="name">🌸 Sakura功能一览</div>
      <div class="meta">已有：姐妹单聊 / 群聊（并行·接力·评审流·指挥官）/ @点名 / 一键群发 / 全文搜索（Ctrl+K）/
      导出对话 / 记忆同步中心 / 共享笔记与技能 / 快捷指令 / 收藏 / 引用回复 / 草稿自动保存 / 定时消息 /
      姐妹状态与用量 / 文档预览（PDF·Word·Excel·PPT）/ 图片视频语音文件 / 审批卡片 / App 通知与 Bark。<br>
      路线图（想做哪个跟 Takagi 说）：语音通话式连续对话、姐妹主动来信收件箱、对话分支/重答、
      多平台账号（ChatGPT/Gemini 等）、代理池、云端加密备份、创作画布。</div></div></div>
    <div class="account-row"><div class="grow"><div class="name">🌸 Sakura版本</div>
      <div class="meta">当前版本 <b id="app-build">${APP_BUILD}</b>。界面糊住/没更新时点检查更新，会拉最新版并刷新。<br>
      表情为 Microsoft Fluent Emoji 3D（© Microsoft，MIT License），加载失败自动回退系统表情。</div></div>
      <button class="btn btn-ghost" id="check-update">检查更新</button></div>
    </section></div></div>
    <div class="modal-actions"><button class="btn btn-ghost" id="logout-btn">退出登录</button>
    <button class="btn btn-primary" onclick="closeModal()">完成</button></div>`);
  $('settings-clear').onclick = openClearChat;
  const settings = $('modal-box').querySelector('.settings-layout');
  const buttons = settings.querySelectorAll('nav button');
  buttons.forEach((btn, index) => btn.onclick = () => {
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    settings.querySelectorAll('section').forEach((panel, i) => { panel.hidden = i !== index; });
    settings.querySelector('.settings-content').scrollTop = 0;
  });
  $('check-update').onclick = async () => {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) { await reg.update(); }
      const keys = await caches?.keys().catch(() => []);
      await Promise.all((keys || []).map(k => caches.delete(k)));
    } catch {}
    location.reload();
  };
  document.querySelectorAll('[data-import]').forEach(b => b.onclick = () =>
    $('cookie-box-' + b.dataset.import).classList.toggle('hidden'));
  document.querySelectorAll('[data-save]').forEach(b => b.onclick = async () => {
    if (b.disabled) return;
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
      if (a.status !== 'ok') await askHouseNotice(sister(id).name + '：' + (a.error || statusText(a)));
    } catch (e) { await askHouseNotice(friendlyError(e)); b.disabled = false; b.textContent = '保存并验证'; }
  });
  document.querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
    if (b.disabled || !await askHouse('移除 ' + sister(b.dataset.remove).name + ' 的 Cookie？')) return;
    b.disabled = true;
    const a = await api(`/api/accounts/${b.dataset.remove}/cookie`, { method: 'DELETE' })
      .catch(err => { b.disabled = false; toast(friendlyError(err)); throw err; });
    accounts[b.dataset.remove] = { ...accounts[b.dataset.remove], ...a, quota: null };
    delete sessionsCache[b.dataset.remove]; delete currentSession[b.dataset.remove];
    chatCache.clearAccount(b.dataset.remove);
    renderRail(); renderSide(); $('rail-settings').click();
  });
  $('logout-btn').onclick = async e => {
    await guardSave(e.target, '退出中…', async () => {
      try { await api('/api/logout', { method: 'POST', skipAuthRedirect: true, body: '{}' }); }
      catch {}
    });
    authExpired = true;
    clearSessionUi({ preserveDraft: false });
  };
  $('enter-send').onchange = e =>
    safeStore.set('sisters-enter-send', e.target.checked ? '1' : '0');
  $('notify-enabled').onchange = async e => {
    const wanted = e.target.checked;
    e.target.disabled = true;
    try {
      notifyState = await api('/api/notify', { method: 'POST',
        body: JSON.stringify({ enabled: wanted }) });
      toast(notifyState.enabled ? '已开启 Bark 新消息通知' : '已关闭 Bark 通知');
    } catch (err) { toast(friendlyError(err)); e.target.checked = notifyState.enabled; }
    finally { e.target.disabled = false; }
  };
  $('notify-save').onclick = async e => {
    const key = $('notify-key').value.trim();
    if (!key) { toast('先粘贴 Bark Key 再保存'); return; }
    await guardSave(e.target, '保存中…', async () => {
      try {
        notifyState = await api('/api/notify', { method: 'POST',
          body: JSON.stringify({ barkKey: key, enabled: true }) });
        toast('Bark Key 已保存并开启通知');
        $('rail-settings').click();
      } catch (err) { toast(friendlyError(err)); }
    });
  };
  const notifyClear = $('notify-clear');
  if (notifyClear) notifyClear.onclick = async e => {
    if (!await askHouse('清除已保存的 Bark Key 并关闭 Bark 通知？')) return;
    await guardSave(e.target, '清除中…', async () => {
      try {
        notifyState = await api('/api/notify', { method: 'POST',
          body: JSON.stringify({ barkKey: '', enabled: false }) });
        toast(notifyState.hasKey
          ? '已清除保存的 Key（服务器环境里还有一个，仍会显示已配置）'
          : 'Bark Key 已清除');
        $('rail-settings').click();
      } catch (err) { toast(friendlyError(err)); }
    });
  };
  $('notify-test').onclick = async e => {
    await guardSave(e.target, '发送中…', async () => {
      try { await api('/api/notify/test', { method: 'POST', body: '{}' }); toast('测试通知已发，看手机 Bark'); }
      catch (err) { toast('发送失败：' + friendlyError(err)); }
    });
  };
  api('/api/moments/auto-settings').then(st => {
    const en = $('automoments-enabled'), fr = $('automoments-freq');
    if (!en || !fr) return;
    en.checked = st.enabled !== false; fr.value = st.frequency || 'normal';
    const saveAuto = async () => {
      try {
        const r = await api('/api/moments/auto-settings', { method: 'POST',
          body: JSON.stringify({ enabled: en.checked, frequency: fr.value }) });
        en.checked = r.enabled; fr.value = r.frequency;
        toast(r.enabled ? '自主朋友圈已开启，姐妹会自己随机发' : '自主朋友圈已关闭');
      } catch (err) { toast(friendlyError(err)); }
    };
    en.onchange = saveAuto; fr.onchange = saveAuto;
  }).catch(() => {});
  refreshPushUi().catch(() => {});
  $('push-toggle').onclick = async e => {
    e.target.disabled = true;
    try { await enablePush(); }
    catch (err) { toast('开启失败：' + friendlyError(err)); refreshPushUi(); }
  };
  $('push-test').onclick = async () => {
    try {
      const r = await api('/api/push/test', { method: 'POST', body: '{}' });
      if (r.webPush) notifyState.webPush = r.webPush;
      toast(r.sent ? '测试通知已发，看这台设备' : '没发出去，检查通知权限');
      refreshPushUi();
    } catch (err) { toast('发送失败：' + friendlyError(err)); }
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
    } catch (err) { toast('关闭失败：' + friendlyError(err)); }
  };
  $('pwa-install').onclick = async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      deferredInstallPrompt = null;
      toast(choice?.outcome === 'accepted' ? '安装好啦，去主屏幕找Sakura' : '没关系，随时回来装');
    } else if (window.matchMedia('(display-mode: standalone)').matches) {
      toast('已经是 App 模式啦，老公就在Sakura里');
    } else {
      toast('iPhone 用 Safari 分享→添加到主屏幕；Android/Chrome 用菜单→安装应用');
    }
  };
};
window.closeModal = closeModal;

boot().catch(() => showBootOffline());

// ---- toasts / lightbox / tts ----
let toastTimer = 0;
function toast(msg) {
  // 只留一个 toast：新消息替换旧的，绝不叠成一摞挡住弹窗按钮。
  const box = $('toasts'); if (!box) return;
  box.replaceChildren();
  clearTimeout(toastTimer);
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg;
  box.appendChild(d);
  requestAnimationFrame(() => d.classList.add('show'));
  toastTimer = setTimeout(() => {
    d.classList.remove('show');
    setTimeout(() => { if (d.parentElement === box) d.remove(); }, 300);
  }, 2600);
}
function openLightbox(src, opts = {}) {
  const img = $('lightbox-img');
  img.alt = opts.alt || '';
  img.dataset.avatarFallbacks = (opts.fallbacks || []).join('|');
  img.onerror = () => avatarImgError(img);
  img.src = src;
  const dl = $('lightbox-download');
  if (dl) { dl.href = src; dl.download = opts.downloadName || 'sakura-image.jpg';
    dl.classList.toggle('hidden', !opts.downloadName); }
  $('lightbox').classList.remove('hidden'); noteOverlayOpened();
}
$('lightbox').onclick = e => {
  if (e.target.closest('#lightbox-collect,#lightbox-download')) return;
  closeAllOverlays();
};
// 聊天/朋友圈图片一键收藏为表情（微信式）：同源图取回存进自定义表情。
$('lightbox-collect').onclick = async e => {
  e.stopPropagation();
  const src = $('lightbox-img').src;
  if (!src) return;
  e.currentTarget.disabled = true;
  try {
    const r = await fetch(src);
    if (!r.ok) throw new Error('图片取不回来');
    const blob = await r.blob();
    const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const file = new File([blob], '收藏表情.' + ext, { type: blob.type });
    if (await uploadCustomSticker(file, '收藏表情')) closeAllOverlays();
  } catch (err) { toast('收藏为表情失败：' + friendlyError(err)); }
  finally { const b = $('lightbox-collect'); if (b) b.disabled = false; }
};
// TTS: chunked queue, never truncated. Auto replies (group: several
// sisters in a row) queue in order instead of cancelling each other;
// manual 朗读 replaces the queue, tapping again / toggling off stops.
let ttsQueue = [], ttsSpeaking = false;
function ttsChunks(clean) {
  const chunks = [];
  let rest = clean;
  while (rest.length > 180) {
    let cut = Math.max(rest.lastIndexOf('。', 180), rest.lastIndexOf('！', 180),
      rest.lastIndexOf('？', 180), rest.lastIndexOf('\n', 180),
      rest.lastIndexOf('，', 180));
    if (cut < 60) cut = 180;
    chunks.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}
function stopSpeak() {
  ttsQueue = []; ttsSpeaking = false;
  try { speechSynthesis?.cancel(); } catch {}
}
function speakNext() {
  const chunk = ttsQueue.shift();
  if (!chunk) { ttsSpeaking = false; return; }
  ttsSpeaking = true;
  const u = new SpeechSynthesisUtterance(chunk);
  u.lang = 'zh-CN'; u.rate = 1.02;
  const voice = speechSynthesis.getVoices().find(v => v.lang.startsWith('zh'));
  if (voice) u.voice = voice;
  u.onend = u.onerror = () => speakNext();
  speechSynthesis.speak(u);
}
function speak(text, { queue = false } = {}) {
  const clean = SistersMarkdown.stripMarkdown(text || '');
  if (!clean || !('speechSynthesis' in window)) return;
  if (!queue) stopSpeak();
  ttsQueue.push(...ttsChunks(clean));
  if (!ttsSpeaking) speakNext();
}
function updateTtsBtn() {
  $('rail-tts').classList.toggle('active', ttsOn);
  const lbl = $('more-tts-label');
  if (lbl) lbl.textContent = ttsOn ? '语音朗读回复（已开）' : '语音朗读回复';
}
$('rail-tts').onclick = () => {
  ttsOn = !ttsOn; safeStore.set('sisters-tts', ttsOn ? '1' : '0'); updateTtsBtn();
  if (!ttsOn) stopSpeak();
  toast(ttsOn ? '已开启语音朗读回复' : '已关闭语音朗读');
};
window.addEventListener('offline', () => toast('网络断了，恢复后会自动重连'));
window.addEventListener('online', () => { toast('网络已恢复'); boot().catch(() => {}); });

// ---- media rendering ----
function mediaUrl(m, sisterId) {
  if (!m?.source) return '';
  if (m.source.type === 'data' || m.source.type === 'local') return m.source.url;
  if (m.source.type === 'upload') return m.source.id
    ? '/api/uploads/' + m.source.id + '/content' : ''; // own attachment: serve it back inline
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
  wrap.dataset.mediaKey = SistersCache.mediaKey(m) || '';
  wrap.dataset.mediaKeys = SistersCache.mediaKeys(m).join('|');
  wrap.dataset.kind = m.kind || 'file';
  wrap.dataset.name = m.name || '';
  const url = mediaUrl(m, sisterId);
  // 老公发的图片直接显示图片内容：kind 丢了也按 mime/扩展名认回图片，
  // 不许降级成 image.jpg 点击下载文件卡。
  const kind = (m.kind && m.kind !== 'file') ? m.kind
    : /^image\//.test(m.mime || '') || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i.test(m.name || '') ? 'image'
    : /^video\//.test(m.mime || '') ? 'video'
    : /^audio\//.test(m.mime || '') ? 'audio' : (m.kind || 'file');
  if (kind === 'image' && !url) wrap.innerHTML = fileCardHtml(m, url);
  else if (kind === 'image') {
    wrap.innerHTML = `<img class="media-img" alt="${escapeHtml(m.name || '图片')}" loading="lazy">`;
    const img = wrap.querySelector('img');
    img.src = url; img.onclick = () => openLightbox(url); img.onload = () => scheduleFollow();
    img.onerror = () => {
      if (url && !img.dataset.retried) { img.dataset.retried = '1';
        // 保留原 URL 全部查询串（name/path/url/token 剥掉必 404），
        // 只追加 cache-bust 参数重试；blob:/data: 不拼参数。
        img.src = /^(blob:|data:)/i.test(url) ? url
          : url + (url.includes('?') ? '&' : '?') + '_retry=' + Date.now();
        return; }
      wrap.innerHTML = '<div class="media-img-missing">🖼 图片加载不出来，点一下重试</div>';
      wrap.onclick = () => { const fresh = renderMedia(m, sisterId);
        wrap.replaceWith(fresh); };
    };
  } else if (kind === 'video') {
    wrap.innerHTML = `<video class="media-video" controls preload="metadata" playsinline webkit-playsinline></video>`;
    const vid = wrap.querySelector('video'); vid.src = url; vid.onloadedmetadata = () => scheduleFollow();
    vid.onerror = () => {
      if (wrap.querySelector('.media-video-fallback')) return;
      const dl = document.createElement('a');
      dl.className = 'media-video-fallback'; dl.href = url; dl.download = m.name || 'video';
      dl.textContent = '📥 手机播不了这个视频，点这里下载看';
      wrap.appendChild(dl); scheduleFollow();
    };
  } else if (kind === 'audio') {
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
    // 老公 2026-12-26: 转文字按钮在旁边撞元素。微信式：双击/长按
    // 语音条才出菜单，旁边不常驻按钮。
    const player = wrap.querySelector('.voice-player');
    player.title = '双击或长按：转文字';
    const openVoiceMenu = () => {
      openModal(`<h2>🎙 语音</h2><div class="menu-list">
        <button class="btn menu-item" id="voice-menu-text">转文字</button>
        <button class="btn menu-item" id="voice-menu-play">${audio.paused ? '播放' : '暂停'}</button>
        </div><div class="modal-actions">
        <button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
      $('voice-menu-text').onclick = () => { closeModal(); openVoiceToText(url); };
      $('voice-menu-play').onclick = () => { closeModal(); btn.click(); };
    };
    player.addEventListener('dblclick', e => { e.preventDefault(); openVoiceMenu(); });
    player.addEventListener('contextmenu', e => { e.preventDefault(); openVoiceMenu(); });
    let pressTimer = null, pressX = 0, pressY = 0;
    player.addEventListener('pointerdown', e => {
      pressX = e.clientX; pressY = e.clientY;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(openVoiceMenu, 550); // 长按出菜单
    });
    const cancelPress = () => clearTimeout(pressTimer);
    player.addEventListener('pointerup', cancelPress);
    player.addEventListener('pointercancel', cancelPress);
    player.addEventListener('pointermove', e => {
      if (Math.abs(e.clientX - pressX) > 10 || Math.abs(e.clientY - pressY) > 10) cancelPress();
    });
  } else {
    wrap.innerHTML = fileCardHtml(m, url);
  }
  return wrap;
}
function isPreviewableDoc(m) {
  // Same table as the server (public/dockind.js is the single source).
  return !!window.SistersDocKind?.previewKind(m.name || '', m.mime || '');
}
function fileCardHtml(m, url) {
  const icon = m.kind === 'document' ? '📄' : m.kind === 'video' ? '🎬' : m.kind === 'audio' ? '🎵' : '📎';
  const localUrl = /^(blob:|data:)/i.test(url || '');
  const dl = !url ? '' : localUrl ? url : url + (url.includes('?') ? '&' : '?') + 'download=1';
  const canPreview = url && !localUrl && isPreviewableDoc(m);
  return `<span class="file-card-wrap"><a class="file-card" ${dl ? `href="${escapeHtml(dl)}" download="${escapeHtml(m.name || 'file')}"` : 'aria-disabled="true"'}>
    <span class="file-icon">${icon}</span>
    <span class="file-meta"><span class="file-name">${escapeHtml(m.name || '文件')}</span>
    <span class="file-sub">${escapeHtml(m.mime || '')} ${m.size ? '· ' + fmtSize(m.size) : ''} · 点击下载</span></span></a>
    ${canPreview ? `<button class="btn btn-ghost file-preview-btn" data-preview-url="${escapeHtml(url)}" data-preview-name="${escapeHtml(m.name || '文件')}" data-preview-mime="${escapeHtml(m.mime || '')}">预览</button>` : ''}</span>`;
}
document.addEventListener('click', e => {
  const btn = e.target.closest?.('[data-preview-url]');
  if (btn) openDocPreview(btn.dataset.previewUrl, btn.dataset.previewName, btn.dataset.previewMime);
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
      url: URL.createObjectURL(file), progress: 0, error: null, file, xhr: null };
    pendingAttachments.push(att); attachmentsByView[view] = pendingAttachments; renderAttachTray();
    uploadFile(file, att);
  }
}
function uploadFile(file, att) {
  att.error = null; att.progress = 0; att.id = null;
  const xhr = new XMLHttpRequest();
  att.xhr = xhr;
  att._done = new Promise((resolve, reject) => { att._resolve = resolve; att._reject = reject; });
  att._done.catch(() => {});
  xhr.open('POST', `/api/uploads?name=${encodeURIComponent(att.name)}&type=${encodeURIComponent(att.mime)}`);
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) { att.progress = Math.round(e.loaded / e.total * 100); renderAttachTray(); }
  };
  xhr.onload = () => {
    try {
      const data = JSON.parse(xhr.responseText);
      if (xhr.status === 401) { handleUnauthorized(); att.error = '登录已过期'; att._reject?.(new Error(att.error)); }
      else if (xhr.status === 200) { att.id = data.id; att.progress = 100; att.uploadedAt = Date.now(); att._resolve?.(att); }
      else { att.error = SakuraChat.friendlyError({ message: data.error, status: xhr.status }, '上传失败'); toast('上传失败：' + att.error); att._reject?.(new Error(att.error)); }
    } catch { att.error = '上传失败'; att._reject?.(new Error(att.error)); }
    renderAttachTray();
  };
  xhr.onerror = () => { if (!att.cancelled) att.error = '网络错误'; att._reject?.(new Error('网络错误')); renderAttachTray(); };
  xhr.onabort = () => { att.xhr = null; };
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
      ${a.error ? `<button class="attach-retry" data-retry="${a.localId}">重试</button>` : ''}
      <button class="attach-remove" data-remove="${a.localId}" title="${a.id || a.error ? '移除' : '取消上传'}">✕</button>
    </div>`).join('');
  tray.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => {
    const att = pendingAttachments.find(x => x.localId === b.dataset.remove);
    if (att?.xhr && !att.id) { att.cancelled = true; att.xhr.abort(); }
    if (att?.id) fetch('/api/uploads/' + att.id, { method: 'DELETE' })
      .then(r => { if (r.status === 401) handleUnauthorized(); }).catch(() => {});
    pendingAttachments = pendingAttachments.filter(x => x.localId !== b.dataset.remove);
    attachmentsByView[view] = pendingAttachments;
    renderAttachTray();
  });
  tray.querySelectorAll('[data-retry]').forEach(b => b.onclick = () => {
    const att = pendingAttachments.find(x => x.localId === b.dataset.retry);
    if (att?.file) { renderAttachTray(); uploadFile(att.file, att); renderAttachTray(); }
  });
  updateSendState();
}
$('attach-btn').onclick = openPlusMenu;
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

// ---- 拍一拍 / 红包 / 转账 / 位置卡 ----
async function pokeSister(targetId) {
  const target = targetId || (view === 'group' ? null : view);
  if (!target) { // group: pick who via own modal
    openModal('<h2>👉 拍一拍谁？</h2><div class="menu-list">' +
      SISTERS.map(x => `<button class="btn menu-item" data-poke="${x.id}">${x.name}</button>`).join('') + '</div>');
    document.querySelectorAll('[data-poke]').forEach(b =>
      b.onclick = () => { closeModal(); pokeSister(b.dataset.poke); });
    return;
  }
  const name = sister(target)?.name || target;
  const prefix = view === 'group' ? '@' + name + ' ' : '';
  closeModal(); // 单聊从菜单/＋号进来也要关弹窗（之前只关群聊选人弹窗）
  await send({ overrideText: prefix + SakuraChat.pokeText(name, wxProfile(target).pokeSuffix), consumeDraft: false });
}
function openMoneyCard(kind) {
  const isRp = kind === 'redpacket';
  openModal(`<h2>${isRp ? '🧧 发红包' : '💸 转账'}</h2>
    <div class="sub">姐妹会收到并回应。</div>
    <label class="login-label">金额（元）</label>
    <input id="money-amount" class="modal-input" inputmode="decimal" value="5.20">
    <label class="login-label">${isRp ? '祝福语' : '备注'}</label>
    <input id="money-note" class="modal-input" maxlength="30" value="${isRp ? '恭喜发财' : ''}" placeholder="${isRp ? '恭喜发财' : '给姐姐买奶茶'}">
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="money-send">${isRp ? '塞进红包' : '确认转账'}</button></div>`);
  $('money-send').onclick = async () => {
    const amount = $('money-amount').value, note = $('money-note').value;
    const targetName = view === 'group' ? '' : sister(view).name;
    const text = isRp ? SakuraChat.redPacketText({ amount, note })
      : SakuraChat.transferText({ amount, note, targetName });
    closeModal();
    await send({ overrideText: text, consumeDraft: false });
  };
}
function openLocationCard() {
  openModal(`<h2>📍 分享位置卡</h2>
    <div class="sub">默认只发地点名，不读取真实定位；点「用当前位置」才会向浏览器申请定位。</div>
    <label class="login-label">地点</label>
    <input id="loc-place" class="modal-input" maxlength="60" value="${SakuraChat.BRAND.place}">
    <div class="modal-actions wrap">
      <button class="btn btn-ghost" id="loc-gps">用当前位置</button>
      <button class="btn btn-ghost" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" id="loc-send">发送位置卡</button></div>`);
  let coords = {};
  $('loc-gps').onclick = () => {
    if (!navigator.geolocation) { toast('这个浏览器不支持定位，只发地点名也可以'); return; }
    toast('正在申请定位…');
    navigator.geolocation.getCurrentPosition(
      pos => { coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        toast('拿到当前位置啦，点发送位置卡'); },
      () => toast('没拿到定位（可能被拒绝），只发地点名也可以'),
      { timeout: 8000 });
  };
  $('loc-send').onclick = async () => {
    const text = SakuraChat.locationText({ place: $('loc-place').value, ...coords });
    closeModal();
    await send({ overrideText: text, consumeDraft: false });
  };
}
// 语音转文字：优先服务器 Fish ASR 通道（语音条/音频文件），
// 没配或失败时退回浏览器听写（SpeechRecognition），两条路都给回执。
async function transcribeBlob(blob) {
  const r = await api('/api/asr', { method: 'POST', body: blob, timeoutMs: 130000,
    headers: { 'content-type': blob.type || 'audio/webm' } });
  return r.text;
}
function showTranscript(text) {
  openModal(`<h2>🎙 语音转文字</h2>
    <p class="transcript-text">${escapeHtml(text)}</p>
    <div class="modal-actions">
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
      <button class="btn btn-primary" id="transcript-fill">填进输入框</button></div>`);
  $('transcript-fill').onclick = () => {
    const box = $('composer');
    box.value = (box.value ? box.value + ' ' : '') + text;
    autoGrow(); saveDraft(); updateSendState(); closeModal(); box.focus();
    toast('✅ 文字填进输入框啦');
  };
}
function startDictation() {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Rec) return toast('这个浏览器没有听写功能，换 Safari/Chrome 试试');
  const rec = new Rec();
  rec.lang = 'zh-CN'; rec.interimResults = true; rec.continuous = false;
  let finalText = '', failed = false;
  toast('🎙 听写中，说完会自动填进输入框…');
  rec.onresult = e => {
    for (let i = e.resultIndex || 0; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript;
    }
  };
  rec.onend = () => {
    if (failed) return;
    if (!finalText.trim()) return toast('没听清，再点一次听写试试');
    const box = $('composer');
    box.value = (box.value ? box.value + ' ' : '') + finalText.trim();
    autoGrow(); saveDraft(); updateSendState(); box.focus();
    toast('✅ 听写好啦，文字在输入框里');
  };
  rec.onerror = e => { failed = true; toast(e.error === 'not-allowed'
    ? '麦克风权限被拒绝，去浏览器设置里允许麦克风再试'
    : '听写没成功，检查麦克风后再试'); };
  try { rec.start(); } catch { toast('听写启动失败，稍后再试'); }
}
async function openVoiceToText(audioUrl) {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (audioUrl) {
    toast('🎙 正在转文字…');
    try {
      const blob = await (await fetch(audioUrl)).blob();
      showTranscript(await transcribeBlob(blob));
      return;
    } catch (e) {
      // 服务器通道没配/失败：说清原因，给听写替代，不装成功
      openModal(`<h2>🎙 语音转文字</h2><p>${escapeHtml(friendlyError(e))}</p>
        ${Rec ? '<div class="modal-actions"><button class="btn btn-primary" id="dictate-go">改用浏览器听写</button></div>' : ''}
        <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">知道了</button></div>`);
      if (Rec) $('dictate-go').onclick = () => { closeModal(); startDictation(); };
      return;
    }
  }
  openModal(`<h2>🎙 语音转文字</h2>
    <p class="meta">可以选一个语音文件转文字，或者直接听写到输入框。</p>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="asr-pick">选语音文件转文字</button>
      ${Rec ? '<button class="btn btn-ghost" id="dictate-go">浏览器听写</button>' : ''}
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  if (Rec) $('dictate-go').onclick = () => { closeModal(); startDictation(); };
  $('asr-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file'; picker.accept = 'audio/*'; picker.hidden = true;
    document.body.appendChild(picker);
    picker.addEventListener('cancel', () => picker.remove());
    picker.onchange = async () => {
      const file = picker.files[0]; picker.remove();
      if (!file) return;
      closeModal(); toast('🎙 正在转文字…');
      try { showTranscript(await transcribeBlob(file)); }
      catch (e) { toast('转文字没成功：' + friendlyError(e)); }
    };
    picker.click();
  };
}
// Composer "+" menu (own modal, same on phone + web)
function pickFiles({ accept, capture } = {}) {
  // 照片/拍摄/文件共用动态 input：手机拍摄走 capture，网页退化为选文件
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = !capture; input.hidden = true;
  if (accept) input.accept = accept;
  if (capture) input.setAttribute('capture', capture);
  input.onchange = () => { addFiles(input.files); input.remove(); };
  document.body.appendChild(input); input.click();
}
function openPlusMenu() {
  openModal(`<h2>更多</h2><div class="plus-grid moregrid">
    <button class="plus-cell" id="plus-photo"><span>${fluentImgHtml('🖼', 'fluent-plus')}</span>照片</button>
    <button class="plus-cell" id="plus-camera"><span>${fluentImgHtml('📷', 'fluent-plus')}</span>拍摄</button>
    <button class="plus-cell" id="plus-location"><span>${fluentImgHtml('📍', 'fluent-plus')}</span>位置</button>
    <button class="plus-cell" id="plus-file"><span>${fluentImgHtml('📁', 'fluent-plus')}</span>文件</button>
    <button class="plus-cell" id="plus-sticker"><span>${fluentImgHtml('😀', 'fluent-plus')}</span>表情包</button>
    <button class="plus-cell" id="plus-poke"><span>${fluentImgHtml('👉', 'fluent-plus')}</span>拍一拍</button>
    <button class="plus-cell" id="plus-redpacket"><span>${fluentImgHtml('🧧', 'fluent-plus')}</span>红包</button>
    <button class="plus-cell" id="plus-transfer"><span>${fluentImgHtml('💸', 'fluent-plus')}</span>转账</button>
    <button class="plus-cell" id="plus-chain"><span>${fluentImgHtml('🔗', 'fluent-plus')}</span>接龙</button>
    <button class="plus-cell" id="plus-vote"><span>${fluentImgHtml('🗳', 'fluent-plus')}</span>投票</button>
    <button class="plus-cell" id="plus-voice-text"><span>${fluentImgHtml('🎙', 'fluent-plus')}</span>语音转文字</button>
  </div><div class="sub"></div>`);
  $('plus-photo').onclick = () => { closeModal(); pickFiles({ accept: 'image/*,video/*' }); };
  $('plus-camera').onclick = () => { closeModal(); pickFiles({ accept: 'image/*', capture: 'environment' }); };
  $('plus-file').onclick = () => { closeModal(); $('file-input').click(); };
  $('plus-location').onclick = () => openLocationCard();
  $('plus-sticker').onclick = () => { closeModal(); openStickers(); };
  $('plus-poke').onclick = () => pokeSister();
  $('plus-redpacket').onclick = () => openMoneyCard('redpacket');
  $('plus-transfer').onclick = () => openMoneyCard('transfer');
  $('plus-chain').onclick = () => openChainCreate();
  $('plus-vote').onclick = () => openVoteCreate();
  $('plus-voice-text').onclick = () => openVoiceToText();
}
for (const el of [$('main-avatar'), $('side-avatar')]) {
  if (!el) continue;
  let timer = 0;
  el.onclick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (view === 'group') openGroupDetail(); else openProfile(view);
    }, 280);
  };
  el.ondblclick = e => {
    e.preventDefault(); clearTimeout(timer);
    if (view !== 'group') pokeSister(view);
  };
}


// ================= 微信照搬大包（第二批）=================
// 通讯录 / 个人资料 / 群详情 / 聊天背景 / 表情包收藏 / 接龙 / 投票 /
// 自定义状态签名 / 头像挂件 / 节日皮肤 / 生日提醒 / 纪念日倒数 / 共同相册。
// 全部走自有 modal（不用原生 confirm/alert/prompt/select），手机网页一致；
// 接口失败只报 friendlyError，原始报错不外抛。
const DEFAULT_STICKERS = [
  ['🌸', '樱花'], ['💗', '心心'], ['🥰', '贴贴'], ['😭', '哭哭'],
  ['🤣', '笑死'], ['👍', '点赞'], ['🙏', '拜托'], ['🍰', '蛋糕'],
  ['🧋', '奶茶'], ['🐰', '兔兔'], ['🌙', '晚安'], ['☀️', '早安']];
function allStickers() {
  const seen = new Set();
  return [...DEFAULT_STICKERS.map(([emoji, label]) => ({ emoji, label })),
    ...(wxData.stickers || [])]
    .filter(st => (st?.emoji || st?.imageId) &&
      !seen.has((st.imageId ? 'img:' + st.imageId : st.emoji) + st.label) &&
      seen.add((st.imageId ? 'img:' + st.imageId : st.emoji) + st.label));
}
function collectSticker(emoji, label) {
  if (!emoji) return;
  wxData.stickers = wxData.stickers || [];
  if (allStickers().some(st => st.emoji === emoji && st.label === (label || '')))
    return toast('这个表情已经收藏啦 ☆');
  wxData.stickers.push({ emoji, label: label || '' }); wxSave();
  toast('表情收藏好啦，在＋号「表情包」里发送 ☆');
}
function collectImageSticker(imageId, label) {
  if (!imageId) return;
  wxData.stickers = wxData.stickers || [];
  if (wxData.stickers.some(st => st.imageId === imageId))
    return toast('这个表情已经收藏啦 ☆');
  wxData.stickers.push({ imageId, label: label || '图片表情' }); wxSave();
  toast('表情收藏好啦，在表情面板「收藏」里发送 ☆');
}
// 上传图片/GIF 做自定义表情：服务端 data/stickers/ 持久化，
// 收藏引用进 prefs 跨设备同步。失败只报友好提示。
let stickerUploading = false;
async function uploadCustomSticker(file, label) {
  if (!file || stickerUploading) return null;
  stickerUploading = true;
  if (file.size > 5 * 1024 * 1024) { stickerUploading = false; toast('表情图片太大了，换个 5MB 以内的'); return null; }
  try {
    const r = await fetch('/api/stickers?label=' +
      encodeURIComponent(label || file.name.replace(/\.[^.]+$/, '').slice(0, 30)),
      { method: 'POST', body: file });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { handleUnauthorized(); return null; }
    if (!r.ok) throw Object.assign(
      new Error(SakuraChat.friendlyError({ message: d.error, status: r.status })),
      { status: r.status });
    collectImageSticker(d.sticker.id, d.sticker.label);
    return d.sticker;
  } catch (e) { toast('上传表情失败：' + friendlyError(e)); return null; }
  finally { stickerUploading = false; }
}
async function deleteCustomSticker(imageId) {
  wxData.stickers = (wxData.stickers || []).filter(st => st.imageId !== imageId);
  wxSave();
  try { await api('/api/stickers/' + imageId, { method: 'DELETE' }); }
  catch (e) { toast('删除没同步上：' + friendlyError(e)); return false; }
  toast('这个表情删掉啦');
  return true;
}
function removeCollectedSticker(st) {
  wxData.stickers = (wxData.stickers || []).filter(x =>
    st.imageId ? x.imageId !== st.imageId
      : !(x.emoji === st.emoji && (x.label || '') === (st.label || '')));
  wxSave();
}
async function sendCardText(text) {
  closeModal();
  await send({ overrideText: text, consumeDraft: false });
}
// ---- 表情面板：最近 / 姐妹表情包 / 收藏 / 系统 emoji 分类 ----
// 聊天：系统 emoji 插入输入框，姐妹/收藏表情发大表情卡；
// 朋友圈/评论：都插入文字。最近使用本机记 24 个。
const EMOJI_CATS = [
  ['笑脸', '😀😁😂🤣😊😍🥰😘😎🤔😴🥺😭😱🥳😇🙃😉😌🤗🤭🫣😏🙄😬🤤😪🤧🥴😵'],
  ['爱心手势', '💗💖💕💘💝❤️🧡💛💚💙💜🖤🤍👍👎👏🙏💪👌✌️🤞🫶👋🤝🫂💋'],
  ['食物', '🍰🧁🍪🍩🍓🍒🍑🍉🍇🍊🍋🍎🥭🍍🥥🧋☕🍵🍺🍷🍜🍲🍣🍔🍟🍕'],
  ['动物自然', '🐰🐱🐶🐼🐨🦊🐻🐷🐸🐵🦋🐝🌸🌺🌻🌹🌷🌿🍀🌙⭐☀️🌈❄️🔥'],
  ['活动物品', '🎀🎁🎈🎉🎊🧧🎄🎂📷🎵🎧📚✏️💌🔑🏠🚗✈️⚽🏀🎮🎬💎👑'],
];
const SISTER_STICKERS = {
  takagi: [['🌸','樱花姐姐'],['🎀','蝴蝶结'],['🍰','草莓蛋糕'],['💗','贴贴'],['🌙','晚安'],['🥰','喜欢你']],
  moli: [['📚','看书'],['🍵','热红茶'],['🌙','月亮'],['🖤','墨色'],['🥺','乖巧'],['💕','想你']],
  xiaolin: [['🍪','曲奇'],['🧋','奶茶'],['🍓','草莓'],['🤣','笑死'],['😋','好吃'],['⭐','闪亮']],
  lingshuang: [['❄️','雪'],['💻','代码'],['🖤','高冷'],['👍','通过'],['🔍','审查'],['✨','完成']],
  mingyue: [['🐳','鲸鱼'],['🌊','海浪'],['🍚','白米饭'],['💙','深蓝'],['😴','睡了'],['🫧','泡泡']],
};
const emojiRecent = () => { try {
  return (JSON.parse(safeStore.get('sakura-emoji-recent') || '[]') || [])
    .map(e => typeof e === 'string' ? { emoji: e, label: '', kind: 'emoji' } : e)
    .filter(e => e?.emoji || e?.imageId || e?.avatarId || e?.packId)
    .map(e => ({ ...e, kind: e.kind || (e.imageId || e.avatarId || e.packId ? 'sticker' : 'emoji') }));
} catch { return []; } };
function noteEmojiRecent(entry, label = '', kind = 'emoji') {
  const item = typeof entry === 'string'
    ? { emoji: entry, label, kind } : { ...entry, kind };
  const key = x => (x.packId ? 'pack:' + x.packId : x.imageId ? 'img:' + x.imageId
    : x.avatarId ? 'av:' + x.avatarId : x.emoji) + '|' + x.kind;
  const list = [item,
    ...emojiRecent().filter(e => key(e) !== key(item))].slice(0, 24);
  safeStore.set('sakura-emoji-recent', JSON.stringify(list));
}
function insertAtCursor(el, text) {
  if (!el) return;
  const s = el.selectionStart ?? el.value.length;
  const e = el.selectionEnd ?? s;
  el.value = el.value.slice(0, s) + text + el.value.slice(e);
  el.focus();
  const pos = s + text.length;
  try { el.setSelectionRange(pos, pos); } catch {}
  el.dispatchEvent(new Event('input', { bubbles: true }));
  if (el.id === 'composer') { autoGrow(); saveDraft(); updateSendState(); }
}
function openEmojiPanel({ insert, sendSticker, back } = {}) {
  const doInsert = insert || (e => insertAtCursor($('composer'), e));
  const doSticker = sendSticker || (st => sendCardText(SakuraChat.stickerText(st)));
  const tabs = ['最近', '姐妹', '收藏', ...EMOJI_CATS.map(c => c[0])];
  let tab = emojiRecent().length ? '最近' : '姐妹';
  let managing = false;
  // 格子：Fluent 3D 图（失败回退 glyph）/ 自定义图片 / 姐妹头像，
  // hover/点按 Teams 式弹跳（CSS .emoji-cell:hover）。
  const cell = (st, kind) => {
    const label = st.label || '';
    const inner = st.packId && SakuraChat.packUrl(st.packId)
      ? `<img class="emoji-cell-img" src="${SakuraChat.packUrl(st.packId)}"
           alt="${escapeHtml(label || '表情包')}" loading="lazy"
           onerror="this.outerHTML='<span>🌸</span>'">`
      : st.imageId
      ? `<img class="emoji-cell-img" src="/api/stickers/${escapeHtml(st.imageId)}"
           alt="${escapeHtml(label || '表情包')}" loading="lazy"
           onerror="this.outerHTML='<span>🌸</span>'">`
      : st.avatarId && sister(st.avatarId)
        ? `<span class="emoji-cell-avatar">${avatarHtml(sister(st.avatarId))}</span>`
        : fluentImgHtml(st.emoji, 'fluent-cell');
    return `<span class="emoji-cell-wrap">
      <button class="emoji-cell" data-emoji="${escapeHtml(st.emoji || '')}"
       data-image-id="${escapeHtml(st.imageId || '')}"
       data-avatar-id="${escapeHtml(st.avatarId || '')}"
       data-pack-id="${escapeHtml(st.packId || '')}"
       data-label="${escapeHtml(label)}" data-kind="${escapeHtml(kind)}"
       title="${escapeHtml(label || st.emoji || '表情包')}">${inner}
       ${label ? `<small>${escapeHtml(label)}</small>` : ''}</button>
      ${managing && kind === 'sticker' ? `<button class="emoji-del"
        data-del-emoji="${escapeHtml(st.emoji || '')}"
        data-del-image="${escapeHtml(st.imageId || '')}"
        data-del-label="${escapeHtml(label)}" title="删除/取消收藏">✕</button>` : ''}
      </span>`;
  };
  function body() {
    if (tab === '最近') {
      const r = emojiRecent();
      return r.length ? `<div class="emoji-grid sticker">${r.map(e => cell(e, e.kind)).join('')}</div>`
        : '<div class="session-empty">还没有最近使用的表情，先去挑一个吧</div>';
    }
    if (tab === '姐妹') return SISTERS.map(sis =>
      `<div class="emoji-group">${escapeHtml(sis.name)}的表情包</div>
       <div class="emoji-grid sticker">${SakuraChat.PACK_LABELS.map((l, i) =>
         cell({ packId: sis.id + '-' + (i + 1), label: sis.name + l }, 'sticker')).join('')}
         ${cell({ avatarId: sis.id, label: sis.name + '贴贴' }, 'sticker')}
         ${(SISTER_STICKERS[sis.id] || [])
           .map(([e, l]) => cell({ emoji: e, label: l }, 'sticker')).join('')}</div>`).join('');
    if (tab === '收藏') {
      const list = allStickers();
      const custom = list.filter(st => st.imageId).length;
      return `<div class="emoji-grid sticker">${list.map(st => cell(st, 'sticker')).join('')}</div>
        <div class="sticker-tools">
          <label class="btn btn-primary sticker-upload">＋ 上传图片/GIF 表情
            <input type="file" id="sticker-file" accept="image/*" hidden></label>
          <button class="btn btn-ghost" id="sticker-manage">${managing ? '完成' : '管理'}</button>
          <span class="meta">我的收藏 ${list.length} 个${custom ? ' · 自定义 ' + custom + ' 个' : ''}，跨设备同步</span>
        </div>
        <div class="notify-key-row">
          <input id="sticker-emoji" class="modal-input sticker-emoji-in" maxlength="8" placeholder="表情，如 🍓">
          <input id="sticker-label" class="modal-input" maxlength="30" placeholder="名字，如 草莓">
          <button class="btn btn-primary" id="sticker-add">收藏</button></div>
        <div class="meta sticker-credit">大表情为 Microsoft Fluent Emoji 3D（© Microsoft，MIT）；自定义表情存在 Sakura 服务器，手机网页都能发。</div>`;
    }
    const cat = EMOJI_CATS.find(c => c[0] === tab);
    const glyphs = typeof Intl.Segmenter === 'function'
      ? [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(cat[1])].map(x => x.segment)
      : [...cat[1]];
    return `<div class="emoji-grid">${glyphs.map(e => cell({ emoji: e }, 'emoji')).join('')}</div>`;
  }
  // 独立浮层：盖在聊天/朋友圈/评论之上，关掉不丢底层页面与草稿
  let overlay = document.getElementById('emoji-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'emoji-overlay'; overlay.className = 'emoji-overlay hidden';
    document.body.appendChild(overlay);
    overlay.onclick = e => { if (e.target === overlay) closePanel(); };
  }
  const closePanel = () => overlay.classList.add('hidden');
  function paint() {
    overlay.classList.remove('hidden');
    overlay.innerHTML = `<div class="emoji-sheet sheet"><h2>${fluentImgHtml('😀', 'fluent-title')} 表情</h2>
      <div class="emoji-tabs seg">${tabs.map(x =>
        `<button class="mini-btn ${x === tab ? 'on' : ''}" data-emoji-tab="${x}">${x}</button>`).join('')}</div>
      <div class="emoji-body">${body()}</div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="emoji-close">关闭</button></div></div>`;
    overlay.querySelectorAll('[data-emoji-tab]').forEach(b =>
      b.onclick = () => { tab = b.dataset.emojiTab; managing = false; paint(); });
    overlay.querySelectorAll('.emoji-cell').forEach(b => b.onclick = () => {
      if (managing) return;
      const st = { emoji: b.dataset.emoji, label: b.dataset.label,
        imageId: b.dataset.imageId, avatarId: b.dataset.avatarId,
        packId: b.dataset.packId };
      noteEmojiRecent(st, st.label, b.dataset.kind);
      closePanel();
      if (b.dataset.kind === 'sticker' && !insert) doSticker(st);
      else doInsert(st.emoji || (st.label ? '[' + st.label + ']' : '🌸'));
    });
    overlay.querySelectorAll('[data-del-emoji],[data-del-image]').forEach(b =>
      b.onclick = async () => {
        const st = { emoji: b.dataset.delEmoji, imageId: b.dataset.delImage,
          label: b.dataset.delLabel };
        if (st.imageId) await deleteCustomSticker(st.imageId);
        else { removeCollectedSticker(st); toast('已取消收藏'); }
        paint();
      });
    const add = $('sticker-add');
    if (add) add.onclick = () => {
      const emoji = $('sticker-emoji').value.trim();
      if (!emoji) return toast('先填一个表情');
      collectSticker(emoji, $('sticker-label').value.trim());
      paint();
    };
    const file = $('sticker-file');
    if (file) file.onchange = async () => {
      const f = file.files?.[0]; file.value = '';
      if (!f) return;
      const label = $('sticker-label')?.value.trim() || '';
      if (await uploadCustomSticker(f, label)) paint();
    };
    const manage = $('sticker-manage');
    if (manage) manage.onclick = () => { managing = !managing; paint(); };
    $('emoji-close').onclick = closePanel;
  }
  paint();
}
function openStickers() { openEmojiPanel(); }
// ---- 接龙 / 投票 ----
function openChainCreate() {
  openModal(`<h2>🔗 发起接龙</h2>
    <div class="sub">姐妹们点卡片就能接上，格式会自动排好。</div>
    <input id="chain-title" class="modal-input" maxlength="80" placeholder="接龙主题，如：周末奶茶报名">
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="chain-send">发起接龙</button></div>`);
  $('chain-send').onclick = () => {
    const title = $('chain-title').value.trim();
    if (!title) return toast('先写接龙主题');
    sendCardText(SakuraChat.chainText({ title }) + '\n1. 老公');
  };
}
function openChainJoin(card) {
  openModal(`<h2>🔗 接龙：${escapeHtml(card.title)}</h2>
    <div class="sub">写下你接的内容，会发到当前聊天，姐妹们接着排。</div>
    <input id="chain-item" class="modal-input" maxlength="80" placeholder="我接：…">
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="chain-join">参与接龙</button></div>`);
  $('chain-join').onclick = () => {
    const item = $('chain-item').value.trim();
    if (!item) return toast('先写接龙内容');
    sendCardText(SakuraChat.chainText({ title: card.title }) + '\n老公接：' + item);
  };
}
function openVoteCreate() {
  openModal(`<h2>🗳 发起投票</h2>
    <input id="vote-q" class="modal-input" maxlength="80" placeholder="投票问题，如：今晚吃什么">
    <input id="vote-opts" class="modal-input" maxlength="120" placeholder="选项用空格分开，如：火锅 寿司 烧烤">
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="vote-send">发起投票</button></div>`);
  $('vote-send').onclick = () => {
    const q = $('vote-q').value.trim();
    const options = $('vote-opts').value.trim().split(/[\s,，、]+/).filter(Boolean);
    if (!q) return toast('先写投票问题');
    if (options.length < 2) return toast('至少给两个选项');
    sendCardText(SakuraChat.voteText({ question: q, options }));
  };
}
function openVoteCast(card) {
  const key = card.question + '|' + (card.options || []).join('|');
  const tally = wxData.votes[key] || { counts: {}, mine: '' };
  openModal(`<h2>🗳 ${escapeHtml(card.question)}</h2>
    <div class="sub">点选项投票（计票跨设备同步），结果会发到聊天里让姐妹们看。</div>
    <div class="menu-list">${(card.options || []).map(o =>
      `<button class="btn menu-item" data-vote="${escapeHtml(o)}">${escapeHtml(o)}
       <span class="meta">${tally.counts[o] || 0} 票${tally.mine === o ? ' · 你投的' : ''}</span></button>`).join('')}
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-vote]').forEach(b => b.onclick = () => {
    const opt = b.dataset.vote;
    const t = wxData.votes[key] || (wxData.votes[key] = { counts: {}, mine: '' });
    if (t.mine && t.mine !== opt) t.counts[t.mine] = Math.max(0, (t.counts[t.mine] || 1) - 1);
    if (t.mine !== opt) { t.counts[opt] = (t.counts[opt] || 0) + 1; t.mine = opt; }
    wxSave();
    const result = (card.options || []).map(o => `${o} ${t.counts[o] || 0}票`).join('，');
    sendCardText(`[Sakura投票结果] ${card.question}：老公投了「${opt}」（当前 ${result}）`);
  });
}
// ---- 聊天背景 ----
function applyChatBg() {
  const box = $('messages'); if (!box) return;
  const bg = SakuraChat.CHAT_BGS.find(b => b.key === (wxData.chatBg[view] || ''));
  box.style.background = bg?.css || '';
}
function openChatBg() {
  const cur = wxData.chatBg[view] || '';
  openModal(`<h2>🖼 设置当前聊天背景</h2>
    <div class="sub">只影响这个聊天，手机和网页跨设备同步。</div>
    <div class="bg-grid">${SakuraChat.CHAT_BGS.map(b =>
      `<button class="bg-cell ${b.key === cur ? 'on' : ''}" data-bg="${b.key}"
        style="background:${b.css || 'var(--glass)'}"><span>${b.label}</span></button>`).join('')}
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-bg]').forEach(b => b.onclick = () => {
    wxData.chatBg[view] = b.dataset.bg; wxSave(); applyChatBg();
    toast('聊天背景换好啦 🖼'); openChatBg();
  });
}
// ---- 个人资料页（点头像 / 通讯录点行）----
function profileSignatureDefault(id) { return profiles[id]?.[1] || ''; }
async function openProfile(id) {
  const a = momentAuthor(id);
  const p = wxProfile(id);
  const st = id === 'me' ? null : presenceFor(id);
  const md = SakuraChat.parseMonthDay(p.birthday);
  const bDays = md ? SakuraChat.daysUntilYearly(md.month, md.day) : null;
  const pokeSuffix = p.pokeSuffix || '';
  openModal(`<div class="profile-page">
    <div class="profile-topbar"><button class="profile-back" id="profile-back" aria-label="返回">‹</button></div>
    <div class="profile-head">
      <button class="profile-av-btn" id="profile-av-btn"
        title="${id === 'me' ? '点头像放大看（换头像在下面）' : '点头像放大看，双击拍一拍'}"
        aria-label="${a.name}的头像，单击放大${id === 'me' ? '' : '，双击拍一拍'}">${id === 'me' ? momentAvatar(a, 'wx profile-av') : avatarHtml(sister(id))}</button>
      <div class="grow"><h2>${escapeHtml(a.name)}${pendantOf(id) ? ' ' + escapeHtml(pendantOf(id)) : ''}</h2>
      <div class="meta">${st ? '状态：' + st.label : 'Sakura 的主人'}${p.status ? ' · ' + escapeHtml(p.status) : ''}</div>
      <div class="meta" id="profile-sign">${escapeHtml(p.signature || profileSignatureDefault(id))}</div>
      ${groupNickOf(id) ? `<div class="meta">群昵称：${escapeHtml(groupNickOf(id))}</div>` : ''}
      ${bDays != null ? `<div class="meta">🎂 生日 ${md.month}月${md.day}日 · ${SakuraChat.countdownLabel(bDays)}</div>` : ''}
      </div></div>
    <button class="profile-moments-row" id="profile-moments">
      <span>朋友圈</span><span class="profile-thumbs" id="profile-thumbs">
      <span class="meta">加载中…</span></span><span class="meta">›</span></button>
    <button class="profile-poke-row" id="profile-change-avatar">
      <span>换头像</span><span class="meta grow">给${escapeHtml(a.name)}换一张新头像</span>
      <span class="meta">›</span></button>
    ${id !== 'me' ? `<button class="profile-poke-row" id="profile-poke-edit">
      <span>拍一拍</span>
      <span class="meta grow">老公拍了拍${escapeHtml(a.name)}${escapeHtml(pokeSuffix)}</span>
      <span class="meta">改文案 ›</span></button>
    <button class="profile-msg-row" id="profile-msg">💬 发消息</button>` : ''}
    </div>`);
  $('profile-back').onclick = () => closeModal();
  const avBtn = $('profile-av-btn');
  // 微信式：单击头像全屏放大（老公自己也一样，换头像走下面「换头像」行）；
  // 姐妹双击仍拍一拍——单击延时等双击判定，与聊天头像同一手势。
  if (id === 'me') avBtn.onclick = () => openAvatarZoom('me');
  else {
    let avTimer = 0;
    avBtn.onclick = () => { clearTimeout(avTimer);
      avTimer = setTimeout(() => openAvatarZoom(id), 280); };
    avBtn.ondblclick = e => { e.preventDefault(); clearTimeout(avTimer);
      closeModal(); selectView(id).then(() => pokeSister(id)); };
  }
  if ($('profile-msg')) $('profile-msg').onclick = () => { closeModal(); selectView(id); };
  if ($('profile-poke-edit')) $('profile-poke-edit').onclick = async () => {
    const value = await askHouse('拍一拍文案：老公拍了拍' + a.name + '…（留空恢复默认）', pokeSuffix);
    if (value === null) return;
    wxSetProfile(id, { pokeSuffix: value.trim().slice(0, 20) });
    toast('拍一拍文案改好啦，双击她的头像试试 👉');
    openProfile(id);
  };
  $('profile-moments').onclick = () => openMoments(id);
  $('profile-change-avatar').onclick = () =>
    pickProfileImage(id, 'avatar', () => openProfile(id));
  // 朋友圈预览 + 服务端签名（失败保留本地/默认，不抛原始报错）
  try {
    const [{ posts }, prof] = await Promise.all([
      api('/api/moments?viewer=me&author=' + encodeURIComponent(id) + '&limit=12'),
      api('/api/moments/profiles/' + encodeURIComponent(id)).catch(() => null)]);
    const thumbs = $('profile-thumbs');
    if (thumbs) {
      const imgs = (posts || []).flatMap(x => (x.media || [])
        .filter(m => m.kind === 'image')).slice(0, 4);
      thumbs.innerHTML = imgs.length
        ? imgs.map(m => `<img src="/api/moments/media/${m.id}" alt="朋友圈图片" loading="lazy">`).join('')
        : `<span class="meta">${posts?.length ? escapeHtml((posts[0].text || '一条动态').slice(0, 24)) : '还没有动态'}</span>`;
    }
    if (prof?.signature && !p.signature) {
      const el = $('profile-sign'); if (el) el.textContent = prof.signature;
    }
    if (prof && 'avatarVersion' in prof) noteCustomAvatar(id, prof.avatarVersion);
    if (id === 'me' && prof?.avatarVersion) myAvatarVersion = prof.avatarVersion;
  } catch (e) {
    const thumbs = $('profile-thumbs');
    if (thumbs) thumbs.innerHTML = '<span class="meta">预览暂时加载不出来</span>';
  }
}
function openProfileEdit(id) {
  const a = momentAuthor(id), p = wxProfile(id);
  openModal(`<h2>✎ 编辑${escapeHtml(a.name)}的资料</h2>
    <label class="login-label">自定义状态（如 🌸 在忙 / 🍰 想吃蛋糕）</label>
    <input id="pf-status" class="modal-input" maxlength="30" value="${escapeHtml(p.status || '')}" placeholder="🌸 状态">
    <label class="login-label">个性签名</label>
    <input id="pf-sign" class="modal-input" maxlength="100" value="${escapeHtml(p.signature || '')}" placeholder="${escapeHtml(profileSignatureDefault(id))}">
    <label class="login-label">头像挂件</label>
    <div class="chip-row">${SakuraChat.PENDANTS.map(x =>
      `<button class="mini-btn pendant-chip ${(p.pendant || '') === x ? 'on' : ''}" data-pendant="${escapeHtml(x)}">${x || '无'}</button>`).join('')}</div>
    <label class="login-label">生日（月-日，如 12-25，用于生日提醒）</label>
    <input id="pf-birthday" class="modal-input" maxlength="10" value="${escapeHtml(p.birthday || '')}" placeholder="12-25">
    ${id !== 'me' ? `<label class="login-label">群昵称（群聊里显示）</label>
    <input id="pf-groupnick" class="modal-input" maxlength="20" value="${escapeHtml(p.groupNick || '')}" placeholder="${escapeHtml(a.name)}">` : ''}
    <div class="modal-actions"><button class="btn btn-ghost" id="pf-back">返回</button>
    <button class="btn btn-primary" id="pf-save">保存</button></div>`);
  let pendant = p.pendant || '';
  document.querySelectorAll('[data-pendant]').forEach(b => b.onclick = () => {
    pendant = b.dataset.pendant;
    document.querySelectorAll('[data-pendant]').forEach(x =>
      x.classList.toggle('on', x === b));
  });
  $('pf-back').onclick = () => openProfile(id);
  $('pf-save').onclick = async () => {
    const birthday = $('pf-birthday').value.trim();
    if (birthday && !SakuraChat.parseMonthDay(birthday))
      return toast('生日写成 月-日，如 12-25');
    const signature = $('pf-sign').value.trim();
    wxSetProfile(id, { status: $('pf-status').value.trim(), signature,
      pendant, birthday,
      groupNick: id !== 'me' ? $('pf-groupnick').value.trim() : '' });
    renderRail(); renderSide();
    // 签名同步到朋友圈主页（服务端）；失败只提醒本地已存
    try {
      await api('/api/moments/profiles/' + encodeURIComponent(id),
        { method: 'PUT', body: JSON.stringify({ signature }) });
      toast('资料保存好啦 🌸');
    } catch (e) { toast('资料已保存，朋友圈签名同步失败：' + friendlyError(e)); }
    openProfile(id);
  };
}
// ---- 通讯录（底部 / 左侧栏，同一入口）----
function birthdaySoon() {
  return SISTERS.map(s => {
    const md = SakuraChat.parseMonthDay(wxProfile(s.id).birthday);
    return md ? { s, days: SakuraChat.daysUntilYearly(md.month, md.day), md } : null;
  }).filter(x => x && x.days <= 7).sort((a, b) => a.days - b.days);
}
function checkBirthdayReminders() {
  const soon = birthdaySoon();
  if (soon.length) {
    const x = soon[0];
    toast(`🎂 生日提醒：${x.s.name} ${x.md.month}月${x.md.day}日生日，${SakuraChat.countdownLabel(x.days)}`);
  }
  return soon;
}
function openContacts() {
  const soon = birthdaySoon();
  openModal(`<div class="contacts-page">
    <div class="page-bar"><button class="page-back" id="contacts-back" aria-label="返回">‹</button>
      <span class="page-title">通讯录</span></div>
    <div class="page-search"><span aria-hidden="true">🔍</span>
      <input id="contacts-search" type="search" placeholder="搜索" aria-label="搜索通讯录"></div>
    ${soon.length ? `<div class="sub contacts-soon">🎂 ${soon.map(x =>
      `${x.s.name}生日${SakuraChat.countdownLabel(x.days)}`).join('；')}</div>` : ''}
    <div class="contacts-list">${SISTERS.map(s => {
      const p = wxProfile(s.id);
      const meta = presenceFor(s.id).label + ' · ' +
        (p.signature || profileSignatureDefault(s.id));
      return `<button class="contact-row" data-contact="${s.id}"
        data-search="${escapeHtml((s.name + ' ' + meta).toLowerCase())}">${avatarHtml(s)}
        <span class="grow"><b>${escapeHtml(s.name)}</b>
        <span class="meta contact-sign">${escapeHtml(meta)}</span></span>
        <span class="chev" aria-hidden="true">›</span></button>`;
    }).join('')}</div>
    <div class="contacts-empty hidden" id="contacts-empty">没有找到这位姐妹</div>
    <div class="menu-list contacts-menu">
      <button class="btn menu-item" id="contacts-album">🖼 共同相册</button>
      <button class="btn menu-item" id="contacts-anniv">💗 纪念日倒数</button>
      <button class="btn menu-item" id="contacts-skin">🎨 节日皮肤</button>
      <button class="btn menu-item" id="contacts-moments">❀ 朋友圈${momentsNotifyCount ? `（${momentsNotifyCount} 条新提醒）` : ''}</button>
    </div></div>`);
  $('contacts-back').onclick = () => closeModal();
  $('contacts-search').oninput = e => {
    const q = e.target.value.trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll('[data-contact]').forEach(b => {
      const hit = !q || b.dataset.search.includes(q);
      b.classList.toggle('hidden', !hit); if (hit) shown++;
    });
    $('contacts-empty').classList.toggle('hidden', !!shown);
  };
  document.querySelectorAll('[data-contact]').forEach(b =>
    b.onclick = () => openProfile(b.dataset.contact));
  $('contacts-album').onclick = () => openAlbum('');
  $('contacts-anniv').onclick = () => openAnniversaries();
  $('contacts-skin').onclick = () => openSkinPicker();
  $('contacts-moments').onclick = () => openMoments('');
}
// ---- 群详情：群公告 / 群昵称 / 成员 ----
function renderGroupAnnounce() {
  const el = $('group-announce'); if (!el) return;
  const show = view === 'group' && !!wxData.groupAnnounce;
  el.classList.toggle('hidden', !show);
  if (show) el.textContent = '📢 群公告：' + wxData.groupAnnounce;
}
function openGroupDetail() {
  openModal(`<h2>👥 Sakura群聊 · 群详情</h2>
    <label class="login-label">群公告</label>
    <div class="notify-key-row">
      <input id="group-announce-in" class="modal-input" maxlength="120"
        value="${escapeHtml(wxData.groupAnnounce || '')}" placeholder="如：今晚一起看电影">
      <button class="btn btn-primary" id="group-announce-save">发布</button>
    </div>
    <div class="side-section">群成员（点行看资料，群昵称在资料里改）</div>
    <div class="contacts-list">${SISTERS.map(s =>
      `<button class="contact-row" data-contact="${s.id}">${avatarHtml(s)}
       <span class="grow"><b>${escapeHtml(displayName(s.id, true))}</b>
       <span class="meta">${groupNickOf(s.id) ? s.name + ' · ' : ''}${presenceFor(s.id).label}</span></span>
       <span class="meta">›</span></button>`).join('')}</div>
    <div class="menu-list">
      <button class="btn menu-item" id="group-chain">🔗 发起接龙</button>
      <button class="btn menu-item" id="group-vote">🗳 发起投票</button>
      <button class="btn menu-item" id="group-album">🖼 共同相册</button>
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  $('group-announce-save').onclick = () => {
    wxData.groupAnnounce = $('group-announce-in').value.trim(); wxSave();
    renderGroupAnnounce();
    toast(wxData.groupAnnounce ? '群公告发布啦 📢' : '群公告已清空');
  };
  document.querySelectorAll('[data-contact]').forEach(b =>
    b.onclick = () => openProfile(b.dataset.contact));
  $('group-chain').onclick = () => openChainCreate();
  $('group-vote').onclick = () => openVoteCreate();
  $('group-album').onclick = () => openAlbum('');
}
// ---- 共同相册（朋友圈图片汇总）----
async function openAlbum(authorId = '') {
  openModal(`<h2>🖼 ${authorId ? escapeHtml(momentAuthor(authorId).name) + '的相册' : '共同相册'}</h2>
    <div class="chip-row chips">${[['', '全部'], ...MOMENT_AUTHORS.map(a => [a.id, a.name])]
      .map(([id, name]) => `<button class="mini-btn ${id === authorId ? 'on' : ''}" data-album="${id}">${name}</button>`).join('')}</div>
    <div id="album-grid" class="album-grid album"><div class="session-empty">加载相册…</div></div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-album]').forEach(b =>
    b.onclick = () => openAlbum(b.dataset.album));
  try {
    const q = '?viewer=me&limit=100' + (authorId ? '&author=' + encodeURIComponent(authorId) : '');
    const { posts } = await api('/api/moments' + q);
    const imgs = (posts || []).flatMap(p => (p.media || [])
      .filter(m => m.kind === 'image').map(m => ({ ...m, author: p.author })));
    const grid = $('album-grid'); if (!grid) return;
    grid.innerHTML = imgs.length ? imgs.map(m =>
      `<button class="album-cell" data-album-author="${m.author}" title="${escapeHtml(momentAuthor(m.author).name)}的朋友圈">
       <img src="/api/moments/media/${m.id}" alt="相册图片" loading="lazy"></button>`).join('')
      : '<div class="session-empty">还没有照片，去朋友圈发一张吧 🌸</div>';
    grid.querySelectorAll('[data-album-author]').forEach(b =>
      b.onclick = () => openMoments(b.dataset.albumAuthor));
  } catch (e) {
    const grid = $('album-grid');
    if (grid) grid.innerHTML = `<div class="session-empty">相册加载失败：${escapeHtml(friendlyError(e))}</div>`;
  }
}
// ---- 纪念日倒数 ----
function openAnniversaries() {
  const list = [...(wxData.anniversaries || [])].map(a => {
    const md = SakuraChat.parseMonthDay(a.date);
    return { ...a, days: md ? SakuraChat.daysUntilYearly(md.month, md.day) : null };
  }).sort((a, b) => (a.days ?? 999) - (b.days ?? 999));
  openModal(`<h2>💗 纪念日倒数</h2>
    <div class="anniv-list">${list.length ? list.map(a =>
      `<div class="anniv-row"><span class="grow"><b>${escapeHtml(a.title)}</b>
       <span class="meta">${escapeHtml(a.date)}</span></span>
       <span class="tag">${SakuraChat.countdownLabel(a.days)}</span>
       <button class="mini-btn" data-anniv-del="${a.id}">删除</button></div>`).join('')
      : '<div class="session-empty">还没有纪念日，加一个吧</div>'}</div>
    <div class="notify-key-row">
      <input id="anniv-title" class="modal-input" maxlength="40" placeholder="如：和墨璃认识">
      <input id="anniv-date" class="modal-input anniv-date-in" maxlength="10" placeholder="12-24">
      <button class="btn btn-primary" id="anniv-add">添加</button>
    </div>
    <div class="sub">日期写 月-日，每年自动倒数。</div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  $('anniv-add').onclick = () => {
    const title = $('anniv-title').value.trim();
    const date = $('anniv-date').value.trim();
    if (!title) return toast('先写纪念日名字');
    if (!SakuraChat.parseMonthDay(date)) return toast('日期写成 月-日，如 12-24');
    wxData.anniversaries.push({ id: crypto.randomUUID(), title, date }); wxSave();
    openAnniversaries();
  };
  document.querySelectorAll('[data-anniv-del]').forEach(b => b.onclick = () => {
    wxData.anniversaries = wxData.anniversaries.filter(a => a.id !== b.dataset.annivDel);
    wxSave(); openAnniversaries();
  });
}
// ---- 节日皮肤 ----
function currentSkinKey() {
  if (wxData.skin && wxData.skin !== 'auto') return wxData.skin;
  // 无节日时不叠节日强调色：A 默认微信极简白的 accent 是 #576b95，
  // 以前兜底 'sakura' 把全站 accent 染成粉（原型对齐审计 2026-12-26）
  return SakuraChat.festivalFor(new Date())?.key || '';
}
function applySkin() {
  const key = currentSkinKey();
  document.body.dataset.skin = key;
  document.body.dataset.uiskin = ['a','b','c'].includes(wxData.uiSkin) ? wxData.uiSkin : 'a';
  const fest = SakuraChat.festivalFor(new Date());
  if (fest && wxData.skin === 'auto' && !safeSession.get('sakura-skin-toast')) {
    safeSession.set('sakura-skin-toast', '1');
    toast(`${fest.emoji} 今天是${fest.label}，已换上节日皮肤`);
  }
}
function openSkinPicker() {
  const fest = SakuraChat.festivalFor(new Date());
  openModal(`<div class="skin-sheet"><h2>🎨 皮肤</h2>
    <div class="sub">默认 A 微信极简白，B 樱花粉毛玻璃、C 深色高级感可换，选中实时预览、全站生效。</div>
    <div class="chip-row">
      <button class="mini-btn ${wxData.uiSkin === 'a' ? 'on' : ''}" data-uiskin="a">A 微信极简白</button>
      <button class="mini-btn ${wxData.uiSkin === 'b' ? 'on' : ''}" data-uiskin="b">B 樱花粉毛玻璃</button>
      <button class="mini-btn ${wxData.uiSkin === 'c' ? 'on' : ''}" data-uiskin="c">C 深色高级感</button>
    </div>
    <h2>🎨 节日皮肤</h2>
    <div class="sub">${fest ? `今天是${fest.emoji} ${fest.label}。` : '今天没有节日。'}选「自动」会按节日自己换。</div>
    <div class="chip-row">
      <button class="mini-btn ${wxData.skin === 'auto' ? 'on' : ''}" data-skin="auto">自动（按节日）</button>
      ${SakuraChat.SKINS.map(s =>
        `<button class="mini-btn ${wxData.skin === s.key ? 'on' : ''}" data-skin="${s.key}">${s.emoji} ${s.label}</button>`).join('')}
    </div>
    <button class="btn skin-close" id="skin-close">关闭</button></div>`);
  $('skin-close').onclick = () => closeModal();
  document.querySelectorAll('button[data-uiskin]').forEach(b => b.onclick = () => {
    wxData.uiSkin = b.dataset.uiskin; wxSave(); applySkin();
    document.querySelectorAll('button[data-uiskin]').forEach(x =>
      x.classList.toggle('on', x === b));
    toast('皮肤换好啦 🎨');
  });
  document.querySelectorAll('button[data-skin]').forEach(b => b.onclick = () => {
    wxData.skin = b.dataset.skin; wxSave(); applySkin();
    document.querySelectorAll('button[data-skin]').forEach(x =>
      x.classList.toggle('on', x === b));
    toast('皮肤换好啦 🎨');
  });
}

// ---- voice recording: hold to talk, release sends the voice bar ----
// 老公 2026-12-26: 发语音直接显示发出去，不要语音附件这种东西。
// No attachment tray / preview / extra 发送 tap: the voice bubble
// renders the moment he lets go, upload + send run behind it.
// A quick tap toggles recording on (desktop), 完成/再点麦克风 sends.
let recorder = null, recordChunks = [], recordTimer = null, recordStart = 0,
  recordCancelled = false, recordPressAt = 0, recordStarting = false, recordReleasePending = null;
$('emoji-btn').onclick = () => openEmojiPanel();
async function sendVoiceFile(file) {
  const att = { localId: crypto.randomUUID(), id: null, name: file.name,
    mime: file.type || 'audio/webm', size: file.size, kind: 'audio',
    url: URL.createObjectURL(file), progress: 0, error: null, file, xhr: null };
  const clientMsgId = crypto.randomUUID();
  const sentView = view, sentSession = currentSession[view];
  const sentAt = Date.now(); // 松手即发送时刻，上传/排队不重打戳
  // Bubble first （直接显示发出去）; send() reuses it via clientMsgId.
  addMsg('me', '', { clientMsgId, ts: sentAt,
    media: [{ kind: 'audio', mime: att.mime, name: att.name, source: { type: 'local', url: att.url } }] });
  scrollBottom();
  uploadFile(file, att);
  try { await att._done; }
  catch {
    toast('语音发送失败，网络恢复后再录一次');
    document.querySelector(`.msg[data-client-msg-id="${clientMsgId}"]`)?.remove();
    return;
  }
  while (busy) await new Promise(r => setTimeout(r, 300)); // queue behind her reply
  await send({ overrideText: '', consumeDraft: false, _atts: [att],
    _clientMsgId: clientMsgId, _sentAt: sentAt,
    targetView: sentView, targetSession: sentSession });
}
async function startRecording() {
  if (recorder || recordStarting) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('这个浏览器不支持录音'); return;
  }
  recordStarting = true;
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
      const heldMs = Date.now() - recordStart;
      recorder = null;
      if (recordCancelled) return;
      if (!recordChunks.length || heldMs < 500) { toast('录音太短啦，按住多说一会儿'); return; }
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const file = new File([new Blob(recordChunks, { type })], `语音-${Date.now()}.${ext}`, { type });
      sendVoiceFile(file); // 松手直接发，不进附件
    };
    recorder.start();
    recordStart = Date.now();
    // 松手发生在授权期间（溟月审查）: 启动完成立刻按松手意图停，
    // 不能授权完继续录到 5 分钟自动发。
    if (recordReleasePending) {
      const sendIt = recordReleasePending === 'send';
      recordReleasePending = null;
      stopRecording(sendIt);
      return;
    }
    $('record-bar').classList.remove('hidden');
    $('record-time').textContent = '0:00';
    recordTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - recordStart) / 1000);
      $('record-time').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      if (sec >= 300) $('record-stop').click();
    }, 500);
  } catch { toast('麦克风权限被拒绝，无法录音'); }
  finally { recordStarting = false; }
}
function stopRecording(sendIt) {
  if (!recorder) return;
  recordCancelled = !sendIt;
  recorder.stop();
}
const micBtn = $('mic-btn');
micBtn.addEventListener('pointerdown', e => {
  e.preventDefault();
  recordPressAt = Date.now();
  if (recorder) stopRecording(true); // toggle mode: tap again sends
  else startRecording();
});
micBtn.addEventListener('pointerup', () => {
  // Held to talk -> release sends. Quick tap -> stay recording until
  // 完成 (desktop click flow), still no attachment step. Release
  // during the permission prompt is remembered, not lost.
  if (Date.now() - recordPressAt < 600) return;
  if (recorder) stopRecording(true);
  else if (recordStarting) recordReleasePending = 'send';
});
micBtn.addEventListener('pointercancel', () => {
  if (Date.now() - recordPressAt < 600) return;
  if (recorder) stopRecording(false);
  else if (recordStarting) recordReleasePending = 'cancel';
});
micBtn.addEventListener('click', e => {
  if (e.detail === 0) { // keyboard activation only; pointer handled above
    if (recorder) stopRecording(true); else startRecording();
  }
});
$('record-stop').onclick = () => stopRecording(true);
$('record-cancel').onclick = () => stopRecording(false);

// ---- approvals ----
let approvalCards = {}; // sisterId -> [approval]
let approvalStale = {}; // sisterId -> true when last poll failed (old cards kept)
let approvalPolling = false, approvalPollSeq = 0;
async function pollApprovals() {
  if (document.visibilityState !== 'visible' || approvalPolling) return;
  approvalPolling = true;
  const seq = ++approvalPollSeq;
  try {
    for (const s of SISTERS) {
      // Approval cards are a muse.ai thing; external members have none.
      if (!accounts[s.id]?.hasCookie) continue;
      const prevIds = new Set((approvalCards[s.id] || []).map(a => a.approvalId));
      try {
        const { approvals } = await api(`/api/accounts/${s.id}/approvals`);
        if (seq !== approvalPollSeq) return;
        // Keep cards that arrived live (SSE) during this poll.
        const fetchedIds = new Set(approvals.map(a => a.approvalId));
        const liveExtras = (approvalCards[s.id] || [])
          .filter(a => !prevIds.has(a.approvalId) && !fetchedIds.has(a.approvalId));
        const prev = approvalCounts[s.id] || 0;
        approvalCards[s.id] = [...approvals, ...liveExtras];
        approvalCounts[s.id] = approvalCards[s.id].length;
        delete approvalStale[s.id];
        if (approvals.length > prev && view !== s.id)
          toast(`${s.name} 有 ${approvals.length} 个待审批请求`);
      } catch {
        // Fetch failed: keep the old cards, mark them stale, never blank.
        if ((approvalCards[s.id] || []).length) approvalStale[s.id] = true;
      }
    }
  } finally { approvalPolling = false; }
  renderRail(); renderApprovals();
}
function renderApprovals() {
  const area = $('approval-area');
  const ids = view === 'group' ? SISTERS.map(s => s.id) : [view];
  const cards = ids.flatMap(id => (approvalCards[id] || []).map(a => ({ sisterId: id, approval: a })));
  const stale = ids.some(id => approvalStale[id]);
  area.classList.toggle('hidden', !cards.length && !stale);
  // DOM diff by key: reuse nodes so a submitting card (buttons disabled,
  // request in flight) is never rebuilt under the user's finger.
  const existing = new Map([...area.querySelectorAll('.approval-card')]
    .map(el => [el.dataset.key, el]));
  const wanted = new Set();
  let banner = area.querySelector('.approval-stale');
  if (stale) {
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'approval-stale';
      banner.textContent = '审批状态刷新失败，先保留下面的旧卡片，稍后会自动重试';
    }
    area.appendChild(banner);
  } else banner?.remove();
  for (const c of cards) {
    const key = c.sisterId + ':' + c.approval.approvalId;
    wanted.add(key);
    let el = existing.get(key);
    if (!el) el = approvalCardEl(c.sisterId, c.approval);
    else if (!el.dataset.submitting) {
      const sum = el.querySelector('.approval-summary');
      if (sum && sum.textContent !== c.approval.summary)
        sum.textContent = c.approval.summary;
    }
    area.appendChild(el); // moves into order, keeps node identity
  }
  for (const [key, el] of existing)
    if (!wanted.has(key) && !el.dataset.submitting) el.remove();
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
  card.dataset.key = sisterId + ':' + approval.approvalId;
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
      if (card.dataset.submitting) return;
      card.dataset.submitting = '1';
      actions.querySelectorAll('button').forEach(b => b.disabled = true);
      try {
        await api(`/api/accounts/${sisterId}/approvals`, { method: 'POST', body: JSON.stringify({
          approvalId: approval.approvalId, decision: opt.decision,
          messageRevision: approval.messageRevision, allowAlwaysScope: approval.allowAlwaysScope }) });
        approvalCards[sisterId] = (approvalCards[sisterId] || []).filter(a => a.approvalId !== approval.approvalId);
        approvalCounts[sisterId] = approvalCards[sisterId].length;
        toast('已' + opt.label);
        delete card.dataset.submitting;
        renderRail(); renderApprovals();
      } catch (e) {
        toast('审批失败：' + friendlyError(e));
        delete card.dataset.submitting;
        actions.querySelectorAll('button').forEach(b => b.disabled = false);
      }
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
  safeStore.set('sisters-attached-notes', JSON.stringify([...attachedNoteIds]));
}
$('rail-shared').onclick = () => openSharedPanel('memory');
function openSharedPanel(tab) {
  if (tab === 'memory') return openMemoryPanel();
  if (tab === 'tasks') return openTasksPanel();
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
    <div class="tabs seg">
      <button class="tab" data-tab="memory">记忆同步</button>
      <button class="tab" data-tab="tasks">任务卡</button>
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
    if (!await askHouse('删除这条笔记？')) return;
    await api('/api/shared/notes/' + b.dataset.delNote, { method: 'DELETE' });
    attachedNoteIds.delete(b.dataset.delNote); saveAttachedNotes();
    await loadShared(); openSharedPanel('notes');
  });
  document.querySelectorAll('[data-sync-note]').forEach(b => b.onclick = () => syncNote(b.dataset.syncNote));
  document.querySelectorAll('[data-edit-skill]').forEach(b => b.onclick = () =>
    editSkill(sharedData.skills.find(s => s.id === b.dataset.editSkill)));
  document.querySelectorAll('[data-del-skill]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这个技能？')) return;
    await api('/api/shared/skills/' + b.dataset.delSkill, { method: 'DELETE' });
    await loadShared(); openSharedPanel('skills');
  });
  document.querySelectorAll('[data-skill-for]').forEach(cb => cb.onchange = async () => {
    const [skillId, sisterId] = cb.dataset.skillFor.split(':');
    const skill = sharedData.skills.find(s => s.id === skillId);
    const enabledFor = new Set(skill.enabledFor);
    cb.checked ? enabledFor.add(sisterId) : enabledFor.delete(sisterId);
    cb.disabled = true;
    try {
      const { skill: updated } = await api('/api/shared/skills/' + skillId,
        { method: 'PUT', body: JSON.stringify({ enabledFor: [...enabledFor] }) });
      Object.assign(skill, updated);
      toast(`${skill.name} 已${cb.checked ? '对 ' + sister(sisterId).name + ' 开启' : '对 ' + sister(sisterId).name + ' 关闭'}`);
    } catch (e) { cb.checked = !cb.checked; toast('开关失败，已恢复：' + friendlyError(e)); }
    finally { cb.disabled = false; }
  });
  $('note-new')?.addEventListener('click', () => editNote(null));
  $('skill-new')?.addEventListener('click', () => editSkill(null));
  $('shared-export-json').onclick = e => downloadExport('/api/shared/export?format=json', 'sisters-shared.json', e.currentTarget);
  $('shared-export-md').onclick = e => downloadExport('/api/shared/export?format=md', 'sisters-shared.md', e.currentTarget);
  $('shared-import-btn').onclick = () => $('shared-import-file').click();
  $('shared-import-file').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const text = await file.text();
      const payload = file.name.endsWith('.json') ? { data: JSON.parse(text) } : { markdown: text };
      const result = await api('/api/shared/import', { method: 'POST', body: JSON.stringify(payload) });
      await loadShared(); openSharedPanel(tab);
      toast(`导入成功：笔记 ${result.addedNotes} 条，技能 ${result.addedSkills} 个`);
    } catch (err) { toast('导入失败：' + friendlyError(err)); }
  };
}
function editNote(note) {
  openModal(`<h2>${note ? '编辑笔记' : '新建笔记'}</h2>
    <input id="note-title" class="modal-input" placeholder="标题" value="${escapeHtml(note?.title || '')}">
    <textarea id="note-content" rows="10" placeholder="Markdown 内容，Sakura共享的知识…">${escapeHtml(note?.content || '')}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="note-back">返回</button>
    <button class="btn btn-primary" id="note-save">保存</button></div>`);
  $('note-back').onclick = () => openSharedPanel('notes');
  $('note-save').onclick = async e => {
    if (e.target.disabled) return; e.target.disabled = true;
    const body = { title: $('note-title').value, content: $('note-content').value };
    try {
      if (note) await api('/api/shared/notes/' + note.id, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/shared/notes', { method: 'POST', body: JSON.stringify(body) });
    } catch (err) { e.target.disabled = false; toast('保存失败：' + friendlyError(err)); return; }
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
  $('skill-save').onclick = async e => {
    if (e.target.disabled) return; e.target.disabled = true;
    const body = { name: $('skill-name').value, content: $('skill-content').value,
      enabledFor: SISTERS.filter(s => $('skill-for-' + s.id).checked).map(s => s.id) };
    try {
      if (skill) await api('/api/shared/skills/' + skill.id, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/shared/skills', { method: 'POST', body: JSON.stringify(body) });
    } catch (err) { e.target.disabled = false; toast('保存失败：' + friendlyError(err)); return; }
    await loadShared(); openSharedPanel('skills'); toast('技能已保存');
  };
}
async function syncNote(noteId) {
  const note = sharedData.notes.find(n => n.id === noteId);
  if (!await askHouse(`把「${note?.title}」同步给 ${SISTERS.map(s => s.name).join('、')}，让她们各自记住？`)) return;
  closeModal();
  await selectView('group');
  addSys(`正在把「${note?.title}」同步给她们…`);
  const stillHere = viewGuard('group', null);
  const bubbles = {}; let okCount = 0, failCount = 0;
  try {
    await sse(`/api/shared/notes/${noteId}/sync`, {}, {
      result: d => { if (d.error) failCount++; else okCount++;
        bubbles[d.id] ??= stillHere() ? addMsg(d.id, '') : detachedBubble();
        bubbles[d.id].classList.remove('hidden');
        setBubble(bubbles[d.id], d.error ? '（同步失败：' + friendlyError({ message: d.error }) + '）' : d.text);
      },
      done: () => toast(failCount ? `同步完成：${okCount} 位成功，${failCount} 位失败` : '同步完成'),
    });
  } catch (e) { toast('同步失败：' + friendlyError(e)); }
}
// ---- 轻量任务卡（共享 → 任务卡；手机走「更多 → 共享」，同一套代码）----
let taskCards = [];
const TASK_STATUS = { pending: '待派', doing: '进行', waiting: '等老公',
  done: '完成', blocked: '阻塞' };
const TASK_EVENT_LABEL = { created: '创建', claimed: '认领', status: '状态变更',
  blocked: '阻塞', checkpoint: '检查点', acceptance: '验收' };
async function loadTasks() {
  try { taskCards = (await api('/api/tasks')).tasks; } catch {}
  return taskCards;
}
function taskCardText(task) {
  const who = task.assignee ? sister(task.assignee)?.name : null;
  const lines = [`${who ? '@' + who + ' ' : ''}📋 任务卡：${task.title}`,
    `负责人：${who || '未派'} · 状态：${TASK_STATUS[task.status] || task.status}`];
  if (task.expectedOutput) lines.push(`期望产出：${task.expectedOutput}`);
  if (task.acceptance?.length) {
    lines.push('验收标准：');
    for (const a of task.acceptance) lines.push(`- [${a.done ? 'x' : ' '}] ${a.text}`);
  }
  if (task.checkpoint) lines.push(`检查点：${task.checkpoint}`);
  lines.push('做完/卡住时在「共享 → 任务卡」更新状态与检查点，验收逐条勾。');
  lines.push('[打开任务卡列表](/#tasks)');
  return lines.join('\n');
}
async function openTasksPanel() {
  await loadTasks();
  const cardsHtml = taskCards.length ? taskCards.map(t => `
    <div class="account-row task-row"><div class="grow">
      <div class="name"><span class="status-chip task-st-${t.status}">${TASK_STATUS[t.status] || t.status}</span>
        ${escapeHtml(t.title)}</div>
      <div class="meta">负责人：${t.assignee ? escapeHtml(sister(t.assignee)?.name || t.assignee) : '未派'}
        · 更新于 ${fmtTime(new Date(t.updatedAt).getTime())}</div>
      ${t.expectedOutput ? `<div class="meta">期望产出：${escapeHtml(t.expectedOutput)}</div>` : ''}
      ${t.acceptance?.length ? `<div class="task-accept">${t.acceptance.map(a =>
        `<label class="check-row small"><input type="checkbox" data-task-accept="${t.id}:${a.id}" ${a.done ? 'checked' : ''}>
          <span class="${a.done ? 'task-done-text' : ''}">${escapeHtml(a.text)}</span></label>`).join('')}</div>` : ''}
      ${t.checkpoint ? `<div class="meta">检查点：${escapeHtml(t.checkpoint)}</div>` : ''}
      <div class="task-controls">
        <house-picker class="mode-select" data-task-status="${t.id}" title="任务状态">
          ${Object.entries(TASK_STATUS).map(([v, label]) =>
            `<option value="${v}" ${t.status === v ? 'selected' : ''}>${label}</option>`).join('')}
        </house-picker>
        <house-picker class="mode-select" data-task-assignee="${t.id}" title="负责人">
          <option value="" ${!t.assignee ? 'selected' : ''}>未派</option>
          ${SISTERS.map(s => `<option value="${s.id}" ${t.assignee === s.id ? 'selected' : ''}>${s.name}</option>`).join('')}
        </house-picker>
        <button class="btn btn-ghost" data-task-claim="${t.id}">认领</button>
        <button class="btn btn-ghost" data-task-edit="${t.id}">编辑</button>
        <button class="btn btn-ghost" data-task-send="${t.id}">发到群聊</button>
      </div>
      <div class="task-checkpoint-row">
        <input class="modal-input" data-task-checkpoint="${t.id}" placeholder="写检查点摘要，如：已改一半，卡在…"
          value="">
        <button class="btn btn-ghost" data-task-save-checkpoint="${t.id}">存检查点</button>
      </div>
      <details class="task-events"><summary>事件时间线（${t.events?.length || 0}）</summary>
        ${(t.events || []).slice().reverse().map(e =>
          `<div class="meta">${fmtTime(new Date(e.at).getTime())} · ${TASK_EVENT_LABEL[e.type] || e.type}
            · ${escapeHtml(e.actor)}${e.detail ? ' · ' + escapeHtml(e.detail) : ''}${e.reason ? '（' + escapeHtml(e.reason) + '）' : ''}</div>`).join('')}
      </details>
    </div></div>`).join('')
    : '<div class="session-empty">还没有任务卡。点「新建任务卡」给姐妹派一张活，验收标准逐条写清。</div>';
  openModal(`<h2>📋 任务卡</h2>
    <div class="sub">一张卡说清谁做、交什么、怎么验收。状态：待派 / 进行 / 等老公 / 完成 / 阻塞；
    检查点和每次变更都记进事件时间线。不是看板，就是派活不靠吼。</div>
    <div class="tabs seg">
      <button class="tab" data-tab="memory">记忆同步</button>
      <button class="tab active" data-tab="tasks">任务卡</button>
      <button class="tab" data-tab="notes">共享笔记</button>
      <button class="tab" data-tab="skills">共享技能</button>
    </div>
    <div id="tasks-body">${cardsHtml}</div>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="task-new">＋ 新建任务卡</button>
      <span class="grow"></span>
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
    </div>`);
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => openSharedPanel(b.dataset.tab));
  const patchTask = async (id, body, okMsg) => {
    try {
      await api('/api/tasks/' + id, { method: 'PUT', body: JSON.stringify(body) });
      if (okMsg) toast(okMsg);
      openTasksPanel();
    } catch (e) { toast('更新失败：' + friendlyError(e)); openTasksPanel(); }
  };
  document.querySelectorAll('[data-task-status]').forEach(sel => sel.onchange = async () => {
    let reason = '';
    if (sel.value === 'blocked')
      reason = await askHouse('卡在哪了？写一句阻塞原因（可留空）', '');
    if (reason === null) return openTasksPanel();
    patchTask(sel.dataset.taskStatus, { status: sel.value, reason },
      '状态已更新为「' + TASK_STATUS[sel.value] + '」');
  });
  document.querySelectorAll('[data-task-assignee]').forEach(sel => sel.onchange = () =>
    patchTask(sel.dataset.taskAssignee, { assignee: sel.value || null }, '负责人已更新'));
  document.querySelectorAll('[data-task-claim]').forEach(b => b.onclick = () => {
    const sel = document.querySelector(`[data-task-assignee="${b.dataset.taskClaim}"]`);
    if (!sel?.value) { toast('先选负责人再认领'); return; }
    patchTask(b.dataset.taskClaim, { claim: true, assignee: sel.value }, '已认领，开始进行');
  });
  document.querySelectorAll('[data-task-accept]').forEach(cb => cb.onchange = () => {
    const [taskId, acceptanceId] = cb.dataset.taskAccept.split(':');
    patchTask(taskId, { acceptanceId, done: cb.checked },
      cb.checked ? '验收勾上啦' : '已取消勾选');
  });
  document.querySelectorAll('[data-task-save-checkpoint]').forEach(b => b.onclick = () => {
    const input = document.querySelector(`[data-task-checkpoint="${b.dataset.taskSaveCheckpoint}"]`);
    const checkpoint = input?.value.trim();
    if (!checkpoint) { toast('先写检查点摘要'); return; }
    patchTask(b.dataset.taskSaveCheckpoint, { checkpoint }, '检查点已保存');
  });
  document.querySelectorAll('[data-task-edit]').forEach(b => b.onclick = () =>
    editTaskCard(taskCards.find(t => t.id === b.dataset.taskEdit)));
  document.querySelectorAll('[data-task-send]').forEach(b => b.onclick = async () => {
    const task = taskCards.find(t => t.id === b.dataset.taskSend);
    if (!task) return;
    if (busy) { toast('上一条还在发送，任务卡先保留在这里，等回完再发'); return; }
    const who = task.assignee ? sister(task.assignee)?.name : '姐妹们';
    if (!await askHouse(`把任务卡「${task.title}」发到群聊？${task.assignee ? '只点名 ' + who : '姐妹们都会看到并回复'}。`)) return;
    closeModal();
    await selectView('group');
    await send({ overrideText: taskCardText(task), consumeDraft: false,
      busyMessage: '上一条还在发送，任务卡没有发出去' });
  });
  $('task-new').onclick = () => editTaskCard(null);
}
function editTaskCard(task) {
  // One idempotency key per form opening: double-click / retry reuses
  // it, so the server returns the original card instead of a duplicate.
  const idempotencyKey = crypto.randomUUID();
  openModal(`<h2>${task ? '编辑任务卡' : '新建任务卡'}</h2>
    <input id="task-title" class="modal-input" placeholder="标题，如：修手机端同步慢" value="${escapeHtml(task?.title || '')}">
    <div class="notify-key-row wrap">
      <house-picker id="task-assignee" class="mode-select" title="负责人">
        <option value="" ${!task?.assignee ? 'selected' : ''}>未派</option>
        ${SISTERS.map(s => `<option value="${s.id}" ${task?.assignee === s.id ? 'selected' : ''}>${s.name}</option>`).join('')}
      </house-picker>
      <house-picker id="task-status" class="mode-select" title="状态">
        ${Object.entries(TASK_STATUS).map(([v, label]) =>
          `<option value="${v}" ${(task?.status || 'pending') === v ? 'selected' : ''}>${label}</option>`).join('')}
      </house-picker>
    </div>
    <textarea id="task-expected" rows="3" placeholder="期望产出：交什么、交到哪…">${escapeHtml(task?.expectedOutput || '')}</textarea>
    <textarea id="task-acceptance" rows="4" placeholder="验收标准，一行一条，逐条可勾">${escapeHtml((task?.acceptance || []).map(a => a.text).join('\n'))}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="task-back">返回</button>
    <button class="btn btn-primary" id="task-save">保存</button></div>`);
  $('task-back').onclick = openTasksPanel;
  $('task-save').onclick = async e => {
    const body = { title: $('task-title').value,
      assignee: $('task-assignee').value || null,
      status: $('task-status').value,
      expectedOutput: $('task-expected').value,
      acceptance: $('task-acceptance').value.split('\n').map(s => s.trim()).filter(Boolean) };
    if (!body.title.trim()) { toast('先写标题'); return; }
    e.target.disabled = true;
    try {
      if (task) await api('/api/tasks/' + task.id, { method: 'PUT', body: JSON.stringify(body) });
      else {
        const r = await api('/api/tasks', { method: 'POST',
          body: JSON.stringify({ ...body, idempotencyKey }) });
        toast(r.duplicate ? '这张卡已经发过了，没有重复建卡' : '任务卡已创建');
      }
      openTasksPanel();
    } catch (err) { e.target.disabled = false; toast('保存失败：' + friendlyError(err)); }
  };
}
function updateGroupModeUi() {
  const modeSel = $('group-mode'), leadSel = $('group-lead');
  if (!modeSel) return;
  if (leadSel.options.length !== SISTERS.length)
    leadSel.innerHTML = SISTERS.map(s =>
      `<option value="${s.id}">${s.name} 主持</option>`).join('');
  modeSel.value = groupMode;
  leadSel.value = groupLead;
  leadSel.classList.toggle('hidden', !(groupMode === 'review' || groupMode === 'commander'));
  const seg = $('group-mode-seg');
  if (seg) {
    seg.classList.toggle('hidden', view !== 'group');
    seg.querySelectorAll('[data-group-mode]').forEach(b =>
      b.classList.toggle('on', b.dataset.groupMode === groupMode));
  }
}
document.querySelectorAll('[data-group-mode]').forEach(b => b.onclick = () => {
  if (b.dataset.groupMode === groupMode) return;
  const sel = $('group-mode');
  sel.value = b.dataset.groupMode;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});
$('group-mode').onchange = e => {
  groupMode = e.target.value;
  relayOn = groupMode === 'relay';
  safeStore.set('sisters-group-mode', groupMode);
  safeStore.set('sisters-relay', relayOn ? '1' : '0');
  updateGroupModeUi();
  if (view === 'group') {
    addSys('群聊模式切换为「' + e.target.selectedOptions[0].textContent + '」：' + GROUP_MODE_LABEL[groupMode]);
  }
};
$('group-lead').onchange = e => {
  groupLead = e.target.value;
  safeStore.set('sisters-group-lead', groupLead);
  toast('主持换成 ' + sister(groupLead).name + ' 啦');
};
async function distillGroup(btn) {
  if (btn?.disabled) return;
  const entries = Object.entries(lastGroupReplies);
  if (!entries.length) { toast('先在群聊里聊一轮，再沉淀结论'); return; }
  const content = entries.map(([id, text]) => `### ${sister(id)?.name || id}\n\n${SistersMarkdown.sanitizeInternalMarkers(text)}`).join('\n\n');
  const title = '群聊结论 ' + new Date().toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (btn) btn.disabled = true;
  try {
    await api('/api/shared/notes', { method: 'POST', body: JSON.stringify({ title, content, tags: ['群聊结论'] }) });
    await loadShared();
    toast('已沉淀到共享知识库');
  } catch (err) { toast('沉淀失败：' + friendlyError(err)); }
  finally { if (btn) btn.disabled = false; }
}

// ================= 大功能轮：搜索/导出/记忆同步/收藏/指令/定时/状态/预览/草稿 =================

// ---- 草稿自动保存（按视图）----
function draftKey(v) { return 'sisters-draft-' + v; }
function saveDraft() { safeStore.set(draftKey(view), $('composer').value); }
function clearDraft(v) { safeStore.remove(draftKey(v)); }
function restoreDraft(v) {
  const box = $('composer');
  if (!box) return;
  const draft = safeStore.get(draftKey(v)) || '';
  if (box.value !== draft) { box.value = draft; autoGrow(); }
  box.dataset.draftView = v;
  updateSendState();
}

// ---- 文档预览 ----
async function openDocPreview(url, name, mime) {
  const isPdf = window.SistersDocKind?.previewKind(name || '', mime || '') === 'pdf';
  openModal(`<h2>📄 ${escapeHtml(name || '文档')}</h2>
    <div id="doc-preview-body" class="doc-preview"><div class="session-empty">加载预览中…</div></div>
    <div class="modal-actions">
      <a class="btn btn-ghost" href="${escapeHtml(url + (url.includes('?') ? '&' : '?') + 'download=1')}" download="${escapeHtml(name || 'file')}">下载原文件</a>
      <button class="btn btn-primary" onclick="closeModal()">关闭</button></div>`);
  const body = $('doc-preview-body');
  try {
    if (isPdf) {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (res.status === 401) { handleUnauthorized(); return; }
      if (!res.ok) throw new Error(SakuraChat.friendlyError({ status: res.status }));
      const blobUrl = URL.createObjectURL(await res.blob());
      body.innerHTML = `<iframe class="doc-frame" src="${blobUrl}" title="PDF 预览"></iframe>
        <div class="meta">手机上若不显示，点「下载原文件」用系统查看器打开。</div>`;
      return;
    }
    const res = await fetch(url + (url.includes('?') ? '&' : '?') + 'preview=1');
    if (res.status === 401) { handleUnauthorized(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(SakuraChat.friendlyError({ message: data.error, status: res.status }));
    body.innerHTML = `<pre class="doc-text">${escapeHtml(data.text || '（没有可预览的文字）')}</pre>` +
      (data.truncated ? '<div class="meta">内容太长，只预览了前一部分，完整版请下载。</div>' : '');
  } catch (e) {
    body.innerHTML = `<div class="session-empty">预览失败：${escapeHtml(friendlyError(e))}<br>可以点「下载原文件」查看。</div>`;
  }
}

// ---- 全文搜索（可按姐姐 / 附件类型筛选）----
const TYPE_FILTERS = [['all', '全部'], ['image', '图片'], ['audio', '语音'],
  ['file', '文件'], ['text', '纯文本']];
const TYPE_LABEL = { image: '图片', audio: '语音', file: '文件', text: '纯文本' };
function filterChipsHtml(kind, options, current) {
  return `<div class="filter-row chips" data-filter-row="${kind}">` + options.map(([value, label]) =>
    `<button class="mini-btn chip ${current === value ? 'on' : ''}" data-filter-${kind}="${value}">${escapeHtml(label)}</button>`).join('') + '</div>';
}
function openSearch(presetSister = 'all') {
  let searchSister = SISTERS.some(s => s.id === presetSister) ? presetSister : 'all';
  let searchType = 'all';
  openModal(`<h2>⌕ 全文搜索</h2>
    <div class="sub">搜姐妹们最近的对话（每人最近 60 个对话，含主聊天、旁聊与已归档）。点结果直接跳到那段对话并高亮。</div>
    <div class="notify-key-row">
      <input id="search-q" class="modal-input search" placeholder="🔍 输入关键词，如：水饺 / Sakura / 老公">
      <button class="btn btn-primary" id="search-go">搜索</button>
    </div>
    ${filterChipsHtml('sister', [['all', '全部姐姐'], ...SISTERS.map(s => [s.id, s.name])], searchSister)}
    ${filterChipsHtml('type', TYPE_FILTERS, searchType)}
    <div id="search-results"><div class="session-empty">输入关键词开始搜索</div></div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  let searchSeq = 0;
  const run = async () => {
    const seq = ++searchSeq;
    const q = $('search-q').value.trim();
    if (!q) return;
    $('search-results').innerHTML = '<div class="session-empty">正在翻姐妹们的对话…（第一次稍慢）</div>';
    try {
      const params = new URLSearchParams({ q, type: searchType });
      if (searchSister !== 'all') params.set('sister', searchSister);
      const data = await api('/api/search?' + params, { timeoutMs: 60000, retries: 1 });
      if (seq !== searchSeq || !$('search-results')) return;
      data.results = SakuraChat.searchByPerson(data.results, searchSister);
      if (!data.results.length) {
        $('search-results').innerHTML = `<div class="session-empty">没找到「${escapeHtml(q)}」（已扫 ${data.scannedSisters} 位姐姐、${data.scannedSessions} 个对话${searchType !== 'all' ? '，类型筛选：' + TYPE_LABEL[searchType] : ''}）</div>`;
        return;
      }
      $('search-results').innerHTML = data.results.map((r, i) => `
        <button class="search-hit" data-hit="${i}">
          <span class="search-hit-head">${avatarHtml(sister(r.sisterId))}<b>${escapeHtml(r.sisterName)}</b>
          ${(r.mediaTypes || []).filter(t => t !== 'text').map(t =>
            `<span class="type-chip">${TYPE_LABEL[t] || t}</span>`).join('')}
          <span class="meta">${escapeHtml(r.title || '')}${r.ts ? ' · ' + fmtTime(r.ts) : ''} · ${r.role === 'user' ? '老公' : r.role === 'title' ? '标题' : r.sisterName}</span></span>
          <span class="search-hit-text">${escapeHtml(r.snippet).replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => '<mark>' + m + '</mark>')}</span>
        </button>`).join('');
      $('search-results').querySelectorAll('[data-hit]').forEach(b => b.onclick = async () => {
        const r = data.results[Number(b.dataset.hit)];
        closeModal();
        currentSession[r.sisterId] = r.sessionId;
        chatCache.setCurrent(r.sisterId, r.sessionId);
        await selectView(r.sisterId);
        highlightMessage(q, r);
      });
    } catch (e) {
      if (seq !== searchSeq || !$('search-results')) return;
      $('search-results').innerHTML = `<div class="session-empty">搜索失败：${escapeHtml(friendlyError(e))}</div>`;
    }
  };
  $('search-go').onclick = run;
  document.querySelectorAll('[data-filter-sister]').forEach(b => b.onclick = () => {
    searchSister = b.dataset.filterSister;
    document.querySelectorAll('[data-filter-sister]').forEach(x =>
      x.classList.toggle('on', x === b));
    if ($('search-q').value.trim()) run();
  });
  document.querySelectorAll('[data-filter-type]').forEach(b => b.onclick = () => {
    searchType = b.dataset.filterType;
    document.querySelectorAll('[data-filter-type]').forEach(x =>
      x.classList.toggle('on', x === b));
    if ($('search-q').value.trim()) run();
  });
  $('search-q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) run(); });
  setTimeout(() => $('search-q')?.focus(), 60);
}
async function highlightMessage(q, hitInfo) {
  const epoch = clearEpoch;
  const find = () => [...document.querySelectorAll('#messages .bubble')]
    .find(b => (b.dataset.raw || '').toLowerCase().includes(q.toLowerCase()));
  let hit = find();
  if (!hit && hitInfo?.sisterId && hitInfo?.sessionId) {
    // Old hit beyond the incremental window: load the full recent
    // history once and look again before giving up.
    try {
      const { messages } = await api(
        `/api/accounts/${hitInfo.sisterId}/history?session_id=${encodeURIComponent(hitInfo.sessionId)}`,
        { timeoutMs: 30000, retries: 1 });
      if (epoch !== clearEpoch) return;
      const cached = chatCache.getHistory(hitInfo.sisterId, hitInfo.sessionId) || [];
      const merged = SistersCache.mergeMessages(cached, messages);
      chatCache.setHistory(hitInfo.sisterId, hitInfo.sessionId, merged);
      if (view === hitInfo.sisterId && currentSession[view] === hitInfo.sessionId)
        renderHistoryMessages(view, merged, { preserveScroll: true });
      hit = find();
    } catch {}
  }
  if (!hit) {
    toast('这条比较旧，当前对话里没定位到（只加载了最近一段），搜索结果里的摘要就是原文片段');
    return;
  }
  hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
  hit.classList.add('flash');
  setTimeout(() => hit.classList.remove('flash'), 2400);
}
$('rail-search').onclick = openSearch;
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); }
});

// ---- 导出：fetch -> blob -> a[download]，绝不 location.href 跳出 PWA ----
function saveBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function downloadExport(url, filename, btn) {
  const old = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 401) { handleUnauthorized(); throw new Error('登录已过期'); }
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(SakuraChat.friendlyError({ message: d.error, status: res.status }));
    }
    const blob = await res.blob();
    // iOS standalone: Web Share sheet saves to Files without leaving app;
    // elsewhere blob anchor download. Neither navigates the page away.
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    if (navigator.standalone && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: filename }); }
      catch (e) { if (e.name !== 'AbortError') saveBlob(filename, blob); }
    } else saveBlob(filename, blob);
    toast('导出好啦：' + filename);
  } catch (e) { toast('导出失败：' + friendlyNetError(e)); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}
// ---- 导出当前对话 ----
function openExport() {
  if (view === 'group') {
    openModal(`<h2>⬇ 导出群聊</h2><div class="sub">导出Sakura里缓存的群聊记录。</div>
      <div class="modal-actions wrap">
        <button class="btn btn-primary" id="export-group-md">Markdown</button>
        <button class="btn btn-ghost" id="export-group-json">JSON</button>
        <button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
    const download = (name, text, type) => { saveBlob(name, new Blob([text], { type })); closeModal(); };
    const mediaLine = m => (m.media || []).map(x => {
      const src = x.source || {};
      const ref = src.path || src.url || (src.id ? 'upload:' + src.id : '') || x.fallbackUrl || '';
      return `- [${x.kind || 'file'}] ${x.name || ''}${ref ? ' · ' + ref : ''}`;
    }).join('\n');
    $('export-group-md').onclick = () => {
      const rows = chatCache.getGroup().map(m => {
        const stage = STAGE_LABEL[m.stage] ? `（阶段：${STAGE_LABEL[m.stage].replace(' · ', '')}）` : '';
        const media = mediaLine(m);
        return `## ${m.who === 'me' ? '老公' : sister(m.who)?.name || m.who}${stage} · ${fmtTime(m.ts)}\n\n${SistersMarkdown.sanitizeInternalMarkers(m.text || '')}${media ? '\n\n附件：\n' + media : ''}\n`;
      });
      download('Sakura-群聊.md', '# Sakura群聊\n\n' + rows.join('\n'), 'text/markdown');
    };
    $('export-group-json').onclick = () =>
      download('Sakura-群聊.json', JSON.stringify({ app: 'sisters-web',
        group: chatCache.getGroup().map(m => ({ ...m,
          stageLabel: STAGE_LABEL[m.stage]?.replace(' · ', '') || '',
          media: m.media || [] })) }, null, 2), 'application/json');
    return;
  }
  const s = sister(view);
  const sess = (sessionsCache[view] || []).find(x => x.id === currentSession[view]);
  const base = `/api/accounts/${view}/export?session_id=${encodeURIComponent(currentSession[view] || '')}` +
    `&title=${encodeURIComponent(sess?.title || '对话')}`;
  openModal(`<h2>⬇ 导出与 ${s.name} 的对话</h2>
    <div class="sub">导出当前对话「${escapeHtml(sess?.title || '最近对话')}」的最近 200 条。</div>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="export-one-md">Markdown</button>
      <button class="btn btn-ghost" id="export-one-json">JSON</button>
      <button class="btn btn-ghost" onclick="closeModal()">取消</button></div>`);
  const stamp = new Date().toISOString().slice(0, 10);
  $('export-one-md').onclick = e => downloadExport(base + '&format=md', `Sakura-${s.name}-${stamp}.md`, e.currentTarget);
  $('export-one-json').onclick = e => downloadExport(base + '&format=json', `Sakura-${s.name}-${stamp}.json`, e.currentTarget);
}

// ---- 记忆同步中心 ----
let memoryCards = [];
let memoryFilter = '全部';
let memoryShowSuperseded = false;
const MEMORY_CATS = ['偏好', '事实', '约定', '项目', '其他'];
const PIN_KIND_LABEL = { decision: '📌 决定', fact: '📌 事实',
  open_question: '📌 待定问题' };
const TRUST_LABEL = { high: '高', medium: '中', low: '低' };
const isPinnedCard = c => !!PIN_KIND_LABEL[c?.kind];
function memoryChainOf(card) {
  const byId = id => memoryCards.find(c => c.id === id);
  const visited = new Set();
  let root = card;
  while (root?.supersedes && byId(root.supersedes) && !visited.has(root.id)) {
    visited.add(root.id);
    root = byId(root.supersedes);
  }
  const out = [];
  visited.clear();
  for (let c = root; c && !visited.has(c.id);
       c = c.superseded_by ? byId(c.superseded_by) : null) {
    visited.add(c.id);
    out.push(c);
  }
  return out;
}
function pinnedSourceText(c) {
  const f = c.pinnedFrom;
  if (!f) return '';
  const where = f.channel === 'group' ? '群聊'
    : f.channel && sister(f.channel) ? '与' + sister(f.channel).name + '单聊' : '聊天';
  return `钉选来源：${where}${f.speakerName ? ' · ' + f.speakerName : ''}` +
    `${f.ts ? ' · ' + fmtTime(Number(f.ts) || new Date(f.ts).getTime()) : ''}` +
    `${f.messageId ? ' · 消息 ' + String(f.messageId).slice(0, 8) : ''}`;
}
async function loadMemory() {
  try { memoryCards = (await api('/api/memory')).cards; } catch {}
  return memoryCards;
}
async function openMemoryPanel() {
  await loadMemory();
  const activeCards = memoryCards.filter(c => !c.superseded_by);
  const supersededCount = memoryCards.length - activeCards.length;
  const pool = memoryShowSuperseded ? memoryCards : activeCards;
  const cards = memoryFilter === '全部' ? pool
    : memoryFilter === '钉选' ? pool.filter(isPinnedCard)
    : pool.filter(c => c.category === memoryFilter);
  const syncedBadge = c => SISTERS.map(s =>
    `<span class="sync-dot ${c.synced?.[s.id] ? 'on' : ''}" title="${s.name}${c.synced?.[s.id] ? ' 已同步 ' + fmtTime(new Date(c.synced[s.id]).getTime()) : ' 未同步'}">${s.name}</span>`).join('');
  const chainHtml = c => {
    const chain = memoryChainOf(c);
    if (chain.length < 2) return '';
    return `<details class="task-events"><summary>查旧版（共 ${chain.length} 版）</summary>
      ${chain.map(v => `<div class="meta">v${v.version || 1}${v.superseded_by ? '（已被取代）' : '（当前版）'}
        · ${escapeHtml(v.title)}：${escapeHtml(v.content.slice(0, 120))}${v.content.length > 120 ? '…' : ''}
        ${v.updatedAt ? ' · ' + fmtTime(new Date(v.updatedAt).getTime()) : ''}</div>`).join('')}
      </details>`;
  };
  const cardsHtml = cards.length ? cards.map(c => `
    <div class="account-row ${c.superseded_by ? 'mem-superseded' : ''}"><div class="grow">
      <div class="name"><span class="cat-chip">${escapeHtml(c.category)}</span>
        ${isPinnedCard(c) ? `<span class="type-chip">${PIN_KIND_LABEL[c.kind]} · 可信度${TRUST_LABEL[c.trust] || '中'} · v${c.version || 1}</span>` : ''}
        ${c.superseded_by ? '<span class="type-chip">旧版 · 已被取代</span>' : ''}
        ${escapeHtml(c.title)}</div>
      <div class="meta">${escapeHtml(c.content.slice(0, 140))}${c.content.length > 140 ? '…' : ''}</div>
      <div class="meta">同步状态：${syncedBadge(c)}${c.source ? ' · 来源：' + escapeHtml(c.source) : ''}${c.updatedAt ? ' · 更新于 ' + fmtTime(new Date(c.updatedAt).getTime()) : ''}</div>
      ${pinnedSourceText(c) ? `<div class="meta">${escapeHtml(pinnedSourceText(c))}</div>` : ''}
      ${c.superseded_by ? '' : `<div class="skill-toggles"><span class="meta">新对话自动带上：</span>${SISTERS.map(s =>
        `<label class="check-row small"><input type="checkbox" data-mem-inject="${c.id}:${s.id}" ${c.injectFor.includes(s.id) ? 'checked' : ''}>${s.name}</label>`).join('')}</div>`}
      ${chainHtml(c)}
    </div>
    ${c.superseded_by ? '' : `<button class="btn btn-ghost" data-mem-edit="${c.id}">${isPinnedCard(c) ? '改版' : '编辑'}</button>
    <button class="btn btn-ghost" data-mem-sync="${c.id}">同步</button>`}
    ${(c.superseded_by || c.supersedes) ? '' : `<button class="btn btn-danger" data-mem-del="${c.id}">删</button>`}</div>`).join('')
    : '<div class="session-empty">还没有记忆卡。点「让 Takagi 整理记忆」把她记住的拉过来，或粘贴导入；聊天里点气泡下面的「📌 钉选」也能把一句话钉成决定/事实。</div>';
  openModal(`<h2>🌸 记忆同步中心</h2>
    <div class="sub">老公在 Takagi 那里聊出的记忆，她的原生记忆只在她自己账号里，其他姐妹看不到。
    这里把记忆做成卡片：一键「同步给姐妹」= 发消息请她们各自记进长期记忆；
    勾了「新对话自动带上」的卡片，还会在每个新对话开头自动附上，双保险。
    聊天里钉选的决定/事实也在这里，改版不覆盖旧版，旧版可查。</div>
    <div class="tabs seg">
      <button class="tab active" data-tab="memory">记忆同步</button>
      <button class="tab" data-tab="tasks">任务卡</button>
      <button class="tab" data-tab="notes">共享笔记</button>
      <button class="tab" data-tab="skills">共享技能</button>
    </div>
    <div class="mem-toolbar">
      ${['全部', '钉选', ...MEMORY_CATS].map(cat =>
        `<button class="mini-btn ${memoryFilter === cat ? 'on' : ''}" data-mem-filter="${cat}">${cat}</button>`).join('')}
      ${supersededCount ? `<button class="mini-btn ${memoryShowSuperseded ? 'on' : ''}" id="mem-show-old">
        ${memoryShowSuperseded ? '隐藏旧版' : `显示旧版（${supersededCount}）`}</button>` : ''}
    </div>
    <div id="memory-body">${cardsHtml}</div>
    <div class="modal-actions wrap">
      <button class="btn btn-primary" id="mem-harvest">让 Takagi 整理记忆</button>
      <button class="btn btn-ghost" id="mem-import">粘贴导入</button>
      <button class="btn btn-ghost" id="mem-new">＋ 新建卡片</button>
      <span class="grow"></span>
      <button class="btn btn-primary" id="mem-sync-all" ${activeCards.length ? '' : 'disabled'}>全部同步给姐妹</button>
      <button class="btn btn-ghost" onclick="closeModal()">关闭</button>
    </div>`);
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => openSharedPanel(b.dataset.tab));
  document.querySelectorAll('[data-mem-filter]').forEach(b => b.onclick = () => {
    memoryFilter = b.dataset.memFilter; openMemoryPanel();
  });
  $('mem-show-old')?.addEventListener('click', () => {
    memoryShowSuperseded = !memoryShowSuperseded; openMemoryPanel();
  });
  document.querySelectorAll('[data-mem-inject]').forEach(cb => cb.onchange = async () => {
    const [cardId, sisterId] = cb.dataset.memInject.split(':');
    const card = memoryCards.find(c => c.id === cardId);
    const injectFor = new Set(card.injectFor);
    cb.checked ? injectFor.add(sisterId) : injectFor.delete(sisterId);
    cb.disabled = true;
    try {
      const { card: updated } = await api('/api/memory/cards/' + cardId,
        { method: 'PUT', body: JSON.stringify({ injectFor: [...injectFor] }) });
      Object.assign(card, updated);
      toast(cb.checked ? `新对话会自动带上这条给 ${sister(sisterId).name}` : `已取消自动带给 ${sister(sisterId).name}`);
    } catch (e) { cb.checked = !cb.checked; toast('开关失败，已恢复：' + friendlyError(e)); }
    finally { cb.disabled = false; }
  });
  document.querySelectorAll('[data-mem-edit]').forEach(b => b.onclick = () =>
    editMemoryCard(memoryCards.find(c => c.id === b.dataset.memEdit)));
  document.querySelectorAll('[data-mem-del]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这张记忆卡？（姐妹已经记住的不会被收回）')) return;
    const r = await api('/api/memory/cards/' + b.dataset.memDel, { method: 'DELETE' });
    if (!r.ok) toast('这张卡在版本链里，旧版要留着可查，不能删');
    openMemoryPanel();
  });
  document.querySelectorAll('[data-mem-sync]').forEach(b => b.onclick = () =>
    syncMemory([b.dataset.memSync]));
  $('mem-new').onclick = () => editMemoryCard(null);
  $('mem-import').onclick = openMemoryImport;
  $('mem-harvest').onclick = harvestMemory;
  $('mem-sync-all').onclick = () =>
    syncMemory(memoryCards.filter(c => !c.superseded_by).map(c => c.id));
}
function editMemoryCard(card) {
  const pinned = isPinnedCard(card);
  openModal(`<h2>${pinned ? '改版钉选卡（生成新版，旧版保留）' : card ? '编辑记忆卡' : '新建记忆卡'}</h2>
    ${pinned ? `<div class="sub">${PIN_KIND_LABEL[card.kind]} · 当前 v${card.version || 1}
      ${pinnedSourceText(card) ? ' · ' + escapeHtml(pinnedSourceText(card)) : ''}
      。保存后旧版标记为已被取代，在同步中心「显示旧版 / 查旧版」里可查。</div>` : ''}
    <div class="notify-key-row wrap">
      <house-picker id="mem-cat" class="mode-select">${MEMORY_CATS.map(cat =>
        `<option ${card?.category === cat ? 'selected' : ''}>${cat}</option>`).join('')}</house-picker>
      ${pinned ? `<house-picker id="mem-kind" class="mode-select" title="钉选类型">
        ${Object.entries(PIN_KIND_LABEL).map(([v, label]) =>
          `<option value="${v}" ${card.kind === v ? 'selected' : ''}>${label}</option>`).join('')}</house-picker>
      <house-picker id="mem-trust" class="mode-select" title="可信度">
        ${Object.entries(TRUST_LABEL).map(([v, label]) =>
          `<option value="${v}" ${card.trust === v ? 'selected' : ''}>可信度${label}</option>`).join('')}</house-picker>` : ''}
      <input id="mem-title" class="modal-input" placeholder="标题，如：称呼与语气" value="${escapeHtml(card?.title || '')}">
    </div>
    <textarea id="mem-content" rows="6" placeholder="要让姐妹们记住的内容，一条卡片一件事…">${escapeHtml(card?.content || '')}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" id="mem-back">返回</button>
    <button class="btn btn-primary" id="mem-save">${pinned ? '保存为新版' : '保存'}</button></div>`);
  $('mem-back').onclick = openMemoryPanel;
  $('mem-save').onclick = async e => {
    if (e.target.disabled) return; e.target.disabled = true;
    const body = { category: $('mem-cat').value, title: $('mem-title').value,
      content: $('mem-content').value };
    if (pinned) { body.kind = $('mem-kind').value; body.trust = $('mem-trust').value; }
    try {
      if (pinned) {
        const { card: fresh } = await api(`/api/memory/cards/${card.id}/revise`,
          { method: 'POST', body: JSON.stringify(body) });
        toast(fresh.id === card.id ? '内容没变，没有生成新版'
          : `已生成 v${fresh.version}，旧版保留可查`);
      } else if (card) {
        await api('/api/memory/cards/' + card.id, { method: 'PUT', body: JSON.stringify(body) });
        toast('记忆卡已保存');
      } else {
        await api('/api/memory/cards', { method: 'POST', body: JSON.stringify(body) });
        toast('记忆卡已保存');
      }
      openMemoryPanel();
    } catch (err) { e.target.disabled = false; toast('保存失败：' + friendlyError(err)); }
  };
}
// 气泡钉选: pin one message as decision/fact/open_question into the
// memory sync center, with source (message/channel/speaker/time) kept.
async function openPinModal({ who, name, text, wrap, btn }) {
  if (wrap?.dataset.pinned &&
      !await askHouse('这条已经钉选过啦，还要再钉一次吗？')) return;
  const channel = view === 'group' ? 'group' : view;
  const where = channel === 'group' ? '群聊' : '与' + sister(channel).name + '单聊';
  const ts = Number(wrap?.dataset.ts) || Date.now();
  const messageId = wrap?.dataset.messageId || wrap?.dataset.clientMsgId ||
    wrap?.dataset.turnId || null;
  await loadMemory().catch(() => {});
  const dup = memoryCards.find(c => !c.superseded_by &&
    ((messageId && c.pinnedFrom?.messageId === messageId) || c.content === text));
  if (dup && !await askHouse(`这条好像已经钉选过（「${dup.title}」），还要再钉一次吗？`)) return;
  openModal(`<h2>📌 钉选这条消息</h2>
    <div class="sub">钉成决定/事实/待定问题，进「共享 → 记忆同步」，
    带来源（${where} · ${escapeHtml(name)} · ${fmtTime(ts)}），以后改版不覆盖旧版。</div>
    <div class="notify-key-row wrap">
      <house-picker id="pin-kind" class="mode-select" title="钉选类型">
        <option value="decision">📌 决定</option>
        <option value="fact">📌 事实</option>
        <option value="open_question">📌 待定问题</option>
      </house-picker>
      <house-picker id="pin-trust" class="mode-select" title="可信度">
        <option value="high" ${who === 'me' ? 'selected' : ''}>可信度高</option>
        <option value="medium" ${who !== 'me' ? 'selected' : ''}>可信度中</option>
        <option value="low">可信度低</option>
      </house-picker>
      <input id="pin-title" class="modal-input" placeholder="标题（可改）"
        value="${escapeHtml(text.split('\n')[0].slice(0, 40))}">
    </div>
    ${text.length > 4000 ? `<div class="meta">长气泡全文钉选，共 ${text.length} 字，不截断。</div>` : ''}
    <textarea id="pin-content" rows="6">${escapeHtml(text)}</textarea>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">取消</button>
    <button class="btn btn-primary" id="pin-save">钉选保存</button></div>`);
  $('pin-save').onclick = async e => {
    e.target.disabled = true;
    try {
      await api('/api/memory/pin', { method: 'POST', body: JSON.stringify({
        kind: $('pin-kind').value, trust: $('pin-trust').value,
        title: $('pin-title').value, content: $('pin-content').value,
        pinnedFrom: { messageId, channel,
          sessionId: channel === 'group' ? null : (currentSession[channel] || null),
          speaker: who, speakerName: name, ts } }) });
      if (btn) { btn.classList.add('on'); btn.setAttribute('aria-label', '已钉选'); }
      if (wrap) wrap.dataset.pinned = '1';
      closeModal();
      toast('钉好啦，在「共享 → 记忆同步」里看');
    } catch (err) { e.target.disabled = false; toast('钉选失败：' + friendlyError(err)); }
  };
}
function openMemoryImport(prefill = '', source = '粘贴导入') {
  openModal(`<h2>粘贴导入记忆</h2>
    <div class="sub">把记忆清单粘进来，一行一条（- 开头），可用「## 偏好 / ## 事实 / ## 约定 / ## 项目」分段。
    先点「预览去重」：会标出新增 / 重复 / 已过期，重复和过期的默认不勾，老公确认后再导入。</div>
    <textarea id="mem-import-text" rows="12" placeholder="## 偏好&#10;- 叫他老公，语气温柔甜美&#10;## 项目&#10;- Sakura：姐妹聊天网页版">${escapeHtml(prefill)}</textarea>
    <div id="mem-import-preview"></div>
    <div class="modal-actions wrap">
      <button class="btn btn-ghost" id="mem-import-back">返回</button>
      <button class="btn btn-ghost" id="mem-import-check">预览去重</button>
      <button class="btn btn-primary" id="mem-import-go" disabled>先预览再导入</button>
    </div>`);
  let previewRows = null; // annotated rows from the server; null = stale
  const STATUS_BADGE = { new: ['新增', 'st-new'], duplicate: ['重复', 'st-dup'],
    expired: ['已过期', 'st-exp'] };
  const updateGo = () => {
    const go = $('mem-import-go');
    if (!previewRows) { go.disabled = true; go.textContent = '先预览再导入'; return; }
    const n = document.querySelectorAll('[data-mem-row]:checked').length;
    go.disabled = !n;
    go.textContent = n ? `导入勾选的 ${n} 张` : '没有勾选条目';
  };
  // Editing the text invalidates the preview: re-preview before import.
  $('mem-import-text').addEventListener('input', () => {
    if (!previewRows) return;
    previewRows = null;
    $('mem-import-preview').innerHTML =
      '<div class="meta">内容改过了，重新点「预览去重」确认一遍再导入。</div>';
    updateGo();
  });
  $('mem-import-back').onclick = openMemoryPanel;
  $('mem-import-check').onclick = async () => {
    try {
      const { preview, counts } = await api('/api/memory/import-text', { method: 'POST',
        body: JSON.stringify({ text: $('mem-import-text').value, preview: true }) });
      previewRows = preview;
      $('mem-import-preview').innerHTML =
        `<div class="meta">共 ${counts.total} 条：新增 ${counts.new} · 重复 ${counts.duplicate} · 已过期 ${counts.expired}（重复/过期默认不勾）</div>
        <div class="filter-row">
          <button class="mini-btn" id="mem-sel-new">只勾新增</button>
          <button class="mini-btn" id="mem-sel-all">全选</button>
          <button class="mini-btn" id="mem-sel-none">全不选</button>
        </div>` +
        preview.map((c, i) => `
        <label class="mem-preview-row ${c.status === 'new' ? '' : 'dim'}">
          <input type="checkbox" data-mem-row="${i}" ${c.selected ? 'checked' : ''}>
          <span class="status-chip ${STATUS_BADGE[c.status][1]}">${STATUS_BADGE[c.status][0]}</span>
          <span class="grow"><b>[${escapeHtml(c.category)}] ${escapeHtml(c.title)}</b>
            <span class="meta">${escapeHtml(c.content.slice(0, 90))}${c.content.length > 90 ? '…' : ''}</span>
            <span class="meta mem-reason">${escapeHtml(c.reason)}</span></span>
        </label>`).join('');
      document.querySelectorAll('[data-mem-row]').forEach(cb =>
        cb.onchange = updateGo);
      const setRows = fn => {
        document.querySelectorAll('[data-mem-row]').forEach(cb => {
          cb.checked = fn(previewRows[Number(cb.dataset.memRow)]);
        });
        updateGo();
      };
      $('mem-sel-new').onclick = () => setRows(c => c.status === 'new');
      $('mem-sel-all').onclick = () => setRows(() => true);
      $('mem-sel-none').onclick = () => setRows(() => false);
      updateGo();
    } catch (e) { toast(friendlyError(e)); }
  };
  $('mem-import-go').onclick = async e => {
    if (e.target.disabled) return;
    if (!previewRows) { toast('先点「预览去重」确认一遍'); return; }
    const selected = [...document.querySelectorAll('[data-mem-row]:checked')]
      .map(cb => Number(cb.dataset.memRow));
    if (!selected.length) { toast('没有勾选要导入的条目'); return; }
    e.target.disabled = true;
    try {
      const r = await api('/api/memory/import-text', { method: 'POST',
        body: JSON.stringify({ text: $('mem-import-text').value, source, selected }) });
      toast(`导入了 ${r.added} 张记忆卡${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`);
      openMemoryPanel();
    } catch (err) { e.target.disabled = false; toast('导入失败：' + friendlyError(err)); }
  };
  if (prefill) $('mem-import-check').click(); // harvested list: preview at once
}
async function harvestMemory() {
  if (!await askHouse('让 Takagi 把她长期记忆里关于老公的事整理成清单？会给她发一条消息。')) return;
  const ac = new AbortController();
  openModal(`<h2>🌸 Takagi 正在整理记忆…</h2>
    <div class="sub">她整理好后，老公检查一遍再导入成卡片，然后一键同步给其他姐妹。点取消会真正停掉服务器端整理。</div>
    <pre class="doc-text" id="harvest-text">思考中…</pre>
    <div class="modal-actions"><button class="btn btn-ghost" id="harvest-cancel">取消整理</button></div>`);
  $('harvest-cancel').onclick = () => { ac.abort(); closeModal(); toast('已取消整理，服务器端也停啦'); };
  try {
    let finalText = '';
    await sse('/api/memory/harvest', { sisterId: 'takagi' }, {
      delta: d => { const el = $('harvest-text'); if (el) el.textContent = d.text; },
      done: d => { finalText = d.text; },
      error: d => { throw new Error(friendlyError({ message: d.error })); },
    }, { signal: ac.signal });
    if (ac.signal.aborted) return;
    if (!finalText) throw new Error('Takagi 没回复，稍后再试');
    openMemoryImport(finalText, 'Takagi 整理');
    toast('整理好了，老公检查后点「导入为记忆卡」');
  } catch (e) {
    if (ac.signal.aborted || e.name === 'AbortError') return; // cancelled: stay quiet
    toast('整理失败：' + friendlyError(e)); openMemoryPanel();
  }
}
async function syncMemory(ids) {
  if (!ids.length) return;
  const names = SISTERS.map(s => s.name).join('、');
  if (!await askHouse(`把 ${ids.length} 张记忆卡同步给 ${names}，请她们各自记进长期记忆？`)) return;
  closeModal();
  await selectView('group');
  addSys(`正在把 ${ids.length} 张记忆卡同步给姐妹们…`);
  const stillHere = viewGuard('group', null);
  const bubbles = {}; let okCount = 0, failCount = 0;
  try {
    await sse('/api/memory/sync', { ids }, {
      result: d => { if (d.error) failCount++; else okCount++;
        bubbles[d.id] ??= stillHere() ? addMsg(d.id, '') : detachedBubble();
        bubbles[d.id].classList.remove('hidden');
        setBubble(bubbles[d.id], d.error ? '（同步失败：' + friendlyError({ message: d.error }) + '）' : d.text);
      },
      done: d => { memoryCards = d.cards || memoryCards; toast(failCount ? `记忆同步：${okCount} 位成功，${failCount} 位失败` : '记忆同步完成，姐妹们都记下啦'); },
    });
  } catch (e) { toast('同步失败：' + friendlyError(e)); }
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
    autoGrow(); saveDraft(); updateSendState(); updateMentionHint();
    closeModal(); box.focus();
  });
  document.querySelectorAll('[data-edit-prompt]').forEach(b => b.onclick = () =>
    editPrompt(promptLibrary.find(x => x.id === b.dataset.editPrompt)));
  document.querySelectorAll('[data-del-prompt]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这条指令？')) return;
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
  $('prompt-save').onclick = async e => {
    if (e.target.disabled) return; e.target.disabled = true;
    const body = { title: $('prompt-title').value, text: $('prompt-text').value };
    try {
      if (p) await api('/api/prompts/' + p.id, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/prompts', { method: 'POST', body: JSON.stringify(body) });
      openPromptPicker();
    } catch (err) { e.target.disabled = false; toast('保存失败：' + friendlyError(err)); }
  };
}
$('prompt-btn').onclick = openPromptPicker;
$('more-prompts').onclick = () => { closeOverlays(); openPromptPicker(); };

// ---- 收藏消息 ----
async function openFavorites(favSister = 'all', favType = 'all') {
  let favorites = [];
  try { favorites = (await api('/api/favorites')).favorites; } catch (e) { toast(friendlyError(e)); return; }
  const shown = favorites.filter(f =>
    (favSister === 'all' || f.sisterId === favSister) &&
    (favType === 'all' || (f.mediaTypes || ['text']).includes(favType)));
  openModal(`<h2>☆ 收藏消息</h2><div class="sub">消息下面点「☆ 收藏」就能收进来，可按姐姐和类型筛选。</div>
    ${filterChipsHtml('fav-sister', [['all', '全部姐姐'], ...SISTERS.map(s => [s.id, s.name])], favSister)}
    ${filterChipsHtml('fav-type', TYPE_FILTERS, favType)}
    <div>${shown.length ? shown.map(f => `
      <div class="account-row"><div class="grow">
        <div class="name">${f.sisterId ? avatarHtml(sister(f.sisterId)) : ''} ${escapeHtml(f.name || '')}
          ${(f.mediaTypes || []).filter(t => t !== 'text').map(t =>
            `<span class="type-chip">${TYPE_LABEL[t] || t}</span>`).join('')}
          <span class="meta">${f.sessionTitle ? '来自「' + escapeHtml(f.sessionTitle) + '」· ' : f.sessionId ? '来自对话 · ' : ''}${fmtTime(new Date(f.createdAt).getTime())} 收藏</span></div>
        <div class="meta fav-text">${escapeHtml(SistersMarkdown.stripHiddenContext(f.text).slice(0, 300))}${f.text.length > 300 ? '…' : ''}</div></div>
        <button class="btn btn-ghost" data-fav-copy="${f.id}">复制</button>
        ${f.sisterId ? `<button class="btn btn-ghost" data-fav-jump="${f.id}">去对话</button>` : ''}
        <button class="btn btn-danger" data-fav-del="${f.id}">删</button></div>`).join('')
      : `<div class="session-empty">${favorites.length ? '这个筛选下没有收藏' : '还没有收藏'}</div>`}</div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">关闭</button></div>`);
  document.querySelectorAll('[data-filter-fav-sister]').forEach(b => b.onclick = () =>
    openFavorites(b.dataset.filterFavSister, favType));
  document.querySelectorAll('[data-filter-fav-type]').forEach(b => b.onclick = () =>
    openFavorites(favSister, b.dataset.filterFavType));
  document.querySelectorAll('[data-fav-copy]').forEach(b => b.onclick = () => {
    navigator.clipboard?.writeText(SistersMarkdown.stripHiddenContext(favorites.find(f => f.id === b.dataset.favCopy).text));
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
    if (!await askHouse('移除这条收藏？')) return;
    await api('/api/favorites/' + b.dataset.favDel, { method: 'DELETE' });
    openFavorites(favSister, favType);
  });
}
$('rail-favorites').onclick = () => openFavorites();
$('more-favorites').onclick = () => { closeOverlays(); openFavorites(); };

// ---- 定时消息 ----
async function openScheduled() {
  let items = [];
  try { items = (await api('/api/scheduled')).scheduled; } catch (e) { toast(friendlyError(e)); return; }
  const targetName = t => t === 'group' ? 'Sakura群聊（大家）' : sister(t)?.name || t;
  openModal(`<h2>⏰ 定时消息</h2>
    <div class="sub">到点服务器自动发给姐姐（老公不用开着Sakura），发完推一条通知。时间按老公这台设备的时区（${escapeHtml(Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区')}）显示。适合早安、提醒、定时汇报。</div>
    <div>${items.length ? items.map(it => `
      <div class="account-row"><div class="grow">
        <div class="name">${escapeHtml(it.text.slice(0, 60))}</div>
        <div class="meta">${targetName(it.target)} · ${it.enabled ? '下次 ' : ''}${new Date(it.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })}（${escapeHtml(Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区')}）
          · ${it.repeat === 'daily' ? '每天' : it.repeat === 'weekly' ? '每周' : '一次'}
          ${it.enabled ? '' : '· 已停用'}${it.attempts ? ` · 已尝试 ${it.attempts} 次` : ''}${it.nextRetryAt ? `<br>下次重试：${new Date(it.nextRetryAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}${it.lastResult ? '<br>上次：' + escapeHtml(it.lastResult) : ''}</div></div>
        <button class="switch-btn" data-sched-toggle="${it.id}" title="${it.enabled ? '停用' : '启用'}" aria-label="${it.enabled ? '停用' : '启用'}定时消息"><span class="switch ${it.enabled ? '' : 'off'}"></span></button>
        <button class="btn btn-danger" data-sched-del="${it.id}">删</button></div>`).join('')
      : '<div class="session-empty">还没有定时消息</div>'}</div>
    <textarea id="sched-text" rows="3" placeholder="到点要发的内容…"></textarea>
    <div class="notify-key-row wrap">
      <house-picker id="sched-target" class="mode-select">
        <option value="group">群聊（大家）</option>
        ${SISTERS.map(s => `<option value="${s.id}">${s.name}</option>`).join('')}
      </house-picker>
      <input id="sched-at" type="datetime-local" class="modal-input">
      <house-picker id="sched-repeat" class="mode-select">
        <option value="once">一次</option><option value="daily">每天</option><option value="weekly">每周</option>
      </house-picker>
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
    if (b.disabled) return;
    const it = items.find(x => x.id === b.dataset.schedToggle);
    if (!it.enabled && it.repeat === 'once' && new Date(it.at).getTime() < Date.now() &&
        !await askHouse('这条定时消息的时间已经过了，启用后会马上发送，确认启用吗？')) return;
    b.disabled = true;
    try {
      await api('/api/scheduled/' + it.id, { method: 'PUT', body: JSON.stringify({ enabled: !it.enabled }) });
      openScheduled();
    } catch (e) { b.disabled = false; toast('操作失败：' + friendlyError(e)); }
  });
  document.querySelectorAll('[data-sched-del]').forEach(b => b.onclick = async () => {
    if (!await askHouse('删除这条定时消息？')) return;
    await api('/api/scheduled/' + b.dataset.schedDel, { method: 'DELETE' });
    openScheduled();
  });
  $('sched-new').onclick = async e => {
    if (e.target.disabled) return; e.target.disabled = true;
    try {
      await api('/api/scheduled', { method: 'POST', body: JSON.stringify({
        text: $('sched-text').value, target: $('sched-target').value,
        at: new Date($('sched-at').value).toISOString(), repeat: $('sched-repeat').value }) });
      toast('定时消息已添加'); openScheduled();
    } catch (err) { e.target.disabled = false; toast('添加失败：' + friendlyError(err)); }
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
        <div class="account-row">${avatarHtml(sister(b.id) || { id: b.id, name: b.name, av: 'av-group', initial: (b.name || '?')[0], img: '' })}<div class="grow">
          <div class="name">${b.name} <span class="meta">${sister(b.id) ? accountLabel(sister(b.id), b, '未导入 Cookie') : (b.hasCookie ? statusText(b, b.id) : '未导入 Cookie')}</span></div>
          <div class="meta">${b.quota ? escapeHtml(b.quota.planLabel + ' ' + b.quota.value + ' · ' + (b.quota.subtext || '')) : '额度暂无'}
            ${b.sessionCount != null ? ` · ${b.sessionCount} 个对话` : ''}
            ${b.recent ? `<br>最近：${escapeHtml(b.recent.title || '')}` : ''}</div>
          ${b.quota?.usedPercent != null ? `<div class="quota-bar bar2"><i style="width:${100 - b.quota.usedPercent}%"></i></div>` : ''}
        </div>
        <button class="btn btn-ghost" data-board-go="${b.id}">去聊天</button></div>`).join('')}</div>
      <div class="side-section">近 14 天Sakura发送量（姐妹回复条数）</div>
      <div class="usage-chart">${bars}</div>
      <div class="meta">记忆卡 ${data.memoryCards} 张 · 未完成任务卡 ${data.openTasks ?? 0} 张 · 收藏 ${data.favorites} 条 · 定时消息 ${data.scheduled} 条启用中</div>
      <div class="modal-actions wrap">
        <button class="btn btn-ghost" id="board-tasks">📋 任务卡</button>
        <button class="btn btn-ghost" id="board-favorites">☆ 收藏</button>
        <button class="btn btn-ghost" id="board-scheduled">⏰ 定时消息</button>
        <button class="btn btn-ghost" id="board-prompts">⚡ 快捷指令</button>
        <span class="grow"></span>
        <button class="btn btn-primary" onclick="closeModal()">关闭</button></div>`);
    document.querySelectorAll('[data-board-go]').forEach(b => b.onclick = () => {
      closeModal(); selectView(b.dataset.boardGo);
    });
    $('board-tasks').onclick = openTasksPanel;
    $('board-favorites').onclick = openFavorites;
    $('board-scheduled').onclick = openScheduled;
    $('board-prompts').onclick = openPromptPicker;
  } catch (e) { toast('状态汇总失败：' + friendlyError(e)); closeModal(); }
}
$('rail-status').onclick = openStatusBoard;
