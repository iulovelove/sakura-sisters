const assert = require('assert');
const media = require('../lib/media');
const muse = require('../lib/muse');
const { renderMarkdown, stripMarkdown, escapeHtml } = require('../public/markdown');

// classification
assert.strictEqual(media.classifyMediaKind('x.png', null), 'image');
assert.strictEqual(media.classifyMediaKind('x', 'video/mp4'), 'video');
assert.strictEqual(media.classifyMediaKind('voice.webm', 'audio/webm'), 'audio');
assert.strictEqual(media.classifyMediaKind('a.pdf', null), 'document');
assert.strictEqual(media.classifyMediaKind('data:image/png;base64,xx'), 'image');
assert.strictEqual(media.inferMime('a.MOV'), 'video/quicktime');
assert.strictEqual(media.detectMimeFromMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');

// daemon path normalization / traversal guard
assert.strictEqual(media.normalizeDaemonRelPath('sandbox://workspace/a/b.png'), 'workspace/a/b.png');
assert.strictEqual(media.normalizeDaemonRelPath('/fs/raw/workspace/x.mp4'), 'workspace/x.mp4');
assert.strictEqual(media.normalizeDaemonRelPath('/home/hatch/workspace/y.jpg'), 'workspace/y.jpg');
assert.strictEqual(media.normalizeDaemonRelPath('../etc/passwd'), null);
assert.strictEqual(media.normalizeDaemonRelPath('workspace/../secret'), null);
assert.strictEqual(media.normalizeDaemonRelPath('a\\b.png'), null);

// upload path + chunk math
assert.match(media.buildUploadRelPath('我的 照片!.png', 2), /^workspace\/user\/files\/_+2_[0-9a-f]{6}\.png$/);
assert.deepStrictEqual(media.chunkPlan(0), [{ index: 0, offset: 0, length: 0, overwrite: true, append: false }]);
const plan = media.chunkPlan(262144 * 2 + 5);
assert.strictEqual(plan.length, 3);
assert.strictEqual(plan[2].length, 5);
assert.strictEqual(plan[0].overwrite, true); assert.strictEqual(plan[1].append, true);

// daemon payload extraction
const payload = Buffer.from(JSON.stringify({ result: { data_base64: Buffer.from('hello').toString('base64'), mime_type: 'text/plain' } }));
assert.strictEqual(media.extractDaemonPayload(payload, 100).bytes.toString(), 'hello');
assert.strictEqual(media.extractDaemonPayload(Buffer.alloc(200), 100), null);

// candidate collection: structured + markdown + bracket + plain path, dedup, user-upload filter
const entry = { payload: { role: 'assistant', content: [
  { type: 'image', path: 'workspace/out/pic.png', mime_type: 'image/png' },
  { type: 'video', url: 'https://cdn.example.com/v.mp4' },
  { type: 'audio', data_base64: 'AAAA', mime_type: 'audio/mpeg', filename: 'voice.mp3' },
  { type: 'file_ref', path: 'workspace/user/files/uploaded_0_abc.png' },
], display_text: '看图 ![图](sandbox://workspace/out/pic.png) 和 [video: video/mp4 workspace/out/clip.mp4] 以及 workspace/out/song.mp3' } };
const cands = media.collectMediaCandidates(entry);
const kinds = cands.map(c => c.kind).sort();
assert.deepStrictEqual(kinds, ['audio', 'audio', 'image', 'video', 'video'], JSON.stringify(cands));
assert(!cands.some(c => c.source.path?.includes('user/files')), 'user upload leaked');
assert.strictEqual(media.stripMediaPlaceholders('hi ![x](sandbox://workspace/a.png) [image: image/png workspace/b.png] bye'), 'hi   bye');

// approvals parse + embedded
const approvals = muse.parseApprovals({ pending_approvals: [
  { approval_id: 'a1', status: 'pending', display: { title: '运行命令', summary: 'ls -la' },
    decision_options: ['allow_once', 'allow_always', 'deny'], message_revision: 3 },
  { approval_id: 'a2', status: 'approved' },
]});
assert.strictEqual(approvals.length, 1);
assert.strictEqual(approvals[0].summary, '运行命令：ls -la');
assert.deepStrictEqual(approvals[0].options.map(o => o.decision), ['allow_once', 'allow_always', 'deny']);
assert.strictEqual(approvals[0].messageRevision, 3);
const embedded = muse.extractEmbeddedApproval({ payload: { approval: { approval_id: 'x9', title: '发邮件' } } });
assert.strictEqual(embedded.approvalId, 'x9');

// markdown safety + rendering
const html = renderMarkdown('# 标题\n\n**粗** 和 `code` <script>alert(1)</script>\n\n```js\nconst a = "<b>";\n```\n\n- 一\n- 二\n\n[链接](https://example.com) [坏](javascript:alert(1))');
assert(html.includes('<h3>标题</h3>'));
assert(html.includes('<strong>粗</strong>'));
assert(!html.includes('<script>'), 'xss leak');
assert(html.includes('&lt;script&gt;'));
assert(html.includes('copy-code'));
assert(html.includes('href="https://example.com"'));
assert(!html.includes('javascript:'));
assert.strictEqual(escapeHtml('<a>'), '&lt;a&gt;');
assert.strictEqual(stripMarkdown('**你好** [世界](https://x.com)'), '你好 世界');

console.log('media/markdown/approval unit tests OK');
