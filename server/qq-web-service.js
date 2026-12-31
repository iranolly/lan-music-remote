'use strict';
// 将默认关闭的 QQ 网页后台适配器接入配对服务：
// - 所有操作串行执行，避免快捷连点或并发请求争抢同一页面；
// - 启动/选择失败如实返回，保持原音源状态；
// - 只封装适配器的公开状态，不读取或暴露浏览器配置目录、Cookie、令牌；
// - 关闭服务时关闭自己启动的专用浏览器。
const { createQQWebAdapter, isValidMid } = require('./platform/qq-web');
const { createQQWebVisibleAdapter } = require('./platform/qq-web-visible');

const TRUTHY_RE = /^(?:1|true|yes|on)$/i;

function isTruthy(value) {
  return TRUTHY_RE.test(String(value == null ? '' : value).trim());
}

function blankState(extra = {}) {
  return {
    ok: false,
    running: false,
    known: false,
    web: true,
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
    volume: null,
    sm: false,
    background: null,
    focused: null,
    visibility: null,
    userActivated: null,
    mediaCount: 0,
    code: null,
    error: null,
    notice: null,
    ...extra
  };
}

function safeText(value) {
  return typeof value === 'string' ? value : '';
}

function normalizeState(raw, fallback = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const merged = blankState({
    ...fallback,
    ...source,
    web: true,
    client: 'qq-web',
    sm: false
  });
  merged.ok = Boolean(source.ok);
  merged.running = Boolean(source.running);
  merged.known = Boolean(source.known);
  merged.playing = Boolean(source.playing);
  merged.transport = Boolean(source.transport);
  merged.seekable = Boolean(source.seekable);
  merged.loggedIn = source.loggedIn === true ? true : (source.loggedIn === false ? false : null);
  merged.loginRequired = Boolean(source.loginRequired || source.loggedIn === false || source.code === 'login-required');
  merged.ok = Boolean(source.ok) && !merged.loginRequired;
  merged.firstPlayRequired = Boolean(source.firstPlayRequired);
  merged.playMode = Number.isInteger(source.playMode) && source.playMode >= 0 && source.playMode <= 3 ? source.playMode : null;
  merged.playModeText = safeText(source.playModeText);
  merged.title = safeText(merged.title);
  merged.artist = safeText(merged.artist);
  merged.album = safeText(merged.album);
  merged.mid = safeText(merged.mid);
  merged.status = safeText(merged.status) || 'Unknown';
  merged.position = Number.isFinite(Number(merged.position)) && Number(merged.position) >= 0 ? Number(merged.position) : 0;
  merged.duration = Number.isFinite(Number(merged.duration)) && Number(merged.duration) >= 0 ? Number(merged.duration) : 0;
  merged.mediaCount = Number.isFinite(Number(merged.mediaCount)) && Number(merged.mediaCount) >= 0 ? Number(merged.mediaCount) : 0;
  const rawVolume = merged.volume;
  merged.volume = typeof rawVolume === 'number' && Number.isFinite(rawVolume)
    ? Math.max(0, Math.min(1, rawVolume)) : null;
  merged.code = merged.code ? String(merged.code) : null;
  merged.error = merged.error ? String(merged.error) : null;
  merged.notice = merged.notice ? String(merged.notice) : null;
  delete merged.expectedMid;
  return merged;
}

function friendlyError(code, fallback) {
  switch (code) {
    case 'profile-required': return '未配置专用浏览器目录';
    case 'unsafe-profile': return '专用浏览器目录不安全，不能使用日常浏览器目录或主目录';
    case 'browser-not-found': return '未找到可用的 Edge 或 Chrome 浏览器';
    case 'profile-invalid': return '专用浏览器配置路径不是目录';
    case 'profile-unavailable': return '无法访问专用浏览器配置目录';
    case 'browser-start-failed': return '专用浏览器启动失败';
    case 'browser-disconnected': return '专用浏览器连接已断开';
    case 'player-not-running': return '专用有界面 QQ 播放器未运行，请重新运行 QQ 预览入口或启动专用有界面播放器';
    case 'player-profile-mismatch': return '电脑上的专用播放器使用了另一个浏览器配置目录';
    case 'player-unauthorized': return '专用播放器本地认证失败，请重新启动电脑上的播放器';
    case 'player-unreachable': return '专用有界面 QQ 播放器未响应，请重新启动电脑上的播放器';
    case 'player-start-failed': return '专用有界面 QQ 播放器启动失败';
    case 'login-required': return '请先在电脑专用 QQ 音乐窗口登录；登录完成后会自动识别，手机无需重复登录';
    case 'needs-user-gesture': return '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲';
    case 'mode-not-changed': return '官网播放模式没有切换成功，请重试';
    case 'seek-not-verified': return '官网进度条没有跳到指定位置，已恢复实际进度，请重试';
    case 'seek-unavailable': return '当前没有可拖动的播放进度';
    case 'invalid-position': return '播放进度位置不正确';
    case 'invalid-volume': return '音量必须在 0 到 1 之间';
    case 'volume-unavailable': return '官网暂未提供可调节的音量控件';
    case 'volume-not-verified': return 'QQ 官网未确认音量已改变';
    case 'queue-unavailable': return '官网队列尚未加载，请先在电脑官网播放器打开歌单';
    case 'queue-index-invalid': return '队列位置不正确，请刷新队列后重试';
    case 'account-playlists-unavailable': return '无法读取个人歌单，请确认电脑 QQ 音乐已登录后重试';
    case 'playlist-unavailable': return '无法读取这个 QQ 歌单，请确认歌单可访问或稍后重试';
    case 'invalid-id': return '歌单编号不正确';
    case 'control-missing': return '官网页面没有可用的播放控件，请重新启动专用播放器';
    case 'single-track-page': return '当前电脑播放器页面是单曲模式，请重新启动专用播放器后再试';
    case 'queue-required': return '切歌需要公开歌单队列信息，请从公开歌单重新点播';
    case 'queue-empty': return '切歌需要公开歌单队列信息，请从公开歌单重新点播';
    case 'song-not-in-queue': return '目标歌曲不在本次官网队列中';
    case 'storage-unavailable':
    case 'storage-write-failed': return '官网页面没有接受队列切换，未刷新页面，请重试或重新启动播放器';
    case 'document-reloaded': return '切换歌曲时页面发生刷新，未保留原播放环境';
    case 'document-changed': return '页面文档发生变化，操作已取消';
    case 'target-changed': return '播放器页面目标发生变化，已取消操作';
    case 'closed': return 'QQ 网页播放器已关闭';
    case 'unsupported': return 'QQ 网页播放器不可用';
    default: return fallback || 'QQ 网页播放器操作失败';
  }
}

function readiness(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'unsupported', error: friendlyError('unsupported') };
  }
  if (raw.profileConfigured === false) {
    return { ok: false, code: 'profile-required', error: friendlyError('profile-required') };
  }
  if (raw.profileSafe === false) {
    return { ok: false, code: 'unsafe-profile', error: friendlyError('unsafe-profile') };
  }
  if (raw.available === false) {
    return { ok: false, code: 'browser-not-found', error: friendlyError('browser-not-found') };
  }
  if (raw.playerRunning === false || (raw.visible === true && raw.playerRunning !== true)) {
    const code = raw.code || 'player-not-running';
    return { ok: false, code, error: raw.error || friendlyError(code) };
  }
  if (raw.visible === true && raw.code && raw.ready !== true) {
    return { ok: false, code: raw.code, error: raw.error || friendlyError(raw.code) };
  }
  return { ok: true };
}

function createQQWebService(options = {}) {
  const env = options.env || process.env;
  const injected = options.adapter && typeof options.adapter === 'object' ? options.adapter : null;
  const enabled = options.enabled !== undefined
    ? options.enabled === true
    : Boolean(injected) || isTruthy(env.QQ_WEB_ENABLED);
  if (!enabled) return null;

  const profileDir = String(
    options.profileDir !== undefined ? options.profileDir : (env.QQ_WEB_PROFILE_DIR || '')
  ).trim();
  const muteAudio = options.muteAudio !== undefined
    ? options.muteAudio === true
    : isTruthy(env.QQ_WEB_MUTE_AUDIO);
  const requestedMode = String(
    options.mode !== undefined
      ? options.mode
      : (env.QQ_WEB_MODE || (isTruthy(env.QQ_WEB_VISIBLE) ? 'visible' : 'headless'))
  ).trim().toLowerCase();
  const visible = options.visible === true || requestedMode === 'visible' || requestedMode === 'headed';
  const officialPromptClick = options.officialPromptClick === true;
  const adapter = injected || (visible
    ? createQQWebVisibleAdapter({
        ...(options.adapterOptions || {}),
        enabled: true,
        extraControls: options.extraControls === true,
        profileDir,
        env,
        platform: options.platform || process.platform,
        ...(options.home ? { home: options.home } : {})
      })
    : createQQWebAdapter({
        ...(options.adapterOptions || {}),
        enabled: true,
        extraControls: options.extraControls === true,
        profileDir,
        env,
        muteAudio,
        platform: options.platform || process.platform,
        ...(options.home ? { home: options.home } : {})
      }));

  let closed = false;
  let startedOnce = false;
  let lastMid = '';
  let lastState = null;
  let runtimeFailure = null;
  let queue = Promise.resolve();
  let readQueue = Promise.resolve();
  const accountPlaylistCacheMs = Number.isFinite(Number(options.accountPlaylistCacheMs))
    ? Math.max(0, Number(options.accountPlaylistCacheMs))
    : 30000;
  const accountPlaylistCache = new Map();

  function enqueue(fn) {
    const p = queue.then(fn, fn);
    queue = p.then(() => {}, () => {});
    return p;
  }

  // 个人歌单等只读请求走独立队列：大歌单读取/网络慢不会挡住播放器控制与状态轮询。
  function readEnqueue(fn) {
    const p = readQueue.then(fn, fn);
    readQueue = p.then(() => {}, () => {});
    return p;
  }

  function clearAccountPlaylistCache() {
    accountPlaylistCache.clear();
  }

  async function rawCaps() {
    if (!adapter || typeof adapter.caps !== 'function') return null;
    try {
      const value = await adapter.caps();
      return value && typeof value === 'object' ? value : null;
    } catch (_) {
      return null;
    }
  }

  async function preflight() {
    if (closed) return { ok: false, code: 'closed', error: friendlyError('closed') };
    return readiness(await rawCaps());
  }

  function remember(st) {
    lastState = st;
    if (st && (st.loginRequired || st.loggedIn === false || st.code === 'login-required')) {
      lastMid = '';
      clearAccountPlaylistCache();
    }
    else if (st && st.ok && isValidMid(st.mid)) lastMid = st.mid;
    else if (st && (st.code === 'no-track' || st.code === 'player-not-running' || st.running === false || st.known === false)) lastMid = '';
    if (st && (st.running || st.ok || st.loginRequired)) startedOnce = true;
  }

  function failedState(action, code, fallback, extra = {}) {
    return normalizeState(
      { ok: false, action, code, error: friendlyError(code, fallback), ...extra },
      { action }
    );
  }

  async function selectLocked(mid, context = {}) {
    if (closed) return failedState('select', 'closed');
    if (!isValidMid(mid)) {
      return normalizeState({
        ok: false,
        action: 'select',
        code: 'invalid-mid',
        error: '歌曲编号不正确',
        mid: safeText(mid)
      });
    }
    const pre = await preflight();
    if (!pre.ok) {
      const st = failedState('select', pre.code, pre.error);
      runtimeFailure = st;
      return st;
    }
    let raw;
    try {
      raw = await adapter.select(mid, context);
    } catch (error) {
      raw = {
        ok: false,
        action: 'select',
        code: (error && error.code) || 'select-failed',
        error: friendlyError(error && error.code, '未能定位到指定歌曲')
      };
    }
    const st = normalizeState(raw, { action: 'select', expectedMid: mid });
    if (st.running || st.ok) {
      startedOnce = true;
      runtimeFailure = null;
      if (st.ok && isValidMid(st.mid)) lastMid = st.mid;
    } else {
      startedOnce = false;
      lastMid = '';
      runtimeFailure = st;
    }
    lastState = st;
    return st;
  }

  async function actLocked(actionName, context = {}) {
    if (closed) return failedState(actionName, 'closed');
    if (visible && !startedOnce) {
      try { await statusLocked(); } catch {}
    }
    const extra = options.extraControls === true && ['volumeUp', 'volumeDown', 'volume', 'favorite'].includes(actionName);
    if (!extra && !['toggle', 'play', 'pause', 'next', 'prev', 'mode'].includes(actionName)) {
      return normalizeState({
        ok: false,
        action: actionName,
        status: 501,
        code: 'unsupported',
        error: '不支持的 QQ 网页操作'
      });
    }
    if (actionName !== 'mode' && actionName !== 'volume') {
      if (lastState && (lastState.loginRequired || lastState.loggedIn === false)) {
        return normalizeState({
          ...lastState,
          ok: false,
          action: actionName,
          code: 'login-required',
          error: lastState.error || friendlyError('login-required')
        });
      }
      if (!startedOnce || !lastMid) {
        return normalizeState({
          ok: false,
          action: actionName,
          code: 'no-track',
          error: '尚未选择 QQ 音乐歌曲'
        });
      }
    }
    let raw;
    try {
      raw = await adapter.act(actionName, context);
    } catch (error) {
      raw = {
        ok: false,
        action: actionName,
        code: (error && error.code) || 'action-failed',
        error: friendlyError(error && error.code, 'QQ 网页播放器操作失败')
      };
    }
    const st = normalizeState(raw, { action: actionName });
    remember(st);
    return st;
  }

  async function setVolumeLocked(value) {
    const action = 'volume';
    if (closed) return failedState(action, 'closed');
    if (options.extraControls !== true) {
      return normalizeState({ ok: false, action, status: 501, code: 'unsupported', error: '当前播放器不支持音量调节' });
    }
    const target = Number(value);
    if (!Number.isFinite(target) || target < 0 || target > 1) {
      return normalizeState({ ok: false, action, status: 400, code: 'invalid-volume', error: friendlyError('invalid-volume') });
    }
    if (visible && !startedOnce) {
      try { await statusLocked(); } catch {}
    }
    if (lastState && (lastState.loginRequired || lastState.loggedIn === false)) {
      return normalizeState({
        ...lastState,
        ok: false,
        action,
        code: 'login-required',
        error: lastState.error || friendlyError('login-required')
      });
    }
    const pre = await preflight();
    if (!pre.ok) return failedState(action, pre.code, pre.error);
    let raw;
    try {
      raw = await adapter.act(action, { value: target });
    } catch (error) {
      raw = {
        ok: false,
        action,
        code: (error && error.code) || 'action-failed',
        error: friendlyError(error && error.code, 'QQ 网页播放器操作失败')
      };
    }
    const st = normalizeState(raw, { action });
    remember(st);
    return st;
  }

  async function statusLocked() {
    if (closed) return failedState('status', 'closed');
    if (!startedOnce) {
      const pre = await preflight();
      if (!pre.ok) {
        const st = failedState('status', pre.code, pre.error);
        lastState = st;
        return st;
      }
      if ((visible || startedOnce) && adapter && typeof adapter.status === 'function') {
        let rawIdle;
        try {
          rawIdle = await adapter.status();
        } catch (error) {
          rawIdle = {
            ok: false,
            action: 'status',
            code: (error && error.code) || 'status-failed',
            error: friendlyError(error && error.code, '读取官网播放器状态失败')
          };
        }
        const idleState = normalizeState(rawIdle, { action: 'status' });
        if (idleState.running || idleState.ok || idleState.known) {
          remember(idleState);
          lastState = idleState;
          return idleState;
        }
        if (idleState.code && !['not-started', 'no-track'].includes(idleState.code)) {
          lastState = idleState;
          return idleState;
        }
      }
      if (runtimeFailure) return runtimeFailure;
      const idle = normalizeState({
        ok: true,
        action: 'status',
        idle: true,
        running: false,
        known: false,
        code: 'no-track',
        error: null
      });
      lastState = idle;
      return idle;
    }
    let raw;
    try {
      raw = await adapter.status();
    } catch (error) {
      raw = {
        ok: false,
        action: 'status',
        code: (error && error.code) || 'status-failed',
        error: friendlyError(error && error.code, '读取官网播放器状态失败')
      };
    }
    const st = normalizeState(raw, { action: 'status' });
    remember(st);
    return st;
  }

  async function pauseIfPlayingLocked() {
    if (closed) return { ok: true, wasPlaying: false };
    if (!startedOnce && !visible) return { ok: true, wasPlaying: false };
    const st = await statusLocked();
    if (st && st.playing === true) {
      let raw;
      try {
        raw = await adapter.act('pause');
      } catch (error) {
        raw = {
          ok: false,
          action: 'pause',
          code: (error && error.code) || 'pause-failed',
          error: friendlyError(error && error.code, '无法暂停电脑 QQ 网页播放器')
        };
      }
      const paused = normalizeState(raw, { action: 'pause' });
      remember(paused);
      if (paused.ok && paused.playing === false) {
        return { ok: true, wasPlaying: true, state: paused };
      }
      return {
        ok: false,
        code: 'pause-qq-failed',
        error: paused.error || '无法暂停电脑 QQ 网页播放器',
        state: paused
      };
    }
    if (!st || st.ok === true) {
      return { ok: true, wasPlaying: false, state: st };
    }
    const safeNotPlaying = new Set([
      'not-started',
      'no-track',
      'browser-disconnected',
      'browser-start-failed',
      'player-not-running',
      'player-profile-mismatch',
      'player-unauthorized',
      'player-unreachable',
      'closed',
      'profile-required',
      'unsafe-profile',
      'browser-not-found',
      'profile-invalid',
      'profile-unavailable',
      'disabled',
      'login-required',
      // 官网首播被浏览器自动播放策略拦截时页面没有出声；必须先视为未播放，否则切到另一音源会误报“无法暂停 QQ 播放器”。
      'needs-user-gesture'
    ]);
    if (safeNotPlaying.has(st.code)) {
      return { ok: true, wasPlaying: false, state: st };
    }
    let raw;
    try {
      raw = await adapter.act('pause');
    } catch (error) {
      raw = {
        ok: false,
        action: 'pause',
        code: (error && error.code) || 'pause-failed',
        error: '无法确认电脑 QQ 播放器已暂停'
      };
    }
    const paused = normalizeState(raw, { action: 'pause' });
    remember(paused);
    if (paused.ok) return { ok: true, wasPlaying: true, state: paused };
    if (safeNotPlaying.has(paused.code) || paused.code === 'not-playing' || paused.code === 'login-required' ||
      paused.code === 'playback-restricted' || paused.code === 'playback-error' || paused.code === 'media-error') {
      return { ok: true, wasPlaying: false, state: paused };
    }
    return {
      ok: false,
      code: 'pause-qq-failed',
      error: '无法确认电脑 QQ 播放器已暂停，已取消切换',
      state: paused
    };
  }

  async function selectionGate(context = {}) {
    if (closed) return { ok: false, code: 'closed', error: friendlyError('closed') };
    const pre = await preflight();
    if (!pre.ok) return pre;
    if ((visible || startedOnce) && adapter && typeof adapter.status === 'function') {
      let raw;
      try {
        raw = await adapter.status();
      } catch (error) {
        return {
          ok: false,
          code: (error && error.code) || 'player-unreachable',
          error: friendlyError(error && error.code, '读取官网播放器状态失败')
        };
      }
      const st = normalizeState(raw, { action: 'status' });
      if (st && (st.loginRequired || st.loggedIn === false || st.code === 'login-required')) {
        lastState = { ...st, action: 'status', code: 'login-required' };
        return { ok: false, code: 'login-required', error: friendlyError('login-required') };
      }
      if (options.requireObservedAutoplayBlock === true && st?.running && st.loggedIn === null) {
        return { ok: false, code: 'page-not-ready', error: 'QQ 音乐正在确认登录状态，请稍后重试' };
      }
      if (st && st.ok === false && ['player-not-running', 'browser-disconnected', 'player-unauthorized', 'player-profile-mismatch', 'player-unreachable', 'wrong-page', 'page-not-ready'].includes(st.code)) {
        return { ok: false, code: st.code, error: st.error || friendlyError(st.code) };
      }
      if (st && (st.running || st.ok)) remember(st);
      const hasTrack = Boolean(st && ((typeof st.mid === 'string' && st.mid.trim()) || (typeof st.title === 'string' && st.title.trim())));
      if (st && st.playing !== true && hasTrack &&
        (st.firstPlayRequired === true || (options.requireObservedAutoplayBlock !== true && st.userActivated !== true))) {
        const clickCapable = Boolean(
          officialPromptClick &&
          context && context.officialPromptClick === true &&
          adapter &&
          ((typeof adapter.officialPromptClickEnabled === 'function' && adapter.officialPromptClickEnabled() === true) ||
            adapter.officialPromptClickEnabled === true)
        );
        if (clickCapable) {
          return { ok: true, firstPlayPending: true, officialPromptClick: true, state: st };
        }
        return {
          ok: false,
          code: 'needs-user-gesture',
          error: '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲',
          firstPlayPending: true,
          state: st
        };
      }
    }
    return { ok: true };
  }

  async function controlGate() {
    if (closed) return { ok: false, code: 'closed', error: friendlyError('closed') };
    const pre = await preflight();
    if (!pre.ok) return pre;
    if ((visible || startedOnce) && adapter && typeof adapter.status === 'function') {
      let raw;
      try {
        raw = await adapter.status();
      } catch (error) {
        return {
          ok: false,
          code: (error && error.code) || 'player-unreachable',
          error: friendlyError(error && error.code, '读取官网播放器状态失败')
        };
      }
      const st = normalizeState(raw, { action: 'status' });
      if (st && (st.loginRequired || st.loggedIn === false || st.code === 'login-required')) {
        lastState = { ...st, action: 'status', code: 'login-required' };
        return { ok: false, code: 'login-required', error: friendlyError('login-required') };
      }
      if (st && st.ok === false && ['player-not-running', 'browser-disconnected', 'player-unauthorized', 'player-profile-mismatch', 'player-unreachable', 'wrong-page', 'page-not-ready'].includes(st.code)) {
        return { ok: false, code: st.code, error: st.error || friendlyError(st.code) };
      }
      if (st && (st.running || st.ok)) {
        remember(st);
      }
    }
    return { ok: true };
  }

  async function seekLocked(position, expectedMid) {
    if (closed) return failedState('seek', 'closed');
    const target = Number(position);
    if (!Number.isFinite(target) || target < 0) {
      return normalizeState({ ok: false, action: 'seek', code: 'invalid-position', error: friendlyError('invalid-position') });
    }
    const pre = await preflight();
    if (!pre.ok) return failedState('seek', pre.code, pre.error);
    if (typeof adapter.seek !== 'function') {
      return failedState('seek', 'unsupported', '当前 QQ 播放器不支持拖动进度');
    }
    let raw;
    try {
      raw = await adapter.seek(target, expectedMid);
    } catch (error) {
      raw = {
        ok: false,
        action: 'seek',
        code: (error && error.code) || 'seek-failed',
        error: friendlyError(error && error.code, '拖动播放进度失败')
      };
    }
    const st = normalizeState(raw, { action: 'seek' });
    remember(st);
    return st;
  }

  async function queueLocked() {
    if (closed) return failedState('queue', 'closed');
    const pre = await preflight();
    if (!pre.ok) {
      const st = failedState('queue', pre.code, pre.error);
      return { ...st, action: 'queue', source: 'qq-web', total: 0, count: 0, index: -1, currentIndex: -1, list: [] };
    }
    if (typeof adapter.queue !== 'function') {
      const st = failedState('queue', 'unsupported', '当前 QQ 播放器不支持播放队列');
      return { ...st, action: 'queue', total: 0, count: 0, index: -1, currentIndex: -1, list: [] };
    }
    let raw;
    try {
      raw = await adapter.queue();
    } catch (error) {
      const st = failedState('queue', (error && error.code) || 'queue-unavailable', error && error.message);
      return { ...st, action: 'queue', total: 0, count: 0, index: -1, currentIndex: -1, list: [] };
    }
    const source = raw && typeof raw === 'object' ? raw : {};
    const st = normalizeState(source, { action: 'queue' });
    if (source.code === 'login-required' || st.loginRequired) {
      return {
        ...st,
        ok: false,
        action: 'queue',
        source: 'qq-web',
        code: 'login-required',
        error: friendlyError('login-required'),
        total: 0,
        count: 0,
        index: -1,
        currentIndex: -1,
        list: []
      };
    }
    const rawList = Array.isArray(source.list) ? source.list : [];
    const list = rawList.map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const mid = safeText(item.mid);
      if (!isValidMid(mid)) return null;
      return {
        index,
        mid,
        name: safeText(item.name) || '未知歌曲',
        artist: safeText(item.artist),
        duration: Number.isFinite(Number(item.duration)) && Number(item.duration) >= 0 ? Math.round(Number(item.duration)) : 0,
        current: Boolean(item.current) || index === Number(source.currentIndex),
        disabled: Boolean(item.disabled)
      };
    }).filter(Boolean);
    const currentIndex = Number.isInteger(Number(source.currentIndex)) && Number(source.currentIndex) >= -1 && Number(source.currentIndex) < list.length
      ? Number(source.currentIndex)
      : list.findIndex((item) => item.current);
    for (const item of list) item.current = item.index === currentIndex;
    return {
      ...st,
      ok: Boolean(source.ok),
      action: 'queue',
      source: 'qq-web',
      loggedIn: st.loggedIn,
      total: list.length,
      count: list.length,
      index: currentIndex,
      currentIndex,
      mid: safeText(source.mid) || st.mid,
      list,
      code: source.ok ? null : (source.code || 'queue-unavailable'),
      error: source.ok ? null : (source.error || friendlyError(source.code, '无法读取 QQ 播放队列'))
    };
  }

  async function queuePlayLocked(index) {
    if (closed) return failedState('queue-play', 'closed');
    const targetIndex = Number(index);
    if (!Number.isInteger(targetIndex) || targetIndex < 0) {
      return normalizeState({
        ok: false,
        action: 'queue-play',
        selected: false,
        code: 'queue-index-invalid',
        error: friendlyError('queue-index-invalid')
      });
    }
    const pre = await preflight();
    if (!pre.ok) {
      const st = failedState('queue-play', pre.code, pre.error);
      return { ...st, selected: false };
    }
    if (typeof adapter.queuePlay !== 'function') {
      const st = failedState('queue-play', 'unsupported', '当前 QQ 播放器不支持队列点播');
      return { ...st, selected: false };
    }
    let raw;
    try {
      raw = await adapter.queuePlay(targetIndex);
    } catch (error) {
      raw = {
        ok: false,
        action: 'queue-play',
        selected: false,
        code: (error && error.code) || 'queue-play-failed',
        error: friendlyError(error && error.code, '队列点播失败')
      };
    }
    const st = normalizeState(raw, { action: 'queue-play' });
    remember(st);
    return {
      ...st,
      action: 'queue-play',
      queueIndex: targetIndex,
      selected: Boolean(raw && raw.selected),
      selectedMid: safeText(raw && raw.selectedMid)
    };
  }

  function sanitizeAccountPlaylist(item) {
    if (!item || typeof item !== 'object') return null;
    const id = String(item.id || '');
    if (!/^[1-9]\d{0,15}$/.test(id)) return null;
    const count = Number.isInteger(item.count) && item.count >= 0 ? item.count : (Number.isFinite(Number(item.count)) && Number(item.count) >= 0 ? Math.round(Number(item.count)) : null);
    return {
      id,
      name: safeText(item.name).slice(0, 200) || '未命名歌单',
      count,
      cover: /^https?:\/\//.test(safeText(item.cover)) ? safeText(item.cover) : '',
      account: true
    };
  }

  async function queueAddNextLocked(song) {
    const action = 'queue-add-next';
    if (closed) return failedState(action, 'closed');
    const pre = await preflight();
    if (!pre.ok) return failedState(action, pre.code, pre.error);
    if (typeof adapter.queueAddNext !== 'function') {
      return failedState(action, 'unsupported', '当前 QQ 播放器不支持添加到下一首');
    }
    let raw;
    try {
      raw = await adapter.queueAddNext(song);
    } catch (error) {
      raw = {
        ok: false,
        action,
        code: (error && error.code) || 'queue-add-next-failed',
        error: friendlyError(error && error.code, '添加到下一首失败')
      };
    }
    const st = normalizeState(raw, { action });
    remember(st);
    return { ...st, action, source: 'qq-web', ok: Boolean(raw && raw.ok) };
  }

  async function queueMoveLocked(from, to) {
    const action = 'queue-move';
    if (closed) return failedState(action, 'closed');
    const f = Number(from);
    const t = Number(to);
    if (!Number.isInteger(f) || !Number.isInteger(t) || f < 0 || t < 0) {
      return normalizeState({ ok: false, action, code: 'queue-index-invalid', error: friendlyError('queue-index-invalid') });
    }
    const pre = await preflight();
    if (!pre.ok) return failedState(action, pre.code, pre.error);
    if (typeof adapter.queueMove !== 'function') {
      return failedState(action, 'unsupported', '当前 QQ 播放器不支持调整播放顺序');
    }
    let raw;
    try {
      raw = await adapter.queueMove(f, t);
    } catch (error) {
      raw = {
        ok: false,
        action,
        code: (error && error.code) || 'queue-move-failed',
        error: friendlyError(error && error.code, '调整播放顺序失败')
      };
    }
    const st = normalizeState(raw, { action });
    remember(st);
    return { ...st, action, source: 'qq-web', ok: Boolean(raw && raw.ok) };
  }

  async function accountPlaylistsLocked() {
    if (closed) return { ok: false, action: 'account-playlists', code: 'closed', error: friendlyError('closed'), created: [], subscribed: [] };
    const pre = await preflight();
    if (!pre.ok) return { ok: false, action: 'account-playlists', code: pre.code, error: friendlyError(pre.code, pre.error), created: [], subscribed: [] };
    if (typeof adapter.accountPlaylists !== 'function') {
      return { ok: false, action: 'account-playlists', code: 'unsupported', error: '当前 QQ 播放器不支持个人歌单', created: [], subscribed: [] };
    }
    let raw;
    try {
      raw = await adapter.accountPlaylists();
    } catch (error) {
      const code = (error && error.code) || 'account-playlists-unavailable';
      return { ok: false, action: 'account-playlists', code, error: friendlyError(code, error && error.message), created: [], subscribed: [] };
    }
    if (!raw || raw.ok !== true) {
      const code = (raw && raw.code) || 'account-playlists-unavailable';
      if (code === 'login-required') {
        clearAccountPlaylistCache();
        lastState = { ...(lastState || {}), loggedIn: false, loginRequired: true, code: 'login-required', error: friendlyError('login-required') };
      }
      return {
        ok: false,
        action: 'account-playlists',
        code,
        error: code === 'login-required' ? friendlyError('login-required') : ((raw && raw.error) || friendlyError(code, '无法读取个人歌单')),
        loggedIn: raw && raw.loggedIn === false ? false : (raw && raw.loggedIn === true ? true : null),
        created: [],
        subscribed: []
      };
    }
    const sanitizeList = (arr) => (Array.isArray(arr) ? arr : []).map(sanitizeAccountPlaylist).filter(Boolean).slice(0, 100);
    const created = sanitizeList(raw.created);
    const subscribed = sanitizeList(raw.subscribed);
    return {
      ok: true,
      action: 'account-playlists',
      loggedIn: raw.loggedIn !== false,
      created,
      subscribed
    };
  }

  async function accountPlaylistLocked(id) {
    const rawId = String(id || '');
    if (!/^[1-9]\d{0,15}$/.test(rawId)) {
      return { ok: false, action: 'account-playlist', code: 'invalid-id', error: friendlyError('invalid-id') };
    }
    if (closed) return { ok: false, action: 'account-playlist', code: 'closed', error: friendlyError('closed') };
    if (accountPlaylistCacheMs > 0) {
      const cached = accountPlaylistCache.get(rawId);
      if (cached && Date.now() - cached.at < accountPlaylistCacheMs) return cached.value;
    }
    const pre = await preflight();
    if (!pre.ok) return { ok: false, action: 'account-playlist', code: pre.code, error: friendlyError(pre.code, pre.error) };
    if (typeof adapter.accountPlaylist !== 'function') {
      return { ok: false, action: 'account-playlist', code: 'unsupported', error: '当前 QQ 播放器不支持个人歌单' };
    }
    let raw;
    try {
      raw = await adapter.accountPlaylist(rawId);
    } catch (error) {
      const code = (error && error.code) || 'playlist-unavailable';
      return { ok: false, action: 'account-playlist', code, error: friendlyError(code, error && error.message) };
    }
    if (!raw || raw.ok !== true) {
      const code = (raw && raw.code) || 'playlist-unavailable';
      if (code === 'login-required') {
        clearAccountPlaylistCache();
        lastState = { ...(lastState || {}), loggedIn: false, loginRequired: true, code: 'login-required', error: friendlyError('login-required') };
      }
      return {
        ok: false,
        action: 'account-playlist',
        code,
        error: code === 'login-required' ? friendlyError('login-required') : ((raw && raw.error) || friendlyError(code, '无法读取这个 QQ 歌单'))
      };
    }
    const sourcePl = raw.playlist && typeof raw.playlist === 'object' ? raw.playlist : {};
    const rawSongs = Array.isArray(raw.rawSongs)
      ? raw.rawSongs
      : (Array.isArray(sourcePl.rawSongs) ? sourcePl.rawSongs : []);
    const songs = (Array.isArray(sourcePl.songs) ? sourcePl.songs : []).map((song) => {
      if (!song || typeof song !== 'object') return null;
      const mid = safeText(song.mid);
      return {
        name: safeText(song.name),
        artist: safeText(song.artist),
        album: safeText(song.album),
        dur: Number.isFinite(Number(song.dur)) && Number(song.dur) >= 0 ? Math.round(Number(song.dur)) : 0,
        mid: isValidMid(mid) ? mid : ''
      };
    }).filter((song) => song && song.name);
    const playlist = {
      id: /^[1-9]\d{0,15}$/.test(safeText(sourcePl.id)) ? safeText(sourcePl.id) : rawId,
      name: safeText(sourcePl.name).slice(0, 200) || 'QQ 歌单',
      count: songs.length,
      creator: '',
      songs,
      account: true
    };
    Object.defineProperty(playlist, 'rawSongs', { value: rawSongs, enumerable: false });
    const result = {
      ok: true,
      action: 'account-playlist',
      loggedIn: true,
      playlist
    };
    if (accountPlaylistCacheMs > 0) {
      accountPlaylistCache.set(rawId, { at: Date.now(), value: result });
      while (accountPlaylistCache.size > 6) {
        const oldest = accountPlaylistCache.keys().next().value;
        accountPlaylistCache.delete(oldest);
      }
    }
    return result;
  }

  async function reconnectLocked() {
    if (closed) return failedState('reconnect', 'closed');
    if (!startedOnce && !lastMid) {
      return failedState('reconnect', 'no-track', '尚未选择 QQ 音乐歌曲');
    }
    if (typeof adapter.reconnect !== 'function') {
      return failedState('reconnect', 'unsupported', '当前适配器不支持重连');
    }
    let raw;
    try {
      raw = await adapter.reconnect();
    } catch (error) {
      raw = {
        ok: false,
        action: 'reconnect',
        code: (error && error.code) || 'reconnect-failed',
        error: friendlyError(error && error.code, '专用浏览器重连失败')
      };
    }
    const st = normalizeState(raw, { action: 'reconnect' });
    remember(st);
    return st;
  }

  async function closeLocked() {
    if (closed) return { ok: true, closed: true };
    closed = true;
    startedOnce = false;
    lastMid = '';
    lastState = null;
    runtimeFailure = null;
    clearAccountPlaylistCache();
    try {
      if (adapter && typeof adapter.close === 'function') await adapter.close();
    } catch (_) {}
    return { ok: true, closed: true };
  }

  async function caps() {
    const raw = (await rawCaps()) || {};
    const ready = readiness(raw);
    const configured = ready.ok;
    const capabilities = {
      ...(raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}),
      status: true,
      transport: 'conditional',
      timeline: 'conditional',
      pauseResume: 'conditional',
      selectTrack: 'conditional',
      ...(visible ? { sameDocument: 'conditional' } : {}),
      seek: true,
      mode: true,
      volume: options.extraControls === true,
      queue: true,
      accountPlaylists: true,
      fallbackToNetease: false,
      requiresUserGesture: true
    };
    const login = raw.login === 'logged-in' || raw.login === 'logged-out'
      ? raw.login
      : (lastState && lastState.loggedIn === true ? 'logged-in' : (lastState && lastState.loggedIn === false ? 'logged-out' : 'unknown'));
    return {
      adapter: 'qq-web',
      label: safeText(raw.label) || (visible ? 'QQ 官方网页播放器（本机有界面专用实例）' : 'QQ 官方网页后台控制'),
      mode: 'opt-in',
      playerMode: visible ? 'visible' : 'headless',
      playerRunning: raw.playerRunning === undefined ? null : Boolean(raw.playerRunning),
      entryRequired: visible || raw.visible === true,
      defaultEnabled: false,
      enabled: true,
      available: raw.available !== false,
      profileConfigured: raw.profileConfigured !== false,
      profileSafe: raw.profileSafe !== false,
      configured,
      ready: ready.ok,
      code: ready.ok ? null : ready.code,
      error: ready.ok ? null : ready.error,
      browser: safeText(raw.browser),
      login,
      requiresDedicatedProfile: true,
      requiresUserGesture: true,
      capabilities,
      notes: [
        '默认关闭；仅在显式开启并提供项目专用浏览器配置后生效。',
        '登录由同一个专用浏览器配置保存，后续启动自动复用；失效时才需要重新登录。',
        '未登录时手机页与电脑入口都会给出登录引导；未登录不会暂停另一音源。',
        officialPromptClick
          ? 'Chrome 专用 QQ 窗口在官网自动播放提示出现时，只点击官方“开始播放”按钮一次；不置前窗口、不绕过限制。'
          : '首次播放若被浏览器拦截，需在电脑专用窗口手动点一次播放；不模拟输入、不置前窗口、不绕过限制。',
        '支持暂停/续播、上一首/下一首、进度拖动、播放模式、QQ 队列与登录后的个人歌单；保留同一浏览器文档，不回落网易云。'
      ]
    };
  }

  function diagnostics() {
    const raw = adapter && typeof adapter.diagnostics === 'function' ? adapter.diagnostics() : {};
    const info = raw && typeof raw === 'object' ? raw : {};
    return {
      adapter: 'qq-web',
      mode: visible ? 'visible' : 'headless',
      enabled: true,
      closed,
      started: startedOnce,
      lastMid: lastMid || null,
      connected: Boolean(info.connected),
      connectionState: info.connectionState ? String(info.connectionState) : null,
      playerRunning: info.playerRunning === undefined ? null : Boolean(info.playerRunning),
      reconnects: Number.isFinite(Number(info.reconnects)) ? Number(info.reconnects) : 0,
      browser: safeText(info.browser),
      targetId: info.targetId ? String(info.targetId) : null,
      documentId: info.documentId ? String(info.documentId) : null,
      documentChanges: Number.isFinite(Number(info.documentChanges)) ? Number(info.documentChanges) : 0,
      pid: Number.isFinite(Number(info.pid)) ? Number(info.pid) : null,
      hostPid: Number.isFinite(Number(info.hostPid)) ? Number(info.hostPid) : null,
      lastErrorCode: info.lastErrorCode ? String(info.lastErrorCode) : null,
      loggedIn: info.loggedIn === true || info.loggedIn === false ? info.loggedIn : (lastState ? lastState.loggedIn : null),
      playMode: Number.isInteger(info.playMode) ? info.playMode : (lastState ? lastState.playMode : null),
      lastStateCode: lastState ? lastState.code : null
    };
  }

  return {
    enabled: true,
    mode: visible ? 'visible' : 'headless',
    caps,
    preflight,
    selectionGate: (context = {}) => selectionGate(context || {}),
    status: () => enqueue(statusLocked),
    select: (mid, context = {}) => enqueue(() => selectLocked(mid, context)),
    selectTrack: (mid, context = {}) => enqueue(() => selectLocked(mid, context)),
    act: (action, context = {}) => enqueue(() => actLocked(String(action || ''), context || {})),
    setVolume: (value) => enqueue(() => setVolumeLocked(value)),
    officialPromptClickEnabled: () => Boolean(officialPromptClick && adapter && ((typeof adapter.officialPromptClickEnabled === 'function' && adapter.officialPromptClickEnabled() === true) || adapter.officialPromptClickEnabled === true)),
    seek: (position, expectedMid) => enqueue(() => seekLocked(position, expectedMid)),
    queue: () => enqueue(queueLocked),
    queuePlay: (index) => enqueue(() => queuePlayLocked(index)),
    queueAddNext: (song) => enqueue(() => queueAddNextLocked(song)),
    queueMove: (from, to) => enqueue(() => queueMoveLocked(from, to)),
    accountPlaylists: () => readEnqueue(accountPlaylistsLocked),
    accountPlaylist: (id) => readEnqueue(() => accountPlaylistLocked(id)),
    controlGate: () => controlGate(),
    pauseIfPlaying: () => enqueue(pauseIfPlayingLocked),
    reconnect: () => enqueue(reconnectLocked),
    close: () => enqueue(closeLocked),
    hasActiveTrack: () => Boolean(startedOnce && lastMid),
    diagnostics
  };
}

module.exports = {
  createQQWebService,
  isTruthy
};
