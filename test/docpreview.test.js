const assert = require('assert');
const zlib = require('zlib');
const { isPreviewable, extractDocumentText, unzipEntries, MAX_TEXT_CHARS } = require('../lib/docpreview');

// ---- tiny ZIP builder (stored entries by default, CRC32 included) ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// entries: [{ name, data: string|Buffer, deflate?, declaredUncompSize? }]
function buildZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const method = e.deflate ? 8 : 0;
    const stored = e.deflate ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const uncompSize = e.declaredUncompSize ?? data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(uncompSize, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(uncompSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + stored.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

// ---- isPreviewable ----
assert.strictEqual(isPreviewable('报告.docx'), 'docx');
assert.strictEqual(isPreviewable('表.XLSX'), 'xlsx');
assert.strictEqual(isPreviewable('演示.pptx'), 'pptx');
assert.strictEqual(isPreviewable('a.pdf'), 'pdf');
assert.strictEqual(isPreviewable('noext', 'application/pdf'), 'pdf');
assert.strictEqual(isPreviewable('noext',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'docx');
assert.strictEqual(isPreviewable('a.txt'), 'text');
assert.strictEqual(isPreviewable('a.md', 'text/plain'), 'text');
assert.strictEqual(isPreviewable('a.yaml'), 'text');
assert.strictEqual(isPreviewable('a.csv', 'text/plain'), 'csv'); // ext beats generic mime
assert.strictEqual(isPreviewable('a.json'), 'json');
assert.strictEqual(isPreviewable('a.exe'), null);
assert.strictEqual(isPreviewable('a.zip', 'application/zip'), null);
assert.strictEqual(isPreviewable('a.doc'), null); // legacy binary office unsupported
assert.strictEqual(isPreviewable('', ''), null);

// ---- unzipEntries: stored + deflate, directory skip, oversized skip ----
{
  const zip = buildZip([
    { name: 'dir/', data: '' },
    { name: 'a.txt', data: 'hello' },
    { name: 'b.txt', data: 'deflated 内容 '.repeat(50), deflate: true },
    { name: 'huge.bin', data: 'x', declaredUncompSize: 31 * 1024 * 1024 },
  ]);
  const entries = unzipEntries(zip);
  assert.strictEqual(entries.get('a.txt').toString(), 'hello');
  assert.strictEqual(entries.get('b.txt').toString(), 'deflated 内容 '.repeat(50));
  assert(!entries.has('dir/'), 'directory entry kept');
  assert(!entries.has('huge.bin'), 'oversized entry not skipped');
  assert.throws(() => unzipEntries(Buffer.from('not a zip at all, nope')),
    /损坏|ZIP/);
  // ZIP64 marker in EOCD -> graceful friendly error
  const zip64 = Buffer.from(buildZip([{ name: 'a.txt', data: 'x' }]));
  zip64.writeUInt32LE(0xffffffff, zip64.length - 22 + 16); // cd offset
  assert.throws(() => unzipEntries(zip64), /ZIP64/);
  // EOCD with archive comment still parses
  const plain = buildZip([{ name: 'a.txt', data: 'hi' }]);
  plain.writeUInt16LE(4, plain.length - 22 + 20); // comment length
  const commented = Buffer.concat([plain, Buffer.from('note')]);
  assert.strictEqual(unzipEntries(commented).get('a.txt').toString(), 'hi');
}

// ---- docx: paragraphs, entities, tab/br, deflated document.xml ----
{
  const documentXml = XML_DECL
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>标题 &amp; &lt;测试&gt;</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t xml:space="preserve">甲</w:t></w:r><w:r><w:tab/></w:r>'
    + '<w:r><w:t>&#x4E2D;&#25991; &quot;引&quot; &apos;号&apos;</w:t></w:r><w:r><w:br/></w:r>'
    + '<w:r><w:t>第二行</w:t></w:r></w:p>'
    + '<w:p/>'
    + '<w:p><w:r><w:t>尾段</w:t></w:r></w:p>'
    + '</w:body></w:document>';
  const docx = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'word/document.xml', data: documentXml, deflate: true },
    { name: 'word/media/image1.png', data: Buffer.alloc(1024, 7) },
  ]);
  const r = extractDocumentText(docx, '报告.docx');
  assert.strictEqual(r.kind, 'docx');
  assert.strictEqual(r.truncated, false);
  assert.strictEqual(r.text, '标题 & <测试>\n甲\t中文 "引" \'号\'\n第二行\n\n尾段');
  // mime-only detection
  assert.strictEqual(extractDocumentText(docx, 'noext',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document').kind, 'docx');
  // missing document.xml / corrupt zip -> friendly Chinese error
  assert.throws(() => extractDocumentText(buildZip([{ name: 'x.xml', data: '<x/>' }]), 'a.docx'),
    /未找到 Word 正文/);
  assert.throws(() => extractDocumentText(Buffer.from('garbagegarbagegarbage'), 'a.docx'),
    /损坏/);
}

// ---- xlsx: shared strings (rich text), inlineStr, plain v, sparse cells, 2 sheets ----
{
  const sharedStrings = XML_DECL
    + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">'
    + '<si><t>姓名</t></si>'
    + '<si><r><t>分</t></r><r><t>数 &amp; 排名</t></r></si>'
    + '<si><t xml:space="preserve">小明</t></si></sst>';
  const workbook = XML_DECL
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
    + '<sheet name="成绩 &amp; 单" sheetId="1" r:id="rId1"/>'
    + '<sheet name="备注" sheetId="2" r:id="rId2"/></sheets></workbook>';
  const rels = XML_DECL
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="x/worksheet" Target="worksheets/sheet2.xml"/></Relationships>';
  const sheet1 = XML_DECL
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>98.5</v></c>'
    + '<c r="D2" t="inlineStr"><is><t>优秀</t></is></c></row>'
    + '<row r="3"><c r="A3"><f>SUM(B2:B2)</f><v>98.5</v></c><c r="B3" t="str"><v>公式结果</v></c></row>'
    + '<row r="4"/>'
    + '</sheetData></worksheet>';
  const sheet2 = XML_DECL
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><r><t>只有</t></r><r><t>一格</t></r></is></c></row>'
    + '</sheetData></worksheet>';
  const xlsx = buildZip([
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    { name: 'xl/sharedStrings.xml', data: sharedStrings, deflate: true },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1 },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2 },
  ]);
  const r = extractDocumentText(xlsx, '成绩.xlsx');
  assert.strictEqual(r.kind, 'xlsx');
  assert.strictEqual(r.text,
    '【工作表：成绩 & 单】\n姓名\t分数 & 排名\n小明\t98.5\t\t优秀\n98.5\t公式结果'
    + '\n\n【工作表：备注】\n只有一格');
  assert.throws(() => extractDocumentText(buildZip([{ name: 'xl/workbook.xml', data: workbook }]), 'a.xlsx'),
    /未找到 Excel 工作表/);
}

// ---- pptx: numeric slide order, paragraph lines, per-slide header ----
{
  const slide = (...paras) => XML_DECL
    + '<p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree>'
    + paras.map(runs => '<p:sp><p:txBody><a:p>'
      + runs.map(t => `<a:r><a:t>${t}</a:t></a:r>`).join('')
      + '</a:p></p:txBody></p:sp>').join('')
    + '</p:spTree></p:cSld></p:sld>';
  const pptx = buildZip([
    { name: 'ppt/slides/slide10.xml', data: slide(['第十页']) },
    { name: 'ppt/slides/slide2.xml', data: slide(['第二', '页'], ['要点 &amp; 说明']) },
    { name: 'ppt/slides/slide1.xml', data: slide(['标题页']) },
  ]);
  const r = extractDocumentText(pptx, '演示.pptx');
  assert.strictEqual(r.kind, 'pptx');
  assert.strictEqual(r.text,
    '【第 1 页】\n标题页\n\n【第 2 页】\n第二页\n要点 & 说明\n\n【第 3 页】\n第十页');
  assert.throws(() => extractDocumentText(buildZip([{ name: 'ppt/presentation.xml', data: '<p/>' }]), 'a.pptx'),
    /未找到 PowerPoint 幻灯片/);
}

// ---- plain text family ----
{
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好\n世界')]);
  assert.deepStrictEqual(extractDocumentText(bom, 'a.txt'),
    { kind: 'text', text: '你好\n世界', truncated: false });
  assert.strictEqual(extractDocumentText(Buffer.from('# 标题'), 'a.md').kind, 'text');
  assert.strictEqual(extractDocumentText(Buffer.from('a: 1'), 'a.yaml').kind, 'text');
  assert.strictEqual(extractDocumentText(Buffer.from('<x/>'), 'a.xml').kind, 'text');
  assert.strictEqual(extractDocumentText(Buffer.from('log line'), 'a.log').kind, 'text');

  const csv = extractDocumentText(Buffer.from('名,分\n小明,98'), 'a.csv');
  assert.deepStrictEqual(csv, { kind: 'csv', text: '名,分\n小明,98', truncated: false });

  const json = extractDocumentText(Buffer.from('{"b":[1,2],"a":"中"}'), 'a.json');
  assert.strictEqual(json.kind, 'json');
  assert.strictEqual(json.text, '{\n  "b": [\n    1,\n    2\n  ],\n  "a": "中"\n}');
  // invalid JSON falls back to raw text instead of throwing
  assert.strictEqual(extractDocumentText(Buffer.from('{oops'), 'a.json').text, '{oops');
}

// ---- unsupported / pdf / empty ----
assert.throws(() => extractDocumentText(Buffer.from('MZ....'), 'a.exe'), /暂不支持预览 \.exe/);
assert.throws(() => extractDocumentText(Buffer.from('%PDF-1.7'), 'a.pdf'), /PDF 预览/);
assert.throws(() => extractDocumentText(Buffer.alloc(0), 'a.txt'), /文件为空/);
assert.throws(() => extractDocumentText(null, 'a.txt'), /文件为空/);

// ---- truncation cap ----
{
  const exact = extractDocumentText(Buffer.from('a'.repeat(MAX_TEXT_CHARS)), 'a.txt');
  assert.strictEqual(exact.truncated, false);
  assert.strictEqual(exact.text.length, MAX_TEXT_CHARS);
  const over = extractDocumentText(Buffer.from('a'.repeat(MAX_TEXT_CHARS + 5000)), 'a.txt');
  assert.strictEqual(over.truncated, true);
  assert.strictEqual(over.text.length, MAX_TEXT_CHARS);
}

console.log('docpreview unit tests OK');
