#!/usr/bin/env node
'use strict';
// 检查 Windows 包目录是否含齐运行文件，并拒绝常见私密/测试产物。
const fs = require('fs');
const path = require('path');
const manifest = require('../packaging/windows-files.json');

const FORBIDDEN = [
  '.pair-code', '.tokens.json', '.lan-remote-bridge.json', 'server.pid', 'nul',
  'alger-bridge', 'alger.js', 'patch-alger.cmd', 'restore-alger.cmd',
  'start-qq-preview.cmd', 'start-qq-web-player.cmd', 'qq-web-preview.js', 'qq-web-visible-player.js',
  'tests', 'android', 'release', 'tmp', 'node_modules', '.playwright-mcp'
];

function walk(root, rel = '', out = []) {
  const dir = path.join(root, rel);
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? path.join(rel, ent.name) : ent.name;
    out.push(next);
    if (ent.isDirectory()) walk(root, next, out);
  }
  return out;
}

function checkPackage(root) {
  const missing = [];
  for (const rel of manifest.files) {
    const full = path.join(root, rel);
    let st;
    try { st = fs.statSync(full); } catch (_) { missing.push(rel); continue; }
    if (!st.isFile()) missing.push(rel);
  }

  const forbidden = [];
  let all = [];
  try { all = walk(root); } catch (_) { all = []; }
  for (const rel of all) {
    const parts = rel.split(path.sep);
    if (parts.some(part => FORBIDDEN.includes(part))) forbidden.push(rel);
  }
  return { ok: missing.length === 0 && forbidden.length === 0, missing, forbidden, count: manifest.files.length };
}

function main() {
  const root = path.resolve(process.argv[2] || process.cwd());
  const r = checkPackage(root);
  if (!r.ok) {
    if (r.missing.length) console.error('MISSING:\n' + r.missing.join('\n'));
    if (r.forbidden.length) console.error('FORBIDDEN:\n' + r.forbidden.join('\n'));
    process.exitCode = 1;
    return;
  }
  console.log(`PACKAGE_CHECK_OK files=${r.count} root=${root}`);
}

if (require.main === module) main();
module.exports = { checkPackage, manifest };
