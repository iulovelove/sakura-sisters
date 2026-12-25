// 轻量任务卡: one card per delegated job (title / assignee / expected
// output / acceptance checklist / status / checkpoint / event timeline).
// Deliberately NOT a kanban: no scoring dispatch, no claim pool, no
// cross-channel board — Takagi leads, a card just keeps the contract.
// JSON store in data/, tmp+rename writes at 0600, like lib/shared.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SISTER_IDS = ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'];
const SISTER_NAMES = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛', lingshuang: '凌霜', mingyue: '溟月' };
const STATUSES = ['pending', 'doing', 'waiting', 'done', 'blocked'];
const STATUS_LABELS = { pending: '待派', doing: '进行', waiting: '等老公',
  done: '完成', blocked: '阻塞' };
const MAX_TITLE = 120, MAX_TEXT = 4000, MAX_ACCEPTANCE = 30, MAX_EVENTS = 200;

class TaskStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'tasks.json');
    this.dataDir = dataDir;
    this.tasks = [];
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.tasks)) throw new Error('bad shape');
        const seen = new Set();
        this.tasks = parsed.tasks.map(normalizeTask)
          .filter(t => t && !seen.has(t.id) && seen.add(t.id));
      } catch { quarantineFile(this.file); this.tasks = []; }
    }
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tasks: this.tasks }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  list({ status, assignee } = {}) {
    return this.tasks
      .filter(t => (!status || t.status === status) &&
        (!assignee || t.assignee === assignee))
      .sort((a, b) => (a.status === 'done') - (b.status === 'done') ||
        String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  get(id) { return this.tasks.find(t => t.id === id) || null; }
  // Idempotent create: a retry / double-click with the same key returns
  // the original card instead of dealing a second one.
  create({ title, assignee, expectedOutput, acceptance, status,
    idempotencyKey, actor, reason } = {}) {
    const key = cleanKey(idempotencyKey);
    if (key) {
      const existing = this.tasks.find(t => t.idempotencyKey === key);
      if (existing) return { task: existing, duplicate: true };
    }
    const cleanTitle = String(title ?? '').trim().slice(0, MAX_TITLE);
    if (!cleanTitle) throw new Error('任务标题不能为空');
    const now = new Date().toISOString();
    const task = {
      id: crypto.randomUUID(), title: cleanTitle,
      assignee: cleanAssignee(assignee),
      expectedOutput: String(expectedOutput ?? '').trim().slice(0, MAX_TEXT),
      acceptance: cleanAcceptance(acceptance),
      status: cleanStatus(status, 'pending'),
      checkpoint: '', checkpointAt: null,
      idempotencyKey: key, createdBy: cleanActor(actor),
      createdAt: now, updatedAt: now, events: [],
    };
    pushEvent(task, 'created', task.createdBy, reason,
      task.assignee ? `负责人：${SISTER_NAMES[task.assignee]}` : '未派');
    this.tasks.push(task); this.save();
    return { task, duplicate: false };
  }
  // patch: {title, assignee, expectedOutput, acceptance, status,
  //         checkpoint, acceptanceId+done, claim, actor, reason}
  // Every real change lands on the append-only event timeline with the
  // actor and (optional) reason; no-op patches add no event.
  update(id, patch = {}) {
    const task = this.get(id);
    if (!task) return null;
    const actor = cleanActor(patch.actor);
    const reason = cleanReason(patch.reason);
    // ---- validate EVERYTHING before mutating anything ----
    const plan = {};
    if (patch.title !== undefined) {
      plan.title = String(patch.title).trim().slice(0, MAX_TITLE);
      if (!plan.title) throw new Error('任务标题不能为空');
    }
    if (patch.expectedOutput !== undefined)
      plan.expectedOutput = String(patch.expectedOutput ?? '').trim().slice(0, MAX_TEXT);
    if (patch.acceptance !== undefined)
      plan.acceptance = cleanAcceptance(patch.acceptance, task.acceptance);
    if (patch.claim) {
      plan.claimWho = cleanAssignee(patch.assignee);
      if (!plan.claimWho) throw new Error('认领时要选负责人');
    } else if (patch.assignee !== undefined) {
      plan.assignee = cleanAssignee(patch.assignee);
    }
    if (patch.status !== undefined) {
      plan.status = cleanStatus(patch.status, null);
      if (!plan.status) throw new Error('任务状态不对');
    }
    if (patch.checkpoint !== undefined)
      plan.checkpoint = String(patch.checkpoint ?? '').trim().slice(0, MAX_TEXT);
    if (patch.acceptanceId !== undefined) {
      const list = plan.acceptance || task.acceptance;
      plan.acceptanceItem = list.find(a => a.id === patch.acceptanceId) || null;
      if (!plan.acceptanceItem) throw new Error('验收条目不存在');
      plan.acceptanceDone = !!patch.done;
    }
    // ---- apply ----
    if (plan.title !== undefined) task.title = plan.title;
    if (plan.expectedOutput !== undefined) task.expectedOutput = plan.expectedOutput;
    if (plan.acceptance !== undefined) task.acceptance = plan.acceptance;
    // Claim = take ownership: set assignee, and a 待派 card starts moving.
    if (plan.claimWho) {
      const who = plan.claimWho;
      if (task.assignee !== who || task.status === 'pending') {
        task.assignee = who;
        if (task.status === 'pending') task.status = 'doing';
        pushEvent(task, 'claimed', actor, reason, `${SISTER_NAMES[who]} 认领`);
      }
    } else if (plan.assignee !== undefined) {
      const who = plan.assignee;
      if (who !== task.assignee) {
        task.assignee = who;
        pushEvent(task, who ? 'claimed' : 'status', actor, reason,
          who ? `转派给 ${SISTER_NAMES[who]}` : '取消负责人');
      }
    }
    if (plan.status !== undefined && plan.status !== task.status) {
      const from = task.status;
      task.status = plan.status;
      pushEvent(task, plan.status === 'blocked' ? 'blocked' : 'status', actor, reason,
        `${STATUS_LABELS[from]} → ${STATUS_LABELS[plan.status]}`);
    }
    if (plan.checkpoint !== undefined) {
      const cp = plan.checkpoint;
      if (cp && cp !== task.checkpoint) {
        task.checkpoint = cp;
        task.checkpointAt = new Date().toISOString();
        pushEvent(task, 'checkpoint', actor, reason, cp.slice(0, 200));
      }
    }
    if (plan.acceptanceItem) {
      const item = plan.acceptanceItem;
      const done = plan.acceptanceDone;
      if (done !== item.done) {
        item.done = done;
        item.doneAt = done ? new Date().toISOString() : null;
        item.doneBy = done ? actor : null;
        pushEvent(task, 'acceptance', actor, reason,
          `${done ? '勾选' : '取消勾选'}验收：${item.text}`);
      }
    }
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }
}
function quarantineFile(file) {
  try {
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, dest);
    return dest;
  } catch { return null; }
}
function normalizeTask(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  if (typeof t.id !== 'string' || !t.id) return null;
  const title = String(t.title ?? '').trim().slice(0, MAX_TITLE);
  if (!title) return null;
  const dateStr = v => (typeof v === 'string' && v ? v : new Date(0).toISOString());
  return { id: t.id, title, assignee: cleanAssignee(t.assignee),
    expectedOutput: String(t.expectedOutput ?? '').trim().slice(0, MAX_TEXT),
    status: cleanStatus(t.status, 'pending'),
    acceptance: cleanAcceptance(Array.isArray(t.acceptance) ? t.acceptance : []),
    events: (Array.isArray(t.events) ? t.events : [])
      .filter(e => e && typeof e === 'object' && !Array.isArray(e)).slice(-MAX_EVENTS),
    checkpoint: String(t.checkpoint ?? '').slice(0, MAX_TEXT),
    checkpointAt: typeof t.checkpointAt === 'string' ? t.checkpointAt : null,
    idempotencyKey: cleanKey(t.idempotencyKey),
    createdBy: cleanActor(t.createdBy),
    createdAt: dateStr(t.createdAt), updatedAt: dateStr(t.updatedAt) };
}
function pushEvent(task, type, actor, reason, detail) {
  task.events.push({ id: crypto.randomUUID(), type, actor: cleanActor(actor),
    reason: cleanReason(reason), detail: String(detail || '').slice(0, 500),
    at: new Date().toISOString() });
  if (task.events.length > MAX_EVENTS)
    task.events = task.events.slice(-MAX_EVENTS);
}
function cleanAssignee(v) { return SISTER_IDS.includes(v) ? v : null; }
function cleanStatus(v, fallback) { return STATUSES.includes(v) ? v : fallback; }
function cleanKey(v) {
  const s = String(v ?? '').trim().slice(0, 128);
  return s || null;
}
function cleanActor(v) { return String(v ?? '').trim().slice(0, 40) || '老公'; }
function cleanReason(v) { return String(v ?? '').trim().slice(0, 500); }
// Acceptance arrives as strings (one per line from the form) or items;
// editing the list keeps done-state for items that survive by id/text.
function cleanAcceptance(v, previous = []) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split('\n');
  const out = [];
  const usedIds = new Set();
  const usedPrev = new Set();
  for (const item of raw.slice(0, MAX_ACCEPTANCE)) {
    const text = String(typeof item === 'string' ? item : item?.text ?? '')
      .trim().slice(0, 300);
    if (!text) continue;
    // A previous item can be inherited once only, and ids in the
    // result are unique even if the input repeats an id or a text.
    let prev = previous.find(a => a.id === item?.id && !usedPrev.has(a.id)) ||
      previous.find(a => a.text === text && !usedPrev.has(a.id));
    if (prev) usedPrev.add(prev.id);
    let id = prev?.id || (typeof item?.id === 'string' && item.id) ||
      crypto.randomUUID();
    if (usedIds.has(id)) { id = crypto.randomUUID(); prev = null; }
    usedIds.add(id);
    out.push({ id,
      text, done: !!(item?.done ?? prev?.done),
      doneAt: item?.doneAt ?? prev?.doneAt ?? null,
      doneBy: item?.doneBy ?? prev?.doneBy ?? null });
  }
  return out;
}
// Structured text bubble for the group chat (no new bubble type): the
// assignee is @-mentioned so routing wakes only her; unassigned cards
// go to everyone under the current group mode.
function formatTaskCard(task) {
  const lines = [`${task.assignee ? '@' + SISTER_NAMES[task.assignee] + ' ' : ''}📋 任务卡：${task.title}`];
  lines.push(`负责人：${task.assignee ? SISTER_NAMES[task.assignee] : '未派'} · 状态：${STATUS_LABELS[task.status] || task.status}`);
  if (task.expectedOutput) lines.push(`期望产出：${task.expectedOutput}`);
  if (task.acceptance?.length) {
    lines.push('验收标准：');
    for (const a of task.acceptance) lines.push(`- [${a.done ? 'x' : ' '}] ${a.text}`);
  }
  if (task.checkpoint) lines.push(`检查点：${task.checkpoint}`);
  lines.push('做完/卡住时在「共享 → 任务卡」更新状态与检查点，验收逐条勾。');
  lines.push('[打开任务卡列表](/#tasks)');
  return lines.join('\n');
}

module.exports = { TaskStore, formatTaskCard, STATUSES, STATUS_LABELS,
  SISTER_IDS, SISTER_NAMES };
