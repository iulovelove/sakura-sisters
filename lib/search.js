// Full-text search helpers over fetched histories (pure, testable).
function normalize(s) { return String(s || '').toLowerCase(); }

// Find matches of query in messages; returns [{index, role, ts, snippet}]
function searchMessages(messages, query, { maxPerSession = 5 } = {}) {
  const q = normalize(query).trim();
  if (!q) return [];
  const out = [];
  (messages || []).forEach((m, index) => {
    const text = String(m.text || '');
    const at = normalize(text).indexOf(q);
    if (at < 0) return;
    const start = Math.max(0, at - 40);
    const end = Math.min(text.length, at + q.length + 60);
    out.push({ index, role: m.role, ts: m.ts || null,
      snippet: (start ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') +
        (end < text.length ? '…' : '') });
  });
  return out.slice(-maxPerSession).reverse(); // newest first
}

function titleMatches(title, query) {
  return normalize(title).includes(normalize(query).trim());
}

// Chat export builders.
function exportMarkdown({ sisterName, title, messages, exportedAt }) {
  const lines = [`# ${title || '对话'}`, '',
    `> 樱璃小筑导出 · ${sisterName} · ${exportedAt || new Date().toISOString()}`, ''];
  for (const m of messages || []) {
    const who = m.role === 'user' ? '老公' : sisterName;
    const when = m.ts ? new Date(m.ts).toLocaleString('zh-CN') : '';
    lines.push(`## ${who}${when ? ' · ' + when : ''}`, '', String(m.text || '').trim(), '');
    for (const media of m.media || [])
      lines.push(`- 附件：${media.name || media.kind || '文件'}`, '');
  }
  return lines.join('\n');
}
function exportJson({ sisterId, sisterName, sessionId, title, messages }) {
  return { app: 'sisters-web', exportedAt: new Date().toISOString(),
    sisterId, sisterName, sessionId: sessionId || null, title: title || '',
    messages: (messages || []).map(m => ({ role: m.role, text: m.text || '',
      ts: m.ts || null, media: (m.media || []).map(x => ({ kind: x.kind, name: x.name || null })) })) };
}

module.exports = { searchMessages, titleMatches, exportMarkdown, exportJson };
