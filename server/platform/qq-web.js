'use strict';
// QQ 音乐官方网页后台控制适配器（Windows / macOS，默认关闭、显式启用）。
// 约束：
// - 只操作本项目专用无头浏览器里的官方公开播放器页面，使用页面公开控件和标准媒体能力；
// - 不读取或转存 Cookie/令牌/二维码，不使用日常浏览器配置，不删除专用配置；
// - 默认不模拟键鼠输入、不激活/置前窗口；仅 Chrome 专用 QQ 窗口在显式开启后，
//   可对真实出现的官方自动播放提示按钮执行一次页面内点击（带 userGesture，使后台/被遮挡窗口也能完成首次激活），
//   并自动关闭官网的试听告知弹窗；不绕过登录/会员/版权限制；
// - 不静默回落或切换到网易云；页面提示登录/自动播放拦截/版权限制时如实降级。
const {
  QQWebError,
  resolveBrowserExecutable,
  validateDedicatedProfile,
  createBrowserSession
} = require('./qq-web-cdp');
const { normalizeSong, buildQQPlayerQueue } = require('./qq-web-queue');

const OFFICIAL_ORIGIN = 'https://y.qq.com';
const PLAYER_PATH = '/n/ryqq_v2/player';
const MID_RE = /^[0-9A-Za-z]{14}$/;

function round3(value) {
  return Math.round(Number(value || 0) * 1000) / 1000;
}

function normalizeBaseUrl(raw, allowLocalFixture) {
  let parsed;
  try { parsed = new URL(String(raw || OFFICIAL_ORIGIN)); } catch { throw new QQWebError('invalid-origin', '播放器地址配置不正确'); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new QQWebError('invalid-origin', '播放器地址配置不正确');
  }
  if (parsed.origin === OFFICIAL_ORIGIN && (parsed.pathname === '/' || parsed.pathname === '')) return parsed.origin;
  if (
    allowLocalFixture &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    (parsed.pathname === '/' || parsed.pathname === '')
  ) {
    return parsed.origin;
  }
  throw new QQWebError('invalid-origin', '只允许 QQ 音乐官网地址（本地测试页需显式允许）');
}

function isValidMid(mid) {
  return MID_RE.test(String(mid || ''));
}

function pageSnapshot(waitForAccountHydration) {
  const isVisible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const dialogEls = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')].filter(isVisible);
  const dialogText = dialogEls.map((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()).join(' ');
  const loginArea = document.querySelector('.mod_player_login, .mod_top_login, .player_login, .profile_unlogin');
  const loginAreaText = loginArea ? (loginArea.innerText || loginArea.textContent || '').replace(/\s+/g, ' ').trim() : '';
  let loggedIn = null;
  if (loginArea) {
    const profileLink = loginArea.querySelector('a[href*="/profile"]');
    const href = profileLink ? (profileLink.getAttribute('href') || profileLink.href || '') : '';
    if (profileLink && href && !/登录|login/i.test(href)) loggedIn = true;
    else if (/登录/.test(loginAreaText) && (!waitForAccountHydration || performance.now() >= 4000)) loggedIn = false;
    else if (profileLink && href) loggedIn = true;
  }
  const footer = document.querySelector('.player__ft');
  const footerText = footer ? (footer.innerText || footer.textContent || '') : '';
  const tryNoticeEl = document.querySelector('.player_music__try');
  const tryNoticeText = tryNoticeEl ? (tryNoticeEl.innerText || tryNoticeEl.textContent || '') : '';
  const tryNoticeVisible = isVisible(tryNoticeEl) && /试听/.test(tryNoticeText);
  const footerPreviewVisible = isVisible(footer) && /试听/.test(footerText);
  // 仅以当前歌曲自己的可见试听标记判断试听；旧歌曲残留的试听弹窗/隐藏的旧提示不能污染已切到的正常曲，可见页脚也算。
  const preview = tryNoticeVisible || footerPreviewVisible;
  const flags = {
    loginRequired: /QQ登录|微信登录|请先登录|登录后/.test(dialogText) || loggedIn === false,
    autoplayBlocked: /无法自动播放|手动点击播放/.test(dialogText),
    restricted: /暂无版权|无法播放|仅限[^，。]*播放|暂时听不了|应版权方要求/.test(dialogText),
    preview,
    playbackError: /播放失败|加载失败|播放出错|网络异常/.test(dialogText)
  };
  const songLink = document.querySelector('.song_info__name a');
  let mid = '';
  if (songLink) {
    try { mid = new URL(songLink.href, location.href).pathname.split('/').pop() || ''; } catch { mid = ''; }
  }
  const title = songLink ? (songLink.innerText || songLink.textContent || '').trim() : '';
  const field = (selector, label) => {
    const el = document.querySelector(selector);
    if (!el) return '';
    return (el.innerText || el.textContent || '').replace(label, '').trim();
  };
  const clockPattern = /\d{1,2}:\d{2}\s*\/\s*\d{1,2}:\d{2}/;
  // 只读播放器时间节点/页脚，绝不读取整页 body.innerText：歌单页 DOM 很大时每次轮询都会触发布局，
  // 曾导致 QQ 状态读取耗时数秒甚至超时，拖慢整个遥控界面。
  const timeEl = document.querySelector('.player_music__time');
  const timeText = timeEl ? (timeEl.innerText || timeEl.textContent || '') : '';
  const clockMatch = timeText.match(clockPattern) || footerText.match(clockPattern);
  const clockText = clockMatch ? clockMatch[0] : null;
  const toSeconds = (text) => {
    const parts = text.split(':').map(Number);
    return parts[0] * 60 + parts[1];
  };
  let clockPosition = null;
  let clockDuration = null;
  if (clockText) {
    const parts = clockText.split('/').map((item) => item.trim());
    clockPosition = toSeconds(parts[0]);
    clockDuration = toSeconds(parts[1]);
  }
  const progressPlayEl = document.querySelector('.player_progress__play');
  let progressPercent = null;
  if (progressPlayEl) {
    const styleText = progressPlayEl.getAttribute('style') || (progressPlayEl.style && progressPlayEl.style.cssText) || '';
    const readPct = (prop) => {
      const match = String(styleText).match(new RegExp(prop + '\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)\\s*%', 'i'));
      if (!match) return null;
      const n = Number(match[1]);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const widthPct = readPct('width');
    const marginLeftPct = readPct('margin-left');
    if (widthPct !== null || marginLeftPct !== null) {
      // 官网试听片段用 margin-left 表示片段起始偏移、width 表示片段内进度；相加才是整首时间线位置。
      progressPercent = Math.min(100, Math.max(0, (marginLeftPct || 0) + (widthPct || 0)));
    }
  }
  const mediaEls = [...document.querySelectorAll('audio,video')];
  const media = mediaEls.map((el) => ({
    currentTime: Number.isFinite(el.currentTime) ? el.currentTime : 0,
    duration: Number.isFinite(el.duration) ? el.duration : null,
    paused: Boolean(el.paused),
    ended: Boolean(el.ended),
    muted: Boolean(el.muted),
    errorCode: el.error && typeof el.error.code === 'number' ? el.error.code : null,
    readyState: typeof el.readyState === 'number' ? el.readyState : 0
  }));
  const playBtn = document.querySelector('.btn_big_play');
  const playText = playBtn ? (playBtn.innerText || playBtn.textContent || '').trim() : '';
  const playActive = Boolean(playBtn && (playBtn.classList.contains('btn_big_play--pause') || /暂停/.test(playText)));
  const modeBtn = document.querySelector('[class*="btn_big_style_"]');
  const modeClass = modeBtn ? [...modeBtn.classList].find((name) => name.startsWith('btn_big_style_')) || '' : '';
  const modeLabel = modeBtn ? ((modeBtn.getAttribute('title') || modeBtn.innerText || modeBtn.textContent || '').trim()) : '';
  let playMode = null;
  if (modeBtn) {
    if (/单曲/.test(modeLabel) || /single/.test(modeClass)) playMode = 1;
    else if (/随机/.test(modeLabel) || /random/.test(modeClass)) playMode = 2;
    else if (/顺序/.test(modeLabel) || /order/.test(modeClass)) playMode = 3;
    else if (/列表|循环/.test(modeLabel) || /list/.test(modeClass)) playMode = 0;
  }
  const playModeText = playMode === null ? '' : ['列表循环', '单曲循环', '随机播放', '顺序循环'][playMode];
  const like = footer?.querySelector('.btn_big_like, .btn_big_fav');
  const likeLabel = like?.getAttribute('title') || like?.textContent || '';
  const favorite = like ? /取消喜欢|已喜欢/.test(likeLabel) ||
    /--(?:like|active)|\bbtn_big_like_yes\b/.test(like.className) : null;
  const volumeFill = document.querySelector('.player_voice .player_progress__inner .player_progress__play') ||
    footer?.querySelector('.player_voice .player_progress__inner .player_progress__play') ||
    footer?.querySelector('.player_voice__bar .player_voice__bar__inner');
  let volume = null;
  {
    const rawWidth = volumeFill?.style?.width || '';
    if (rawWidth.endsWith('%')) {
      const pct = Number.parseFloat(rawWidth);
      if (Number.isFinite(pct)) volume = Math.max(0, Math.min(1, pct / 100));
    } else if (rawWidth.endsWith('px')) {
      const bar = volumeFill?.parentElement;
      const fullWidth = bar?.getBoundingClientRect ? bar.getBoundingClientRect().width : (bar?.clientWidth || 0);
      const px = Number.parseFloat(rawWidth);
      if (Number.isFinite(px) && Number.isFinite(fullWidth) && fullWidth > 0) {
        volume = Math.max(0, Math.min(1, px / fullWidth));
      }
    }
  }
  const ua = navigator.userActivation;
  let documentId = '';
  try {
    documentId = globalThis.__lmrQQWebDocumentId || '';
    if (!documentId) {
      documentId = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${String(Math.random()).slice(2)}`;
      globalThis.__lmrQQWebDocumentId = documentId;
    }
  } catch { documentId = ''; }
  let singleTrackMode = false;
  try { singleTrackMode = new URL(location.href).searchParams.has('mid'); } catch {}
  let pendingPlaylistId = '';
  try { pendingPlaylistId = String(sessionStorage.getItem('__lmrQQPendingPlaylist') || ''); } catch {}
  let recentPlaylistId = '';
  try { recentPlaylistId = String(localStorage.getItem('__lmrQQRecentPlaylist') || ''); } catch {}
  return {
    pageReady: document.readyState === 'complete',
    wrongPage: false,
    originOk: true,
    pathOk: true,
    documentId,
    singleTrackMode,
    pendingPlaylistId,
    recentPlaylistId,
    mid,
    title,
    artist: field('.song_info__singer', '歌手：'),
    album: field('.song_info__album', '专辑：'),
    clockText,
    clockPosition,
    clockDuration,
    progressPercent,
    loggedIn,
    playMode,
    playModeText,
    volume,
    favorite,
    flags,
    media,
    controls: {
      play: Boolean(playBtn),
      playText,
      playActive,
      next: Boolean(document.querySelector('.btn_big_next')),
      prev: Boolean(document.querySelector('.btn_big_prev')),
      mode: Boolean(modeBtn),
      modeText: modeLabel
    },
    focused: Boolean(document.hasFocus()),
    visibility: document.visibilityState,
    userActivated: Boolean(ua && ua.hasBeenActive),
    transientActive: Boolean(ua && ua.isActive)
  };
}

function pagePause() {
  const media = [...document.querySelectorAll('audio,video')];
  if (media.length > 1) return { ok: false, code: 'ambiguous-media' };
  if (media.length === 1) {
    const el = media[0];
    if (el.paused || el.ended) return { ok: true, already: true, method: 'media' };
    el.pause();
    return { ok: true, method: 'media' };
  }
  const playBtn = document.querySelector('.btn_big_play');
  if (playBtn && (playBtn.classList.contains('btn_big_play--pause') || /暂停/.test(playBtn.innerText || playBtn.textContent || ''))) {
    playBtn.click();
    return { ok: true, method: 'control' };
  }
  return { ok: false, code: 'not-playing' };
}

function pageStartupAudioHold() {
  // 启动阶段只执行官网自身“暂停”动作：页面若尝试自动续播旧曲，立即在出声前压回暂停。
  // 不点击开始播放、不请求浏览器手势、不置前窗口；页面就绪与官网提示状态供外层循环等待。
  const pageReady = document.readyState !== 'loading' && Boolean(document.title);
  let promptVisible = false;
  try {
    promptVisible = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')]
      .some((el) => /无法自动播放|手动点击播放/.test(el.innerText || el.textContent || ''));
  } catch {}
  const media = [...document.querySelectorAll('audio,video')];
  if (media.length > 1) return { active: true, paused: false, method: 'ambiguous-media', pageReady, promptVisible };
  if (media.length === 1) {
    const el = media[0];
    const active = !el.paused && !el.ended;
    if (active) {
      el.pause();
      return { active: true, paused: true, method: 'media', pageReady, promptVisible };
    }
    return { active: false, paused: false, method: '', pageReady, promptVisible };
  }
  const playBtn = document.querySelector('.btn_big_play');
  const active = Boolean(playBtn && (playBtn.classList.contains('btn_big_play--pause') || /暂停/.test(playBtn.innerText || playBtn.textContent || '')));
  if (active) {
    playBtn.click();
    return { active: true, paused: true, method: 'control', pageReady, promptVisible };
  }
  return { active: false, paused: false, method: '', pageReady, promptVisible };
}

function pagePlay() {
  const media = [...document.querySelectorAll('audio,video')];
  if (media.length > 1) return { ok: false, code: 'ambiguous-media' };
  if (media.length === 1) {
    const el = media[0];
    if (!el.paused && !el.ended) return { ok: true, already: true, method: 'media' };
    let promise;
    try {
      promise = el.play();
    } catch (error) {
      const code = error && error.name === 'NotAllowedError' ? 'needs-user-gesture' : 'media-error';
      return { ok: false, code };
    }
    if (!promise || typeof promise.then !== 'function') return { ok: true, method: 'media' };
    return promise.then(
      () => ({ ok: true, method: 'media' }),
      (error) => ({
        ok: false,
        code: error && error.name === 'NotAllowedError' ? 'needs-user-gesture' : 'media-error'
      })
    );
  }
  const playBtn = document.querySelector('.btn_big_play');
  if (!playBtn) return { ok: false, code: 'control-missing' };
  const text = playBtn.innerText || playBtn.textContent || '';
  if (playBtn.classList.contains('btn_big_play--pause') || /暂停/.test(text)) {
    return { ok: true, already: true, method: 'control' };
  }
  playBtn.click();
  return { ok: true, method: 'control' };
}

function pageNext() {
  const btn = document.querySelector('.btn_big_next');
  if (!btn) return { ok: false, code: 'control-missing' };
  btn.click();
  return { ok: true, method: 'control' };
}

function pagePrev() {
  const btn = document.querySelector('.btn_big_prev');
  if (!btn) return { ok: false, code: 'control-missing' };
  btn.click();
  return { ok: true, method: 'control' };
}

function pageSelectQueue(queue, targetMid, playlistId) {
  // 使用官网播放器自身的同源队列存储同步（跨窗口 storage 事件）切换曲目，
  // 不刷新文档、不调用任何私有接口；受限/登录/自动播放仍由官网页面和浏览器决定。
  if (!Array.isArray(queue) || !queue.length) return { ok: false, code: 'queue-empty' };
  const index = queue.findIndex((song) => song && song.mid === targetMid);
  if (index < 0) return { ok: false, code: 'song-not-in-queue' };
  let parsed;
  try { parsed = new URL(location.href); } catch { return { ok: false, code: 'wrong-page' }; }
  if (parsed.searchParams.has('mid')) return { ok: false, code: 'single-track-page' };
  if (!document.querySelector('.player__ft') || !document.querySelector('.btn_big_play')) {
    return { ok: false, code: 'player-not-ready' };
  }
  if (document.querySelectorAll('audio,video').length > 1) {
    return { ok: false, code: 'ambiguous-media' };
  }
  const frameId = 'lmr-qq-queue-sync-frame';
  const old = document.getElementById(frameId);
  if (old) { try { old.remove(); } catch {} }
  const frame = document.createElement('iframe');
  frame.id = frameId;
  frame.style.cssText = 'display:none;width:0;height:0;border:0';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = 'about:blank';
  (document.body || document.documentElement).appendChild(frame);
  let storage;
  try { storage = frame.contentWindow && frame.contentWindow.localStorage; } catch { storage = null; }
  if (!storage) return { ok: false, code: 'storage-unavailable' };
  const payload = {
    songList: queue,
    isAdd: false,
    isPlay: true,
    index,
    time: Date.now()
  };
  try {
    storage.setItem('playSongData', JSON.stringify({ value: payload, expire: 0 }));
    if (/^[1-9]\d{0,15}$/.test(String(playlistId || ''))) {
      storage.setItem('__lmrQQRecentPlaylist', String(playlistId));
    }
    sessionStorage.removeItem('__lmrQQPendingPlaylist');
  } catch {
    return { ok: false, code: 'storage-write-failed' };
  }
  return { ok: true, method: 'site-storage-sync', index, queueLength: queue.length };
}

// 在 QQ 官网歌单页点击“播放全部”时，官网有时只把自己已懒加载的当前一页（10/100 首）
// 写进播放队列。这里在保留当前播放曲目的前提下把整张歌单补回原队列位置，不重复触发播放。
function pageExpandStoredQueue(queue, targetMid, playlistId) {
  if (!Array.isArray(queue) || !queue.length) return { ok: false, code: 'queue-empty' };
  const index = queue.findIndex((song) => song && song.mid === targetMid);
  if (index < 0) return { ok: false, code: 'song-not-in-queue' };
  let parsed = null;
  try { parsed = JSON.parse(localStorage.getItem('playSongData') || 'null'); } catch { parsed = null; }
  const value = parsed && typeof parsed === 'object'
    ? (parsed.value && typeof parsed.value === 'object' ? parsed.value : parsed)
    : null;
  if (!value || !Array.isArray(value.songList) || !value.songList.length) {
    return { ok: false, code: 'queue-unavailable' };
  }
  if (value.songList.length >= queue.length) {
    return { ok: true, method: 'noop', index: value.index, queueLength: value.songList.length };
  }
  const frameId = 'lmr-qq-queue-sync-frame';
  const old = document.getElementById(frameId);
  if (old) { try { old.remove(); } catch {} }
  const frame = document.createElement('iframe');
  frame.id = frameId;
  frame.style.cssText = 'display:none;width:0;height:0;border:0';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = 'about:blank';
  (document.body || document.documentElement).appendChild(frame);
  let storage;
  try { storage = frame.contentWindow && frame.contentWindow.localStorage; } catch { storage = null; }
  if (!storage) return { ok: false, code: 'storage-unavailable' };
  const payload = {
    ...value,
    songList: queue,
    isAdd: false,
    isPlay: false,
    index,
    time: Date.now()
  };
  try {
    storage.setItem('playSongData', JSON.stringify({ value: payload, expire: 0 }));
    if (/^[1-9]\d{0,15}$/.test(String(playlistId || ''))) {
      localStorage.setItem('__lmrQQRecentPlaylist', String(playlistId));
    }
    sessionStorage.removeItem('__lmrQQPendingPlaylist');
  } catch {
    return { ok: false, code: 'storage-write-failed' };
  }
  return { ok: true, method: 'playlist-expand', index, queueLength: queue.length };
}

function pageBackupActivationQueue() {
  try {
    const raw = localStorage.getItem('playSongData');
    const hadQueue = typeof raw === 'string' && raw.length > 0;
    sessionStorage.setItem('__lmrQQActivationQueueBackup', JSON.stringify({ hadQueue, playSongData: raw }));
    return { ok: true, hadQueue };
  } catch {
    return { ok: false, code: 'storage-unavailable' };
  }
}

function pageRestoreActivationQueue() {
  try {
    const rawBackup = sessionStorage.getItem('__lmrQQActivationQueueBackup');
    if (!rawBackup) return { ok: false, code: 'no-backup' };
    const backup = JSON.parse(rawBackup);
    const frameId = 'lmr-qq-queue-restore-frame';
    const old = document.getElementById(frameId);
    if (old) { try { old.remove(); } catch {} }
    const frame = document.createElement('iframe');
    frame.id = frameId;
    frame.style.cssText = 'display:none;width:0;height:0;border:0';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.src = 'about:blank';
    (document.body || document.documentElement).appendChild(frame);
    const storage = frame.contentWindow && frame.contentWindow.localStorage;
    if (!storage) return { ok: false, code: 'storage-unavailable' };
    if (backup && backup.hadQueue && typeof backup.playSongData === 'string') {
      storage.setItem('playSongData', backup.playSongData);
      sessionStorage.removeItem('__lmrQQActivationQueueBackup');
      return { ok: true, restored: 'queue' };
    }
    storage.setItem('playSongData', JSON.stringify({
      value: { songList: [], isAdd: false, isPlay: false, index: 0, time: Date.now() },
      expire: 0
    }));
    sessionStorage.removeItem('__lmrQQActivationQueueBackup');
    return { ok: true, restored: 'empty' };
  } catch {
    return { ok: false, code: 'storage-write-failed' };
  }
}

function pageOfficialPrompt() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  if (location.origin !== 'https://y.qq.com' && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(location.origin)) {
    return { ok: false, code: 'wrong-origin' };
  }
  const dialogs = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')]
    .filter((el) => el.getClientRects().length && /无法自动播放|手动点击播放/.test(el.innerText || el.textContent || ''));
  const dialog = dialogs[0] || null;
  if (!dialog) return { ok: false, code: 'prompt-missing' };
  const dialogText = clean(dialog.innerText || dialog.textContent).slice(0, 200);
  if (!/无法自动播放|手动点击播放/.test(dialogText)) return { ok: false, code: 'prompt-missing' };
  const candidates = [...dialog.querySelectorAll('button,[role="button"],a')]
    .filter((el) => el.getClientRects().length > 0 && clean(el.innerText || el.textContent) === '开始播放');
  if (!candidates.length) return { ok: false, code: 'button-missing', dialogText };
  let chosen = null;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) continue;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!(cx > 0 && cy > 0 && cx < vw && cy < vh)) continue;
    const hit = document.elementFromPoint(cx, cy);
    const hitButton = hit && hit.closest ? hit.closest('button,[role="button"],a') : null;
    const selfHit = Boolean(hit && (hit === el || el.contains(hit)) && (!hitButton || hitButton === el || el.contains(hitButton)));
    if (!chosen) chosen = { el, rect, cx, cy, hit, selfHit };
    if (selfHit) { chosen = { el, rect, cx, cy, hit, selfHit }; break; }
  }
  if (!chosen) return { ok: false, code: 'button-offscreen', dialogText };
  // 提示按钮可能被官网自己的试听告知弹窗盖住；点击改由页面内官方按钮完成，
  // 这里只读地记录是否被遮挡，不再因此取消官方提示点击。
  const hitText = chosen.hit ? clean(chosen.hit.innerText || chosen.hit.textContent).slice(0, 60) : '';
  let queueFirstMid = '';
  let queueCurrentMid = '';
  let queueIndex = null;
  let queueCount = 0;
  try {
    const raw = localStorage.getItem('playSongData');
    if (raw) {
      const parsed = JSON.parse(raw);
      const value = parsed && parsed.value && typeof parsed.value === 'object' ? parsed.value : parsed;
      const list = value && Array.isArray(value.songList) ? value.songList : [];
      queueCount = list.length;
      if (Number.isInteger(value && value.index)) queueIndex = value.index;
      if (list[0]) queueFirstMid = String(list[0].mid || list[0].songmid || '');
      const current = Number.isInteger(queueIndex) ? list[queueIndex] : list[0];
      if (current) queueCurrentMid = String(current.mid || current.songmid || '');
    }
  } catch {}
  return {
    ok: true,
    dialogText,
    buttonText: '开始播放',
    x: chosen.cx,
    y: chosen.cy,
    rect: { x: chosen.rect.left, y: chosen.rect.top, width: chosen.rect.width, height: chosen.rect.height },
    hitOk: Boolean(chosen.selfHit),
    hitTag: chosen.hit ? chosen.hit.tagName : '',
    hitText,
    hitIsSelfOrChild: Boolean(chosen.selfHit),
    pointerEvents: getComputedStyle(chosen.el).pointerEvents || '',
    queueFirstMid,
    queueCurrentMid,
    queueIndex,
    queueCount,
    dialogCount: dialogs.length
  };
}

function pageDismissTrialNotice() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  if (location.origin !== 'https://y.qq.com' && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(location.origin)) {
    return { ok: false, code: 'wrong-origin' };
  }
  const isVisible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const dialogs = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')].filter(isVisible);
  let dismissed = 0;
  for (const dialog of dialogs) {
    const text = clean(dialog.innerText || dialog.textContent);
    // 只关闭官网的“30秒试听片段”告知弹窗，不动自动播放提示，也不点会员/播放等其它按钮。
    if (!/正在播放30秒歌曲试听片段|开通会员畅享VIP歌曲/.test(text)) continue;
    if (/无法自动播放|手动点击播放/.test(text)) continue;
    const controls = [...dialog.querySelectorAll('button,[role="button"],[aria-label="Close"]')];
    const close = controls.find((el) => /^(取消|关闭|知道了)$/.test(clean(el.innerText || el.textContent))) ||
      controls.find((el) => /close|关闭/i.test(String((el.getAttribute && el.getAttribute('aria-label')) || (el.getAttribute && el.getAttribute('title')) || '')));
    if (!close) continue;
    try { close.click(); dismissed++; } catch {}
  }
  return { ok: true, dismissed };
}

function pageActivateOfficialPrompt() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  if (location.origin !== 'https://y.qq.com' && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(location.origin)) {
    return { ok: false, code: 'wrong-origin' };
  }
  const isVisible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const dialogs = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')].filter(isVisible);
  const prompt = dialogs.find((el) => /无法自动播放|手动点击播放/.test(clean(el.innerText || el.textContent)));
  if (!prompt) return { ok: false, code: 'prompt-missing' };
  const buttons = [...prompt.querySelectorAll('button,[role="button"],a')]
    .filter((el) => isVisible(el) && clean(el.innerText || el.textContent) === '开始播放');
  if (!buttons.length) return { ok: false, code: 'button-missing' };
  const button = buttons[0];
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  try { button.click(); } catch { return { ok: false, code: 'click-failed' }; }
  return { ok: true, clicked: true, buttonText: '开始播放', x, y };
}

function pageSeek(position, expectedMid) {
  if (expectedMid) {
    const link = document.querySelector('.song_info__name a');
    if (!link || new URL(link.href, location.href).pathname.split('/').pop() !== expectedMid) {
      return { ok: false, code: 'track-changed' };
    }
  }
  const media = [...document.querySelectorAll('audio,video')];
  if (media.length > 1) return { ok: false, code: 'ambiguous-media' };
  const isVisible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const footer = document.querySelector('.player__ft');
  const tryEl = document.querySelector('.player_music__try');
  const tryText = tryEl ? (tryEl.innerText || tryEl.textContent || '') : '';
  const footerText = footer ? (footer.innerText || footer.textContent || '') : '';
  const preview = (isVisible(tryEl) && /试听/.test(tryText)) ||
    (isVisible(footer) && /试听/.test(footerText));
  if (preview) {
    return { ok: false, code: 'seek-unavailable', error: '当前歌曲仅可试听，官网试听片段不支持拖动进度' };
  }
  const target = Number(position);
  if (!Number.isFinite(target) || target < 0) return { ok: false, code: 'invalid-position' };
  const mediaDuration = media.length === 1 && Number.isFinite(media[0].duration) && media[0].duration > 0
    ? media[0].duration
    : 0;
  const timeSource = (document.querySelector('.player_music__time') || document.querySelector('.player__ft') || document.body || {}).innerText || '';
  const clockMatch = timeSource.match(/\d{1,2}:\d{2}\s*\/\s*(\d{1,2}:\d{2})/);
  let clockDuration = 0;
  if (clockMatch) {
    const parts = clockMatch[1].split(':').map(Number);
    clockDuration = parts[0] * 60 + parts[1];
  }
  const duration = mediaDuration || clockDuration;
  if (!(duration > 0)) return { ok: false, code: 'seek-unavailable' };
  const clamped = Math.min(Math.max(0, target), Math.max(0, duration - 0.1));
  const bar = document.querySelector('.player_progress');
  if (bar) {
    const rect = bar.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return { ok: false, code: 'seek-unavailable' };
    const x = rect.left + rect.width * (clamped / duration);
    const y = rect.top + rect.height / 2;
    const fire = (targetEl, type, buttons) => {
      targetEl.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        buttons
      }));
    };
    fire(bar, 'mousedown', 1);
    fire(document, 'mousemove', 1);
    fire(document, 'mouseup', 0);
    fire(bar, 'click', 0);
    if (media.length === 1) {
      try { media[0].currentTime = clamped; } catch {}
    }
    return { ok: true, method: 'progress-control', target: clamped, duration };
  }
  if (media.length === 1) {
    try {
      media[0].currentTime = clamped;
      return { ok: true, method: 'media', target: clamped, duration };
    } catch {
      return { ok: false, code: 'seek-unavailable' };
    }
  }
  return { ok: false, code: 'seek-unavailable' };
}

function pageCycleMode() {
  const btn = document.querySelector('[class*="btn_big_style_"]');
  if (!btn) return { ok: false, code: 'control-missing' };
  btn.click();
  return { ok: true, method: 'control' };
}

function pageResetShuffle(mode) {
  // 官网播放器把随机顺序缓存在组件实例的 shuffeSonglist/shuffeSongIndex 中；
  // 通过 playSongData 存储事件换队列时官网只更新 songList，不会清掉旧随机列表。
  // 新队列与旧随机列表等长时，下一首会按旧歌曲查找失败并反复回退到索引 0（第一首）。
  // 这里只清空该缓存，让官网下一次随机切歌按当前 songList 重新生成随机顺序；不触发播放/切歌。
  // mode='stale' 只在新旧队列已经对不上时清理，正常的随机不重复序列保持不变。
  try {
    const probe = document.querySelector('.player__ft') || document.querySelector('.btn_big_next') || document.body;
    if (!probe) return { ok: false, code: 'shuffle-state-unavailable' };
    const keys = Object.keys(probe).filter((key) =>
      key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$'));
    let fiber = keys.length ? probe[keys[0]] : null;
    while (fiber) {
      const inst = fiber.stateNode;
      if (inst && typeof inst === 'object' &&
          typeof inst.handleRandomPlay === 'function' &&
          Array.isArray(inst.shuffeSonglist) &&
          typeof inst.shuffeSongIndex === 'number') {
        if (mode === 'stale') {
          const stateList = inst.state && Array.isArray(inst.state.songList) ? inst.state.songList : null;
          if (!stateList) return { ok: false, code: 'shuffle-state-unavailable' };
          const list = inst.shuffeSonglist;
          if (!list.length) return { ok: true, reset: false, method: 'player-instance' };
          const keyOf = (song) => {
            if (!song || typeof song !== 'object') return '';
            return `${String(song.mid || song.songmid || '')}|${String(song.type == null ? '' : song.type)}`;
          };
          const available = new Set(stateList.map(keyOf));
          const stale = list.length !== stateList.length || list.some((song) => !available.has(keyOf(song)));
          if (!stale) return { ok: true, reset: false, method: 'player-instance' };
        }
        inst.shuffeSonglist = [];
        inst.shuffeSongIndex = -1;
        return { ok: true, reset: true, method: 'player-instance' };
      }
      fiber = fiber.return;
    }
    return { ok: false, code: 'shuffle-state-unavailable' };
  } catch {
    return { ok: false, code: 'shuffle-reset-failed' };
  }
}

function pageExtra(action, volume) {
  const footer = document.querySelector('.player__ft');
  if (action === 'favorite') {
    const like = footer?.querySelector('.btn_big_like, .btn_big_fav');
    if (!like) return { ok: false };
    like.click();
    return { ok: true };
  }
  const bar = document.querySelector('.player_voice .player_progress__inner') ||
    footer?.querySelector('.player_voice .player_progress__inner') ||
    footer?.querySelector('.player_voice__bar');
  const rect = bar?.getBoundingClientRect();
  if (!rect?.width) return { ok: false };
  const x = rect.left + rect.width * volume;
  const y = rect.top + rect.height / 2;
  // 官网播放器在自动播放被拦截时会挂一个 document 级一次的 click 监听：任意冒泡点击
  // 都会触发官网顺序播放（包括我们模拟的音量条点击），而接口状态仍被提示遮罩判成未播放。
  // 优先直接调用官方音量条已绑定的处理器/播放器实例，不派发会冒泡到 document 的点击事件。
  try {
    const propsKey = bar && Object.keys(bar).find((key) => key.startsWith('__reactProps$'));
    const props = propsKey ? bar[propsKey] : null;
    if (props && typeof props.onClick === 'function') {
      props.onClick({ clientX: x, clientY: y, target: bar, currentTarget: bar, preventDefault() {}, stopPropagation() {} });
      return { ok: true, method: 'react-props' };
    }
  } catch {}
  try {
    const fiberKey = bar && Object.keys(bar).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey ? bar[fiberKey] : null;
    while (fiber) {
      const inst = fiber.stateNode;
      if (inst && typeof inst.handleSetVolume === 'function' && inst.volumeProgressDom) {
        const controlRect = inst.volumeProgressDom.getBoundingClientRect();
        if (controlRect && controlRect.width) {
          inst.handleSetVolume({
            clientX: controlRect.left + controlRect.width * volume,
            clientY: controlRect.top + controlRect.height / 2
          });
          return { ok: true, method: 'player-instance' };
        }
      }
      fiber = fiber.return;
    }
  } catch {}
  const visible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const promptVisible = [...document.querySelectorAll('.yqq-dialog-wrap,[role="dialog"]')].some((el) =>
    visible(el) && /无法自动播放|手动点击播放/.test(el.innerText || el.textContent || ''));
  if (promptVisible) return { ok: false, code: 'autoplay-prompt-visible' };
  for (const type of ['mousedown', 'mouseup', 'click']) {
    bar.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: type === 'mousedown' ? 1 : 0
    }));
  }
  return { ok: true, method: 'dom-events' };
}

function pageQueue() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const parseMid = (href) => {
    try {
      const pathname = new URL(href, location.href).pathname;
      const m = pathname.match(/\/songDetail\/([0-9A-Za-z]{14})/);
      return m ? m[1] : '';
    } catch { return ''; }
  };
  let pageIndex = null;
  let storedItems = [];
  try {
    const raw = localStorage.getItem('playSongData');
    if (raw) {
      const parsed = JSON.parse(raw);
      const value = parsed && typeof parsed === 'object' ? (parsed.value && typeof parsed.value === 'object' ? parsed.value : parsed) : null;
      if (value && Number.isInteger(value.index) && value.index >= 0) pageIndex = value.index;
      if (value && Array.isArray(value.songList)) {
        storedItems = value.songList.map((song) => {
          const mid = String(song && (song.mid || song.songmid) || '').trim();
          const singers = Array.isArray(song && song.singer)
            ? song.singer.map((x) => x && (x.name || x.title) || '').filter(Boolean).join(' / ')
            : '';
          return {
            mid,
            name: clean(song && (song.name || song.title || song.songname) || ''),
            artist: clean(singers),
            duration: Number(song && song.interval) || 0,
            disabled: Boolean(song && (song.disabled || (song.action && song.action.play === 0)))
          };
        }).filter((item) => /^[0-9A-Za-z]{14}$/.test(item.mid));
      }
    }
  } catch {}
  let domItems = [];
  try {
    domItems = [...document.querySelectorAll('.songlist__item')].map((li) => {
      const link = li.querySelector('a[href*="/songDetail/"]');
      const href = link ? (link.getAttribute('href') || '') : '';
      const mid = parseMid(href);
      const nameEl = li.querySelector('.songlist__songname_txt') || link;
      const artistEl = li.querySelector('.songlist__artist, .songlist__singer');
      const timeEl = li.querySelector('.songlist__time');
      let duration = 0;
      if (timeEl) {
        const m = clean(timeEl.innerText || timeEl.textContent || '').match(/^(\d{1,2}):(\d{2})$/);
        if (m) duration = Number(m[1]) * 60 + Number(m[2]);
      }
      const playBtn = li.querySelector('.list_menu__play');
      return {
        mid,
        name: clean(nameEl ? (nameEl.getAttribute('title') || nameEl.innerText || nameEl.textContent || '') : ''),
        artist: clean(artistEl ? (artistEl.innerText || artistEl.textContent || '') : ''),
        duration,
        disabled: Boolean(li.classList.contains('songlist__item--disabled') || (playBtn && playBtn.classList.contains('list_menu__item--disabled')))
      };
    }).filter((item) => /^[0-9A-Za-z]{14}$/.test(item.mid));
  } catch {}
  // 队列页 DOM 可能只渲染可见窗口；官网保存的 playSongData 才是完整队列，优先读它。
  const items = storedItems.length ? storedItems : domItems;
  return { ok: true, items, pageIndex, count: items.length };
}

function pageQueueMutation(kind, input) {
  try { if (new URL(location.href).searchParams.has('mid')) return { ok: false, code: 'single-track-page' }; } catch {}
  const isAdd = kind === 'add-next';
  const song = isAdd && input && input.song && typeof input.song === 'object' ? input.song : null;
  const targetMid = isAdd ? String(song && (song.mid || song.songmid) || '').trim() : '';
  if (isAdd && !/^[0-9A-Za-z]{14}$/.test(targetMid)) return { ok: false, code: 'invalid-mid' };
  let parsed = null;
  try { parsed = JSON.parse(localStorage.getItem('playSongData') || 'null'); } catch { parsed = null; }
  const wrappedValue = parsed && typeof parsed === 'object' && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
  const value = wrappedValue || (parsed && typeof parsed === 'object' && Array.isArray(parsed.songList) ? parsed : null);
  if (!value || !Array.isArray(value.songList)) return { ok: false, code: 'queue-unavailable' };
  const original = value.songList.slice();
  const storedIndex = Number.isInteger(value.index) && value.index >= 0 && value.index < original.length ? value.index : -1;
  let songList;
  let nextIndex = storedIndex;
  let isPlay = false;
  let extra = {};
  if (isAdd) {
    const midOf = (item) => String(item && (item.mid || item.songmid) || '').trim();
    const currentItem = storedIndex >= 0 ? original[storedIndex] : null;
    if (currentItem && midOf(currentItem) === targetMid) {
      return { ok: true, method: 'noop', already: true, index: storedIndex, currentIndex: storedIndex, queueLength: original.length };
    }
    const existingIndex = original.findIndex((item) => midOf(item) === targetMid);
    if (existingIndex >= 0) {
      // 与网易云一致：已在队列中的歌只移到当前曲目之后，不重复插入，也不改变当前播放曲目。
      songList = original.slice();
      const existing = songList.splice(existingIndex, 1)[0];
      const currentAfter = currentItem ? songList.indexOf(currentItem) : -1;
      const insertAt = currentAfter >= 0 ? currentAfter + 1 : 0;
      songList.splice(insertAt, 0, existing);
      nextIndex = currentItem ? songList.indexOf(currentItem) : 0;
      if (nextIndex < 0) nextIndex = 0;
      isPlay = Boolean(currentItem) && nextIndex !== storedIndex;
      extra = { index: insertAt, currentIndex: nextIndex, already: false };
    } else {
      const effectiveIndex = storedIndex >= 0 ? storedIndex : 0;
      const insertAt = original.length ? effectiveIndex + 1 : 0;
      songList = original.slice();
      songList.splice(insertAt, 0, song);
      nextIndex = original.length ? effectiveIndex : 0;
      extra = { index: insertAt, currentIndex: nextIndex, already: false };
    }
  } else {
    const from = Number(input && input.from);
    const to = Number(input && input.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= original.length || to >= original.length) {
      return { ok: false, code: 'queue-index-invalid' };
    }
    if (from === to) return { ok: true, method: 'noop', from, to, index: storedIndex, queueLength: original.length };
    const currentItem = storedIndex >= 0 ? original[storedIndex] : null;
    songList = original.slice();
    const moved = songList.splice(from, 1)[0];
    songList.splice(to, 0, moved);
    if (currentItem) {
      const found = songList.indexOf(currentItem);
      nextIndex = found >= 0 ? found : Math.max(0, Math.min(storedIndex, songList.length - 1));
      // 只有当前曲目的位置发生变化时才需要让官网同步 currentIndex；
      // 官网收到 isPlay:true 但发现仍是同一首当前曲时只更新索引，不会重新播放。
      isPlay = nextIndex !== storedIndex;
    } else if (nextIndex >= songList.length) {
      nextIndex = songList.length ? songList.length - 1 : 0;
    }
    if (nextIndex < 0) nextIndex = 0;
    extra = { from, to };
  }
  const frameId = 'lmr-qq-queue-sync-frame';
  const old = document.getElementById(frameId);
  if (old) { try { old.remove(); } catch {} }
  const frame = document.createElement('iframe');
  frame.id = frameId;
  frame.style.cssText = 'display:none;width:0;height:0;border:0';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = 'about:blank';
  (document.body || document.documentElement).appendChild(frame);
  let storage = null;
  try { storage = frame.contentWindow && frame.contentWindow.localStorage; } catch { storage = null; }
  if (!storage) return { ok: false, code: 'storage-unavailable' };
  const payload = {
    ...value,
    songList,
    isAdd: false,
    isPlay,
    index: nextIndex,
    time: Date.now()
  };
  try {
    storage.setItem('playSongData', JSON.stringify({ value: payload, expire: 0 }));
  } catch {
    return { ok: false, code: 'storage-write-failed' };
  }
  try { sessionStorage.removeItem('__lmrQQPendingPlaylist'); } catch {}
  return { ok: true, method: 'site-storage-sync', index: nextIndex, queueLength: songList.length, ...extra };
}

function pageSelectQueueIndex(index, queueOverride) {
  const targetIndex = Number(index);
  if (!Number.isInteger(targetIndex) || targetIndex < 0) return { ok: false, code: 'queue-index-invalid' };
  let parsed;
  try { parsed = JSON.parse(localStorage.getItem('playSongData') || 'null'); } catch { parsed = null; }
  const value = parsed && typeof parsed === 'object' ? (parsed.value && typeof parsed.value === 'object' ? parsed.value : parsed) : null;
  if (!value || !Array.isArray(value.songList) || !value.songList.length) return { ok: false, code: 'queue-unavailable' };
  const songList = Array.isArray(queueOverride) && queueOverride.length ? queueOverride : value.songList;
  if (targetIndex >= songList.length) return { ok: false, code: 'queue-index-invalid' };
  const target = songList[targetIndex];
  const targetMid = String(target && (target.mid || target.songmid) || '').trim();
  if (!/^[0-9A-Za-z]{14}$/.test(targetMid)) return { ok: false, code: 'queue-index-invalid' };
  try { if (new URL(location.href).searchParams.has('mid')) return { ok: false, code: 'single-track-page' }; } catch {}
  if (!document.querySelector('.player__ft') || !document.querySelector('.btn_big_play') || !document.querySelector('[class*="btn_big_style_"]')) {
    return { ok: false, code: 'player-not-ready' };
  }
  const frameId = 'lmr-qq-queue-sync-frame';
  const old = document.getElementById(frameId);
  if (old) { try { old.remove(); } catch {} }
  const frame = document.createElement('iframe');
  frame.id = frameId;
  frame.style.cssText = 'display:none;width:0;height:0;border:0';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = 'about:blank';
  (document.body || document.documentElement).appendChild(frame);
  let storage;
  try { storage = frame.contentWindow && frame.contentWindow.localStorage; } catch { storage = null; }
  if (!storage) return { ok: false, code: 'storage-unavailable' };
  const payload = {
    ...value,
    songList,
    isAdd: false,
    isPlay: true,
    index: targetIndex,
    time: Date.now()
  };
  try {
    storage.setItem('playSongData', JSON.stringify({ value: payload, expire: 0 }));
  } catch {
    return { ok: false, code: 'storage-write-failed' };
  }
  try { sessionStorage.removeItem('__lmrQQPendingPlaylist'); } catch {}
  return { ok: true, method: 'site-storage-sync', index: targetIndex, targetMid, queueLength: value.songList.length };
}

// 只向官网同源公开曲目信息接口取当前登录账号视角的歌曲字段（含 action/pay/try），
// 由官网服务端决定当前账号是否有完整播放/试听权限；不在本地伪造权限，不读取/转存 Cookie。
function pageFetchTrackInfo(mids, types) {
  return (async () => {
    const list = Array.isArray(mids)
      ? mids.map((x) => String(x || '').trim()).filter((x) => /^[0-9A-Za-z]{14}$/.test(x))
      : [];
    if (!list.length) return { ok: true, tracks: [] };
    const typeList = list.map((_, i) => (Array.isArray(types) && Number.isFinite(Number(types[i])) ? Number(types[i]) : 0));
    try {
      // 整张歌单可能有上千首；按 100 首分批并发查询，避免 GET 查询串过长和串行等待。
      const chunks = [];
      for (let start = 0; start < list.length; start += 100) {
        chunks.push({ mids: list.slice(start, start + 100), types: typeList.slice(start, start + 100) });
      }
      const tracksByChunk = new Array(chunks.length);
      let nextChunk = 0;
      let failed = false;
      const worker = async () => {
        while (!failed) {
          const index = nextChunk++;
          if (index >= chunks.length) return;
          const chunk = chunks[index];
          const payload = encodeURIComponent(JSON.stringify({
            comm: { ct: 24, cv: 0 },
            req_1: {
              module: 'music.trackInfo.UniformRuleCtrl',
              method: 'CgiGetTrackInfo',
              param: { types: chunk.types, mids: chunk.mids }
            }
          }));
          const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg?data=' + payload, {
            credentials: 'include',
            headers: { Accept: 'application/json' }
          });
          if (!res || !res.ok) { failed = true; return; }
          const data = await res.json();
          const chunkTracks = data && data.code === 0 && data.req_1 && data.req_1.code === 0 &&
            data.req_1.data && Array.isArray(data.req_1.data.tracks)
            ? data.req_1.data.tracks
            : null;
          if (!chunkTracks) { failed = true; return; }
          tracksByChunk[index] = chunkTracks;
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, () => worker().catch(() => { failed = true; })));
      if (failed) return { ok: false, code: 'track-info-unavailable' };
      return { ok: true, tracks: tracksByChunk.flat() };
    } catch {
      return { ok: false, code: 'track-info-unavailable' };
    }
  })();
}

function pageStoredQueue() {
  try {
    const parsed = JSON.parse(localStorage.getItem('playSongData') || 'null');
    const value = parsed && typeof parsed === 'object' ? (parsed.value && typeof parsed.value === 'object' ? parsed.value : parsed) : null;
    if (!value || !Array.isArray(value.songList) || !value.songList.length) return { ok: false, code: 'queue-unavailable' };
    return {
      ok: true,
      queue: value.songList,
      index: Number.isInteger(value.index) ? value.index : 0
    };
  } catch {
    return { ok: false, code: 'queue-unavailable' };
  }
}

function pageAccountPlaylists() {
  return (async () => {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const parseList = (doc) => {
      const items = [];
      const seen = new Set();
      for (const li of [...doc.querySelectorAll('.playlist__item')]) {
        const links = [...li.querySelectorAll('a[href*="/playlist/"]')];
        let id = '';
        for (const link of links) {
          try {
            const m = new URL(link.getAttribute('href') || '', location.href).pathname.match(/\/playlist\/([1-9]\d{0,15})/);
            if (m) { id = m[1]; break; }
          } catch {}
        }
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const titleEl = li.querySelector('.playlist__title_txt, .playlist__title');
        let name = titleEl ? clean(titleEl.innerText || titleEl.textContent || '') : '';
        if (!name) {
          for (const link of links) {
            const text = clean(link.innerText || link.textContent || '');
            if (text && !/播放|添加|下载|分享|删除/.test(text)) { name = text; break; }
          }
        }
        if (!name) continue;
        let count = null;
        const numberEl = li.querySelector('.playlist__number');
        const countSource = numberEl ? clean(numberEl.innerText || numberEl.textContent || '') : clean(li.innerText || '');
        const countMatch = countSource.match(/(\d+)\s*首/);
        if (countMatch) count = Number(countMatch[1]);
        const img = li.querySelector('.playlist__cover img, .playlist__pic img');
        let cover = '';
        if (img) {
          try {
            const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
            if (src) {
              const u = new URL(src, location.href);
              if ((u.protocol === 'https:' || u.protocol === 'http:') &&
                /(^|\.)(y\.qq\.com|gtimg\.cn|qpic\.cn)$/.test(u.hostname)) {
                cover = u.origin + u.pathname;
              }
            }
          } catch {}
        }
        items.push({ id, name, count, cover });
        if (items.length >= 100) break;
      }
      return items;
    };
    const loadFrame = (path) => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;left:-9999px;top:0;width:1200px;height:900px;opacity:0;pointer-events:none';
      frame.tabIndex = -1;
      frame.setAttribute('aria-hidden', 'true');
      let done = false;
      let readyAt = 0;
      const finish = (result) => {
        if (done) return;
        done = true;
        try { frame.remove(); } catch {}
        resolve(result);
      };
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (done) return;
        if (Date.now() > deadline) {
          finish({ ok: true, items: [], timedOut: true });
          return;
        }
        let doc = null;
        try { doc = frame.contentDocument; } catch { doc = null; }
        if (doc) {
          // 个人歌单列表通常在子文档解析阶段就已出现，不必等整页图片/脚本全部 complete。
          const items = parseList(doc);
          if (items.length) { finish({ ok: true, items }); return; }
          if (doc.readyState === 'complete') {
            let text = '';
            try { text = doc.body ? (doc.body.innerText || doc.body.textContent || '') : ''; } catch {}
            if (/立即登录|请先登录|QQ登录|微信登录/.test(text) && !doc.querySelector('.profile__name')) {
              finish({ ok: false, code: 'login-required', loggedIn: false });
              return;
            }
            if (/什么也没有|暂无歌单|还没有|空空如也|还没有创建/.test(text)) {
              finish({ ok: true, items: [] });
              return;
            }
            if (!readyAt) readyAt = Date.now();
            if (readyAt && Date.now() - readyAt > 2500) {
              finish({ ok: true, items: [] });
              return;
            }
          }
        }
        setTimeout(poll, 50);
      };
      try {
        frame.src = path;
        (document.body || document.documentElement).appendChild(frame);
      } catch {
        finish({ ok: false, code: 'account-playlists-unavailable' });
        return;
      }
      setTimeout(poll, 50);
    });
    const [created, subscribed] = await Promise.all([
      loadFrame('/n/ryqq_v2/profile/create'),
      loadFrame('/n/ryqq_v2/profile/like/playlist')
    ]);
    if ((created && created.code === 'login-required') || (subscribed && subscribed.code === 'login-required')) {
      return { ok: false, code: 'login-required', loggedIn: false };
    }
    if (created.timedOut && subscribed.timedOut) {
      return { ok: false, code: 'account-playlists-unavailable' };
    }
    return {
      ok: true,
      loggedIn: true,
      created: created.items || [],
      subscribed: subscribed.items || []
    };
  })();
}

function pageAccountPlaylist(id) {
  return (async () => {
    const rawId = String(id || '');
    if (!/^[1-9]\d{0,15}$/.test(rawId)) return { ok: false, code: 'playlist-unavailable' };
    const payload = encodeURIComponent(JSON.stringify({
      comm: { ct: 24, cv: 0 },
      req_1: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: { disstid: Number(rawId), enc_host_uin: '', tag: 1, userinfo: 1, songinfo: 1, song_detail: 1 }
      }
    }));
    try {
      const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg?data=' + payload, {
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });
      if (!res || !res.ok) return { ok: false, code: 'playlist-unavailable' };
      const data = await res.json();
      const r = data && data.req_1 && data.req_1.data;
      if (!data || data.code !== 0 || !data.req_1 || data.req_1.code !== 0 || !r || !r.dirinfo) {
        return { ok: false, code: 'playlist-unavailable' };
      }
      const dir = r.dirinfo;
      const songlist = Array.isArray(r.songlist) ? r.songlist : [];
      const idMatches = String(dir.id) === rawId;
      return {
        ok: true,
        id: idMatches ? String(dir.id) : rawId,
        name: typeof dir.title === 'string' ? dir.title : '',
        total: Number(dir.songnum) || 0,
        songlist
      };
    } catch {
      return { ok: false, code: 'playlist-unavailable' };
    }
  })();
}

function guardExpression(origin, op, bodyExpression) {
  return `${op} (() => {
    const expectedOrigin = ${JSON.stringify(origin)};
    const pathPrefix = ${JSON.stringify(PLAYER_PATH)};
    if (location.origin !== expectedOrigin || !location.pathname.startsWith(pathPrefix)) {
      return { __wrongPage: true, pageReady: false, originOk: location.origin === expectedOrigin, pathOk: location.pathname.startsWith(pathPrefix) };
    }
    return ${bodyExpression};
  })()`;
}

function snapshotExpression(origin, waitForAccountHydration = false) {
  return guardExpression(origin, '/* op:snapshot */', `(${pageSnapshot.toString()})(${waitForAccountHydration === true})`);
}

function actionExpression(origin, op, fn, args = []) {
  return guardExpression(origin, op, `(() => {
    const result = (${fn.toString()})(...${JSON.stringify(args)});
    return result;
  })()`);
}

function startupAudioHoldExpression(origin) {
  return `/* op:startup-audio-hold */ (() => {
    const expectedOrigin = ${JSON.stringify(origin)};
    const pathPrefix = ${JSON.stringify(PLAYER_PATH)};
    const originOk = location.origin === expectedOrigin;
    const pathOk = originOk && location.pathname.startsWith(pathPrefix);
    const pageReady = originOk && document.readyState !== 'loading' && Boolean(document.title);
    if (!pathOk) return { __wrongPage: true, originOk, pathOk, pageReady, active: false, paused: false, method: '' };
    return (${pageStartupAudioHold.toString()})();
  })()`;
}

function withPlaylistArgument(prefix, queue, targetMid, playlistId) {
  const id = /^[1-9]\d{0,15}$/.test(String(playlistId || '')) ? String(playlistId) : '';
  return id
    ? `${prefix}(${JSON.stringify(queue)}, ${JSON.stringify(targetMid)}, ${JSON.stringify(id)})`
    : `${prefix}(${JSON.stringify(queue)}, ${JSON.stringify(targetMid)})`;
}

function expandQueueExpression(origin, queue, targetMid, playlistId = '') {
  return guardExpression(
    origin,
    '/* op:expand-queue */',
    withPlaylistArgument(`(${pageExpandStoredQueue.toString()})`, queue, targetMid, playlistId)
  );
}

function selectQueueExpression(origin, queue, targetMid, playlistId = '') {
  return guardExpression(
    origin,
    '/* op:select-queue */',
    withPlaylistArgument(`(${pageSelectQueue.toString()})`, queue, targetMid, playlistId)
  );
}

function seekExpression(origin, position, expectedMid = null) {
  return guardExpression(
    origin,
    '/* op:seek */',
    `/* seek-target:${Number(position)} */ (${pageSeek.toString()})(${JSON.stringify(Number(position))}, ${JSON.stringify(expectedMid)})`
  );
}

function queueExpression(origin) {
  return guardExpression(origin, '/* op:queue */', `(${pageQueue.toString()})()`);
}

function officialPromptExpression(origin) {
  return guardExpression(origin, '/* op:official-prompt */', `(${pageOfficialPrompt.toString()})()`);
}

function dismissTrialNoticeExpression(origin) {
  return guardExpression(origin, '/* op:dismiss-trial-notice */', `(${pageDismissTrialNotice.toString()})()`);
}

function activateOfficialPromptExpression(origin) {
  return guardExpression(origin, '/* op:official-prompt-click */', `(${pageActivateOfficialPrompt.toString()})()`);
}

function backupActivationQueueExpression(origin) {
  return guardExpression(origin, '/* op:backup-activation-queue */', `(${pageBackupActivationQueue.toString()})()`);
}

function restoreActivationQueueExpression(origin) {
  return guardExpression(origin, '/* op:restore-activation-queue */', `(${pageRestoreActivationQueue.toString()})()`);
}

function selectQueueIndexExpression(origin, index, queue = null) {
  const override = Array.isArray(queue) && queue.length ? JSON.stringify(queue) : 'null';
  return guardExpression(
    origin,
    '/* op:select-queue-index */',
    `/* queue-index:${Number(index)} */ (${pageSelectQueueIndex.toString()})(${JSON.stringify(Number(index))}, ${override})`
  );
}

function resetShuffleExpression(origin) {
  return guardExpression(origin, '/* op:reset-shuffle */', `(${pageResetShuffle.toString()})("clear")`);
}

function repairStaleShuffleExpression(origin) {
  return guardExpression(origin, '/* op:reset-stale-shuffle */', `(${pageResetShuffle.toString()})("stale")`);
}

function trackInfoExpression(origin, mids, types) {
  return guardExpression(
    origin,
    '/* op:track-info */',
    `(${pageFetchTrackInfo.toString()})(${JSON.stringify(mids)}, ${JSON.stringify(types)})`
  );
}

function storedQueueExpression(origin) {
  return guardExpression(origin, '/* op:stored-queue */', `(${pageStoredQueue.toString()})()`);
}

function queueAddNextExpression(origin, song) {
  return guardExpression(
    origin,
    '/* op:queue-add-next */',
    `(${pageQueueMutation.toString()})("add-next", ${JSON.stringify({ song })})`
  );
}

function queueMoveExpression(origin, from, to) {
  return guardExpression(
    origin,
    '/* op:queue-move */',
    `(${pageQueueMutation.toString()})("move", ${JSON.stringify({ from: Number(from), to: Number(to) })})`
  );
}

function accountPlaylistsExpression(origin) {
  return guardExpression(origin, '/* op:account-playlists */', `(${pageAccountPlaylists.toString()})()`);
}

function accountPlaylistExpression(origin, id) {
  return guardExpression(
    origin,
    '/* op:account-playlist */',
    `/* account-id:${String(id)} */ (${pageAccountPlaylist.toString()})(${JSON.stringify(String(id))})`
  );
}

function trackIdentity(snap) {
  return [snap.mid || '', snap.title || '', snap.artist || '', snap.clockDuration == null ? '' : snap.clockDuration].join('|');
}

function snapMediaCount(snap) {
  return snap && Array.isArray(snap.media) ? snap.media.length : 0;
}

function snapDurationSeconds(snap) {
  const media = snap && Array.isArray(snap.media) ? snap.media : [];
  if (media.length === 1 && Number.isFinite(media[0].duration) && media[0].duration > 0) return media[0].duration;
  if (snap && Number.isFinite(snap.clockDuration) && snap.clockDuration > 0) return snap.clockDuration;
  return 0;
}

function snapTimelinePosition(snap) {
  const media = snap && Array.isArray(snap.media) ? snap.media : [];
  if (media.length === 1 && Number.isFinite(media[0].currentTime) && media[0].currentTime >= 0) return media[0].currentTime;
  const duration = snapDurationSeconds(snap);
  if (snap && Number.isFinite(snap.progressPercent) && snap.progressPercent >= 0 && duration > 0) {
    return Math.min(duration, Math.max(0, (snap.progressPercent / 100) * duration));
  }
  if (snap && Number.isFinite(snap.clockPosition) && snap.clockPosition >= 0) return snap.clockPosition;
  return 0;
}

function snapOfficialUi(snap) {
  if (!snap || !snap.controls) return false;
  const controls = snap.controls;
  return snapMediaCount(snap) === 0 &&
    Boolean(controls.play && controls.next && controls.prev) &&
    (snapDurationSeconds(snap) > 0 || Number.isFinite(snap.progressPercent) || controls.playActive === true);
}

function snapPlayActive(snap) {
  if (!snap || !snap.controls) return false;
  if (snap.controls.playActive === true) return true;
  return /暂停/.test(String(snap.controls.playText || ''));
}
function snapPlaybackActive(snap) {
  if (!snap) return false;
  // 官网拦截首播时仍会把播放按钮切成“暂停”图标；未取得用户激活前不能把这种
  // 乐观 UI 当成真实播放，否则首次提示点击会被误跳过。
  if (snap.flags && snap.flags.autoplayBlocked && snap.userActivated !== true) return false;
  const media = Array.isArray(snap.media) ? snap.media : [];
  if (media.length > 1) return false;
  if (media.length === 1) {
    const single = media[0];
    return Boolean(single && !single.paused && !single.ended && single.errorCode == null);
  }
  return Boolean(snapOfficialUi(snap) && snapPlayActive(snap));
}

const FIRST_PLAY_SELECTION_ERROR = '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲';
function hasExistingTrack(snap) {
  if (!snap) return false;
  return Boolean(
    (typeof snap.mid === 'string' && snap.mid.trim()) ||
    (typeof snap.title === 'string' && snap.title.trim())
  );
}
function createQQWebAdapter(options = {}) {
  const enabled = options.enabled === true;
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const allowLocalFixture = options.allowLocalFixture === true;
  const origin = normalizeBaseUrl(options.baseUrl || OFFICIAL_ORIGIN, allowLocalFixture);
  const profileDir = options.profileDir || '';
  const muteAudio = options.muteAudio !== false;
  const autoReconnect = options.autoReconnect !== false;
  const preserveDocument = options.preserveDocument === true;
  const requireObservedAutoplayBlock = options.requireObservedAutoplayBlock === true;
  const allowOfficialPromptClick = options.allowOfficialPromptClick === true;
  const allowPageRecovery = options.allowPageRecovery !== undefined
    ? options.allowPageRecovery === true
    : !preserveDocument;
  const sessionFactory = typeof options.sessionFactory === 'function' ? options.sessionFactory : null;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const pollMs = Number.isFinite(Number(options.pollMs)) ? Math.max(0, Number(options.pollMs)) : 120;
  const settleMs = Number.isFinite(Number(options.settleMs)) ? Math.max(0, Number(options.settleMs)) : 900;
  const navigationTimeoutMs = Number.isFinite(Number(options.navigationTimeoutMs)) ? Math.max(50, Number(options.navigationTimeoutMs)) : 20000;
  const playVerifyTimeoutMs = Number.isFinite(Number(options.playVerifyTimeoutMs)) ? Math.max(50, Number(options.playVerifyTimeoutMs)) : 5000;
  const progressSampleMs = Number.isFinite(Number(options.progressSampleMs)) ? Math.max(0, Number(options.progressSampleMs)) : 320;
  const minProgress = Number.isFinite(Number(options.minProgress)) ? Math.max(0.01, Number(options.minProgress)) : 0.08;
  const pauseObserveMs = Number.isFinite(Number(options.pauseObserveMs)) ? Math.max(0, Number(options.pauseObserveMs)) : 350;
  const trackSwitchTimeoutMs = Number.isFinite(Number(options.trackSwitchTimeoutMs)) ? Math.max(50, Number(options.trackSwitchTimeoutMs)) : 6000;
  const sameDocumentSwitchTimeoutMs = Number.isFinite(Number(options.sameDocumentSwitchTimeoutMs))
    ? Math.max(50, Number(options.sameDocumentSwitchTimeoutMs))
    : Math.max(trackSwitchTimeoutMs, 8000);
  const evaluateTimeoutMs = Number.isFinite(Number(options.evaluateTimeoutMs)) ? Math.max(100, Number(options.evaluateTimeoutMs)) : 12000;
  const queueEvaluateTimeout = (queue, base = evaluateTimeoutMs) => {
    const count = Array.isArray(queue) ? queue.length : 0;
    if (count <= 300) return base;
    return Math.max(base, Math.min(60000, 12000 + Math.ceil(count / 100) * 4000));
  };
  const volumeSettleMs = Number.isFinite(Number(options.volumeSettleMs)) ? Math.max(10, Number(options.volumeSettleMs)) : 900;
  const blockedPlayProbeMs = Number.isFinite(Number(options.blockedPlayProbeMs)) ? Math.max(5, Number(options.blockedPlayProbeMs)) : 260;

  let session = null;
  let sessionName = '';
  let started = false;
  let connectionState = 'stopped';
  let lastMid = null;
  let lastUrl = null;
  let reconnectCount = 0;
  let lastErrorCode = null;
  let lastDocumentId = null;
  let documentChanges = 0;
  let lastLoggedIn = null;
  let lastPlayMode = null;
  let playlistRepairTriedKey = '';
  let playlistRepairTriedAt = 0;
  let queue = Promise.resolve();
  // 个人歌单读取只访问同源公开页面/接口，不操作播放器控件；放到独立队列，
  // 避免几千首大歌单的网络读取阻塞播放/暂停/切歌和状态轮询。
  let readQueue = Promise.resolve();

  const PLAYLIST_TRACKER_SOURCE = `(() => {
    if (window.top !== window) return;
    const KEY = '__lmrQQPendingPlaylist';
    const record = () => {
      try {
        const m = String(location.pathname || '').match(/\\/playlist\\/([1-9]\\d{0,15})/);
        if (!m) return;
        try { sessionStorage.setItem(KEY, m[1]); } catch {}
        try { localStorage.setItem('__lmrQQRecentPlaylist', m[1]); } catch {}
      } catch {}
    };
    record();
    if (!window.__lmrQQPlaylistTracker) {
      window.__lmrQQPlaylistTracker = true;
      for (const name of ['pushState', 'replaceState']) {
        try {
          const original = history[name];
          if (typeof original === 'function') {
            history[name] = function(...args) {
              const result = original.apply(this, args);
              record();
              return result;
            };
          }
        } catch {}
      }
      try {
        window.addEventListener('popstate', record);
        window.addEventListener('hashchange', record);
      } catch {}
    }
  })();`;

  async function installPlaylistTracker(session) {
    if (!session || typeof session !== 'object') return;
    if (typeof session.addInitScript === 'function') {
      try { await session.addInitScript(PLAYLIST_TRACKER_SOURCE); } catch {}
    }
    if (typeof session.evaluate === 'function') {
      try { await session.evaluate(PLAYLIST_TRACKER_SOURCE, { timeout: 3000 }); } catch {}
    }
  }

  function rawSongMidOf(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const c = raw.songInfo && typeof raw.songInfo === 'object' ? raw.songInfo : raw;
    const mid = String(c.mid || c.songmid || '').trim();
    return isValidMid(mid) ? mid : '';
  }

  // 官网歌单页“播放全部”可能只写入当前已加载的一页歌曲；读到这种截断队列时，
  // 用同一歌单完整曲目补齐并保留当前曲目与原曲目位置，不重播、不改播放状态。
  async function repairOfficialPlaylistQueueLocked(snap) {
    if (!session || !session.isAlive()) return false;
    const pendingId = String(snap && snap.pendingPlaylistId || '').trim();
    const recentId = String(snap && snap.recentPlaylistId || '').trim();
    const playlistId = /^[1-9]\d{0,15}$/.test(pendingId)
      ? pendingId
      : (/^[1-9]\d{0,15}$/.test(recentId) ? recentId : '');
    if (!playlistId) return false;
    if (!snap.pageReady || snap.__wrongPage || snap.singleTrackMode) return false;
    const targetMid = String(snap.mid || '').trim();
    if (!isValidMid(targetMid)) return false;
    const key = `${playlistId}:${snap.documentId || ''}`;
    if (playlistRepairTriedKey === key && now() - playlistRepairTriedAt < 8000) return false;
    let stored;
    try {
      stored = await session.evaluate(storedQueueExpression(origin), {
        awaitPromise: false,
        timeout: Math.max(evaluateTimeoutMs, 30000)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return false;
    }
    if (!stored || stored.ok !== true || !Array.isArray(stored.queue) || !stored.queue.length) return false;
    // 没有待处理歌单标记时，只有 10~100 首才可能是官网截断队列；
    // 先按长度短路，避免单曲/完整队列每次状态轮询都去拉取整个大歌单。
    if (!pendingId && (stored.queue.length < 10 || stored.queue.length > 100)) {
      playlistRepairTriedKey = key;
      playlistRepairTriedAt = now();
      return false;
    }
    let detail;
    try {
      detail = await session.evaluate(accountPlaylistExpression(origin, playlistId), {
        awaitPromise: true,
        timeout: Math.max(evaluateTimeoutMs, 30000)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      playlistRepairTriedKey = key;
      playlistRepairTriedAt = now();
      return false;
    }
    if (!detail || detail.ok !== true || !Array.isArray(detail.songlist) || !detail.songlist.length) {
      playlistRepairTriedKey = key;
      playlistRepairTriedAt = now();
      return false;
    }
    if (stored.queue.length >= detail.songlist.length) {
      playlistRepairTriedKey = key;
      playlistRepairTriedAt = now();
      if (pendingId) {
        try {
          await session.evaluate("sessionStorage.removeItem('__lmrQQPendingPlaylist')", { timeout: 3000 });
        } catch {}
      }
      return false;
    }
    // 没有歌单页标记（例如登录重定向或服务重启后恢复了旧的 100 首队列）时，
    // 只在队列长度呈官网截断特征（10~100 首）时尝试用最近一次歌单补全。
    if (!pendingId && (stored.queue.length < 10 || stored.queue.length > 100)) return false;
    const storedMids = stored.queue.map((song) => {
      const mid = String(song && (song.mid || song.songmid) || '').trim();
      return isValidMid(mid) ? mid : '';
    }).filter(Boolean);
    if (!storedMids.length || !storedMids.includes(targetMid)) return false;
    const fullMids = new Set(detail.songlist.map(rawSongMidOf).filter(Boolean));
    if (!storedMids.every((mid) => fullMids.has(mid))) return false;
    const built = buildQQPlayerQueue(detail.songlist, targetMid);
    if (!built || !Array.isArray(built.queue) || built.queue.length <= stored.queue.length) return false;
    playlistRepairTriedKey = key;
    playlistRepairTriedAt = now();
    let response;
    try {
      response = await session.evaluate(expandQueueExpression(origin, built.queue, targetMid, playlistId), {
        awaitPromise: false,
        timeout: queueEvaluateTimeout(built.queue)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return false;
    }
    if (response && response.ok === true && response.method !== 'noop') {
      await resetShuffleCacheLocked();
      return true;
    }
    return false;
  }

  function firstPlayBlocked(snap) {
    return snap.userActivated !== true && (!requireObservedAutoplayBlock || snap.flags?.autoplayBlocked);
  }

  async function restoreActivationBackupLocked() {
    if (!session || !session.isAlive()) return { ok: false, code: 'browser-disconnected' };
    try {
      return await session.evaluate(restoreActivationQueueExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ok: false, code: error.code || 'restore-failed' };
    }
  }

  async function dismissTrialNoticeLocked() {
    if (!session || !session.isAlive()) return 0;
    try {
      const result = await session.evaluate(dismissTrialNoticeExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
      const count = result && result.ok === true ? Number(result.dismissed) : 0;
      return Number.isFinite(count) && count > 0 ? count : 0;
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return 0;
    }
  }

  async function probeOfficialPromptLocked() {
    if (!session || !session.isAlive() || typeof session.activateOfficialPrompt !== 'function') {
      return { ok: false, code: 'input-click-disabled' };
    }
    if (await dismissTrialNoticeLocked() > 0) await sleep(Math.min(400, Math.max(120, pollMs)));
    try {
      return await session.evaluate(officialPromptExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ok: false, code: error.code || 'evaluation-failed' };
    }
  }

  function enqueue(fn) {
    const p = queue.then(fn, fn);
    queue = p.then(() => {}, () => {});
    return p;
  }

  function readEnqueue(fn) {
    const p = readQueue.then(fn, fn);
    readQueue = p.then(() => {}, () => {});
    return p;
  }

  function profileCheck() {
    return validateDedicatedProfile(profileDir, { platform, env, home: options.home });
  }

  function resolveRuntimeBrowser() {
    if (sessionFactory) {
      return { path: options.executablePath || 'test-browser', name: 'test', available: true, explicit: true };
    }
    return resolveBrowserExecutable({
      executablePath: options.executablePath,
      platform,
      env,
      exists: options.browserExists,
      home: options.home
    });
  }

  function playerUrl(mid) {
    return `${origin}${PLAYER_PATH}?mid=${encodeURIComponent(mid)}`;
  }

  function basePlayerUrl() {
    return `${origin}${PLAYER_PATH}`;
  }

  function observeSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    const docId = typeof snap.documentId === 'string' && snap.documentId ? snap.documentId : null;
    if (docId) {
      if (lastDocumentId && docId !== lastDocumentId) documentChanges++;
      lastDocumentId = docId;
    }
    if (snap.pageReady && (snap.loggedIn === true || snap.loggedIn === false)) {
      lastLoggedIn = snap.loggedIn;
    }
    if (snap.pageReady && Number.isInteger(snap.playMode) && snap.playMode >= 0 && snap.playMode <= 3) {
      lastPlayMode = snap.playMode;
    }
    return snap;
  }

  function currentTargetId() {
    try {
      if (session && typeof session.info === 'function') {
        const info = session.info();
        if (info && info.targetId) return String(info.targetId);
      }
    } catch {}
    return null;
  }

  function baseState(extra = {}) {
    return {
      ok: false,
      running: false,
      known: false,
      client: 'qq-web',
      title: '',
      artist: '',
      album: '',
      mid: lastMid || '',
      playing: false,
      status: 'Unknown',
      position: 0,
      duration: 0,
      seekable: false,
      transport: false,
      loggedIn: lastLoggedIn,
      loginRequired: lastLoggedIn === false,
      firstPlayRequired: false,
      playMode: lastPlayMode,
      playModeText: lastPlayMode === null || lastPlayMode === undefined ? '' : ['列表循环', '单曲循环', '随机播放', '顺序循环'][lastPlayMode] || '',
      volume: null,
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

  function disabledState(extra = {}) {
    return baseState({
      code: 'disabled',
      error: 'QQ 官方网页后台控制未启用（需显式开启）',
      ...extra
    });
  }

  function isTransportError(error) {
    return Boolean(error && (error.code === 'browser-disconnected' || error.code === 'browser-start-failed'));
  }

  async function fetchAccountTracks(items) {
    if (!session || !session.isAlive()) throw new QQWebError('browser-disconnected', '专用浏览器未连接');
    const mids = [];
    const types = [];
    for (const item of Array.isArray(items) ? items : []) {
      const mid = String(item && item.mid || '').trim();
      if (!isValidMid(mid)) continue;
      mids.push(mid);
      types.push(Number.isFinite(Number(item && item.type)) ? Number(item.type) : 0);
    }
    if (!mids.length) return { ok: false, code: 'track-info-unavailable', tracks: [] };
    let response;
    try {
      response = await session.evaluate(trackInfoExpression(origin, mids, types), {
        awaitPromise: true,
        timeout: queueEvaluateTimeout(mids)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ok: false, code: error.code || 'evaluation-failed', tracks: [] };
    }
    if (!response || response.ok !== true || !Array.isArray(response.tracks)) {
      return { ok: false, code: (response && response.code) || 'track-info-unavailable', tracks: [] };
    }
    return { ok: true, tracks: response.tracks };
  }

  // 点歌、加入下一首、队列点播前，用官网曲目信息接口按当前登录账号刷新 action/pay/try 字段；
  // 公开歌单接口带的是未登录视角的试听标记，不能直接当成官网队列权限，否则 VIP 账号也会被带成试听。
  async function refreshQueueForAccount(queue) {
    if (!Array.isArray(queue) || !queue.length) return { ok: false, queue };
    const fetched = await fetchAccountTracks(queue);
    if (!fetched.ok || !fetched.tracks.length) return { ok: false, queue };
    const fresh = new Map();
    for (const raw of fetched.tracks) {
      let song = null;
      try { song = normalizeSong(raw); } catch (_) { song = null; }
      if (song && song.mid) fresh.set(song.mid, song);
    }
    if (!fresh.size) return { ok: false, queue };
    let refreshed = 0;
    const next = queue.map((song) => {
      const replacement = song && fresh.get(song.mid);
      if (!replacement) return song;
      refreshed++;
      return replacement;
    });
    return refreshed > 0 ? { ok: true, queue: next, refreshed } : { ok: false, queue };
  }

  function normalizeState(snap, extra = {}) {
    const media = Array.isArray(snap.media) ? snap.media : [];
    const flags = snap.flags || {};
    const mediaCount = media.length;
    const single = mediaCount === 1 ? media[0] : null;
    const loggedIn = snap.loggedIn === true ? true : (snap.loggedIn === false ? false : (flags.loginRequired ? false : null));
    if (loggedIn !== null && snap.pageReady) lastLoggedIn = loggedIn;
    const loginRequired = Boolean(loggedIn === false || flags.loginRequired);
    const playMode = Number.isInteger(snap.playMode) && snap.playMode >= 0 && snap.playMode <= 3 ? snap.playMode : null;
    if (playMode !== null && snap.pageReady) lastPlayMode = playMode;
    const playModeText = playMode === null ? '' : (snap.playModeText || ['列表循环', '单曲循环', '随机播放', '顺序循环'][playMode] || '');
    // 官网现代播放器用 QMA Web Audio 引擎，页面里没有 <audio>/<video>；页面关闭警告后以
    // 官网自身的播放按钮状态与进度读回为准，不再把“没有媒体元素”误判为不能播控。
    const autoplayBlocked = Boolean(flags.autoplayBlocked && snap.userActivated !== true);
    let playing = false;
    let status = 'Unknown';
    let code = null;
    let error = null;
    let notice = null;

    if (loginRequired) {
      code = 'login-required';
      error = loggedIn === false ? '请先在电脑专用 QQ 音乐窗口登录' : '需要在专用浏览器中登录 QQ 音乐';
    } else if (flags.restricted) {
      code = 'playback-restricted';
      error = '当前歌曲无法播放或受版权/会员限制';
    } else if (flags.playbackError) {
      code = 'playback-error';
      error = '官网播放器提示播放失败';
    } else if (mediaCount > 1) {
      code = 'ambiguous-media';
      error = '页面中存在多个媒体播放器，无法安全控制';
    } else if (single && single.errorCode !== null) {
      code = 'media-error';
      error = '媒体播放出错';
    } else if (autoplayBlocked) {
      code = 'needs-user-gesture';
      error = '浏览器要求先在官网页面手动点一次播放';
    } else if (flags.preview) {
      // 仅可试听是当前歌曲的播放事实提示，不应阻断暂停/续播/切歌/换曲；只有进度拖动保持禁用。
      notice = 'preview-only';
    }

    const known = Boolean(snap.mid || snap.title);
    if (single) {
      if (!single.paused && !single.ended && single.errorCode == null && !flags.loginRequired && !flags.restricted && !flags.playbackError) {
        playing = true;
        status = 'Playing';
        if (code === 'needs-user-gesture') {
          code = null;
          error = null;
        }
      } else if (single.paused) {
        status = flags.loginRequired || flags.restricted || flags.playbackError || autoplayBlocked ? 'Blocked' : 'Paused';
      } else if (single.ended) {
        status = 'Stopped';
      } else {
        status = 'Unknown';
      }
    } else if (mediaCount === 0) {
      const uiPlaying = Boolean(
        !loginRequired &&
        !flags.restricted &&
        !flags.playbackError &&
        !autoplayBlocked &&
        known &&
        snapOfficialUi(snap) &&
        snapPlayActive(snap)
      );
      if (uiPlaying) {
        playing = true;
        status = 'Playing';
        if (code === 'needs-user-gesture') {
          code = null;
          error = null;
        }
      } else if (code) {
        status = 'Blocked';
      } else if (known) {
        status = snap.userActivated === false ? 'Stopped' : 'Paused';
      } else {
        status = 'Stopped';
      }
    } else {
      status = code ? 'Blocked' : 'Stopped';
    }

    let position = 0;
    let duration = 0;
    if (single) {
      position = Number.isFinite(single.currentTime) && single.currentTime >= 0 ? single.currentTime : 0;
      duration = snapDurationSeconds(snap);
    } else if (mediaCount === 0) {
      position = snapTimelinePosition(snap);
      duration = Number.isFinite(snap.clockDuration) ? snap.clockDuration : 0;
    }

    if (preserveDocument && known && !playing && !code && loginRequired !== true && snap.userActivated === false && firstPlayBlocked(snap)) {
      code = 'needs-user-gesture';
      error = '浏览器要求先在官网页面手动点一次播放';
      status = 'Blocked';
    }
    const firstPlayRequired = Boolean(snap.pageReady && loggedIn === true && snap.userActivated === false && !playing && firstPlayBlocked(snap));
    const singleReady = mediaCount === 1 && !(single && single.errorCode !== null);
    const uiReady = mediaCount === 0 && known && snapOfficialUi(snap) && !autoplayBlocked &&
      (playing || snap.userActivated === true || requireObservedAutoplayBlock);
    const transport = Boolean(
      !loginRequired &&
      !flags.restricted &&
      !flags.playbackError &&
      !autoplayBlocked &&
      !code &&
      (singleReady || uiReady)
    );
    const seekable = Boolean(
      snap.pageReady &&
      snap.loggedIn !== false &&
      !loginRequired &&
      !flags.restricted &&
      !flags.playbackError &&
      duration > 0 &&
      !flags.preview &&
      !(single && single.errorCode !== null)
    );

    const rawVolume = snap.volume;
    const volume = typeof rawVolume === 'number' && Number.isFinite(rawVolume)
      ? Math.max(0, Math.min(1, rawVolume)) : null;
    return baseState({
      ok: Boolean(snap.pageReady && known && !loginRequired),
      running: true,
      known,
      title: snap.title || '',
      artist: snap.artist || '',
      album: snap.album || '',
      mid: snap.mid || '',
      playing,
      status,
      position: round3(position),
      duration: round3(duration),
      loggedIn,
      loginRequired,
      firstPlayRequired,
      playMode,
      playModeText,
      volume,
      favorite: snap.favorite ?? null,
      seekable,
      transport,
      sm: false,
      background: Boolean(!snap.focused && snap.visibility === 'hidden'),
      focused: Boolean(snap.focused),
      visibility: snap.visibility || 'hidden',
      userActivated: Boolean(snap.userActivated),
      mediaCount,
      documentId: snap.documentId || null,
      code: code || null,
      error: error || null,
      notice: notice || null,
      ...extra
    });
  }

  async function readSnapshotRawOnce() {
    if (!session) throw new QQWebError('browser-disconnected', '专用浏览器未连接');
    const value = await session.evaluate(snapshotExpression(origin, requireObservedAutoplayBlock), {
      awaitPromise: false,
      timeout: evaluateTimeoutMs
    });
    if (!value || typeof value !== 'object') {
      return { pageReady: false, wrongPage: false, originOk: true, pathOk: true };
    }
    return observeSnapshot(value);
  }

  function blockedPlaybackCandidate(snap) {
    return Boolean(
      snap && snap.pageReady && !snap.__wrongPage &&
      snap.flags && snap.flags.autoplayBlocked === true &&
      snap.userActivated !== true &&
      snapMediaCount(snap) === 0 &&
      snapOfficialUi(snap) &&
      snapPlayActive(snap)
    );
  }

  async function observeBlockedPlayback(snap) {
    if (!blockedPlaybackCandidate(snap)) return snap;
    const firstPos = snapTimelinePosition(snap);
    const firstIdentity = trackIdentity(snap);
    await sleep(blockedPlayProbeMs);
    let next;
    try {
      next = await readSnapshotRawOnce();
    } catch {
      return snap;
    }
    if (!next) return snap;
    if (next.__wrongPage) return next;
    if (snap.documentId && next.documentId && next.documentId !== snap.documentId) return next;
    if (!blockedPlaybackCandidate(next)) return next;
    const nextPos = snapTimelinePosition(next);
    const identityChanged = Boolean(hasExistingTrack(next) && trackIdentity(next) !== firstIdentity);
    const positionAdvanced = Number.isFinite(firstPos) && Number.isFinite(nextPos) && nextPos >= firstPos + 0.08;
    if (!positionAdvanced && !identityChanged) return snap;
    // 页面确实在推进（或已顺序切歌）时，旧的自动播放提示只是残留遮罩；按实际播放事实放行状态与暂停。
    return { ...next, playbackObserved: true, flags: { ...next.flags, autoplayBlocked: false } };
  }

  async function readSnapshotRaw() {
    const snap = await readSnapshotRawOnce();
    return await observeBlockedPlayback(snap);
  }

  async function readCurrentSnapshot() {
    const value = await readSnapshotRaw();
    if (value.__wrongPage) throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
    if (!value.pageReady) throw new QQWebError('page-not-ready', '官网播放器尚未加载完成');
    return value;
  }

  async function safeReadSnapshotDirect() {
    try { return await readCurrentSnapshot(); } catch { return null; }
  }

  async function runPageAction(op, fn, evalOptions = {}) {
    if (!session) throw new QQWebError('browser-disconnected', '专用浏览器未连接');
    const expression = actionExpression(origin, op, fn, evalOptions.args);
    return session.evaluate(expression, {
      awaitPromise: Boolean(evalOptions.awaitPromise),
      timeout: evaluateTimeoutMs
    });
  }

  async function waitForMidLocked(expectedMid, { settle = true, timeoutMs = navigationTimeoutMs } = {}) {
    const deadline = now() + timeoutMs;
    let latest = null;
    while (now() < deadline) {
      try {
        const snap = await readSnapshotRaw();
        if (snap.__wrongPage) throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
        if (snap.pageReady && snap.mid === expectedMid) {
          latest = snap;
          break;
        }
        if (snap.pageReady && snap.mid) latest = snap;
      } catch (error) {
        if (error.code === 'wrong-page') throw error;
        if (isTransportError(error)) throw error;
      }
      await sleep(Math.max(1, pollMs));
    }
    if (!latest || latest.mid !== expectedMid) {
      if (latest && latest.mid && latest.mid !== expectedMid) {
        throw new QQWebError('track-mismatch', '官网播放器没有定位到指定歌曲', { expectedMid, actualMid: latest.mid });
      }
      throw new QQWebError('page-not-ready', '官网播放器加载超时');
    }
    if (settle) {
      const settleDeadline = now() + settleMs;
      while (now() < settleDeadline) {
        const mediaCount = Array.isArray(latest.media) ? latest.media.length : 0;
        const flags = latest.flags || {};
        if (mediaCount > 0 || flags.loginRequired || flags.autoplayBlocked || flags.restricted || flags.playbackError) break;
        if (latest.pageReady && latest.mid === expectedMid && latest.controls && latest.controls.play) break;
        await sleep(Math.max(1, pollMs));
        try {
          const snap = await readSnapshotRaw();
          if (snap.pageReady && !snap.__wrongPage) latest = snap;
        } catch (error) {
          if (isTransportError(error) || error.code === 'page-closed') throw error;
        }
      }
    }
    return latest;
  }

  async function openNewSessionLocked({ countReconnect = false } = {}) {
    if (session) {
      try { await session.close(); } catch {}
      session = null;
    }
    const profile = profileCheck();
    if (!profile.ok) throw new QQWebError(profile.code, profile.error);
    const browser = resolveRuntimeBrowser();
    if (!browser.path) {
      const code = browser.reason === 'explicit-browser-missing' || browser.reason === 'invalid-browser-path'
        ? 'browser-not-found'
        : (browser.reason || 'browser-not-found');
      throw new QQWebError('browser-not-found', '未找到可用的 Edge 或 Chrome 专用浏览器');
    }
    const factory = sessionFactory || createBrowserSession;
    const created = await factory({
      executablePath: browser.path,
      profileDir: profile.path,
      platform,
      env,
      home: options.home,
      muteAudio,
      allowLocalFixture,
      allowInputClick: allowOfficialPromptClick || options.allowInputClick === true,
      startupTimeoutMs: options.startupTimeoutMs,
      evaluateTimeoutMs,
      spawn: options.spawn,
      fs: options.fs
    });
    session = created;
    sessionName = browser.name;
    connectionState = 'connected';
    await installPlaylistTracker(created);
    if (countReconnect) reconnectCount++;
    return created;
  }

  async function dropSessionLocked() {
    if (session) {
      try { await session.close(); } catch {}
    }
    session = null;
    connectionState = 'disconnected';
  }

  async function navigateToMidLocked(mid, { settle = true } = {}) {
    lastMid = mid;
    lastUrl = playerUrl(mid);
    await session.navigate(lastUrl);
    return waitForMidLocked(mid, { settle });
  }

  async function reconnectInternalLocked({ settle = true } = {}) {
    if (preserveDocument) {
      if (session && session.isAlive()) return session;
      throw new QQWebError('browser-disconnected', '有界面播放器连接已断开');
    }
    const hadSession = Boolean(session);
    await dropSessionLocked();
    await openNewSessionLocked({ countReconnect: hadSession || started });
    if (lastMid) {
      try {
        await navigateToMidLocked(lastMid, { settle });
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') await dropSessionLocked();
        throw error;
      }
    }
    return session;
  }

  async function readSnapshotResilientLocked() {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await readCurrentSnapshot();
      } catch (error) {
        lastError = error;
        if (attempt >= 1) break;
        if (allowPageRecovery && (error.code === 'page-closed' || error.code === 'page-navigating' || error.code === 'evaluation-failed')) {
          if (session && session.isAlive() && typeof session.recoverPage === 'function') {
            try {
              await session.recoverPage();
              if (lastUrl) await session.navigate(lastUrl);
              if (lastMid) await waitForMidLocked(lastMid, { settle: false });
              continue;
            } catch (recoverError) {
              lastError = recoverError;
            }
          }
        }
        if (isTransportError(lastError) || lastError.code === 'page-closed') {
          if (!preserveDocument && autoReconnect && started && lastMid) {
            await reconnectInternalLocked({ settle: false });
            continue;
          }
        }
        throw lastError;
      }
    }
    throw lastError || new QQWebError('browser-disconnected', '专用浏览器连接已断开');
  }

  function requireActionReadyLocked(actionName) {
    if (!enabled) return disabledState({ action: actionName });
    if (!started && !session) {
      return baseState({ action: actionName, code: 'not-started', error: 'QQ 官方网页后台控制未启动' });
    }
    if (!lastMid) {
      return baseState({ action: actionName, code: 'no-track', error: '尚未选择 QQ 音乐歌曲' });
    }
    return null;
  }

  async function startLocked() {
    if (!enabled) return disabledState({ action: 'start' });
    if (session && session.isAlive()) {
      return {
        ok: true,
        started: true,
        connected: true,
        reused: true,
        browser: sessionName,
        diagnostics: diagnosticsLocked()
      };
    }
    const profile = profileCheck();
    if (!profile.ok) return { ok: false, code: profile.code, error: profile.error };
    const browser = resolveRuntimeBrowser();
    if (!browser.path) return { ok: false, code: 'browser-not-found', error: '未找到可用的 Edge 或 Chrome 专用浏览器' };
    try {
      await openNewSessionLocked({ countReconnect: false });
      started = true;
      lastErrorCode = null;
      return {
        ok: true,
        started: true,
        connected: true,
        reused: false,
        browser: browser.name,
        diagnostics: diagnosticsLocked()
      };
    } catch (error) {
      await dropSessionLocked();
      started = false;
      lastErrorCode = error.code || 'browser-start-failed';
      return {
        ok: false,
        code: error.code || 'browser-start-failed',
        error: error.message || '专用浏览器启动失败'
      };
    }
  }

  function queueSelectErrorMessage(code) {
    switch (code) {
      case 'queue-empty':
      case 'queue-required': return '切歌需要公开歌单队列信息，请从公开歌单重新点播';
      case 'song-not-in-queue': return '目标歌曲不在本次官网队列中';
      case 'single-track-page': return '当前官网页面是单曲模式，无法在不刷新页面的情况下切歌';
      case 'player-not-ready': return '官网播放器尚未加载完成';
      case 'storage-unavailable':
      case 'storage-write-failed': return '官网页面没有接受队列切换，未刷新页面，请重试或重新启动播放器';
      case 'ambiguous-media': return '页面中存在多个媒体播放器，无法安全切换';
      case 'document-reloaded': return '切换歌曲时页面发生刷新，未保留原播放环境';
      case 'document-changed': return '页面文档发生变化，操作已取消';
      default: return '官网播放器没有切换到指定歌曲';
    }
  }

  async function readPreserveBaseSnapshotLocked({ timeoutMs = navigationTimeoutMs, previousDocument } = {}) {
    const deadline = now() + timeoutMs;
    let lastError = null;
    while (now() < deadline) {
      try {
        const snap = await readSnapshotRaw();
        if (snap && snap.__wrongPage) {
          throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
        }
        if (snap && snap.pageReady && snap.controls && snap.controls.play && snap.controls.next && snap.controls.prev &&
          (!previousDocument || (snap.documentId && snap.documentId !== previousDocument))) return snap;
      } catch (error) {
        lastError = error;
        if (error.code === 'wrong-page' || isTransportError(error) || error.code === 'page-closed') throw error;
      }
      await sleep(Math.max(1, pollMs));
    }
    if (lastError && (isTransportError(lastError) || lastError.code === 'page-closed')) throw lastError;
    throw new QQWebError('page-not-ready', '官网播放器尚未加载完成');
  }

  async function selectPreserveDocumentLocked(mid, context = {}) {
    if (!session || !session.isAlive()) {
      return baseState({
        action: 'select',
        ok: false,
        running: false,
        code: 'browser-disconnected',
        error: '有界面播放器连接已断开'
      });
    }
    let beforeSnap;
    try {
      beforeSnap = await readPreserveBaseSnapshotLocked();
    } catch (error) {
      return baseState({
        action: 'select',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '官网播放器尚未加载完成'
      });
    }
    const beforeDoc = beforeSnap.documentId || null;
    const beforeTarget = currentTargetId();
    let queue = context && Array.isArray(context.queue) ? context.queue : null;
    const startingEmpty = options.bootstrapEmptyQueue === true && !beforeSnap.mid && !beforeSnap.title;
    const officialClickContext = Boolean(
      allowOfficialPromptClick &&
      context && context.officialPromptClick === true &&
      session && typeof session.activateOfficialPrompt === 'function'
    );
    if (beforeSnap.loggedIn === false || (beforeSnap.flags && beforeSnap.flags.loginRequired)) {
      const state = normalizeState(beforeSnap, { action: 'select', selected: false });
      return { ...state, ok: false, selected: false, action: 'select' };
    }
    const beforeState = normalizeState(beforeSnap, { action: 'select', selected: false });
    let firstPlayActionable = false;
    let activationBackupTaken = false;
    if (!beforeState.playing && hasExistingTrack(beforeSnap) && firstPlayBlocked(beforeSnap)) {
      // 真实验证：已有旧曲时首次手势可能仍播放旧曲（具体内部机制未完全隔离）；手势前绝不改写队列冒充已选新曲。
      // Chrome 专用 QQ 窗口在主人明确授权后，仅在官网自动播放提示实际出现且可准确命中时，
      // 允许一次浏览器级点击官方“开始播放”按钮；队列顺序先调整为所选曲目并备份原队列，失败则恢复。
      const blockedState = {
        ...beforeState,
        ok: false,
        action: 'select',
        selected: false,
        expectedMid: mid,
        code: 'needs-user-gesture',
        error: FIRST_PLAY_SELECTION_ERROR,
        status: 'Blocked'
      };
      if (!officialClickContext) return blockedState;
      if (!queue || !queue.length || !queue.some((song) => song && song.mid === mid)) return blockedState;
      let promptProbe;
      try {
        promptProbe = await probeOfficialPromptLocked();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        promptProbe = { ok: false, code: error.code || 'evaluation-failed' };
      }
      const beforeQueueMid = promptProbe && promptProbe.queueCurrentMid !== undefined
        ? promptProbe.queueCurrentMid
        : (promptProbe && promptProbe.queueFirstMid);
      if (!promptProbe || promptProbe.ok !== true || (beforeQueueMid && beforeQueueMid !== beforeSnap.mid)) return blockedState;
      let backup;
      try {
        backup = await session.evaluate(backupActivationQueueExpression(origin), {
          awaitPromise: false,
          timeout: evaluateTimeoutMs
        });
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        backup = { ok: false, code: error.code || 'storage-unavailable' };
      }
      if (!backup || backup.ok !== true) return blockedState;
      activationBackupTaken = true;
      firstPlayActionable = true;
    }
    if (beforeSnap.mid === mid) {
      // 当前曲目已经是目标且官网首次播放提示仍在时，直接由提示按钮激活当前目标；
      // 此时再改写官网队列会触发官网页面抢先自动播放，既绕过提示点击也可能造成点击前出声。
      // 其余场景（包括当前曲正在播放或浏览器已经激活）点歌单都必须整队替换为新歌单。
      const sameTargetPrompt = firstPlayActionable === true;
      const needQueueSync = !sameTargetPrompt && Boolean(queue && queue.length);
      if (!needQueueSync) {
        lastMid = mid;
        lastUrl = basePlayerUrl();
        lastErrorCode = null;
        return normalizeState(beforeSnap, {
          action: 'select',
          selected: true,
          expectedMid: mid,
          documentKept: Boolean(beforeDoc),
          sameTarget: true
        });
      }
    }
    if (beforeSnap.singleTrackMode) {
      if (beforeSnap.mid === mid) {
        lastMid = mid;
        lastUrl = basePlayerUrl();
        lastErrorCode = null;
        return normalizeState(beforeSnap, {
          action: 'select',
          selected: true,
          expectedMid: mid,
          documentKept: Boolean(beforeDoc),
          sameTarget: true
        });
      }
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        known: Boolean(beforeSnap.mid || beforeSnap.title),
        mid: beforeSnap.mid || lastMid || '',
        title: beforeSnap.title || '',
        artist: beforeSnap.artist || '',
        album: beforeSnap.album || '',
        documentId: beforeDoc,
        code: 'single-track-page',
        error: queueSelectErrorMessage('single-track-page')
      });
    }
    if (!queue || !queue.length) {
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        known: Boolean(beforeSnap.mid || beforeSnap.title),
        mid: beforeSnap.mid || lastMid || '',
        documentId: beforeDoc,
        code: 'queue-required',
        error: queueSelectErrorMessage('queue-required')
      });
    }
    if (!queue.some((song) => song && song.mid === mid)) {
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        known: Boolean(beforeSnap.mid || beforeSnap.title),
        mid: beforeSnap.mid || lastMid || '',
        documentId: beforeDoc,
        code: 'song-not-in-queue',
        error: queueSelectErrorMessage('song-not-in-queue')
      });
    }
    if (!(context && context.queueFromAccountPlaylist === true)) {
      try {
        const refreshed = await refreshQueueForAccount(queue);
        if (refreshed.ok) queue = refreshed.queue;
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
    }
    const needsActivationBackup = firstPlayActionable || Boolean(startingEmpty && officialClickContext);
    if (needsActivationBackup && !activationBackupTaken) {
      let backup;
      try {
        backup = await session.evaluate(backupActivationQueueExpression(origin), {
          awaitPromise: false,
          timeout: evaluateTimeoutMs
        });
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        backup = { ok: false, code: error.code || 'storage-unavailable' };
      }
      if (!backup || backup.ok !== true) {
        return baseState({
          action: 'select',
          ok: false,
          running: true,
          known: Boolean(beforeSnap.mid || beforeSnap.title),
          mid: beforeSnap.mid || lastMid || '',
          documentId: beforeDoc,
          code: 'storage-unavailable',
          error: '官网页面无法保存当前播放队列，未改动播放器'
        });
      }
      activationBackupTaken = true;
    }
    let activationQueue = queue;
    let reloadForActivation = false;
    if (firstPlayActionable || (startingEmpty && officialClickContext)) {
      reloadForActivation = true;
      const targetSong = queue.find((song) => song && song.mid === mid);
      if (queue[0] && queue[0].mid !== mid && targetSong) {
        activationQueue = [targetSong, ...queue.filter((song) => song && song.mid !== mid && song !== targetSong)];
      }
    }
    const abandonActivation = async () => {
      if (!activationBackupTaken) return;
      activationBackupTaken = false;
      try { await restoreActivationBackupLocked(); } catch {}
    };
    let response;
    try {
      response = await session.evaluate(selectQueueExpression(origin, activationQueue, mid, context && context.playlistId), {
        awaitPromise: false,
        timeout: queueEvaluateTimeout(activationQueue)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      await abandonActivation();
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        mid: beforeSnap.mid || lastMid || '',
        documentId: beforeDoc,
        code: error.code || 'evaluation-failed',
        error: error.message || '官网队列切换失败'
      });
    }
    if (!response || response.ok === false) {
      await abandonActivation();
      const code = (response && response.code) || 'queue-switch-failed';
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        known: Boolean(beforeSnap.mid || beforeSnap.title),
        mid: beforeSnap.mid || lastMid || '',
        title: beforeSnap.title || '',
        artist: beforeSnap.artist || '',
        album: beforeSnap.album || '',
        documentId: beforeDoc,
        code,
        error: queueSelectErrorMessage(code)
      });
    }
    await resetShuffleCacheLocked();
    if (reloadForActivation) {
      // 官网首播提示一次性点击会沿用当前文档装载时记住的队列索引：只同步 localStorage
      // 虽能更新显示的当前曲，但旧索引仍会在点击“开始播放”时生效（实测旧索引 3 会播成
      // 调序后的第 3 首）。因此先把“目标置首(index 0)”的队列写入官网存储，再重载同一
      // 官网播放器，让新文档从 0 开始，随后外层再执行唯一一次官方提示点击。
      try {
        await session.navigate(basePlayerUrl());
        let loaded = await readPreserveBaseSnapshotLocked({ previousDocument: beforeDoc });
        const readyDeadline = now() + sameDocumentSwitchTimeoutMs;
        while (now() < readyDeadline && (!loaded || !loaded.pageReady || loaded.mid !== mid)) {
          await sleep(Math.max(1, pollMs));
          try {
            const next = await readSnapshotRaw();
            if (next && !next.__wrongPage) loaded = next;
          } catch (error) {
            if (isTransportError(error) || error.code === 'page-closed') throw error;
          }
        }
        if (!loaded || !loaded.pageReady || loaded.mid !== mid) {
          await abandonActivation();
          const state = loaded ? normalizeState(loaded) : baseState();
          return {
            ...state,
            ok: false,
            action: 'select',
            selected: false,
            code: 'track-not-changed',
            error: '官网播放器重新载入后没有定位到指定歌曲'
          };
        }
        beforeSnap = loaded;
      } catch (error) {
        await abandonActivation();
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        return baseState({
          action: 'select',
          ok: false,
          running: Boolean(session && session.isAlive()),
          known: false,
          code: error.code || 'navigation-failed',
          error: error.message || '官网播放器重新载入失败'
        });
      }
    } else if (startingEmpty) {
      // An empty player can lack the active document's storage listener.
      // Initialize from the saved official queue once, before any track plays.
      await sleep(Math.max(1, pollMs));
      const loaded = await safeReadSnapshotDirect();
      if (loaded && !loaded.mid && !loaded.title && loaded.documentId === beforeDoc) {
        await session.navigate(basePlayerUrl());
        beforeSnap = await readPreserveBaseSnapshotLocked({ previousDocument: beforeDoc });
      }
    }
    const expectedDoc = beforeSnap.documentId || beforeDoc;
    const deadline = now() + sameDocumentSwitchTimeoutMs;
    let changed = null;
    let docChanged = false;
    while (now() < deadline) {
      await sleep(Math.max(1, pollMs));
      let snap;
      try {
        snap = await readSnapshotRaw();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        continue;
      }
      if (!snap || snap.__wrongPage) continue;
      if (expectedDoc && typeof snap.documentId === 'string' && snap.documentId && snap.documentId !== expectedDoc) {
        docChanged = true;
        break;
      }
      if (snap.pageReady && snap.mid === mid) {
        changed = snap;
        break;
      }
    }
    if (docChanged) {
      await abandonActivation();
      const after = await safeReadSnapshotDirect();
      const afterDoc = after && after.documentId ? after.documentId : null;
      return baseState({
        action: 'select',
        ok: false,
        running: Boolean(session && session.isAlive()),
        known: Boolean(after && (after.mid || after.title)),
        mid: (after && after.mid) || '',
        title: (after && after.title) || '',
        artist: (after && after.artist) || '',
        album: (after && after.album) || '',
        documentId: afterDoc,
        code: 'document-reloaded',
        error: queueSelectErrorMessage('document-reloaded')
      });
    }
    if (!changed) {
      await abandonActivation();
      const after = await safeReadSnapshotDirect();
      const state = after ? normalizeState(after) : baseState();
      return {
        ...state,
        ok: false,
        action: 'select',
        selected: false,
        code: state.code || 'track-not-changed',
        error: state.error || queueSelectErrorMessage('track-not-changed')
      };
    }
    // 等页面读取到目标歌曲的媒体/提示，或者达到等待上限；不刷新页面。
    // 普通选曲只需官网队列已切到目标曲，随后立即由受控 play 确认播放进度，
    // 不再空等整个 settle 窗口（现代官网用 QMA Web Audio，页面根本没有 <audio> 节点）。
    // 只有首次播放激活路径需要短暂等待官网自动播放提示/自动续播出现。
    let latest = changed;
    const activationSettle = reloadForActivation || Boolean(startingEmpty && officialClickContext);
    if (activationSettle) {
      const settleDeadline = now() + settleMs;
      while (now() < settleDeadline) {
        const mediaCount = Array.isArray(latest.media) ? latest.media.length : 0;
        const flags = latest.flags || {};
        if (mediaCount > 0 || flags.loginRequired || flags.autoplayBlocked || flags.restricted || flags.playbackError) break;
        if (latest.pageReady && latest.mid === mid && snapPlaybackActive(latest)) break;
        await sleep(Math.max(1, pollMs));
        try {
          const snap = await readSnapshotRaw();
          if (snap && !snap.__wrongPage && snap.pageReady) {
            if (expectedDoc && snap.documentId && snap.documentId !== expectedDoc) {
              await abandonActivation();
              return baseState({
                action: 'select',
                ok: false,
                running: true,
                known: true,
                mid: snap.mid || '',
                documentId: snap.documentId || null,
                code: 'document-reloaded',
                error: queueSelectErrorMessage('document-reloaded')
              });
            }
            latest = snap;
            if (snap.mid === mid && snapPlaybackActive(snap)) break;
          }
        } catch (error) {
          if (isTransportError(error) || error.code === 'page-closed') throw error;
        }
      }
    }
    if (latest.mid !== mid) {
      await abandonActivation();
      return baseState({
        action: 'select',
        ok: false,
        running: Boolean(session && session.isAlive()),
        known: Boolean(latest.mid || latest.title),
        mid: latest.mid || '',
        documentId: latest.documentId || beforeDoc,
        code: 'track-mismatch',
        error: '官网播放器没有定位到指定歌曲'
      });
    }
    const afterTarget = currentTargetId();
    if (beforeTarget && afterTarget && afterTarget !== beforeTarget) {
      await abandonActivation();
      return baseState({
        action: 'select',
        ok: false,
        running: true,
        known: true,
        mid: latest.mid || '',
        documentId: latest.documentId || beforeDoc,
        code: 'target-changed',
        error: '播放器页面目标发生变化，已取消操作'
      });
    }
    lastMid = mid;
    lastUrl = basePlayerUrl();
    lastErrorCode = null;
    return normalizeState(latest, {
      action: 'select',
      selected: true,
      expectedMid: mid,
      documentKept: Boolean(beforeDoc && latest.documentId && latest.documentId === beforeDoc),
      sameTarget: true,
      queueIndex: Number.isInteger(response.index) ? response.index : null
    });
  }

  async function selectLocked(mid, context = {}) {
    if (!enabled) return disabledState({ action: 'select' });
    if (!isValidMid(mid)) {
      return baseState({ action: 'select', code: 'invalid-mid', error: '歌曲编号不正确' });
    }
    if (preserveDocument) return selectPreserveDocumentLocked(mid, context);
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!session || !session.isAlive()) {
          if (session) await dropSessionLocked();
          lastMid = mid;
          lastUrl = playerUrl(mid);
          await openNewSessionLocked({ countReconnect: started });
          started = true;
        }
        const snap = await navigateToMidLocked(mid, { settle: true });
        lastErrorCode = null;
        return normalizeState(snap, { action: 'select', selected: true, expectedMid: mid });
      } catch (error) {
        lastError = error;
        const retryable = autoReconnect && attempt === 0 &&
          (isTransportError(error) || error.code === 'page-closed' || error.code === 'page-navigating');
        if (retryable) {
          await dropSessionLocked();
          continue;
        }
        break;
      }
    }
    if (session) started = true;
    if (lastError && (isTransportError(lastError) || lastError.code === 'page-closed')) {
      await dropSessionLocked();
      started = false;
    }
    if (session && session.isAlive()) started = true;
    lastErrorCode = lastError ? lastError.code || 'select-failed' : 'select-failed';
    return baseState({
      ok: false,
      running: Boolean(session && session.isAlive()),
      known: false,
      mid: lastMid || '',
      action: 'select',
      code: lastError && lastError.code ? lastError.code : 'select-failed',
      error: (lastError && lastError.message) || '未能定位到指定歌曲'
    });
  }

  async function statusLocked() {
    if (!enabled) return disabledState({ action: 'status' });
    if (!started && !session) {
      return baseState({ action: 'status', code: 'not-started', error: 'QQ 官方网页后台控制未启动' });
    }
    if (!lastMid) {
      if (preserveDocument) {
        if (!session || !session.isAlive()) {
          return baseState({
            action: 'status',
            ok: false,
            running: false,
            code: 'browser-disconnected',
            error: '有界面播放器连接已断开'
          });
        }
        try {
          const snap = await readSnapshotResilientLocked();
          if (snap.__wrongPage) throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
          if (!snap.pageReady) throw new QQWebError('page-not-ready', '官网播放器尚未加载完成');
          if (isValidMid(snap.mid)) {
            try { await repairOfficialPlaylistQueueLocked(snap); } catch {}
            lastMid = snap.mid;
            lastUrl = basePlayerUrl();
            lastErrorCode = null;
            return normalizeState(snap, { action: 'status' });
          }
          const idleState = normalizeState(snap, { action: 'status' });
          if (idleState.loginRequired || idleState.loggedIn === false) {
            return { ...idleState, ok: false, running: true, known: false, mid: '', code: 'login-required', error: idleState.error || '请先在电脑专用 QQ 音乐窗口登录' };
          }
          return {
            ...idleState,
            ok: true,
            running: true,
            known: false,
            mid: '',
            seekable: false,
            transport: false,
            code: 'no-track',
            error: null
          };
        } catch (error) {
          return baseState({
            action: 'status',
            ok: false,
            running: Boolean(session && session.isAlive()),
            code: error.code || 'status-failed',
            error: error.message || '读取官网播放器状态失败'
          });
        }
      }
      return baseState({
        action: 'status',
        ok: Boolean(session && session.isAlive()),
        running: Boolean(session && session.isAlive()),
        code: 'no-track',
        error: '尚未选择 QQ 音乐歌曲'
      });
    }
    try {
      if (!session || !session.isAlive()) {
        if (!autoReconnect) throw new QQWebError('browser-disconnected', '专用浏览器连接已断开');
        await reconnectInternalLocked({ settle: true });
      }
      const snap = await readSnapshotResilientLocked();
      if (snap.__wrongPage) throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
      if (!snap.pageReady) throw new QQWebError('page-not-ready', '官网播放器尚未加载完成');
      if (isValidMid(snap.mid)) {
        try { await repairOfficialPlaylistQueueLocked(snap); } catch {}
      }
      lastErrorCode = null;
      return normalizeState(snap, { action: 'status' });
    } catch (error) {
      if (isTransportError(error) || error.code === 'browser-disconnected' || error.code === 'page-closed') {
        await dropSessionLocked();
      }
      lastErrorCode = error.code || 'status-failed';
      return baseState({
        action: 'status',
        ok: false,
        running: Boolean(session && session.isAlive()),
        known: false,
        mid: lastMid || '',
        code: error.code || 'status-failed',
        error: error.message || '读取官网播放器状态失败'
      });
    }
  }

  async function waitForProgressLocked(timeoutMs = playVerifyTimeoutMs) {
    const deadline = now() + timeoutMs;
    let firstPos = null;
    let firstAt = 0;
    let latestState = null;
    let latestSnap = null;
    while (now() < deadline) {
      let snap;
      try {
        snap = await readCurrentSnapshot();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        await sleep(Math.max(1, pollMs));
        continue;
      }
      latestSnap = snap;
      latestState = normalizeState(snap);
      if (snap.flags.loginRequired || snap.flags.restricted || snap.flags.playbackError ||
        (snap.flags.autoplayBlocked && snap.userActivated !== true)) {
        return { ok: false, code: latestState.code || 'playback-not-verified', state: latestState };
      }
      const mediaCount = snapMediaCount(snap);
      if (mediaCount > 1) {
        return { ok: false, code: 'ambiguous-media', state: latestState };
      }
      const single = mediaCount === 1 ? snap.media[0] : null;
      const usingOfficialUi = mediaCount === 0 && snapOfficialUi(snap);
      const active = usingOfficialUi
        ? snapPlayActive(snap)
        : Boolean(single && !single.paused && !single.ended && single.errorCode == null);
      if (active) {
        const position = usingOfficialUi ? snapTimelinePosition(snap) : single.currentTime;
        if (firstPos === null) {
          firstPos = position;
          firstAt = now();
        } else if (now() - firstAt >= progressSampleMs && position >= firstPos + minProgress) {
          return { ok: true, state: latestState, delta: round3(position - firstPos) };
        }
      } else if (firstPos !== null) {
        firstPos = null;
        firstAt = 0;
      }
      await sleep(Math.max(1, pollMs));
    }
    const fallback = latestSnap ? normalizeState(latestSnap) : latestState;
    return {
      ok: false,
      code: fallback && fallback.code ? fallback.code : 'playback-not-verified',
      state: fallback
    };
  }

  async function waitForConditionLocked(predicate, timeoutMs) {
    const deadline = now() + timeoutMs;
    let latest = null;
    while (now() < deadline) {
      let snap;
      try {
        snap = await readCurrentSnapshot();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        await sleep(Math.max(1, pollMs));
        continue;
      }
      latest = snap;
      if (predicate(snap)) return snap;
      await sleep(Math.max(1, pollMs));
    }
    return latest && predicate(latest) ? latest : null;
  }

  async function actionPauseLocked() {
    const beforeSnap = await readSnapshotResilientLocked();
    const beforeState = normalizeState(beforeSnap);
    if (beforeState.loginRequired || beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: 'pause' };
    }
    if (beforeSnap.media.length > 1) {
      return { ...beforeState, ok: false, action: 'pause', code: 'ambiguous-media', error: '页面中存在多个媒体播放器，无法安全控制' };
    }
    if (beforeSnap.media.length === 0) {
      if (!snapOfficialUi(beforeSnap) || !beforeSnap.controls || !beforeSnap.controls.play) {
        return { ...beforeState, ok: false, action: 'pause', code: 'control-missing', error: '官网页面没有可用的暂停控件' };
      }
      if (!beforeState.playing) {
        if (beforeState.code) return { ...beforeState, ok: false, action: 'pause' };
        return { ...beforeState, ok: false, action: 'pause', code: 'not-playing', error: '当前没有正在播放的媒体' };
      }
      const response = await runPageAction('/* op:pause */', pagePause);
      if (!response || response.ok === false) {
        const afterSnap = await safeReadSnapshotDirect();
        const state = afterSnap ? normalizeState(afterSnap) : beforeState;
        const code = (response && response.code) || 'pause-not-verified';
        return {
          ...state,
          ok: false,
          action: 'pause',
          code,
          error: code === 'not-playing' ? '当前没有正在播放的媒体' : (state.error || '未能确认暂停')
        };
      }
      const pausedSnap = await waitForConditionLocked(
        (snap) => snap.pageReady && snapMediaCount(snap) === 0 && snapOfficialUi(snap) && !snapPlayActive(snap),
        Math.min(playVerifyTimeoutMs, 2500)
      );
      if (!pausedSnap) {
        const afterSnap = await safeReadSnapshotDirect();
        const state = afterSnap ? normalizeState(afterSnap) : beforeState;
        return { ...state, ok: false, action: 'pause', code: 'pause-not-verified', error: '未能确认暂停' };
      }
      if (pauseObserveMs > 0) await sleep(pauseObserveMs);
      const afterSnap = await readCurrentSnapshot();
      const afterState = normalizeState(afterSnap);
      const beforePos = snapTimelinePosition(pausedSnap);
      const afterPos = snapTimelinePosition(afterSnap);
      const tolerance = Math.max(0.2, Math.min(0.35, snapDurationSeconds(afterSnap) * 0.001));
      if (snapPlayActive(afterSnap) || Math.abs(afterPos - beforePos) > tolerance) {
        return { ...afterState, ok: false, action: 'pause', code: 'pause-not-verified', error: '暂停后进度仍在变化' };
      }
      return pauseSuccessState(afterState, false);
    }
    const response = await runPageAction('/* op:pause */', pagePause);
    if (!response || response.ok === false) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap) : beforeState;
      const code = (response && response.code) || 'not-playing';
      return {
        ...state,
        ok: false,
        action: 'pause',
        code,
        error: code === 'not-playing' ? '当前没有正在播放的媒体' : (state.error || '暂停失败')
      };
    }
    const pausedSnap = await waitForConditionLocked(
      (snap) => snap.media.length === 1 && snap.media[0].paused,
      Math.min(playVerifyTimeoutMs, 2500)
    );
    if (!pausedSnap) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap) : beforeState;
      return { ...state, ok: false, action: 'pause', code: 'pause-not-verified', error: '未能确认暂停' };
    }
    if (pauseObserveMs > 0) await sleep(pauseObserveMs);
    const afterSnap = await readCurrentSnapshot();
    const afterState = normalizeState(afterSnap);
    const single = afterSnap.media.length === 1 ? afterSnap.media[0] : null;
    if (!single || !single.paused || Math.abs(single.currentTime - pausedSnap.media[0].currentTime) > 0.15) {
      return { ...afterState, ok: false, action: 'pause', code: 'pause-not-verified', error: '暂停后进度仍在变化' };
    }
    return pauseSuccessState(afterState, beforeState.playing === false);
  }

  function pauseSuccessState(state, already) {
    const result = { ...state, ok: true, action: 'pause', verified: true, already: Boolean(already) };
    if (result.code === 'needs-user-gesture') {
      result.code = null;
      result.error = null;
      if (result.status === 'Blocked') result.status = 'Paused';
    }
    return result;
  }

  async function actionOfficialPromptClickLocked(beforeSnap, context = {}) {
    const expectedMid = context.expectedMid;
    const beforeState = normalizeState(beforeSnap);
    const beforeTarget = currentTargetId();
    const beforeDoc = beforeSnap.documentId || null;
    if (!session || !session.isAlive() || typeof session.activateOfficialPrompt !== 'function') {
      return {
        ...beforeState,
        ok: false,
        action: 'play',
        code: 'needs-user-gesture',
        error: FIRST_PLAY_SELECTION_ERROR
      };
    }
    if (beforeSnap.mid !== expectedMid) {
      return {
        ...beforeState,
        ok: false,
        action: 'play',
        code: 'needs-user-gesture',
        error: '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲'
      };
    }
    let clickAttempted = false;
    const finishFailure = async (code, error, snap) => {
      let latest = snap || null;
      // 官方提示点击后的播放可能是异步启动的（实测点击返回后约 0.2 秒才开始，
      // 且先显示成另一首曲目）；失败后不能只拍一次暂停就走，否则错误曲目会在
      // 接口已返回失败后继续出声。这里继续观察一小段窗口，一出现播放立即压回暂停。
      const postClickWindowMs = clickAttempted ? 1000 : Math.min(Math.max(playVerifyTimeoutMs, 200), 1500);
      if ((latest && snapPlaybackActive(latest)) || clickAttempted) {
        const stopPollMs = Math.max(25, pollMs);
        const quietDeadline = now() + postClickWindowMs;
        let lastPauseAt = 0;
        let quietSince = 0;
        let pausedAny = false;
        while (now() < quietDeadline) {
          let sampled = null;
          try {
            sampled = await readSnapshotRaw();
          } catch (readError) {
            if (isTransportError(readError) || readError.code === 'page-closed') throw readError;
          }
          if (sampled && !sampled.__wrongPage) latest = sampled;
          if (latest && snapPlaybackActive(latest)) {
            quietSince = 0;
            if (now() - lastPauseAt >= Math.max(120, stopPollMs)) {
              try { await runPageAction('/* op:pause */', pagePause); pausedAny = true; } catch (pauseError) {
                if (isTransportError(pauseError) || pauseError.code === 'page-closed') throw pauseError;
              }
              lastPauseAt = now();
            }
          } else if (pausedAny) {
            if (!quietSince) quietSince = now();
            if (now() - quietSince >= Math.max(200, stopPollMs * 2)) break;
          } else if (!clickAttempted && latest) {
            break;
          }
          await sleep(stopPollMs);
        }
        if (latest && snapPlaybackActive(latest)) {
          try { await runPageAction('/* op:pause */', pagePause); } catch (pauseError) {
            if (isTransportError(pauseError) || pauseError.code === 'page-closed') throw pauseError;
          }
          await sleep(stopPollMs);
          try {
            const finalSnap = await readSnapshotRaw();
            if (finalSnap && !finalSnap.__wrongPage) latest = finalSnap;
          } catch (readError) {
            if (isTransportError(readError) || readError.code === 'page-closed') throw readError;
          }
        }
      }
      let restored = false;
      if (!latest || latest.userActivated !== true) {
        try {
          const restoredResult = await restoreActivationBackupLocked();
          restored = Boolean(restoredResult && restoredResult.ok);
        } catch (restoreError) {
          if (isTransportError(restoreError) || restoreError.code === 'page-closed') throw restoreError;
        }
        if (restored) {
          await sleep(Math.max(1, pollMs));
          try {
            const afterRestore = await readCurrentSnapshot();
            if (afterRestore) latest = afterRestore;
            if (latest && snapPlaybackActive(latest)) {
              try { await runPageAction('/* op:pause */', pagePause); } catch (pauseError) {
                if (isTransportError(pauseError) || pauseError.code === 'page-closed') throw pauseError;
              }
            }
          } catch (readError) {
            if (isTransportError(readError) || readError.code === 'page-closed') throw readError;
          }
        }
      }
      const state = latest ? normalizeState(latest) : beforeState;
      return {
        ...state,
        ok: false,
        action: 'play',
        verified: false,
        selected: false,
        restored,
        officialPromptClick: true,
        code,
        error
      };
    };
    const promptProbe = await probeOfficialPromptLocked();
    if (!promptProbe || promptProbe.ok !== true) {
      return await finishFailure(
        'needs-user-gesture',
        '官网自动播放提示没有准确出现，未执行点击；请先在电脑专用 QQ 音乐窗口点一次播放，或稍后重试',
        await safeReadSnapshotDirect()
      );
    }
    const queueTargetMid = promptProbe.queueCurrentMid || promptProbe.queueFirstMid;
    if (queueTargetMid !== expectedMid) {
      return await finishFailure(
        'needs-user-gesture',
        '官网队列当前曲目与所选歌曲不一致，未执行点击；请重新选择歌曲',
        await safeReadSnapshotDirect()
      );
    }
    if (beforeTarget && currentTargetId() && currentTargetId() !== beforeTarget) {
      return await finishFailure('target-changed', '播放器页面目标发生变化，已取消操作', await safeReadSnapshotDirect());
    }
    const pointX = Number(promptProbe.x);
    const pointY = Number(promptProbe.y);
    if (!Number.isFinite(pointX) || !Number.isFinite(pointY)) {
      return await finishFailure(
        'needs-user-gesture',
        '官网自动播放提示按钮位置无效，未执行点击；请先在电脑专用 QQ 音乐窗口点一次播放',
        await safeReadSnapshotDirect()
      );
    }
    let clicked;
    try {
      clicked = await session.activateOfficialPrompt(activateOfficialPromptExpression(origin), {
        awaitPromise: false,
        timeout: Math.min(evaluateTimeoutMs, 5000)
      });
    } catch (clickError) {
      if (isTransportError(clickError) || clickError.code === 'page-closed') throw clickError;
      clicked = { ok: false, code: clickError.code || 'click-failed' };
    }
    clickAttempted = Boolean(clicked && clicked.ok !== false);
    if (!clicked || clicked.ok === false) {
      return await finishFailure(
        'needs-user-gesture',
        '官网开始播放按钮点击未送达，所选歌曲未开始；请稍后重试或先在电脑专用 QQ 音乐窗口点一次播放',
        await safeReadSnapshotDirect()
      );
    }
    const deadline = now() + Math.max(playVerifyTimeoutMs, progressSampleMs + pollMs + 50);
    let firstPos = null;
    let firstAt = 0;
    let latestSnap = null;
    let latestState = beforeState;
    while (now() < deadline) {
      let snap;
      try {
        snap = await readCurrentSnapshot();
      } catch (readError) {
        if (isTransportError(readError) || readError.code === 'page-closed') throw readError;
        await sleep(Math.max(1, pollMs));
        continue;
      }
      if (!snap || snap.__wrongPage) {
        await sleep(Math.max(1, pollMs));
        continue;
      }
      if (beforeTarget && currentTargetId() && currentTargetId() !== beforeTarget) {
        return await finishFailure('target-changed', '播放器页面目标发生变化，已取消操作', snap);
      }
      if (beforeDoc && snap.documentId && snap.documentId !== beforeDoc) {
        return await finishFailure('document-changed', '首次播放时页面文档发生变化，操作已取消', snap);
      }
      latestSnap = snap;
      latestState = normalizeState(snap);
      if (snap.flags.loginRequired) {
        return await finishFailure('login-required', '请先在电脑专用 QQ 音乐窗口登录；登录完成后会自动识别，手机无需重复登录', snap);
      }
      if (snap.flags.restricted || snap.flags.playbackError) {
        return await finishFailure(latestState.code || 'playback-failed', latestState.error || '官网播放器提示无法播放', snap);
      }
      if (snap.mid && snap.mid !== expectedMid) {
        return await finishFailure(
          'first-play-track-mismatch',
          '首次播放启动的曲目不是所选歌曲，已停止并取消播放',
          snap
        );
      }
      const active = snapPlaybackActive(snap);
      if (active && snap.userActivated === true && snap.mid === expectedMid) {
        const position = snapTimelinePosition(snap);
        if (firstPos === null) {
          firstPos = position;
          firstAt = now();
        } else if (now() - firstAt >= progressSampleMs && position >= firstPos + minProgress) {
          let verifiedSnap = snap;
          let verifiedState = latestState;
          let queueRestored = null;
          let originalQueue = Array.isArray(context.originalQueue) ? context.originalQueue : null;
          if (originalQueue && originalQueue.length && context.queueFromAccountPlaylist !== true) {
            try {
              const refreshed = await refreshQueueForAccount(originalQueue);
              if (refreshed.ok) originalQueue = refreshed.queue;
            } catch (error) {
              if (isTransportError(error) || error.code === 'page-closed') throw error;
            }
          }
          // 首播提示激活前可能为避免点击前自动播放而没有预写队列；激活成功后必须把点歌单的完整队列写回，
          // 即使目标曲本来就在歌单首位也要替换当前旧队列。
          if (originalQueue && originalQueue.length) {
            let restoreResponse = null;
            try {
              restoreResponse = await session.evaluate(selectQueueExpression(origin, originalQueue, expectedMid), {
                awaitPromise: false,
                timeout: queueEvaluateTimeout(originalQueue)
              });
            } catch (restoreError) {
              if (isTransportError(restoreError) || restoreError.code === 'page-closed') throw restoreError;
            }
            queueRestored = Boolean(restoreResponse && restoreResponse.ok !== false);
            if (queueRestored) await resetShuffleCacheLocked();
            await sleep(Math.max(1, pollMs));
            let afterRestore = null;
            try { afterRestore = await readCurrentSnapshot(); } catch (restoreReadError) {
              if (isTransportError(restoreReadError) || restoreReadError.code === 'page-closed') throw restoreReadError;
            }
            if (afterRestore && (afterRestore.mid !== expectedMid || !snapPlaybackActive(afterRestore))) {
              return await finishFailure(
                'playback-stopped',
                '恢复播放队列后未能确认目标歌曲继续播放，已取消',
                afterRestore
              );
            }
            if (afterRestore) {
              verifiedSnap = afterRestore;
              verifiedState = normalizeState(afterRestore);
            }
          }
          await clearActivationBackupLocked();
          return {
            ...verifiedState,
            ok: true,
            action: 'play',
            verified: true,
            already: false,
            positionDelta: round3(position - firstPos),
            officialPromptClick: true,
            ...(queueRestored === null ? {} : { queueRestored })
          };
        }
      } else {
        firstPos = null;
        firstAt = 0;
      }
      await sleep(Math.max(1, pollMs));
    }
    if (latestSnap && latestSnap.userActivated !== true) {
      return await finishFailure(
        'needs-user-gesture',
        '点击官网开始播放后浏览器仍未放行自动播放；请先在电脑专用 QQ 音乐窗口点一次播放',
        latestSnap
      );
    }
    return await finishFailure(
      (latestState && latestState.code) || 'playback-not-verified',
      (latestState && latestState.error) || '点击官方开始播放后未观察到连续进度',
      latestSnap || beforeSnap
    );
  }

  function canAutoClickOfficialPrompt() {
    return Boolean(
      enabled && allowOfficialPromptClick && session && session.isAlive() &&
      typeof session.activateOfficialPrompt === 'function'
    );
  }

  async function resetShuffleCacheLocked() {
    if (!session || !session.isAlive()) return false;
    try {
      const response = await session.evaluate(resetShuffleExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
      return Boolean(response && response.ok === true);
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return false;
    }
  }

  async function repairStaleShuffleCacheLocked() {
    if (!session || !session.isAlive()) return false;
    try {
      const response = await session.evaluate(repairStaleShuffleExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
      return Boolean(response && response.ok === true && response.reset === true);
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return false;
    }
  }

  async function clearActivationBackupLocked() {
    if (!session || !session.isAlive()) return;
    try {
      await session.evaluate(
        guardExpression(origin, '/* op:clear-activation-queue */',
          '(() => { try { sessionStorage.removeItem("__lmrQQActivationQueueBackup"); return { ok: true }; } catch { return { ok: false }; } })()'),
        { awaitPromise: false, timeout: evaluateTimeoutMs }
      );
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
  }

  async function readStoredQueueLocked() {
    if (!session || !session.isAlive()) return null;
    try {
      const stored = await session.evaluate(storedQueueExpression(origin), {
        awaitPromise: false,
        timeout: Math.max(evaluateTimeoutMs, 30000)
      });
      if (stored && stored.ok === true && Array.isArray(stored.queue) && stored.queue.length) {
        const queue = stored.queue.filter(song => song && isValidMid(String(song.mid || song.songmid || '').trim()));
        if (queue.length) return { queue, index: Number.isInteger(stored.index) ? stored.index : 0 };
      }
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    return null;
  }

  function stepTargetFromStoredQueue(beforeSnap, queueInfo, direction) {
    if (!queueInfo || !Array.isArray(queueInfo.queue) || queueInfo.queue.length < 2) return null;
    const queue = queueInfo.queue;
    let currentIndex = queue.findIndex(song =>
      String(song && (song.mid || song.songmid) || '').trim() === beforeSnap.mid);
    if (currentIndex < 0 && Number.isInteger(queueInfo.index) && queue[queueInfo.index]) {
      const storedMid = String(queue[queueInfo.index].mid || queue[queueInfo.index].songmid || '').trim();
      if (storedMid === beforeSnap.mid) currentIndex = queueInfo.index;
    }
    if (currentIndex < 0) return null;
    const index = direction === 'next'
      ? (currentIndex + 1) % queue.length
      : (currentIndex - 1 + queue.length) % queue.length;
    const mid = String(queue[index] && (queue[index].mid || queue[index].songmid) || '').trim();
    return isValidMid(mid) ? { index, mid } : null;
  }

  async function restoreActivationQueueAfterSuccessLocked(originalQueue, expectedMid, skipRefresh = false) {
    if (!Array.isArray(originalQueue) || !originalQueue.length) return { restored: null, snapshot: null };
    let queue = originalQueue;
    if (!skipRefresh) {
      try {
        const refreshed = await refreshQueueForAccount(queue);
        if (refreshed.ok) queue = refreshed.queue;
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
    }
    let response = null;
    try {
      response = await session.evaluate(selectQueueExpression(origin, queue, expectedMid), {
        awaitPromise: false,
        timeout: queueEvaluateTimeout(queue)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    if (response && response.ok !== false) await resetShuffleCacheLocked();
    await sleep(Math.max(1, pollMs));
    let afterSnap = null;
    try {
      afterSnap = await readCurrentSnapshot();
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    return { restored: Boolean(response && response.ok !== false), snapshot: afterSnap };
  }

  // 首次播放自动激活：官网出现官方“开始播放”提示时，只受控点击该提示按钮一次。
  // 目标曲不是当前曲或提示指向目标不一致时，先把目标置首并重载同一个官网播放器
  // （沿用 select 已验证的做法），点击激活后恢复原队列顺序并保持目标曲为当前曲。
  async function activateFirstPlayTargetLocked(targetMid, options = {}) {
    const action = options.action || 'play';
    const mid = String(targetMid || '');
    if (!isValidMid(mid)) {
      return baseState({ ok: false, action, code: 'no-track', error: '尚未选择 QQ 音乐歌曲' });
    }
    if (!canAutoClickOfficialPrompt()) {
      return baseState({ ok: false, action, code: 'needs-user-gesture', error: '首次播放被浏览器拦截，未执行自动点击' });
    }
    let beforeSnap;
    try {
      beforeSnap = await readSnapshotResilientLocked();
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return baseState({
        ok: false, action, running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready', error: error.message || '官网播放器尚未加载完成'
      });
    }
    if (!beforeSnap || beforeSnap.__wrongPage) {
      return baseState({ ok: false, action, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    }
    const beforeState = normalizeState(beforeSnap, { action });
    if (beforeState.loginRequired || beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action };
    }
    let stored = Array.isArray(options.queue) && options.queue.length
      ? { queue: options.queue, index: Number.isInteger(options.queueIndex) ? options.queueIndex : 0 }
      : await readStoredQueueLocked();

    // 当前页已经是目标曲且官网提示的队列目标也指向它：不重载、不改队列，只点击那一次。
    if (beforeSnap.mid === mid && beforeSnap.userActivated !== true) {
      let prompt = null;
      try {
        prompt = await probeOfficialPromptLocked();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        prompt = null;
      }
      const promptTarget = prompt && prompt.ok === true ? String(prompt.queueCurrentMid || prompt.queueFirstMid || '') : '';
      if (prompt && prompt.ok === true && promptTarget === mid) {
        lastMid = mid;
        lastUrl = basePlayerUrl();
        const direct = await actionOfficialPromptClickLocked(beforeSnap, {
          expectedMid: mid,
          ...(options.queueFromAccountPlaylist === true ? { queueFromAccountPlaylist: true } : {}),
          ...(options.restoreQueue === true && stored && stored.queue.some(song => String(song.mid || song.songmid || '').trim() === mid)
            ? { originalQueue: stored.queue } : {})
        });
        if (direct.ok) await clearActivationBackupLocked();
        return direct;
      }
    }

    if (!stored) {
      return { ...beforeState, ok: false, action, code: 'queue-unavailable', error: '无法读取 QQ 播放队列，未执行首播点击' };
    }
    let activationQueue = stored.queue;
    const targetSong = activationQueue.find(song => String(song && (song.mid || song.songmid) || '').trim() === mid);
    if (!targetSong) {
      return { ...beforeState, ok: false, action, code: 'song-not-in-queue', error: '目标歌曲不在当前官网队列中' };
    }
    if (options.queueFromAccountPlaylist !== true) {
      try {
        const refreshed = await refreshQueueForAccount(activationQueue);
        if (refreshed.ok) activationQueue = refreshed.queue;
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
    }
    let backup = null;
    try {
      backup = await session.evaluate(backupActivationQueueExpression(origin), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    if (!backup || backup.ok !== true) {
      return { ...beforeState, ok: false, action, code: 'storage-unavailable', error: '官网页面无法保存当前播放队列，未改动播放器' };
    }
    const targetFirst = [
      activationQueue.find(song => String(song && (song.mid || song.songmid) || '').trim() === mid),
      ...activationQueue.filter(song => String(song && (song.mid || song.songmid) || '').trim() !== mid)
    ];
    let written = null;
    try {
      written = await session.evaluate(selectQueueExpression(origin, targetFirst, mid), {
        awaitPromise: false,
        timeout: queueEvaluateTimeout(targetFirst)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    if (!written || written.ok === false) {
      try { await restoreActivationBackupLocked(); } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
      return {
        ...beforeState, ok: false, action,
        code: (written && written.code) || 'storage-write-failed',
        error: '官网页面没有接受队列切换，未执行首播点击'
      };
    }
    let loaded = null;
    try {
      await session.navigate(basePlayerUrl());
      const deadline = now() + sameDocumentSwitchTimeoutMs;
      while (now() < deadline) {
        await sleep(Math.max(1, pollMs));
        let snap = null;
        try {
          snap = await readSnapshotRaw();
        } catch (error) {
          if (isTransportError(error) || error.code === 'page-closed') throw error;
          continue;
        }
        if (!snap || snap.__wrongPage) continue;
        if (snap.pageReady && snap.mid === mid) { loaded = snap; break; }
      }
    } catch (error) {
      try { await restoreActivationBackupLocked(); } catch (restoreError) {
        if (isTransportError(restoreError) || restoreError.code === 'page-closed') throw restoreError;
      }
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ...beforeState, ok: false, action, code: error.code || 'navigation-failed', error: error.message || '官网播放器重新载入失败' };
    }
    if (!loaded) {
      try { await restoreActivationBackupLocked(); } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
      return { ...beforeState, ok: false, action, code: 'track-not-changed', error: '官网播放器重新载入后没有定位到指定歌曲' };
    }
    lastMid = mid;
    lastUrl = basePlayerUrl();
    const originalQueue = options.restoreQueue !== false ? stored.queue : null;
    const finishAutoPlayed = async (verified) => {
      let queueRestored = null;
      let finalSnap = verified.state || null;
      if (originalQueue && originalQueue.length) {
        const restoredResult = await restoreActivationQueueAfterSuccessLocked(originalQueue, mid, options.queueFromAccountPlaylist === true);
        queueRestored = restoredResult.restored;
        if (restoredResult.snapshot) {
          finalSnap = normalizeState(restoredResult.snapshot, { action });
          if (restoredResult.snapshot.mid !== mid || !snapPlaybackActive(restoredResult.snapshot)) {
            return {
              ...finalSnap, ok: false, action, code: 'playback-stopped',
              error: '恢复播放队列后未能确认目标歌曲继续播放，已取消',
              officialPromptClick: false, queueRestored
            };
          }
        }
      }
      await clearActivationBackupLocked();
      lastErrorCode = null;
      return {
        ...(finalSnap || verified.state),
        ok: true, action, verified: true, already: false, officialPromptClick: false,
        ...(queueRestored === null ? {} : { queueRestored })
      };
    };
    // 重载后等页面落定：要么已自动开始播放（浏览器放行），要么官网提示出现等待那一次受控点击。
    // 不立即判定“提示缺失”，否则浏览器记住站点交互后自动续播会被误报失败。
    let autoPlaySnap = null;
    let promptSnap = null;
    let promptSeen = false;
    const settleDeadline = now() + Math.max(800, Math.min(5000, trackSwitchTimeoutMs || 5000));
    while (now() < settleDeadline) {
      let snap = null;
      try {
        snap = await readSnapshotRaw();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        snap = null;
      }
      if (snap && snap.pageReady && !snap.__wrongPage && snap.mid === mid) {
        const state = normalizeState(snap, { action });
        if (state.playing) { autoPlaySnap = snap; break; }
        if (snap.flags.loginRequired || snap.flags.restricted || snap.flags.playbackError) break;
        let prompt = null;
        try {
          prompt = await probeOfficialPromptLocked();
        } catch (error) {
          if (isTransportError(error) || error.code === 'page-closed') throw error;
          prompt = null;
        }
        if (prompt && prompt.ok === true) {
          const promptTarget = String(prompt.queueCurrentMid || prompt.queueFirstMid || '');
          if (promptTarget === mid) { promptSnap = snap; promptSeen = true; break; }
        }
      }
      await sleep(Math.max(1, pollMs));
    }
    if (autoPlaySnap) {
      const verified = await waitForProgressLocked();
      if (verified.ok) return await finishAutoPlayed(verified);
      const fresh = await safeReadSnapshotDirect();
      if (fresh) promptSnap = fresh;
    }
    if (promptSeen && promptSnap) {
      const clickedResult = await actionOfficialPromptClickLocked(promptSnap, {
        expectedMid: mid,
        ...(options.queueFromAccountPlaylist === true ? { queueFromAccountPlaylist: true } : {}),
        ...(originalQueue ? { originalQueue } : {})
      });
      if (clickedResult.ok) {
        await clearActivationBackupLocked();
        lastMid = mid;
        lastUrl = basePlayerUrl();
        lastErrorCode = null;
      }
      return clickedResult;
    }
    const currentSnap = promptSnap || await safeReadSnapshotDirect() || loaded;
    const clickedResult = await actionOfficialPromptClickLocked(currentSnap, {
      expectedMid: mid,
      ...(options.queueFromAccountPlaylist === true ? { queueFromAccountPlaylist: true } : {}),
      ...(originalQueue ? { originalQueue } : {})
    });
    if (clickedResult.ok) {
      await clearActivationBackupLocked();
      lastMid = mid;
      lastUrl = basePlayerUrl();
      lastErrorCode = null;
    }
    return clickedResult;
  }

  // 伴唱采集重启声音输出时使用：原地续播当前曲（媒体元素 play 或官网播放控件），
  // 不走首播提示点击或目标曲重播路径。页面未激活时用一次带用户手势的页面内 play()。
  async function resumeInPlace() {
    const beforeSnap = await readSnapshotResilientLocked();
    const beforeState = normalizeState(beforeSnap, { action: 'play' });
    if (beforeState.loginRequired || beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: 'play' };
    }
    if (beforeState.playing) {
      const verified = await waitForProgressLocked();
      if (verified.ok) {
        return { ...verified.state, ok: true, action: 'play', verified: true, already: true, positionDelta: verified.delta };
      }
      return {
        ...(verified.state || beforeState), ok: false, action: 'play',
        code: verified.code || 'progress-not-verified',
        error: (verified.state && verified.state.error) || '播放进度未推进'
      };
    }
    const useGesture = beforeSnap.userActivated !== true && session && typeof session.activateOfficialPrompt === 'function';
    let response;
    try {
      if (useGesture) {
        response = await session.activateOfficialPrompt(actionExpression(origin, '/* op:play */', pagePlay), {
          awaitPromise: true, timeout: evaluateTimeoutMs
        });
      } else {
        response = await runPageAction('/* op:play */', pagePlay, { awaitPromise: true });
      }
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      response = { ok: false, code: (error && error.code) || 'playback-failed' };
    }
    if (!response || response.ok === false) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap) : beforeState;
      const code = (response && response.code) || 'playback-failed';
      let error = '无法开始播放';
      if (code === 'needs-user-gesture') error = '浏览器要求先在官网页面手动点一次播放';
      else if (code === 'media-error') error = '媒体播放出错';
      else if (code === 'ambiguous-media') error = '页面中存在多个媒体播放器，无法安全控制';
      else if (state.error) error = state.error;
      return { ...state, ok: false, action: 'play', code, error };
    }
    const verified = await waitForProgressLocked();
    if (!verified.ok) {
      const latest = await safeReadSnapshotDirect();
      const state = latest ? normalizeState(latest) : (verified.state || beforeState);
      if (latest && ((latest.flags.autoplayBlocked && latest.userActivated !== true) ||
        (preserveDocument && latest.userActivated === false && firstPlayBlocked(latest)))) {
        return { ...state, ok: false, action: 'play', code: 'needs-user-gesture', error: '浏览器要求先在官网页面手动点一次播放' };
      }
      return {
        ...state, ok: false, action: 'play', verified: false,
        code: (verified.state && verified.state.code) || state.code || 'playback-not-verified',
        error: state.error || '播放已请求，但未观察到连续进度'
      };
    }
    return { ...verified.state, ok: true, action: 'play', verified: true, already: false, positionDelta: verified.delta };
  }

  async function actionPlayLocked(context = {}) {
    const beforeSnap = await readSnapshotResilientLocked();
    const beforeState = normalizeState(beforeSnap);
    if (beforeState.loginRequired || beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: 'play' };
    }
    if (beforeSnap.media.length > 1) {
      return { ...beforeState, ok: false, action: 'play', code: 'ambiguous-media', error: '页面中存在多个媒体播放器，无法安全控制' };
    }
    if (beforeState.playing) {
      // 已经处于播放状态时只需确认仍在走；页面显示播放中但进度停滞时尽快如实报错，
      // 避免用户按一次播放要等满 5 秒才得到反馈。
      const verified = await waitForProgressLocked(Math.min(playVerifyTimeoutMs, 2500));
      if (!verified.ok) {
        return {
          ...(verified.state || beforeState),
          ok: false,
          action: 'play',
          code: verified.code || 'progress-not-verified',
          error: (verified.state && verified.state.error) || '播放进度未推进'
        };
      }
      return { ...verified.state, ok: true, action: 'play', verified: true, already: true, positionDelta: verified.delta };
    }
    const expectedMid = context && isValidMid(context.expectedMid) ? context.expectedMid : '';
    const officialPromptClick = Boolean(
      allowOfficialPromptClick &&
      context && context.officialPromptClick === true &&
      expectedMid && lastMid === expectedMid &&
      beforeSnap.mid === expectedMid &&
      beforeSnap.userActivated !== true &&
      beforeSnap.flags.autoplayBlocked
    );
    if (officialPromptClick) {
      return await actionOfficialPromptClickLocked(beforeSnap, context);
    }
    if (beforeSnap.flags.autoplayBlocked && beforeSnap.userActivated !== true) {
      return {
        ...beforeState,
        ok: false,
        action: 'play',
        code: 'needs-user-gesture',
        error: '浏览器要求先在官网页面手动点一次播放'
      };
    }
    if (preserveDocument && beforeSnap.userActivated === false && firstPlayBlocked(beforeSnap)) {
      return {
        ...beforeState,
        ok: false,
        action: 'play',
        code: 'needs-user-gesture',
        error: '浏览器要求先在官网页面手动点一次播放'
      };
    }
    const response = await runPageAction('/* op:play */', pagePlay, { awaitPromise: true });
    if (!response || response.ok === false) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap) : beforeState;
      const code = (response && response.code) || 'playback-failed';
      let error = '无法开始播放';
      if (code === 'needs-user-gesture') error = '浏览器要求先在官网页面手动点一次播放';
      else if (code === 'media-error') error = '媒体播放出错';
      else if (code === 'ambiguous-media') error = '页面中存在多个媒体播放器，无法安全控制';
      else if (state.error) error = state.error;
      return { ...state, ok: false, action: 'play', code, error };
    }
    const verified = await waitForProgressLocked();
    if (!verified.ok) {
      const latest = await safeReadSnapshotDirect();
      const state = latest ? normalizeState(latest) : (verified.state || beforeState);
      if (latest && ((latest.flags.autoplayBlocked && latest.userActivated !== true) ||
        (preserveDocument && latest.userActivated === false && firstPlayBlocked(latest)))) {
        return { ...state, ok: false, action: 'play', code: 'needs-user-gesture', error: '浏览器要求先在官网页面手动点一次播放' };
      }
      return {
        ...state,
        ok: false,
        action: 'play',
        verified: false,
        code: (verified.state && verified.state.code) || state.code || 'playback-not-verified',
        error: state.error || '播放已请求，但未观察到连续进度'
      };
    }
    return { ...verified.state, ok: true, action: 'play', verified: true, already: false, positionDelta: verified.delta };
  }

  async function actionStepLocked(direction) {
    const actionName = direction;
    const beforeSnap = await readSnapshotResilientLocked();
    const beforeState = normalizeState(beforeSnap, { action: actionName });
    if (beforeState.loginRequired || beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: actionName };
    }
    if (beforeSnap.media.length > 1) {
      return { ...beforeState, ok: false, action: actionName, code: 'ambiguous-media', error: '页面中存在多个媒体播放器，无法安全控制' };
    }
    if (!beforeState.playing && (beforeSnap.flags.autoplayBlocked && beforeSnap.userActivated !== true ||
        (preserveDocument && beforeSnap.userActivated === false && firstPlayBlocked(beforeSnap)))) {
      if (canAutoClickOfficialPrompt()) {
        const queueInfo = await readStoredQueueLocked();
        const target = stepTargetFromStoredQueue(beforeSnap, queueInfo, direction);
        if (target) {
          const played = await activateFirstPlayTargetLocked(target.mid, {
            action: actionName,
            queue: queueInfo.queue,
            queueIndex: queueInfo.index,
            restoreQueue: true
          });
          if (played.ok) {
            return {
              ...played,
              ok: true,
              action: actionName,
              verified: true,
              switched: true,
              queueIndex: target.index
            };
          }
          return { ...played, action: actionName };
        }
      }
      return {
        ...beforeState,
        ok: false,
        action: actionName,
        code: 'needs-user-gesture',
        error: '浏览器要求先在官网页面手动点一次播放'
      };
    }
    const beforeIdentity = trackIdentity(beforeSnap);
    let response = null;
    let targetMid = '';
    let usedQueueSync = false;

    // 官网现代播放器用 QMA Web Audio 引擎，顶部“下一首”按钮不能稳定推进曲目；
    // 优先复用官网自身公开的队列存储同步在同一文档内切到相邻曲目（isPlay:true 与官网点下一首一致）。
    if (preserveDocument && !beforeSnap.singleTrackMode && isValidMid(beforeSnap.mid) && beforeState.playMode !== 2) {
      let queueResponse = null;
      try {
        queueResponse = await session.evaluate(queueExpression(origin), {
          awaitPromise: false,
          timeout: Math.max(evaluateTimeoutMs, 30000)
        });
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        queueResponse = null;
      }
      if (queueResponse && queueResponse.ok !== false && Array.isArray(queueResponse.items) && queueResponse.items.length > 1) {
        const items = queueResponse.items
          .map((item) => ({ mid: String(item && item.mid || '').trim() }))
          .filter((item) => isValidMid(item.mid));
        if (items.length > 1) {
          const storedIndex = Number.isInteger(queueResponse.pageIndex) && queueResponse.pageIndex >= 0 && queueResponse.pageIndex < items.length &&
            items[queueResponse.pageIndex].mid === beforeSnap.mid
            ? queueResponse.pageIndex
            : items.findIndex((item) => item.mid === beforeSnap.mid);
          if (storedIndex >= 0) {
            const targetIndex = direction === 'next'
              ? (storedIndex + 1) % items.length
              : (storedIndex - 1 + items.length) % items.length;
            targetMid = items[targetIndex].mid;
            if (isValidMid(targetMid) && targetMid !== beforeSnap.mid) {
              let switchResponse = null;
              try {
                switchResponse = await session.evaluate(selectQueueIndexExpression(origin, targetIndex), {
                  awaitPromise: false,
                  timeout: evaluateTimeoutMs
                });
              } catch (error) {
                if (isTransportError(error) || error.code === 'page-closed') throw error;
                switchResponse = null;
              }
              if (switchResponse && switchResponse.ok !== false &&
                (!switchResponse.targetMid || String(switchResponse.targetMid) === targetMid)) {
                await resetShuffleCacheLocked();
                response = { ok: true, method: 'site-storage-sync' };
                usedQueueSync = true;
              }
            }
          }
        }
      }
    }

    if (!usedQueueSync) {
      targetMid = '';
      if (beforeState.playMode === 2) await repairStaleShuffleCacheLocked();
      response = await runPageAction(
        direction === 'next' ? '/* op:next */' : '/* op:prev */',
        direction === 'next' ? pageNext : pagePrev
      );
    }
    if (!response || response.ok === false) {
      return {
        ...beforeState,
        ok: false,
        action: actionName,
        code: (response && response.code) || 'control-missing',
        error: '官网页面没有可用的切换控件'
      };
    }
    const changedSnap = await waitForConditionLocked(
      (snap) => snap.pageReady &&
        trackIdentity(snap) !== beforeIdentity &&
        Boolean(snap.mid || snap.title) &&
        (!targetMid || snap.mid === targetMid),
      trackSwitchTimeoutMs
    );
    if (!changedSnap) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap) : beforeState;
      return {
        ...state,
        ok: false,
        action: actionName,
        code: state.code || 'track-not-changed',
        error: state.error || '官网播放器没有切换曲目'
      };
    }
    const changedState = normalizeState(changedSnap);
    if (preserveDocument && beforeSnap.documentId && changedSnap.documentId && changedSnap.documentId !== beforeSnap.documentId) {
      return {
        ...changedState,
        ok: false,
        action: actionName,
        code: 'document-changed',
        error: '页面文档发生变化，操作已取消'
      };
    }
    if (isValidMid(changedSnap.mid)) {
      lastMid = changedSnap.mid;
      lastUrl = preserveDocument ? basePlayerUrl() : playerUrl(changedSnap.mid);
    }
    if (beforeState.playing || changedState.playing) {
      const verified = await waitForProgressLocked();
      if (!verified.ok) {
        const state = verified.state || changedState;
        return {
          ...state,
          ok: false,
          action: actionName,
          switched: true,
          verified: false,
          code: verified.code || 'playback-stopped',
          error: verified.code === 'needs-user-gesture' ? '切换歌曲后浏览器要求手动播放' : '切换歌曲后未继续播放'
        };
      }
      return { ...verified.state, ok: true, action: actionName, verified: true, switched: true, positionDelta: verified.delta };
    }
    return { ...changedState, ok: true, action: actionName, verified: true, switched: true };
  }

  async function actionModeLocked() {
    const beforeSnap = await readSnapshotResilientLocked();
    const beforeState = normalizeState(beforeSnap, { action: 'mode' });
    if (beforeState.loginRequired) return { ...beforeState, ok: false, action: 'mode' };
    if (!beforeSnap.controls || !beforeSnap.controls.mode) {
      return { ...beforeState, ok: false, action: 'mode', code: 'control-missing', error: '官网页面没有可用的播放模式控件' };
    }
    if (beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: 'mode' };
    }
    const beforeMode = beforeSnap.playMode;
    const response = await runPageAction('/* op:mode */', pageCycleMode);
    if (!response || response.ok === false) {
      const afterSnap = await safeReadSnapshotDirect();
      const state = afterSnap ? normalizeState(afterSnap, { action: 'mode' }) : beforeState;
      return { ...state, ok: false, action: 'mode', code: (response && response.code) || 'control-missing', error: state.error || '官网播放模式控件不可用' };
    }
    const deadline = now() + Math.min(Math.max(playVerifyTimeoutMs, 1000), 4000);
    let latest = null;
    let changed = false;
    while (now() < deadline) {
      await sleep(Math.max(1, pollMs));
      let snap;
      try {
        snap = await readSnapshotRaw();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        continue;
      }
      if (!snap || snap.__wrongPage) continue;
      latest = snap;
      if (Number.isInteger(snap.playMode) && snap.playMode !== beforeMode) {
        changed = true;
        break;
      }
    }
    if (!latest) latest = await safeReadSnapshotDirect();
    const afterState = latest ? normalizeState(latest, { action: 'mode' }) : beforeState;
    if (!changed) {
      return { ...afterState, ok: false, action: 'mode', verified: false, code: 'mode-not-changed', error: '官网播放模式没有切换，请重试' };
    }
    if (afterState.playMode === 2) await resetShuffleCacheLocked();
    return {
      ...afterState,
      ok: true,
      action: 'mode',
      verified: true,
      previousMode: beforeMode,
      playMode: afterState.playMode,
      playModeText: afterState.playModeText,
      code: null,
      error: null
    };
  }

  async function seekLocked(position, expectedMid) {
    const target = Number(position);
    if (!enabled) return disabledState({ action: 'seek' });
    if (!Number.isFinite(target) || target < 0) {
      return baseState({ action: 'seek', ok: false, code: 'invalid-position', error: '播放进度位置不正确' });
    }
    if (!session || !session.isAlive()) {
      return baseState({ action: 'seek', ok: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    let beforeSnap;
    try {
      beforeSnap = await readSnapshotResilientLocked();
    } catch (error) {
      return baseState({
        action: 'seek',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '读取官网播放器状态失败'
      });
    }
    if (beforeSnap.__wrongPage) {
      return baseState({ action: 'seek', ok: false, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    }
    const beforeState = normalizeState(beforeSnap, { action: 'seek' });
    if (expectedMid && beforeSnap.mid !== expectedMid) {
      return { ...beforeState, ok: false, code: 'track-changed', error: '播放的歌曲已变，请刷新后再试' };
    }
    if (beforeState.loginRequired) return { ...beforeState, ok: false, action: 'seek' };
    if (beforeSnap.flags.restricted || beforeSnap.flags.playbackError) {
      return { ...beforeState, ok: false, action: 'seek' };
    }
    if (beforeSnap.flags.preview) {
      return {
        ...beforeState,
        ok: false,
        action: 'seek',
        verified: false,
        code: 'seek-unavailable',
        error: '当前歌曲仅可试听，官网试听片段不支持拖动进度'
      };
    }
    const media = Array.isArray(beforeSnap.media) ? beforeSnap.media : [];
    if (media.length > 1) {
      return { ...beforeState, ok: false, action: 'seek', code: 'ambiguous-media', error: '页面中存在多个媒体播放器，无法安全拖动' };
    }
    const mediaDuration = media.length === 1 && Number.isFinite(media[0].duration) && media[0].duration > 0 ? media[0].duration : 0;
    const duration = mediaDuration || (Number.isFinite(beforeSnap.clockDuration) ? beforeSnap.clockDuration : 0);
    if (!(duration > 0)) {
      return { ...beforeState, ok: false, action: 'seek', code: 'seek-unavailable', error: '当前没有可拖动的播放进度' };
    }
    if (target > duration + 1) {
      return { ...beforeState, ok: false, action: 'seek', code: 'invalid-position', error: '播放进度超出歌曲时长' };
    }
    const clamped = Math.min(target, Math.max(0, duration - 0.1));
    const beforeDoc = beforeSnap.documentId || null;
    let response;
    try {
      response = await session.evaluate(seekExpression(origin, clamped, expectedMid), {
        awaitPromise: false,
        timeout: evaluateTimeoutMs
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return baseState({
        action: 'seek',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'evaluation-failed',
        error: error.message || '官网进度条操作失败'
      });
    }
    if (!response || response.ok === false) {
      const code = (response && response.code) || 'seek-unavailable';
      if (code === 'track-changed') return { ...beforeState, ok: false, code, error: '播放的歌曲已变，请刷新后再试' };
      return { ...beforeState, ok: false, action: 'seek', code, error: code === 'seek-unavailable' ? '当前没有可拖动的播放进度' : '官网进度条操作失败' };
    }
    const tolerance = Math.max(2.5, Math.min(5, duration * 0.02));
    const deadline = now() + Math.min(Math.max(playVerifyTimeoutMs, 1000), 5000);
    const wasPlaying = beforeState.playing;
    let latest = null;
    let nearSnap = null;
    let nearAt = 0;
    let verified = false;
    while (now() < deadline) {
      await sleep(Math.max(1, pollMs));
      let snap;
      try {
        snap = await readSnapshotRaw();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        continue;
      }
      if (!snap || snap.__wrongPage) continue;
      if (expectedMid && snap.mid !== expectedMid) {
        return normalizeState(snap, { action: 'seek', ok: false, code: 'track-changed', error: '播放的歌曲已变，请刷新后再试' });
      }
      if (beforeDoc && typeof snap.documentId === 'string' && snap.documentId && snap.documentId !== beforeDoc) {
        return baseState({
          action: 'seek',
          ok: false,
          running: true,
          code: 'document-changed',
          error: '拖动进度时页面文档发生变化，操作已取消'
        });
      }
      latest = snap;
      const positionNow = snapTimelinePosition(snap);
      const near = Math.abs(positionNow - clamped) <= tolerance;
      if (near) {
        if (!nearSnap) {
          nearSnap = snap;
          nearAt = now();
        }
        const observeMs = wasPlaying
          ? Math.max(progressSampleMs, 200)
          : Math.min(Math.max(progressSampleMs, 80), 250);
        if (now() - nearAt >= observeMs) {
          if (wasPlaying) {
            const active = snapMediaCount(snap) === 0
              ? snapOfficialUi(snap) && snapPlayActive(snap)
              : (snapMediaCount(snap) === 1 && !snap.media[0].paused && !snap.media[0].ended);
            const elapsedSec = (now() - nearAt) / 1000;
            const upper = clamped + elapsedSec + tolerance + 0.5;
            const stillNear = positionNow >= clamped - tolerance && positionNow <= Math.max(upper, clamped + tolerance);
            if (active && stillNear) {
              verified = true;
              break;
            }
          } else if ((!expectedMid || !snapPlaybackActive(snap)) && Math.abs(positionNow - clamped) <= tolerance) {
            verified = true;
            break;
          }
        }
      } else if (nearSnap) {
        // 进度曾被页面改到目标位置，但随后又跳回旧位置：说明官网播放引擎没有真正接受拖动。
        if (now() - nearAt >= Math.max(progressSampleMs, 200)) {
          nearSnap = null;
          if (wasPlaying && positionNow < clamped - tolerance) break;
        }
      }
    }
    if (!latest) latest = await safeReadSnapshotDirect();
    const afterState = latest ? normalizeState(latest, { action: 'seek' }) : beforeState;
    if (!verified) {
      return {
        ...afterState,
        ok: false,
        action: 'seek',
        verified: false,
        code: 'seek-not-verified',
        error: '官网进度条没有跳到指定位置，请重试'
      };
    }
    return {
      ...afterState,
      ok: true,
      action: 'seek',
      verified: true,
      seekTarget: round3(clamped),
      code: null,
      error: null
    };
  }

  async function queueLocked() {
    if (!enabled) return disabledState({ action: 'queue' });
    if (!session || !session.isAlive()) {
      return baseState({ action: 'queue', ok: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    let snap;
    try {
      snap = await readSnapshotResilientLocked();
    } catch (error) {
      return baseState({
        action: 'queue',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '读取官网播放器状态失败'
      });
    }
    if (snap.__wrongPage) {
      return baseState({ action: 'queue', ok: false, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    }
    const state = normalizeState(snap, { action: 'queue' });
    if (state.loginRequired) {
      return { ...state, ok: false, action: 'queue', code: 'login-required', list: [], total: 0, count: 0, currentIndex: -1 };
    }
    try { await repairOfficialPlaylistQueueLocked(snap); } catch {}
    let response;
    try {
      response = await session.evaluate(queueExpression(origin), {
        awaitPromise: false,
        timeout: Math.max(evaluateTimeoutMs, 30000)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ...state, ok: false, action: 'queue', code: error.code || 'evaluation-failed', error: error.message || '读取 QQ 播放队列失败' };
    }
    if (!response || response.ok === false) {
      return {
        ...state,
        ok: false,
        action: 'queue',
        code: (response && response.code) || 'queue-unavailable',
        error: '无法读取 QQ 播放队列，请先在电脑官网播放器打开一张歌单'
      };
    }
    const items = (Array.isArray(response.items) ? response.items : [])
      .map((item) => {
        const mid = String(item && item.mid || '').trim();
        if (!isValidMid(mid)) return null;
        return {
          mid,
          name: String(item.name || '').trim() || '未知歌曲',
          artist: String(item.artist || '').trim(),
          duration: Number.isFinite(Number(item.duration)) && Number(item.duration) >= 0 ? Math.round(Number(item.duration)) : 0,
          disabled: Boolean(item.disabled)
        };
      })
      .filter(Boolean);
    const currentMid = state.mid || snap.mid || '';
    let currentIndex = -1;
    if (Number.isInteger(response.pageIndex) && items[response.pageIndex] && (!currentMid || items[response.pageIndex].mid === currentMid)) {
      currentIndex = response.pageIndex;
    } else if (currentMid) {
      currentIndex = items.findIndex((item) => item.mid === currentMid);
    }
    if (currentIndex < 0 && Number.isInteger(response.pageIndex) && response.pageIndex >= 0 && response.pageIndex < items.length) {
      currentIndex = response.pageIndex;
    }
    const list = items.map((item, index) => ({
      index,
      mid: item.mid,
      name: item.name,
      artist: item.artist,
      duration: item.duration,
      current: index === currentIndex,
      disabled: item.disabled
    }));
    return {
      ...state,
      ok: true,
      action: 'queue',
      source: 'qq-web',
      total: list.length,
      count: list.length,
      index: currentIndex,
      currentIndex,
      mid: currentMid,
      list,
      code: null,
      error: null
    };
  }

  function queueIndexErrorMessage(code) {
    switch (code) {
      case 'queue-index-invalid': return '队列位置不正确';
      case 'invalid-mid': return '歌曲编号不正确';
      case 'queue-unavailable': return '官网队列尚未加载，无法切换';
      case 'single-track-page': return '当前官网页面是单曲模式，无法在队列中切歌';
      case 'player-not-ready': return '官网播放器尚未加载完成';
      case 'storage-unavailable':
      case 'storage-write-failed': return '官网页面没有接受队列调整，请重试或重新启动播放器';
      case 'document-reloaded':
      case 'document-changed': return '切换歌曲时页面发生变化，操作已取消';
      case 'target-changed': return '播放器页面目标发生变化，已取消操作';
      case 'ambiguous-media': return '页面中存在多个媒体播放器，无法安全切换';
      default: return '官网播放器没有切换到所选队列歌曲';
    }
  }

  async function selectQueueIndexLocked(index) {
    if (!enabled) return disabledState({ action: 'queue-play' });
    const targetIndex = Number(index);
    if (!Number.isInteger(targetIndex) || targetIndex < 0) {
      return baseState({ action: 'queue-play', ok: false, selected: false, code: 'queue-index-invalid', error: queueIndexErrorMessage('queue-index-invalid') });
    }
    if (!session || !session.isAlive()) {
      return baseState({ action: 'queue-play', ok: false, selected: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    let beforeSnap;
    try {
      beforeSnap = await readPreserveBaseSnapshotLocked();
    } catch (error) {
      return baseState({
        action: 'queue-play',
        ok: false,
        selected: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '官网播放器尚未加载完成'
      });
    }
    const beforeState = normalizeState(beforeSnap, { action: 'queue-play' });
    if (beforeState.loginRequired) {
      return { ...beforeState, ok: false, selected: false, action: 'queue-play', code: 'login-required' };
    }
    if (!beforeState.playing && firstPlayBlocked(beforeSnap)) {
      return {
        ...beforeState,
        ok: false,
        action: 'queue-play',
        selected: false,
        queueIndex: targetIndex,
        code: 'needs-user-gesture',
        error: FIRST_PLAY_SELECTION_ERROR,
        status: 'Blocked'
      };
    }
    const beforeDoc = beforeSnap.documentId || null;
    const beforeTarget = currentTargetId();
    let refreshedQueue = null;
    try {
      const stored = await session.evaluate(storedQueueExpression(origin), {
        awaitPromise: false,
        timeout: Math.max(evaluateTimeoutMs, 30000)
      });
      if (stored && stored.ok === true && Array.isArray(stored.queue) && stored.queue[targetIndex]) {
        const refreshed = await refreshQueueForAccount(stored.queue);
        if (refreshed.ok) refreshedQueue = refreshed.queue;
      }
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
    }
    let response;
    try {
      response = await session.evaluate(selectQueueIndexExpression(origin, targetIndex, refreshedQueue), {
        awaitPromise: false,
        timeout: queueEvaluateTimeout(refreshedQueue)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return baseState({
        action: 'queue-play',
        ok: false,
        selected: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'evaluation-failed',
        error: error.message || '官网队列切换失败'
      });
    }
    if (!response || response.ok === false) {
      const code = (response && response.code) || 'queue-switch-failed';
      return { ...beforeState, ok: false, selected: false, action: 'queue-play', code, error: queueIndexErrorMessage(code) };
    }
    await resetShuffleCacheLocked();
    const targetMid = String(response.targetMid || '');
    if (!isValidMid(targetMid)) {
      return { ...beforeState, ok: false, selected: false, action: 'queue-play', code: 'queue-index-invalid', error: queueIndexErrorMessage('queue-index-invalid') };
    }
    const deadline = now() + sameDocumentSwitchTimeoutMs;
    let changed = null;
    let docChanged = false;
    while (now() < deadline) {
      await sleep(Math.max(1, pollMs));
      let snap;
      try {
        snap = await readSnapshotRaw();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
        continue;
      }
      if (!snap || snap.__wrongPage) continue;
      if (beforeDoc && typeof snap.documentId === 'string' && snap.documentId && snap.documentId !== beforeDoc) {
        docChanged = true;
        break;
      }
      if (snap.pageReady && snap.mid === targetMid) {
        changed = snap;
        break;
      }
    }
    if (docChanged) {
      return { ...beforeState, ok: false, selected: false, action: 'queue-play', code: 'document-reloaded', error: queueIndexErrorMessage('document-reloaded') };
    }
    if (!changed) {
      const after = await safeReadSnapshotDirect();
      const state = after ? normalizeState(after, { action: 'queue-play' }) : beforeState;
      return { ...state, ok: false, selected: false, action: 'queue-play', code: state.code || 'track-not-changed', error: state.error || queueIndexErrorMessage('track-not-changed') };
    }
    const afterTarget = currentTargetId();
    if (beforeTarget && afterTarget && afterTarget !== beforeTarget) {
      return { ...beforeState, ok: false, selected: false, action: 'queue-play', code: 'target-changed', error: queueIndexErrorMessage('target-changed') };
    }
    lastMid = targetMid;
    lastUrl = basePlayerUrl();
    lastErrorCode = null;
    return normalizeState(changed, {
      action: 'queue-play',
      selected: true,
      expectedMid: targetMid,
      documentKept: Boolean(beforeDoc && changed.documentId && changed.documentId === beforeDoc),
      queueIndex: targetIndex
    });
  }

  async function queuePlayLocked(index) {
    const targetIndex = Number(index);
    // 首次播放被 Chrome 拦截时：官网出现官方“开始播放”提示后只受控点击一次，
    // 目标不在当前曲时先按官网队列把目标置首重载，激活后恢复原队列顺序并保持目标为当前曲。
    if (canAutoClickOfficialPrompt() && Number.isInteger(targetIndex) && targetIndex >= 0) {
      let beforeSnap = null;
      try {
        beforeSnap = await readPreserveBaseSnapshotLocked();
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed' || error.code === 'wrong-page') throw error;
        beforeSnap = null;
      }
      if (beforeSnap) {
        const beforeState = normalizeState(beforeSnap, { action: 'queue-play' });
        if (!beforeState.loginRequired && !beforeSnap.flags.restricted && !beforeSnap.flags.playbackError &&
            !beforeState.playing && beforeSnap.userActivated !== true && firstPlayBlocked(beforeSnap)) {
          const queueInfo = await readStoredQueueLocked();
          const targetSong = queueInfo && queueInfo.queue[targetIndex];
          const targetMid = targetSong ? String(targetSong.mid || targetSong.songmid || '').trim() : '';
          if (queueInfo && isValidMid(targetMid)) {
            const played = await activateFirstPlayTargetLocked(targetMid, {
              action: 'queue-play',
              queue: queueInfo.queue,
              queueIndex: queueInfo.index,
              restoreQueue: true
            });
            if (played.ok) {
              return { ...played, ok: true, action: 'queue-play', queueIndex: targetIndex, selected: true, selectedMid: targetMid };
            }
            return { ...played, action: 'queue-play', queueIndex: targetIndex, selected: false, selectedMid: targetMid };
          }
        }
      }
    }
    const selected = await selectQueueIndexLocked(index);
    if (!selected.ok || !selected.selected) {
      return { ...selected, action: 'queue-play', selected: Boolean(selected.selected) };
    }
    const played = await actLocked('play');
    return {
      ...played,
      action: 'queue-play',
      queueIndex: Number(index),
      selected: true,
      selectedMid: selected.mid || ''
    };
  }

  async function queueMutationLocked(kind, input) {
    const action = kind === 'add-next' ? 'queue-add-next' : 'queue-move';
    if (!enabled) return disabledState({ action });
    if (!session || !session.isAlive()) {
      return baseState({ action, ok: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    if (kind === 'add-next') {
      const mid = String(input && (input.mid || input.songmid) || '').trim();
      if (!isValidMid(mid)) return baseState({ action, ok: false, code: 'invalid-mid', error: '歌曲编号不正确' });
    } else {
      const from = Number(input && input.from);
      const to = Number(input && input.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) {
        return baseState({ action, ok: false, code: 'queue-index-invalid', error: queueIndexErrorMessage('queue-index-invalid') });
      }
    }
    let songForMutation = input;
    if (kind === 'add-next') {
      try {
        const refreshed = await refreshQueueForAccount([input]);
        if (refreshed.ok && refreshed.queue[0]) songForMutation = refreshed.queue[0];
      } catch (error) {
        if (isTransportError(error) || error.code === 'page-closed') throw error;
      }
    }
    let snap;
    try {
      snap = await readSnapshotResilientLocked();
    } catch (error) {
      return baseState({
        action,
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '读取官网播放器状态失败'
      });
    }
    if (snap.__wrongPage) return baseState({ action, ok: false, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    const state = normalizeState(snap, { action });
    if (state.loginRequired) {
      return { ...state, ok: false, action, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
    }
    let response;
    try {
      const expression = kind === 'add-next'
        ? queueAddNextExpression(origin, songForMutation)
        : queueMoveExpression(origin, input && input.from, input && input.to);
      response = await session.evaluate(expression, { awaitPromise: false, timeout: evaluateTimeoutMs });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ...state, ok: false, action, code: error.code || 'evaluation-failed', error: error.message || '调整 QQ 播放队列失败' };
    }
    if (!response || response.ok !== true) {
      const code = (response && response.code) || 'queue-write-failed';
      return { ...state, ok: false, action, code, error: queueIndexErrorMessage(code) };
    }
    await resetShuffleCacheLocked();
    const hasResponseCurrentIndex = Boolean(response && Object.prototype.hasOwnProperty.call(response, 'currentIndex') && Number.isInteger(Number(response.currentIndex)));
    return {
      ...state,
      ok: true,
      action,
      source: 'qq-web',
      code: null,
      error: null,
      already: Boolean(response && response.already === true),
      ...(hasResponseCurrentIndex ? { currentIndex: Number(response.currentIndex) } : {}),
      queueIndex: Number.isInteger(Number(response.index)) ? Number(response.index) : state.currentIndex,
      queueLength: Number.isFinite(Number(response.queueLength)) ? Number(response.queueLength) : state.count
    };
  }

  async function accountPlaylistsLocked() {
    if (!enabled) return disabledState({ action: 'account-playlists' });
    if (!session || !session.isAlive()) {
      return baseState({ action: 'account-playlists', ok: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    let snap;
    try {
      snap = await readSnapshotResilientLocked();
    } catch (error) {
      return baseState({
        action: 'account-playlists',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '读取官网播放器状态失败'
      });
    }
    if (snap.__wrongPage) {
      return baseState({ action: 'account-playlists', ok: false, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    }
    const state = normalizeState(snap, { action: 'account-playlists' });
    if (state.loginRequired) {
      return { ...state, ok: false, action: 'account-playlists', code: 'login-required', created: [], subscribed: [] };
    }
    if (requireObservedAutoplayBlock && state.loggedIn === null) {
      return { ...state, ok: false, action: 'account-playlists', code: 'page-not-ready', error: 'QQ 音乐正在确认登录状态，请稍后重试' };
    }
    if (!snap.controls || !snap.controls.play) {
      return { ...state, ok: false, action: 'account-playlists', code: 'page-not-ready', error: '官网播放器尚未加载完成' };
    }
    let response;
    try {
      response = await session.evaluate(accountPlaylistsExpression(origin), {
        awaitPromise: true,
        timeout: Math.max(evaluateTimeoutMs, 12000)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ...state, ok: false, action: 'account-playlists', code: error.code || 'account-playlists-unavailable', error: '无法读取个人歌单，请稍后重试' };
    }
    if (!response || response.ok === false) {
      const code = (response && response.code) || 'account-playlists-unavailable';
      if (code === 'login-required') {
        return { ...state, ok: false, action: 'account-playlists', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录', created: [], subscribed: [] };
      }
      return { ...state, ok: false, action: 'account-playlists', code, error: '无法读取个人歌单，请确认已登录后重试', created: [], subscribed: [] };
    }
    const sanitize = (arr) => (Array.isArray(arr) ? arr : [])
      .map((item) => {
        if (!item || !/^[1-9]\d{0,15}$/.test(String(item.id || ''))) return null;
        const count = Number.isInteger(item.count) && item.count >= 0 ? item.count : null;
        return {
          id: String(item.id),
          name: String(item.name || '').slice(0, 200) || '未命名歌单',
          count,
          cover: typeof item.cover === 'string' && /^https?:\/\//.test(item.cover) ? item.cover : '',
          account: true
        };
      })
      .filter(Boolean)
      .slice(0, 100);
    return {
      ...state,
      ok: true,
      action: 'account-playlists',
      loggedIn: true,
      created: sanitize(response.created),
      subscribed: sanitize(response.subscribed),
      code: null,
      error: null
    };
  }

  async function accountPlaylistLocked(id) {
    if (!enabled) return disabledState({ action: 'account-playlist' });
    const rawId = String(id || '');
    if (!/^[1-9]\d{0,15}$/.test(rawId)) {
      return baseState({ action: 'account-playlist', ok: false, code: 'invalid-id', error: '歌单编号不正确' });
    }
    if (!session || !session.isAlive()) {
      return baseState({ action: 'account-playlist', ok: false, running: false, code: 'browser-disconnected', error: '有界面播放器连接已断开' });
    }
    let snap;
    try {
      snap = await readSnapshotResilientLocked();
    } catch (error) {
      return baseState({
        action: 'account-playlist',
        ok: false,
        running: Boolean(session && session.isAlive()),
        code: error.code || 'page-not-ready',
        error: error.message || '读取官网播放器状态失败'
      });
    }
    if (snap.__wrongPage) {
      return baseState({ action: 'account-playlist', ok: false, code: 'wrong-page', error: '官网页面跳转到了播放器以外' });
    }
    const state = normalizeState(snap, { action: 'account-playlist' });
    if (state.loginRequired) {
      return { ...state, ok: false, action: 'account-playlist', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
    }
    let response;
    try {
      response = await session.evaluate(accountPlaylistExpression(origin, rawId), {
        awaitPromise: true,
        timeout: Math.max(evaluateTimeoutMs, 20000)
      });
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') throw error;
      return { ...state, ok: false, action: 'account-playlist', code: error.code || 'evaluation-failed', error: error.message || '读取 QQ 歌单失败' };
    }
    if (!response || response.ok === false) {
      const code = (response && response.code) || 'playlist-unavailable';
      return { ...state, ok: false, action: 'account-playlist', code, error: '无法读取这个 QQ 歌单，请确认歌单可访问或稍后重试' };
    }
    const rawSongs = Array.isArray(response.songlist) ? response.songlist : [];
    const total = Number(response.total) || 0;
    if (total > 0 && rawSongs.length === 0) {
      return { ...state, ok: false, action: 'account-playlist', code: 'playlist-unavailable', error: '歌单曲目读取不完整，请稍后重试' };
    }
    if (total > 0 && rawSongs.length !== total) {
      return { ...state, ok: false, action: 'account-playlist', code: 'playlist-unavailable', error: '歌单曲目数量不完整，请稍后重试' };
    }
    const songs = rawSongs.map((raw) => {
      const s = raw && typeof raw === 'object' ? raw : {};
      const rawMid = typeof s.mid === 'string' ? s.mid : (typeof s.songmid === 'string' ? s.songmid : '');
      return {
        name: typeof s.name === 'string' ? s.name : (typeof s.title === 'string' ? s.title : ''),
        artist: (Array.isArray(s.singer) ? s.singer : []).map((x) => x && (x.name || x.title)).filter(Boolean).join(' / '),
        album: (s.album && typeof s.album === 'object' && (s.album.name || s.album.title)) || '',
        dur: Number(s.interval) || 0,
        mid: isValidMid(rawMid) ? rawMid : ''
      };
    }).filter((song) => song.name);
    const playlist = {
      id: String(response.id || rawId),
      name: String(response.name || '').slice(0, 200) || 'QQ 歌单',
      count: songs.length,
      creator: '',
      songs,
      account: true
    };
    return {
      ...state,
      ok: true,
      action: 'account-playlist',
      loggedIn: true,
      playlist,
      rawSongs,
      code: null,
      error: null
    };
  }

  async function actLocked(action, context = {}) {
    const actionName = String(action || '');
    if (!enabled) return disabledState({ action: actionName });
    const extra = options.extraControls === true && ['volumeUp', 'volumeDown', 'volume', 'favorite'].includes(actionName);
    if (!extra && !['toggle', 'play', 'pause', 'next', 'prev', 'mode'].includes(actionName)) {
      return baseState({ action: actionName, code: 'unsupported', status: 501, error: '不支持的 QQ 网页操作' });
    }
    const pre = actionName === 'mode' || actionName === 'volume'
      ? ((!started && !session) ? baseState({ action: actionName, code: 'not-started', error: 'QQ 官方网页后台控制未启动' }) : null)
      : requireActionReadyLocked(actionName);
    if (pre) return pre;
    try {
      if (!session || !session.isAlive()) {
        if (!autoReconnect) {
          await dropSessionLocked();
          return baseState({ action: actionName, code: 'browser-disconnected', error: '专用浏览器连接已断开' });
        }
        try {
          await reconnectInternalLocked({ settle: true });
        } catch (error) {
          if (isTransportError(error) || error.code === 'page-closed') await dropSessionLocked();
          return baseState({
            action: actionName,
            code: error.code || 'browser-disconnected',
            error: error.message || '专用浏览器重连失败'
          });
        }
      }
      if (actionName === 'mode') return await actionModeLocked();
      if (extra) {
        const before = await readSnapshotResilientLocked();
        const state = normalizeState(before);
        if (state.loginRequired) return { ...state, ok: false };
        const isFavorite = actionName === 'favorite';
        let target = null;
        if (actionName === 'volume') {
          const requested = Number(context && context.value);
          if (!Number.isFinite(requested) || requested < 0 || requested > 1) {
            return { ...state, ok: false, action: actionName, status: 400, code: 'invalid-volume', error: '音量必须在 0 到 1 之间' };
          }
          target = requested;
        } else if (actionName === 'volumeUp' || actionName === 'volumeDown') {
          target = Number.isFinite(before.volume)
            ? Math.max(0, Math.min(1, before.volume + (actionName === 'volumeUp' ? 0.1 : -0.1))) : null;
        }
        if (isFavorite ? typeof before.favorite !== 'boolean' : target === null || !Number.isFinite(before.volume)) {
          return {
            ...state, ok: false, action: actionName,
            code: isFavorite ? 'control-unavailable' : 'volume-unavailable',
            error: isFavorite ? '官网暂未提供此控件' : '官网暂未提供可调节的音量控件'
          };
        }
        if (isFavorite) {
          const result = await runPageAction('/* op:extra */', pageExtra, { args: [actionName, target] });
          if (result?.ok) {
            const end = now() + 1800;
            do {
              const after = await readSnapshotResilientLocked();
              if (after.mid !== before.mid) break;
              if (after.favorite === !before.favorite) {
                return {
                  ...normalizeState(after),
                  ok: true,
                  action: actionName,
                  code: null,
                  error: null,
                  isFavorite: after.favorite,
                  favorite: after.favorite
                };
              }
              await sleep(Math.max(1, pollMs));
            } while (now() < end);
          }
          return { ...state, ok: false, action: actionName, code: 'control-not-verified', error: 'QQ 官网未确认这项操作已生效' };
        }
        const VOLUME_TOLERANCE = 0.01;
        const sameTrack = after => after && after.mid === before.mid;
        if (Math.abs(before.volume - target) <= VOLUME_TOLERANCE) {
          return { ...state, ok: true, action: actionName, code: null, error: null, verified: true, unchanged: true, volume: before.volume };
        }
        let coord = target;
        let previousVolume = before.volume;
        let last = before;
        const points = [];
        for (let attempt = 0; attempt < 5; attempt++) {
          const result = await runPageAction('/* op:extra */', pageExtra, { args: [actionName, coord] });
          if (!result?.ok) {
            return { ...state, ok: false, action: actionName, code: 'volume-unavailable', error: '官网暂未提供可调节的音量控件' };
          }
          let after = last;
          const end = now() + volumeSettleMs;
          do {
            await sleep(Math.max(1, pollMs));
            after = await readSnapshotResilientLocked();
            if (!sameTrack(after)) break;
            if (Number.isFinite(after.volume) && (previousVolume === null || Math.abs(after.volume - previousVolume) > 0.0005)) break;
          } while (now() < end);
          if (!sameTrack(after)) {
            return { ...normalizeState(after), ok: false, action: actionName, code: 'track-changed', error: '播放的歌曲已改变，音量未确认' };
          }
          last = after;
          if (!Number.isFinite(after.volume)) {
            return { ...state, ok: false, action: actionName, code: 'volume-not-verified', error: 'QQ 官网未确认音量已改变', volume: null };
          }
          points.push({ c: coord, v: after.volume });
          if (Math.abs(after.volume - target) <= VOLUME_TOLERANCE) {
            return {
              ...normalizeState(after),
              ok: true, action: actionName, code: null, error: null, verified: true, volume: after.volume
            };
          }
          previousVolume = after.volume;
          let next;
          if (points.length >= 2) {
            const a = points[points.length - 2];
            const b = points[points.length - 1];
            const dc = b.c - a.c;
            const dv = b.v - a.v;
            if (Math.abs(dc) > 0.0001 && Math.abs(dv) > 0.01) next = b.c + (target - b.v) / (dv / dc);
          }
          if (!Number.isFinite(next)) next = coord + (target - after.volume);
          next = Math.max(0, Math.min(1, next));
          if (Math.abs(next - coord) < 0.004) next = Math.max(0, Math.min(1, coord + (target > after.volume ? 0.02 : -0.02)));
          coord = next;
        }
        if (Number.isFinite(last.volume) && Math.abs(last.volume - target) <= 0.02) {
          return { ...normalizeState(last), ok: true, action: actionName, code: null, error: null, verified: true, volume: last.volume };
        }
        return {
          ...normalizeState(last),
          ok: false, action: actionName,
          code: 'volume-not-verified', error: 'QQ 官网未确认音量已改变',
          volume: Number.isFinite(last.volume) ? last.volume : null
        };
      }
      if (actionName === 'pause') return await actionPauseLocked();
      if (actionName === 'play') {
        if (context && context.inPlace === true) return await resumeInPlace();
        // /api/play 的选曲首播自带 officialPromptClick 上下文，沿用原流程；
        // 播放坞“播放”等直接调用在这里补上同一套受控官方提示点击。
        if (!(context && context.officialPromptClick === true) && canAutoClickOfficialPrompt()) {
          let snap = null;
          try {
            snap = await readSnapshotResilientLocked();
          } catch (error) {
            if (isTransportError(error) || error.code === 'page-closed') throw error;
            snap = null;
          }
          if (snap) {
            const state = normalizeState(snap, { action: actionName });
            if (!state.loginRequired && !snap.flags.restricted && !snap.flags.playbackError &&
                !state.playing && snap.userActivated !== true && firstPlayBlocked(snap)) {
              const targetMid = isValidMid(snap.mid) ? snap.mid : lastMid;
              if (isValidMid(targetMid)) {
                return await activateFirstPlayTargetLocked(targetMid, { action: actionName });
              }
            }
          }
        }
        return await actionPlayLocked(context || {});
      }
      if (actionName === 'next' || actionName === 'prev') return await actionStepLocked(actionName);
      const snap = await readSnapshotResilientLocked();
      const state = normalizeState(snap);
      if (state.loginRequired || snap.flags.restricted || snap.flags.playbackError) {
        return { ...state, ok: false, action: 'toggle' };
      }
      if (state.playing) {
        const result = await actionPauseLocked();
        return { ...result, action: 'toggle', toggleDirection: 'pause' };
      }
      if (canAutoClickOfficialPrompt() && snap.userActivated !== true && firstPlayBlocked(snap)) {
        const targetMid = isValidMid(snap.mid) ? snap.mid : lastMid;
        if (isValidMid(targetMid)) {
          const result = await activateFirstPlayTargetLocked(targetMid, { action: 'toggle' });
          return { ...result, action: 'toggle', toggleDirection: 'play' };
        }
      }
      const result = await actionPlayLocked();
      return { ...result, action: 'toggle', toggleDirection: 'play' };
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') {
        await dropSessionLocked();
        return baseState({
          action: actionName,
          ok: false,
          running: false,
          code: 'browser-disconnected',
          error: '专用浏览器连接中断，操作结果未确认'
        });
      }
      return baseState({
        action: actionName,
        ok: false,
        code: error.code || 'action-failed',
        error: error.message || '操作失败'
      });
    }
  }

  async function reconnectLocked() {
    if (!enabled) return disabledState({ action: 'reconnect' });
    if (!session && !started && !lastMid) {
      return baseState({ action: 'reconnect', code: 'not-started', error: 'QQ 官方网页后台控制未启动' });
    }
    if (preserveDocument) {
      if (!session || !session.isAlive()) {
        return baseState({
          action: 'reconnect',
          ok: false,
          running: false,
          code: 'browser-disconnected',
          error: '有界面播放器连接已断开'
        });
      }
      try {
        const snap = await readSnapshotResilientLocked();
        if (snap.__wrongPage) throw new QQWebError('wrong-page', '官网页面跳转到了播放器以外');
        if (!snap.pageReady) throw new QQWebError('page-not-ready', '官网播放器尚未加载完成');
        const state = normalizeState(snap, { action: 'reconnect' });
        return { ...state, ok: true, reconnected: true, reusedSession: true, sameDocument: true };
      } catch (error) {
        return baseState({
          action: 'reconnect',
          ok: false,
          running: Boolean(session && session.isAlive()),
          code: error.code || 'reconnect-failed',
          error: error.message || '有界面播放器状态读取失败'
        });
      }
    }
    try {
      await reconnectInternalLocked({ settle: true });
      started = true;
      if (!lastMid) {
        return {
          ok: true,
          action: 'reconnect',
          reconnected: true,
          connected: true,
          browser: sessionName,
          reconnects: reconnectCount,
          code: 'no-track'
        };
      }
      const snap = await readSnapshotResilientLocked();
      const state = normalizeState(snap, { action: 'reconnect' });
      return { ...state, ok: true, reconnected: true, reconnects: reconnectCount };
    } catch (error) {
      if (isTransportError(error) || error.code === 'page-closed') await dropSessionLocked();
      return baseState({
        action: 'reconnect',
        ok: false,
        code: error.code || 'reconnect-failed',
        error: error.message || '专用浏览器重连失败'
      });
    }
  }

  async function closeLocked() {
    if (session) {
      try { await session.close(); } catch {}
    }
    session = null;
    sessionName = '';
    started = false;
    connectionState = 'stopped';
    lastMid = null;
    lastUrl = null;
    lastDocumentId = null;
    lastLoggedIn = null;
    lastPlayMode = null;
    return { ok: true, closed: true };
  }

  function diagnosticsLocked() {
    const info = session && typeof session.info === 'function' ? session.info() : null;
    return {
      adapter: 'qq-web',
      enabled,
      started,
      connected: Boolean(session && session.isAlive()),
      connectionState,
      reconnects: reconnectCount,
      lastErrorCode,
      lastMid: lastMid || null,
      browser: sessionName || '',
      targetId: info && info.targetId ? info.targetId : null,
      documentId: lastDocumentId,
      documentChanges,
      loggedIn: lastLoggedIn,
      playMode: lastPlayMode,
      preserveDocument,
      pid: info && info.pid ? info.pid : null
    };
  }

  async function capsLocked() {
    const browser = resolveRuntimeBrowser();
    const profile = profileDir ? profileCheck() : { ok: false, code: 'profile-required' };
    return {
      adapter: 'qq-web',
      label: 'QQ 官方网页后台控制',
      mode: 'opt-in',
      defaultEnabled: false,
      enabled: Boolean(enabled),
      available: Boolean(browser && browser.path),
      profileConfigured: Boolean(profileDir),
      profileSafe: Boolean(profile.ok),
      browser: (browser && browser.name) || '',
      login: lastLoggedIn === false ? 'logged-out' : (lastLoggedIn === true ? 'logged-in' : 'unknown'),
      capabilities: {
        status: 'opt-in',
        transport: 'conditional',
        timeline: 'conditional',
        pauseResume: 'conditional',
        selectTrack: 'conditional',
        reconnect: 'opt-in',
        seek: true,
        mode: true,
        volume: options.extraControls === true,
        queue: true,
        accountPlaylists: true,
        fallbackToNetease: false
      },
      notes: [
        '默认关闭，必须显式启用并提供项目专用浏览器配置。',
        '登录由同一专用浏览器配置保存，后续启动自动复用；失效时才需要重新登录。',
        allowOfficialPromptClick
          ? 'Chrome 专用 QQ 窗口在官网自动播放提示出现时，只点击官方“开始播放”按钮一次；不置前窗口、不绕过浏览器限制。'
          : '首次播放若被浏览器拦截，需在电脑专用窗口手动点一次播放；不模拟输入或绕过限制。',
        '只读页面公开文本与标准媒体状态，不读取凭据、Cookie、令牌或二维码；不回落网易云。'
      ]
    };
  }

  return {
    id: 'qq-web',
    start: () => enqueue(startLocked),
    select: (mid, context = {}) => enqueue(() => selectLocked(mid, context)),
    selectTrack: (mid, context = {}) => enqueue(() => selectLocked(mid, context)),
    status: () => enqueue(statusLocked),
    act: (action, context = {}) => enqueue(() => actLocked(action, context)),
    setVolume: (value) => enqueue(() => actLocked('volume', { value })),
    officialPromptClickEnabled: () => allowOfficialPromptClick,
    seek: (position, expectedMid) => enqueue(() => seekLocked(position, expectedMid)),
    queue: () => enqueue(queueLocked),
    selectQueueIndex: (index) => enqueue(() => selectQueueIndexLocked(index)),
    queuePlay: (index) => enqueue(() => queuePlayLocked(index)),
    queueAddNext: (song) => enqueue(() => queueMutationLocked('add-next', song)),
    queueMove: (from, to) => enqueue(() => queueMutationLocked('move', { from, to })),
    accountPlaylists: () => readEnqueue(accountPlaylistsLocked),
    accountPlaylist: (id) => readEnqueue(() => accountPlaylistLocked(id)),
    reconnect: () => enqueue(reconnectLocked),
    close: () => enqueue(closeLocked),
    caps: () => capsLocked(),
    diagnostics: () => diagnosticsLocked()
  };
}

module.exports = {
  OFFICIAL_ORIGIN,
  PLAYER_PATH,
  createQQWebAdapter,
  normalizeBaseUrl,
  isValidMid,
  snapshotExpression,
  actionExpression,
  selectQueueExpression,
  resetShuffleExpression,
  repairStaleShuffleExpression,
  startupAudioHoldExpression,
  officialPromptExpression,
  dismissTrialNoticeExpression,
  activateOfficialPromptExpression,
  backupActivationQueueExpression,
  restoreActivationQueueExpression,
  seekExpression,
  queueExpression,
  selectQueueIndexExpression,
  queueAddNextExpression,
  queueMoveExpression,
  pageQueueMutation,
  accountPlaylistsExpression,
  accountPlaylistExpression,
  pageSnapshot,
  pageDismissTrialNotice,
  pageActivateOfficialPrompt,
  pagePause,
  pagePlay,
  pageStartupAudioHold,
  pageNext,
  pagePrev,
  pageSelectQueue,
  pageExpandStoredQueue,
  pageResetShuffle,
  pageFetchTrackInfo,
  pageStoredQueue,
  trackInfoExpression,
  storedQueueExpression,
  pageSeek,
  pageCycleMode,
  pageExtra,
  pageQueue,
  pageSelectQueueIndex,
  pageAccountPlaylists,
  pageAccountPlaylist,
  QQWebError
};
