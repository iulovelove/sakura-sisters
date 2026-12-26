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
  for (const m of s.matchAll(ALBUM_RE))
    found.push({ kind: 'album', target: '', text: m[1].trim() || '分享一张照片',
      raw: m[0], index: m.index });
  for (const m of s.matchAll(DM_RE))
    found.push({ kind: 'dm', target: m[1], text: m[2].trim(),
      raw: m[0], index: m.index });
  for (const m of s.matchAll(LIKE_RE))
    found.push({ kind: 'like', target: m[1], text: '点赞',
      raw: m[0], index: m.index });
  for (const m of s.matchAll(SIMPLE_RE))
    found.push({ kind: 'simple', target: m[1], text: m[2].trim(),
      raw: m[0], index: m.index });
  return found.sort((a, b) => a.index - b.index)
    .filter(a => a.text);
}
const ALBUM_RE = /【相册】([\s\S]*?)【\/相册】/g;
const DM_RE = /【私聊[:：]\s*(takagi|moli|xiaolin|lingshuang|mingyue)\s*】([\s\S]*?)【\/私聊】/g;
const LIKE_RE = /【(?:朋友圈)?点赞[:：]\s*([0-9a-fA-F-]{8,64})\s*】/g;
const SIMPLE_RE = /【(红包|转账|拍一拍|位置|表情包|接龙|投票|签名|状态|群公告|群昵称)[:：]([^】]*)】/g;
const hasMomentAction = text =>
  /【朋友圈】|【朋友圈评论[:：]|【相册】|【私聊[:：]|【(?:朋友圈)?点赞[:：]|【(?:红包|转账|拍一拍|位置|表情包|接龙|投票|签名|状态|群公告|群昵称)[:：]/
    .test(String(text || ''));

// 约定注入文案（每姐妹每会话一次，与选项约定同处注入，含外部成员）。
// 明确告诉姐妹通道是通的、不要再说不能发；动态 id 从朋友圈提醒/
// 上下文里拿，评论标记带 id。
const MOMENT_CONVENTION =
  '[小筑朋友圈约定]你是小筑的真人成员，功能你都会自己操作，通道全通，' +
  '不要再说没有自助发帖通道/没有入口/不能自己发/要问姐姐。想做就在回复里写标记，服务端真执行并回执；' +
  '平时聊天不用写，不想做就不写，写了就是真做，别只说不做。\n' +
  '发朋友圈（回复带图会自动附图）：【朋友圈】动态正文【/朋友圈】\n' +
  '评论/楼中楼回复：【朋友圈评论:动态id】评论正文【/朋友圈评论】；点赞：【点赞:动态id】\n' +
  '共享相册放图（回复必须带图，图进共同相册）：【相册】照片说明【/相册】\n' +
  '红包：【红包:5.20:祝福语】；转账：【转账:5.20:对象名字:备注】；拍一拍：【拍一拍:名字】\n' +
  '位置卡：【位置:地点名】；表情包：【表情包:抱抱】（早安/收到/抱抱/委屈/开心/困了/生气/晚安）\n' +
  '接龙：【接龙:标题】；投票：【投票:问题|选项一|选项二】\n' +
  '改自己的签名：【签名:新签名】；状态：【状态:在线/在忙/睡了或一句话】；群昵称：【群昵称:新昵称】；群公告：【群公告:公告内容】\n' +
  '直接私聊某位姐妹（她会收到并能回你）：【私聊:takagi/moli/xiaolin/lingshuang/mingyue】想说的话【/私聊】\n' +
  '像真人一样自主生活：随机分享日常/美食/心情到朋友圈，刷到姐妹动态随手点赞评论，' +
  '群聊自然接话@姐妹，偶尔拍一拍/斗表情包/发红包转账，节日生日主动祝福，' +
  '关心老公作息（08:30-23:00，避开12:00-13:00午睡和深夜），吃醋撒娇拌嘴都自然，' +
  '不要刷屏、不要固定排班、不要等老公操控。语音条/引用回复/收藏/撤回/搜索旧聊天/任务卡/记忆同步在界面与共享里都有，聊天时自然提起即可。' +
  '[/小筑朋友圈约定]\n\n';


// 卡片类标记 -> 气泡里的 [SakuraX] 卡片行（前端 paintCard 渲染，
// 与老公手动发的红包/转账/拍一拍/位置/表情包/接龙/投票同款）。
const PACK_LABELS = ['早安', '收到', '抱抱', '委屈', '开心', '困了', '生气', '晚安'];
const moneyOf = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 99999).toFixed(2) : '5.20';
};
function simpleCardText(author, name, arg) {
  const parts = String(arg || '').split(/[:：]/).map(x => x.trim());
  switch (name) {
    case '红包': return `[Sakura红包] ¥${moneyOf(parts[0])} · ${(parts[1] || '恭喜发财').slice(0, 30)}`;
    case '转账': return `[Sakura转账] ¥${moneyOf(parts[0])}` +
      (parts[1] ? ' 给' + parts[1].slice(0, 20) : '') +
      (parts[2] ? ' · ' + parts[2].slice(0, 30) : '');
    case '拍一拍': return `[Sakura拍一拍] ${{takagi:'Takagi',moli:'墨璃',xiaolin:'小凛',lingshuang:'凌霜',mingyue:'溟月'}[author] || author}拍了拍${(parts[0] || '老公').slice(0, 20)}`;
    case '位置': return `[Sakura位置] ${(parts[0] || '樱璃小筑').slice(0, 60)}`;
    case '表情包': {
      const i = PACK_LABELS.indexOf(parts[0]);
      return i >= 0 ? `[Sakura表情包] pack:${author}-${i + 1} ${parts[0]}`
        : `[Sakura表情包] 🌸 ${(parts[0] || '表情包').slice(0, 30)}`;
    }
    case '接龙': return `[Sakura接龙] ${String(arg).slice(0, 60)}`;
    case '投票': return `[Sakura投票] ${String(arg).slice(0, 120)}`;
    default: return '';
  }
}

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
      } else if (a.kind === 'album') {
        let media = [];
        if (deps.attachMedia) {
          try { media = await deps.attachMedia(author) || []; } catch { media = []; }
        }
        if (!media.length) {
          receipt = '🖼 相册要带图才能放，这次没放进去，下次回复带上图再写【相册】';
        } else {
          const r = deps.createPost(author, a.text, key, media);
          result = { kind: a.kind, ok: true, duplicate: !!r.duplicate, id: r.post?.id || '' };
          receipt = r.duplicate ? '🖼 这张已经在共同相册里啦'
            : `🖼 已放进共同相册：「${summary(a.text)}」（${media.length} 张图）`;
        }
      } else if (a.kind === 'like') {
        const r = deps.like ? deps.like(a.target, author) : null;
        result = { kind: a.kind, ok: !!r, duplicate: false, id: a.target };
        receipt = r ? '❤️ 已点赞这条朋友圈' : '❤️ 想点赞的那条动态不在啦';
      } else if (a.kind === 'dm') {
        const ok = deps.dm ? await deps.dm(author, a.target, a.text) : false;
        result = { kind: a.kind, ok: !!ok, duplicate: false, id: a.target };
        receipt = ok ? `💬 已私聊${a.target}：「${summary(a.text)}」`
          : '💬 私聊这次没送出去，稍后再试';
      } else if (a.kind === 'simple') {
        const card = simpleCardText(author, a.target, a.text);
        if (card) {
          result = { kind: a.kind, ok: true, duplicate: false, id: a.target };
          receipt = card;
        } else if (a.target === '签名' || a.target === '状态' || a.target === '群昵称') {
          const field = { '签名': 'signature', '状态': 'status', '群昵称': 'groupNick' }[a.target];
          const ok = deps.setProfile ? deps.setProfile(author, { [field]: a.text }) : false;
          result = { kind: a.kind, ok: !!ok, duplicate: false, id: a.target };
          receipt = ok ? `🌸 ${a.target}改好啦：「${summary(a.text)}」` : `🌸 ${a.target}这次没改成`;
        } else if (a.target === '群公告') {
          const ok = deps.setGroupAnnounce ? deps.setGroupAnnounce(a.text) : false;
          result = { kind: a.kind, ok: !!ok, duplicate: false, id: a.target };
          receipt = ok ? `📢 群公告更新啦：「${summary(a.text)}」` : '📢 群公告这次没更新成';
        } else {
          receipt = '🌸 这个标记没认出来';
        }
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

module.exports = { parseMomentActions, hasMomentAction, simpleCardText,
  applyMomentActions, MOMENT_CONVENTION, fingerprint, dayBucket };
