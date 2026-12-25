const assert = require('assert');
const { renderMarkdown, stripMarkdown, sanitizeInternalMarkers } = require('../public/markdown');

const token = '[[hatch_widget:widget-985a2ab0-e6d3-465c-a8fb-24865a049b7b]]';

// sanitizer: complete token -> friendly placeholder, no raw token left
assert.strictEqual(
  sanitizeInternalMarkers(`要发语音吗？\n\n${token}`),
  '要发语音吗？\n\n「选项卡片 · 旧版文案未同步，直接打字回复即可」');
assert(!sanitizeInternalMarkers(token + token).includes('hatch_widget'));

// other internal markers
assert(!sanitizeInternalMarkers('[[hatch_media:abc-123]]').includes('hatch_'));
assert(!sanitizeInternalMarkers('[[widget:xyz]]').includes('widget:'));
assert(!sanitizeInternalMarkers('[credential:123e4567-e89b-12d3-a456-426614174000]').includes('credential'));

// streaming partial token (closing brackets not arrived yet) is dropped
assert.strictEqual(sanitizeInternalMarkers('好的\n\n[[hatch_widget:widget-985a2ab0'), '好的\n\n');
assert.strictEqual(sanitizeInternalMarkers('好的 [[hat'), '好的 ');
assert.strictEqual(sanitizeInternalMarkers('好的 [['), '好的 ');

// ordinary text untouched
assert.strictEqual(sanitizeInternalMarkers('普通 [[双括号]] 文本'), '普通 [[双括号]] 文本');
assert.strictEqual(sanitizeInternalMarkers(''), '');
assert.strictEqual(sanitizeInternalMarkers(null), '');

// render: chip HTML, no raw token, surrounding markdown intact
const html = renderMarkdown(`**早安**老公\n\n${token}`);
assert(html.includes('class="widget-chip"'), html);
assert(html.includes('选项卡片 · 旧版文案未同步，直接打字回复即可'), html);
assert(!html.includes('hatch_widget') && !html.includes('985a2ab0'), html);
assert(html.includes('<strong>早安</strong>'), html);

// render: token inline with text, and two tokens in one message
const inline = renderMarkdown(`选一个 ${token} 好吗`);
assert(inline.includes('widget-chip') && !inline.includes('hatch_widget'), inline);
assert.strictEqual((renderMarkdown(token + '\n' + token).match(/widget-chip/g) || []).length, 2);

// stripMarkdown (TTS/copy) has no raw token either
assert(!stripMarkdown(`hi ${token}`).includes('hatch_widget'));

console.log('markdown.test.js ok');
