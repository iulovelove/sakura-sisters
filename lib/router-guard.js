// 群聊路由防环（借鉴 muse-hub 的机制，不抄代码）：
// 1) 纯 ack 不唤醒 2) 每姐妹自动回复冷却 3) 自动续聊 hop 上限
// 4) 真人发言取消排队中的自动续聊 5) 路由决策落库 + (消息指纹,姐妹) 唯一键幂等重放。
// 只约束姐妹触发的自动续聊；老公发言永不拦截。决策记录只存指纹不存原文。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULTS = {
  cooldownMs: 3000,   // 每姐妹两次自动续聊派发的最短间隔（延迟派发，不丢消息）
  maxHops: 4,         // 结构化模式最多 2 跳（接力/指挥官），留余量防无结构续聊成环
  maxDecisions: 2000, // 决策记录封顶，超了丢最旧的
  decisionTtlMs: 7 * 24 * 3600e3,
};

// 纯礼貌确认词表：整条消息剥掉 @提及/标点/表情后，必须能被这些词完全切分，
// 才算纯 ack。「收到，我先去查一下」切不完 -> 不是 ack，照常唤醒。
const ACK_TOKENS = [
  '好的好的', '是的是的', '对对对', '行行行', '嗯嗯嗯',
  '收到啦', '收到了', '知道啦', '知道了', '明白了', '了解了', '没问题',
  '谢谢啦', '辛苦了', '可以的', '就这样', '没意见',
  '收到', '好的', '好哒', '好嘞', '好呀', '好喔', '明白', '了解', '谢谢',
  '辛苦', '嗯嗯', '哦哦', '是的', '对的', '可以', '同意', '安排',
  '好', '嗯', '哦', '行', '对', '是',
  'thankyou', 'thanks', 'okay', 'gotit', 'roger', 'alright', 'sure', 'yes', 'ok', 'copy',
].sort((a, b) => b.length - a.length);

function isPureAck(text) {
  const raw = String(text || '');
  if (/[?？]/.test(raw)) return false; // 含问号是真提问，永远放行
  const stripped = raw
    .replace(/@[A-Za-z]+|@[一-鿿]{1,4}/g, '') // @提及不算内容
    .toLowerCase()
    .replace(/[\s，。！!、；;：:,.~～…·\-—_()（）【】[\]"'“”‘’「」『』]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2764}]/gu, ''); // 表情/符号
  if (!stripped || stripped.length > 24) return false;
  let rest = stripped;
  while (rest) {
    const token = ACK_TOKENS.find(t => rest.startsWith(t));
    if (!token) return false;
    rest = rest.slice(token.length);
  }
  return true;
}

// 消息指纹：同一轮次 + 阶段 + 触发者 + 触发文本 -> 同一指纹。
// 只存哈希，决策文件里不落聊天原文。
function fingerprint(parts) {
  return crypto.createHash('sha256')
    .update(parts.map(p => String(p ?? '')).join('\n')).digest('hex').slice(0, 32);
}

class RouterGuard {
  // dataDir 为 null 时只用内存（测试）；否则决策落 data/router-decisions.json，
  // 沿用现有 store 风格：tmp 写 + rename、0600。
  constructor(dataDir, opts = {}) {
    this.opts = { ...DEFAULTS,
      ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v != null)) };
    this.file = dataDir ? path.join(dataDir, 'router-decisions.json') : null;
    this.dataDir = dataDir;
    this.decisions = {};       // `${fingerprint}:${sisterId}` -> decision
    this.lastAutoAt = {};      // sisterId -> 上次自动续聊派发时间（冷却）
    this.generation = 0;       // 老公每发一条新消息 +1，旧轮次的自动续聊作废
    this.pending = new Map();  // key -> AbortController（排队中、尚未派发的自动续聊）
    if (this.file) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (parsed && typeof parsed.decisions === 'object') this.decisions = parsed.decisions;
        if (parsed && typeof parsed.lastAutoAt === 'object') this.lastAutoAt = parsed.lastAutoAt;
      } catch {}
      this.prune(Date.now());
    }
  }
  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(
        { decisions: this.decisions, lastAutoAt: this.lastAutoAt }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {}
  }
  prune(now) {
    const entries = Object.entries(this.decisions)
      .filter(([, d]) => now - (d.at || 0) < this.opts.decisionTtlMs)
      .sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    this.decisions = Object.fromEntries(entries.slice(-this.opts.maxDecisions));
  }

  // 老公发言：取消所有排队中的自动续聊，旧轮次尚未派发的续聊凭 generation 作废。
  // 返回新 generation，本轮自动续聊带上它才不会被自己误杀。
  humanSpoke() {
    this.generation += 1;
    let cancelled = 0;
    for (const controller of this.pending.values()) {
      try { controller.abort(); cancelled += 1; } catch {}
    }
    this.pending.clear();
    return { generation: this.generation, cancelled };
  }
  // 登记一条排队中的自动续聊；派发真正开始后调用返回的函数注销
  // （已派发的不取消，避免消息已送达却报错误）。
  registerPending(key, controller) {
    this.pending.set(key, controller);
    return () => { if (this.pending.get(key) === controller) this.pending.delete(key); };
  }
  // 自动续聊真正派发时记冷却起点。
  noteAutoDispatch(sisterId, now = Date.now()) {
    this.lastAutoAt[sisterId] = now;
    this.save();
  }

  // 路由决策。trigger: 'human'（老公触发，永不拦截）| 'auto'（姐妹触发的续聊）。
  // ackSuppress=false 用于「每位都在回应老公原话」的结构化阶段（如接力后续、
  // 指挥官执行）：前一位纯确认不该吞掉后面姐妹对老公的回复；ack 刹车只用于
  // 汇总类阶段与无结构续聊。
  decide({ trigger = 'auto', sisterId, stage = '', hop = 0, triggerText = '',
    sourceSisterIds = [], roundKey = '', generation = null, ackSuppress = true,
    hasAttachments = false, now = Date.now() } = {}) {
    const fp = fingerprint([roundKey, stage, sourceSisterIds.join(','), triggerText]);
    const key = `${fp}:${sisterId}`;
    const prior = this.decisions[key];
    if (prior) return { ...prior, replayed: true }; // 幂等重放：返回旧决策，不重复派发

    let allow = true, reason = 'ok', delayMs = 0;
    if (trigger !== 'human') {
      if (generation != null && generation < this.generation) {
        allow = false; reason = 'human-priority'; // 老公已发新消息，旧续聊作废
      } else if (sourceSisterIds.length === 1 && sourceSisterIds[0] === sisterId) {
        allow = false; reason = 'self-loop'; // 自己触发自己
      } else if (hop > this.opts.maxHops) {
        allow = false; reason = 'max-hops';
      } else if (ackSuppress && !hasAttachments && isPureAck(triggerText)) {
        allow = false; reason = 'pure-ack';
      } else {
        const last = this.lastAutoAt[sisterId] || 0;
        const wait = last + this.opts.cooldownMs - now;
        if (wait > 0) { delayMs = wait; reason = 'cooldown-delay'; } // 延迟不丢弃
      }
    }
    const decision = { key, fingerprint: fp, sisterId, trigger, stage, hop,
      allow, reason, delayMs, generation, at: now };
    this.decisions[key] = decision;
    this.prune(now);
    this.save();
    return { ...decision, replayed: false };
  }
}

module.exports = { RouterGuard, isPureAck, fingerprint, DEFAULTS };
