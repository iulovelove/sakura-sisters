// 老公 2026-12-26 三问题：发现红点（无提醒页）/ 图片直显 / 背景真单人图
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const srv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
// 1. 底栏发现 + 红点，发现里朋友圈行红点，无提醒页/铃铛
assert(html.includes('<span class="tab-label">发现</span>'), 'tab discover');
assert(html.includes('id="tab-discover-dot"') && html.includes('id="rail-discover-dot"'), 'discover dots');
assert(html.includes('id="more-moments-dot"'), 'moments row dot in discover');
assert(!app.includes('openMomentsNotify'), 'notify page removed');
assert(!app.includes('id="moment-notify"'), 'bell removed');
assert(app.includes("for (const id of ['tab-discover-dot', 'rail-discover-dot'])"), 'paint discover dots');
assert(app.includes("$('members-my-moments').onclick = () => openMoments('');"), 'members row opens moments');
// 2. 图片直显：upload 内容接口 + 保留已发媒体 + kind 按 mime 认回
assert(srv.includes('/content$/.exec(p)') && srv.includes('SENT_MEDIA_TTL_MS'), 'upload content + retain');
assert(app.includes("'/api/uploads/' + m.source.id + '/content'"), 'mediaUrl upload inline');
assert(app.includes('/^image\\//.test(m.mime'), 'kind inferred from mime');
assert(!app.includes('wrap.innerHTML = fileCardHtml(m, url); };'), 'image error not download card');
// 3. 背景真单人图，不用占位蓝花
assert(app.includes("return '/api/accounts/' + a.id + '/avatar'"), 'cover muse sisters real portrait');
assert(!/momentCoverDefault[\s\S]{0,600}a\.img \|\|/.test(app), 'cover not placeholder img');
// 4. 秒开：缓存先画/骨架屏/接口合并/预热/图片长缓存
assert(app.includes('momentsSkeleton') && app.includes('cachedMoments()'), 'cache-first + skeleton');
assert(app.includes('&bundle=1&since=') && srv.includes("url.searchParams.get('bundle')"), 'bundled api');
assert(app.includes('warmMoments') && app.includes('setTimeout(warmMoments, 1500)'), 'idle warm');
assert(srv.includes('max-age=31536000, immutable'), 'image long cache');
assert(srv.includes('stale-while-revalidate'), 'avatar SWR');
// 5. 排序：旧消息不沉底（原始时间优先、无时间戳锚定）
const cache = require('../public/cache.js');
const oldM = { role: 'assistant', who: 'moli', text: '旧', ts: 1e12, seq: 999 };
const newM = { role: 'user', who: 'me', text: '新', ts: 1e12 + 3600e3, seq: 50 };
assert.deepStrictEqual(cache.sortMessages([newM, oldM]).map(m => m.text), ['旧', '新']);
assert.deepStrictEqual(cache.mergeMessages([newM], [oldM]).map(m => m.text), ['旧', '新']);
const noTs = { role: 'assistant', who: 'moli', text: '无戳旧', seq: 10 };
assert.deepStrictEqual(cache.mergeMessages([newM], [noTs]).map(m => m.text), ['无戳旧', '新']);
console.log('discover-image-cover ok');
