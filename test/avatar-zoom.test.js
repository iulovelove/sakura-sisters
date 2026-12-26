// 头像可靠显示 + 点击放大回归（老公 15:15：墨璃头像看不到；点头像放大像微信）
const assert = require('assert');
const fs = require('fs');
const app = fs.readFileSync('public/app.js', 'utf8');
const css = fs.readFileSync('public/style.css', 'utf8');
const html = fs.readFileSync('public/index.html', 'utf8');
const srv = fs.readFileSync('server.js', 'utf8');

// 1. 回退链：自定义 → 账号真头像 → 静态图 → 首字，img+onerror 逐级
assert(app.includes('function avatarChainFor(id)'), 'chain helper');
assert(app.includes("chain.push(`/api/accounts/${id}/avatar"), 'account avatar in chain');
assert(app.includes('if (sis?.img) chain.push(sis.img)'), 'static in chain');
assert(app.includes('window.avatarImgError = function (img)'), 'onerror walker');
assert(app.includes('data-avatar-fallbacks=') && app.includes('onerror="avatarImgError(this)"'),
  'img carries fallbacks');
assert(!/background-image:\$\{bg\}/.test(app), 'no single-layer background avatar');
// 三个入口共用同一条链（聊天/自己/朋友圈），群聊也有回退
for (const fn of ['function avatarHtml(s', 'function myAvatarHtml()', 'function momentAvatar(a'])
  assert(app.includes(fn), fn);
assert((app.match(/avatarImgHtml\(/g) || []).length >= 4, 'all avatar entries use chain img');
assert(app.includes('groupAvatarHtml') && app.includes('data-avatar-fallbacks="/portraits/me.svg"'),
  'group avatar fallback');
// 五姐妹+老公都在链覆盖内
for (const id of ['takagi', 'moli', 'xiaolin', 'lingshuang', 'mingyue'])
  assert(app.includes(`id: '${id}'`), id + ' sister');
assert(app.includes("if (id === 'me')"), 'me in chain');
// 取景：cover + center 18%，脸完整
assert(css.includes('.avatar-img{object-position:center 18%}'), 'framing 18%');
assert(css.includes('object-fit:cover'), 'cover');

// 2. 点击放大：资料页单击全屏（老公也放大，换头像走「换头像」行），
//    姐妹双击仍拍一拍；朋友圈封面头像单击放大；聊天头像单击进资料保留
assert(app.includes('function openAvatarZoom(id)'), 'zoom helper');
assert(app.includes("if (id === 'me') avBtn.onclick = () => openAvatarZoom('me')"),
  'me profile avatar zooms, not pick');
assert(app.includes('avTimer = setTimeout(() => openAvatarZoom(id), 280)'),
  'sister profile single-click zooms after dblclick window');
assert(app.includes('avBtn.ondblclick') && app.includes('pokeSister(id)'),
  'profile dblclick poke kept');
assert(app.includes("$('profile-change-avatar').onclick"), 'change-avatar row kept');
assert(app.includes('avBtn.onclick = () => openAvatarZoom(coverAuthor.id)'),
  'moments cover avatar zooms');
assert(app.includes('timer = setTimeout(() => openProfile(id), 280)'),
  'chat avatar single-click profile kept');
// 全屏查看器：黑底 lightbox 复用 + 保存大图 + 点任意处/× 关闭
assert(html.includes('id="lightbox-download"') && html.includes('保存大图'), 'download button');
assert(app.includes('downloadName: a.name'), 'zoom sets download name');
assert(app.includes("e.target.closest('#lightbox-collect,#lightbox-download')"),
  'lightbox click closes except buttons');
assert(css.includes('#lightbox-download{'), 'download style');
assert(css.includes('.lightbox{position:fixed;inset:0;background:rgba(4,7,18,.9)'),
  'black fullscreen lightbox');
// 放大图本身也走回退链，下载链接跟随实际显示的那层
assert(app.includes('fallbacks: chain.slice(1)'), 'zoom fallbacks');
assert(app.includes("dl.href = rest[0]"), 'download follows fallback');

// 3. 小凛 override（Takagi 远程 e33b605 移植）不被覆盖
assert(srv.includes('hasAvatarOverride') && srv.includes('.override.jpg'), 'override logic');
assert(/if \(hasAvatarOverride\(sis\.id\)\) continue/.test(srv), 'refresh skips override');
console.log('avatar-zoom test OK');
