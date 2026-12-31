'use strict';
// 本项目专用浏览器 + CDP 管道传输层（Windows / macOS）。
// 只管理自己启动的项目专用 Chromium 浏览器实例，复用调用方提供的专用配置目录；
// 不读取其中任何 Cookie/令牌，不删除配置，不连接已有浏览器或日常配置。
// clickAt 仅在调用方显式设置 allowInputClick 且页面探测已命中官方提示按钮时使用。
const { spawn: defaultSpawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

class QQWebError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'QQWebError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function browserNameFromPath(executablePath) {
  const base = path.basename(String(executablePath || '')).toLowerCase();
  if (base.includes('edge')) return 'edge';
  if (base.includes('chrome')) return 'chrome';
  return 'chromium';
}

function browserCandidates({ platform = process.platform, env = process.env, home } = {}) {
  const h = home || env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || path.win32.join(h, 'AppData', 'Local');
    return [
      path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    ];
  }
  if (platform === 'darwin') {
    // macOS 的 Google Chrome.app 是通用应用（Intel 与 Apple Silicon 共用同一路径）。
    // 按 HarmoChrono 实现路径优先沿用 Chrome for Testing 138（系统 Chrome 116 在
    // macOS 12.6 上运行 WebGPU/新版官网页面存在兼容问题），找不到时再回落系统 Chrome/Edge。
    const roots = ['/Applications', path.posix.join(h, 'Applications')];
    const out = [
      path.posix.join(h, 'harmo-imac-test', 'chrome-cft-138', 'chrome-mac-x64',
        'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    ];
    for (const root of roots) {
      out.push(path.posix.join(root, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'));
    }
    for (const root of roots) {
      out.push(path.posix.join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    }
    for (const root of roots) {
      out.push(path.posix.join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
    }
    return out;
  }
  return [];
}

function resolveBrowserExecutable(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const exists = options.exists || ((p) => fs.existsSync(p));
  const isAbs = platform === 'win32' ? path.win32.isAbsolute : path.posix.isAbsolute;
  const explicit = String(options.executablePath || env.QQ_WEB_BROWSER || '').trim();
  if (explicit) {
    if (!isAbs(explicit)) return { path: '', name: '', reason: 'invalid-browser-path' };
    if (!exists(explicit)) return { path: '', name: '', reason: 'explicit-browser-missing' };
    return { path: explicit, name: browserNameFromPath(explicit), explicit: true };
  }
  for (const p of browserCandidates({ platform, env, home: options.home })) {
    if (exists(p)) return { path: p, name: browserNameFromPath(p), explicit: false };
  }
  return { path: '', name: '', reason: 'browser-not-found' };
}

function normalizePathForPlatform(value, platform) {
  if (!value) return '';
  const raw = String(value);
  if (platform === 'win32') {
    return path.win32.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  return path.posix.resolve(raw).replace(/\/+$/, '');
}

function defaultProfileRoots(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [
      path.win32.join(local, 'Microsoft', 'Edge', 'User Data'),
      path.win32.join(local, 'Google', 'Chrome', 'User Data'),
      path.win32.join(local, 'Chromium', 'User Data')
    ];
  }
  if (platform === 'darwin') {
    const lib = path.posix.join(home, 'Library', 'Application Support');
    return [
      path.posix.join(lib, 'Google', 'Chrome'),
      path.posix.join(lib, 'Microsoft Edge'),
      path.posix.join(lib, 'Chromium')
    ];
  }
  return [];
}

function isDefaultProfilePath(profileDir, options = {}) {
  if (!profileDir) return false;
  const platform = options.platform || process.platform;
  const target = normalizePathForPlatform(profileDir, platform);
  if (!target) return false;
  for (const root of defaultProfileRoots(options)) {
    const normalizedRoot = normalizePathForPlatform(root, platform);
    if (normalizedRoot && (target === normalizedRoot || target.startsWith(normalizedRoot + '/'))) {
      return true;
    }
  }
  return false;
}

function isUnsafeRootPath(profileDir, options = {}) {
  if (!profileDir) return true;
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || env.HOME || env.USERPROFILE || os.homedir();
  const target = normalizePathForPlatform(profileDir, platform);
  const normalizedHome = normalizePathForPlatform(home, platform);
  if (!target || target === normalizedHome) return true;
  if (platform === 'win32') return /^[a-z]:\/?$/.test(target);
  return target === '/';
}

function validateDedicatedProfile(profileDir, options = {}) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    return { ok: false, code: 'profile-required', error: '需要提供项目专用的浏览器配置目录' };
  }
  const platform = options.platform || process.platform;
  const resolved = platform === 'win32' ? path.win32.resolve(profileDir) : path.posix.resolve(profileDir);
  if (isDefaultProfilePath(resolved, { ...options, platform }) || isUnsafeRootPath(resolved, { ...options, platform })) {
    return { ok: false, code: 'unsafe-profile', error: '不能使用日常浏览器配置或用户主目录作为专用配置' };
  }
  return { ok: true, path: resolved };
}

function buildBrowserArgs({ profileDir, muteAudio = true, headed = false, nonActivating = false } = {}) {
  // 不传 autoplay 放行、禁用同源/沙箱或改变焦点行为的开关；后台/有界面模式都按浏览器默认策略运行。
  // 有界面非激活启动（Windows/macOS 复用同一 Chrome 机制）：先不建启动窗口，再通过 CDP 创建后台可见窗口，
  // 目标是避免系统把新窗口切到前台；Windows 已有真实机器证据，macOS 真机焦点行为仍待验证。
  const backgroundWindow = headed && nonActivating === true;
  const args = [];
  if (!headed) args.push('--headless=new');
  args.push('--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble');
  if (backgroundWindow) args.push('--no-startup-window');
  if (muteAudio !== false) args.push('--mute-audio');
  args.push(`--user-data-dir=${profileDir}`);
  if (!backgroundWindow) args.push('about:blank');
  return args;
}

function mapCdpError(error) {
  const text = String((error && error.message) || 'CDP error');
  if (/No target with given id|Session with given id not found|Target closed|Inspected target closed/i.test(text)) {
    return new QQWebError('page-closed', '播放器页面已关闭', { cdpCode: error && error.code });
  }
  if (/Inspected target navigated or closed|Cannot find context|Execution context was destroyed|No frame with given id/i.test(text)) {
    return new QQWebError('page-navigating', '播放器页面正在导航或刷新', { cdpCode: error && error.code, detail: text });
  }
  return new QQWebError('cdp-error', '浏览器控制命令失败', { cdpCode: error && error.code, detail: text });
}

async function createBrowserSession(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const profileCheck = validateDedicatedProfile(options.profileDir, { platform, env, home: options.home });
  if (!profileCheck.ok) throw new QQWebError(profileCheck.code, profileCheck.error);
  const profileDir = profileCheck.path;
  const executablePath = options.executablePath;
  if (!executablePath) throw new QQWebError('browser-not-found', '没有可用的 Edge 或 Chrome 浏览器');

  const fsImpl = options.fs || fs;
  try {
    const stat = fsImpl.statSync(profileDir);
    if (!stat.isDirectory()) throw new Error('not-dir');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      try {
        fsImpl.mkdirSync(profileDir, { recursive: true });
      } catch {
        throw new QQWebError('profile-unavailable', '无法创建专用浏览器配置目录');
      }
    } else if (error && error.message === 'not-dir') {
      throw new QQWebError('profile-invalid', '专用浏览器配置路径不是目录');
    } else if (error && error.code !== 'ENOENT') {
      throw new QQWebError('profile-unavailable', '无法访问专用浏览器配置目录');
    }
  }

  const spawnImpl = options.spawn || defaultSpawn;
  const headed = options.headed === true || options.visible === true;
  const allowInputClick = options.allowInputClick === true;
  // 非激活启动只复用现有 Chrome `--no-startup-window` + 后台目标机制；Windows/macOS 启用，
  // 其中 macOS 为代码层复用、尚未在真机验证焦点，不增加窗口置前/激活开关或系统权限。
  const nonActivating = (platform === 'win32' || platform === 'darwin') && options.nonActivating === true;
  const reuseInitialPage = options.reuseInitialPage !== undefined
    ? options.reuseInitialPage === true && !nonActivating
    : headed && !nonActivating;
  const windowsHide = options.windowsHide !== undefined ? options.windowsHide !== false : !headed;
  const startupTimeoutMs = options.startupTimeoutMs || 15000;
  const evaluateTimeoutMs = options.evaluateTimeoutMs || 12000;
  const args = buildBrowserArgs({ profileDir, muteAudio: options.muteAudio !== false, headed, nonActivating });
  const child = spawnImpl(executablePath, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    windowsHide
  });

  const pending = new Map();
  let nextId = 0;
  let buffer = '';
  let alive = true;
  let exitedFlag = false;
  let transportError = null;
  let autoplayBlocks = 0;
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });

  let targetId = '';
  let sessionId = '';
  let pageEventsSession = '';
  const pageNavListeners = new Set();

  const failPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };

  const onStreamError = () => {
    if (!transportError) transportError = new QQWebError('browser-disconnected', '专用浏览器控制通道已断开');
    alive = false;
    failPending(transportError);
  };

  if (child.once) {
    child.once('error', () => {
      const error = new QQWebError('browser-start-failed', '专用浏览器启动失败');
      if (!transportError) transportError = error;
      if (!exitedFlag) {
        exitedFlag = true;
        resolveExited();
      }
      alive = false;
      failPending(error);
    });
    child.once('exit', () => {
      const error = new QQWebError('browser-disconnected', '专用浏览器已退出');
      if (!transportError) transportError = error;
      if (!exitedFlag) {
        exitedFlag = true;
        resolveExited();
      }
      alive = false;
      failPending(transportError);
    });
  }

  const writable = child.stdio && child.stdio[3];
  const readable = child.stdio && child.stdio[4];
  if (!writable || !readable) {
    try { child.kill && child.kill(); } catch {}
    throw new QQWebError('browser-start-failed', '专用浏览器控制通道不可用');
  }
  writable.on('error', onStreamError);
  readable.on('error', onStreamError);
  readable.setEncoding('utf8');
  readable.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\0')) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!raw) continue;
      let message;
      try { message = JSON.parse(raw); } catch { continue; }
      if (options.observeAutoplay && (message.method === 'Log.entryAdded' || message.method === 'Runtime.exceptionThrown')) {
        const detail = message.params?.entry?.text || message.params?.exceptionDetails?.exception?.description || '';
        if (/NotAllowedError|user (?:gesture|interaction)|autoplay.*(?:denied|prevented|blocked)/i.test(detail)) autoplayBlocks++;
      }
      if (message.method === 'Page.frameNavigated' && message.sessionId === sessionId) {
        const frame = message.params && message.params.frame;
        if (frame && !frame.parentId) {
          for (const listener of [...pageNavListeners]) {
            try { listener({ url: String(frame.url || '') }); } catch {}
          }
        }
      }
      if (message.id === undefined) continue;
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(mapCdpError(message.error));
      else request.resolve(message.result);
    }
  });

  function send(method, params = {}, sid, timeout = evaluateTimeoutMs) {
    if (!alive || transportError) {
      return Promise.reject(transportError || new QQWebError('browser-disconnected', '专用浏览器连接已断开'));
    }
    const id = ++nextId;
    const payload = JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }) + '\0';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new QQWebError('browser-timeout', '专用浏览器响应超时', { method }));
      }, timeout);
      pending.set(id, { resolve, reject, timer, method });
      try {
        writable.write(payload, (error) => {
          if (!error) return;
          const request = pending.get(id);
          if (!request) return;
          pending.delete(id);
          clearTimeout(request.timer);
          const failure = new QQWebError('browser-disconnected', '专用浏览器控制通道写入失败');
          if (!transportError) transportError = failure;
          alive = false;
          request.reject(failure);
        });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        const failure = new QQWebError('browser-disconnected', '专用浏览器控制通道写入失败');
        transportError = failure;
        alive = false;
        reject(failure);
      }
    });
  }

  async function createPlayerTarget() {
    // 在有界面非激活启动（--no-startup-window）下，background:true 用于创建不抢前台焦点的可见窗口
    // （Windows 已实测；macOS 复用同一路径但真机焦点未验证）；无头模式沿用同一后台目标创建方式。
    const created = await send('Target.createTarget', { url: 'about:blank', background: true }, undefined, startupTimeoutMs);
    if (!created || !created.targetId) throw new QQWebError('page-not-ready', '无法创建后台播放器页面');
    const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true }, undefined, startupTimeoutMs);
    if (!attached || !attached.sessionId) throw new QQWebError('page-not-ready', '无法连接后台播放器页面');
    await send('Runtime.enable', {}, attached.sessionId, startupTimeoutMs);
    return { targetId: created.targetId, sessionId: attached.sessionId };
  }

  async function attachInitialPage() {
    // 有界面入口直接接管本次启动创建的初始标签页，不额外开第二个标签页或窗口。
    const deadline = Date.now() + Math.min(startupTimeoutMs, 8000);
    let chosen = '';
    while (Date.now() < deadline) {
      const listed = await send('Target.getTargets', {}, undefined, 2000).catch(() => null);
      const pages = (listed && Array.isArray(listed.targetInfos) ? listed.targetInfos : [])
        .filter((t) => t && t.type === 'page' && t.targetId && !String(t.url || '').startsWith('devtools://'));
      const initial = pages.find((t) => /^(about:blank|chrome:\/\/newtab\/?|edge:\/\/newtab\/?)/i.test(String(t.url || '')));
      const candidate = initial || pages.find((t) => !t.attached) || pages[0];
      if (candidate) { chosen = candidate.targetId; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!chosen) throw new QQWebError('page-not-ready', '无法连接有界面播放器窗口');
    const attached = await send('Target.attachToTarget', { targetId: chosen, flatten: true }, undefined, startupTimeoutMs);
    if (!attached || !attached.sessionId) throw new QQWebError('page-not-ready', '无法连接有界面播放器窗口');
    await send('Runtime.enable', {}, attached.sessionId, startupTimeoutMs);
    return { targetId: chosen, sessionId: attached.sessionId };
  }

  async function init() {
    const version = await send('Browser.getVersion', {}, undefined, startupTimeoutMs);
    const page = reuseInitialPage ? await attachInitialPage() : await createPlayerTarget();
    targetId = page.targetId;
    sessionId = page.sessionId;
    if (options.observeAutoplay) await send('Log.enable', {}, sessionId, startupTimeoutMs);
    return {
      browser: (version && version.product) || '',
      protocolVersion: (version && version.protocolVersion) || ''
    };
  }

  let browserInfo;
  try {
    browserInfo = await init();
  } catch (error) {
    try { await closeQuietly(); } catch {}
    if (error && (error.code === 'browser-disconnected' || error.code === 'browser-timeout' || error.code === 'browser-start-failed')) {
      throw new QQWebError('browser-start-failed', '专用浏览器启动失败（专用配置可能已被占用，或启动超时）');
    }
    throw error;
  }

  async function closeQuietly() {
    try { await send('Browser.close', {}, undefined, 1800); } catch {}
    const exitedInTime = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1800))
    ]);
    if (!exitedInTime) {
      try { child.kill && child.kill('SIGTERM'); } catch {}
      const termExited = await Promise.race([
        exited.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 1200))
      ]);
      if (!termExited) {
        // 浏览器忽略退出请求时强制结束，避免旧专用窗口继续播放声音或占住配置目录。
        try { child.kill && child.kill('SIGKILL'); } catch {}
        await Promise.race([
          exited.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 800))
        ]);
      }
    }
    alive = false;
    if (!transportError) transportError = new QQWebError('browser-disconnected', '专用浏览器连接已关闭');
    failPending(transportError);
    try { writable.end && writable.end(); } catch {}
    try { child.stdio && child.stdio[4] && child.stdio[4].destroy && child.stdio[4].destroy(); } catch {}
  }

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (!child) return { ok: true };
      await closeQuietly();
      return { ok: true };
    })();
    return closePromise;
  }

  async function recoverPage() {
    if (!alive) throw transportError || new QQWebError('browser-disconnected', '专用浏览器连接已断开');
    const oldTargetId = targetId;
    if (oldTargetId) {
      try { await send('Target.closeTarget', { targetId: oldTargetId }, undefined, 1500); } catch {}
    }
    const page = await createPlayerTarget();
    targetId = page.targetId;
    sessionId = page.sessionId;
    return targetId;
  }

  async function holdStartupMedia() {
    // QQ 专用窗口启动/重开时，若浏览器记住站点交互，官网可能在页面加载阶段自动续播旧曲。
    // 在导航前安装页面内观察器：官网播放控件一旦进入“暂停/播放中”状态，就立即调用官网自身
    // 暂停控件一次，不等跨进程轮询，避免加载期主线程繁忙时漏掉启动瞬间。只点击暂停控件，
    // 不点击开始播放、不请求浏览器手势、不置前窗口；拿到可用状态后立即移除，不影响后续手机点播。
    if (!alive) throw transportError || new QQWebError('browser-disconnected', '专用浏览器连接已断开');
    if (!sessionId) await recoverPage();
    const source = `(() => {
      if (window.__lmrStartupMediaHold) return;
      const hold = { active: true, clicks: 0, mutations: 0 };
      window.__lmrStartupMediaHold = hold;
      const pauseIfActive = () => {
        if (!hold.active) return false;
        const btn = document.querySelector('.btn_big_play');
        if (!btn) return false;
        const active = btn.classList.contains('btn_big_play--pause') || /暂停/.test(btn.innerText || btn.textContent || '');
        if (!active) return false;
        try { btn.click(); hold.clicks++; return true; } catch { return false; }
      };
      const observer = new MutationObserver(() => {
        hold.mutations++;
        pauseIfActive();
      });
      const start = () => {
        try {
          observer.observe(document.documentElement || document, {
            subtree: true, childList: true, attributes: true, attributeFilter: ['class'], characterData: true
          });
        } catch {}
        pauseIfActive();
      };
      if (document.documentElement) start();
      else {
        try { document.addEventListener('DOMContentLoaded', start, { once: true }); } catch {}
      }
      hold.release = () => {
        hold.active = false;
        try { observer.disconnect(); } catch {}
      };
    })();`;
    await send('Page.enable', {}, sessionId, startupTimeoutMs).catch(() => {});
    const added = await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId, startupTimeoutMs);
    return { identifier: added && added.identifier ? added.identifier : '' };
  }

  async function releaseStartupMedia(handle) {
    try {
      if (handle && handle.identifier) {
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: handle.identifier }, sessionId, 3000);
      }
    } catch {}
    try {
      await evaluate(`(() => {
        const hold = window.__lmrStartupMediaHold;
        if (hold && typeof hold.release === 'function') hold.release();
        return true;
      })()`, { timeout: 3000 });
    } catch {}
    return { ok: true };
  }

  async function navigate(url) {
    if (!sessionId) await recoverPage();
    let result;
    try {
      result = await send('Page.navigate', { url }, sessionId, startupTimeoutMs);
    } catch (error) {
      if (error && error.code === 'page-closed' && alive) {
        await recoverPage();
        result = await send('Page.navigate', { url }, sessionId, startupTimeoutMs);
      } else {
        throw error;
      }
    }
    if (result && result.errorText) {
      throw new QQWebError('navigation-failed', '官网播放器页面打开失败');
    }
    return { ok: true };
  }

  async function evaluate(expression, evalOptions = {}) {
    if (!sessionId) await recoverPage();
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: Boolean(evalOptions.awaitPromise),
      // 普通读取与播控固定不携带用户手势；唯一例外是 QQ 官方提示按钮的受控点击。
      userGesture: false
    }, sessionId, evalOptions.timeout || evaluateTimeoutMs);
    if (!result || result.exceptionDetails) {
      throw new QQWebError('evaluation-failed', '官网页面脚本读取失败');
    }
    return result.result ? result.result.value : undefined;
  }

  async function activateOfficialPrompt(expression, evalOptions = {}) {
    if (!allowInputClick) throw new QQWebError('input-click-disabled', '未允许对页面执行点击操作');
    if (!sessionId) await recoverPage();
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: Boolean(evalOptions.awaitPromise),
      // 仅用于 QQ 官网自动播放提示里的官方“开始播放”按钮：页面内点击一次并携带用户手势，
      // 让被遮挡或处于后台的专用窗口也能完成首次激活。
      userGesture: true
    }, sessionId, evalOptions.timeout || evaluateTimeoutMs);
    if (!result || result.exceptionDetails) {
      throw new QQWebError('evaluation-failed', '官网页面脚本读取失败');
    }
    return result.result ? result.result.value : undefined;
  }

  async function clickAt(x, y) {
    if (!allowInputClick) throw new QQWebError('input-click-disabled', '未允许对页面执行点击操作');
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new QQWebError('invalid-click-point', '页面点击位置不正确');
    if (!sessionId) await recoverPage();
    const dispatch = (type, extra) => send('Input.dispatchMouseEvent', { type, x: px, y: py, ...extra }, sessionId, 5000);
    await dispatch('mouseMoved', { button: 'none', buttons: 0, clickCount: 0 });
    await dispatch('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
    await dispatch('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
    return { ok: true, x: px, y: py };
  }

  // ---- 标签页音频采集（伴唱切换）所需的扩展控制 ----
  // 只用于本项目专用浏览器：由服务端加载本地 unpacked 扩展，并且只在用户请求时触发采集。
  async function listTargets(filter) {
    const params = Array.isArray(filter) ? { filter } : {};
    const listed = await send('Target.getTargets', params, undefined, 5000);
    return listed && Array.isArray(listed.targetInfos) ? listed.targetInfos : [];
  }

  async function loadExtension(extensionPath) {
    const loaded = await send('Extensions.loadUnpacked', { path: extensionPath }, undefined, startupTimeoutMs);
    if (!loaded || !loaded.id) throw new QQWebError('extension-failed', '伴唱处理扩展未能加载');
    return String(loaded.id);
  }

  async function triggerAction(extensionId, tabTargetId) {
    await send('Extensions.triggerAction', { id: extensionId, targetId: tabTargetId }, undefined, 5000);
    return { ok: true };
  }

  // MV3 扩展的 service worker 空闲约 30 秒会被 Chrome 终止；Extensions.triggerAction 不能可靠唤醒它。
  // ServiceWorker.startWorker 只在页面会话上可用（浏览器会话报 wasn't found），由当前播放器页面启动该扩展的
  // service worker；已在 Chrome 159 实测有效。
  async function startServiceWorker(extensionId) {
    if (!sessionId) await recoverPage();
    const scopeURL = `chrome-extension://${extensionId}/`;
    try { await send('ServiceWorker.enable', {}, sessionId, 3000); } catch (_) {}
    await send('ServiceWorker.startWorker', { scopeURL }, sessionId, 5000);
    return { ok: true };
  }

  // 关闭指定 target（用于关闭扩展的 offscreen 文档，不依赖可能已休眠的 service worker）。
  async function closeTarget(targetIdValue) {
    const closed = await send('Target.closeTarget', { targetId: targetIdValue }, undefined, 5000);
    return { ok: Boolean(!closed || closed.success !== false) };
  }

  async function evaluateInTarget(targetIdValue, expression, evalOptions = {}) {
    let attached;
    try {
      attached = await send('Target.attachToTarget', { targetId: targetIdValue, flatten: true }, undefined, 5000);
    } catch (error) {
      throw mapCdpError(error);
    }
    const sid = attached && attached.sessionId;
    if (!sid) throw new QQWebError('target-unavailable', '伴唱处理扩展未就绪');
    try {
      const result = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: Boolean(evalOptions.awaitPromise),
        userGesture: false
      }, sid, evalOptions.timeout || evaluateTimeoutMs);
      if (!result || result.exceptionDetails) {
        const detail = result && result.exceptionDetails && result.exceptionDetails.exception
          ? result.exceptionDetails.exception.description : '';
        throw new QQWebError('evaluation-failed', '伴唱处理扩展未响应', { detail: String(detail || '').slice(0, 300) });
      }
      return result.result ? result.result.value : undefined;
    } catch (error) {
      if (error instanceof QQWebError) throw error;
      throw mapCdpError(error);
    } finally {
      try { await send('Target.detachFromTarget', { sessionId: sid }, undefined, 1500); } catch {}
    }
  }

  function onPageNavigation(listener) {
    if (typeof listener !== 'function') return () => {};
    pageNavListeners.add(listener);
    return () => { pageNavListeners.delete(listener); };
  }

  // 只有伴唱功能需要页面导航事件（用于重载后自动重新采集），按需开启，不影响普通播控会话。
  async function enablePageEvents() {
    if (!sessionId) await recoverPage();
    if (pageEventsSession === sessionId) return true;
    await send('Page.enable', {}, sessionId, 5000);
    pageEventsSession = sessionId;
    return true;
  }

  async function addInitScript(source) {
    if (!sessionId) await recoverPage();
    await send('Page.enable', {}, sessionId, 5000).catch(() => {});
    const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: String(source || '') }, sessionId, 5000);
    return { identifier: added && added.identifier ? added.identifier : '' };
  }

  function info() {
    return {
      pid: child && child.pid,
      targetId,
      browser: browserInfo && browserInfo.browser,
      autoplayBlocks,
      headed,
      alive: isAlive()
    };
  }

  function isAlive() {
    return Boolean(alive && !exitedFlag && !transportError && child && child.exitCode === null && !child.killed);
  }

  return {
    navigate,
    evaluate,
    activateOfficialPrompt,
    clickAt,
    listTargets,
    loadExtension,
    triggerAction,
    startServiceWorker,
    closeTarget,
    evaluateInTarget,
    onPageNavigation,
    enablePageEvents,
    addInitScript,
    holdStartupMedia,
    releaseStartupMedia,
    recoverPage,
    close,
    isAlive,
    info,
    get alive() { return isAlive(); }
  };
}

module.exports = {
  QQWebError,
  browserCandidates,
  resolveBrowserExecutable,
  browserNameFromPath,
  defaultProfileRoots,
  isDefaultProfilePath,
  validateDedicatedProfile,
  buildBrowserArgs,
  createBrowserSession
};
