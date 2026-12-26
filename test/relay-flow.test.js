// Run the production relay loop and browser callbacks with a fake Muse transport.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const muse = require('../lib/muse');
const cache = require('../public/cache');
const read = p => fs.readFileSync(require.resolve(p), 'utf8');
const app = read('../public/app.js'), server = read('../server.js');
function part(src, start, end) {
  const i = src.indexOf(start), j = src.indexOf(end, i);
  assert(i >= 0 && j > i, start);
  return src.slice(i, j);
}
const noop = () => {};
const path = 'workspace/imagine_media/family.webp';
const targetSisters = ['takagi','moli','xiaolin'].map(id => ({ id, name: id }));
const events = [];
const text = '@Takagi @墨璃 @小凛 发合照';
const replies = { takagi: '大家都到齐啦，来拍合照。', moli: '这是五姐妹合照！', xiaolin: '我站在姐姐旁边。' };
async function upstream(id, sid, prompt, opts) {
  const history = [{ role: 'user', payload: { content: text } },
    { role: 'assistant', payload: { content: replies[id] } }];
  if (id === 'moli') history[1].payload.attachments = [
    { type: 'image', source: { type: 'daemon', path } }];
  const conn = { nextStreamId: 2, send: noop,
    async unary() { return { status: 200, json: { chat_events: history } }; },
    async nextEvent() {
      return { type: 'chunk', streamId: 2, endBody: true,
        data: Buffer.from(JSON.stringify({ event: 'delta.text_append',
          payload: { text: replies[id].slice(0, 4) } }) + '\n') };
    } };
  return muse.sendChat(conn, sid, prompt, { ...opts, timeoutMs: id === 'xiaolin' ? 0 : 200,
    reconcileGraceMs: 1 });
}
(async () => {
  const ctx = { muse, groupModes: require('../lib/groupmodes'), targetSisters, text,
    mode: 'relay', turnId: 'turn', roundKey: 'turn', roundGeneration: 1,
    sentSkillKeys: {}, body: {}, atts: [], queuedAborters: new Set(), clientGone: false,
    claim: {}, AbortController, routerGuard: { decide: () => ({ allow: true }),
      registerPending: noop, noteAutoDispatch: noop },
    canReceive: () => true, contextFor: () => ({ prefix: '', newlySent: [], commit: noop, rollback: noop }),
    sendChatQueued: upstream, recordOwnReply: noop,
    applySisterMomentActions: async (id, t) => t, recordUsage: noop, publicError: e => e.message, extras: { recordUsage: noop },
    sanitizeInternalMarkers: t => t, send: (event, data) => events.push({ event, data }) };
  await vm.runInNewContext('(async()=>{' + part(server, 'const priorReplies = [];', "} catch (e) {\n          send('error'") +
    '} catch(e){throw e} })()', ctx);
  const results = events.filter(e => e.event === 'result').map(e => e.data);
  assert.deepEqual(results.map(d => d.text || d.error), Object.values(replies));
  assert.equal(results[1].media[0].source.path, path);

  const nodes = {}, rows = [];
  const browser = { turnId: 'turn', modeSnapshot: 'relay', SistersCache: cache,
    stillHere: () => true, scheduleFollow: noop, scheduleGroupRecovery: noop,
    addRetryButton: noop, appendOptionCard: noop, mergeSentSkillKeys: noop, ttsOn: false,
    chatCache: { appendGroup(ms) { rows.splice(0, rows.length, ...cache.mergeMessages(rows, ms)); },
      getGroup: () => rows },
    addMsg(id, raw) { return nodes[id] = { raw, _wrap: { isConnected: true, dataset: {} },
      classList: { remove() { nodes[id].typing = false; } }, media: new Set() }; },
    setTyping(b) { b.typing = true; }, setBubble(b, raw) { b.raw = raw; },
    appendMedia(b, m) { b.media.add(m.source.path); } };
  const handlers = vm.runInNewContext(
    part(app,'function pushMediaUnique','\n}') + '\n}\n' +
    part(app,'const bubbles = {}; lastGroupReplies','const mention =') +
    part(app,'const bubbleFor = d =>','await sse(') +
    '({' + part(app,'phase: d => { if (stillHere())','\n      });') + '})', browser);
  handlers.status({ state: 'thinking' });
  for (const { event, data } of events) {
    if (event === 'media') continue; // lost media SSE, result must suffice
    if (event === 'result') nodes[data.id]._wrap.isConnected = false;
    handlers[event](data);
    if (event === 'result') {
      assert.equal(nodes[data.id].raw, replies[data.id]);
      assert(!nodes[data.id].typing);
    }
  }
  assert.equal(Object.keys(nodes).length, 3);
  assert(nodes.moli.media.has(path));
  const late = { ...results[1].media[0], key: 'late', source: { type: 'daemon', path: 'workspace/late.webp' } };
  for (const media of [results[1].media[0], late, late]) handlers.media({ id: 'moli', media });
  assert.equal(nodes.moli.media.size, 2);
  assert.equal(rows.find(m => m.who === 'moli').media.length, 2);
  assert.equal(rows.length, 3);
  const group = [{ who: 'me', clientMsgId: 'turn', text, ts: 10000 },
    { who: 'moli', turnId: 'turn', pendingReply: true, text: '', ts: 50000 }];
  const history = [{ role: 'user', text, ts: 15000 },
    { role: 'assistant', text: replies.moli, media: results[1].media }];
  const healed = cache.healGroupMediaMessages(group, 'moli', history).messages[1];
  assert.equal(healed.text, replies.moli);
  assert(!healed.pendingReply);
  assert.equal(healed.media[0].source.path, path);
  history[0].text = '其他轮次';
  assert(cache.healGroupMediaMessages(group, 'moli', history).messages[1].pendingReply);
  console.log('relay-flow OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
