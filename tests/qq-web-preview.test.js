'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  defaultPreviewProfileDir,
  defaultPreviewLockPath,
  parsePreviewArgs,
  acquirePreviewLock,
  releasePreviewLock,
  startQQWebPreview
} = require('../server/qq-web-preview');
const { profileFingerprint } = require('../server/platform/qq-web-visible');
const { validateDedicatedProfile } = require('../server/platform/qq-web-cdp');

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-preview-test-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const fakeBrowser = path.join(dir, 'msedge.exe');
  fs.writeFileSync(fakeBrowser, 'fake');
  const lockPath = path.join(dir, 'preview.lock');
  return { dir, profileDir, fakeBrowser, lockPath };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function baseDeps(overrides = {}) {
  const calls = { host: [], server: [], closed: { host: 0, server: 0 } };
  let hostClose = async () => { calls.closed.host++; };
  const host = {
    ok: true,
    discoveryPath: overrides.discoveryPath || 'C:\\temp\\discovery.json',
    close: async () => { await hostClose(); return { ok: true }; },
    exited: Promise.resolve({ ok: true, closed: true })
  };
  const server = {
    qqWeb: { mode: 'visible', caps: async () => ({ ready: true, playerMode: 'visible', playerRunning: true }) },
    pairCode: '123456',
    start: async () => ({ host: '127.0.0.1', port: overrides.port || 19001 }),
    close: async () => { calls.closed.server++; }
  };
  return {
    calls,
    setHostClose(fn) { hostClose = fn; },
    deps: {
      createHost: async (opts) => { calls.host.push(opts); return host; },
      createServer: async (opts) => { calls.server.push(opts); return server; },
      resolveBrowser: () => ({ path: overrides.fakeBrowser || 'C:\\fake\\msedge.exe', name: 'edge' }),
      ...overrides.deps
    }
  };
}

test('QQ 预览入口：默认配置目录在用户数据目录，不要求 QQ_WEB_* 环境变量', () => {
  const winDir = defaultPreviewProfileDir({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    home: 'C:\\Users\\demo'
  });
  assert.equal(winDir, 'C:\\Users\\demo\\AppData\\Local\\lan-music-remote\\qq-web-preview-profile');
  assert.equal(validateDedicatedProfile(winDir, {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    home: 'C:\\Users\\demo'
  }).ok, true);
  const macDir = defaultPreviewProfileDir({
    platform: 'darwin',
    env: { HOME: '/Users/demo' },
    home: '/Users/demo'
  });
  assert.equal(macDir, '/Users/demo/Library/Application Support/lan-music-remote/qq-web-preview-profile');
  assert.equal(validateDedicatedProfile(macDir, {
    platform: 'darwin',
    env: { HOME: '/Users/demo' },
    home: '/Users/demo'
  }).ok, true);
  assert.deepEqual(parsePreviewArgs(['--port', '9001', '--host=127.0.0.1', '--mute-audio']), {
    port: '9001',
    host: '127.0.0.1',
    muteAudio: true
  });
  assert.throws(() => parsePreviewArgs(['--unknown']), /未知参数/);
});

test('QQ 预览入口：端口被占用时明确提示、不启动浏览器、不干扰现有服务', async () => {
  const { dir, profileDir, lockPath } = makeTempEnv();
  const occupied = http.createServer((req, res) => res.end('still-alive'));
  await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const port = occupied.address().port;
  const { calls, deps } = baseDeps({ port });
  try {
    const res = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      lockPath,
      ...deps
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'port-in-use');
    assert.equal(res.exitCode, 2);
    assert.match(res.error, /端口 \d+ 已被占用/);
    assert.match(res.error, /不会结束或改动任何现有进程/);
    assert.match(res.error, /start-qq-preview\.cmd|start\.cmd/);
    assert.equal(calls.host.length, 0, '端口占用时不得打开浏览器窗口');
    assert.equal(calls.server.length, 0);
    assert.equal(fs.existsSync(lockPath), false, '失败后应清理启动锁');
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', agent: false, headers: { Connection: 'close' } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }).on('error', reject);
    });
    assert.equal(body, 'still-alive', '现有服务必须保持原样');
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
    cleanup(dir);
  }
});

test('QQ 预览入口：启动锁阻止二次启动重复窗口，并支持窗口关闭后只重开窗口', async () => {
  const { dir, profileDir, fakeBrowser, lockPath } = makeTempEnv();
  const profileHash = profileFingerprint(profileDir, { platform: process.platform });
  try {
    // 已有预览正在启动：不重复打开窗口。
    const startingLock = {
      app: 'lan-music-remote-qq-web-preview',
      version: 1,
      pid: process.pid,
      port: 19002,
      host: '127.0.0.1',
      profileHash,
      startedAt: Date.now(),
      phase: 'starting'
    };
    acquirePreviewLock(lockPath, startingLock);
    const { calls, deps } = baseDeps();
    const starting = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port: 19002,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...deps
    });
    assert.equal(starting.ok, false);
    assert.equal(starting.code, 'preview-starting');
    assert.match(starting.error, /正在启动/);
    assert.equal(calls.host.length, 0);
    assert.equal(fs.existsSync(lockPath), true, '不得删除原预览的启动锁');
    releasePreviewLock(lockPath, startingLock);

    // 原预览服务存活、窗口已关闭：再次运行只重新启动窗口（host-only），不启动第二个服务。
    const dummy = http.createServer((req, res) => res.end('preview-service'));
    await new Promise((resolve) => dummy.listen(0, '127.0.0.1', resolve));
    const port = dummy.address().port;
    const runningLock = {
      app: 'lan-music-remote-qq-web-preview',
      version: 1,
      pid: process.pid,
      port,
      host: '127.0.0.1',
      profileHash,
      startedAt: Date.now(),
      phase: 'running',
      discoveryPath: 'C:\\temp\\existing-discovery.json'
    };
    acquirePreviewLock(lockPath, runningLock);
    const reopenedDeps = baseDeps({ discoveryPath: 'C:\\temp\\existing-discovery.json' });
    const reopened = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...reopenedDeps.deps
    });
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    assert.equal(reopened.mode, 'host-only');
    assert.equal(reopenedDeps.calls.host.length, 1);
    assert.equal(reopenedDeps.calls.host[0].discoveryPath, 'C:\\temp\\existing-discovery.json');
    assert.equal(reopenedDeps.calls.server.length, 0, '不得启动第二个配对服务');
    assert.equal(fs.existsSync(lockPath), true, 'host-only 退出不应删除原预览的服务锁');
    await reopened.close();
    assert.equal(reopenedDeps.calls.closed.host, 1);
    await new Promise((resolve) => dummy.close(resolve));
    releasePreviewLock(lockPath, runningLock);

    // 空闲时并发的两次启动：只允许一次真正打开窗口。
    let releaseHost;
    const gate = new Promise((resolve) => { releaseHost = resolve; });
    const created = [];
    const freshPort = await freePort();
    const slow = baseDeps({ port: freshPort });
    slow.deps.createHost = async (opts) => {
      created.push(opts);
      await gate;
      return {
        ok: true,
        discoveryPath: 'C:\\temp\\recovery.json',
        close: async () => { slow.calls.closed.host++; return { ok: true }; },
        exited: Promise.resolve({ ok: true })
      };
    };
    const p1 = startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port: freshPort,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...slow.deps
    });
    const p2 = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port: freshPort,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...slow.deps
    });
    assert.equal(p2.ok, false);
    assert.equal(p2.code, 'preview-starting');
    assert.equal(created.length, 0);
    releaseHost();
    const r1 = await p1;
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(created.length, 1);
    await r1.close();
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(slow.calls.closed.host, 1);
    assert.equal(slow.calls.closed.server, 1);
  } finally {
    cleanup(dir);
  }
});

test('QQ 预览入口：自动设置有界面服务环境并校验连接；失败时清理窗口和锁', async () => {
  const { dir, profileDir, fakeBrowser, lockPath } = makeTempEnv();
  const port = await freePort();
  const { calls, deps } = baseDeps({ port, fakeBrowser });
  try {
    const res = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...deps
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mode, 'primary');
    assert.equal(res.port, port);
    assert.equal(res.pairCode, '123456');
    assert.equal(calls.host.length, 1);
    const hostOpts = calls.host[0];
    assert.equal(hostOpts.profileDir, path.resolve(profileDir));
    assert.equal(hostOpts.executablePath, fakeBrowser);
    assert.equal(hostOpts.muteAudio, false);
    const serverOpts = calls.server[0];
    assert.equal(serverOpts.env.QQ_WEB_ENABLED, '1');
    assert.equal(serverOpts.env.QQ_WEB_MODE, 'visible');
    assert.equal(serverOpts.env.QQ_WEB_PROFILE_DIR, path.resolve(profileDir));
    assert.equal(serverOpts.env.QQ_WEB_BROWSER, fakeBrowser);
    assert.equal(serverOpts.env.QQ_WEB_PLAYER_DISCOVERY, 'C:\\temp\\discovery.json');
    assert.equal(serverOpts.env.QQ_WEB_VISIBLE, undefined);
    assert.equal(serverOpts.host, '127.0.0.1');
    assert.equal(serverOpts.port, port);
    assert.equal(fs.existsSync(lockPath), true);
    await res.close();
    assert.equal(calls.closed.server, 1);
    assert.equal(calls.closed.host, 1);
    assert.equal(fs.existsSync(lockPath), false);

    // 服务启动端口冲突（并发抢占）：清理本次窗口/锁并给出明确提示。
    const conflict = baseDeps({ port, fakeBrowser });
    conflict.deps.createServer = async () => ({
      qqWeb: { mode: 'visible' },
      start: async () => { throw Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }); },
      close: async () => {}
    });
    const failed = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...conflict.deps
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'port-in-use');
    assert.match(failed.error, /已被占用/);
    assert.equal(conflict.calls.closed.host >= 1, true, '服务启动失败必须关闭本次打开的窗口');
    assert.equal(fs.existsSync(lockPath), false);

    // 服务没有真正连到有界面窗口：拒绝继续并清理，不回落无头。
    const notConnected = baseDeps({ port, fakeBrowser });
    notConnected.deps.createServer = async () => ({
      qqWeb: { mode: 'visible', caps: async () => ({ ready: false, playerMode: 'visible', error: 'player-not-running' }) },
      start: async () => ({ host: '127.0.0.1', port }),
      close: async () => { notConnected.calls.closed.server++; }
    });
    const noConn = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...notConnected.deps
    });
    assert.equal(noConn.ok, false);
    assert.equal(noConn.code, 'preview-not-connected');
    assert.match(noConn.error, /不会改为无头浏览器/);
    assert.equal(notConnected.calls.closed.host, 1);
    assert.equal(notConnected.calls.closed.server, 1);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    cleanup(dir);
  }
});

test('QQ 预览入口：断线遗留锁即使 PID 被其他进程复用也能识别过期并正常启动', async () => {
  const { dir, profileDir, fakeBrowser, lockPath } = makeTempEnv();
  const profileHash = profileFingerprint(profileDir, { platform: process.platform });
  const port = await freePort();
  try {
    // 进程号仍存活（被系统复用为其它进程），但锁早已停止心跳：应视为遗留锁而不是拦截启动。
    acquirePreviewLock(lockPath, {
      app: 'lan-music-remote-qq-web-preview',
      version: 1,
      pid: process.pid,
      port,
      host: '127.0.0.1',
      profileHash,
      startedAt: Date.now() - 120000,
      phase: 'running'
    });
    const { calls, deps } = baseDeps({ port });
    const res = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: dir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      lockPath,
      ...deps
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mode, 'primary');
    assert.equal(calls.host.length, 1);
    assert.equal(calls.server.length, 1);
    assert.equal(fs.existsSync(lockPath), true);
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(Number.isFinite(current.heartbeatAt), true, '新启动的锁应带心跳时间');
    await res.close();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    cleanup(dir);
  }
});

test('QQ 预览入口：源码与脚本不含输入模拟、置前或绕过自动播放限制', () => {
  const root = path.resolve(__dirname, '..');
  const files = ['server/qq-web-preview.js', 'start-qq-preview.cmd'];
  const forbidden = [
    /userGesture\s*:\s*true/,
    /Page\.bringToFront/,
    /Target\.activateTarget/,
    /Input\.dispatch/,
    /Input\.insertText/,
    /window\.focus\s*\(/,
    /autoplay-policy/,
    /--no-sandbox/,
    /upload_btns__item/,
    /netscape|cookie\.sqlite|Local State/i
  ];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const re of forbidden) {
      assert.equal(re.test(text), false, `${file} 不得包含禁止模式 ${re}`);
    }
  }
  const cmd = fs.readFileSync(path.join(root, 'start-qq-preview.cmd'));
  const hasBom = cmd[0] === 0xef && cmd[1] === 0xbb && cmd[2] === 0xbf;
  assert.equal(hasBom, false, 'start-qq-preview.cmd 不得带 UTF-8 BOM');
  const text = cmd.toString('utf8');
  assert.equal(text.includes('\r\n'), true);
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false);
  assert.match(text, /node server\\qq-web-preview\.js %\*/);
  assert.equal(fs.existsSync(path.join(root, 'QQ预览说明.txt')), true);
  // Windows 批处理入口只用 ASCII 外壳，中文提示交由 Node 输出，避免 cmd.exe 在 chcp 65001 下切坏含中文的行。
  for (const name of ['start.cmd', 'start-qq-preview.cmd', 'start-qq-web-player.cmd']) {
    const buf = fs.readFileSync(path.join(root, name));
    assert.equal(buf.every((b) => b < 0x80), true, `${name} 必须只含 ASCII 字符`);
  }
  assert.match(fs.readFileSync(path.join(root, 'start.cmd'), 'utf8'), /node server\\chrome-service\.js/);
});

test('默认服务入口端口占用：明确失败退出、可返回批处理外壳，且不干扰现有监听', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows cmd.exe 入口回归');
    return;
  }
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-preview-conflict-'));
  const occupied = http.createServer((req, res) => { res.writeHead(200); res.end('existing'); });
  await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const port = occupied.address().port;
  try {
    fs.cpSync(path.join(root, 'server'), path.join(dir, 'server'), { recursive: true });
    fs.cpSync(path.join(root, 'pc-driver'), path.join(dir, 'pc-driver'), { recursive: true });
    fs.cpSync(path.join(root, 'alger-bridge'), path.join(dir, 'alger-bridge'), { recursive: true });
    fs.cpSync(path.join(root, 'public'), path.join(dir, 'public'), { recursive: true });
    fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
    fs.copyFileSync(path.join(root, 'start.cmd'), path.join(dir, 'start.cmd'));
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^QQ_WEB_/i.test(k) || k === 'PORT' || k === 'BIND_HOST') continue;
      env[k] = v;
    }
    env.PORT = String(port);
    env.BIND_HOST = '127.0.0.1';
    env.PATH = `${path.dirname(process.execPath)};${env.PATH || env.Path || ''}`;
    const child = spawn(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', 'call .\\start.cmd'], {
      cwd: dir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch (_) {} }, 8000);
    // 模拟普通控制台：不关闭 stdin；启动失败后不应因 stdin 监听而挂起，必须进入批处理暂停提示。
    const startWait = Date.now();
    while (Date.now() - startWait < 6000 && !/Press any key/i.test(out) && !timedOut) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (/Press any key/i.test(out)) {
      try { child.stdin.write('\n'); } catch (_) {}
    }
    const result = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000))
    ]);
    clearTimeout(timer);
    if (result && result.timeout) { try { child.kill(); } catch (_) {} }
    assert.equal(timedOut, false, `入口挂起：out=${out} err=${err}`);
    assert.equal(/Press any key/i.test(out), true, `应进入按任意键关闭提示：out=${out} err=${err}`);
    assert.equal(result && result.code, 1, `入口应返回失败退出码：${JSON.stringify(result)} ${out} ${err}`);
    assert.match(err, new RegExp(`端口 ${port} 已被占用`));
    assert.match(err, /不会关闭或干扰现有服务/);
    // 原有监听仍在服务：连接只会落到原有 HTTP 监听，不会被结束或改动。
    const still = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
    assert.equal(still.status, 200);
    assert.equal(still.body, 'existing');
  } finally {
    await new Promise((resolve) => occupied.close(() => resolve()));
    cleanup(dir);
  }
});
