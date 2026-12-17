'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkPackage, manifest } = require('../tools/check-windows-package');

test('Windows 打包清单包含分享链接与 Alger 桥接运行文件', () => {
  assert.ok(manifest.files.includes('public/share-link.js'));
  assert.ok(manifest.files.includes('server/chrome-service.js'));
  assert.ok(manifest.files.includes('server/chrome-players.js'));
  assert.ok(manifest.files.includes('server/platform/netease-web.js'));
  assert.ok(manifest.files.includes('start-chrome-login.cmd'));
  assert.ok(manifest.files.includes('server/playlist.js'));
  assert.ok(manifest.files.includes('server/short-link.js'));
  assert.ok(manifest.files.includes('server/platform/alger.js'));
  assert.ok(manifest.files.includes('server/qq-web-service.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-cdp.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web.js'));
  assert.ok(manifest.files.includes('start-qq-web-player.cmd'));
  assert.ok(manifest.files.includes('start-qq-preview.cmd'));
  assert.ok(manifest.files.includes('server/qq-web-preview.js'));
  assert.ok(manifest.files.includes('QQ预览说明.txt'));
  assert.ok(manifest.files.includes('server/qq-web-visible-player.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-visible.js'));
  assert.ok(manifest.files.includes('server/platform/qq-web-queue.js'));
  assert.ok(manifest.files.includes('alger-bridge/constants.js'));
  assert.ok(manifest.files.includes('alger-bridge/discovery.js'));
  assert.ok(manifest.files.includes('alger-bridge/sanitize.js'));
  assert.ok(manifest.files.includes('alger-bridge/main-server.js'));
  assert.ok(manifest.files.includes('alger-bridge/renderer-handlers.js'));
  assert.ok(manifest.files.includes('alger-bridge/asar.js'));
  assert.ok(manifest.files.includes('alger-bridge/prepare-bridged-app.mjs'));
  assert.ok(manifest.files.includes('alger-bridge/install-patch.mjs'));
  assert.ok(manifest.files.includes('patch-alger.cmd'));
  assert.ok(manifest.files.includes('restore-alger.cmd'));
  assert.ok(manifest.files.includes('docs/PUBLIC-PLAYLISTS-2026-12-14.md'));
  assert.ok(!manifest.files.includes('docs/TESTLOG.md'));
  assert.ok(!manifest.files.some((f) => f.includes('.lan-remote-bridge.json') || f.startsWith('tests/')));
  assert.equal(manifest.files.length, 53);
  assert.equal(new Set(manifest.files).size, manifest.files.length);
});

test('Windows .cmd 脚本必须为 UTF-8 无 BOM 且 CRLF 换行', () => {
  const root = path.resolve(__dirname, '..');
  for (const name of ['start.cmd', 'start-chrome-login.cmd', 'start-qq-preview.cmd', 'start-qq-web-player.cmd', 'allow-firewall.cmd', 'patch-alger.cmd', 'restore-alger.cmd']) {
    const buf = fs.readFileSync(path.join(root, name));
    const hasBom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    assert.equal(hasBom, false, `${name} must not have UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.equal(text.includes('\r\n'), true, `${name} must use CRLF`);
    assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, `${name} must not contain bare LF`);
  }
});

test('Windows 打包检查会报告缺失文件并拦截桥接发现文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-package-check-'));
  try {
    const r = checkPackage(dir);
    assert.equal(r.ok, false);
    assert.ok(r.missing.includes('public/share-link.js'));
    assert.ok(r.missing.includes('server/playlist.js'));
    assert.ok(r.missing.includes('server/short-link.js'));
    assert.ok(r.missing.includes('server/platform/alger.js'));
    assert.ok(r.missing.includes('server/qq-web-service.js'));
    assert.ok(r.missing.includes('server/platform/qq-web.js'));
    assert.ok(r.missing.includes('server/qq-web-visible-player.js'));
    assert.ok(r.missing.includes('server/platform/qq-web-visible.js'));
    assert.ok(r.missing.includes('server/platform/qq-web-queue.js'));
    assert.ok(r.missing.includes('server/qq-web-preview.js'));
    assert.ok(r.missing.includes('start-qq-preview.cmd'));
    assert.ok(r.missing.includes('alger-bridge/constants.js'));
    assert.ok(r.missing.includes('alger-bridge/discovery.js'));
    assert.ok(r.missing.includes('alger-bridge/sanitize.js'));

    fs.writeFileSync(path.join(dir, '.lan-remote-bridge.json'), '{}');
    const r2 = checkPackage(dir);
    assert.equal(r2.ok, false);
    assert.ok(r2.forbidden.includes('.lan-remote-bridge.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
