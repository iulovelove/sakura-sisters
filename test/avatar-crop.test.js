// 头像裁切回归（老公截图：圆框只剩头顶一团）+ 上传自己取景
const assert = require('assert');
const fs = require('fs');
const app = fs.readFileSync('public/app.js', 'utf8');
const css = fs.readFileSync('public/style.css', 'utf8');
// 1. img 取景：object-fit cover + center 18%，脸完整；无 background 放大裁切
assert(css.includes('.avatar-img{object-position:center 18%}'), 'avatar img framing');
assert(!css.includes('background-size:235%') && !css.includes('background-size:190%'),
  'no background zoom crop');
assert(!app.includes('avatar-face'), 'no background-image avatar layer');
// 3. 头像版本变化同步刷新聊天气泡头像
assert(app.includes('function refreshMsgAvatars()'), 'msg avatar refresh helper');
assert(app.includes('renderRail(); renderSide(); refreshMsgAvatars();'),
  'custom avatar refresh updates msg avatars');
// 4. 上传取景裁切：圆框头像/矩形背景、拖动、双指、滑杆、按取景导出
assert(app.includes('function openCropper(file, kind, who)'), 'cropper exists');
assert(app.includes("isAvatar ? 'crop-round' : 'crop-wide'"), 'round avatar / wide cover');
assert(app.includes('pointermove') && app.includes('pinchDist'), 'drag + pinch');
assert(app.includes('crop-zoom'), 'zoom slider');
assert(app.includes('outW = isAvatar ? 800 : 1600'), 'export sizes');
assert(app.includes('cropped = await openCropper(file, kind, who)'),
  'pick flow crops before upload');
assert(app.includes('if (!cropped) return;'), 'cancel crop uploads nothing');
assert(css.includes('.crop-round{') && css.includes('border-radius:50%'),
  'cropper styles');
console.log('avatar-crop test OK');
