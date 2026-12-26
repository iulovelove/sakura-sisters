// Sakura shared pure helpers (UMD: browser + node tests).
// Brand, friendly errors, presence, pin/mute ordering, recall window,
// quote formatting and fake-interaction cards （拍一拍/红包/转账/位置）.
// Internal history markers （小筑群聊 / 共享记忆） are NOT renamed here:
// old histories must keep parsing; only user-visible branding is Sakura.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SakuraChat = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const BRAND = {
    name: 'Sakura',
    subtitle: '樱璃小筑',
    full: 'Sakura · 樱璃小筑',
    group: 'Sakura群聊',
    place: 'Sakura · 樱璃小筑',
    slogan: '五姐妹都在这里',
  };

  // ---- friendly errors: raw errors NEVER reach 老公 ----
  // Server messages that are already short, Chinese and user-facing are
  // kept （密码不对 / 附件已过期…); anything technical (HTTP 502, stack,
  // ENOENT, Failed to fetch, HTML error pages, paths) is replaced.
  const RAW_RE = /(?:\bHTTP\s*\d{3}\b|\b(?:502|503|504|500)\b.*(?:gateway|error|unavailable)|bad gateway|service unavailable|gateway time-?out|internal server error|failed to fetch|load failed|networkerror|fetch failed|econn\w*|enotfound|etimedout|econnreset|enoent|eacces|erofs|enospc|typeerror|referenceerror|syntaxerror|unexpected token|unexpected end of json|json\.parse|cannot read propert|is not a function|is not defined|undefined is not|null is not|stack trace|\bat\s+\w+\s*\(|<html|<!doctype|cors|aborterror|the operation was aborted|request failed with status|status code \d{3}|\/home\/|\/usr\/|node_modules)/i;
  function isSafeMessage(m) {
    const s = String(m || '').trim();
    if (!s || s.length > 140) return false;
    if (RAW_RE.test(s)) return false;
    if (!/[\u4e00-\u9fff]/.test(s)) return false; // English-only = technical
    if (/[{}<>]|https?:\/\//.test(s)) return false;
    return true;
  }
  function friendlyError(input, fallback) {
    const e = input && typeof input === 'object' ? input : null;
    const status = Number(e?.status || e?.statusCode) || 0;
    const code = String(e?.code || '');
    const raw = String(e?.message || input || '').trim();
    if (code === 'account_auth') return '登录已过期，显示的是缓存记录；重新导入后就能继续';
    if (code === 'ATTACHMENT_EXPIRED') return '附件已过期，请重新选择文件（文字已保留）';
    if (status === 401) return '登录已过期，请重新输入密码（草稿已保留）';
    if (status === 403) return '这一步暂时没权限，稍后再试或去设置里看看';
    if (status === 404) return fallback || '没找到要找的内容，可能已经不在了';
    if (status === 409) return isSafeMessage(raw) ? raw : '状态已经变了，刷新一下再试';
    if (status === 413) return '文件太大了，换个小一点的再发';
    if (status === 429) return '操作太频繁啦，歇一会儿再试';
    if ([500, 502, 503, 504].includes(status) ||
        /bad gateway|service unavailable|gateway time-?out|internal server error/i.test(raw))
      return '服务暂时连不上（可能正在更新），已自动重试；先看已加载的内容，稍后会自己恢复';
    if (/failed to fetch|load failed|networkerror|fetch failed|econn|enotfound|etimedout|network|aborted|aborterror|timed out|timeout|连接停滞|连接中断/i.test(raw) ||
        e?.name === 'AbortError' || e?.name === 'TimeoutError')
      return '网络连接中断（可能是信号不好或服务正在更新），已自动重试，先看已加载的内容';
    if (/enoent|eacces|erofs|enospc/i.test(code + ' ' + raw))
      return 'Sakura暂时无法读写文件，稍后查看聊天记录';
    if (isSafeMessage(raw)) return raw;
    return fallback || '暂时没成功，稍后再试一次';
  }
  function isTransientError(input) {
    const e = input && typeof input === 'object' ? input : null;
    const status = Number(e?.status) || 0;
    if ([500, 502, 503, 504, 429].includes(status)) return true;
    if (e?.code === 'account_auth' || e?.code === 'ATTACHMENT_EXPIRED') return false;
    if (status) return false;
    return /failed to fetch|load failed|network|timeout|aborted|连接/i
      .test(String(e?.message || input || ''));
  }

  // ---- presence: 在线 / 忙 / 睡了 (auto from account+busy, manual override) ----
  const STATUS_LABEL = { online: '在线', busy: '忙', sleep: '睡了', offline: '未连接' };
  function presenceStatus({ override, ready, busy, hour } = {}) {
    if (override && STATUS_LABEL[override] && override !== 'offline')
      return { key: override, label: STATUS_LABEL[override], manual: true };
    if (busy) return { key: 'busy', label: '忙', manual: false };
    if (!ready) return { key: 'offline', label: '未连接', manual: false };
    const h = hour == null ? new Date().getHours() : hour;
    if (h >= 23 || h < 7) return { key: 'sleep', label: '睡了', manual: false };
    return { key: 'online', label: '在线', manual: false };
  }

  // ---- pin / mute / unread badge ----
  // Pinned chats first (stable within each group). Muted chats never
  // show a red count: a quiet grey dot instead (WeChat-style 免打扰）.
  function sortChats(items, pinned) {
    const set = pinned instanceof Set ? pinned : new Set(pinned || []);
    return [...(items || [])]
      .map((item, i) => ({ item, i, pin: set.has(item?.id ?? item) ? 0 : 1 }))
      .sort((a, b) => a.pin - b.pin || a.i - b.i)
      .map(x => x.item);
  }
  function badgeFor(count, muted) {
    const n = Math.max(0, Number(count) || 0);
    if (!n) return { count: 0, label: '', dot: false, muted: !!muted };
    if (muted) return { count: n, label: '', dot: true, muted: true };
    return { count: n, label: n > 9 ? '9+' : String(n), dot: false, muted: false };
  }

  // ---- recall: own message, 2-minute window, local hide only ----
  const RECALL_WINDOW_MS = 2 * 60e3;
  function canRecall(ts, now = Date.now()) {
    const t = Number(ts) || 0;
    return t > 0 && now - t >= 0 && now - t <= RECALL_WINDOW_MS;
  }

  // ---- quote reply: named, truncated, @-neutralised ----
  function quoteText({ name, text } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim()
      .replace(/@/g, '@\u200b');
    const shown = clean.length > 120 ? clean.slice(0, 120) + '…' : clean;
    return `引用 ${name || '姐姐'}：「${shown}」`;
  }

  // ---- fake-interaction cards: readable text the sister can react to,
  // with a marker first line the bubble renders as a card. No real money,
  // no real location unless 老公 explicitly shares coordinates. ----
  const money = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 99999).toFixed(2) : '5.20';
  };
  function pokeText(targetName, suffix) {
    const tail = String(suffix || '').trim().slice(0, 20);
    return `[Sakura拍一拍] 老公拍了拍${targetName || '姐姐'}${tail}`;
  }
  function redPacketText({ amount, note } = {}) {
    const n = String(note || '恭喜发财').trim().slice(0, 30) || '恭喜发财';
    return `[Sakura红包] ¥${money(amount)} · ${n}`;
  }
  function transferText({ amount, note, targetName } = {}) {
    const n = String(note || '').trim().slice(0, 30);
    return `[Sakura转账] ¥${money(amount)}${targetName ? ' 给' + targetName : ''}` +
      `${n ? ' · ' + n : ''}`;
  }
  function locationText({ place, lat, lng } = {}) {
    const p = String(place || BRAND.place).trim().slice(0, 60) || BRAND.place;
    const coord = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) &&
      lat !== '' && lng !== '' && lat != null && lng != null
      ? `（${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)}）` : '';
    return `[Sakura位置] ${p}${coord}`;
  }
  // 派活进度首行识别：emoji 是代理对/组合序列（📋🛠 为星平面、
  // ⚠️ = ⚠+变体选择符），字符类 /^[📋🛠✅⚠️]/ 无 u 旗标会拆开
  // 代理对导致 📋🛠⚠️ 全部匹配不上（只剩 ✅）。必须用交替 + u 旗标。
  const DISPATCH_PROGRESS_RE = /^(?:📋|🛠|✅|⚠️) 派活进度 ·/u;
  function isDispatchProgress(text) {
    return DISPATCH_PROGRESS_RE.test(String(text || ''));
  }
  function parseCard(text) {
    // 群聊拍一拍/卡片带前导 @名字（点名路由），剥掉再认卡片；
    // 只剥紧跟 [Sakura…] 标记的单个 @，普通 @ 消息不受影响。
    let s = String(text || '').trim();
    let mention = '';
    const mm = /^@([^\s@]{1,30})\s+(?=\[Sakura)/.exec(s);
    if (mm) { mention = mm[1]; s = s.slice(mm[0].length); }
    let m;
    if ((m = /^\[Sakura拍一拍\]\s*(.{1,20}?)拍了拍(.+)$/.exec(s)))
      return { kind: 'poke', actor: m[1].trim(), target: m[2].trim(), mention };
    if ((m = /^\[Sakura红包\]\s*¥([\d.]+)\s*·\s*([^\n（]+)/.exec(s)))
      return { kind: 'redpacket', amount: m[1], note: m[2].trim(), mention };
    if ((m = /^\[Sakura转账\]\s*¥([\d.]+)(?:\s*给([^\s·（]+))?(?:\s*·\s*([^\n（]+))?/.exec(s)))
      return { kind: 'transfer', amount: m[1], target: (m[2] || '').trim(),
        note: (m[3] || '').trim(), mention };
    if ((m = /^\[Sakura位置\]\s*([^\n（]+)(?:（(-?[\d.]+),\s*(-?[\d.]+)）)?/.exec(s)))
      return { kind: 'location', place: m[1].trim(), mention,
        lat: m[2] ? Number(m[2]) : null, lng: m[3] ? Number(m[3]) : null };
    if ((m = /^\[Sakura表情包\]\s*(\S+)\s*(.*)$/.exec(s))) {
      // 图片/GIF 表情：img:<uuid>；姐妹头像大表情：avatar:<sisterId>；
      // 旧格式首词就是 emoji。姐妹读到标记+名字就知道发了什么表情。
      const img = /^img:([0-9a-f-]{36})$/.exec(m[1]);
      const av = /^avatar:([a-z]+)$/.exec(m[1]);
      const pk = /^pack:([a-z]+-[1-8])$/.exec(m[1]);
      const packOk = pk && PACK_SISTERS.includes(pk[1].split('-')[0]);
      return { kind: 'sticker', emoji: img || av || packOk ? '' : m[1],
        imageId: img ? img[1] : '', avatarId: av ? av[1] : '',
        packId: packOk ? pk[1] : '', label: m[2].trim(), mention };
    }
    if ((m = /^\[Sakura接龙\]\s*(.+)$/.exec(s)))
      return { kind: 'chain', title: m[1].trim(), mention };
    if ((m = /^\[Sakura投票\]\s*([^｜|]+)[｜|](.+)$/.exec(s)))
      return { kind: 'vote', question: m[1].trim(), mention,
        options: m[2].split(/[｜|]/).map(x => x.trim()).filter(Boolean).slice(0, 8) };
    return null;
  }

  // 五姐妹内置表情包：每人 8 张（早安收到抱抱委屈开心困了生气晚安），
  // 静态图 public/stickers/<sister>/<1-8>.webp，标记 pack:<sister>-<n>。
  const PACK_LABELS = ['早安', '收到', '抱抱', '委屈', '开心', '困了', '生气', '晚安'];
  const PACK_SISTERS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
  function packUrl(packId) {
    const m = /^([a-z]+)-([1-8])$/.exec(String(packId || ''));
    if (!m || !PACK_SISTERS.includes(m[1])) return '';
    // ?v=2: 2026-12-26 生产曾被 42B 占位图覆盖并长缓存，换 URL 绕开灰块缓存
    return '/stickers/' + m[1] + '/' + m[2] + '.webp?v=2';
  }
  function stickerText({ emoji, label, imageId, avatarId, packId } = {}) {
    const name = String(label || '').trim().slice(0, 30);
    if (packUrl(packId))
      return `[Sakura表情包] pack:${packId} ${name || '姐妹表情包'}`.trim();
    if (/^[0-9a-f-]{36}$/.test(String(imageId || '')))
      return `[Sakura表情包] img:${imageId} ${name || '图片表情'}`.trim();
    if (/^[a-z]+$/.test(String(avatarId || '')))
      return `[Sakura表情包] avatar:${avatarId} ${name || '姐妹表情'}`.trim();
    return `[Sakura表情包] ${String(emoji || '🌸').trim().slice(0, 8)} ${name}`.trim();
  }
  // ---- Microsoft Fluent Emoji 3D (Teams 风格）----
  // Fluent Emoji © Microsoft, MIT License. CDN 按码位拼 URL：
  // 去掉 fe0f 变体选择符、码位连字符连接（👋 -> 1f44b_3d.webp）。
  // 加载失败前端 onerror 回退原生 glyph，绝不裂图。
  const FLUENT_CDN =
    'https://cdn.jsdelivr.net/gh/withxat/fluentui-emoji-unicode@webp/assets/';
  function fluentCodepoints(emoji) {
    return [...String(emoji || '')]
      .map(c => c.codePointAt(0))
      .filter(cp => cp !== 0xfe0f)
      .map(cp => cp.toString(16)).join('-');
  }
  function fluentUrl(emoji) {
    const code = fluentCodepoints(emoji);
    return code ? `${FLUENT_CDN}${code}_3d.webp` : '';
  }
  // 一个 grapheme 是不是 emoji（气泡内替换用）：Extended_Pictographic
  // 含 ©®™ 这类纯符号要排除；国旗（区域指示符）/❤️/⭐/⌨️ 等算。
  function isEmojiCluster(cluster) {
    const s = String(cluster || '');
    if (!s || /^[©®™]$/u.test(s)) return false;
    return /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[❤⭐⌨⏰⚠✅❌⭕]/u.test(s);
  }
  function chainText({ title } = {}) {
    return `[Sakura接龙] ${String(title || '接龙').trim().slice(0, 80) || '接龙'}`;
  }
  function voteText({ question, options } = {}) {
    const opts = (options || []).map(x => String(x).trim().slice(0, 30)).filter(Boolean).slice(0, 8);
    return `[Sakura投票] ${String(question || '投票').trim().slice(0, 80) || '投票'}｜${(opts.length >= 2 ? opts : ['同意', '不同意']).join('｜')}`;
  }
  // ---- 生日/纪念日倒数：next yearly occurrence, whole days from today ----
  function daysUntilYearly(month, day, now = new Date()) {
    const m = Number(month), d = Number(day);
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let next = new Date(today.getFullYear(), m - 1, d);
    if (next < today) next = new Date(today.getFullYear() + 1, m - 1, d);
    return Math.round((next - today) / 86400e3);
  }
  function parseMonthDay(v) {
    const m = /^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/.exec(String(v || '').trim());
    return m ? { month: Number(m[1]), day: Number(m[2]) } : null;
  }
  function countdownLabel(days) {
    if (days == null) return '';
    if (days === 0) return '就是今天 🎉';
    if (days === 1) return '明天';
    return `还有 ${days} 天`;
  }
  // ---- 节日皮肤：fixed dates + 近年春节/中秋（农历表，过期年份只剩固定节日）----
  const LUNAR_FESTIVALS = { '2026-02-17': ['spring', '春节', '🧧'], '2026-09-25': ['midautumn', '中秋', '🥮'],
    '2027-02-06': ['spring', '春节', '🧧'], '2027-09-15': ['midautumn', '中秋', '🥮'],
    '2028-01-26': ['spring', '春节', '🧧'], '2028-10-03': ['midautumn', '中秋', '🥮'] };
  const FIXED_FESTIVALS = { '01-01': ['newyear', '元旦', '🎆'], '02-14': ['valentine', '情人节', '💝'],
    '05-20': ['love520', '520', '💗'], '10-31': ['halloween', '万圣节', '🎃'],
    '12-24': ['christmas', '平安夜', '🎄'], '12-25': ['christmas', '圣诞节', '🎄'],
    '12-31': ['newyear', '跨年夜', '🎆'] };
  const SKINS = [
    { key: 'sakura', label: '樱花粉', emoji: '🌸' }, { key: 'spring', label: '春节红', emoji: '🧧' },
    { key: 'christmas', label: '圣诞绿', emoji: '🎄' }, { key: 'midautumn', label: '中秋月', emoji: '🥮' },
    { key: 'valentine', label: '情人节', emoji: '💝' }, { key: 'halloween', label: '万圣夜', emoji: '🎃' },
    { key: 'newyear', label: '跨年金', emoji: '🎆' }, { key: 'love520', label: '520 粉', emoji: '💗' }];
  function festivalFor(date = new Date()) {
    const y = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hit = LUNAR_FESTIVALS[`${y}-${mm}-${dd}`] || FIXED_FESTIVALS[`${mm}-${dd}`];
    return hit ? { key: hit[0], label: hit[1], emoji: hit[2] } : null;
  }
  // ---- 朋友圈提醒（纯函数，服务端 lib/moments 同口径）：别人新动态、
  // 别人赞/评我的动态、别人回复我的评论。since 为毫秒时间戳。----
  function momentsNotify(posts, viewer = 'me', since = 0) {
    const out = [];
    for (const p of posts || []) {
      const postTs = Date.parse(p.createdAt) || 0;
      if (p.author !== viewer && postTs > since)
        out.push({ type: 'post', author: p.author, postId: p.id, ts: postTs,
          text: String(p.text || '发了一条新动态').slice(0, 60) });
      if (p.author === viewer) {
        for (const a of p.likes || []) {
          if (a === viewer) continue;
          const ts = Date.parse(p.likesAt?.[a]) || postTs;
          if (ts > since) out.push({ type: 'like', author: a, postId: p.id, ts, text: '赞了你的动态' });
        }
      }
      const myComments = new Set((p.comments || []).filter(c => c.author === viewer).map(c => c.id));
      for (const c of p.comments || []) {
        if (c.author === viewer) continue;
        const ts = Date.parse(c.createdAt) || 0;
        if (ts <= since) continue;
        if (c.replyToId && myComments.has(c.replyToId))
          out.push({ type: 'reply', author: c.author, postId: p.id, commentId: c.id, ts,
            text: '回复了你：' + String(c.text || '').slice(0, 60) });
        else if (p.author === viewer)
          out.push({ type: 'comment', author: c.author, postId: p.id, commentId: c.id, ts,
            text: '评论了你：' + String(c.text || '').slice(0, 60) });
      }
    }
    return out.sort((a, b) => b.ts - a.ts).slice(0, 50);
  }
  // 聊天背景预设（微信式：纯色/渐变，本机按会话保存）
  const CHAT_BGS = [
    { key: '', label: '默认', css: '' },
    { key: 'sakura', label: '樱花粉', css: 'linear-gradient(180deg,#fff1f5,#ffe4ec)' },
    { key: 'mint', label: '薄荷绿', css: 'linear-gradient(180deg,#ecfdf5,#d1fae5)' },
    { key: 'sky', label: '天空蓝', css: 'linear-gradient(180deg,#eff6ff,#dbeafe)' },
    { key: 'cream', label: '奶油黄', css: 'linear-gradient(180deg,#fffbeb,#fef3c7)' },
    { key: 'night', label: '星夜紫', css: 'linear-gradient(180deg,#1e1b4b,#312e81)' },
    { key: 'paper', label: '宣纸白', css: '#faf7f0' }];
  const PENDANTS = ['', '🌸', '🎀', '⭐', '🍓', '🐰', '🎄', '🧧', '💗', '🌙', '🍰'];

  // ---- search by person (client guard on top of server filter) ----
  function searchByPerson(results, sisterId) {
    if (!sisterId || sisterId === 'all') return [...(results || [])];
    return (results || []).filter(r => r && r.sisterId === sisterId);
  }

  // ---- voice-to-text: server Fish ASR when configured, else dictation ----
  const VOICE_TRANSCRIPT_NOTICE =
    '语音转文字走服务器 Fish 通道；没配或失败时会提示，并可改用浏览器听写。';

  return { BRAND, friendlyError, isSafeMessage, isTransientError,
    STATUS_LABEL, presenceStatus, sortChats, badgeFor,
    RECALL_WINDOW_MS, canRecall, quoteText,
    pokeText, redPacketText, transferText, locationText, parseCard,
    DISPATCH_PROGRESS_RE, isDispatchProgress,
    searchByPerson, VOICE_TRANSCRIPT_NOTICE,
    stickerText, packUrl, PACK_LABELS, PACK_SISTERS, fluentUrl, fluentCodepoints, isEmojiCluster, FLUENT_CDN,
    chainText, voteText, daysUntilYearly, parseMonthDay,
    countdownLabel, festivalFor, SKINS, momentsNotify, CHAT_BGS, PENDANTS };
});
