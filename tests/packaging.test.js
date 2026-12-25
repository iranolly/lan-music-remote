'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkPackage, manifest } = require('../tools/check-windows-package');

test('Windows 打包清单包含分享链接与双 Chrome运行文件', () => {
  assert.ok(manifest.files.includes('public/share-link.js'));
  assert.ok(manifest.files.includes('server/chrome-service.js'));
  assert.ok(manifest.files.includes('server/chrome-players.js'));
  assert.ok(manifest.files.includes('server/playback-log.js'));
  assert.ok(manifest.files.includes('server/platform/netease-web.js'));
  assert.ok(manifest.files.includes('start-chrome-login.cmd'));
  assert.ok(manifest.files.includes('server/playlist.js'));
  assert.ok(manifest.files.includes('server/short-link.js'));
  assert.ok(manifest.files.includes('server/qq-web-service.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-cdp.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-visible.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-queue.js'));
  assert.ok(!manifest.files.includes('docs/TESTLOG.md'));
  for (const removed of ['QQ预览说明.txt', 'patch-alger.cmd', 'restore-alger.cmd', 'start-qq-preview.cmd', 'start-qq-web-player.cmd']) {
    assert.ok(!manifest.files.includes(removed), `${removed} should not be packaged`);
  }
  assert.ok(!manifest.files.some((f) => f.includes('.lan-remote-bridge.json') || f.startsWith('tests/')));
  assert.ok(manifest.files.includes('server/sanitize.js'));
  assert.ok(manifest.files.includes('server/update-check.js'));
  assert.ok(manifest.files.includes('pc-driver/mc.exe'));
  assert.equal(new Set(manifest.files).size, manifest.files.length);
});

test('自动更新依赖的版本号与安卓清单、Windows 打包入口符合版本管理规范', () => {
  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const android = fs.readFileSync(path.join(root, 'android/AndroidManifest.xml'), 'utf8');
  const versionName = /android:versionName="([^"]+)"/.exec(android);
  const versionCode = /android:versionCode="(\d+)"/.exec(android);
  assert.ok(versionName && versionCode, 'AndroidManifest 需要 versionName 与 versionCode');
  const parse = value => {
    const parts = String(value).split('.').map(Number);
    return /^\d+\.\d+\.\d+$/.test(String(value)) && parts.every(Number.isInteger) ? parts : null;
  };
  const pk = parse(pkg.version);
  const av = parse(versionName[1]);
  assert.ok(pk, '电脑端版本号使用 主.次.修订 三段格式');
  assert.ok(av, '安卓壳版本号使用 主.次.修订 三段格式');
  assert.equal(Number(versionCode[1]), av[0] * 100 + av[1] * 10 + av[2], 'versionCode 按安卓版本的主*100+次*10+修订 递增');
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    return 0;
  };
  assert.ok(cmp(av, pk) <= 0, '安卓壳版本可以滞后于电脑端版本，但不能高于电脑端版本');
  assert.equal(manifest.entry, `lan-music-remote-${pkg.version}`, 'Windows 打包入口目录名带电脑端版本号');
});

test('Windows .cmd 脚本必须为 UTF-8 无 BOM 且 CRLF 换行', () => {
  const root = path.resolve(__dirname, '..');
  for (const name of ['start.cmd', 'start-chrome-login.cmd', 'allow-firewall.cmd']) {
    const buf = fs.readFileSync(path.join(root, name));
    const hasBom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    assert.equal(hasBom, false, `${name} must not have UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.equal(text.includes('\r\n'), true, `${name} must use CRLF`);
    assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, `${name} must not contain bare LF`);
  }
});

test('Windows 打包检查会报告缺失文件并拦截旧入口与本机运行产物', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-package-check-'));
  try {
    const r = checkPackage(dir);
    assert.equal(r.ok, false);
    assert.ok(r.missing.includes('public/share-link.js'));
    assert.ok(r.missing.includes('server/playlist.js'));
    assert.ok(r.missing.includes('server/short-link.js'));
    assert.ok(r.missing.includes('server/qq-web-service.js'));
    assert.ok(r.missing.includes('server/platform/qq-web.js'));
    assert.ok(r.missing.includes('server/platform/qq-web-visible.js'));
    assert.ok(r.missing.includes('server/platform/qq-web-queue.js'));

    fs.writeFileSync(path.join(dir, '.lan-remote-bridge.json'), '{}');
    fs.writeFileSync(path.join(dir, 'patch-alger.cmd'), '');
    const r2 = checkPackage(dir);
    assert.equal(r2.ok, false);
    assert.ok(r2.forbidden.includes('.lan-remote-bridge.json'));
    assert.ok(r2.forbidden.includes('patch-alger.cmd'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
