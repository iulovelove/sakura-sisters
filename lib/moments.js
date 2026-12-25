// Moments （朋友圈） store: sister/老公 posts with text + images (+voice),
// likes and comments. Persisted in data/moments.json with atomic writes
// (tmp + fsync + rename, .bak kept); a corrupt file is quarantined,
// never silently overwritten. Media bytes live in data/moments-media/
// (copied from uploads at post time so the 24h upload TTL can't eat
// a posted photo); this store only keeps media metadata.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const AUTHORS = ['me', 'takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const MAX_POSTS = 500;
const MAX_TEXT = 2000;
const MAX_COMMENT = 500;
const MAX_IMAGES = 9;

function quarantineFile(file) {
  try {
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, dest);
    return dest;
  } catch { return null; }
}
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function normalizeMedia(m) {
  if (!isObj(m) || typeof m.id !== 'string' || !/^[0-9a-f-]{36}$/.test(m.id)) return null;
  const kind = ['image', 'audio'].includes(m.kind) ? m.kind : null;
  if (!kind) return null;
  return { id: m.id, kind, mime: String(m.mime || '').slice(0, 120),
    name: String(m.name || 'file').slice(0, 200) };
}
function normalizeComment(c) {
  if (!isObj(c) || typeof c.id !== 'string' || !c.id) return null;
  if (!AUTHORS.includes(c.author)) return null;
  const text = String(c.text || '').trim().slice(0, MAX_COMMENT);
  if (!text) return null;
  return { id: c.id, author: c.author, text,
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date(0).toISOString() };
}
function normalizePost(p) {
  if (!isObj(p) || typeof p.id !== 'string' || !p.id) return null;
  if (!AUTHORS.includes(p.author)) return null;
  const media = (Array.isArray(p.media) ? p.media : []).map(normalizeMedia).filter(Boolean)
    .slice(0, MAX_IMAGES + 1);
  const text = String(p.text || '').slice(0, MAX_TEXT);
  if (!text.trim() && !media.length) return null;
  return { id: p.id, author: p.author, text, media,
    likes: [...new Set((Array.isArray(p.likes) ? p.likes : [])
      .filter(a => AUTHORS.includes(a)))],
    comments: (Array.isArray(p.comments) ? p.comments : [])
      .map(normalizeComment).filter(Boolean).slice(-200),
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date(0).toISOString() };
}

class MomentsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'moments.json');
    this.mediaDir = path.join(dataDir, 'moments-media');
    this.posts = [];
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (!isObj(parsed) || !Array.isArray(parsed.posts)) throw new Error('bad shape');
        const seen = new Set();
        this.posts = parsed.posts.map(normalizePost).filter(p => p && !seen.has(p.id) && seen.add(p.id));
      } catch {
        quarantineFile(this.file);
        this.posts = [];
      }
    }
    this.posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ posts: this.posts }, null, 2));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (fs.existsSync(this.file)) { try { fs.copyFileSync(this.file, this.file + '.bak'); } catch {} }
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }
  list({ author = null, before = null, limit = 30 } = {}) {
    let out = this.posts;
    if (author && AUTHORS.includes(author)) out = out.filter(p => p.author === author);
    if (before) out = out.filter(p => p.createdAt < before);
    const n = Math.min(100, Math.max(1, Number(limit) || 30));
    return out.slice(0, n);
  }
  get(id) { return this.posts.find(p => p.id === id) || null; }
  create({ author, text, media } = {}) {
    if (!AUTHORS.includes(author)) throw new Error('请选择发动态的人');
    const cleanMedia = (Array.isArray(media) ? media : []).map(normalizeMedia).filter(Boolean);
    const images = cleanMedia.filter(m => m.kind === 'image');
    const audios = cleanMedia.filter(m => m.kind === 'audio');
    if (images.length > MAX_IMAGES) throw new Error(`图片最多 ${MAX_IMAGES} 张`);
    if (audios.length > 1) throw new Error('语音最多一条');
    const cleanText = String(text || '').trim().slice(0, MAX_TEXT);
    if (!cleanText && !cleanMedia.length) throw new Error('动态内容为空');
    const post = { id: crypto.randomUUID(), author, text: cleanText,
      media: [...images, ...audios], likes: [], comments: [],
      createdAt: new Date().toISOString() };
    this.posts.unshift(post);
    // Cap: drop oldest beyond MAX_POSTS (media files pruned by caller
    // via returned pruned list so bytes don't leak).
    const pruned = this.posts.splice(MAX_POSTS);
    this.save();
    return { post, pruned };
  }
  toggleLike(id, author) {
    if (!AUTHORS.includes(author)) throw new Error('请选择点赞的人');
    const post = this.get(id);
    if (!post) return null;
    const i = post.likes.indexOf(author);
    if (i >= 0) post.likes.splice(i, 1); else post.likes.push(author);
    this.save();
    return post;
  }
  addComment(id, { author, text } = {}) {
    if (!AUTHORS.includes(author)) throw new Error('请选择评论的人');
    const clean = String(text || '').trim().slice(0, MAX_COMMENT);
    if (!clean) throw new Error('评论内容为空');
    const post = this.get(id);
    if (!post) return null;
    const comment = { id: crypto.randomUUID(), author, text: clean,
      createdAt: new Date().toISOString() };
    post.comments.push(comment);
    if (post.comments.length > 200) post.comments = post.comments.slice(-200);
    this.save();
    return { post, comment };
  }
  deleteComment(id, commentId) {
    const post = this.get(id);
    if (!post) return null;
    const before = post.comments.length;
    post.comments = post.comments.filter(c => c.id !== commentId);
    if (post.comments.length === before) return null;
    this.save();
    return post;
  }
  deletePost(id) {
    const i = this.posts.findIndex(p => p.id === id);
    if (i < 0) return null;
    const [post] = this.posts.splice(i, 1);
    this.save();
    return post;
  }
  mediaMeta(mediaId) {
    for (const p of this.posts)
      for (const m of p.media) if (m.id === mediaId) return m;
    return null;
  }
}

module.exports = { MomentsStore, AUTHORS, MAX_IMAGES };
