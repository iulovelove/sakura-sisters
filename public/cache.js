// Client-side chat cache (localStorage) so switching sisters renders instantly
// instead of blanking while history reloads. UMD for browser + tests.
// One versioned blob; caps entries/size and prunes oldest histories first.
// Never stores cookies/secrets — only session titles and message text/media refs.
(function (root, factory) {
  if (typeof module === 'object' && module.exports)
    module.exports = factory(require('./markdown'));
  else root.SistersCache = factory(root.SistersMarkdown);
})(typeof self !== 'undefined' ? self : this, function (Markdown) {
  const KEY = 'sisters-cache-v1';
  const VERSION = 1;
  const MAX_BYTES = 3_500_000;      // stay well under the ~5MB localStorage quota
  const MAX_SESSIONS_PER_SISTER = 60;
  const MAX_HISTORIES = 15;         // session histories kept across all sisters
  const MAX_MESSAGES = 200;         // per history / group
  const MAX_TEXT = 500_000;         // chars per message (long replies must not silently truncate; total-size prune still applies)

  function empty() {
    return { v: VERSION, sessions: {}, histories: {}, group: [], current: {}, view: null, read: {} };
  }

  // ---- stable media/message identity ----
  // The same image message arrives via live SSE (turnId, daemon path),
  // history sync (server id/seq, maybe http/data source + stripped
  // caption) and cache (turnId, possibly duplicated media array).
  // Identity must survive those shape changes or it renders 2-3 times.
  function hashStr(str) {
    let h = 5381; const s = String(str || '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function canonDaemonPath(raw) {
    let p = String(raw || '').split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch {}
    if (p.startsWith('sandbox://')) p = p.slice(10);
    for (const marker of ['/fs/raw/', 'fs/raw/', '/media/raw/', 'media/raw/']) {
      const pos = p.indexOf(marker);
      if (pos >= 0) { p = p.slice(pos + marker.length); break; }
    }
    if (p.startsWith('/home/hatch/workspace/')) p = p.slice(22);
    else if (p.startsWith('/home/hatch/')) p = p.slice(12);
    p = p.replace(/^\/+/, '');
    if (p.startsWith('workspace/')) p = p.slice(10);
    return p;
  }
  function canonHttpUrl(raw) {
    const u = String(raw || '').trim();
    try { const x = new URL(u); return x.origin + x.pathname; } // signed query rotates
    catch { return u.split(/[?#]/)[0]; }
  }
  function canonRefKey(ref) {
    const r = String(ref || '');
    if (r.startsWith('daemon:')) return 'daemon:' + canonDaemonPath(r.slice(7));
    if (r.startsWith('url:') || r.startsWith('http:')) return 'url:' + canonHttpUrl(r.slice(r.indexOf(':') + 1));
    if (r.startsWith('data:') || r.startsWith('b64:')) return r; // already len+head form
    return r;
  }
  // All identity aliases for one media item (primary source + fallback).
  function mediaKeys(m) {
    if (!m || typeof m !== 'object') return [];
    const keys = [];
    const src = m.source || {};
    if (m.key) keys.push(canonRefKey(m.key));
    if (src.type === 'daemon' && src.path) keys.push('daemon:' + canonDaemonPath(src.path));
    else if ((src.type === 'http' || src.type === 'url') && src.url) keys.push('url:' + canonHttpUrl(src.url));
    else if ((src.type === 'data' || src.type === 'local') && src.url)
      keys.push('data:' + src.url.length + ':' + hashStr(src.url.slice(0, 256) + src.url.slice(-256)));
    else if (src.type === 'upload' && src.id) keys.push('upload:' + src.id);
    if (m.fallbackUrl) keys.push('url:' + canonHttpUrl(m.fallbackUrl));
    // A daemon file and its signed-CDN fallback are the same image; the
    // basename bridges copies where only one side kept the fallback.
    const base = (m.name || src.path || src.url || '').split(/[?#]/)[0].split('/').pop();
    if (base && /\.[a-z0-9]{2,5}$/i.test(base) && base.length >= 12) keys.push('file:' + base.toLowerCase());
    return [...new Set(keys)];
  }
  const mediaKey = m => mediaKeys(m)[0] || null;
  const SOURCE_RANK = { daemon: 0, http: 1, url: 1, upload: 2, data: 3, local: 4 };
  // Collapse duplicate copies of the same media within one message
  // (live append + SSE replay + history extras used to stack 3 images).
  function dedupeMedia(list) {
    const out = [];
    for (const m of list || []) {
      if (!m || typeof m !== 'object') continue;
      const keys = mediaKeys(m);
      const idx = keys.length ? out.findIndex(x => mediaKeys(x).some(k => keys.includes(k))) : -1;
      if (idx < 0) { out.push({ ...m }); continue; }
      const prev = out[idx];
      const better = (SOURCE_RANK[m.source?.type] ?? 9) < (SOURCE_RANK[prev.source?.type] ?? 9) ? m : prev;
      const other = better === m ? prev : m;
      out[idx] = { ...other, ...better,
        fallbackUrl: better.fallbackUrl || other.fallbackUrl ||
          (other.source?.type === 'http' ? other.source.url : null),
        name: better.name || other.name, mime: better.mime || other.mime,
        kind: better.kind && better.kind !== 'file' ? better.kind : (other.kind || better.kind) };
    }
    return out;
  }
  // Drop media that can't survive a reload (blob: URLs). Real data:
  // images (mime-checked, size-capped) and upload refs (老公's own
  // attachments) DO survive: dropping them made group images vanish
  // on refresh. Total-size prune still bounds the blob.
  const MAX_DATA_URL = 900_000;
  function cleanMedia(media) {
    if (!Array.isArray(media)) return undefined;
    const kept = media.filter(m => {
      if (!m || !m.source) return false;
      const t = m.source.type;
      if (t === 'daemon' || t === 'url' || t === 'http') return true;
      if (t === 'upload') return !!m.source.id;
      if (t === 'data') return typeof m.source.url === 'string' &&
        /^data:(image|audio|video)\//.test(m.source.url) &&
        m.source.url.length <= MAX_DATA_URL &&
        /^(image|audio|video)\//.test(m.mime || '');
      return false;
    }).map(m => ({ kind: m.kind, mime: m.mime, name: m.name, size: m.size,
        source: m.source, fallbackUrl: m.fallbackUrl, key: m.key || mediaKey(m) }));
    const deduped = dedupeMedia(kept);
    return deduped.length ? deduped : undefined;
  }
  // Voice-only send echo （老公 2026-12-26): upstream history returns
  // the auto-transcript glued to our empty-text attachment boilerplate,
  // sometimes as a separate user entry after her reply. The suffix
  // proves he typed nothing, so the transcript must never render as
  // its own bubble next to / below the voice bar.
  const ATTACHMENT_BOILERPLATE = /\s*请查看并处理我上传的附件。?\s*$/;
  function isAudioMedia(c) {
    return c?.kind === 'audio' || /^audio\//.test(c?.mime || '') ||
      /\.(webm|m4a|mp3|wav|ogg|aac|flac)$/i.test(c?.name || c?.source?.path || '');
  }
  const hasAudioMedia = m => (m?.media || []).some(isAudioMedia);
  const isUserMsg = m => m && (m.role === 'user' || m.who === 'me');
  // Transcript-only echo entry (no voice bar of its own).
  function isVoiceTranscriptEcho(m) {
    // 溟月审查 M1: 仅套话结尾不够——必须带转写正文（套话前有字），
    // 用户真打一句"请查看并处理我上传的附件。"不算回声、不吞。
    if (!isUserMsg(m) || hasAudioMedia(m)) return false;
    const t = String(m.text || '');
    return ATTACHMENT_BOILERPLATE.test(t) &&
      t.replace(ATTACHMENT_BOILERPLATE, '').trim().length > 0;
  }
  // The voice bubble an echo belongs to: nearest earlier user audio
  // message, her reply may sit between them.
  function voiceEchoTarget(list, m) {
    for (let i = list.length - 1; i >= 0; i--) {
      const x = list[i];
      if (!isUserMsg(x) || !hasAudioMedia(x)) continue;
      if (x.ts && m.ts && Math.abs(m.ts - x.ts) > 30 * 60e3) continue;
      return i;
    }
    return -1;
  }
  // Duplicate voice bar under a fresh id/seq （截图 u2: transcript echo
  // carrying the same audio file). Same audio identity + both
  // voice-only + close in time = one bar; distinct recordings have
  // distinct timestamped names/keys and survive.
  function isDuplicateVoiceBar(a, b) {
    if (!isUserMsg(a) || !isUserMsg(b)) return false;
    if ((a.text || '').trim() || (b.text || '').trim()) return false;
    const aKeys = (a.media || []).filter(isAudioMedia).flatMap(mediaKeys);
    const bKeys = (b.media || []).filter(isAudioMedia).flatMap(mediaKeys);
    if (!aKeys.length || !bKeys.length || !aKeys.some(k => bKeys.includes(k))) return false;
    // 溟月审查 M2: 两次真发送（不同 clientMsgId）不折叠；同录音
    // 隔久重发（>2 分钟且 id 不同）保留，只有紧邻重投才折叠。
    if (a.clientMsgId && b.clientMsgId && a.clientMsgId !== b.clientMsgId) return false;
    if (a.ts && b.ts) {
      const dt = Math.abs(a.ts - b.ts);
      if (a.id && b.id && a.id !== b.id) return dt <= 2 * 60e3;
      return dt <= 30 * 60e3;
    }
    return true;
  }
  function foldVoiceEcho(prev, m) {
    const out = { ...prev, media: dedupeMedia([...(prev.media || []), ...(m.media || [])]) };
    if (Number.isFinite(m.seq))
      out.seq = Number.isFinite(prev.seq) ? Math.max(prev.seq, m.seq) : m.seq;
    if (!out.id && m.id) out.id = m.id;
    // 原始时间取最早：乐观气泡的晚 ts 不能把语音条排到回复后面
    out.ts = prev.ts && m.ts ? Math.min(prev.ts, m.ts) : (prev.ts || m.ts);
    return out; // text stays the voice bubble's (empty), never transcript
  }
  function cleanMessage(m) {
    if (!m || typeof m !== 'object') return null;
    let rawText = typeof m.text === 'string' ? m.text : '';
    // Voice bar + transcript in one entry: keep the bar, drop transcript.
    if (isUserMsg(m) && hasAudioMedia(m) && ATTACHMENT_BOILERPLATE.test(rawText))
      rawText = '';
    const text = (Markdown?.stripHiddenContext(rawText) ?? rawText).slice(0, MAX_TEXT);
    const media = cleanMedia(m.media);
    // Delivered-but-timed-out send: a pending-reply placeholder keeps the
    // user's place until the late reply syncs in and replaces it. It is
    // not a failure and must never render as 发送失败.
    const pending = !!m.pendingReply && m.role !== 'user' && m.who !== 'me';
    if (!text && !media && !pending) return null;
    const out = { role: m.role === 'user' || m.who === 'me' ? 'user' : 'assistant', text };
    if (pending) out.pendingReply = true;
    if (m.replaced) out.replaced = true; // server/retry correction: force-overwrite longer stale text
    if (m.id) out.id = String(m.id);
    if (m.clientMsgId) out.clientMsgId = String(m.clientMsgId);
    if (m.turnId) out.turnId = String(m.turnId);
    if (m.stage) out.stage = String(m.stage);
    if (Number.isFinite(m.seq)) out.seq = m.seq;
    if (m.who) out.who = m.who;
    if (m.ts) out.ts = m.ts;
    if (Array.isArray(m.options) && m.options.length)
      out.options = m.options.filter(x => typeof x === 'string' && x.trim())
        .map(x => x.trim().slice(0, 80)).slice(0, 6);
    if (media) out.media = media;
    return out;
  }
  // Stable identity across live render / cache / server history merge.
  // Group bubbles have no server id: turnId+who+stage is their identity,
  // so a sync/replay of the same round updates in place instead of
  // popping a second copy of an old bubble.
  function messageKey(m) {
    if (!m) return null;
    if (m.clientMsgId) return 'c:' + m.clientMsgId;
    if (m.turnId && (m.who || m.role)) return 't:' + m.turnId + ':' + (m.who || m.role) + ':' + (m.stage || '');
    if (m.id) return 'i:' + m.id;
    if (Number.isFinite(m.seq)) return 's:' + m.seq;
    return null;
  }
  const speakerOf = m => (m.who === 'me' || m.role === 'user') ? 'user'
    : (m.who || m.role || '');
  const isAssistant = m => m.role === 'assistant' || (m.who && m.who !== 'me');
  const sameSpeaker = (a, b) => speakerOf(a) === speakerOf(b) ||
    (isAssistant(a) && isAssistant(b) && (!a.who || !b.who || a.who === b.who));

  function identityText(text) {
    return String(text || '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[((?:image|video|audio|file):[^\]\n]+)\](?!\()/gi, ' ')
      .replace(/(sandbox:\/\/|\/fs\/raw\/|\/media\/raw\/|workspace\/)[^\s)]+/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  // Same-namespace strong ids that differ prove two distinct messages
  // (a sister may legitimately send the same image twice).
  function strongContradiction(a, b) {
    if (a.clientMsgId && b.clientMsgId && a.clientMsgId !== b.clientMsgId) return true;
    if (a.turnId && b.turnId && a.turnId !== b.turnId) return true;
    if (a.id && b.id && String(a.id) !== String(b.id)) return true;
    if (Number.isFinite(a.seq) && Number.isFinite(b.seq) && a.seq !== b.seq) return true;
    if (a.stage && b.stage && a.stage !== b.stage) return true;
    return false;
  }
  // Content fingerprint unique key (muse-hub's (trigger, agent) unique
  // constraint, adapted): a long assistant reply replayed by history
  // sync / send reconcile often carries a DIFFERENT id/seq, so id-based
  // dedupe (strongContradiction) deliberately let it through and 老公
  // saw the same long bubble twice with his question in between.
  // Verbatim long assistant text within a short window is a replay,
  // not a new reply. Short texts （好的/收到） and user messages never
  // fingerprint, so legit repeats survive.
  // 40, not 80: group executor/summary bubbles are often 40-79 chars
  // and a verbatim replay under a fresh id/seq duplicated them
  // (老公 2026-12-25 22:48 群聊仍重复）. Short acks stay protected;
  // no-ts copies still need >=160 in isReplayCopy.
  const REPLAY_MIN_LEN = 40;
  const REPLAY_WINDOW_MS = 2 * 3600e3;
  function contentFingerprint(m) {
    if (!m || !isAssistant(m)) return null;
    const t = identityText(m.text);
    if (t.length < REPLAY_MIN_LEN) return null;
    // No speaker segment: group bubbles carry who='moli', history copies
    // only role='assistant' — including speaker made fingerprints never
    // match after heal adopted id/seq, so long replies duplicated.
    // isReplayCopy still checks sameSpeaker before folding.
    return 'f:' + t.length + ':' + hashStr(t);
  }
  const REPEAT_REQUEST = /再发|重发|重复|再说一遍|再来一遍|复制一遍|原样再/;
  // Is b a replay copy of a (same fingerprint, close in time), given
  // the messages between them? A user explicitly asking for a repeat
  // in between makes the second copy legitimate.
  function isReplayCopy(a, b, between) {
    if (!a || !b || !sameSpeaker(a, b)) return false;
    // Different known stages (plan vs summary) are distinct bubbles
    // even when verbatim; a stageless history copy still folds.
    if (a.stage && b.stage && a.stage !== b.stage) return false;
    const fa = contentFingerprint(a), fb = contentFingerprint(b);
    if (!fa || fa !== fb) return false;
    if ((between || []).some(x => (x.role === 'user' || x.who === 'me') &&
        REPEAT_REQUEST.test(x.text || ''))) return false;
    if (a.ts && b.ts) return Math.abs(a.ts - b.ts) <= REPLAY_WINDOW_MS;
    return identityText(a.text).length >= 80; // no ts: only long
  }
  function identityKeys(m) {
    if (!m) return [];
    const keys = [];
    const k = messageKey(m); if (k) keys.push(k);
    if (m.id) keys.push('i:' + m.id);
    if (Number.isFinite(m.seq)) keys.push('s:' + m.seq); // cursor is per-session
    const fp = contentFingerprint(m); if (fp) keys.push(fp);
    for (const mk of (m.media || []).flatMap(mediaKeys))
      keys.push('m:' + mk); // history copies may lack `who`
    return [...new Set(keys)];
  }
  // Is b another copy (live/history/cache/replay) of a?
  function sameMessage(a, b) {
    if (!a || !b || !sameSpeaker(a, b) || strongContradiction(a, b)) return false;
    if (a.clientMsgId && a.clientMsgId === b.clientMsgId) return true;
    if (a.turnId && a.turnId === b.turnId &&
        (a.stage || '') === (b.stage || '')) return true;
    if (a.id && b.id && String(a.id) === String(b.id)) return true;
    if (Number.isFinite(a.seq) && a.seq === b.seq) return true;
    const aMedia = (a.media || []).flatMap(mediaKeys);
    const bMedia = (b.media || []).flatMap(mediaKeys);
    if (aMedia.length && bMedia.length && aMedia.some(k => bMedia.includes(k))) {
      const ta = identityText(a.text), tb = identityText(b.text);
      if (ta && tb && ta === tb) return true;               // caption + same image
      if (!ta || !tb || ta.includes(tb) || tb.includes(ta)) {
        // media-only copy: require time proximity when both known
        if (!a.ts || !b.ts || Math.abs(a.ts - b.ts) <= 30 * 60e3) return true;
      }
    }
    return false;
  }
  // Sync copy of an already-known message: same speaker, same normalized
  // text, close in time, and no conflicting strong id. Covers the
  // alternating A B A B re-pop where one copy carries only turnId and the
  // other only server id/seq (no shared key to match on). Legit repeats
  // are protected: distinct ids/seqs/turnIds never fold, short texts
  // never fold non-consecutively, far-apart timestamps never fold.
  function isTextCopy(a, b) {
    if (!a || !b || !sameSpeaker(a, b) || strongContradiction(a, b)) return false;
    const ta = identityText(a.text), tb = identityText(b.text);
    if (!ta || ta !== tb || ta.length < 20) return false;
    if (a.ts && b.ts) return Math.abs(a.ts - b.ts) <= 2 * 3600e3;
    return ta.length >= 40; // no timestamps: only long exact copies fold
  }
  // Half-sentence + full version of the SAME reply (long tool turn:
  // incomplete bubble cached, complete版 arrives via history with
  // id/seq and no turnId/stage) must fold into one, longest wins.
  // Exact-equality dedupe left both side by side (老公 22:48).
  function isPrefixCopy(a, b) {
    if (!a || !b || !sameSpeaker(a, b) || !isAssistant(a) || !isAssistant(b)) return false;
    if (a.stage && b.stage && a.stage !== b.stage) return false;
    if (a.turnId && b.turnId && a.turnId !== b.turnId) return false;
    if (a.clientMsgId && b.clientMsgId && a.clientMsgId !== b.clientMsgId) return false;
    const ta = identityText(a.text), tb = identityText(b.text);
    if (!ta || !tb || ta === tb) return false;
    const [short, long] = ta.length < tb.length ? [ta, tb] : [tb, ta];
    if (short.length < 20 || !long.startsWith(short)) return false;
    if (a.ts && b.ts) return Math.abs(a.ts - b.ts) <= 2 * 3600e3;
    return short.length >= 40;
  }
  const isTruncatedCopy = isPrefixCopy; // same fold, both names kept
  // Same reply, two shapes （老公 2026-12-26 小凛截图）: live bubble is
  // long text + image; after backgrounding, history reconcile returns
  // the same image under a short caption （五姐妹动态合照） with fresh
  // id/seq. Texts neither equal nor containing each other, so media
  // match + strong-id guard both let it through and the reply showed
  // twice. Shared media + one short caption + close in time = replay
  // segment of the long reply. Two long texts sharing an image, a
  // repeat request in between, or far-apart copies stay separate.
  function isMediaReplayCopy(a, b, between) {
    if (!a || !b || !sameSpeaker(a, b) || !isAssistant(a) || !isAssistant(b)) return false;
    if (a.stage && b.stage && a.stage !== b.stage) return false;
    if (a.turnId && b.turnId && a.turnId !== b.turnId) return false;
    const aKeys = (a.media || []).flatMap(mediaKeys);
    const bKeys = (b.media || []).flatMap(mediaKeys);
    if (!aKeys.length || !bKeys.length || !aKeys.some(k => bKeys.includes(k))) return false;
    const ta = identityText(a.text), tb = identityText(b.text);
    const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    if (short.length > 40 || long.length < 20) return false;
    // A user turn between usually means a real follow-up round: only
    // a caption-shaped fragment (short, no sentence punctuation) may
    // still fold; a sentence reply on the same image is kept
    // (溟月审查: 同图追问回答不能被吞）。
    if ((between || []).some(x => (x.role === 'user' || x.who === 'me') &&
        REPEAT_REQUEST.test(x.text || ''))) return false;
    if ((between || []).some(x => x.role === 'user' || x.who === 'me') &&
        (short.length > 20 || /[。！？.!?…~]$/.test(short))) return false;
    if (a.ts && b.ts) return Math.abs(a.ts - b.ts) <= 5 * 60e3; // 溟月 M3: 窗口缩短
    return true; // same media + caption shape is proof enough
  }
  // A real assistant reply supersedes a pending-reply placeholder from
  // a delivered-but-timed-out send: same sister, reply not older than
  // the placeholder (ts/seq guards keep refetched old history from
  // eating it), within a generous late-reply window.
  function pendingSupersededBy(prev, m, seqBefore) {
    if (!prev?.pendingReply || !m || m.pendingReply || !isAssistant(m)) return false;
    if (!sameSpeaker(prev, m)) return false;
    // Stage may differ (work placeholder, summary reply): only
    // turn/client identity conflicts block superseding.
    if (prev.turnId && m.turnId && prev.turnId !== m.turnId) return false;
    if (prev.clientMsgId && m.clientMsgId && prev.clientMsgId !== m.clientMsgId) return false;
    if (!(m.text || (m.media || []).length)) return false;
    if (prev.ts && m.ts && (m.ts < prev.ts - 5 * 60e3 || m.ts - prev.ts > 6 * 3600e3)) return false;
    if (Number.isFinite(m.seq) && Number.isFinite(seqBefore) && m.seq <= seqBefore) return false;
    return true;
  }
  const maxSeqOf = list => list.reduce((a, x) =>
    Number.isFinite(x.seq) ? Math.max(a ?? -Infinity, x.seq) : a, null);
  function mergeTwo(prev, m) {
    // Voice echo merging into its bar (media-key match): the longer
    // transcript text must not win over the empty voice bubble.
    if (isUserMsg(prev) && hasAudioMedia(prev) &&
        ATTACHMENT_BOILERPLATE.test(m.text || '')) return foldVoiceEcho(prev, m);
    const userWrapper = prev.clientMsgId && m.role === 'user' &&
      m.text.length > prev.text.length && m.text.includes(prev.text);
    // 溟月 M3: 同图短标题折叠时保留短标题文字（附在长文末行），不丢内容
    const mediaReplay = isMediaReplayCopy(prev, m, []);
    const longText = identityText(m.text).length >= identityText(prev.text).length ? m.text : prev.text;
    const shortText = longText === m.text ? prev.text : m.text;
    const preserved = mediaReplay && shortText && !longText.includes(shortText.trim())
      ? longText.replace(/\s+$/, '') + '\n' + shortText.trim() : longText;
    const out = { ...prev, ...m,
      text: userWrapper ? prev.text
        : m.replaced ? m.text // correction beats longer stale copy
        : preserved,
      clientMsgId: prev.clientMsgId || m.clientMsgId,
      turnId: prev.turnId || m.turnId, who: prev.who || m.who,
      stage: prev.stage || m.stage,
      id: prev.id || m.id,
      seq: Number.isFinite(prev.seq) && Number.isFinite(m.seq) ? Math.max(prev.seq, m.seq)
        : (Number.isFinite(prev.seq) ? prev.seq : m.seq),
      media: dedupeMedia([...(prev.media || []), ...(m.media || [])]),
      options: (m.options?.length ? m.options : prev.options),
      ts: prev.ts && m.ts ? Math.min(prev.ts, m.ts) : (prev.ts || m.ts) };
    delete out.replaced;
    if (prev.pendingReply && m.pendingReply) out.pendingReply = true;
    else delete out.pendingReply; // real copy arrived: placeholder resolved
    return out;
  }
  // Chronological order: ts is primary when both sides have it and it
  // clearly differs (old history refetched in the overlap window must
  // slot back into its original place, not append below the user's
  // newest message); seq breaks near-ties (server order within a session);
  // otherwise stable — existing rendered order never churns.
  // 因果护栏（时间优先但不能翻因果）：同轮（turnId/clientMsgId 相同）
  // user 问题永远在 assistant 回复前；群聊同轮 stage 按
  // plan<work<review<summary 排。ts 可能是完成重打戳/时钟偏差，
  // 这两类顺序由因果定，绝不被 ts 翻转。
  const STAGE_RANK = { plan: 0, work: 1, review: 2, summary: 3 };
  const TS_SEQ_OVERRIDE_MS = 30 * 60e3; // 分钟级时钟偏差 vs 小时级重放
  const turnKeysOf = m => [m?.turnId, m?.clientMsgId].filter(Boolean).map(String);
  const sameTurn = (a, b) => {
    const ka = turnKeysOf(a);
    return ka.length > 0 && turnKeysOf(b).some(k => ka.includes(k));
  };
  function causalOrder(a, b) {
    if (!sameTurn(a, b)) return 0;
    const aUser = isUserMsg(a), bUser = isUserMsg(b);
    if (aUser !== bUser) return aUser ? -1 : 1; // 问题在回复前
    const ra = STAGE_RANK[a.stage], rb = STAGE_RANK[b.stage];
    if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
    return 0;
  }
  function compareOrder(a, b) {
    const causal = causalOrder(a, b);
    if (causal) return causal;
    // 老公 2026-12-26 生气：旧消息串到最下面。原始时间是真相，
    // 但 ts 覆盖 seq 的阈值要分清两种量级：时钟偏差是分钟级
    // （乐观气泡客户端时钟 vs 服务端 ts 可差几分钟，此时 seq 才是
    // 会话真序），重放旧消息是小时级（旧 ts + 新 seq）。阈值取
    // 30 分钟：分钟级偏差 seq 优先不乱序，小时级重放 ts 优先
    // 回原位不沉底。一边没 ts 用 seq；都没有保持稳定原序。
    if (a.ts && b.ts && Math.abs(a.ts - b.ts) > TS_SEQ_OVERRIDE_MS)
      return a.ts - b.ts;
    const crossSisterStage = (a.stage || b.stage) && !sameSpeaker(a, b) &&
      isAssistant(a) && isAssistant(b);
    if (!crossSisterStage && Number.isFinite(a.seq) && Number.isFinite(b.seq) && a.seq !== b.seq)
      return a.seq - b.seq;
    if (a.ts && b.ts && a.ts !== b.ts) return a.ts - b.ts;
    return 0;
  }
  // Effective ts for ordering only (never written back): no-ts messages
  // anchor to the previous ts (or the next one at the head) so they stay
  // near their original slot instead of sinking; same-turn assistant
  // bubbles clamp to >= the user question's ts and stage bubbles clamp
  // monotonic by rank, so a flipped ts cannot drag a reply/stage across
  // neighbouring rounds either (pairwise causalOrder alone could cycle
  // against a third message between the two timestamps).
  function effectiveTsList(list) {
    const items = (list || []).map((m, i) => ({ m, i, ts: m.ts || null }));
    let anchor = null;
    for (const it of items) { if (it.ts) anchor = it.ts; else it.ts = anchor; }
    anchor = null;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].m.ts) anchor = items[i].m.ts;
      else if (!items[i].ts) items[i].ts = anchor;
    }
    const byTurn = new Map();
    for (const it of items) for (const k of turnKeysOf(it.m)) {
      if (!byTurn.has(k)) byTurn.set(k, []);
      byTurn.get(k).push(it);
    }
    for (const group of byTurn.values()) {
      const userTs = group.filter(it => isUserMsg(it.m) && it.ts)
        .reduce((acc, it) => acc == null ? it.ts : Math.min(acc, it.ts), null);
      if (userTs != null)
        for (const it of group)
          if (!isUserMsg(it.m) && it.ts && it.ts < userTs) it.ts = userTs;
      let floor = null;
      for (const it of [...group]
          .filter(x => STAGE_RANK[x.m.stage] !== undefined)
          .sort((x, y) => STAGE_RANK[x.m.stage] - STAGE_RANK[y.m.stage])) {
        if (floor != null && it.ts && it.ts < floor) it.ts = floor;
        if (it.ts) floor = floor == null ? it.ts : Math.max(floor, it.ts);
      }
    }
    return items;
  }
  function sortMessages(list) {
    return effectiveTsList(list).sort((x, y) =>
      compareOrder({ ...x.m, ts: x.ts }, { ...y.m, ts: y.ts }) || x.i - y.i)
      .map(x => x.m);
  }
  // Incremental merge: keyed messages replace in place (adopting the
  // server id/seq onto the optimistic bubble), exact-text server copies
  // of an optimistic bubble merge instead of appending, and a server
  // user entry that wraps the optimistic text (relay/context prefix)
  // adopts it keeping the short text the user actually typed.
  function mergeMessages(existing, incoming) {
    const out = (existing || []).map(m => ({ ...m, media: dedupeMedia(m.media || []) }));
    const incomingList = incoming || [];
    const placed = new Map(); // incomingIdx -> out entry (neighbour anchor)
    for (let incomingIdx = 0; incomingIdx < incomingList.length; incomingIdx++) {
      const raw = incomingList[incomingIdx];
      const m = cleanMessage(raw); if (!m) continue;
      // Transcript echo entry folds into its voice bar even though her
      // reply sits between and id/seq differ — never a second bubble.
      if (isVoiceTranscriptEcho(m)) {
        const vi = voiceEchoTarget(out, m);
        if (vi >= 0) { out[vi] = foldVoiceEcho(out[vi], m); continue; }
        m.text = m.text.replace(ATTACHMENT_BOILERPLATE, '').trim();
        if (!m.text) continue;
      }
      // Duplicate voice bar: history copy of the optimistic upload may
      // carry a renamed file (no shared media key). One optimistic
      // (clientMsgId, no server seq yet) + one server copy, close in
      // time, both voice-only -> same bar. An already-sequenced bar
      // never absorbs a different seq, so two real voices survive.
      if (isUserMsg(m) && !m.text && hasAudioMedia(m) && Number.isFinite(m.seq)) {
        const vi = out.findIndex(x => isUserMsg(x) && !x.text && hasAudioMedia(x) &&
          x.clientMsgId && !Number.isFinite(x.seq) &&
          (!x.ts || !m.ts || Math.abs(x.ts - m.ts) <= 10 * 60e3));
        if (vi >= 0) { out[vi] = foldVoiceEcho(out[vi], m); continue; }
      }
      if (isUserMsg(m) && !m.text && hasAudioMedia(m)) {
        const vi = out.findIndex(x => isDuplicateVoiceBar(x, m));
        if (vi >= 0) { out[vi] = foldVoiceEcho(out[vi], m); continue; }
      }
      let idx = out.findIndex(x => sameMessage(x, m));
      if (idx < 0) // late reply replaces the timeout placeholder in place
        idx = out.findIndex((x, i) => pendingSupersededBy(x, m, maxSeqOf(out.slice(0, i))));
      if (idx < 0 && m.text) {
        for (let i = out.length - 1; i >= 0; i--) {
          const x = out[i];
          if (!sameSpeaker(x, m) || !x.text) continue;
          // Replay copy with a fresh id/seq folds despite the id
          // contradiction — checked before the strong-id guard.
          if (isReplayCopy(x, m, out.slice(i + 1)) || isTruncatedCopy(x, m) || isPrefixCopy(x, m) || isMediaReplayCopy(x, m, out.slice(i + 1))) { idx = i; break; }
          if (strongContradiction(x, m)) continue;
          if (isTextCopy(x, m)) { idx = i; break; }
          if (x.text === m.text && (x.clientMsgId || x.turnId || !messageKey(x)) &&
              !(x.ts && m.ts && Math.abs(x.ts - m.ts) > 2 * 3600e3)) { idx = i; break; }
          if (m.role === 'user' && x.clientMsgId && m.text.length > x.text.length &&
              m.text.includes(x.text)) { idx = i; break; }
        }
      }
      if (idx >= 0) { out[idx] = mergeTwo(out[idx], m); placed.set(incomingIdx, out[idx]); }
      else {
        const prev = out[out.length - 1];
        if (prev && sameSpeaker(prev, m) && prev.text && prev.text === m.text &&
            !messageKey(m) && !(m.media || []).length) continue;
        // Insert at chronological position: an old message syncing back
        // (overlap window / cache gap) belongs in its original slot,
        // not appended below the user's newest message.
        let pos = out.length;
        if (m.ts || Number.isFinite(m.seq)) {
          // Compare against anchored effective ts: a no-ts old bubble
          // already in `out` must not block insertion at its real slot
          // (raw compareOrder saw ts=null and stopped the scan early).
          const eff = effectiveTsList(out);
          while (pos > 0 &&
              compareOrder({ ...out[pos - 1], ts: eff[pos - 1].ts }, m) > 0) pos--;
        } else {
          // No ts, no seq: appending sinks it below the newest message
          // (sortMessages then anchors it to the newest ts). Anchor to
          // its incoming neighbours instead: the history payload is in
          // chronological order, so sit right after the nearest earlier
          // neighbour already in `out`, else right before the nearest
          // later one. Only a neighbour-less orphan appends.
          const neighbourAt = j => {
            // Just-placed neighbour first: consecutive no-ts/no-seq
            // messages chain in payload order instead of reversing.
            if (placed.has(j)) {
              const at = out.indexOf(placed.get(j));
              if (at >= 0) return at;
            }
            const n = cleanMessage(incomingList[j]); if (!n) return -1;
            // Media keys excluded: a shared image must not anchor here.
            const keys = identityKeys(n).filter(k => !k.startsWith('m:'));
            return out.findIndex(x => sameMessage(x, n) ||
              (keys.length && identityKeys(x).some(k => keys.includes(k))));
          };
          pos = -1;
          for (let j = incomingIdx - 1; j >= 0 && pos < 0; j--) {
            const at = neighbourAt(j);
            if (at >= 0) pos = at + 1;
          }
          for (let j = incomingIdx + 1; j < incomingList.length && pos < 0; j++) {
            const at = neighbourAt(j);
            if (at >= 0) pos = at;
          }
          if (pos < 0) pos = out.length;
        }
        out.splice(pos, 0, m);
        placed.set(incomingIdx, m);
      }
    }
    return dedupeMessages(out).slice(-MAX_MESSAGES);
  }
  // Sync cursor: highest seq seen + rendered keys. History sync asks the
  // server only for seq > cursor and skips anything already rendered,
  // so send-triggered sync never replays old history as new bubbles.
  function historyCursor(messages) {
    let maxSeq = null; const keys = [];
    for (const m of messages || []) {
      if (Number.isFinite(m.seq)) maxSeq = maxSeq == null ? m.seq : Math.max(maxSeq, m.seq);
      keys.push(...identityKeys(m));
    }
    return { maxSeq, keys };
  }
  function messagesAfter(messages, cursor) {
    if (!cursor) return [...(messages || [])];
    const seen = new Set(cursor.keys || []);
    return (messages || []).filter(m => {
      // A history copy of a live/cache bubble (same media/id) is not new,
      // even though its seq is past the cursor.
      if (identityKeys(m).some(k => seen.has(k))) return false;
      if (Number.isFinite(m.seq) && cursor.maxSeq != null) return m.seq > cursor.maxSeq;
      return true;
    });
  }
  // Dedupe by client_msg_id/message id anywhere, and collapse an exact
  // consecutive repeat (optimistic bubble + synced copy of the same send).
  // Non-consecutive identical texts are kept (user may legitimately repeat).
  function dedupePass(list) {
    const out = [];
    for (const raw of list || []) {
      if (!raw) continue;
      const m = { ...raw, media: dedupeMedia(raw.media || []) };
      if (!m.media.length) delete m.media;
      // Empty assistant bubble echoing 老公's own attachment (shown-item
      // misattributed to the sister): never render/store it. A real
      // media-only reply carries media he didn't just send.
      if (isAssistant(m) && !m.pendingReply && !identityText(m.text)) {
        const keys = (m.media || []).flatMap(mediaKeys);
        if (!keys.length) continue;
        const userKeys = new Set(out.filter(x => x.role === 'user' || x.who === 'me')
          .flatMap(x => (x.media || []).flatMap(mediaKeys)));
        if (keys.every(k => userKeys.has(k))) continue;
      }
      // Persisted voice echo heals on load: transcript entry folds
      // into its earlier voice bar; a voice bar carrying its own
      // transcript text sheds the text.
      if (isUserMsg(m) && hasAudioMedia(m) && ATTACHMENT_BOILERPLATE.test(m.text || ''))
        m.text = '';
      if (isVoiceTranscriptEcho(m)) {
        const vi = voiceEchoTarget(out, m);
        if (vi >= 0) { out[vi] = foldVoiceEcho(out[vi], m); continue; }
        m.text = m.text.replace(ATTACHMENT_BOILERPLATE, '').trim();
        if (!m.text) continue;
      }
      if (isUserMsg(m) && !m.text && hasAudioMedia(m)) {
        const vi = out.findIndex(x => isDuplicateVoiceBar(x, m));
        if (vi >= 0) { out[vi] = foldVoiceEcho(out[vi], m); continue; }
      }
      let idx = out.findIndex(x => sameMessage(x, m));
      if (idx < 0) idx = out.findIndex((x, i) => isReplayCopy(x, m, out.slice(i + 1)) || isTruncatedCopy(x, m) || isMediaReplayCopy(x, m, out.slice(i + 1)));
      if (idx < 0) idx = out.findIndex(x => isTextCopy(x, m));
      if (idx < 0) idx = out.findIndex(x => isPrefixCopy(x, m));
      if (idx >= 0) { out[idx] = mergeTwo(out[idx], m); continue; }
      const prev = out[out.length - 1];
      if (prev && prev.role === m.role && (prev.who || '') === (m.who || '') &&
          prev.text && prev.text === m.text && !messageKey(m) && !(m.media || []).length) continue;
      out.push(m);
    }
    // Safety net for persisted lists: a placeholder with a real reply
    // after it (same sister) is stale — drop it, keep the replies.
    const kept = out.filter((m, i) => !m.pendingReply ||
      !out.slice(i + 1).some(x => pendingSupersededBy(m, x, maxSeqOf(out.slice(0, i)))));
    return sortMessages(kept); // heal lists persisted in wrong order
  }
  // One reply, many history segments: upstream stores a message_break
  // reply as separate chat_events (text segment / shown image / text
  // segment), so 私聊一条回复发成三条气泡 on history reload while the
  // live accumulator had shown ONE bubble （老公 23:14 小凛截图）.
  // Consecutive assistant segments with no user message between, no
  // group stage, no turn conflict and close timestamps are one turn:
  // merge text in order + media into a single bubble. Group stage
  // bubbles (plan/work/review/summary) and far-apart proactive
  // messages (>20min, heartbeat is >=90min) never merge.
  const SEGMENT_WINDOW_MS = 20 * 60e3;
  function canCoalesce(a, b) {
    if (!a || !b || !isAssistant(a) || !isAssistant(b) || !sameSpeaker(a, b)) return false;
    if (a.pendingReply || b.pendingReply) return false;
    if (a.stage || b.stage) return false;
    if (a.turnId && b.turnId && a.turnId !== b.turnId) return false;
    if (a.clientMsgId && b.clientMsgId && a.clientMsgId !== b.clientMsgId) return false;
    // Verbatim repeat with its own identity is a legit second bubble
    // (or a replay dedupePass already folded) — never a segment.
    const ta = identityText(a.text), tb = identityText(b.text);
    if (ta && ta === tb) return false;
    if (ta.length > 10000 || tb.length > 10000) return false; // huge bubbles are whole replies, not segments
    if (a.ts && b.ts) return Math.abs(a.ts - b.ts) <= SEGMENT_WINDOW_MS;
    // No timestamps: only a media-only shown-item segment joins its
    // neighbouring text bubble; two text bubbles stay separate.
    return !identityText(a.text) || !identityText(b.text);
  }
  function coalesceAssistantSegments(list) {
    // Group consecutive candidate segments, then merge a group only
    // when it really is one turn split apart: a media segment inside
    // (text/image/text) or a seconds-level burst (message_break).
    // Two complete replies a minute apart stay two bubbles.
    const groups = [];
    for (const raw of list || []) {
      const m = { ...raw, media: dedupeMedia(raw.media || []) };
      const prevGroup = groups[groups.length - 1];
      const prev = prevGroup && prevGroup[prevGroup.length - 1];
      if (prev && canCoalesce(prev, m)) prevGroup.push(m);
      else groups.push([m]);
    }
    const out = [];
    for (const group of groups) {
      const burst = group.every((m, i) => i === 0 ||
        (m.ts && group[i - 1].ts && Math.abs(m.ts - group[i - 1].ts) <= 15000));
      const hasMedia = group.some(m => (m.media || []).length);
      if (group.length < 2 || (!hasMedia && !burst)) {
        for (const m of group) { if (!m.media.length) delete m.media; out.push(m); }
        continue;
      }
      let acc = group[0];
      for (const m of group.slice(1)) {
        const pa = identityText(acc.text), pb = identityText(m.text);
        const sharedMedia = (acc.media || []).flatMap(mediaKeys)
          .some(k => (m.media || []).flatMap(mediaKeys).includes(k));
        const text = sharedMedia && Math.min(pa.length, pb.length) <= 40
          ? (pa.length >= pb.length ? acc.text : m.text)
          : !pb || pa.includes(pb) ? acc.text
          : !pa || pb.includes(pa) ? m.text
          : acc.text.replace(/\s+$/, '') + '\n\n' + m.text.replace(/^\s+/, '');
        acc = { ...acc, text,
          media: dedupeMedia([...(acc.media || []), ...(m.media || [])]),
          id: m.id || acc.id,
          seq: Number.isFinite(acc.seq) && Number.isFinite(m.seq)
            ? Math.max(acc.seq, m.seq) : (Number.isFinite(m.seq) ? m.seq : acc.seq),
          ts: acc.ts && m.ts ? Math.min(acc.ts, m.ts) : (acc.ts || m.ts),
          turnId: acc.turnId || m.turnId,
          clientMsgId: acc.clientMsgId || m.clientMsgId,
          who: acc.who || m.who,
          options: m.options?.length ? m.options : acc.options };
      }
      if (!acc.media.length) delete acc.media;
      out.push(acc);
    }
    return out;
  }
  function dedupeMessages(list) {
    // Segments coalesce first, then a second pass folds the merged
    // bubble with the live full-text copy (fingerprint/text identity).
    return dedupePass(coalesceAssistantSegments(dedupePass(list)));
  }
  // Group bubbles only ever got live SSE media; an image that exists
  // solely as a history entry (shown-item after the text bubble) never
  // rendered and never healed on reopen. Merge history media back into
  // the matching group bubble: same sister, caption text equal/contained
  // (or sameMessage), latest match that lacks the image wins, dedupe
  // keeps exactly one copy. Returns {messages, changed:[indices]}.
  function healGroupMediaMessages(group, who, history) {
    const out = (group || []).map(m => ({ ...m, media: dedupeMedia(m.media || []) }));
    const changed = [];
    // A short prefix or a timeout cannot identify its own history entry.
    // Anchor it to a unique same-prompt send in this session and time window.
    const prompts = new Map(out.filter(m => m.who === 'me' && m.clientMsgId && m.ts)
      .map(m => [m.clientMsgId, m]));
    let anchored = -1;
    for (const raw of history || []) {
      if (raw.role === 'user') {
        anchored = -1;
        const prompt = cleanMessage(raw);
        if (!prompt?.ts || !prompt.text) continue;
        const matches = out.filter(g => {
          const sent = prompts.get(g.turnId);
          return g.who === who && !g.stage && !g.replaced && sent?.text === prompt.text &&
            prompt.ts >= sent.ts - 5000 && prompt.ts <= g.ts + 5000;
        });
        if (matches.length === 1) anchored = out.indexOf(matches[0]);
        continue;
      }
      const h = cleanMessage(raw);
      if (!h || h.role === 'user' || (!(h.media || []).length && !identityText(h.text))) continue;
      const ht = identityText(h.text);
      const hKeys = (h.media || []).flatMap(mediaKeys);
      let best = -1, bestScore = -1;
      for (let i = 0; i < out.length; i++) {
        const g = out[i];
        if (g.who !== who) continue;
        if (i === anchored && (g.pendingReply || !ht || ht.startsWith(identityText(g.text)))) {
          best = i;
          bestScore = 150;
          break;
        }
        if (g.pendingReply) continue;
        if (strongContradiction(g, { ...h, who })) continue;
        const gt = identityText(g.text);
        let score = -1;
        if (ht && gt) {
          // Caption must actually identify THIS bubble: exact, or a
          // substantial prefix/suffix/contained chunk. A short caption
          // contained in a long unrelated reply used to贴错气泡.
          if (gt === ht) score = 100;
          else if (gt.length >= 20 && ht.startsWith(gt)) score = 90; // half-sentence -> full版
          else if (ht.length >= 8 && (gt.startsWith(ht) || gt.endsWith(ht))) score = 80;
          else if (ht.length >= 12 && gt.includes(ht) && ht.length / gt.length >= 0.35) score = 60;
          else if (gt.length >= 12 && ht.includes(gt) && gt.length / ht.length >= 0.35) score = 55;
        } else if (!ht && !gt) {
          score = 40; // pure-image history -> pure-image/empty group bubble
        } else if (ht && !gt) {
          score = 30; // captioned image -> empty group bubble awaiting media
        }
        if (score < 0) continue;
        // Already carrying this exact media: prefer it (dedupe no-op)
        // over attaching a second copy to a neighbouring bubble.
        const gKeys = (g.media || []).flatMap(mediaKeys);
        if (hKeys.some(k => gKeys.includes(k))) score += 50;
        if (g.ts && h.ts) {
          const dt = Math.abs(g.ts - h.ts);
          if (dt > 2 * 3600e3 && score < 80) continue; // far apart: not same reply
          score += Math.max(0, 20 - dt / 60000); // nearer in time wins ties
        }
        if (score >= bestScore) { bestScore = score; best = i; } // latest wins ties
      }
      if (best < 0) continue;
      const before = out[best].media.length;
      const gt0 = identityText(out[best].text); const textBefore = out[best].text;
      // Heal TEXT as well as media: a truncated/half-sentence live
      // bubble whose full version exists in history is completed in
      // place on reopen (prefix match or high-confidence heal match).
      const healText = ht && ht.length > gt0.length &&
        (!gt0 || ht.includes(gt0) || bestScore >= 80) ? h.text : out[best].text;
      out[best] = { ...out[best], text: healText,
        media: dedupeMedia([...out[best].media, ...(h.media || [])]),
        id: out[best].id || h.id,
        seq: Number.isFinite(out[best].seq) ? out[best].seq : h.seq };
      if (out[best].pendingReply) {
        delete out[best].pendingReply;
        if (!changed.includes(best)) changed.push(best);
      }
      if ((out[best].media.length > before || healText !== textBefore) && !changed.includes(best)) changed.push(best);
    }
    for (const m of out) if (!m.media.length) delete m.media;
    return { messages: out, changed };
  }
  function cleanMessages(list) {
    if (!Array.isArray(list)) return [];
    return dedupeMessages(list.map(cleanMessage).filter(Boolean)).slice(-MAX_MESSAGES);
  }
  // Incremental-render DOM reorder: move ONLY misplaced bubble nodes,
  // with no length condition (an old bubble syncing back below newer
  // ones returns to its slot even when counts differ). Nodes already
  // in correct relative order (longest increasing subsequence of their
  // current positions) stay untouched — no whole-column re-append
  // (flash / media restart / selection loss), no extra bubbles: nodes
  // in the box but not in `desired` (e.g. a live typing bubble) are
  // left exactly where they are. Returns the moved nodes.
  function reorderDomWraps(box, desiredWraps) {
    const desired = [...new Set(desiredWraps || [])];
    const current = [...box.querySelectorAll('.msg')];
    const posInCurrent = new Map(current.map((w, i) => [w, i]));
    const seq = desired.map(w => posInCurrent.get(w) ?? -1);
    const tails = [], prevIdx = new Array(seq.length).fill(-1);
    for (let i = 0; i < seq.length; i++) {
      if (seq[i] < 0) continue; // not in DOM yet: never kept
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (seq[tails[mid]] < seq[i]) lo = mid + 1; else hi = mid;
      }
      if (lo > 0) prevIdx[i] = tails[lo - 1];
      tails[lo] = i;
    }
    const kept = new Set();
    for (let i = tails[tails.length - 1]; i !== undefined && i >= 0; i = prevIdx[i])
      kept.add(desired[i]);
    const moved = [];
    let anchor = null; // next desired node, already in place
    for (let i = desired.length - 1; i >= 0; i--) {
      const w = desired[i];
      if (!kept.has(w)) { box.insertBefore(w, anchor); moved.push(w); }
      anchor = w;
    }
    return moved;
  }
  function signature(messages) {
    // Cheap change detection: length + last messages' text lengths/tails.
    const list = messages || [];
    // All messages, not just last 3: an older half-sentence healed to
    // full版 must change the signature or the screen never re-renders.
    // Order is part of the signature: index + who/stage/ts/seq are in
    // every entry, so a pure reorder (same set, new order — e.g. an old
    // bubble healed back to its slot, or two same-text bubbles swapping
    // speakers) changes the signature and triggers the re-render.
    const tail = list.map((m, i) => i + ':' + (m.who || m.role || '') + ':' +
      (m.stage || '') + ':' + (m.id || '') + ':' + (m.clientMsgId || '') + ':' +
      (m.turnId || '') + ':' + (Number.isFinite(m.seq) ? m.seq : '') + ':' +
      (m.ts || '') + ':' + (m.pendingReply ? 'P' : '') + (m.text || '').length +
      ':' + hashStr(m.text || '') + ':' +
      ((m.media || []).map(x => mediaKey(x) || x.kind).join(','))).join('|');
    return list.length + '#' + hashStr(tail);
  }

  // Read cursor: upstream unread_count never clears when a session is
  // read inside 小筑 (no mark-read API), so badges stuck forever. We
  // persist a local baseline (server unread + updatedAt at open time)
  // and only surface growth beyond it. Server count dropping below the
  // baseline means it was read/reset elsewhere, so the current count
  // is genuinely new; equal means nothing new (e.g. own send bumped
  // updatedAt).
  function displayUnread(session, cursor) {
    const n = Number(session?.unread) || 0;
    if (!n) return 0;
    if (!cursor) return n;
    const upd = Number(session.updatedAt) || 0;
    const curUpd = Number(cursor.updatedAt) || 0;
    if (upd && curUpd && upd <= curUpd) return 0;
    const base = Number(cursor.unread) || 0;
    if (n > base) return n - base;
    if (n < base) return upd && curUpd && upd > curUpd ? n : 0;
    return 0;
  }
  // Only genuinely new assistant messages count as unread: own sends
  // and hidden shared-memory/skill injections never do.
  function countNewAssistant(messages) {
    let n = 0;
    for (const raw of messages || []) {
      const m = cleanMessage(raw);
      if (m && m.role === 'assistant' && !m.pendingReply && (m.text || m.media)) n++;
    }
    return n;
  }
  function createCache(storage) {
    let data = empty();
    try {
      const raw = storage && storage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === VERSION) data = { ...empty(), ...parsed };
      }
    } catch { data = empty(); }

    const byteLen = str => typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(str).length
      : unescape(encodeURIComponent(str)).length;
    function prune() {
      // Cap histories count (oldest first), then total UTF-8 bytes
      // (Chinese text is 3 bytes/char: char length under-counted and
      // blew the localStorage quota).
      const entries = Object.entries(data.histories)
        .sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
      data.histories = Object.fromEntries(entries.slice(0, MAX_HISTORIES));
      let json = JSON.stringify(data);
      let guard = 0;
      while (byteLen(json) > MAX_BYTES && guard++ < 1000) {
        const keys = Object.keys(data.histories)
          .sort((a, b) => (data.histories[a].t || 0) - (data.histories[b].t || 0));
        if (keys.length > 1) { delete data.histories[keys[0]]; }
        else if (data.group.length > 20) { data.group = data.group.slice(-20); }
        else if (keys.length && data.histories[keys[0]].messages.length > 20) {
          const h = data.histories[keys[0]];
          h.messages = h.messages.slice(-20);
        } else if (data.group.length > 1) { data.group = data.group.slice(1); }
        else if (keys.length && data.histories[keys[0]].messages.length > 1) {
          data.histories[keys[0]].messages =
            data.histories[keys[0]].messages.slice(1);
        } else {
          // One oversized message left: truncate its text (marked)
          // rather than failing every save from now on.
          const lists = [data.group,
            ...Object.values(data.histories).map(h => h.messages)];
          let cut = false;
          for (const list of lists) for (const m of list) {
            if ((m.text || '').length > 1000) {
              m.text = m.text.slice(0, Math.floor(m.text.length / 2)) +
                '\n…（缓存空间不足，此条已截断，完整版在原对话里）';
              cut = true;
            }
            if (m.media) { // data: payloads are the usual hog
              const before = m.media.length;
              m.media = m.media.filter(x => x.source?.type !== 'data');
              if (!m.media.length) delete m.media;
              if (m.media?.length !== before) cut = true;
            }
          }
          if (!cut) break;
        }
        json = JSON.stringify(data);
      }
      return json;
    }
    function save() {
      if (!storage) return false;
      try { storage.setItem(KEY, prune()); return true; }
      catch {
        // Quota: drop half the histories and retry once; never throw to UI.
        try {
          const keys = Object.keys(data.histories)
            .sort((a, b) => (data.histories[a].t || 0) - (data.histories[b].t || 0));
          keys.slice(0, Math.ceil(keys.length / 2)).forEach(k => delete data.histories[k]);
          storage.setItem(KEY, prune());
          return true;
        } catch { return false; }
      }
    }

    return {
      getSessions(id) {
        const s = data.sessions[id];
        return s && Array.isArray(s.list) ? s.list : null;
      },
      setSessions(id, list) {
        if (!Array.isArray(list)) return;
        data.sessions[id] = { t: Date.now(),
          list: list.slice(0, MAX_SESSIONS_PER_SISTER)
            .map(s => ({ id: s.id, title: String(s.title || '对话').slice(0, 200),
              updatedAt: s.updatedAt || null, isPrimary: !!s.isPrimary,
              isThread: !!s.isThread, pinned: !!s.pinned, archived: !!s.archived,
              unread: Number(s.unread) || 0 })) };
        save();
      },
      getHistory(id, sessionId) {
        const h = data.histories[id + ':' + sessionId];
        return h && Array.isArray(h.messages) ? cleanMessages(h.messages) : null; // strips old hidden-context blocks
      },
      setHistory(id, sessionId, messages) {
        if (!sessionId) return;
        data.histories[id + ':' + sessionId] =
          { t: Date.now(), messages: cleanMessages(messages) };
        save();
      },
      appendHistory(id, sessionId, messages) {
        if (!sessionId) return;
        const prev = this.getHistory(id, sessionId) || [];
        this.setHistory(id, sessionId, mergeMessages(prev, messages));
      },
      getGroup() { return Array.isArray(data.group) ? cleanMessages(data.group) : []; },
      setGroup(messages) { data.group = cleanMessages(messages); save(); },
      appendGroup(messages) { this.setGroup(mergeMessages(this.getGroup(), messages)); },
      getCurrent() { return data.current || {}; },
      setCurrent(id, sessionId) {
        if (sessionId) data.current[id] = sessionId; else delete data.current[id];
        save();
      },
      getReadCursor(id, sessionId) {
        return (data.read && data.read[id + ':' + sessionId]) || null;
      },
      markRead(id, sessionId, session, seq) {
        if (!id || !sessionId) return;
        data.read = data.read || {};
        data.read[id + ':' + sessionId] = {
          unread: Number(session?.unread) || 0,
          updatedAt: session?.updatedAt || null,
          seq: Number.isFinite(seq) ? seq : null,
          at: Date.now(),
        };
        save();
      },
      getView() { return data.view; },
      setView(v) { data.view = v; save(); },
      applyClears(markers = {}) {
        const seen = data.cleared ||= {};
        let changed = false;
        for (const [key, at] of Object.entries(markers)) {
          if (!(at > (seen[key] || 0))) continue;
          changed = true;
          seen[key] = at;
          if (key === 'group' || key === 'all') data.group = [];
          if (key === 'all') {
            data.histories = {}; data.read = {}; data.sessions = {};
          } else if (key !== 'group') {
            delete data.histories[key];
            delete data.read?.[key];
          }
        }
        if (changed) save();
        return changed;
      },
      clearAll() { data = empty(); save(); },
      clearAccount(id) {
        delete data.sessions[id]; delete data.current[id];
        for (const k of Object.keys(data.histories))
          if (k.startsWith(id + ':')) delete data.histories[k];
        save();
      },
      signature,
      _data: () => data,
    };
  }

  return { createCache, cleanMessages, dedupeMessages, coalesceAssistantSegments, mergeMessages, sortMessages, compareOrder, TS_SEQ_OVERRIDE_MS, reorderDomWraps, pendingSupersededBy, healGroupMediaMessages, historyCursor, messagesAfter, messageKey, identityKeys, sameMessage, isTextCopy, isPrefixCopy, contentFingerprint, isReplayCopy, isMediaReplayCopy, isDuplicateVoiceBar, isVoiceTranscriptEcho, mediaKey, mediaKeys, dedupeMedia, signature, displayUnread, countNewAssistant, KEY, VERSION,
    MAX_BYTES, MAX_HISTORIES, MAX_MESSAGES };
});
