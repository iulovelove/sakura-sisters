// 跨设备同步资料层：状态/签名/挂件/生日/群昵称（profiles）、群公告、
// 纪念日、表情收藏、节日皮肤、聊天背景、投票计票、在线状态手动覆盖。
// 以前全存浏览器 localStorage（换设备就没了），现在服务端 data/prefs.json
// 单文档 + 原子写（lib/storage，带 .bak），登录后接口读写，手机/网页一致。
// 本机 localStorage 只作即时渲染缓存 + 离线待同步队列，不再是真相源。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sakura = require('../public/sakura');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const PROFILE_IDS = [...SISTER_IDS, 'me'];
const VIEW_IDS = [...SISTER_IDS, 'group'];
const PRESENCE_KEYS = ['online', 'busy', 'sleep'];
const SKIN_KEYS = ['auto', ...sakura.SKINS.map(s => s.key)];
const BG_KEYS = sakura.CHAT_BGS.map(b => b.key);
// 可分区同步的顶层字段：前端只 PUT 改动的分区，别的设备改的分区不被冲掉。
const PREF_SECTIONS = ['profiles', 'anniversaries', 'stickers',
  'groupAnnounce', 'skin', 'uiSkin', 'chatBg', 'votes', 'statusOverrides'];

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const cleanStr = (v, max) =>
  (typeof v === 'string' ? v.trim().slice(0, max) : '');
// 生日/纪念日：月-日（可带年份），范围校验后统一成 MM-DD。
function cleanMonthDay(v) {
  const md = sakura.parseMonthDay(typeof v === 'string' ? v : '');
  if (!md || md.month < 1 || md.month > 12 || md.day < 1 || md.day > 31)
    return '';
  return String(md.month).padStart(2, '0') + '-' +
    String(md.day).padStart(2, '0');
}

function emptyPrefs() {
  return { profiles: {}, anniversaries: [], stickers: [],
    groupAnnounce: '', skin: 'auto', uiSkin: 'a', chatBg: {}, votes: {},
    statusOverrides: {} };
}

function normalizeProfile(p) {
  if (!isObj(p)) return null;
  const out = {};
  const status = cleanStr(p.status, 30);
  const signature = cleanStr(p.signature, 100);
  const pendant = sakura.PENDANTS.includes(p.pendant) ? p.pendant : '';
  const birthday = cleanMonthDay(p.birthday);
  const groupNick = cleanStr(p.groupNick, 20);
  const pokeSuffix = cleanStr(p.pokeSuffix, 20);
  if (status) out.status = status;
  if (signature) out.signature = signature;
  if (pendant) out.pendant = pendant;
  if (birthday) out.birthday = birthday;
  if (groupNick) out.groupNick = groupNick;
  if (pokeSuffix) out.pokeSuffix = pokeSuffix;
  return Object.keys(out).length ? out : null;
}

const SECTION_NORMALIZERS = {
  profiles(v) {
    const out = {};
    if (!isObj(v)) return out;
    for (const id of PROFILE_IDS) {
      const p = normalizeProfile(v[id]);
      if (p) out[id] = p;
    }
    return out;
  },
  anniversaries(v) {
    const out = [], seen = new Set();
    for (const a of Array.isArray(v) ? v : []) {
      if (!isObj(a)) continue;
      const title = cleanStr(a.title, 40);
      const date = cleanMonthDay(a.date);
      if (!title || !date) continue;
      let id = cleanStr(a.id, 64);
      if (!id || seen.has(id)) id = crypto.randomUUID();
      seen.add(id);
      out.push({ id, title, date });
      if (out.length >= 100) break;
    }
    return out;
  },
  stickers(v) {
    // 收藏表情两种：{emoji,label} 大表情 / {imageId,label} 自定义图片
    // 表情（文件在 data/stickers/，这里只存引用跨设备同步）。
    const out = [], seen = new Set();
    for (const s of Array.isArray(v) ? v : []) {
      if (!isObj(s)) continue;
      const emoji = cleanStr(s.emoji, 8);
      const label = cleanStr(s.label, 30);
      const imageId = /^[0-9a-f-]{36}$/.test(String(s.imageId || ''))
        ? String(s.imageId) : '';
      const key = (imageId ? 'img:' + imageId : emoji) + '\0' + label;
      if ((!emoji && !imageId) || seen.has(key)) continue;
      seen.add(key);
      out.push(imageId ? { imageId, label } : { emoji, label });
      if (out.length >= 200) break;
    }
    return out;
  },
  groupAnnounce: v => cleanStr(v, 120),
  skin: v => (SKIN_KEYS.includes(v) ? v : 'auto'),
  uiSkin: v => (['a','b','c'].includes(v) ? v : 'a'),
  chatBg(v) {
    const out = {};
    if (!isObj(v)) return out;
    for (const view of VIEW_IDS)
      if (BG_KEYS.includes(v[view]) && v[view]) out[view] = v[view];
    return out;
  },
  votes(v) {
    const out = {};
    if (!isObj(v)) return out;
    for (const [key, t] of Object.entries(v).slice(0, 100)) {
      if (!isObj(t) || !isObj(t.counts)) continue;
      const counts = {};
      for (const [opt, n] of Object.entries(t.counts).slice(0, 8)) {
        const name = cleanStr(opt, 30);
        const num = Math.floor(Number(n));
        if (name && Number.isFinite(num) && num > 0)
          counts[name] = Math.min(num, 9999);
      }
      const mine = cleanStr(t.mine, 30);
      if (Object.keys(counts).length || mine)
        out[String(key).slice(0, 300)] = { counts, mine };
    }
    return out;
  },
  statusOverrides(v) {
    const out = {};
    if (!isObj(v)) return out;
    for (const id of SISTER_IDS)
      if (PRESENCE_KEYS.includes(v[id])) out[id] = v[id];
    return out;
  },
};

// 整份规范化：未知字段丢弃，类型不对的分区回落到空值，永不抛错。
function normalizePrefs(input) {
  const src = isObj(input) ? input : {};
  const out = emptyPrefs();
  for (const section of PREF_SECTIONS)
    if (src[section] !== undefined)
      out[section] = SECTION_NORMALIZERS[section](src[section]);
  return out;
}

// 首次迁移合并：服务端已有值优先，本机旧值只补空缺 + 列表并集。
// 这样第二台设备带着旧 localStorage 第一次上来，不会冲掉第一台
// 已经同步好的资料，它独有的表情/纪念日也能并进来。
function mergePrefs(server, local) {
  const s = normalizePrefs(server), l = normalizePrefs(local);
  const out = emptyPrefs();
  for (const id of PROFILE_IDS) {
    const p = { ...(l.profiles[id] || {}), ...(s.profiles[id] || {}) };
    if (Object.keys(p).length) out.profiles[id] = p;
  }
  const annivSeen = new Set();
  for (const a of [...s.anniversaries, ...l.anniversaries]) {
    const key = a.id + '\0' + a.title + '\0' + a.date;
    const alt = a.title + '\0' + a.date;
    if (annivSeen.has(key) || annivSeen.has(alt)) continue;
    annivSeen.add(key); annivSeen.add(alt);
    out.anniversaries.push(a);
  }
  const stickerSeen = new Set();
  for (const st of [...s.stickers, ...l.stickers]) {
    const key = (st.imageId ? 'img:' + st.imageId : st.emoji) + '\0' + st.label;
    if (stickerSeen.has(key)) continue;
    stickerSeen.add(key);
    out.stickers.push(st);
  }
  out.groupAnnounce = s.groupAnnounce || l.groupAnnounce;
  out.uiSkin = s.uiSkin !== 'a' ? s.uiSkin : l.uiSkin;
  out.skin = s.skin !== 'auto' ? s.skin : l.skin;
  out.chatBg = { ...l.chatBg, ...s.chatBg };
  out.votes = { ...l.votes, ...s.votes };
  out.statusOverrides = { ...l.statusOverrides, ...s.statusOverrides };
  return out;
}

function quarantineFile(file) {
  try {
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, dest);
    return dest;
  } catch { return null; }
}

class PrefsStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'prefs.json');
    this.doc = emptyPrefs();
    this.revision = 0; // 0 = 从未写过（前端据此决定要不要迁移本机旧值）
    this.updatedAt = null;
    this.migratedDevices = [];
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (!isObj(parsed) || !isObj(parsed.prefs))
          throw new Error('bad shape');
        this.doc = normalizePrefs(parsed.prefs);
        this.revision = Math.max(0, Math.floor(Number(parsed.revision)) || 0);
        this.updatedAt = typeof parsed.updatedAt === 'string'
          ? parsed.updatedAt : null;
        this.migratedDevices = (Array.isArray(parsed.migratedDevices)
          ? parsed.migratedDevices : [])
          .filter(x => typeof x === 'string' && x.length <= 128).slice(-20);
      } catch { quarantineFile(this.file); }
    }
  }
  save() {
    require('./storage').atomicWrite(this.file, JSON.stringify({
      prefs: this.doc, revision: this.revision,
      updatedAt: this.updatedAt, migratedDevices: this.migratedDevices,
    }, null, 2), true);
  }
  get() {
    return { prefs: JSON.parse(JSON.stringify(this.doc)),
      revision: this.revision, updatedAt: this.updatedAt };
  }
  // 分区更新：只替换 body 里出现的分区，其余原样保留。
  update(sections) {
    if (!isObj(sections))
      throw Object.assign(new Error('资料格式不对'), { status: 400 });
    const present = PREF_SECTIONS.filter(s => sections[s] !== undefined);
    if (!present.length)
      throw Object.assign(new Error('没有要同步的资料'), { status: 400 });
    const next = { ...this.doc };
    for (const s of present)
      next[s] = SECTION_NORMALIZERS[s](sections[s]);
    this.doc = next;
    this.revision += 1;
    this.updatedAt = new Date().toISOString();
    this.save();
    return this.get();
  }
  // 本机旧值迁移：每台设备只合并一次（记 deviceId），之后再报上来
  // 的旧 localStorage 不会把已删除的表情/纪念日复活。
  migrate(deviceId, local) {
    const dev = typeof deviceId === 'string' && deviceId.length <= 128
      ? deviceId : '';
    if (dev && this.migratedDevices.includes(dev))
      return { ...this.get(), migrated: false, already: true };
    const merged = mergePrefs(this.doc, local);
    const changed = JSON.stringify(merged) !== JSON.stringify(this.doc);
    this.doc = merged;
    if (changed) {
      this.revision += 1;
      this.updatedAt = new Date().toISOString();
    }
    if (dev) this.migratedDevices = [...this.migratedDevices, dev].slice(-20);
    if (changed || dev) this.save();
    return { ...this.get(), migrated: true, changed };
  }
}

module.exports = { PrefsStore, normalizePrefs, mergePrefs, emptyPrefs,
  PREF_SECTIONS };
