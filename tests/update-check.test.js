'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server/index');
const { createChromeService } = require('../server/chrome-service');
const {
  normalizeVersion,
  compareVersions,
  parseDigest,
  parseRelease,
  checkForUpdate
} = require('../server/update-check');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function sampleRelease(overrides = {}) {
  return {
    tag_name: 'v1.4.0',
    html_url: 'https://github.com/iranolly/lan-music-remote/releases/tag/v1.4.0',
    assets: [
      {
        name: 'lan-music-remote-1.4.0-windows.zip',
        browser_download_url: 'https://github.com/iranolly/lan-music-remote/releases/download/v1.4.0/lan-music-remote-1.4.0-windows.zip',
        size: 190000,
        digest: 'sha256:' + SHA_A
      },
      {
        name: 'lan-music-remote-1.4.0-android.apk',
        browser_download_url: 'https://github.com/iranolly/lan-music-remote/releases/download/v1.4.0/lan-music-remote-1.4.0-android.apk',
        size: 380000,
        digest: 'sha256:' + SHA_B
      }
    ],
    ...overrides
  };
}

test('更新版本比较与摘要解析', () => {
  assert.equal(normalizeVersion('v1.4.0'), '1.4.0');
  assert.equal(normalizeVersion('1.4.0-beta'), '');
  assert.equal(compareVersions('v1.4.0', '1.3.9'), 1);
  assert.equal(compareVersions('1.4', '1.4.0'), 0);
  assert.equal(compareVersions('1.3.1', '1.3.2'), -1);
  assert.equal(compareVersions('bad', '1.0.0'), null);
  assert.equal(parseDigest('sha256:' + SHA_A.toUpperCase()), SHA_A);
  assert.equal(parseDigest('md5:abc'), '');
  assert.equal(parseDigest(''), '');
});

test('发布信息：Windows 找到固定命名安装包，macOS 只提示 git pull', () => {
  const win = parseRelease(sampleRelease(), { currentVersion: '1.3.1', platform: 'win32' });
  assert.equal(win.ok, true);
  assert.equal(win.updateAvailable, true);
  assert.equal(win.latestVersion, '1.4.0');
  assert.equal(win.action, 'download');
  assert.equal(win.assetName, 'lan-music-remote-1.4.0-windows.zip');
  assert.equal(win.downloadUrl, sampleRelease().assets[0].browser_download_url);
  assert.equal(win.sha256, SHA_A);
  assert.equal(win.size, 190000);
  assert.ok(win.message.includes(win.downloadUrl));

  const mac = parseRelease(sampleRelease(), { currentVersion: '1.3.1', platform: 'darwin' });
  assert.equal(mac.ok, true);
  assert.equal(mac.updateAvailable, true);
  assert.equal(mac.action, 'git-pull');
  assert.match(mac.message, /git pull/);
  assert.equal(mac.downloadUrl, '');

  const same = parseRelease(sampleRelease(), { currentVersion: '1.4.0', platform: 'win32' });
  assert.equal(same.updateAvailable, false);
  assert.equal(same.action, 'none');
  assert.equal(same.message, '');

  const older = parseRelease(sampleRelease({ tag_name: 'v1.3.0' }), { currentVersion: '1.3.1', platform: 'win32' });
  assert.equal(older.updateAvailable, false);

  const missingAsset = parseRelease(sampleRelease({ assets: [] }), { currentVersion: '1.3.1', platform: 'win32' });
  assert.equal(missingAsset.updateAvailable, true);
  assert.equal(missingAsset.action, 'release-page');
  assert.equal(missingAsset.downloadUrl, '');
  assert.ok(missingAsset.message.includes(sampleRelease().html_url));

  const badTag = parseRelease(sampleRelease({ tag_name: 'nightly' }), { currentVersion: '1.3.1', platform: 'win32' });
  assert.equal(badTag.ok, false);
  assert.equal(badTag.code, 'invalid-release');

  const badCurrent = parseRelease(sampleRelease(), { currentVersion: 'dev', platform: 'win32' });
  assert.equal(badCurrent.ok, false);
  assert.equal(badCurrent.code, 'invalid-current-version');
});

test('checkForUpdate 访问 GitHub 最新发布地址并处理失败', async () => {
  const calls = [];
  const fetcher = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, text: async () => JSON.stringify(sampleRelease()) };
  };
  const result = await checkForUpdate({
    currentVersion: '1.3.1', platform: 'win32', fetch: fetcher,
    repo: 'iranolly/lan-music-remote', apiBase: 'https://api.github.com/'
  });
  assert.equal(result.ok, true);
  assert.equal(result.updateAvailable, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/iranolly/lan-music-remote/releases/latest');
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.headers['User-Agent'], 'lan-music-remote-update-check');
  assert.equal(calls[0].opts.headers.Accept, 'application/vnd.github+json');
  assert.ok(calls[0].opts.signal instanceof AbortSignal);

  const rateLimited = await checkForUpdate({
    currentVersion: '1.3.1', platform: 'win32',
    fetch: async () => ({ ok: false, status: 403, text: async () => '{}' })
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.code, 'rate-limited');
  assert.equal(rateLimited.error, '暂时无法检查更新');

  const timedOut = await checkForUpdate({
    currentVersion: '1.3.1', platform: 'win32',
    fetch: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'timeout');

  const badJson = await checkForUpdate({
    currentVersion: '1.3.1', platform: 'win32',
    fetch: async () => ({ ok: true, status: 200, text: async () => '<html>' })
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'invalid-json');
});

async function requestApp(port, pathName, { method = 'GET', headers = {}, body = null } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== null ? JSON.stringify(body) : undefined
  });
  return { status: res.status, json: await res.json() };
}

test('默认电脑端服务启用更新检查并传入当前平台与版本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-service-update-'));
  const calls = [];
  const service = createChromeService({
    root, host: '127.0.0.1', port: 0, pairCode: '135790', osPlatform: 'darwin',
    updateCheck: async (args) => {
      calls.push(args);
      return { ok: true, checkedAt: Date.now(), updateAvailable: false, currentVersion: args.currentVersion, latestVersion: '1.3.1' };
    }
  });
  try {
    const result = await service.checkUpdate();
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ currentVersion: require('../package.json').version, platform: 'darwin' }]);
    const disabled = createChromeService({
      root, host: '127.0.0.1', port: 0, pairCode: '135790', osPlatform: 'win32', updateCheck: false
    });
    const off = await disabled.checkUpdate();
    assert.equal(off.ok, false);
    assert.equal(off.code, 'update-disabled');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
});

test('电脑端 /api/update 需要配对、带缓存，且只在显式启用时检查外网', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-update-test-'));
  const calls = [];
  const platform = { id: 'win32', label: '测试平台', chrome: true, caps: async () => ({ ok: true }) };
  const app = createServer({
    root, host: '127.0.0.1', port: 0, pairCode: '135790', platform, qqWeb: null,
    env: {}, sourceWatch: false,
    updateCheck: async (args) => {
      calls.push(args);
      return {
        ok: true, checkedAt: Date.now(), currentVersion: args.currentVersion,
        latestVersion: '9.9.9', updateAvailable: true,
        releaseUrl: 'https://github.com/iranolly/lan-music-remote/releases/tag/v9.9.9',
        action: 'download', message: '发现新版本 v9.9.9',
        assetName: 'lan-music-remote-9.9.9-windows.zip',
        downloadUrl: 'https://github.com/iranolly/lan-music-remote/releases/download/v9.9.9/lan-music-remote-9.9.9-windows.zip',
        sha256: SHA_A, size: 1
      };
    }
  });
  t.after(async () => {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });
  const { port } = await app.start();
  const pkgVersion = require('../package.json').version;

  const unpaired = await requestApp(port, '/api/update');
  assert.equal(unpaired.status, 401);

  const pair = await requestApp(port, '/api/pair', { method: 'POST', body: { code: '135790' } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;

  const first = await requestApp(port, '/api/update', { headers: { 'x-token': token } });
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.updateAvailable, true);
  assert.equal(first.json.latestVersion, '9.9.9');
  assert.deepEqual(calls, [{ currentVersion: pkgVersion, platform: 'win32' }]);

  const second = await requestApp(port, '/api/update', { headers: { 'x-token': token } });
  assert.equal(second.status, 200);
  assert.equal(second.json.latestVersion, '9.9.9');
  assert.equal(calls.length, 1, '短时间内重复请求使用缓存，不重复访问更新源');

  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-update-off-'));
  const disabled = createServer({
    root: otherRoot, host: '127.0.0.1', port: 0, pairCode: '246810', platform, qqWeb: null,
    env: {}, sourceWatch: false
  });
  try {
    const off = await disabled.start();
    const offPair = await requestApp(off.port, '/api/pair', { method: 'POST', body: { code: '246810' } });
    const disabledRes = await requestApp(off.port, '/api/update', { headers: { 'x-token': offPair.json.token } });
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.json.ok, false);
    assert.equal(disabledRes.json.code, 'update-disabled');
  } finally {
    await disabled.close();
    try { fs.rmSync(otherRoot, { recursive: true, force: true }); } catch (_) {}
  }
});
