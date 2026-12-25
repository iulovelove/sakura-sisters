// Safe markdown subset renderer (escapes HTML first). UMD for browser + tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SistersMarkdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // Internal Muse markers (option-card widgets etc.) have no meaning outside
  // the official client; never show the raw token to the user.
  const WIDGET_PLACEHOLDER = '「选项卡片 · 在小筑里直接打字回复即可」';
  const WIDGET_CHIP = '<span class="widget-chip">✦ 选项卡片 · 在小筑里直接打字回复即可</span>';
  const MARKER_RE = /\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:[^\]]*\]\]/gi;
  const CREDENTIAL_RE = /\[credential:[^\]]*\]/gi;
  // Hidden shared context (memory cards / skills / attached notes) is
  // injected server-side as a prefix of the user message, so it lands in
  // Muse history verbatim. It must never surface: not in the user bubble,
  // history, search or export — only the user's own words show. Already-
  // sent blocks in old history are stripped here on every render/read.
  function stripHiddenContext(src) {
    let s = String(src || '');
    s = s.replace(/\[樱璃小筑共享记忆[^\]]*\][\s\S]*?\[\/共享记忆\]\s*/g, '');
    s = s.replace(/\[共享技能：[^\]]*\][\s\S]*?\[\/共享技能\]\s*/g, '');
    s = s.replace(/\[共享知识：[^\]]*\][\s\S]*?\[\/共享知识\]\s*/g, '');
    s = s.replace(/\[共享记忆\][\s\S]*?\[\/共享记忆\]\s*/g, '');
    // Truncated history (display_text preview cut mid-block) has no
    // closing tag: drop from the opener to the end rather than leak
    // the whole memory/skill/note payload into the bubble.
    s = s.replace(/\[(?:樱璃小筑共享记忆|共享记忆|共享技能：|共享知识：)[\s\S]*$/, '');
    // Orphan closers from a block whose opener was cut off.
    s = s.replace(/\[\/(?:共享记忆|共享技能|共享知识)\]\s*/g, '');
    // Memory/note sync requests: keep a short label, hide the payload.
    if (/^老公让我把下面这些共享记忆同步给你/.test(s.trim()))
      return '（共享记忆同步）';
    if (/^请把下面这条共享知识记进你的长期记忆/.test(s.trim()))
      return '（共享知识同步）';
    // Group relay wrapper in a sister's own history: show only 老公原话.
    const relay = /^【小筑群聊 · 接力聊天】老公在群聊里说：\n([\s\S]*?)(?:\n\n(?:你是 |【[^】]+ 刚刚回复】)|$)/.exec(s.trim());
    if (relay) s = relay[1].trim();
    return s.trim();
  }
  function sanitizeInternalMarkers(src, replacement) {
    let s = stripHiddenContext(src);
    s = s.replace(MARKER_RE, replacement ?? WIDGET_PLACEHOLDER);
    s = s.replace(CREDENTIAL_RE, '「已隐藏的凭证」');
    // Streaming may deliver a marker before its closing brackets arrive;
    // drop a trailing partial marker instead of flashing the raw token.
    s = s.replace(/\[\[\s*(?:hatch_[a-z0-9_]*|widget)\s*:?[^\]\n]*$/, '');
    s = s.replace(/\[\[\s*(?:h|ha|hat|hatc|hatch|w|wi|wid|widg|widge)?$/, '');
    s = s.replace(/\[credential:[^\]\n]*$/, '');
    return s;
  }
  function safeUrl(url) {
    const u = String(url || '').trim();
    if (/^(https?:\/\/|mailto:)/i.test(u)) return u;
    return null;
  }
  function inline(s) {
    // s is already escaped; apply inline marks on escaped text
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
      const u = safeUrl(url.replace(/&amp;/g, '&'));
      return u ? `<img class="md-img" src="${escapeHtml(u)}" alt="${alt}" loading="lazy">` : alt;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const u = safeUrl(url.replace(/&amp;/g, '&'));
      return u ? `<a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) =>
      `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
    return s;
  }
  const CHIP_SENTINEL = '\uE000';
  function renderMarkdown(src) {
    const clean = sanitizeInternalMarkers(src, CHIP_SENTINEL);
    const lines = clean.replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0, listType = null;
    const closeList = () => { if (listType) { out.push(listType === 'ul' ? '</ul>' : '</ol>'); listType = null; } };
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^```(\w*)\s*$/.exec(line);
      if (fence) {
        closeList();
        const buf = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push(`<div class="code-block"><div class="code-head"><span>${escapeHtml(fence[1] || 'code')}</span>` +
          `<button class="copy-code" type="button">复制</button></div><pre><code>${escapeHtml(buf.join('\n'))}</code></pre></div>`);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) { closeList(); const n = heading[1].length + 2; out.push(`<h${n}>${inline(escapeHtml(heading[2]))}</h${n}>`); i++; continue; }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { closeList(); out.push('<hr>'); i++; continue; }
      if (/^\s*>\s?/.test(line)) {
        closeList();
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push(`<blockquote>${buf.map(l => inline(escapeHtml(l))).join('<br>')}</blockquote>`);
        continue;
      }
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (ul || ol) {
        const type = ul ? 'ul' : 'ol';
        if (listType !== type) { closeList(); out.push(`<${type}>`); listType = type; }
        out.push(`<li>${inline(escapeHtml((ul || ol)[1]))}</li>`);
        i++; continue;
      }
      closeList();
      if (!line.trim()) { i++; continue; }
      // table: header | --- | rows
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(escapeHtml(c.trim())));
        const head = cells(line); i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
        out.push('<table><thead><tr>' + head.map(c => `<th>${c}</th>`).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + r.map(c => `<td>${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
        continue;
      }
      const buf = [line]; i++;
      while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*[-*+]\s|\s*\d+[.)]\s|\s*>)/.test(lines[i])) buf.push(lines[i++]);
      out.push(`<p>${buf.map(l => inline(escapeHtml(l))).join('<br>')}</p>`);
    }
    closeList();
    return out.join('\n').split(CHIP_SENTINEL).join(WIDGET_CHIP);
  }
  function stripMarkdown(src) {
    return sanitizeInternalMarkers(src)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[#>*`~_-]{1,3}/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  return { escapeHtml, renderMarkdown, stripMarkdown, safeUrl, sanitizeInternalMarkers, stripHiddenContext, WIDGET_PLACEHOLDER };
});
