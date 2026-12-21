'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  findLocalArtifacts,
  readProjectVersion,
  findRemoteArtifacts,
  preflight
} = require('../tools/check-release-version');

function makeProject(version, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-release-check-'));
  const parts = version.split('.').map(Number);
  const code = parts[0] * 100 + parts[1] * 10 + parts[2];
  fs.mkdirSync(path.join(root, 'android'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packaging'), { recursive: true });
  const versionName = overrides.versionName || version;
  const versionCode = overrides.versionCode || String(code);
  const entry = overrides.entry || `lan-music-remote-${version}`;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(root, 'android/AndroidManifest.xml'),
    `<manifest android:versionCode="${versionCode}" android:versionName="${versionName}"></manifest>`
  );
  fs.writeFileSync(
    path.join(root, 'packaging/windows-files.json'),
    JSON.stringify({ entry, files: [] })
  );
  return root;
}

test('发版预检：本地 release 已有同版本产物时拒绝继续', async () => {
  const root = makeProject('1.4.0');
  try {
    fs.mkdirSync(path.join(root, 'release'));
    fs.writeFileSync(path.join(root, 'release/lan-music-remote-1.4.0-windows.zip'), '');
    assert.deepEqual(
      findLocalArtifacts('1.4.0', path.join(root, 'release')),
      ['lan-music-remote-1.4.0-windows.zip']
    );
    assert.deepEqual(findLocalArtifacts('1.4.1', path.join(root, 'release')), []);
    const r = await preflight({ root, fetchImpl: async () => { throw new Error('不应联网'); } });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'local-version-exists');
    assert.deepEqual(r.local, ['lan-music-remote-1.4.0-windows.zip']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('发版预检：检查 GitHub tag 和 Release，404 视为未使用，网络异常报错', async () => {
  const calls = [];
  const foundRelease = async (url) => {
    calls.push(url);
    if (url.includes('/releases/tags/')) return { status: 200, ok: true };
    return { status: 404, ok: false };
  };
  assert.deepEqual(
    await findRemoteArtifacts('1.4.1', { repo: 'iranolly/lan-music-remote', apiBase: 'https://api.example.test', fetchImpl: foundRelease }),
    { tag: false, release: true }
  );
  assert.ok(calls.some((u) => u.endsWith('/git/ref/tags/v1.4.1')));
  assert.ok(calls.some((u) => u.endsWith('/releases/tags/v1.4.1')));

  const unused = await findRemoteArtifacts('9.9.9', {
    repo: 'iranolly/lan-music-remote',
    apiBase: 'https://api.example.test',
    fetchImpl: async () => ({ status: 404, ok: false })
  });
  assert.deepEqual(unused, { tag: false, release: false });

  await assert.rejects(
    findRemoteArtifacts('9.9.9', {
      repo: 'iranolly/lan-music-remote',
      apiBase: 'https://api.example.test',
      fetchImpl: async () => ({ status: 403, ok: false })
    }),
    /HTTP 403/
  );
});

test('发版预检：版本一致且本地和远端都未占用时通过', async () => {
  const root = makeProject('1.5.0');
  try {
    const r = await preflight({
      root,
      repo: 'iranolly/lan-music-remote',
      apiBase: 'https://api.example.test',
      fetchImpl: async () => ({ status: 404, ok: false })
    });
    assert.deepEqual(r, { ok: true, version: '1.5.0' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('发版预检：版本号与安卓清单或 Windows 入口不一致时拒绝', () => {
  const badVersionName = makeProject('1.5.0', { versionName: '1.4.0' });
  const badVersionCode = makeProject('1.5.0', { versionCode: '140' });
  const badEntry = makeProject('1.5.0', { entry: 'lan-music-remote-1.4.1' });
  try {
    assert.throws(() => readProjectVersion(badVersionName), /versionName=1\.4\.0/);
    assert.throws(() => readProjectVersion(badVersionCode), /versionCode=140/);
    assert.throws(() => readProjectVersion(badEntry), /Windows 打包入口/);
  } finally {
    for (const root of [badVersionName, badVersionCode, badEntry]) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
