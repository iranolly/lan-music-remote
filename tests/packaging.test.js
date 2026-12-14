'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkPackage, manifest } = require('../tools/check-windows-package');

test('Windows 打包清单包含分享链接新增运行文件', () => {
  assert.ok(manifest.files.includes('public/share-link.js'));
  assert.ok(manifest.files.includes('server/playlist.js'));
  assert.ok(manifest.files.includes('docs/PUBLIC-PLAYLISTS-2026-12-14.md'));
  assert.equal(new Set(manifest.files).size, manifest.files.length);
});

test('Windows 打包检查会报告缺失文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-package-check-'));
  try {
    const r = checkPackage(dir);
    assert.equal(r.ok, false);
    assert.ok(r.missing.includes('public/share-link.js'));
    assert.ok(r.missing.includes('server/playlist.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
