'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const manifest = fs.readFileSync(path.join(root, 'android/AndroidManifest.xml'), 'utf8');
const java = fs.readFileSync(path.join(root, 'android/java/com/lanmusic/remote/MainActivity.java'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

function methodBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `需要方法：${signature}`);
  const open = source.indexOf('{', start);
  assert.ok(open > start, `方法缺少方法体：${signature}`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`方法没有闭合：${signature}`);
}

test('安卓电视清单：不要求触摸屏，带电视启动入口与横幅，仍兼容手机', () => {
  assert.match(manifest, /<uses-feature android:name="android\.hardware\.touchscreen" android:required="false" \/>/);
  assert.match(manifest, /<uses-feature android:name="android\.software\.leanback" android:required="false" \/>/);
  assert.match(manifest, /android:banner="@drawable\/banner"/);
  assert.match(manifest, /android\.intent\.category\.LEANBACK_LAUNCHER/);
  assert.match(manifest, /android\.intent\.category\.LAUNCHER/, '手机桌面入口必须保留');
  const banner = path.join(root, 'android/res/drawable-xhdpi/banner.png');
  assert.ok(fs.existsSync(banner), '电视兼容横幅资源应存在');
  const png = fs.readFileSync(banner);
  assert.equal(png.readUInt32BE(16), 640, '横幅宽 320dp 的 xhdpi 尺寸');
  assert.equal(png.readUInt32BE(20), 360, '横幅高 180dp 的 xhdpi 尺寸');
});

test('安卓电视模式：识别电视/无触摸屏，全屏保持亮屏并让网页进入 tv 模式', () => {
  const detect = methodBody(java, 'private boolean detectTvMode()');
  assert.match(detect, /UiModeManager/);
  assert.match(detect, /Configuration\.UI_MODE_TYPE_TELEVISION/);
  assert.match(detect, /PackageManager\.FEATURE_TOUCHSCREEN/);
  assert.match(detect, /PackageManager\.FEATURE_LEANBACK/);
  assert.match(detect, /PackageManager\.FEATURE_TELEVISION/);

  const style = methodBody(java, 'private void styleWindow()');
  assert.match(style, /FLAG_KEEP_SCREEN_ON/);
  assert.match(style, /FLAG_FULLSCREEN/);
  assert.match(style, /tvMode/);

  const openWeb = methodBody(java, 'private void openWebView(String base)');
  assert.match(openWeb, /w\.loadUrl\(base \+ "\/" \+ \(tvMode \? "\?tv=1" : ""\)\)/);
  assert.match(openWeb, /w\.setFocusable\(true\)/);
  assert.match(openWeb, /w\.setFocusableInTouchMode\(true\)/);

  const finished = methodBody(java, 'public void onPageFinished(WebView view, String url)');
  assert.match(finished, /if \(tvMode\)[\s\S]*view\.requestFocus\(\)/);
  assert.match(finished, /__lanMusicTvFocus/);
});

test('安卓电视遥控：首页按钮有焦点样式与初始焦点，返回键先关页面弹层再回首页', () => {
  const makeButton = methodBody(java, 'private Button makeButton(String text, boolean primary)');
  assert.match(makeButton, /b\.setFocusable\(true\)/);
  assert.match(makeButton, /if \(tvMode\) b\.setFocusableInTouchMode\(true\)/);
  assert.match(makeButton, /buttonBackground\(true, false\)/);
  const bg = methodBody(java, 'private Drawable buttonBackground(boolean primary, boolean small)');
  assert.match(bg, /state_focused/);
  assert.match(bg, /StateSet\.WILD_CARD/);
  assert.match(java, /styleTextAction\(remove, COLOR_HINT\)/);
  assert.match(java, /styleTextAction\(close, COLOR_HINT\)/);

  const select = methodBody(java, 'private View selectHomeFocusTarget(boolean selectAll, String input, View connectBtn, View addressInput)');
  assert.match(select, /return addressInput;/);
  assert.match(select, /return connectBtn;/);
  assert.match(java, /KEYCODE_DPAD_DOWN[\s\S]*connectBtn\.requestFocus\(\)/);
  const home = methodBody(java, 'private void showHomeView(String input, String noticeKind, String noticeText, boolean selectAll)');
  assert.match(home, /if \(tvMode\)/);
  assert.match(home, /selectHomeFocusTarget/);
  assert.match(home, /requestFocus\(\)/);
  assert.match(home, /setShowSoftInputOnFocus\(false\)/);
  assert.match(home, /setOnKeyListener/);
  assert.match(home, /KEYCODE_DPAD_CENTER/);

  const back = methodBody(java, 'public void onBackPressed()');
  assert.match(back, /TV_BACK_JS/);
  assert.match(back, /leaveWebToHome\(base\)/);
  assert.match(java, /TV_BACK_JS =[\s\S]*__lanMusicHandleBack/);
  assert.match(java, /"true"\.equals\(value\) \|\| "\\"true\\""\.equals\(value\)/);

  const media = methodBody(java, 'private boolean handleMediaKey(KeyEvent event)');
  assert.match(media, /KEYCODE_MEDIA_PLAY_PAUSE/);
  assert.match(media, /KEYCODE_MEDIA_NEXT/);
  assert.match(media, /KEYCODE_MEDIA_PREVIOUS/);
  assert.match(media, /__lanMusicMediaKey/);
  const dispatch = methodBody(java, 'public boolean dispatchKeyEvent(KeyEvent event)');
  assert.match(dispatch, /screen == Screen\.WEB/);
  assert.match(dispatch, /handleMediaKey\(event\)/);
});

test('网页电视模式：?tv=1 开启方向键空间导航、电视焦点样式与返回/媒体键桥接', () => {
  assert.match(app, /new URLSearchParams\(location\.search\)\.get\('tv'\) === '1'/);
  assert.match(app, /document\.documentElement\.classList\.add\('tv-mode'\)/);
  assert.match(app, /function tvMove\(direction\)/);
  assert.match(app, /function tvCandidates\(scope\)/);
  assert.match(app, /window\.__lanMusicHandleBack = function/);
  assert.match(app, /window\.__lanMusicMediaKey = function/);
  assert.match(app, /if \(volumePanelOpen\) \{/);
  assert.match(app, /tvScheduleVolumeCommit\(\)/);
  assert.match(app, /tvScheduleSeekCommit\(\)/);
  assert.match(app, /if \(TV_MODE\) tvFocusDetailSoon\(\)/);
  assert.match(app, /window\.__lanMusicTvFocus = function/);
  assert.match(app, /function tvApplyFocus\(\)/);
  assert.match(css, /\.tv-mode button:focus/);
  assert.match(css, /outline: 3px solid var\(--accent\)/);
  assert.match(css, /@media \(min-width: 1400px\) \{[\s\S]*\.tv-mode #app \{ max-width: 1560px;/);
  assert.match(html, /<meta name="viewport"[^>]*width=device-width/);
});
