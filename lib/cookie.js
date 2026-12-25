// Cookie import sanitization. Browsers (esp. Firefox devtools) may truncate
// long Cookie headers with '…' when copying; that must produce a friendly
// Chinese error, never a raw ByteString exception.
const TRUNCATED_MSG = '复制的 Cookie 被浏览器截断了（里面有省略号 …）。Firefox 请在请求标头处打开「原始」开关再复制整行，或改用「一键导入扩展」自动导入，不用手动复制。';
const INVALID_MSG = 'Cookie 格式不对：需要 name=value; name2=value2 这样的整串。请重新复制 muse.ai 请求标头里的 Cookie 整行，或改用「一键导入扩展」。';

function sanitizeCookie(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return { ok: false, error: 'Cookie 是空的，请先粘贴或用扩展导入。' };
  // JSON export [{name,value},...] (extension / Cookie-Editor style)
  if (s.startsWith('[') || s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      const arr = Array.isArray(parsed) ? parsed : parsed.cookies;
      if (Array.isArray(arr)) {
        s = arr.filter(x => x?.name && x?.value != null).map(x => `${x.name}=${x.value}`).join('; ');
      }
    } catch { return { ok: false, error: INVALID_MSG }; }
  }
  s = s.replace(/^cookie\s*:\s*/i, '');           // strip "Cookie:" prefix
  s = s.replace(/^["']|["']$/g, '');              // stray surrounding quotes
  s = s.replace(/\s*\r?\n\s*/g, '; ');            // pasted line breaks
  s = s.replace(/;\s*;/g, ';').replace(/^;+|;+$/g, '').trim();
  if (/[…‥]|\.\.\./.test(s)) return { ok: false, error: TRUNCATED_MSG };
  // Any non-Latin1 char means truncation/corruption (real cookies are ASCII).
  for (const ch of s) if (ch.codePointAt(0) > 255) return { ok: false, error: TRUNCATED_MSG };
  const pairs = [];
  for (const part of s.split(';')) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) return { ok: false, error: INVALID_MSG };
    const name = p.slice(0, eq).trim();
    const value = p.slice(eq + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return { ok: false, error: INVALID_MSG };
    if (/[\s\x00-\x1f\x7f]/.test(value)) return { ok: false, error: INVALID_MSG };
    pairs.push(`${name}=${value}`);
  }
  if (!pairs.length) return { ok: false, error: INVALID_MSG };
  return { ok: true, cookie: pairs.join('; ') };
}

// Last line of defense before building HTTP headers: never let a stored
// bad cookie throw a raw ByteString error.
function assertHeaderSafe(value) {
  for (const ch of String(value ?? '')) {
    if (ch.codePointAt(0) > 255) {
      const e = new Error(TRUNCATED_MSG);
      e.code = 'COOKIE_TRUNCATED';
      throw e;
    }
  }
  return value;
}

module.exports = { sanitizeCookie, assertHeaderSafe, TRUNCATED_MSG, INVALID_MSG };
