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
const friends = new Map(AUTHORS.map(id => [id, AUTHORS.filter(a => a !== id)]));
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
// 存量清理：内部报错文案曾被当评论落库，加载时直接滤掉不展示。
const RAW_ERROR_RE = /还没登录\s*Codex|codex login|device-auth|DEEPSEEK_API_KEY|服务器上跑|还没配置[^。]*API key|环境变量里配/;
function normalizeComment(c) {
  if (!isObj(c) || typeof c.id !== 'string' || !c.id) return null;
  if (!AUTHORS.includes(c.author)) return null;
  const text = String(c.text || '').trim().slice(0, MAX_COMMENT);
  if (!text || RAW_ERROR_RE.test(text)) return null;
  return { id: c.id, author: c.author, text,
    ...(typeof c.clientKey === 'string' && c.clientKey ? { clientKey: c.clientKey.slice(0, 128) } : {}),
    // 楼中楼：回复哪条评论 + 被回复人快照（原评论删了也能显示「回复 X」）
    ...(typeof c.replyToId === 'string' && c.replyToId ? { replyToId: c.replyToId.slice(0, 64) } : {}),
    ...(AUTHORS.includes(c.replyToAuthor) ? { replyToAuthor: c.replyToAuthor } : {}),
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date(0).toISOString() };
}
function normalizePost(p) {
  if (!isObj(p) || typeof p.id !== 'string' || !p.id) return null;
  if (!AUTHORS.includes(p.author)) return null;
  const media = (Array.isArray(p.media) ? p.media : []).map(normalizeMedia).filter(Boolean)
    .slice(0, MAX_IMAGES + 1);
  let text = String(p.text || '').slice(0, MAX_TEXT);
  if (RAW_ERROR_RE.test(text)) text = '';
  if (!text.trim() && !media.length) return null;
  return { id: p.id, author: p.author, text, media,
    ...(typeof p.clientKey === 'string' && p.clientKey ? { clientKey: p.clientKey.slice(0, 128) } : {}),
    likes: [...new Set((Array.isArray(p.likes) ? p.likes : [])
      .filter(a => AUTHORS.includes(a)))],
    // 点赞时间（朋友圈提醒红点用）；旧数据没有就按动态时间算
    likesAt: Object.fromEntries(Object.entries(isObj(p.likesAt) ? p.likesAt : {})
      .filter(([a, t]) => AUTHORS.includes(a) && typeof t === 'string')
      .map(([a, t]) => [a, t.slice(0, 40)])),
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
    require('./storage').atomicWrite(this.file, JSON.stringify({ posts: this.posts }, null, 2), true);
  }
  list({ viewer = 'me', author = null, before = null, limit = 30 } = {}) {
    if (!friends.has(viewer) || (author && !AUTHORS.includes(author))) return [];
    let out = this.posts.filter(p => p.author === viewer || friends.get(viewer).includes(p.author));
    if (author && AUTHORS.includes(author)) out = out.filter(p => p.author === author);
    if (before) out = out.filter(p => p.createdAt < before);
    const n = Math.min(100, Math.max(1, Number(limit) || 30));
    return out.slice(0, n);
  }
  get(id) { return this.posts.find(p => p.id === id) || null; }
  findByClientKey(key) {
    if (!key) return null;
    return this.posts.find(p => p.clientKey === key) || null;
  }
  create({ author, text, media, clientKey } = {}) {
    const key = typeof clientKey === 'string' ? clientKey.trim().slice(0, 128) : '';
    if (key) {
      const existing = this.findByClientKey(key);
      if (existing) return { post: existing, pruned: [], duplicate: true };
    }
    if (!AUTHORS.includes(author)) throw new Error('请选择发动态的人');
    const cleanMedia = (Array.isArray(media) ? media : []).map(normalizeMedia).filter(Boolean);
    const images = cleanMedia.filter(m => m.kind === 'image');
    const audios = cleanMedia.filter(m => m.kind === 'audio');
    if (images.length > MAX_IMAGES) throw new Error(`图片最多 ${MAX_IMAGES} 张`);
    if (audios.length > 1) throw new Error('语音最多一条');
    const cleanText = String(text || '').trim().slice(0, MAX_TEXT);
    if (RAW_ERROR_RE.test(cleanText)) throw new Error('这条动态没发出去，稍后再试');
    if (!cleanText && !cleanMedia.length) throw new Error('动态内容为空');
    const post = { id: crypto.randomUUID(), author, text: cleanText,
      media: [...images, ...audios], likes: [], comments: [],
      ...(key ? { clientKey: key } : {}),
      createdAt: new Date().toISOString() };
    this.posts.unshift(post);
    // Cap: drop oldest beyond MAX_POSTS (media files pruned by caller
    // via returned pruned list so bytes don't leak).
    const pruned = this.posts.splice(MAX_POSTS);
    this.save();
    return { post, pruned, duplicate: false };
  }
  // Idempotent like-set for 502-safe retries (toggle would flip back).
  setLike(id, author, liked) {
    if (!AUTHORS.includes(author)) throw new Error('请选择点赞的人');
    const post = this.get(id);
    if (!post) return null;
    const has = post.likes.includes(author);
    post.likesAt = post.likesAt || {};
    if (liked && !has) { post.likes.push(author); post.likesAt[author] = new Date().toISOString(); }
    if (!liked && has) {
      post.likes = post.likes.filter(a => a !== author);
      delete post.likesAt[author];
    }
    this.save();
    return post;
  }
  toggleLike(id, author) {
    if (!AUTHORS.includes(author)) throw new Error('请选择点赞的人');
    const post = this.get(id);
    if (!post) return null;
    return this.setLike(id, author, !post.likes.includes(author));
  }
  addComment(id, { author, text, clientKey, replyToId } = {}) {
    if (!AUTHORS.includes(author)) throw new Error('请选择评论的人');
    const clean = String(text || '').trim().slice(0, MAX_COMMENT);
    if (!clean) throw new Error('评论内容为空');
    if (RAW_ERROR_RE.test(clean)) throw new Error('这条评论没发出去，稍后再试');
    const post = this.get(id);
    if (!post) return null;
    const key = typeof clientKey === 'string' ? clientKey.trim().slice(0, 128) : '';
    if (key) {
      const existing = post.comments.find(c => c.clientKey === key);
      if (existing) return { post, comment: existing, duplicate: true };
    }
    // 楼中楼：replyToId 必须指向本动态已有评论，否则按普通评论处理
    // （不报错丢评论）；被回复人存快照。
    const parent = replyToId
      ? post.comments.find(c => c.id === String(replyToId).slice(0, 64)) : null;
    const comment = { id: crypto.randomUUID(), author, text: clean,
      ...(key ? { clientKey: key } : {}),
      ...(parent ? { replyToId: parent.id, replyToAuthor: parent.author } : {}),
      createdAt: new Date().toISOString() };
    post.comments.push(comment);
    if (post.comments.length > 200) post.comments = post.comments.slice(-200);
    this.save();
    return { post, comment };
  }
  deleteComment(id, commentId) {
    const post = this.get(id);
    if (!post) return null;
    const original = post.comments;
    const before = original.length;
    post.comments = post.comments.filter(c => c.id !== commentId);
    if (post.comments.length === before) return null;
    try { this.save(); } catch (e) { post.comments = original; throw e; }
    return post;
  }
  deletePost(id) {
    const i = this.posts.findIndex(p => p.id === id);
    if (i < 0) return null;
    const [post] = this.posts.splice(i, 1);
    try { this.save(); } catch (e) { this.posts.splice(i, 0, post); throw e; }
    return post;
  }
  // 朋友圈提醒：新动态 / 赞我 / 评我 / 回复我（口径同 sakura.momentsNotify）
  notifications(viewer = 'me', since = 0) {
    if (!AUTHORS.includes(viewer)) return [];
    return require('../public/sakura').momentsNotify(this.posts, viewer, Number(since) || 0);
  }
  mediaMeta(mediaId) {
    for (const p of this.posts)
      for (const m of p.media) if (m.id === mediaId) return m;
    return null;
  }
}

module.exports = { MomentsStore, AUTHORS, MAX_IMAGES };
