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
  const WIDGET_PLACEHOLDER = '「选项卡片 · 旧版文案未同步，直接打字回复即可」';
  const WIDGET_CHIP = '<span class="widget-chip">✦ 选项卡片 · 旧版文案未同步，直接打字回复即可</span>';
  // 小筑选项卡片约定：Muse 原生选项工具的文案不在消息文本里（只有
  // hatch_widget token），小筑拿不到。所以姐妹在小筑里给选项时不用原生
  // 工具，改在回复末尾写结构化选项块，前端渲染成可点按钮，点选即把
  // 该文案作为老公的回复发送。格式：
  //   【选项】
  //   - 选项文案一
  //   - 选项文案二
  //   【/选项】
  const OPTION_BLOCK_RE = /【选项】\s*\n([\s\S]*?)\n?\s*【\/选项】/g;
  function parseOptionLabels(body) {
    const labels = [];
    for (const line of String(body || '').split('\n')) {
      const m = /^\s*(?:[-*•]|\d+[.)、])\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      const label = m[1].replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^「|」$/g, '').trim();
      if (label && label.length <= 80 && !labels.includes(label)) labels.push(label);
      if (labels.length >= 6) break;
    }
    return labels;
  }
  // Returns { text, blocks } where each block is replaced by a sentinel
  // line \uE001<n>\uE002 in text; blocks[n] is the label array.
  function extractOptionBlocks(src) {
    const blocks = [];
    const text = String(src || '').replace(OPTION_BLOCK_RE, (whole, body) => {
      const labels = parseOptionLabels(body);
      if (!labels.length) return whole;
      blocks.push(labels);
      return `\n\uE001${blocks.length - 1}\uE002\n`;
    });
    return { text, blocks };
  }
  function extractOptions(src) {
    const { blocks } = extractOptionBlocks(src);
    return blocks[0] || [];
  }
  // Native-widget fallback: a hatch_widget token synced from Muse
  // 原生聊天 carries no labels, but sisters almost always spell the
  // choices out in the prose (list lines or 「…」/“…” quotes). Derive
  // clickable labels from that prose so 老公 can still tap in 小筑
  // instead of staring at a placeholder chip.
  function deriveWidgetOptions(src) {
    const s = String(src || '');
    if (!/\[\[\s*(?:hatch_[a-z0-9_]+|widget)\s*:/i.test(s)) return [];
    const block = extractOptions(s);
    if (block.length) return block;
    const lines = s.replace(/\r\n/g, '\n').split('\n');
    let best = [], run = [];
    for (const line of lines) {
      const m = /^\s*(?:[-*•]|\d+[.)、])\s*(.+?)\s*$/.exec(line);
      const label = m ? m[1].replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/^「|」$/g, '').trim() : '';
      if (label && label.length <= 60) run.push(label);
      else { if (run.length > best.length) best = run; run = []; }
    }
    if (run.length > best.length) best = run;
    if (best.length >= 2) return [...new Set(best)].slice(0, 6);
    const quoted = [...s.matchAll(/[「“]([^」”]{2,40})[」”]/g)]
      .map(m => m[1].trim()).filter(Boolean);
    const uniq = [...new Set(quoted)];
    return uniq.length >= 2 ? uniq.slice(0, 6) : [];
  }
  function renderOptionCard(labels) {
    const btns = (labels || []).map(l =>
      `<button type="button" class="option-btn" data-option="${escapeHtml(l)}">${escapeHtml(l)}</button>`).join('');
    return btns ? `<div class="option-card">${btns}</div>` : '';
  }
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
    s = s.replace(/\[小筑选项约定\][\s\S]*?\[\/小筑选项约定\]\s*/g, '');
    // Truncated history (display_text preview cut mid-block) has no
    // closing tag: drop from the opener to the end rather than leak
    // the whole memory/skill/note payload into the bubble.
    s = s.replace(/\[(?:樱璃小筑共享记忆|共享记忆|共享技能：|共享知识：|小筑选项约定)[\s\S]*$/, '');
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
    // Option blocks become a readable list outside the bubble renderer
    // (copy / quote / search / export / relay digest keep the labels).
    s = s.replace(OPTION_BLOCK_RE, (whole, body) => {
      const labels = parseOptionLabels(body);
      return labels.length ? '选项：\n' + labels.map(l => '- ' + l).join('\n') : whole;
    });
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
    const { text: withCards, blocks } = extractOptionBlocks(src);
    const clean = sanitizeInternalMarkers(withCards, CHIP_SENTINEL);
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
    const derived = blocks.length ? [] : deriveWidgetOptions(src);
    let html = out.join('\n').split(CHIP_SENTINEL)
      .join(derived.length ? renderOptionCard(derived) : WIDGET_CHIP);
    blocks.forEach((labels, n) => {
      const card = renderOptionCard(labels);
      html = html.split(`<p>\uE001${n}\uE002</p>`).join(card)
        .split(`\uE001${n}\uE002`).join(card);
    });
    return html;
  }
  function stripMarkdown(src) {
    return sanitizeInternalMarkers(src)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[#>*`~_-]{1,3}/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  return { escapeHtml, renderMarkdown, stripMarkdown, safeUrl, sanitizeInternalMarkers, stripHiddenContext, WIDGET_PLACEHOLDER, extractOptions, deriveWidgetOptions, renderOptionCard };
});
