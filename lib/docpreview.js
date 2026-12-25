// Zero-dependency document text extraction for in-app preview.
//
// Supports Office Open XML (docx/xlsx/pptx — ZIP containers parsed by hand
// via the central directory + zlib) and plain-text formats
// (txt/md/csv/log/json/xml/yaml). PDF is *detected* by isPreviewable() so
// the caller can route it to a PDF viewer, but extractDocumentText() does
// not extract PDF text.
//
// API:
//   isPreviewable(name, mime) -> 'docx'|'xlsx'|'pptx'|'pdf'|'text'|'csv'|'json'|null
//   extractDocumentText(buffer, name, mime)
//     -> { kind: 'docx'|'xlsx'|'pptx'|'text'|'csv'|'json', text, truncated }
//     throws Error with a user-facing Chinese message on unsupported /
//     corrupt / empty input.
//   unzipEntries(buffer[, { filter }]) -> Map<name, Buffer>
//     Stored (0) and deflate (8) entries only. Entries whose declared
//     uncompressed size exceeds MAX_ENTRY_BYTES are skipped (so a docx
//     with a huge embedded image still yields its document.xml); ZIP64
//     and structural corruption throw a friendly Chinese Error. The
//     optional filter(name) predicate limits which entries are inflated.
const zlib = require('zlib');

const MAX_TEXT_CHARS = 200000; // ~200k chars of extracted text
const MAX_ENTRY_BYTES = 30 * 1024 * 1024; // per-entry uncompressed cap
const MAX_TOTAL_BYTES = 128 * 1024 * 1024; // sum of extracted entries
const MAX_ENTRIES = 10000;
// Extraction caps (DoS): a crafted sheet/doc must not make us build
// unbounded strings/arrays before the final MAX_TEXT_CHARS truncation.
const MAX_XLSX_COLUMN = 16383; // XFD, Excel's last column (0-based)
const MAX_ROWS_PER_SHEET = 20000;
const MAX_CELLS_TOTAL = 200000;
const MAX_CELL_CHARS = 5000;
const MAX_SHARED_STRINGS = 100000;
const MAX_PARAGRAPHS = 50000;

const { previewKind, extOf } = require('../public/dockind');
const isPreviewable = previewKind;

// ---- ZIP ----

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function findEocd(buf) {
  // End of central directory: 22-byte record + up to 64KiB comment.
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) !== 0x06054b50) continue;
    if (pos + 22 + buf.readUInt16LE(pos + 20) === buf.length) return pos;
  }
  return -1;
}

function unzipEntries(input, { filter } = {}) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 22) throw new Error('文件已损坏或不是有效的 ZIP 文档，无法预览。');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('文件已损坏或不是有效的 ZIP 文档，无法预览。');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
    throw new Error('暂不支持 ZIP64 格式的大文件预览，请先解压或拆分后再试。');
  if (totalEntries > MAX_ENTRIES)
    throw new Error('文档内文件数量过多，暂不支持预览。');
  if (cdOffset + cdSize > buf.length)
    throw new Error('文件已损坏（ZIP 目录超出文件范围），无法预览。');

  const out = new Map();
  let totalBytes = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50)
      throw new Error('文件已损坏（ZIP 目录无效），无法预览。');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > buf.length)
      throw new Error('文件已损坏（ZIP 目录无效），无法预览。');
    const name = buf.toString('utf8', nameStart, nameEnd);
    pos = nameEnd + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue; // directory entry
    if (filter && !filter(name)) continue;
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff)
      throw new Error('暂不支持 ZIP64 格式的大文件预览，请先解压或拆分后再试。');
    if (uncompSize > MAX_ENTRY_BYTES) continue; // skip oversized entry, keep the rest
    if (flags & 0x1) throw new Error('文档已加密，暂不支持预览。');
    if (method !== 0 && method !== 8)
      throw new Error(`暂不支持该文档的压缩方式（方法 ${method}），无法预览。`);

    // Local header: data follows its own name/extra fields, which may
    // differ in length from the central directory copies.
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50)
      throw new Error('文件已损坏（ZIP 本地文件头无效），无法预览。');
    const dataStart = localOffset + 30
      + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const dataEnd = dataStart + compSize;
    if (dataStart > buf.length || dataEnd > buf.length)
      throw new Error('文件已损坏（ZIP 数据超出文件范围），无法预览。');
    const raw = buf.subarray(dataStart, dataEnd);

    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch (e) {
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e.code === 'ERR_OUT_OF_RANGE')) continue;
        throw new Error('文件已损坏（解压失败），无法预览。');
      }
    }
    if (data.length !== uncompSize)
      throw new Error('文件已损坏（解压后大小不符），无法预览。');
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES)
      throw new Error('文档解压后过大，暂不支持预览。');
    out.set(name, data);
  }
  return out;
}

// ---- XML helpers ----

function decodeXmlEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (whole, body) => {
    switch (body) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'amp': return '&';
      default: {
        const cp = body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
          return '�';
        return String.fromCodePoint(cp);
      }
    }
  });
}

// Text of every <prefix:t>…</prefix:t> run inside a fragment, concatenated.
// CDATA sections inside a run are unwrapped verbatim.
function runsText(fragment, prefix) {
  const re = new RegExp(`<${prefix}:t(?=[\\s/>])[^>]*>([\\s\\S]*?)</${prefix}:t>`, 'g');
  let out = '';
  for (const m of fragment.matchAll(re)) out += decodeXmlEntities(unwrapCdata(m[1]));
  return out;
}
function unwrapCdata(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}
// Same as runsText but for unprefixed <t> (xlsx shared/inline strings).
function plainRunsText(fragment) {
  let out = '';
  for (const m of fragment.matchAll(/<t(?=[\s/>])[^>]*>([\s\S]*?)<\/t>/g))
    out += decodeXmlEntities(unwrapCdata(m[1]));
  return out;
}
function attr(tag, name) {
  const m = new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}="([^"]*)"`).exec(tag)
    || new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}='([^']*)'`).exec(tag);
  return m ? decodeXmlEntities(m[1]) : null;
}
const xmlOf = (entries, name) => {
  const b = entries.get(name);
  return b ? b.toString('utf8').replace(/^\uFEFF/, '') : null;
};

// ---- docx ----

function extractDocx(buf) {
  const entries = unzipEntries(buf, { filter: n => n === 'word/document.xml' });
  const xml = xmlOf(entries, 'word/document.xml');
  if (xml == null)
    throw new Error('未找到 Word 正文内容，文件可能已损坏或不是有效的 .docx 文档。');

  const lines = [];
  // Paragraphs: <w:p>…</w:p> (not <w:pPr>); self-closing <w:p/> is a blank line.
  const paraRe = /<w:p(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g;
  let sawPara = false;
  let totalChars = 0;
  for (const p of xml.matchAll(paraRe)) {
    sawPara = true;
    if (lines.length >= MAX_PARAGRAPHS || totalChars > MAX_TEXT_CHARS) break;
    const inner = p[1] || '';
    let line = '';
    const tokenRe = /<w:t(?=[\s/>])[^>]*>([\s\S]*?)<\/w:t>|<w:tab(?=[\s/>])[^>]*?(?:\/>|>[\s\S]*?<\/w:tab>)|<w:(?:br|cr)(?=[\s/>])[^>]*?(?:\/>|>[\s\S]*?<\/w:(?:br|cr)>)/g;
    for (const t of inner.matchAll(tokenRe)) {
      if (t[1] !== undefined) line += decodeXmlEntities(unwrapCdata(t[1]));
      else if (t[0].startsWith('<w:tab')) line += '\t';
      else line += '\n';
    }
    const capped = line.length > MAX_CELL_CHARS ? line.slice(0, MAX_CELL_CHARS) : line;
    totalChars += capped.length + 1;
    lines.push(capped);
  }
  if (!sawPara) return runsText(xml, 'w').slice(0, MAX_TEXT_CHARS + 1);
  return lines.join('\n');
}

// ---- xlsx ----

function columnIndex(cellRef) {
  const m = /^([A-Z]+)/i.exec(cellRef || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
    if (n - 1 > MAX_XLSX_COLUMN) return MAX_XLSX_COLUMN + 1; // sentinel: out of range
  }
  return n - 1;
}

function extractXlsx(buf) {
  const entries = unzipEntries(buf, {
    filter: n => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml'
      || n === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n),
  });

  const shared = [];
  const sharedXml = xmlOf(entries, 'xl/sharedStrings.xml');
  if (sharedXml != null)
    for (const si of sharedXml.matchAll(/<si(?=[\s/>])[^>]*>([\s\S]*?)<\/si>/g)) {
      if (shared.length >= MAX_SHARED_STRINGS) break;
      shared.push(plainRunsText(si[1]).slice(0, MAX_CELL_CHARS));
    }

  // Sheet display names in workbook order; resolve each sheet's file via
  // workbook rels when present, else pair names with sheetN.xml by order.
  const sheetFiles = [...entries.keys()]
    .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(/sheet(\d+)/.exec(a)[1]) - Number(/sheet(\d+)/.exec(b)[1]));
  if (!sheetFiles.length)
    throw new Error('未找到 Excel 工作表内容，文件可能已损坏或不是有效的 .xlsx 文档。');

  let sheets = null; // [{ name, file }]
  const workbookXml = xmlOf(entries, 'xl/workbook.xml');
  if (workbookXml != null) {
    const relTarget = new Map();
    const relsXml = xmlOf(entries, 'xl/_rels/workbook.xml.rels');
    if (relsXml != null) {
      for (const rel of relsXml.matchAll(/<Relationship(?=[\s/>])[^>]*>/g)) {
        const id = attr(rel[0], 'Id');
        let target = attr(rel[0], 'Target') || '';
        target = target.replace(/^\//, '');
        if (target && !target.startsWith('xl/')) target = 'xl/' + target.replace(/^\.\//, '');
        if (id && target) relTarget.set(id, target);
      }
    }
    const declared = [];
    for (const s of workbookXml.matchAll(/<sheet(?=[\s/>])[^>]*>/g)) {
      const name = attr(s[0], 'name');
      const rid = attr(s[0], 'r:id') || attr(s[0], 'id');
      declared.push({ name, file: rid ? relTarget.get(rid) : null });
    }
    if (declared.length && declared.every(d => d.file && entries.has(d.file)))
      sheets = declared.map(d => ({ name: d.name || '工作表', file: d.file }));
    else if (declared.length)
      sheets = sheetFiles.map((file, i) => ({ name: declared[i]?.name || `Sheet${i + 1}`, file }));
  }
  if (!sheets)
    sheets = sheetFiles.map((file, i) => ({ name: `Sheet${i + 1}`, file }));

  const sections = [];
  let cellsTotal = 0, textChars = 0;
  for (const { name, file } of sheets) {
    const xml = xmlOf(entries, file) || '';
    const lines = [`【工作表：${name}】`];
    let rowCount = 0;
    for (const row of xml.matchAll(/<row(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (++rowCount > MAX_ROWS_PER_SHEET || cellsTotal > MAX_CELLS_TOTAL ||
          textChars > MAX_TEXT_CHARS) break;
      const inner = row[1] || '';
      const cells = [];
      let nextCol = 0;
      const cellRe = /<c(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      for (const c of inner.matchAll(cellRe)) {
        if (++cellsTotal > MAX_CELLS_TOTAL) break;
        const attrs = c[1] || '';
        const body = c[2] || '';
        const refCol = columnIndex(attr(attrs, 'r'));
        if (refCol > MAX_XLSX_COLUMN) continue; // crafted ref: no giant padding array
        const col = refCol >= 0 ? refCol : nextCol;
        if (col > MAX_XLSX_COLUMN) continue;
        nextCol = col + 1;
        const type = attr(attrs, 't');
        let value = '';
        if (type === 'inlineStr') {
          value = plainRunsText(body);
        } else {
          const v = /<v(?=[\s/>])[^>]*>([\s\S]*?)<\/v>/.exec(body);
          const raw = v ? decodeXmlEntities(unwrapCdata(v[1])) : '';
          if (type === 's') {
            const idx = Number(raw);
            value = Number.isInteger(idx) && shared[idx] !== undefined ? shared[idx] : '';
          } else {
            value = raw; // plain v (number / formula cached value / str / bool / error)
          }
        }
        while (cells.length < col) cells.push('');
        cells[col] = value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value;
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.length) {
        const joined = cells.join('\t');
        textChars += joined.length + 1;
        lines.push(joined);
      }
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

// ---- pptx ----

function extractPptx(buf) {
  const entries = unzipEntries(buf, { filter: n => /^ppt\/slides\/slide\d+\.xml$/.test(n) });
  const slideFiles = [...entries.keys()]
    .sort((a, b) => Number(/slide(\d+)/.exec(a)[1]) - Number(/slide(\d+)/.exec(b)[1]));
  if (!slideFiles.length)
    throw new Error('未找到 PowerPoint 幻灯片内容，文件可能已损坏或不是有效的 .pptx 文档。');

  const sections = slideFiles.map((file, i) => {
    const xml = xmlOf(entries, file) || '';
    const lines = [];
    const paraRe = /<a:p(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/a:p>)/g;
    let sawPara = false;
    for (const p of xml.matchAll(paraRe)) {
      sawPara = true;
      if (lines.length >= MAX_PARAGRAPHS) break;
      const inner = p[1] || '';
      let line = '';
      const tokenRe = /<a:t(?=[\s/>])[^>]*>([\s\S]*?)<\/a:t>|<a:br(?=[\s/>])[^>]*?(?:\/>|>[\s\S]*?<\/a:br>)/g;
      for (const t of inner.matchAll(tokenRe))
        line += t[1] !== undefined ? decodeXmlEntities(unwrapCdata(t[1])) : '\n';
      if (line) lines.push(line.slice(0, MAX_CELL_CHARS));
    }
    if (!sawPara) {
      const text = runsText(xml, 'a');
      if (text) lines.push(text.slice(0, MAX_TEXT_CHARS + 1));
    }
    return [`【第 ${i + 1} 页】`, ...lines].join('\n');
  });
  return sections.join('\n\n');
}

// ---- plain text ----

function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe)
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, ''); // strip UTF-8 BOM
}

function extractDocumentText(input, name, mime) {
  const buf = toBuffer(input);
  if (!buf || !buf.length) throw new Error('文件为空，无法预览。');
  const kind = isPreviewable(name, mime);
  if (!kind) {
    const ext = extOf(name);
    throw new Error(ext
      ? `暂不支持预览 .${ext} 类型的文件。`
      : '暂不支持预览该类型的文件。');
  }
  if (kind === 'pdf')
    throw new Error('PDF 文件请使用 PDF 预览打开，暂不支持在此提取文本。');

  let text;
  if (kind === 'docx') text = extractDocx(buf);
  else if (kind === 'xlsx') text = extractXlsx(buf);
  else if (kind === 'pptx') text = extractPptx(buf);
  else if (kind === 'json') {
    // Don't JSON.parse an unbounded blob just to pretty-print a preview.
    text = decodeText(buf.length > 8 * 1024 * 1024
      ? buf.subarray(0, MAX_TEXT_CHARS * 4 + 4) : buf);
    if (buf.length <= 8 * 1024 * 1024)
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
  } else {
    // Decode only enough bytes to fill the preview cap (+slack for
    // multibyte / UTF-16), never the whole unbounded file.
    text = decodeText(buf.subarray(0, MAX_TEXT_CHARS * 4 + 4)); // text / csv
  }

  let truncated = false;
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(0, MAX_TEXT_CHARS);
    // Don't leave a dangling high surrogate at the cut.
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    truncated = true;
  }
  return { kind, text, truncated };
}

module.exports = {
  isPreviewable, extractDocumentText, unzipEntries, decodeXmlEntities,
  MAX_TEXT_CHARS, MAX_ENTRY_BYTES, MAX_XLSX_COLUMN, MAX_ROWS_PER_SHEET,
  MAX_CELLS_TOTAL, columnIndex,
};
