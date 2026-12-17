#!/usr/bin/env node
'use strict';
// 普通用户的一键 QQ 预览入口：
// - 默认无需任何 QQ_WEB_* 环境变量：自动准备项目专用浏览器配置目录；
// - 同一次双击同时启动“有界面专用播放器窗口”和配对服务，服务固定以 visible 模式连接该窗口；
// - 端口被占用时只做只读探测并明确提示，不结束或干扰已有服务（尤其是正在运行的 8787）；
// - 用本地锁避免二次启动重复打开浏览器窗口；专用窗口关闭后服务保留并显示“请开播放器”，
//   再次运行入口可只重新打开专用窗口并自动接回，不会另起无头浏览器。
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createServer, lanIPv4 } = require('./index');
const {
  createVisiblePlayerHost,
  profileFingerprint
} = require('./platform/qq-web-visible');
const {
  resolveBrowserExecutable,
  validateDedicatedProfile
} = require('./platform/qq-web-cdp');

const PKG_ROOT = path.resolve(__dirname, '..');
const PREVIEW_LOCK_APP = 'lan-music-remote-qq-web-preview';
const PREVIEW_LOCK_VERSION = 1;
const DEFAULT_PREVIEW_PORT = 8787;
const LOCK_STALE_MS = 30000;
const LOCK_HEARTBEAT_MS = 2000;

function defaultPreviewProfileDir(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(base, 'lan-music-remote', 'qq-web-preview-profile');
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'lan-music-remote', 'qq-web-preview-profile');
  }
  const base = env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share');
  return path.posix.join(base, 'lan-music-remote', 'qq-web-preview-profile');
}

function parsePreviewArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const item = String(argv[i] || '');
    const eq = item.indexOf('=');
    const flag = eq > 0 ? item.slice(0, eq) : item;
    const inline = eq > 0 ? item.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${flag} 缺少取值`);
      return v;
    };
    if (flag === '--port' || flag === '-p') out.port = take();
    else if (flag === '--host') out.host = take();
    else if (flag === '--profile') out.profile = take();
    else if (flag === '--browser') out.browser = take();
    else if (flag === '--discovery') out.discoveryPath = take();
    else if (flag === '--mute-audio') out.muteAudio = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error(`未知参数 ${item}`);
  }
  return out;
}

function helpText() {
  return [
    '用法：双击 start-qq-preview.cmd（或 node server/qq-web-preview.js）',
    '      node server/qq-web-preview.js [--port N] [--host ADDR] [--profile DIR] [--browser PATH] [--mute-audio]',
    '',
    '本入口会同时打开专用有界面 QQ 音乐播放器窗口并启动配对服务（有界面同文档模式）。',
    '无需设置 QQ_WEB_* 环境变量；专用浏览器配置自动保存在当前用户的数据目录。',
    '退出：在预览窗口按 Ctrl+C（或输入 q 回车）。退出后双击 start.cmd 即恢复默认网易云体验。',
    '关闭专用浏览器窗口只关闭播放器，配对服务会保留并显示“请开播放器”；再次运行本入口可重开窗口。'
  ].join('\n');
}

function defaultPreviewLockPath(profileDir, options = {}) {
  const platform = options.platform || process.platform;
  const hash = profileFingerprint(profileDir, { platform });
  const tmp = options.tmpDir || os.tmpdir();
  return path.join(tmp, `lmr-qq-web-preview-${hash ? hash.slice(0, 16) : 'default'}.lock`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function lockLastSeen(data) {
  const value = Number(data && (data.heartbeatAt !== undefined ? data.heartbeatAt : data.startedAt));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function isPreviewLockStale(data, now = Date.now()) {
  const seen = lockLastSeen(data);
  return !seen || now - seen > LOCK_STALE_MS;
}

function readPreviewLock(lockPath) {
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!data || data.app !== PREVIEW_LOCK_APP || data.version !== PREVIEW_LOCK_VERSION) return null;
    if (!Number.isInteger(data.pid) || data.pid <= 0) return null;
    if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return null;
    if (typeof data.host !== 'string' || !data.host) return null;
    if (typeof data.profileHash !== 'string' || data.profileHash.length !== 64) return null;
    if (typeof data.phase !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

function acquirePreviewLock(lockPath, lockData) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify(lockData), { flag: 'wx', mode: 0o600 });
    return { ok: true };
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      const existing = readPreviewLock(lockPath);
      return { ok: false, code: 'lock-exists', existing };
    }
    return { ok: false, code: 'lock-write-failed', error: error && error.message };
  }
}

function updatePreviewLock(lockPath, lockData) {
  try {
    const tmp = `${lockPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(lockData), { mode: 0o600 });
    try {
      fs.renameSync(tmp, lockPath);
    } catch {
      fs.writeFileSync(lockPath, JSON.stringify(lockData), { mode: 0o600 });
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

function releasePreviewLock(lockPath, lockData) {
  try {
    const cur = readPreviewLock(lockPath);
    if (!cur) return;
    if (cur.pid === lockData.pid && cur.startedAt === lockData.startedAt) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {}
}

function connectProbe(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function listenProbe(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (error) => {
      resolve({ available: false, reason: 'in-use', code: (error && error.code) || 'bind-failed' });
    });
    probe.listen({ port, host, exclusive: true }, () => {
      probe.close(() => resolve({ available: true }));
    });
  });
}

async function inspectPort({ host, port }) {
  const hosts = [];
  const raw = String(host || '').trim();
  if (raw && raw !== '0.0.0.0' && raw !== '::') hosts.push(raw);
  if (!hosts.includes('127.0.0.1')) hosts.push('127.0.0.1');
  for (const h of hosts) {
    if (await connectProbe(h, port)) {
      return { available: false, reason: 'in-use', code: 'EADDRINUSE' };
    }
  }
  const bindHost = (!raw || raw === '0.0.0.0') ? '0.0.0.0' : raw;
  const bind = await listenProbe(bindHost, port);
  if (!bind.available) {
    if (bind.code === 'EADDRINUSE' || bind.code === 'EACCES') {
      return { available: false, reason: 'in-use', code: bind.code };
    }
    return { available: false, reason: 'bind-failed', code: bind.code };
  }
  return { available: true };
}

function portInUseMessage(port) {
  return [
    `端口 ${port} 已被占用，无法启动 QQ 预览。`,
    '可能是现有的局域网音乐遥控服务（例如正在运行的 8787）或另一个程序在运行。',
    '为避免干扰当前服务、避免重复打开第二个窗口，本次启动已退出，不会结束或改动任何现有进程。',
    '请先关闭占用该端口的原服务窗口，再重新运行本入口；只想恢复默认网易云体验时直接双击 start.cmd。'
  ].join('\n');
}

function alreadyRunningMessage() {
  return [
    'QQ 预览已在运行（专用窗口已打开），为避免重复打开第二个窗口，本次启动已退出。',
    '请直接使用已经打开的专用 QQ 预览窗口；要退出预览，请回到原预览窗口按 Ctrl+C（或输入 q 回车）。'
  ].join('\n');
}

async function startQQWebPreview(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const root = options.root || PKG_ROOT;
  const home = options.home;
  const deps = {
    createHost: options.createHost || createVisiblePlayerHost,
    createServer: options.createServer || createServer,
    resolveBrowser: options.resolveBrowser || resolveBrowserExecutable,
    inspectPort: options.inspectPort || inspectPort
  };

  let port;
  if (options.port !== undefined && options.port !== '') {
    port = Number(options.port);
  } else {
    port = Number(env.PORT || DEFAULT_PREVIEW_PORT);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, code: 'invalid-port', exitCode: 1, error: '端口号必须是 1 到 65535 之间的整数。' };
  }
  const bindHost = String(options.host || env.BIND_HOST || lanIPv4(path.join(root, 'server-config.json'))).trim();
  if (!bindHost) {
    return { ok: false, code: 'invalid-host', exitCode: 1, error: '监听地址为空，无法启动预览服务。' };
  }

  const requestedProfile = String(options.profile || env.QQ_WEB_PROFILE_DIR || '').trim();
  const profileDir = requestedProfile || defaultPreviewProfileDir({ platform, env, home });
  const profile = validateDedicatedProfile(profileDir, { platform, env, home });
  if (!profile.ok) {
    return {
      ok: false,
      code: profile.code,
      exitCode: 1,
      error: profile.code === 'unsafe-profile'
        ? '专用浏览器配置目录不安全，不能使用日常浏览器目录或用户主目录；请关闭程序后重试或换一个独立目录。'
        : (profile.error || '专用浏览器配置目录不可用')
    };
  }
  const profileHash = profileFingerprint(profile.path, { platform });
  const lockPath = options.lockPath || defaultPreviewLockPath(profile.path, { platform, env, tmpDir: options.tmpDir });
  const muteAudio = options.muteAudio !== undefined
    ? options.muteAudio === true
    : env.QQ_WEB_MUTE_AUDIO === '1' || env.QQ_WEB_MUTE_AUDIO === 'true';

  async function resolveBrowserForPreview() {
    return deps.resolveBrowser({
      executablePath: options.browser || env.QQ_WEB_BROWSER,
      platform,
      env,
      home
    });
  }

  async function launchHostOnly(existingLock) {
    const browser = await resolveBrowserForPreview();
    if (!browser || !browser.path) {
      return { ok: false, code: 'browser-not-found', exitCode: 1, error: '未找到可用的 Edge 或 Chrome 浏览器，请安装后重试。' };
    }
    let host;
    try {
      host = await deps.createHost({
        profileDir: profile.path,
        executablePath: browser.path,
        discoveryPath: existingLock.discoveryPath || options.discoveryPath || env.QQ_WEB_PLAYER_DISCOVERY || undefined,
        muteAudio,
        platform,
        env,
        home,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.allowLocalFixture ? { allowLocalFixture: true } : {}),
        ...(options.sessionFactory ? { sessionFactory: options.sessionFactory } : {}),
        ...(options.hostOptions || {})
      });
    } catch (error) {
      return { ok: false, code: 'player-start-failed', exitCode: 1, error: (error && error.message) || '专用有界面播放器启动失败' };
    }
    if (!host || !host.ok) {
      if (host && host.code === 'already-running') {
        return { ok: false, code: 'preview-already-running', exitCode: 2, error: alreadyRunningMessage() };
      }
      return {
        ok: false,
        code: (host && host.code) || 'player-start-failed',
        exitCode: 1,
        error: (host && host.error) || '专用有界面播放器启动失败'
      };
    }
    let closed = false;
    const close = async () => {
      if (closed) return { ok: true, closed: true };
      closed = true;
      try { await host.close(); } catch {}
      return { ok: true, closed: true };
    };
    return {
      ok: true,
      mode: 'host-only',
      host,
      hostBind: existingLock.host,
      port: existingLock.port,
      pairCode: '',
      profileHash,
      close,
      get closed() { return closed; }
    };
  }

  const existing = readPreviewLock(lockPath);
  if (existing && isProcessAlive(existing.pid) && !isPreviewLockStale(existing)) {
    if (existing.phase === 'starting') {
      return {
        ok: false,
        code: 'preview-starting',
        exitCode: 2,
        error: 'QQ 预览正在启动，请稍候；为避免重复打开第二个窗口，本次启动已退出。'
      };
    }
    if (existing.port !== port) {
      return {
        ok: false,
        code: 'preview-already-running',
        exitCode: 2,
        error: `检测到已有一个 QQ 预览在运行（使用端口 ${existing.port}）。为避免重复打开第二个窗口，本次启动已退出；请先退出原预览再重试。`
      };
    }
    const existingPort = await deps.inspectPort({ host: bindHost, port });
    if (existingPort.available) {
      return {
        ok: false,
        code: 'preview-state-unknown',
        exitCode: 1,
        error: '检测到 QQ 预览记录，但配对服务端口未在监听。请先关闭原预览窗口后再重试；本次启动不会强杀进程，也不会重复打开窗口。'
      };
    }
    // 原预览服务仍在运行；只重新打开专用窗口，不再启动第二个服务/无头实例。
    return launchHostOnly(existing);
  }
  if (existing) {
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }

  const startedAt = Date.now();
  let lockData = {
    app: PREVIEW_LOCK_APP,
    version: PREVIEW_LOCK_VERSION,
    pid: process.pid,
    port,
    host: bindHost,
    profileHash,
    startedAt,
    heartbeatAt: startedAt,
    phase: 'starting'
  };
  const acquired = acquirePreviewLock(lockPath, lockData);
  if (!acquired.ok) {
    const other = acquired.existing && isProcessAlive(acquired.existing.pid) && !isPreviewLockStale(acquired.existing) ? acquired.existing : null;
    if (other) {
      return {
        ok: false,
        code: other.phase === 'starting' ? 'preview-starting' : 'preview-already-running',
        exitCode: 2,
        error: other.phase === 'starting'
          ? 'QQ 预览正在启动，请稍候；为避免重复打开第二个窗口，本次启动已退出。'
          : alreadyRunningMessage()
      };
    }
    return { ok: false, code: 'lock-failed', exitCode: 1, error: '无法创建 QQ 预览启动记录，请检查临时目录权限后重试。' };
  }

  let host = null;
  let server = null;
  let closed = false;
  let lockHeartbeat = null;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => { resolveClosed = resolve; });
  const stopLockHeartbeat = () => {
    if (lockHeartbeat) {
      clearInterval(lockHeartbeat);
      lockHeartbeat = null;
    }
  };
  lockHeartbeat = setInterval(() => {
    lockData = { ...lockData, heartbeatAt: Date.now() };
    updatePreviewLock(lockPath, lockData);
  }, LOCK_HEARTBEAT_MS);
  if (lockHeartbeat.unref) lockHeartbeat.unref();

  const cleanupOnError = async () => {
    stopLockHeartbeat();
    try { if (server && typeof server.close === 'function') await server.close(); } catch {}
    try { if (host && host.ok) await host.close(); } catch {}
    releasePreviewLock(lockPath, lockData);
  };

  try {
    const portState = await deps.inspectPort({ host: bindHost, port });
    if (!portState.available) {
      await cleanupOnError();
      return {
        ok: false,
        code: 'port-in-use',
        exitCode: 2,
        error: portState.reason === 'in-use' ? portInUseMessage(port) : `端口 ${port} 当前不可用，无法启动 QQ 预览。`,
        port,
        host: bindHost
      };
    }

    const browser = await resolveBrowserForPreview();
    if (!browser || !browser.path) {
      await cleanupOnError();
      return { ok: false, code: 'browser-not-found', exitCode: 1, error: '未找到可用的 Edge 或 Chrome 浏览器，请安装 Microsoft Edge 或 Google Chrome 后重试。' };
    }

    try {
      host = await deps.createHost({
        profileDir: profile.path,
        executablePath: browser.path,
        discoveryPath: options.discoveryPath || env.QQ_WEB_PLAYER_DISCOVERY || undefined,
        muteAudio,
        platform,
        env,
        home,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.allowLocalFixture ? { allowLocalFixture: true } : {}),
        ...(options.sessionFactory ? { sessionFactory: options.sessionFactory } : {}),
        ...(options.hostOptions || {})
      });
    } catch (error) {
      host = { ok: false, code: error && error.code, error: (error && error.message) || '专用有界面播放器启动失败' };
    }
    if (!host || !host.ok) {
      await cleanupOnError();
      if (host && host.code === 'already-running') {
        return {
          ok: false,
          code: 'player-already-running',
          exitCode: 2,
          error: '已有一个专用 QQ 播放器窗口在运行；为避免重复打开第二个窗口，本次 QQ 预览已退出。请先关闭已有窗口，或直接使用该窗口。'
        };
      }
      return {
        ok: false,
        code: (host && host.code) || 'player-start-failed',
        exitCode: 1,
        error: (host && host.error) || '专用有界面播放器启动失败，未影响现有服务。'
      };
    }

    lockData = {
      ...lockData,
      discoveryPath: host.discoveryPath || options.discoveryPath || env.QQ_WEB_PLAYER_DISCOVERY || '',
      phase: 'starting'
    };
    updatePreviewLock(lockPath, lockData);

    const serviceEnv = {
      ...env,
      QQ_WEB_ENABLED: '1',
      QQ_WEB_MODE: 'visible',
      QQ_WEB_PROFILE_DIR: profile.path,
      QQ_WEB_BROWSER: browser.path
    };
    delete serviceEnv.QQ_WEB_VISIBLE;
    if (host.discoveryPath) serviceEnv.QQ_WEB_PLAYER_DISCOVERY = host.discoveryPath;
    if (muteAudio) serviceEnv.QQ_WEB_MUTE_AUDIO = '1';
    else delete serviceEnv.QQ_WEB_MUTE_AUDIO;

    const serverOptions = {
      ...(options.serverOptions || {}),
      root: (options.serverOptions && options.serverOptions.root) || root,
      host: bindHost,
      port,
      env: serviceEnv
    };
    try {
      server = await deps.createServer(serverOptions);
    } catch (error) {
      await cleanupOnError();
      return { ok: false, code: 'server-create-failed', exitCode: 1, error: (error && error.message) || '配对服务创建失败。' };
    }
    let started;
    try {
      started = await server.start();
    } catch (error) {
      await cleanupOnError();
      const code = error && error.code === 'EADDRINUSE' ? 'port-in-use' : 'server-start-failed';
      return {
        ok: false,
        code,
        exitCode: code === 'port-in-use' ? 2 : 1,
        error: code === 'port-in-use'
          ? portInUseMessage(port)
          : `QQ 预览服务启动失败：${(error && error.message) || '未知错误'}。已关闭本次打开的专用窗口，未影响现有服务。`
      };
    }

    if (options.verifyConnection !== false) {
      if (!server.qqWeb || server.qqWeb.mode !== 'visible') {
        await cleanupOnError();
        return { ok: false, code: 'preview-not-visible', exitCode: 1, error: 'QQ 预览服务未运行在有界面模式，已关闭本次打开的窗口。' };
      }
      let qqCaps = null;
      try { qqCaps = await server.qqWeb.caps(); } catch (_) {}
      if (!qqCaps || qqCaps.ready !== true || qqCaps.playerMode !== 'visible' || qqCaps.playerRunning !== true) {
        await cleanupOnError();
        return {
          ok: false,
          code: 'preview-not-connected',
          exitCode: 1,
          error: `QQ 预览服务未能连接到专用播放器窗口${qqCaps && qqCaps.error ? `（${qqCaps.error}）` : ''}；已关闭本次打开的窗口，不会改为无头浏览器。`
        };
      }
    }

    const actualPort = (started && started.port) || port;
    const actualHost = (started && started.host) || bindHost;
    lockData = { ...lockData, port: actualPort, host: actualHost, phase: 'running' };
    updatePreviewLock(lockPath, lockData);

    const close = async () => {
      if (closed) return { ok: true, closed: true };
      closed = true;
      stopLockHeartbeat();
      try { if (server && typeof server.close === 'function') await server.close(); } catch {}
      try { if (host && host.ok) await host.close(); } catch {}
      releasePreviewLock(lockPath, lockData);
      resolveClosed({ ok: true, closed: true });
      return { ok: true, closed: true };
    };

    return {
      ok: true,
      mode: 'primary',
      host,
      server,
      hostBind: actualHost,
      port: actualPort,
      pairCode: server.pairCode || '',
      profileHash,
      lockPath,
      close,
      closedPromise,
      get closed() { return closed; }
    };
  } catch (error) {
    await cleanupOnError();
    return {
      ok: false,
      code: (error && error.code) || 'preview-failed',
      exitCode: 1,
      error: (error && error.message) || 'QQ 预览启动失败。'
    };
  }
}

function printPreviewResult(result, io = {}) {
  const out = io.stdout || ((s) => console.log(s));
  const err = io.stderr || ((s) => console.error(s));
  if (!result.ok) {
    err(result.error || 'QQ 预览启动失败');
    return;
  }
  if (result.mode === 'host-only') {
    out('已重新打开 QQ 预览专用窗口；原配对服务仍在运行，手机页面会自动重新连接。');
    out('登录说明：未登录时请在上方专用 Edge 窗口点击官网“登录”并扫码；登录由同一个专用浏览器配置保存，之后启动直接沿用，失效才需重登。');
    out('关闭此窗口后手机会重新显示“请开播放器”；要完全退出预览，请回到原配对服务窗口按 Ctrl+C（或输入 q 回车）。');
    return;
  }
  out('QQ 音乐预览模式已启动（专用有界面窗口 + 配对服务）。');
  out(`  电脑/手机访问: http://${result.hostBind}:${result.port}/  （手机需同一 Wi-Fi）`);
  out(`  配对码: ${result.pairCode}`);
  out('登录说明：登录状态见上方提示；未登录时请在专用 Edge 窗口点击官网“登录”并扫码，完成后自动识别。只需首次登录，之后由同一个专用浏览器配置保存并沿用，失效时才需重登。');
  out('首次播放：若官网提示无法自动播放，请在电脑专用 QQ 音乐窗口手动点一次播放；完成后手机可暂停/续播、上一首/下一首、拖动进度、切换播放模式和点队列。');
  out('退出预览：在本窗口按 Ctrl+C（或输入 q 回车），会同时停止服务并关闭本次打开的专用窗口。');
  out('恢复默认：退出预览后双击 start.cmd，即回到默认网易云体验（不启用 QQ 预览）。');
  out('关闭专用窗口：配对服务会保留，手机显示“请开播放器”；再次运行本入口可重新打开窗口并自动接回。');
}

function installQuitOnStdin(onQuit) {
  const stdin = process.stdin;
  if (!stdin || stdin.destroyed) return;
  try {
    stdin.setEncoding('utf8');
    let buffer = '';
    stdin.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim().toLowerCase();
        buffer = buffer.slice(idx + 1);
        if (line === 'q' || line === 'quit' || line === 'exit') onQuit();
      }
    });
    stdin.on('error', () => {});
  } catch {}
}

async function main() {
  let args;
  try {
    args = parsePreviewArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(helpText());
    return;
  }
  const result = await startQQWebPreview({
    ...args,
    env: process.env,
    platform: process.platform,
    root: PKG_ROOT
  });
  printPreviewResult(result);
  if (!result.ok) {
    process.exitCode = result.exitCode || 1;
    return;
  }

  if (result.mode === 'host-only') {
    let finishing = false;
    const finish = async (code) => {
      if (finishing) return;
      finishing = true;
      try { await result.close(); } catch {}
      process.exit(code);
    };
    process.once('SIGINT', () => { finish(0); });
    process.once('SIGTERM', () => { finish(0); });
    installQuitOnStdin(() => { finish(0); });
    result.host.exited.then(() => {
      if (!finishing) {
        finishing = true;
        console.log('专用播放器窗口已关闭；原配对服务仍在运行，手机页面会显示“请开播放器”。要完全退出预览，请在原配对服务窗口按 Ctrl+C。');
        process.exit(0);
      }
    }).catch(() => {});
    return;
  }

  let finishing = false;
  const closePrimary = async (reason) => {
    if (finishing) return;
    finishing = true;
    try { await result.close(); } catch {}
    if (reason !== 'window') {
      console.log('QQ 预览已退出；下次双击 start.cmd 可恢复默认网易云体验。');
    }
    process.exit(0);
  };
  process.once('SIGINT', () => { closePrimary('signal'); });
  process.once('SIGTERM', () => { closePrimary('signal'); });
  installQuitOnStdin(() => { closePrimary('stdin'); });
  result.host.exited.then(() => {
    if (!finishing) {
      console.log('专用播放器窗口已关闭；配对服务仍在运行，手机页面会显示“请开播放器”。');
      console.log('再次双击 start-qq-preview.cmd 可重新打开专用窗口并自动接回；要完全退出预览，请按 Ctrl+C（或输入 q 回车）。');
    }
  }).catch(() => {});
  await result.closedPromise;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  PREVIEW_LOCK_APP,
  PREVIEW_LOCK_VERSION,
  DEFAULT_PREVIEW_PORT,
  defaultPreviewProfileDir,
  defaultPreviewLockPath,
  parsePreviewArgs,
  helpText,
  inspectPort,
  readPreviewLock,
  acquirePreviewLock,
  updatePreviewLock,
  releasePreviewLock,
  isProcessAlive,
  startQQWebPreview,
  printPreviewResult
};
