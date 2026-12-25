// Client-side chat cache (localStorage) so switching sisters renders instantly
// instead of blanking while history reloads. UMD for browser + tests.
// One versioned blob; caps entries/size and prunes oldest histories first.
// Never stores cookies/secrets — only session titles and message text/media refs.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SistersCache = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KEY = 'sisters-cache-v1';
  const VERSION = 1;
  const MAX_BYTES = 3_500_000;      // stay well under the ~5MB localStorage quota
  const MAX_SESSIONS_PER_SISTER = 60;
  const MAX_HISTORIES = 15;         // session histories kept across all sisters
  const MAX_MESSAGES = 200;         // per history / group
  const MAX_TEXT = 30_000;          // chars per message

  function empty() {
    return { v: VERSION, sessions: {}, histories: {}, group: [], current: {}, view: null };
  }
  // Drop media that can't survive a reload (blob:/data: URLs) or is huge.
  function cleanMedia(media) {
    if (!Array.isArray(media)) return undefined;
    const kept = media.filter(m => m && m.source &&
      (m.source.type === 'daemon' || m.source.type === 'url'))
      .map(m => ({ kind: m.kind, mime: m.mime, name: m.name, size: m.size,
        source: m.source, fallbackUrl: m.fallbackUrl }));
    return kept.length ? kept : undefined;
  }
  function cleanMessage(m) {
    if (!m || typeof m !== 'object') return null;
    const text = typeof m.text === 'string' ? m.text.slice(0, MAX_TEXT) : '';
    const media = cleanMedia(m.media);
    if (!text && !media) return null;
    const out = { role: m.role === 'user' || m.who === 'me' ? 'user' : 'assistant', text };
    if (m.who) out.who = m.who;
    if (m.ts) out.ts = m.ts;
    if (media) out.media = media;
    return out;
  }
  function cleanMessages(list) {
    if (!Array.isArray(list)) return [];
    return list.map(cleanMessage).filter(Boolean).slice(-MAX_MESSAGES);
  }
  function signature(messages) {
    // Cheap change detection: length + last messages' text lengths/tails.
    const list = messages || [];
    const tail = list.slice(-3).map(m => (m.text || '').length + ':' + (m.text || '').slice(-40)).join('|');
    return list.length + '#' + tail;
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

    function prune() {
      // Cap histories count (oldest first), then total size.
      const entries = Object.entries(data.histories)
        .sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
      data.histories = Object.fromEntries(entries.slice(0, MAX_HISTORIES));
      let json = JSON.stringify(data);
      while (json.length > MAX_BYTES) {
        const keys = Object.keys(data.histories)
          .sort((a, b) => (data.histories[a].t || 0) - (data.histories[b].t || 0));
        if (keys.length) { delete data.histories[keys[0]]; }
        else if (data.group.length > 20) { data.group = data.group.slice(-20); }
        else break;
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
            .map(s => ({ id: s.id, title: String(s.title || '对话').slice(0, 200) })) };
        save();
      },
      getHistory(id, sessionId) {
        const h = data.histories[id + ':' + sessionId];
        return h && Array.isArray(h.messages) ? h.messages : null;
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
        this.setHistory(id, sessionId, [...prev, ...cleanMessages(messages)]);
      },
      getGroup() { return Array.isArray(data.group) ? data.group : []; },
      setGroup(messages) { data.group = cleanMessages(messages); save(); },
      appendGroup(messages) { this.setGroup([...this.getGroup(), ...cleanMessages(messages)]); },
      getCurrent() { return data.current || {}; },
      setCurrent(id, sessionId) {
        if (sessionId) data.current[id] = sessionId; else delete data.current[id];
        save();
      },
      getView() { return data.view; },
      setView(v) { data.view = v; save(); },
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

  return { createCache, cleanMessages, signature, KEY, VERSION,
    MAX_BYTES, MAX_HISTORIES, MAX_MESSAGES };
});
