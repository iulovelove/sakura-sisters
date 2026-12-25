const assert = require('assert');
const { renderMarkdown, sanitizeInternalMarkers, stripHiddenContext, extractOptions } =
  require('../public/markdown');
const { extractWidgetOptions } = require('../lib/muse');

// 【选项】块渲染成可点按钮，文案进 data-option，正文保留
const reply = '老公，部署完了，要我现在验收吗？\n\n【选项】\n- 现在验收\n- 晚点再说\n【/选项】';
const html = renderMarkdown(reply);
assert(html.includes('class="option-card"'), html);
assert(html.includes('data-option="现在验收"'), html);
assert(html.includes('data-option="晚点再说"'), html);
assert(html.includes('部署完了'), html);
assert(!html.includes('【选项】') && !html.includes('\uE001'), html);
assert.strictEqual((html.match(/option-btn/g) || []).length, 2, html);

// 单选项（接受提议）也成立；编号/加粗文案可解析
assert.deepStrictEqual(extractOptions('好吗？\n【选项】\n1. **好，就这样**\n【/选项】'), ['好，就这样']);
assert.deepStrictEqual(extractOptions('没有选项块'), []);

// 选项文案做 HTML 转义，不能注入
const evil = renderMarkdown('选\n【选项】\n- <script>alert(1)</script>\n【/选项】');
assert(!evil.includes('<script>'), evil);
assert(evil.includes('&lt;script&gt;'), evil);

// 复制/搜索/导出路径：选项块变可读列表，文案不丢
const clean = sanitizeInternalMarkers(reply);
assert(clean.includes('选项：') && clean.includes('- 现在验收'), clean);
assert(!clean.includes('【/选项】'), clean);

// 约定注入块在历史/气泡里被剥掉（含截断）
assert.strictEqual(
  stripHiddenContext('[小筑选项约定]格式说明[/小筑选项约定]\n\n老公原话'), '老公原话');
assert.strictEqual(stripHiddenContext('[小筑选项约定]被截断的说明'), '');

// 结构化 widget 数据（若 runtime 以后下发）能提取文案；无关 options 不误报
assert.deepStrictEqual(
  extractWidgetOptions({ payload: { widgets: [{ type: 'options',
    options: [{ label: '甲' }, { text: '乙' }] }] } }), ['甲', '乙']);
assert.deepStrictEqual(extractWidgetOptions({ payload: { text: 'hi' } }), []);
assert.deepStrictEqual(
  extractWidgetOptions({ payload: { decision_options: ['allow_once'] } }), []);

// 原生聊天同步进来的 hatch_widget token：正文里列了选项时派生可点
// 按钮，不再只剩占位 chip（老公截图：墨璃单聊看不到选项）
{
  const { deriveWidgetOptions } = require('../public/markdown');
  const native = '老公选一个嘛：\n- 继续帮我按肩颈\n- 陪我一起泡进浴缸\n\n[[hatch_widget:widget-abc]]';
  assert.deepStrictEqual(deriveWidgetOptions(native),
    ['继续帮我按肩颈', '陪我一起泡进浴缸']);
  const html2 = renderMarkdown(native);
  assert.strictEqual((html2.match(/option-btn/g) || []).length, 2, html2);
  assert(!html2.includes('旧版文案未同步'), html2);
  const quoted = '要「现在验收」还是「等姐姐部署」？[[hatch_widget:widget-x]]';
  assert.deepStrictEqual(deriveWidgetOptions(quoted), ['现在验收', '等姐姐部署']);
  assert.deepStrictEqual(deriveWidgetOptions('没有 token 的普通列表\n- 甲\n- 乙'), [],
    'no token -> no derived card');
  // 结构化 presentation 深层嵌套也能提取；审批选项不误报
  assert.deepStrictEqual(
    extractWidgetOptions({ payload: { presentation: { cards: [{ buttons:
      [{ label: '甲' }, { label: '乙' }] }] } } }), ['甲', '乙']);
  // options 随缓存持久化，刷新后仍可点
  const cache = require('../public/cache');
  const kept = cache.cleanMessages([{ role: 'assistant', text: '选', options: ['甲', '乙'] }]);
  assert.deepStrictEqual(kept[0].options, ['甲', '乙']);
}

console.log('options.test.js ok');
