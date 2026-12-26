// HTTP Range support for media responses.
// iOS Safari refuses / stalls <video> playback when the server ignores
// Range and always answers 200 full-body (it probes with bytes=0-1 and
// needs 206 + Content-Range, especially for mp4 with moov at the end).
'use strict';

// parseRange(header, size) -> null (no/invalid-syntax range: serve 200)
//   | { start, end } inclusive byte range
//   | 'unsatisfiable' (well-formed but outside the body: serve 416)
function parseRange(header, size) {
  if (!header || !Number.isFinite(size) || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null; // multi-range etc: ignore
  let start, end;
  if (m[1] === '') { // suffix range: last N bytes
    const n = Number(m[2]);
    if (!n) return 'unsatisfiable';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (start >= size || end < start) return 'unsatisfiable';
  }
  return { start, end };
}

// Send a Buffer honoring Range. headers must not set content-length.
function sendBytes(req, res, bytes, headers) {
  const size = bytes.length;
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' });
    return res.end();
  }
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': size, 'accept-ranges': 'bytes' });
    return res.end(bytes);
  }
  res.writeHead(206, { ...headers,
    'content-length': range.end - range.start + 1,
    'content-range': `bytes ${range.start}-${range.end}/${size}`,
    'accept-ranges': 'bytes' });
  return res.end(bytes.subarray(range.start, range.end + 1));
}

// Send a file honoring Range (streams only the requested slice).
function sendFile(req, res, fs, file, size, headers) {
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' });
    return res.end();
  }
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': size, 'accept-ranges': 'bytes' });
    return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(206, { ...headers,
    'content-length': range.end - range.start + 1,
    'content-range': `bytes ${range.start}-${range.end}/${size}`,
    'accept-ranges': 'bytes' });
  return fs.createReadStream(file, { start: range.start, end: range.end }).pipe(res);
}

module.exports = { parseRange, sendBytes, sendFile };
