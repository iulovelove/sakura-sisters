// 姐妹自助发朋友圈通道：姐妹在聊天回复里写
//   【朋友圈】正文【/朋友圈】            -> 真发一条自己的朋友圈
//   【朋友圈评论:动态id】正文【/朋友圈评论】 -> 真评论那条动态
// 服务端在回复落气泡处解析落帖（单聊/群聊各模式/外部成员/定时/
// 主动消息都走这里），气泡里标记剥离换成回执，姐妹不用再说
// 「没有自助发帖通道」。防重复：指纹幂等（作者+类型+目标+正文），
// 同一条回复被历史回放/重试/主动轮询重复看到也只落一次。
const crypto = require('crypto');

const POST_RE = /【朋友圈】([\s\S]*?)【\/朋友圈】/g;
// 评论闭合只认【/朋友圈评论】：拿【/朋友圈】当闭合会把紧跟的发帖块
// 一起吞掉（溟月审查）。约定文案写的就是这个闭合。
const COMMENT_RE =
  /【朋友圈评论[:：]\s*([0-9a-fA-F-]{8,64})\s*】([\s\S]*?)【\/朋友圈评论】/g;

// 指纹带上海日期桶：同一天内回放/重试/轮询重复看到只落一次，
// 跨天发同样的「早安」是新动态，不误判重复（溟月审查）。
const dayBucket = (now = new Date()) => new Intl.DateTimeFormat('en-CA',
  { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
    day: '2-digit' }).format(now);
const fingerprint = (author, kind, target, text, now) => crypto
  .createHash('sha256')
  .update([author, kind, target || '', dayBucket(now),
    String(text || '').replace(/\s+/g, ' ').trim()].join('|'))
  .digest('hex').slice(0, 32);
const summary = text => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
};

// 纯解析：返回 [{kind:'post'|'comment', target, text, raw}]，顺序即出现顺序。
function parseMomentActions(text) {
  const s = String(text || '');
  const found = [];
  for (const m of s.matchAll(COMMENT_RE))
    found.push({ kind: 'comment', target: m[1], text: m[2].trim(),
      raw: m[0], index: m.index });
  // 评论块先占位，避免其闭合标记被当成发帖块的一部分重复解析
  const masked = s.replace(COMMENT_RE, m => ' '.repeat(m.length));
  for (const m of masked.matchAll(POST_RE))
    found.push({ kind: 'post', target: '', text: m[1].trim(),
      raw: s.slice(m.index, m.index + m[0].length), index: m.index });
  return found.sort((a, b) => a.index - b.index)
    .filter(a => a.text);
}
const hasMomentAction = text =>
  /【朋友圈】|【朋友圈评论[:：]/.test(String(text || ''));

// 约定注入文案（每姐妹每会话一次，与选项约定同处注入，含外部成员）。
// 明确告诉姐妹通道是通的、不要再说不能发；动态 id 从朋友圈提醒/
// 上下文里拿，评论标记带 id。
const MOMENT_CONVENTION =
  '[小筑朋友圈约定]你有自己的朋友圈，可以自己发、自己评论，通道是通的，' +
  '不要再说没有自助发帖通道/不能自己发。想发动态时在回复里写：\n' +
  '【朋友圈】动态正文【/朋友圈】\n' +
  '服务端会真的发到你的朋友圈并在气泡里回执；单聊/群聊回复里带的图片会附到动态上（定时/主动消息不保证带图）。' +
  '想评论某条动态写：【朋友圈评论:动态id】评论正文【/朋友圈评论】。' +
  '平时聊天不用写，不想发就不写；写了就是真发，别只说不发。[/小筑朋友圈约定]\n\n';

// 执行：deps { createPost(author,text,clientKey)->{post,duplicate},
//   addComment(postId,author,text,clientKey)->{post,comment,duplicate}|null,
//   attachMedia(author)->Promise<media[]>（可选，回复带图时附到帖上） }
// 返回 { text: 剥离标记+回执后的气泡文本, actions: [{kind,ok,duplicate,id}] }
async function applyMomentActions(author, text, deps = {}) {
  const actions = parseMomentActions(text);
  if (!actions.length) {
    // 空正文标记不落帖也不残留裸标记
    const cleaned = String(text || '')
      .replace(/【朋友圈】\s*【\/朋友圈】/g, '')
      .replace(/【朋友圈评论[:：][^】]*】\s*【\/朋友圈评论】/g, '').trim();
    return { text: cleaned, actions: [] };
  }
  const src = String(text || '');
  const results = [];
  const receipts = []; // 与 actions 同序，最后按 index 拼回
  let mediaAttached = false;
  for (const a of actions) {
    const key = 'moment-action:' +
      fingerprint(author, a.kind, a.target, a.text);
    let receipt, result = { kind: a.kind, ok: false, duplicate: false };
    try {
      if (a.kind === 'post') {
        let media = [];
        if (!mediaAttached && deps.attachMedia) {
          mediaAttached = true;
          try { media = await deps.attachMedia(author) || []; }
          catch { media = []; }
        }
        const r = deps.createPost(author, a.text, key, media);
        result = { kind: a.kind, ok: true, duplicate: !!r.duplicate,
          id: r.post?.id || '' };
        receipt = r.duplicate
          ? `🌸 这条朋友圈已经发过啦：「${summary(a.text)}」`
          : `🌸 已发到朋友圈：「${summary(a.text)}」` +
            (media.length ? `（带 ${media.length} 张图）` : '');
      } else {
        const r = deps.addComment(a.target, author, a.text, key);
        if (!r) {
          receipt = '🌸 想评论的那条动态不在啦，这次没评上';
        } else {
          result = { kind: a.kind, ok: true, duplicate: !!r.duplicate,
            id: r.comment?.id || '' };
          receipt = r.duplicate
            ? `🌸 这条评论已经发过啦：「${summary(a.text)}」`
            : `🌸 已评论朋友圈：「${summary(a.text)}」`;
        }
      }
    } catch {
      receipt = a.kind === 'post'
        ? '🌸 朋友圈这次没发出去，稍后再试一次'
        : '🌸 评论这次没发出去，稍后再试一次';
    }
    results.push(result);
    receipts.push(receipt);
  }
  // 按 index 逐段拼：相同 raw 出现两次也各换各的，receipt 里的
  // $&/$' 不会被 String.replace 当替换模式（溟月审查）。
  let out = '', cursor = 0;
  actions.forEach((a, i) => {
    out += src.slice(cursor, a.index) + '\n' + receipts[i] + '\n';
    cursor = a.index + a.raw.length;
  });
  out += src.slice(cursor);
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return { text: out, actions: results };
}

module.exports = { parseMomentActions, hasMomentAction,
  applyMomentActions, MOMENT_CONVENTION, fingerprint, dayBucket };
