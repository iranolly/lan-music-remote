#!/usr/bin/env node
'use strict';
// 发版前检查：版本号在本地 release/ 和 GitHub tag/Release 中都必须未被使用。
const fs = require('fs');
const path = require('path');

const DEFAULT_REPO = 'iranolly/lan-music-remote';
const DEFAULT_API_BASE = 'https://api.github.com';
const TIMEOUT_MS = 8000;

function versionArtifacts(version) {
  return [
    `lan-music-remote-${version}-windows.zip`,
    `lan-music-remote-${version}-android.apk`,
    `SHA256SUMS-${version}.txt`
  ];
}

function findLocalArtifacts(version, releaseDir) {
  return versionArtifacts(version).filter(name => fs.existsSync(path.join(releaseDir, name)));
}

function parseVersion(value) {
  const parts = String(value || '').split('.').map(Number);
  if (!/^\d+\.\d+\.\d+$/.test(String(value || '')) || !parts.every(Number.isInteger)) return null;
  return parts;
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function readProjectVersion(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = String(pkg.version || '');
  const parts = parseVersion(version);
  if (!parts) {
    throw new Error(`package.json 版本号格式无效：${version || '(空)'}`);
  }
  const android = fs.readFileSync(path.join(root, 'android/AndroidManifest.xml'), 'utf8');
  const versionName = /android:versionName="([^"]+)"/.exec(android);
  const versionCode = /android:versionCode="(\d+)"/.exec(android);
  if (!versionName || !versionCode) throw new Error('AndroidManifest.xml 缺少 versionName 或 versionCode');
  const androidVersion = versionName[1];
  const androidParts = parseVersion(androidVersion);
  if (!androidParts) {
    throw new Error(`Android versionName=${androidVersion} 格式无效`);
  }
  const expectedCode = androidParts[0] * 100 + androidParts[1] * 10 + androidParts[2];
  if (Number(versionCode[1]) !== expectedCode) {
    throw new Error(`Android versionCode=${versionCode[1]} 与安卓版本 ${androidVersion} 应有的 ${expectedCode} 不一致`);
  }
  if (compareVersions(androidVersion, version) > 0) {
    throw new Error(`Android versionName=${androidVersion} 不能高于 package.json=${version}`);
  }
  const packaging = JSON.parse(fs.readFileSync(path.join(root, 'packaging/windows-files.json'), 'utf8'));
  const expectedEntry = `lan-music-remote-${version}`;
  if (packaging.entry !== expectedEntry) {
    throw new Error(`Windows 打包入口=${packaging.entry || '(空)'}，应为 ${expectedEntry}`);
  }
  return version;
}

async function findRemoteArtifacts(version, options = {}) {
  const repo = String(options.repo || process.env.LMR_UPDATE_REPO || DEFAULT_REPO).trim();
  const apiBase = String(options.apiBase || process.env.LMR_UPDATE_API_BASE || DEFAULT_API_BASE).trim().replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('更新源仓库配置不正确');
  if (!/^https?:\/\//i.test(apiBase)) throw new Error('更新源地址配置不正确');
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS;
  const tag = `v${version}`;

  async function exists(endpoint) {
    const url = `${apiBase}/repos/${repo}/${endpoint}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'lan-music-remote-release-check' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`${url} 返回 HTTP ${res.status}`);
    return true;
  }

  const [tagExists, releaseExists] = await Promise.all([
    exists(`git/ref/tags/${encodeURIComponent(tag)}`),
    exists(`releases/tags/${encodeURIComponent(tag)}`)
  ]);
  return { tag: tagExists, release: releaseExists };
}

async function preflight(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  let version;
  try {
    version = readProjectVersion(root);
  } catch (err) {
    return { ok: false, code: 'invalid-project-version', error: err.message };
  }
  const local = findLocalArtifacts(version, path.join(root, 'release'));
  if (local.length) return { ok: false, code: 'local-version-exists', version, local };
  let remote;
  try {
    remote = await findRemoteArtifacts(version, options);
  } catch (err) {
    return { ok: false, code: 'remote-check-failed', version, error: err.message };
  }
  if (remote.tag || remote.release) return { ok: false, code: 'remote-version-exists', version, remote };
  return { ok: true, version };
}

async function main() {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..');
  const r = await preflight({ root });
  if (r.ok) {
    console.log(`RELEASE_VERSION_OK ${r.version}`);
    return;
  }
  if (r.code === 'invalid-project-version') {
    console.error(`RELEASE_VERSION_INVALID: ${r.error}`);
    process.exitCode = 1;
    return;
  }
  if (r.code === 'local-version-exists') {
    console.error(`RELEASE_VERSION_REUSED ${r.version}: release/ 已有该版本产物：${r.local.join(', ')}`);
  } else if (r.code === 'remote-version-exists') {
    const found = [r.remote.tag ? 'tag' : '', r.remote.release ? 'Release' : ''].filter(Boolean).join(' / ');
    console.error(`RELEASE_VERSION_REUSED ${r.version}: GitHub 已有该版本 ${found}`);
  } else {
    console.error(`RELEASE_VERSION_CHECK_FAILED ${r.version}: 无法确认远端版本是否已使用（${r.error}）`);
  }
  console.error('请先提升版本号，并同步 package.json、android/AndroidManifest.xml、packaging/windows-files.json 后再打包发布。');
  process.exitCode = 1;
}

if (require.main === module) main().catch(err => {
  console.error(`RELEASE_VERSION_CHECK_FAILED: ${err.message}`);
  process.exitCode = 1;
});

module.exports = {
  versionArtifacts,
  findLocalArtifacts,
  readProjectVersion,
  findRemoteArtifacts,
  preflight
};
