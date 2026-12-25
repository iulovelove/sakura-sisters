// 小凛群聊图片不显示 regression: sister-sent images are separate
// history entries (resources / shown-item) after the text bubble and
// often never appear on the delta stream. sendChat must emit this
// turn's history media synchronously before returning (the old
// fire-and-forget raced SSE close; the normal streamed path never
// emitted it at all), exactly once. Group cache must heal missing
// media from history on reopen.
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const muse = require('../lib/muse');
const cache = require('../public/cache');

const IMG = 'workspace/imagine_media/media-generation-0-81e84332-d16e-4a0f-abaa-fd4653d406fb.webp';
const CAPTION = '老公，我也想你啦。先给你小凛这一张，站直的，饼干分你一半。';

function historyJson(entries) {
  return { status: 200, json: { chat_events: entries } };
}
function entry(seq, role, payload, extra = {}) {
  return { seq, role, message_id: 'm' + seq, payload: { role, seq, ...payload }, ...extra };
}
// History shaped like the real one: user, text bubble with resources,
// shown-item image entry, trailing text.
function xiaolinHistory() {
  return historyJson([
    entry(784, 'user', { content: '想你们了 一人发一张图片' }),
    entry(790, 'assistant', { content: CAPTION },
      { resources: [{ label: '小凛 ' + IMG, uri: 'sandbox://' + IMG }] }),
    entry(791, 'assistant', { kind: 'image', image_path: IMG, display_text: '小凛' }),
    entry(792, 'assistant', { content: '我去叫姐姐们也一人发一张，凑齐给你。' }),
  ]);
}

(async () => {
  // 1) Streamed text only (no media event live) + image in history:
  //    onMedia fires exactly once, before sendChat resolves.
  {
    const lines = [
      { event: 'agent.status', payload: { activity_code: 'tool_working' } },
      { event: 'delta.message_start', payload: {} },
      { event: 'delta.text_append', payload: { text: CAPTION } },
      { event: 'delta.message_done', payload: {} },
    ];
    const queue = lines.map(l => ({ type: 'chunk', streamId: 2,
      data: Buffer.from(JSON.stringify(l) + '\n'), endBody: false }));
    const conn = { nextStreamId: 2, send() {},
      async nextEvent() { if (queue.length) return queue.shift();
        await new Promise(r => setTimeout(r, 15));
        const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
      async unary() { return xiaolinHistory(); } };
    const media = [];
    const reply = await muse.sendChat(conn, 'sess1', '想你们了 一人发一张图片', {
      timeoutMs: 20000, settleMs: 200, shortSettleMs: 200, reconcileGraceMs: 10,
      onMedia: m => media.push(m) });
    assert(reply.includes('饼干分你一半'), 'reply text complete: ' + reply);
    assert.strictEqual(media.length, 1,
      'history image emitted exactly once before return: ' + JSON.stringify(media));
    assert.strictEqual(media[0].kind, 'image');
    assert(media[0].source.path.endsWith('.webp'));
  }

  // 2) Live media event + same image in history: still exactly once.
  {
    const lines = [
      { event: 'delta.message_start', payload: {} },
      { event: 'delta.text_append', payload: { text: CAPTION } },
      { event: 'delta.presentation', payload: { kind: 'image', image_path: IMG } },
      { event: 'delta.message_done', payload: {} },
    ];
    const queue = lines.map(l => ({ type: 'chunk', streamId: 2,
      data: Buffer.from(JSON.stringify(l) + '\n'), endBody: false }));
    const conn = { nextStreamId: 2, send() {},
      async nextEvent() { if (queue.length) return queue.shift();
        await new Promise(r => setTimeout(r, 15));
        const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
      async unary() { return xiaolinHistory(); } };
    const media = [];
    await muse.sendChat(conn, 'sess1', '想你们了 一人发一张图片', {
      timeoutMs: 20000, settleMs: 200, shortSettleMs: 200, reconcileGraceMs: 10,
      onMedia: m => media.push(m) });
    assert.strictEqual(media.length, 1, 'live + history copy deduped to one');
  }

  // 3) Media-only reply in history (no caption): returns, no timeout.
  {
    const conn = { nextStreamId: 2, send() {},
      async nextEvent() { await new Promise(r => setTimeout(r, 15));
        const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; },
      async unary() { return historyJson([
        entry(1, 'user', { content: '发张图' }),
        entry(2, 'assistant', { kind: 'image', image_path: IMG, display_text: '小凛' }),
      ]); } };
    const media = [];
    const reply = await muse.sendChat(conn, 'sess1', '发张图', {
      timeoutMs: 5000, historyPollMs: 30, onMedia: m => media.push(m) });
    assert.strictEqual(reply, '小凛'); // shown-item title text, image attached
    assert.strictEqual(media.length, 1, 'media-only image emitted');
  }

  // 4) Group cache heal: text-only bubble + history caption/image ->
  //    one bubble, one image; healing twice changes nothing.
  {
    const group = [
      { who: 'me', text: '想你们了 一人发一张图片', clientMsgId: 't1', ts: 1000 },
      { who: 'xiaolin', text: CAPTION + '\n\n我去叫姐姐们也一人发一张，凑齐给你。',
        turnId: 't1', ts: 2000 },
    ];
    const history = [
      { role: 'assistant', id: 'srv-790', seq: 790, text: CAPTION,
        media: [{ kind: 'image', name: 'x.webp',
          source: { type: 'daemon', path: IMG } }] },
      { role: 'assistant', id: 'srv-791', seq: 791, text: '小凛',
        media: [{ kind: 'image', name: 'x.webp',
          source: { type: 'daemon', path: IMG } }] },
    ];
    const { messages, changed } = cache.healGroupMediaMessages(group, 'xiaolin', history);
    assert.strictEqual(messages.length, 2, 'no extra bubble');
    assert.strictEqual(messages[1].media.length, 1, 'exactly one image healed in');
    assert.deepStrictEqual(changed, [1]);
    const again = cache.healGroupMediaMessages(messages, 'xiaolin', history);
    assert.strictEqual(again.messages[1].media.length, 1, 're-heal keeps one');
    assert.strictEqual(again.changed.length, 0, 're-heal is a no-op');
    // another sister's history never attaches to 小凛's bubble
    const wrong = cache.healGroupMediaMessages(group, 'moli', history);
    assert.strictEqual(wrong.changed.length, 0);
  }

  // 5) Frontend wiring: heal on group enter + after group send,
  //    stage-scoped group media, cursor overlap for late image entries.
  const app = read('public/app.js');
  assert(app.includes('healGroupMedia(); // images that only exist in history'),
    'group enter heals missing media');
  assert(app.includes("if (sentView === 'group') healGroupMedia(true);"),
    'after group send heals missing media');
  assert(app.includes("groupMedia[d.id + ':' + (d.stage || '')]"),
    'group media scoped by sister+stage');
  assert(app.includes('after_seq=${cursor.maxSeq - 1000}'),
    'history cursor overlaps so late image entries are fetched');
  const museSrc = read('lib/muse.js');
  assert(!museSrc.includes('function emitHistoryExtras'),
    'fire-and-forget media extras removed');
  assert(museSrc.includes('emitTurnMedia(lastTurn)'),
    'normal streamed path emits turn media before return');

  console.log('group-media.test.js OK');
})().catch(e => { console.error(e); process.exit(1); });
