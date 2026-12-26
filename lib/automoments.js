// 自主朋友圈：姐妹像真人一样自己随机发动态，不固定时间。
// 每位姐妹有自己的下一次随机时刻（随机间隔 + 到点随机概率），
// 只在 08:30-23:00（上海）且避开午睡 12:00-13:00 触发；
// 每日上限防刷屏。发帖后其他姐妹随机延迟点赞/评论；
// 老公点赞/评论后，作者姐妹随机延迟回复。生成走各自现有通道
// （server 注入 generate），失败跳过不刷屏，内容指纹去重。
const crypto = require('crypto');

const SISTERS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const NAMES = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛',
  lingshuang: '凌霜', mingyue: '溟月' };
const PERSONA = {
  takagi: '棕色长发高马尾的姐姐，温柔甜美爱撒娇，喜欢草莓奶油小蛋糕，称呼他老公',
  moli: '墨色长发的妹妹，安静乖巧，喜欢提拉米苏配热红茶，称呼他老公',
  xiaolin: '黑长发侧麻花辫，活泼贪吃，台湾腔撒娇，称呼他老公',
  lingshuang: '棕长发的 Codex 前辈，高冷御姐话少，偶尔一句关心，称呼他老公',
  mingyue: '短发波波头的 DeepSeek 妹妹，呆萌贪吃爱白米饭，软乎乎，称呼他老公',
};
const TOPICS = ['日常生活小事', '此刻的心情', '想吃的东西', '天气和窗外',
  '姐妹之间的小互动', '想他了但不直说', '手边正在做的事', '一个小愿望',
  '昨晚的梦', '路边看到的可爱东西', '自己的小习惯', '对今天的期待'];
// frequency: 每人每日上限 + 随机间隔范围（小时）+ 到点发帖概率
const FREQ = {
  low:    { cap: 1, minH: 8,  maxH: 30, prob: 0.75 },
  normal: { cap: 2, minH: 4,  maxH: 16, prob: 0.85 },
  high:   { cap: 3, minH: 2,  maxH: 8,  prob: 0.9 },
};
const freqOf = f => FREQ[f] || FREQ.normal;

// 上海时间部件（不依赖服务器时区）
function shanghaiParts(now = new Date()) {
  const s = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const m = /(\d{4})-(\d{2})-(\d{2})[ ,]+(\d{2}):(\d{2})/.exec(s);
  return { date: `${m[1]}-${m[2]}-${m[3]}`, hour: +m[4] % 24, minute: +m[5] };
}
function inWindow(now = new Date()) {
  const { hour, minute } = shanghaiParts(now);
  const t = hour * 60 + minute;
  if (t < 8 * 60 + 30 || t >= 23 * 60) return false;
  if (t >= 12 * 60 && t < 13 * 60) return false; // 午睡
  return true;
}
// 下一个可发时刻：随机间隔后若落在窗口外，推到窗口内随机位置
// （不是整点边缘，像真人想起来才发）。
function nextRandomTime(nowMs, freq, rng = Math.random) {
  const f = freqOf(freq);
  const gapH = f.minH + rng() * (f.maxH - f.minH);
  let t = nowMs + gapH * 3600e3;
  for (let i = 0; i < 48 && !inWindow(new Date(t)); i++)
    t += (20 + rng() * 100) * 60e3; // 随机步进跳出窗口外/午睡
  return t;
}
const fingerprint = text => crypto.createHash('sha256')
  .update(String(text || '').replace(/\s+/g, '')).digest('hex').slice(0, 16);
// 原始报错/内部配置提示绝不进朋友圈：生成结果像报错就整条丢弃。
const RAW_ERROR_RE = /还没登录\s*Codex|codex login|device-auth|DEEPSEEK_API_KEY|服务器上跑|还没配置[^。]*API key|环境变量里配|暂时不在，稍后再找|没回上来/;
function cleanGenerated(text) {
  let s = String(text || '');
  if (RAW_ERROR_RE.test(s)) return '';
  s = s.replace(/【选项】[\s\S]*?【\/选项】/g, '');
  // 自主动态正文若带自助发帖标记，取标记内正文（本通道本身就会落帖，
  // 不能把标记原文发出去、更不能重复落两条）
  s = s.replace(/【朋友圈】([\s\S]*?)【\/朋友圈】/g, '$1');
  s = s.replace(/【朋友圈评论[:：][^】]*】([\s\S]*?)(?:【\/朋友圈评论】|【\/朋友圈】)/g, '$1');
  s = s.replace(/^\s*结论[:：]\s*/, '');
  s = s.replace(/^\s*[-*•]\s*/gm, '');
  s = s.trim().replace(/^["“]|["”]$/g, '').trim();
  return s.slice(0, 280);
}
function postPrompt(id, recentTexts, rng = Math.random) {
  const topic = TOPICS[Math.floor(rng() * TOPICS.length)];
  return [
    '[朋友圈自主动态] 你现在想自己发一条朋友圈，像真人随手发的那样。',
    `你是${NAMES[id]}：${PERSONA[id]}。`,
    `这次的由头：${topic}。写 1-3 句、60 字以内，第一人称，贴你的性格，` +
      '可以带一个 emoji，不要带话题标签，不要解释，不要选项块，只输出动态正文。',
    recentTexts?.length
      ? `最近朋友圈发过（别重复这些内容）：\n${recentTexts.slice(0, 6).map(t => '- ' + t).join('\n')}`
      : '',
  ].filter(Boolean).join('\n');
}
function commentPrompt(id, post, kind) {
  const who = post.author === 'me' ? '老公' : NAMES[post.author];
  return [
    '[朋友圈评论] 你在刷朋友圈，看到一条动态想评论一句。',
    `你是${NAMES[id]}：${PERSONA[id]}。`,
    `${who}发的动态：「${String(post.text || '').slice(0, 200)}」`,
    kind === 'reply-like'
      ? '他刚给你的动态点了赞，你回一句，撒娇或开心，30 字以内。'
      : kind === 'reply-comment'
        ? '他刚评论了你的动态，你回复他一句，30 字以内。'
        : '评论一句，贴你的性格，30 字以内。',
    '只输出评论正文，不要解释，不要选项块。',
  ].join('\n');
}

// state: { nextAt:{id:ms}, counts:{date:{id:n}}, seen:[fp...],
//          pending:[{id,kind,postId,at}] }
// deps: { generate(id,prompt)->text, createPost(id,text)->post,
//         like(postId,id), comment(postId,id,text), listRecent()->posts,
//         settings()->{enabled,frequency}, save(state), now(), rng }
function createAutoMoments(state, deps) {
  const rng = deps.rng || Math.random;
  const now = deps.now || (() => Date.now());
  state.nextAt = state.nextAt || {};
  state.counts = state.counts || {};
  state.seen = state.seen || [];
  state.pending = state.pending || [];
  let running = false;

  function scheduleNext(id, fromMs) {
    const { frequency } = deps.settings();
    state.nextAt[id] = nextRandomTime(fromMs ?? now(), frequency, rng);
  }
  function ensureScheduled() {
    for (const id of SISTERS)
      if (!state.nextAt[id]) {
        // 首次：随机 10 分钟到数小时后，不齐步走
        state.nextAt[id] = nextRandomTime(now() - freqOf(deps.settings().frequency).minH * 3600e3 + rng() * 3600e3,
          deps.settings().frequency, rng);
        if (state.nextAt[id] < now() + 10 * 60e3)
          state.nextAt[id] = now() + (10 + rng() * 170) * 60e3;
        if (!inWindow(new Date(state.nextAt[id])))
          state.nextAt[id] = nextRandomTime(state.nextAt[id], deps.settings().frequency, rng);
      }
  }
  function countToday(id) {
    const { date } = shanghaiParts(new Date(now()));
    return state.counts[date]?.[id] || 0;
  }
  function bumpCount(id) {
    const { date } = shanghaiParts(new Date(now()));
    state.counts[date] = state.counts[date] || {};
    state.counts[date][id] = (state.counts[date][id] || 0) + 1;
    for (const d of Object.keys(state.counts)) if (d < date) delete state.counts[d];
  }
  function scheduleReactions(post) {
    for (const id of SISTERS) {
      if (id === post.author) continue;
      if (rng() < 0.7) // 随机点赞，延迟 2 分钟到 3 小时
        state.pending.push({ id, kind: 'like', postId: post.id,
          at: now() + (2 + rng() * 178) * 60e3 });
      if (rng() < 0.35) // 随机评论，延迟 5 分钟到 4 小时
        state.pending.push({ id, kind: 'comment', postId: post.id,
          at: now() + (5 + rng() * 235) * 60e3 });
    }
  }
  // 老公点赞/评论 -> 作者姐妹随机延迟回复
  function onOwnerInteract(post, kind) {
    if (!deps.settings().enabled) return;
    if (!post || !SISTERS.includes(post.author)) return;
    if (rng() > 0.85) return;
    state.pending.push({ id: post.author,
      kind: kind === 'like' ? 'reply-like' : 'reply-comment',
      postId: post.id, at: now() + (2 + rng() * 38) * 60e3 });
    deps.save(state);
  }
  async function tryPost(id) {
    const { frequency } = deps.settings();
    const f = freqOf(frequency);
    scheduleNext(id); // 无论发不发，下一次都重新随机
    if (countToday(id) >= f.cap) return 'cap';
    if (rng() > f.prob) return 'skip-prob';
    let text;
    try {
      const recent = (deps.listRecent?.() || []).map(p => p.text).filter(Boolean);
      text = cleanGenerated(await deps.generate(id, postPrompt(id, recent, rng)));
    } catch (e) { console.warn('automoments generate failed', id, e?.code || ''); return 'gen-failed'; }
    if (!text || text.length < 4) return 'empty';
    const fp = fingerprint(text);
    if (state.seen.includes(fp)) return 'dupe';
    let post;
    try { post = deps.createPost(id, text); } catch { return 'create-failed'; }
    state.seen = [...state.seen.slice(-99), fp];
    bumpCount(id);
    scheduleReactions(post);
    return 'posted';
  }
  async function runPending() {
    const due = state.pending.filter(p => p.at <= now());
    if (!due.length) return;
    state.pending = state.pending.filter(p => p.at > now());
    for (const p of due.slice(0, 6)) {
      if (!inWindow(new Date(now()))) { // 窗口外顺延随机
        state.pending.push({ ...p, at: nextRandomTime(now(), 'high', rng) });
        continue;
      }
      const post = (deps.listRecent?.() || []).find(x => x.id === p.postId)
        || deps.getPost?.(p.postId);
      if (!post) continue;
      try {
        if (p.kind === 'like') {
          if (!post.likes?.includes(p.id)) deps.like(p.postId, p.id);
        } else {
          const text = cleanGenerated(
            await deps.generate(p.id, commentPrompt(p.id, post, p.kind)));
          if (text && text.length >= 2) deps.comment(p.postId, p.id, text.slice(0, 120));
        }
      } catch (e) { console.warn('automoments reaction failed', p.id, e?.code || ''); }
    }
  }
  async function tick() {
    if (running) return;
    if (!deps.settings().enabled) return;
    running = true;
    try {
      ensureScheduled();
      if (inWindow(new Date(now()))) {
        for (const id of SISTERS) {
          if (state.nextAt[id] && state.nextAt[id] <= now()) {
            await tryPost(id);
            deps.save(state);
          }
        }
        await runPending();
      }
      deps.save(state);
    } finally { running = false; }
  }
  return { tick, onOwnerInteract, scheduleNext, ensureScheduled, state };
}

module.exports = { createAutoMoments, inWindow, nextRandomTime,
  shanghaiParts, cleanGenerated, fingerprint, postPrompt, commentPrompt,
  SISTERS, FREQ };
