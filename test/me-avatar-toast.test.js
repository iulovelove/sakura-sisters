// 老公三问题回归：1.复制等操作弹朋友圈身份 toast（data-identity 撞名）
// 2.换头像带换背景 3.聊天不显示自己头像
const assert = require('assert');
const fs = require('fs');
const app = fs.readFileSync('public/app.js', 'utf8');
// 1. 消息 wrap 的 data-identity(JSON) 与朋友圈身份按钮必须不同名、选择器限定
assert(!app.includes("querySelectorAll('[data-identity]')"), 'no unscoped data-identity binding');
assert(app.includes('data-moment-identity="${a.id}"'), 'identity buttons renamed');
assert(app.includes("querySelectorAll('.wx-identity[data-moment-identity]')"), 'identity binding scoped');
assert(app.includes('wrap.dataset.identity = JSON.stringify'), 'msg identity kept');
// 2. 封面默认图不取自定义头像
assert(app.includes('momentCoverDefault(coverAuthor)'), 'cover uses default, not avatar');
assert(!app.includes('momentPortrait(coverAuthor)'), 'cover not from portrait/avatar');
assert(app.includes("return a.id === 'me' ? '/portraits/me.svg'"), 'me cover default fixed');
// 3. 自己气泡带头像
assert(app.includes('function myAvatarHtml()'), 'my avatar helper');
assert(app.includes('wrap.innerHTML = `${myAvatarHtml()}<div class="msg-body">'), 'me bubble has avatar');
console.log('me-avatar-toast test OK');
