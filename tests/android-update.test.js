'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(
  path.join(root, 'android/java/com/lanmusic/remote/MainActivity.java'),
  'utf8'
);

function methodBody(signature) {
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

test('安卓 App 启动、回到前台和网络恢复时都会检查更新', () => {
  const onCreate = methodBody('protected void onCreate(Bundle savedInstanceState)');
  assert.match(onCreate, /maybeStartUpdateCheck\(\)/);

  const onResume = methodBody('protected void onResume()');
  assert.match(onResume, /maybeStartUpdateCheck\(\)/, '从后台回到前台要检查更新');

  const network = methodBody('private void handleNetworkUpdate()');
  assert.match(network, /if \(updateCheckFailed\) lastUpdateCheckAt = 0;/, '网络恢复后允许立即重试');
  assert.match(network, /maybeStartUpdateCheck\(\)/);

  const maybe = methodBody('private void maybeStartUpdateCheck()');
  assert.match(maybe, /updateCheckRunning/);
  assert.match(maybe, /updateDownloading/);
  assert.match(maybe, /updateInfo != null/);
  assert.match(maybe, /UPDATE_RETRY_COOLDOWN_MS : UPDATE_CHECK_COOLDOWN_MS/);
});

test('安卓更新检查只提示带 APK 的版本，并跳过纯前端版本', () => {
  assert.match(source, /UPDATE_API_URL = "https:\/\/api\.github\.com\/repos\/iranolly\/lan-music-remote\/releases\?per_page=30"/);
  assert.match(source, /UPDATE_RELEASES_URL = "https:\/\/github\.com\/iranolly\/lan-music-remote\/releases"/);

  const check = methodBody('private UpdateCheckOutcome fetchUpdateInfo(String currentVersion)');
  assert.match(check, /fetchUpdateFromApi\(currentVersion\)/);
  assert.match(check, /if \(api\.ok\) return api;/);
  assert.match(check, /fetchUpdateFromWeb\(currentVersion\)/);

  const api = methodBody('private UpdateCheckOutcome fetchUpdateFromApi(String currentVersion)');
  assert.match(api, /new JSONArray\(body\)/);
  assert.match(api, /release\.optBoolean\("draft", false\)/);
  assert.match(api, /release\.optBoolean\("prerelease", false\)/);
  assert.match(api, /lan-music-remote-" \+ latest \+ "-android\.apk"/);
  assert.match(api, /if \(asset == null\) continue;/);
  assert.match(api, /best = info;/);

  const web = methodBody('private UpdateCheckOutcome fetchUpdateFromWeb(String currentVersion)');
  assert.match(web, /UPDATE_RELEASES_URL \+ "\.atom"/);
  assert.match(web, /Pattern\.compile\("<entry>\(\.\*\?\)<\/entry>"/);
  assert.match(web, /\/releases\/tag\/\(\[A-Za-z0-9\._-\]\+\)/);
  assert.match(web, /Collections\.sort\(candidates/);
  assert.match(web, /releaseApkExists\(apkUrl, currentVersion\)/);
  assert.match(web, /if \(!hasApk\) continue;/);

  const exists = methodBody('private Boolean releaseApkExists(String apkUrl, String currentVersion)');
  assert.match(exists, /setRequestMethod\("HEAD"\)/);
  assert.match(exists, /code == 404 \|\| code == 410\) return Boolean\.FALSE/);
});
