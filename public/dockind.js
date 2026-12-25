// Single source of truth for document-preview kind detection.
// Used by browser (window.SistersDocKind) and server (lib/docpreview).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SistersDocKind = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KIND_BY_EXT = {
    docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', pdf: 'pdf',
    csv: 'csv', json: 'json',
    txt: 'text', text: 'text', md: 'text', markdown: 'text', log: 'text',
    xml: 'text', yaml: 'text', yml: 'text',
  };
  const KIND_BY_MIME = {
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/pdf': 'pdf',
    'text/csv': 'csv', 'application/csv': 'csv',
    'application/json': 'json', 'text/json': 'json',
    'text/plain': 'text', 'text/markdown': 'text', 'text/x-markdown': 'text',
    'text/xml': 'text', 'application/xml': 'text',
    'text/yaml': 'text', 'application/yaml': 'text', 'application/x-yaml': 'text',
    'text/x-log': 'text',
  };
  function extOf(name) {
    const clean = String(name || '').split(/[?#]/)[0];
    const base = clean.split(/[\\/]/).pop() || '';
    const i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase() : '';
  }
  // Specific MIME (pdf/office/csv/json) wins over extension; generic
  // text/* does not override a more specific extension (.csv as text/plain).
  function previewKind(name, mime) {
    const m = String(mime || '').split(';')[0].trim().toLowerCase();
    let mimeKind = KIND_BY_MIME[m] || null;
    if (!mimeKind && m.endsWith('+json')) mimeKind = 'json';
    const extKind = KIND_BY_EXT[extOf(name)] || null;
    if (mimeKind && mimeKind !== 'text') return mimeKind;
    return extKind || mimeKind;
  }
  return { KIND_BY_EXT, KIND_BY_MIME, extOf, previewKind,
    isPreviewable: previewKind };
});
