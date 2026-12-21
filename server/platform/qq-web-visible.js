'use strict';
// 本机有界面专用 QQ 播放器：用户显式启动一个沿用项目专用配置的 Edge/Chrome 窗口，
// 本模块负责启动/托管这个实例，并通过仅回环地址 + 本地随机令牌提供控制接口。
// 浏览器只由本机入口进程持有；配对服务只连接它，不接管其它浏览器页面、不读取凭据、
// 不模拟键鼠、不置前窗口、不绕过登录或自动播放限制。
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  createBrowserSession,
  resolveBrowserExecutable,
  validateDedicatedProfile
} = require('./qq-web-cdp');
const {
  OFFICIAL_ORIGIN,
  PLAYER_PATH,
  createQQWebAdapter,
  normalizeBaseUrl,
  isValidMid,
  snapshotExpression
} = require('./qq-web');

const DISCOVERY_APP = 'lan-music-remote-qq-web-player';
const DISCOVERY_VERSION = 1;

function normalizeProfileKey(profileDir, options = {}) {
  const raw = String(profileDir || '').trim();
  if (!raw) return '';
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    return path.win32.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  return path.posix.resolve(raw).replace(/\/+$/, '');
}

function profileFingerprint(profileDir, options = {}) {
  const key = normalizeProfileKey(profileDir, options);
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex');
}

function defaultDiscoveryPath(profileDir, options = {}) {
  if (options.discoveryPath) return path.resolve(String(options.discoveryPath));
  const env = options.env || process.env;
  if (env.QQ_WEB_PLAYER_DISCOVERY) return path.resolve(String(env.QQ_WEB_PLAYER_DISCOVERY));
  const hash = profileFingerprint(profileDir, options);
  const suffix = hash ? hash.slice(0, 16) : 'default';
  const tmp = options.tmpDir || os.tmpdir();
  return path.join(tmp, `lmr-qq-web-player-${suffix}.json`);
}

function readDiscoveryFile(discoveryPath) {
  try {
    const raw = fs.readFileSync(discoveryPath, 'utf8');
    const data = JSON.parse(raw);
    if (!data || data.app !== DISCOVERY_APP || data.version !== DISCOVERY_VERSION) return null;
    if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return null;
    if (typeof data.token !== 'string' || data.token.length < 32) return null;
    if (!Number.isInteger(data.pid) || data.pid <= 0) return null;
    if (typeof data.profileHash !== 'string' || data.profileHash.length !== 64) return null;
    return data;
  } catch {
    return null;
  }
}

function writeDiscoveryFile(discoveryPath, data) {
  const dir = path.dirname(discoveryPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${discoveryPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  try {
    fs.renameSync(tmp, discoveryPath);
  } catch {
    try { fs.writeFileSync(discoveryPath, JSON.stringify(data), { mode: 0o600 }); } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
}

function removeOwnDiscoveryFile(discoveryPath, token) {
  try {
    const current = readDiscoveryFile(discoveryPath);
    if (current && current.token === token) fs.rmSync(discoveryPath, { force: true });
  } catch {}
}

function blankState(extra = {}) {
  return {
    ok: false,
    running: false,
    known: false,
    client: 'qq-web',
    title: '',
    artist: '',
    album: '',
    mid: '',
    playing: false,
    status: 'Unknown',
    position: 0,
    duration: 0,
    seekable: false,
    transport: false,
    loggedIn: null,
    loginRequired: false,
    firstPlayRequired: false,
    playMode: null,
    playModeText: '',
    sm: false,
    background: null,
    focused: null,
    visibility: null,
    userActivated: null,
    mediaCount: 0,
    documentId: null,
    code: null,
    error: null,
    notice: null,
    ...extra
  };
}

function playerNotRunningState(action, detail) {
  return blankState({
    ok: false,
    action,
    running: false,
    known: false,
    code: 'player-not-running',
    error: detail || '专用有界面 QQ 播放器未运行，请重新运行 QQ 预览入口打开专用窗口'
  });
}

function hostErrorState(action, code, message) {
  return blankState({
    ok: false,
    action,
    code: code || 'player-unavailable',
    error: message || '专用有界面 QQ 播放器暂不可用'
  });
}

function createQQWebVisibleAdapter(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home;
  const enabled = options.enabled === true;
  const profileDir = String(options.profileDir || '').trim();
  const executablePath = String(options.executablePath || '').trim();
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch.bind(globalThis);
  const tmpDir = options.tmpDir;
  const discoveryPath = options.discoveryPath
    ? path.resolve(String(options.discoveryPath))
    : defaultDiscoveryPath(profileDir, { platform, env, tmpDir });
  const requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs))
    ? Math.max(500, Number(options.requestTimeoutMs))
    : 25000;
  const capsTimeoutMs = Number.isFinite(Number(options.capsTimeoutMs))
    ? Math.max(300, Number(options.capsTimeoutMs))
    : 1800;

  let closed = false;
  let lastCaps = null;
  let lastDiagnostics = {
    connected: false,
    playerRunning: false,
    browser: '',
    targetId: null,
    documentId: null,
    documentChanges: 0,
    hostPid: null,
    lastErrorCode: null,
    loggedIn: null
  };

  function profileInfo() {
    const profile = validateDedicatedProfile(profileDir, { platform, env, home });
    const browser = resolveBrowserExecutable({
      executablePath: executablePath || undefined,
      platform,
      env,
      home
    });
    return { profile, browser };
  }

  async function readDiscovery() {
    if (!profileDir) return { error: { code: 'profile-required', error: '需要提供项目专用的浏览器配置目录' } };
    const profile = validateDedicatedProfile(profileDir, { platform, env, home });
    if (!profile.ok) return { error: { code: profile.code, error: profile.error } };
    const data = readDiscoveryFile(discoveryPath);
    if (!data) return { error: { code: 'player-not-running', error: '专用有界面 QQ 播放器未运行，请重新运行 QQ 预览入口打开专用窗口' } };
    const expected = profileFingerprint(profile.path, { platform });
    if (data.profileHash !== expected) {
      return { error: { code: 'player-profile-mismatch', error: '专用有界面播放器使用了另一个浏览器配置目录' } };
    }
    return { data, profile };
  }

  async function request(route, { method = 'GET', body, timeoutMs = requestTimeoutMs } = {}) {
    if (closed) return { error: { code: 'closed', error: 'QQ 网页播放器已关闭' } };
    const found = await readDiscovery();
    if (found.error) return { error: found.error };
    const { data } = found;
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${data.port}${route}`, {
        method,
        headers: {
          'x-lmr-token': data.token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      return { error: { code: 'player-not-running', error: '专用有界面 QQ 播放器未响应，请确认电脑上的播放器窗口仍在运行' } };
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return { error: { code: 'player-unauthorized', error: '专用有界面播放器的本地认证失败，请重新启动播放器' } };
      }
      return {
        error: {
          code: (json && json.code) || 'player-unreachable',
          error: (json && json.error) || '专用有界面 QQ 播放器处理失败'
        }
      };
    }
    if (!json || typeof json !== 'object') {
      return { error: { code: 'player-unreachable', error: '专用有界面 QQ 播放器返回了无法识别的内容' } };
    }
    lastDiagnostics.connected = true;
    lastDiagnostics.playerRunning = true;
    if (json.documentId !== undefined) lastDiagnostics.documentId = json.documentId;
    if (json.targetId !== undefined) lastDiagnostics.targetId = json.targetId;
    if (json.documentChanges !== undefined && Number.isFinite(Number(json.documentChanges))) {
      lastDiagnostics.documentChanges = Number(json.documentChanges);
    }
    if (json.code) lastDiagnostics.lastErrorCode = json.code;
    if (json.loggedIn === true || json.loggedIn === false) lastDiagnostics.loggedIn = json.loggedIn;
    if (json.code === 'login-required') lastDiagnostics.loggedIn = false;
    return { data: json, discovery: data };
  }

  async function caps() {
    const { profile, browser } = profileInfo();
    const base = {
      adapter: 'qq-web',
      label: 'QQ 官方网页播放器（本机有界面专用实例）',
      mode: 'opt-in',
      defaultEnabled: false,
      enabled: Boolean(enabled),
      visible: true,
      entryRequired: true,
      available: Boolean(profile.ok && browser.path),
      profileConfigured: Boolean(profileDir),
      profileSafe: Boolean(profile.ok),
      browser: (browser && browser.name) || '',
      login: 'unknown',
      playerRunning: false,
      capabilities: {
        status: 'opt-in',
        transport: 'visible',
        timeline: 'conditional',
        pauseResume: 'conditional',
        selectTrack: 'conditional',
        sameDocument: 'conditional',
        reconnect: 'opt-in',
        seek: true,
        mode: true,
        queue: true,
        accountPlaylists: true,
        fallbackToNetease: false
      },
      notes: [
        '默认关闭；需要用户先在电脑本地启动专用有界面播放器。',
        '登录由同一个专用浏览器配置保存，后续启动自动复用；失效时才需要重新登录。',
        '未登录时手机页与电脑入口都会给出登录引导；未登录不会暂停另一音源。',
        '首次播放若被浏览器拦截，需在电脑专用窗口手动点一次播放；不模拟输入、不置前窗口、不绕过限制。',
        '后续手机控制保留同一浏览器文档，不因轮询、切歌或服务重连刷新页面；不回落网易云。'
      ]
    };
    if (!profileDir) {
      return { ...base, code: 'profile-required', error: '未配置专用浏览器目录' };
    }
    if (!profile.ok) {
      return { ...base, code: profile.code, error: profile.error };
    }
    if (!browser.path) {
      return { ...base, code: 'browser-not-found', error: '未找到可用的 Edge 或 Chrome 浏览器' };
    }
    const result = await request('/v1/caps', { timeoutMs: capsTimeoutMs });
    if (result.error) {
      lastDiagnostics.connected = false;
      lastDiagnostics.playerRunning = false;
      lastDiagnostics.lastErrorCode = result.error.code;
      return {
        ...base,
        playerRunning: false,
        code: result.error.code,
        error: result.error.error
      };
    }
    const hostCaps = result.data || {};
    const safeHostCaps = {
      adapter: 'qq-web',
      enabled: Boolean(enabled),
      available: hostCaps.available !== false,
      profileConfigured: true,
      profileSafe: true,
      browser: typeof hostCaps.browser === 'string' && hostCaps.browser ? hostCaps.browser : base.browser,
      login: typeof hostCaps.login === 'string' ? hostCaps.login : 'unknown',
      capabilities: hostCaps.capabilities && typeof hostCaps.capabilities === 'object' ? hostCaps.capabilities : {},
      notes: Array.isArray(hostCaps.notes) ? hostCaps.notes : []
    };
    const out = {
      ...base,
      ...safeHostCaps,
      adapter: 'qq-web',
      label: base.label,
      mode: 'opt-in',
      defaultEnabled: false,
      enabled: Boolean(enabled),
      visible: true,
      entryRequired: true,
      playerRunning: true,
      ready: true,
      capabilities: {
        ...safeHostCaps.capabilities,
        ...base.capabilities,
        visiblePlayer: true,
        sameDocument: 'conditional',
        fallbackToNetease: false
      }
    };
    lastCaps = out;
    lastDiagnostics.connected = true;
    lastDiagnostics.playerRunning = true;
    lastDiagnostics.browser = out.browser;
    lastDiagnostics.hostPid = result.discovery && result.discovery.pid ? result.discovery.pid : null;
    lastDiagnostics.lastErrorCode = null;
    return out;
  }

  async function start() {
    if (!enabled) return blankState({ action: 'start', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/start', { method: 'POST', body: {}, timeoutMs: capsTimeoutMs });
    if (result.error) return hostErrorState('start', result.error.code, result.error.error);
    return result.data;
  }

  async function select(mid, context = {}) {
    if (!enabled) return blankState({ action: 'select', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    if (!isValidMid(mid)) {
      return blankState({ action: 'select', code: 'invalid-mid', error: '歌曲编号不正确' });
    }
    const body = { mid };
    if (context && Array.isArray(context.queue) && context.queue.length) body.queue = context.queue;
    const result = await request('/v1/select', { method: 'POST', body, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('select', result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function status() {
    if (!enabled) return blankState({ action: 'status', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/status', { timeoutMs: 12000 });
    if (result.error) return playerNotRunningState('status', result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function act(action, context = {}) {
    if (!enabled) return blankState({ action, code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const body = { action };
    if (context && context.value !== undefined) body.value = context.value;
    const result = await request('/v1/act', { method: 'POST', body, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState(action, result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function seek(position) {
    if (!enabled) return blankState({ action: 'seek', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/seek', { method: 'POST', body: { position }, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('seek', result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function queue() {
    if (!enabled) return blankState({ action: 'queue', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/queue', { timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('queue', result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function queuePlay(index) {
    if (!enabled) return blankState({ action: 'queue-play', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/queue/play', { method: 'POST', body: { index }, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('queue-play', result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    if (result.data.targetId !== undefined) lastDiagnostics.targetId = result.data.targetId;
    return result.data;
  }

  async function queueAddNext(song) {
    if (!enabled) return blankState({ action: 'queue-add-next', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/queue/add-next', { method: 'POST', body: { song }, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('queue-add-next', result.error.code, result.error.error);
    return result.data;
  }

  async function queueMove(from, to) {
    if (!enabled) return blankState({ action: 'queue-move', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/queue/move', { method: 'POST', body: { from, to }, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('queue-move', result.error.code, result.error.error);
    return result.data;
  }

  async function accountPlaylists() {
    if (!enabled) return blankState({ action: 'account-playlists', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/account/playlists', { timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('account-playlists', result.error.code, result.error.error);
    return result.data;
  }

  async function accountPlaylist(id) {
    if (!enabled) return blankState({ action: 'account-playlist', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/account/playlist', { method: 'POST', body: { id: String(id || '') }, timeoutMs: requestTimeoutMs });
    if (result.error) return hostErrorState('account-playlist', result.error.code, result.error.error);
    return result.data;
  }

  async function reconnect() {
    if (!enabled) return blankState({ action: 'reconnect', code: 'disabled', error: 'QQ 官方网页播放器未启用' });
    const result = await request('/v1/reconnect', { method: 'POST', body: {}, timeoutMs: 12000 });
    if (result.error) return hostErrorState('reconnect', result.error.code, result.error.error);
    if (result.data.documentId !== undefined) lastDiagnostics.documentId = result.data.documentId;
    return result.data;
  }

  async function close() {
    closed = true;
    lastDiagnostics.connected = false;
    // 用户启动的可见窗口归本机入口进程所有；服务关闭/重连不关闭浏览器、不刷新页面。
    return { ok: true, closed: true, owned: false };
  }

  function diagnostics() {
    return {
      adapter: 'qq-web',
      mode: 'visible',
      enabled: Boolean(enabled),
      closed,
      connected: Boolean(lastDiagnostics.connected),
      connectionState: lastDiagnostics.connected ? 'connected' : 'disconnected',
      playerRunning: Boolean(lastDiagnostics.playerRunning),
      reconnects: 0,
      lastErrorCode: lastDiagnostics.lastErrorCode,
      browser: lastDiagnostics.browser || (lastCaps && lastCaps.browser) || '',
      targetId: lastDiagnostics.targetId,
      documentId: lastDiagnostics.documentId,
      documentChanges: lastDiagnostics.documentChanges,
      loggedIn: lastDiagnostics.loggedIn,
      pid: lastDiagnostics.hostPid,
      hostPid: lastDiagnostics.hostPid
    };
  }

  return {
    id: 'qq-web',
    visible: true,
    caps,
    start,
    select,
    selectTrack: select,
    status,
    act,
    seek,
    queue,
    queuePlay,
    queueAddNext,
    queueMove,
    accountPlaylists,
    accountPlaylist,
    reconnect,
    close,
    diagnostics,
    discoveryPath
  };
}

function safeTokenEqual(got, expected) {
  const a = Buffer.from(String(got || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readRequestBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('body too large'), { status: 413, code: 'body-too-large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('invalid body'), { status: 400, code: 'invalid-body' }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('invalid body'), { status: 400, code: 'invalid-body' }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function probeExistingHost(discoveryPath, profileHash, timeoutMs = 900) {
  const data = readDiscoveryFile(discoveryPath);
  if (!data || data.profileHash !== profileHash) return null;
  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  if (!fetchImpl) return null;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${data.port}/v1/caps`, {
      headers: { 'x-lmr-token': data.token },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || json.adapter !== 'qq-web') return null;
    return { ...data, browser: json.browser || '' };
  } catch {
    return null;
  }
}

async function createVisiblePlayerHost(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home;
  const profileDir = String(options.profileDir || '').trim();
  const profile = validateDedicatedProfile(profileDir, { platform, env, home });
  if (!profile.ok) return { ok: false, code: profile.code, error: profile.error };
  const allowLocalFixture = options.allowLocalFixture === true;
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(options.baseUrl || OFFICIAL_ORIGIN, allowLocalFixture);
  } catch (error) {
    return { ok: false, code: error.code || 'invalid-origin', error: error.message || '播放器地址不正确' };
  }
  const browser = resolveBrowserExecutable({
    executablePath: options.executablePath,
    platform,
    env,
    home
  });
  if (!browser.path) return { ok: false, code: 'browser-not-found', error: '未找到可用的 Edge 或 Chrome 浏览器' };
  const profileHash = profileFingerprint(profile.path, { platform });
  const discoveryPath = options.discoveryPath
    ? path.resolve(String(options.discoveryPath))
    : defaultDiscoveryPath(profile.path, { platform, env, tmpDir: options.tmpDir, });
  const existing = await probeExistingHost(discoveryPath, profileHash);
  if (existing) {
    return {
      ok: false,
      code: 'already-running',
      error: '这个专用配置的 QQ 播放器已经在运行，请使用已打开的窗口',
      existing
    };
  }

  let session = null;
  let adapter = null;
  let server = null;
  let token = '';
  let closed = false;
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  let monitor = null;

  const createSession = options.sessionFactory || createBrowserSession;
  try {
    session = await createSession({
      executablePath: browser.path,
      profileDir: profile.path,
      platform,
      env,
      home,
      headed: true,
      visible: true,
      reuseInitialPage: true,
      windowsHide: options.windowsHide !== undefined ? options.windowsHide !== false : false,
      muteAudio: options.muteAudio === true,
      startupTimeoutMs: options.startupTimeoutMs,
      evaluateTimeoutMs: options.evaluateTimeoutMs
    });
  } catch (error) {
    return {
      ok: false,
      code: error.code || 'browser-start-failed',
      error: error.message || '专用有界面浏览器启动失败'
    };
  }

  const sharedSession = session;
  try {
    adapter = createQQWebAdapter({
      enabled: true,
      profileDir: profile.path,
      executablePath: browser.path,
      platform,
      env,
      home,
      muteAudio: options.muteAudio === true,
      extraControls: options.extraControls === undefined ? true : options.extraControls === true,
      preserveDocument: true,
      autoReconnect: false,
      allowPageRecovery: false,
      settleMs: options.settleMs !== undefined ? options.settleMs : 2500,
      pollMs: options.pollMs !== undefined ? options.pollMs : 250,
      navigationTimeoutMs: options.navigationTimeoutMs !== undefined ? options.navigationTimeoutMs : 20000,
      sameDocumentSwitchTimeoutMs: options.sameDocumentSwitchTimeoutMs !== undefined ? options.sameDocumentSwitchTimeoutMs : 8000,
      playVerifyTimeoutMs: options.playVerifyTimeoutMs,
      progressSampleMs: options.progressSampleMs,
      pauseObserveMs: options.pauseObserveMs,
      evaluateTimeoutMs: options.evaluateTimeoutMs,
      sessionFactory: async () => {
        if (!sharedSession || !sharedSession.isAlive()) {
          throw Object.assign(new Error('有界面播放器连接已断开'), { code: 'browser-disconnected' });
        }
        return sharedSession;
      }
    });
    const decorate = (result) => {
      if (!result || typeof result !== 'object') return result;
      const diag = adapter && typeof adapter.diagnostics === 'function' ? adapter.diagnostics() : {};
      return {
        ...result,
        documentId: result.documentId !== undefined ? result.documentId : (diag.documentId || null),
        documentChanges: Number.isFinite(Number(result.documentChanges))
          ? Number(result.documentChanges)
          : (Number.isFinite(Number(diag.documentChanges)) ? Number(diag.documentChanges) : 0),
        targetId: result.targetId !== undefined ? result.targetId : (diag.targetId || null)
      };
    };
    const started = await adapter.start();
    if (!started || !started.ok) {
      throw Object.assign(new Error((started && started.error) || '有界面播放器初始化失败'), {
        code: (started && started.code) || 'player-start-failed'
      });
    }
    await sharedSession.navigate(`${baseUrl}${PLAYER_PATH}`);
    const readyDeadline = Date.now() + (Number(options.navigationTimeoutMs) || 15000);
    let ready = false;
    let readySnap = null;
    while (Date.now() < readyDeadline) {
      try {
        const snap = await sharedSession.evaluate(snapshotExpression(baseUrl), {
          awaitPromise: false,
          timeout: 2500
        });
        if (snap && snap.pageReady && !snap.__wrongPage && snap.controls && snap.controls.play && snap.controls.next && snap.controls.prev) {
          ready = true;
          readySnap = snap;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!ready) throw Object.assign(new Error('官网播放器页面加载超时'), { code: 'page-not-ready' });
    try { await adapter.status(); } catch {}

    const logLines = [];
    const logGuidance = typeof options.log === 'function'
      ? options.log
      : (options.log === false ? () => {} : (line) => { try { console.log(line); } catch {} });
    const emitGuidance = (line) => {
      logLines.push(line);
      try { logGuidance(line); } catch {}
    };
    const printLoginGuide = (expired) => {
      if (expired) {
        emitGuidance('【需要重新登录】QQ 音乐登录已失效，请在电脑专用 Edge 窗口重新登录；完成后会自动识别。');
      } else {
        emitGuidance('【需要登录】请在电脑已打开的专用 Edge 窗口点击“登录”，用 QQ 或微信扫码完成官网登录。登录完成后会自动识别，无需重启服务或重新配置。');
      }
    };
    const printLoggedIn = () => {
      emitGuidance('【已登录】检测到 QQ 音乐登录状态。登录由同一个专用浏览器配置保存，下次启动会继续沿用，不会重复要求登录。');
    };
    const printFirstPlay = () => {
      emitGuidance('【首次播放】浏览器限制自动播放时，请在电脑专用 QQ 音乐窗口手动点一次播放完成首次激活。首次激活可能先播放官网原有歌曲；激活前手机点选的新歌不会开始，激活后回到手机重新点选即可播放，之后可直接暂停、续播、上一首/下一首、拖动进度、切换播放模式和点队列。');
    };
    let guidanceLoggedIn = null;
    let firstPlayHintShown = false;
    const applyGuidance = (snap, initial) => {
      if (!snap || snap.__wrongPage || !snap.pageReady) return;
      const logged = snap.loggedIn === true ? true : (snap.loggedIn === false ? false : null);
      if (logged === true) {
        if (initial || guidanceLoggedIn !== true) {
          if (initial) printLoggedIn();
          else emitGuidance('【已检测到 QQ 音乐登录】登录状态已由专用浏览器配置保存，后续启动直接复用。');
          guidanceLoggedIn = true;
        }
        if (snap.userActivated === true) {
          firstPlayHintShown = true;
        } else if (!firstPlayHintShown) {
          printFirstPlay();
          firstPlayHintShown = true;
        }
      } else if (logged === false) {
        if (initial) {
          printLoginGuide(false);
        } else if (guidanceLoggedIn === true) {
          printLoginGuide(true);
        } else if (guidanceLoggedIn !== false) {
          printLoginGuide(false);
        }
        guidanceLoggedIn = false;
        firstPlayHintShown = false;
      } else if (initial) {
        guidanceLoggedIn = null;
      }
    };
    applyGuidance(readySnap, true);
    let guidanceTimer = null;
    let guidanceBusy = false;
    if (options.guidanceMonitor !== false) {
      guidanceTimer = setInterval(async () => {
        if (guidanceBusy || closed || !sharedSession || !sharedSession.isAlive()) return;
        guidanceBusy = true;
        try {
          let snap = null;
          if (adapter && typeof adapter.status === 'function') {
            const st = await adapter.status();
            if (st && typeof st === 'object') {
              snap = {
                pageReady: true,
                wrongPage: false,
                loggedIn: st.loggedIn,
                userActivated: st.userActivated === true
              };
            }
          }
          if (!snap) {
            snap = await sharedSession.evaluate(snapshotExpression(baseUrl), {
              awaitPromise: false,
              timeout: 2000
            });
          }
          applyGuidance(snap, false);
        } catch {} finally {
          guidanceBusy = false;
        }
      }, Number.isFinite(Number(options.guidanceIntervalMs)) ? Math.max(300, Number(options.guidanceIntervalMs)) : 1500);
      if (guidanceTimer.unref) guidanceTimer.unref();
    }

    token = crypto.randomBytes(32).toString('hex');
    server = http.createServer(async (req, res) => {
      try {
        if (!safeTokenEqual(req.headers['x-lmr-token'], token)) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', error: '本地播放器认证失败' });
          return;
        }
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/v1/caps' && req.method === 'GET') {
          const caps = await adapter.caps();
          sendJson(res, 200, {
            ...caps,
            adapter: 'qq-web',
            label: 'QQ 官方网页播放器（本机有界面专用实例）',
            browser: browser.name || caps.browser || '',
            visible: true,
            playerRunning: true,
            hostPid: process.pid,
            profileHash
          });
          return;
        }
        if (url.pathname === '/v1/start' && req.method === 'POST') {
          sendJson(res, 200, decorate(await adapter.start()));
          return;
        }
        if (url.pathname === '/v1/select' && req.method === 'POST') {
          const body = await readRequestBody(req);
          const mid = String(body.mid || '');
          const context = Array.isArray(body.queue) ? { queue: body.queue } : {};
          sendJson(res, 200, decorate(await adapter.select(mid, context)));
          return;
        }
        if (url.pathname === '/v1/status' && req.method === 'GET') {
          sendJson(res, 200, decorate(await adapter.status()));
          return;
        }
        if (url.pathname === '/v1/act' && req.method === 'POST') {
          const body = await readRequestBody(req);
          const context = body && body.value !== undefined ? { value: body.value } : {};
          sendJson(res, 200, decorate(await adapter.act(String(body.action || ''), context)));
          return;
        }
        if (url.pathname === '/v1/seek' && req.method === 'POST') {
          const body = await readRequestBody(req);
          sendJson(res, 200, decorate(await adapter.seek(Number(body.position))));
          return;
        }
        if (url.pathname === '/v1/queue' && req.method === 'GET') {
          sendJson(res, 200, decorate(await adapter.queue()));
          return;
        }
        if (url.pathname === '/v1/queue/play' && req.method === 'POST') {
          const body = await readRequestBody(req);
          sendJson(res, 200, decorate(await adapter.queuePlay(Number(body.index))));
          return;
        }
        if (url.pathname === '/v1/queue/add-next' && req.method === 'POST') {
          const body = await readRequestBody(req);
          sendJson(res, 200, decorate(await adapter.queueAddNext(body.song)));
          return;
        }
        if (url.pathname === '/v1/queue/move' && req.method === 'POST') {
          const body = await readRequestBody(req);
          sendJson(res, 200, decorate(await adapter.queueMove(Number(body.from), Number(body.to))));
          return;
        }
        if (url.pathname === '/v1/account/playlists' && req.method === 'GET') {
          sendJson(res, 200, await adapter.accountPlaylists());
          return;
        }
        if (url.pathname === '/v1/account/playlist' && req.method === 'POST') {
          const body = await readRequestBody(req);
          sendJson(res, 200, await adapter.accountPlaylist(String(body.id || '')));
          return;
        }
        if (url.pathname === '/v1/reconnect' && req.method === 'POST') {
          sendJson(res, 200, decorate(await adapter.reconnect()));
          return;
        }
        if (url.pathname === '/v1/diagnostics' && req.method === 'GET') {
          const diag = adapter.diagnostics();
          const info = sharedSession && typeof sharedSession.info === 'function' ? sharedSession.info() : {};
          sendJson(res, 200, {
            ...diag,
            browser: browser.name || diag.browser || '',
            hostPid: process.pid,
            targetId: (info && info.targetId) || diag.targetId || null,
            headed: true,
            visible: true,
            profileHash
          });
          return;
        }
        sendJson(res, 404, { ok: false, code: 'not-found', error: '未知操作' });
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          ok: false,
          code: (error && error.code) || 'host-error',
          error: error && error.status === 413 ? '请求内容过大' : '本机播放器处理失败'
        });
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const discovery = {
      app: DISCOVERY_APP,
      version: DISCOVERY_VERSION,
      pid: process.pid,
      port,
      token,
      profileHash,
      startedAt: Date.now()
    };
    writeDiscoveryFile(discoveryPath, discovery);

    const close = async () => {
      if (closed) return { ok: true, closed: true };
      closed = true;
      if (monitor) clearInterval(monitor);
      if (guidanceTimer) clearInterval(guidanceTimer);
      removeOwnDiscoveryFile(discoveryPath, token);
      if (server) await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
      try { if (adapter) await adapter.close(); } catch {}
      try { if (sharedSession && sharedSession.isAlive()) await sharedSession.close(); } catch {}
      resolveExited({ ok: true, closed: true });
      return { ok: true, closed: true };
    };
    monitor = setInterval(() => {
      if (!sharedSession.isAlive()) {
        close().catch(() => {});
      }
    }, 500);
    if (monitor.unref) monitor.unref();

    return {
      ok: true,
      port,
      discoveryPath,
      profileHash,
      browser: browser.name,
      pid: process.pid,
      adapter,
      session: sharedSession,
      server,
      get token() { return token; },
      exited,
      close,
      logLines,
      diagnostics: () => {
        const diag = adapter.diagnostics();
        const info = sharedSession.info ? sharedSession.info() : {};
        return {
          ...diag,
          browser: browser.name || diag.browser || '',
          hostPid: process.pid,
          port,
          headed: true,
          visible: true,
          targetId: info.targetId || diag.targetId || null,
          profileHash
        };
      }
    };
  } catch (error) {
    try { if (adapter) await adapter.close(); } catch {}
    try { if (sharedSession && sharedSession.isAlive()) await sharedSession.close(); } catch {}
    return {
      ok: false,
      code: error.code || 'player-start-failed',
      error: error.message || '专用有界面播放器启动失败'
    };
  }
}

module.exports = {
  DISCOVERY_APP,
  DISCOVERY_VERSION,
  normalizeProfileKey,
  profileFingerprint,
  defaultDiscoveryPath,
  readDiscoveryFile,
  writeDiscoveryFile,
  removeOwnDiscoveryFile,
  createQQWebVisibleAdapter,
  createVisiblePlayerHost
};
