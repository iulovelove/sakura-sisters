// @mention routing for group chat. UMD for browser + server + tests.
// Typing @Takagi / @墨璃 / @小凛 / @凌霜 / @溟月 routes only to her;
// @所有人 (or no mention) means everyone.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SistersMention = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const SISTERS = [
    { id: 'takagi', name: 'Takagi', aliases: ['takagi', '高木'] },
    { id: 'moli', name: '墨璃', aliases: ['墨璃', 'moli'] },
    { id: 'xiaolin', name: '小凛', aliases: ['小凛', 'xiaolin', '凛'] },
    { id: 'lingshuang', name: '凌霜', aliases: ['凌霜', 'lingshuang', 'codex', '前辈', '凌'] },
    { id: 'mingyue', name: '溟月', aliases: ['溟月', 'mingyue', 'deepseek', '鲸鱼娘', '鲸鱼', '溟'] },
  ];
  const ALL_ALIASES = ['所有人', '大家', 'all', 'everyone'];
  // A mention is @alias not glued to a preceding word char (so emails and
  // code like a@takagi don't count), optionally followed by space/punct.
  const MENTION_RE = /(^|[\s，。！？、；：,.!?;:\n])@([A-Za-z]+|[一-鿿]{1,4})/g;

  function aliasToId(token) {
    const t = String(token || '').toLowerCase();
    if (ALL_ALIASES.includes(t)) return 'all';
    for (const s of SISTERS) if (s.aliases.includes(t)) return s.id;
    // English alias glued to following letters (@TakagiX / @moliabc):
    // longest sister-alias prefix still routes, like Chinese @墨璃你好.
    if (/^[a-z]+$/.test(t)) {
      let best = null;
      for (const s of SISTERS) for (const a of s.aliases)
        if (/^[a-z]{4,}$/.test(a) && t.startsWith(a) &&
            (!best || a.length > best.alias.length)) best = { id: s.id, alias: a };
      if (best) return best.id;
    }
    return null;
  }

  // parseMentions(text) -> { targets: [ids in sister order] | null, all, mentioned: [names] }
  // targets null = no routing restriction (everyone). Explicit @所有人 also
  // yields targets null but all=true so UI can say so.
  function parseMentions(text) {
    const found = new Set();
    let all = false;
    // Quoted lines (> @Takagi …) are references, not routing instructions.
    const src = String(text || '').split('\n')
      .filter(l => !/^\s*>/.test(l)).join('\n');
    for (const m of src.matchAll(MENTION_RE)) {
      // Chinese tokens may run into following words (@墨璃你好): try longest
      // alias prefix first so the mention still routes.
      let id = aliasToId(m[2]);
      if (!id && /[一-鿿]/.test(m[2])) {
        for (let len = Math.min(3, m[2].length); len >= 1 && !id; len--)
          id = aliasToId(m[2].slice(0, len));
      }
      if (id === 'all') all = true;
      else if (id) found.add(id);
    }
    if (all || !found.size)
      return { targets: null, all, mentioned: all ? ['所有人'] : [] };
    const targets = SISTERS.map(s => s.id).filter(id => found.has(id));
    return { targets, all: false,
      mentioned: targets.map(id => SISTERS.find(s => s.id === id).name) };
  }

  // Autocomplete: is the caret right after an unfinished @query?
  // Returns { query, start } (start = index of '@') or null.
  function mentionQuery(text, caret) {
    const src = String(text || '');
    const upto = src.slice(0, caret == null ? src.length : caret);
    const m = /(^|[\s，。！？、；：,.!?;:\n])@([A-Za-z]*|[一-鿿]{0,3})$/.exec(upto);
    if (!m) return null;
    return { query: m[2], start: upto.length - m[2].length - 1 };
  }

  // Candidates for the popup given a query ('' = show everyone).
  function mentionCandidates(query) {
    const q = String(query || '').toLowerCase();
    const people = SISTERS.map(s => ({ id: s.id, name: s.name, insert: '@' + s.name + ' ' }));
    people.push({ id: 'all', name: '所有人', insert: '@所有人 ' });
    if (!q) return people;
    return people.filter(p => p.name.toLowerCase().startsWith(q) ||
      (SISTERS.find(s => s.id === p.id)?.aliases || []).some(a => a.startsWith(q)) ||
      (p.id === 'all' && ALL_ALIASES.some(a => a.startsWith(q))));
  }

  // Server-side guard: keep only known sister ids, in canonical order.
  function sanitizeTargets(targets) {
    if (!Array.isArray(targets) || !targets.length) return null;
    const set = new Set(targets);
    const out = SISTERS.map(s => s.id).filter(id => set.has(id));
    return out.length ? out : null;
  }

  return { SISTERS, parseMentions, mentionQuery, mentionCandidates, sanitizeTargets };
});
