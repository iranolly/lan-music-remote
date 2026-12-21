'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('安卓 WebView 禁用双指缩放和缩放控件', () => {
  const source = fs.readFileSync(
    path.join(root, 'android/java/com/lanmusic/remote/MainActivity.java'),
    'utf8'
  );
  const start = source.indexOf('private void openWebView(String base)');
  assert.ok(start >= 0, '需要 openWebView');
  const end = source.indexOf('private void revealWeb(WebView w)', start);
  const body = source.slice(start, end > start ? end : undefined);
  assert.match(body, /s\.setSupportZoom\(false\)/);
  assert.match(body, /s\.setBuiltInZoomControls\(false\)/);
  assert.match(body, /s\.setDisplayZoomControls\(false\)/);
});

test('手机页面禁止双指和双击缩放，同时保留正常滚动', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const viewport = /<meta name="viewport" content="([^"]+)"/.exec(html);
  assert.ok(viewport, '需要 viewport meta');
  assert.match(viewport[1], /width=device-width/);
  assert.match(viewport[1], /maximum-scale=1/);
  assert.match(viewport[1], /user-scalable=no/);

  const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
  assert.match(css, /html,\s*body\s*\{[^}]*touch-action:\s*pan-x pan-y/);
});
