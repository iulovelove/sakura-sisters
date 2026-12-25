// Full-text search helpers over fetched histories (pure, testable).
const { stripHiddenContext } = require('../public/markdown');
function normalize(s) { return String(s || '').toLowerCase(); }

// Attachment-type buckets for search/favorites filtering.
// image=图片 audio=语音 file=文件（含视频/文档） text=纯文本（无附件）
const SEARCH_TYPES = ['all', 'image', 'audio', 'file', 'text'];
function mediaTypeOf(kind) {
  if (kind === 'image') return 'image';
  if (kind === 'audio') return 'audio';
  return 'file'; // video / document / file / unknown media
}
function messageMediaTypes(m) {
  const types = [...new Set(((m && m.media) || []).map(x => mediaTypeOf(x && x.kind)))];
  return types.length ? types : ['text'];
}
function matchesType(m, type) {
  if (!type || type === 'all') return true;
  return messageMediaTypes(m).includes(type);
}

// Find matches of query in messages; returns
// [{index, role, ts, snippet, mediaTypes}] newest first.
// Attachment file names are searchable too (a photo named 圣诞咖啡馆.png
// should be findable even with no caption).
function searchMessages(messages, query, { maxPerSession = 5, type = 'all' } = {}) {
  const q = normalize(query).trim();
  if (!q) return [];
  const out = [];
  (messages || []).forEach((m, index) => {
    if (!matchesType(m, type)) return;
    const text = stripHiddenContext(m.text || ''); // shared memory never searchable
    const names = ((m.media || []).map(x => x && x.name).filter(Boolean)).join(' ');
    const haystack = names ? `${text}\n${names}` : text;
    const at = normalize(haystack).indexOf(q);
    if (at < 0) return;
    const start = Math.max(0, at - 40);
    const end = Math.min(haystack.length, at + q.length + 60);
    out.push({ index, role: m.role, ts: m.ts || null,
      mediaTypes: messageMediaTypes(m),
      snippet: (start ? '…' : '') + haystack.slice(start, end).replace(/\s+/g, ' ') +
        (end < haystack.length ? '…' : '') });
  });
  return out.slice(-maxPerSession).reverse(); // newest first
}

function titleMatches(title, query) {
  return normalize(stripHiddenContext(title || '')).includes(normalize(query).trim());
}

// Chat export builders.
function exportMarkdown({ sisterName, title, messages, exportedAt }) {
  const lines = [`# ${stripHiddenContext(title || '') || '对话'}`, '',
    `> 樱璃小筑导出 · ${sisterName} · ${exportedAt || new Date().toISOString()}`, ''];
  for (const m of messages || []) {
    const who = m.role === 'user' ? '老公' : sisterName;
    const when = m.ts ? new Date(m.ts).toLocaleString('zh-CN') : '';
    lines.push(`## ${who}${when ? ' · ' + when : ''}`, '', stripHiddenContext(m.text || ''), '');
    for (const media of m.media || [])
      lines.push(`- 附件：${media.name || media.kind || '文件'}`, '');
  }
  return lines.join('\n');
}
function exportJson({ sisterId, sisterName, sessionId, title, messages }) {
  return { app: 'sisters-web', exportedAt: new Date().toISOString(),
    sisterId, sisterName, sessionId: sessionId || null, title: stripHiddenContext(title || ''),
    messages: (messages || []).map(m => ({ role: m.role, text: stripHiddenContext(m.text || ''),
      ts: m.ts || null, media: (m.media || []).map(x => ({ kind: x.kind, name: x.name || null })) })) };
}


// Fair merge across sisters: each sister first gets an equal quota of the
// result budget, unused quota is then filled from the others (newest
// first). One sister with many sessions/hits can never crowd out the rest.
function fairMerge(perSister, limit = 80) {
  const lists = (perSister || []).map(l => [...(l || [])]
    .sort((a, b) => (b.ts || 0) - (a.ts || 0)));
  if (!lists.length || limit <= 0) return [];
  const quota = Math.ceil(limit / lists.length);
  const taken = lists.map(l => l.splice(0, quota));
  let out = taken.flat();
  if (out.length > limit) {
    // Trim the over-quota tail round-robin from the end, keeping fairness.
    out = [];
    for (let i = 0; out.length < limit; i++) {
      let progressed = false;
      for (const t of taken) if (t[i] && out.length < limit) { out.push(t[i]); progressed = true; }
      if (!progressed) break;
    }
  } else if (out.length < limit) {
    const rest = lists.flat().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    out = out.concat(rest.slice(0, limit - out.length));
  }
  return out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}
// Round-robin session scan order so search time is also shared fairly.
function roundRobin(lists) {
  const out = []; const max = Math.max(0, ...(lists || []).map(l => (l || []).length));
  for (let i = 0; i < max; i++)
    for (let j = 0; j < lists.length; j++)
      if (lists[j] && lists[j][i]) out.push({ sisterIndex: j, item: lists[j][i] });
  return out;
}
module.exports = { searchMessages, titleMatches, exportMarkdown, exportJson, fairMerge, roundRobin,
  SEARCH_TYPES, mediaTypeOf, messageMediaTypes, matchesType };

