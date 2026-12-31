'use strict';
// 手机端界面逻辑：与电脑端同一个网页，安卓壳里也用这一套。
const $ = id => document.getElementById(id);
// 播放与播放模式图标来自 Lucide（https://lucide.dev，ISC License）。
const TOGGLE_PLAY_SVG = "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z\" /></svg>";
const TOGGLE_PAUSE_SVG = "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"14\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\" /><rect x=\"5\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\" /></svg>";
function setToggleGlyph(glyph) {
  const btn = $('toggle');
  if (!btn || btn.dataset.glyph === glyph) return;
  btn.dataset.glyph = glyph;
  btn.innerHTML = (glyph === '⏸' ? TOGGLE_PAUSE_SVG : TOGGLE_PLAY_SVG) +
    `<span class="state-glyph" aria-hidden="true">${glyph === '⏸' ? '⏸' : '▶'}</span>`;
}
const store = {
  get token() { return localStorage.getItem('token') || ''; },
  set token(v) { localStorage.setItem('token', v); },
  get platform() { return localStorage.getItem('platform') || 'ne'; },
  set platform(v) { localStorage.setItem('platform', v); },
  get playSource() {
    const v = localStorage.getItem('playSource');
    return v === 'ne' || v === 'qq' ? v : '';
  },
  set playSource(v) {
    if (v === 'ne' || v === 'qq') localStorage.setItem('playSource', v);
    else localStorage.removeItem('playSource');
  }
};

// 局域网多设备遥控：缩短轮询间隔，让另一台设备切歌/暂停后尽快同步到当前页面。
const WEB_POLL_MS = 500;
const FALLBACK_POLL_MS = 800;

const PLAY_MODES = {
  0: {
    name: '顺序播放',
    icon: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"m17 2 4 4-4 4\" /> <path d=\"M3 11v-1a4 4 0 0 1 4-4h14\" /> <path d=\"m7 22-4-4 4-4\" /> <path d=\"M21 13v1a4 4 0 0 1-4 4H3\" /></svg>"
  },
  1: {
    name: '单曲循环',
    icon: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"m17 2 4 4-4 4\" /> <path d=\"M3 11v-1a4 4 0 0 1 4-4h14\" /> <path d=\"m7 22-4-4 4-4\" /> <path d=\"M21 13v1a4 4 0 0 1-4 4H3\" /> <path d=\"M11 10h1v4\" /></svg>"
  },
  2: {
    name: '随机播放',
    icon: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"m18 14 4 4-4 4\" /> <path d=\"m18 2 4 4-4 4\" /> <path d=\"M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22\" /> <path d=\"M2 6h1.972a4 4 0 0 1 3.6 2.2\" /> <path d=\"M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45\" /></svg>"
  },
  3: {
    name: '心动模式',
    icon: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5\" /></svg>"
  }
};

let platform = store.platform;
let timer = null;
let busy = false;
let stateBusy = false;
let pendingForceTick = false;
let stateLoaded = false;
let stateEpoch = 0;
let stateReqSeq = 0;
let stateInFlight = 0;
let stateAbort = null;
let toastTimer = null;
let transportOn = false;
let caps = null;
let lastState = null;
let lastStateEpoch = -1;
let isSeeking = false;
let seekCommitLock = false;
let seekPending = 0;
let seekCommitSeq = 0;
let currentDuration = 0;
let activeView = '';
let mineRequest = null;
// 各查看视图（我的歌单 / 播放列表）分别记住窗口滚动位置，切换时互不继承；同一平台内独立保存。
const viewScrollPositions = new Map();
function viewScrollKey(view = activeView, p = platform) {
  return p + ':' + (view || 'search');
}
function rememberViewScroll(view = activeView) {
  if (view !== 'mine' && view !== 'queue') return;
  if (!$('detail').hidden) return;
  viewScrollPositions.set(viewScrollKey(view), Math.max(0, window.scrollY || 0));
}
function savedViewScroll(view) {
  const key = viewScrollKey(view);
  return viewScrollPositions.has(key) ? viewScrollPositions.get(key) : 0;
}
function restoreViewScroll(view) {
  if (view !== 'mine' && view !== 'queue') return;
  if (!$('detail').hidden) return;
  const maxY = Math.max(0, (document.documentElement.scrollHeight || 0) - window.innerHeight);
  const target = Math.max(0, Math.min(maxY, savedViewScroll(view)));
  cancelWindowScroll();
  if (Math.abs((window.scrollY || 0) - target) > 0.5) window.scrollTo(0, target);
}
// 个人歌单缓存只用于切换时立即显示；每次进入、切换、回到前台和停留查看时都在后台重新同步。
const MINE_REFRESH_MS = 5000;
const mineCache = { ne: null, qq: null };
let lastMineRefreshAt = 0;
let playRequestBusy = false;
let currentDetailAccount = false;
let guideSignature = '';
let playerReopenBusy = false;
let playerReopenMessage = '';
let playerReopenSignature = '';
let playTarget = store.playSource || null;
let dualActive = false;
let karaokePending = null;
let karaokeSource = null;
const karaokeErrorSeen = { ne: '', qq: '' };
let searchSeq = 0;
let searchAbort = null;
let searchMoreState = null;
let queueData = null;
let queueLoadSeq = 0;
let queueReorder = null;
let queueDragRaf = null;
let queueMoveBusy = false;
let queueFollowTimer = null;
let queueFollowGuard = null;
let localQueueActionAt = 0;
let queueView = null;
let queueWindowSyncRaf = 0;
let playlistWindow = null;
let playlistWindowSyncRaf = 0;
// 长队列只渲染当前视口附近的行，滚动时按块替换；完整歌曲数据仍保留在 queueData.items 中。
const QUEUE_ROW_HEIGHT = 60;
const QUEUE_CHUNK = 60;
const QUEUE_FULL_RENDER_LIMIT = 180;
// 歌单详情同样只渲染视口附近的行，避免上千首时首次渲染、滚动和点击都卡顿。
const PLAYLIST_ROW_HEIGHT = 60;
const PLAYLIST_CHUNK = 60;
const PLAYLIST_FULL_RENDER_LIMIT = 120;
// 其他端切歌后给页面一点反应时间，再在不打扰用户操作的前提下跟随到新的当前歌曲。
const QUEUE_FOLLOW_DELAY_MS = 400;
const QUEUE_LOCAL_ACTION_MS = 2500;
// 各平台最近一次已知的播放列表歌曲标识；null 表示尚未读取成功。
let queueKeys = { ne: null, qq: null };
let queueKeySeq = { ne: 0, qq: 0 };
let sheetReturnFocus = null;
let sheetPrevBodyOverflow = '';
let sheetPrevHtmlOverflow = '';
let modeIconKey = '';
let lastWheelAt = 0;
let lastTouchMoveAt = 0;
let activePointerCount = 0;
let activeTouchCount = 0;
let userScrollEpoch = 0;
let windowScrollAnim = null;
const SMOOTH_SCROLL_MIN_MS = 280;
const SMOOTH_SCROLL_MAX_MS = 720;

function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function cancelWindowScroll() {
  if (!windowScrollAnim) return;
  if (windowScrollAnim.raf) cancelAnimationFrame(windowScrollAnim.raf);
  windowScrollAnim = null;
}

// 页面级自动定位统一走可被用户操作打断的平滑滚动；跳转距离越长用时略增，但不会瞬移。
function animateWindowScrollTo(targetY, options = {}) {
  const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const to = Math.max(0, Math.min(maxY, Number(targetY) || 0));
  const from = window.scrollY || document.documentElement.scrollTop || 0;
  cancelWindowScroll();
  if (Math.abs(to - from) < 1) {
    if (Math.abs(to - from) > 0.01) window.scrollTo(0, to);
    if (typeof options.onScroll === 'function') options.onScroll();
    return;
  }
  if (options.instant || prefersReducedMotion()) {
    window.scrollTo(0, to);
    if (typeof options.onScroll === 'function') options.onScroll();
    return;
  }
  const distance = Math.abs(to - from);
  const duration = Math.min(SMOOTH_SCROLL_MAX_MS, Math.max(SMOOTH_SCROLL_MIN_MS, 260 + distance * 0.13));
  const startedAt = performance.now();
  const anim = { raf: 0 };
  windowScrollAnim = anim;
  const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const step = now => {
    if (windowScrollAnim !== anim) return;
    const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
    if (progress >= 1) {
      windowScrollAnim = null;
      window.scrollTo(0, to);
      if (typeof options.onScroll === 'function') options.onScroll();
      return;
    }
    window.scrollTo(0, from + (to - from) * ease(progress));
    if (typeof options.onScroll === 'function') options.onScroll();
    anim.raf = requestAnimationFrame(step);
  };
  anim.raf = requestAnimationFrame(step);
}

const QQ_PLAY_MODES = {
  0: '列表循环',
  1: '单曲循环',
  2: '随机播放',
  3: '顺序循环'
};

function headers(extra) {
  return Object.assign({ 'Content-Type': 'application/json' }, { 'x-token': store.token }, extra || {});
}

async function api(path, opt) {
  const res = await fetch(path, Object.assign({ headers: headers() }, opt || {}));
  if (res.status === 401) { showPair(); throw new Error('需要配对'); }
  return res.json();
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

function showPair() {
  clearTimeout(timer);
  timer = null;
  stateEpoch += 1;
  stateLoaded = false;
  lastState = null;
  lastStateEpoch = -1;
  dualActive = false;
  renderLoadingDock();
  $('pair').hidden = false;
}
function hidePair() { $('pair').hidden = true; }


function setToolbarActive(view) {
  if (view !== 'queue') {
    cancelQueueFollow();
    cancelWindowScroll();
  }
  if (view !== 'mine' && mineRequest) {
    try { mineRequest.abort(); } catch (_) {}
    mineRequest = null;
  }
  activeView = view;
  $('mine').classList.toggle('on', view === 'mine');
  $('mine').setAttribute('aria-expanded', String(view === 'mine'));
  $('queue').classList.toggle('on', view === 'queue');
  $('results').classList.toggle('mine-results', view === 'mine');
}

function platformCaps() {
  return (caps && caps[platform]) || {};
}

function isQQWebActive() {
  const q = lastState && lastState.qq;
  if (q && q.web && q.running) return true;
  const c = caps && caps.qq;
  return Boolean(c && c.webPlayer && q && q.web);
}

function schedulePoll() {
  clearTimeout(timer);
  timer = null;
  if (document.hidden || !store.token) return;
  const interval = isQQWebActive() ? WEB_POLL_MS : FALLBACK_POLL_MS;
  timer = setTimeout(() => {
    tick(false).finally(() => { schedulePoll(); });
  }, interval);
}

async function pair() {
  const code = ($('code').value || '').trim();
  if (!/^\d{6}$/.test(code)) { $('pairErr').textContent = '6 位数字'; return; }
  try {
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const j = await r.json();
    if (!j.ok) { $('pairErr').textContent = '配对码不正确'; return; }
    store.token = j.token;
    mineCache.ne = null;
    mineCache.qq = null;
    clearQueueCache();
    $('pairErr').textContent = '';
    $('code').value = '';
    stateEpoch += 1;
    stateLoaded = false;
    lastState = null;
    lastStateEpoch = -1;
    dualActive = false;
    renderLoadingDock();
    hidePair();
    void checkServerVersion();
    void checkServerUpdate();
    await loadCaps();
    syncBrowseTabUI();
    await tick(true);
    if (autoMineAllowed(platform)) void loadMine();
    schedulePoll();
  } catch (e) {
    $('pairErr').textContent = '连接失败';
  }
}

let serverUpdateVersion = '';
let serverPageVersion = '';
async function checkServerVersion() {
  if (!store.token) return;
  try {
    const r = await api('/api/health');
    const version = r && r.ok !== false && r.version ? String(r.version) : '';
    if (!version) return;
    if (serverPageVersion && version !== serverPageVersion) {
      location.reload();
      return;
    }
    serverPageVersion = version;
  } catch (_) {}
}

async function checkServerUpdate() {
  if (!store.token) return;
  try {
    const r = await api('/api/update');
    if (!r || r.ok !== true || r.updateAvailable !== true || !r.latestVersion) return;
    const banner = $('serverUpdate');
    const text = $('serverUpdateText');
    if (!banner || !text) return;
    const version = String(r.latestVersion);
    try {
      if (localStorage.getItem('server-update-dismissed') === version) return;
    } catch (_) {}
    serverUpdateVersion = version;
    text.textContent = '电脑端有新版本 ' + version + '，请在电脑上升级';
    banner.hidden = false;
  } catch (_) {}
}

async function loadCaps() {
  if (!store.token) return null;
  try {
    const r = await api('/api/caps');
    if (r && (r.ok || r.ne || r.qq)) {
      caps = r;
    }
    return caps;
  } catch (e) {
    return null;
  }
}

function updateTransport() {
  ['prev', 'toggle', 'next'].forEach(id => { $(id).disabled = !transportOn; });
}

function playModeName(modeVal, source) {
  const src = source || playTarget || platform;
  if (src === 'qq') {
    const m = Number(modeVal);
    return QQ_PLAY_MODES[m] || QQ_PLAY_MODES[0];
  }
  if (caps?.chrome && Number(modeVal) === 0) return '列表循环';
  const m = PLAY_MODES[modeVal] ? Number(modeVal) : 0;
  return PLAY_MODES[m].name;
}

function renderMode(modeVal, enabled, source) {
  const src = source || playTarget || platform;
  const btn = $('mode');
  if (!btn) return;
  const isQQ = src === 'qq';
  const m = isQQ
    ? (Number.isInteger(Number(modeVal)) && Number(modeVal) >= 0 && Number(modeVal) <= 3 ? Number(modeVal) : 0)
    : (PLAY_MODES[modeVal] ? Number(modeVal) : 0);
  const info = isQQ
    ? { name: QQ_PLAY_MODES[m], icon: (PLAY_MODES[m % 3] || PLAY_MODES[0]).icon }
    : { ...PLAY_MODES[m], name: playModeName(m, src) };
  const iconKey = isQQ ? 'q' + (m % 3) : 'n' + m;
  if (modeIconKey !== iconKey || !$('modeName')) {
    btn.innerHTML = info.icon + `<span class="mode-label sr-only" id="modeName">${esc(playModeName(m, src))}</span>`;
    modeIconKey = iconKey;
  }
  const name = isQQ ? QQ_PLAY_MODES[m] : info.name;
  const label = $('modeName');
  const labelText = enabled ? name : (isQQ ? '播控' : name);
  if (label && label.textContent !== labelText) label.textContent = labelText;
  if (btn.disabled !== !enabled) btn.disabled = !enabled;
  if (btn.dataset.mode !== String(m)) btn.dataset.mode = String(m);
  const aria = enabled ? '播放模式：' + name : '播放模式（不可用）';
  if (btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);
  const title = enabled ? name : '播放模式不可用';
  if (btn.title !== title) btn.title = title;
  btn.classList.toggle('on', Boolean(enabled && (isQQ ? true : m !== 0)));
}

function renderSoundSource(s) {
  const el = $('soundSource');
  const text = $('soundSourceText');
  const nePlaying = Boolean(s && s.ne && s.ne.playing === true);
  const qqPlaying = Boolean(s && s.qq && s.qq.playing === true);
  let source = 'none';
  let label = '电脑未在播放';
  let aria = '电脑正在发声的平台：无';
  if (nePlaying && qqPlaying) {
    source = 'both';
    label = '两边同时播放';
    aria = '警告：网易云与 QQ 音乐同时播放';
  } else if (qqPlaying) {
    source = 'qq';
    label = '电脑正在播放：QQ 音乐';
    aria = '电脑正在发声的平台：QQ 音乐';
  } else if (nePlaying) {
    source = 'ne';
    label = '电脑正在播放：网易云';
    aria = '电脑正在发声的平台：网易云';
  }
  el.dataset.source = source;
  el.setAttribute('aria-label', aria);
  if (text.textContent !== label) text.textContent = label;
}

function canReopenSource(source) {
  if (!caps || !caps.chrome || !caps.reopen || caps.reopen.supported !== true) return false;
  return Array.isArray(caps.reopen.sources) && caps.reopen.sources.includes(source);
}

function isClosedPlayerStatus(source, d) {
  if (!d || d.web !== true) return false;
  const code = d.code || '';
  if (source === 'netease') {
    return code === 'player-not-running' || (d.running === false && !d.ok && !d.loginRequired);
  }
  return code === 'player-not-running' || code === 'browser-disconnected' || code === 'browser-start-failed';
}

function renderPlayerReopen(d, source) {
  const panel = $('playerReopen');
  if (!panel) return;
  const chosen = source || (platform === 'ne' ? 'netease' : 'qq');
  const supported = canReopenSource(chosen);
  if (!supported || !d || !isClosedPlayerStatus(chosen, d)) {
    if (!panel.hidden) { panel.hidden = true; panel.innerHTML = ''; panel.dataset.source = ''; }
    playerReopenSignature = '';
    if (!playerReopenBusy) playerReopenMessage = '';
    return;
  }
  const name = chosen === 'netease' ? '网易云音乐' : 'QQ 音乐';
  const closedTitle = chosen === 'netease' ? '网易云窗口已关闭' : 'QQ 窗口已关闭';
  const ownerText = chosen === 'netease' ? '电脑上的网易云音乐专用' : '电脑上的 QQ 音乐专用';
  const statusText = playerReopenMessage || (playerReopenBusy ? '正在电脑上重开专用窗口…' : '窗口已关闭，等待重开');
  const sig = chosen + '|' + (d.code || '') + '|' + (playerReopenBusy ? 'busy' : 'idle') + '|' + statusText;
  if (playerReopenSignature === sig && !panel.hidden) return;
  playerReopenSignature = sig;
  panel.hidden = false;
  panel.dataset.kind = 'player';
  panel.dataset.source = chosen;
  panel.innerHTML = `
    <div class="guide-bar">
      <h2 class="guide-title" id="playerReopenTitle">${esc(closedTitle)}</h2>
      <div class="guide-actions">
        <button type="button" class="guide-action" id="playerReopenBtn" data-source="${chosen}" aria-label="重开 ${name}专用窗口"${playerReopenBusy ? ' disabled' : ''}>重开窗口</button>
        <button type="button" class="guide-more" id="playerReopenMore" aria-label="查看重开 ${name}窗口步骤">查看步骤</button>
      </div>
    </div>
    <div class="guide-details" id="playerReopenDetails" hidden>
      <p class="guide-lead">${esc(ownerText)} Chrome 窗口已关闭。点一次即可在电脑上重开同一个专用窗口，登录会继续沿用；不会自动播放或重试关闭前的歌曲。</p>
      <div class="guide-foot"><span class="guide-status" id="playerReopenStatus" role="status">${esc(statusText)}</span></div>
    </div>`;
  const btn = $('playerReopenBtn');
  if (btn) btn.onclick = () => { void reopenPlayer(chosen); };
  const more = $('playerReopenMore');
  if (more) more.onclick = () => openGuideSheet('重开 ' + name + '专用窗口', $('playerReopenDetails'), more);
}

async function reopenPlayer(source) {
  const apiSource = source === 'netease' ? 'netease' : (source === 'qq' ? 'qq' : '');
  if (!apiSource || playerReopenBusy) return;
  if (!canReopenSource(apiSource) || (lastState && !isClosedPlayerStatus(apiSource, apiSource === 'netease' ? lastState.ne : lastState.qq))) return;
  playerReopenBusy = true;
  playerReopenMessage = '正在电脑上重开专用窗口…';
  renderPlayerReopen(apiSource === 'netease' ? lastState?.ne : lastState?.qq, apiSource);
  try {
    const r = await api('/api/reopen', { method: 'POST', body: JSON.stringify({ source: apiSource }) });
    if (!r || !r.ok) {
      const msg = (r && r.error) || '重开失败，请在电脑上重新启动专用窗口';
      playerReopenMessage = msg;
      toast(msg);
      return;
    }
    const name = apiSource === 'netease' ? '网易云音乐' : 'QQ 音乐';
    const msg = r.reused ? `${name}专用窗口已在运行，无需重开` : `${name}专用窗口已重开，登录沿用`;
    playerReopenMessage = msg;
    toast(msg);
    await loadCaps();
    await tick(true);
    schedulePoll();
  } catch (e) {
    if (e && e.message !== '需要配对') {
      playerReopenMessage = '连接失败，请稍后再试';
      toast('连接失败');
    }
  } finally {
    playerReopenBusy = false;
    renderPlayerReopenState(lastState);
  }
}

function renderQQGuide(s, d) {
  const guide = $('qqGuide');
  if (platform !== 'qq' || !caps) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  const web = Boolean(d && d.web) || Boolean(caps.qq && caps.qq.webPlayer);
  if (!web) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  const code = d && d.code ? d.code : '';
  const notReadyCodes = ['player-not-running', 'player-unreachable', 'player-unauthorized', 'player-profile-mismatch', 'browser-disconnected', 'browser-start-failed', 'profile-required', 'unsafe-profile', 'profile-invalid', 'profile-unavailable', 'browser-not-found', 'closed'];
  let kind = '';
  if (!d || notReadyCodes.includes(code)) kind = 'player';
  else if (d.loginRequired || d.loggedIn === false || code === 'login-required') kind = 'login';
  if (!kind) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  if (kind === 'player' && canReopenSource('qq') && isClosedPlayerStatus('qq', d)) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  const sig = kind + '|' + code + '|' + (d && d.title ? 't' : '') + '|' + (d && d.playing ? 'p' : '') + '|' + (caps?.chrome ? 'c' : 'e') + '|' + ((d && d.error) || '');
  if (guideSignature === sig && !guide.hidden) return;
  guideSignature = sig;
  guide.hidden = false;
  let title = '';
  let details = '';
  if (kind === 'player') {
    const reason = (d && d.error) || (code === 'player-not-running' ? '专用有界面 QQ 播放器未运行' : '专用 QQ 播放器尚未就绪');
    title = '请打开电脑 QQ 音乐播放器';
    details = `
      <p class="guide-lead">${esc(reason)}</p>
      <ol class="guide-steps">
        <li>在电脑上运行 <code>start.cmd</code>，打开专用 QQ 音乐窗口。</li>
        <li>窗口打开后会自动连接，手机无需重新配对。</li>
      </ol>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">等待专用播放器运行</span></div>`;
  } else {
    title = '登录 QQ 音乐';
    details = `
      <p class="guide-lead">QQ 音乐需要登录才能播放歌单和歌曲。只需第一次登录，之后由同一个专用浏览器配置保存，下次启动直接沿用。</p>
      <ol class="guide-steps">
        <li>在电脑已打开的专用 Chrome 窗口，点击 QQ 音乐官网的“登录”。</li>
        <li>用 QQ 或微信扫码完成登录（二维码只在电脑官网显示，不会发送或保存）。</li>
        <li>登录完成后这里会自动识别，无需重启服务或重新配置。</li>
      </ol>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">等待登录…</span></div>`;
  }
  guide.innerHTML = `
    <div class="guide-bar">
      <h2 class="guide-title" id="qqGuideTitle">${esc(title)}</h2>
      <div class="guide-actions">
        <button type="button" class="guide-refresh" id="qqGuideRefresh">重新检测</button>
        <button type="button" class="guide-more" id="qqGuideMore" aria-label="查看步骤">查看步骤</button>
      </div>
    </div>
    <div class="guide-details" id="qqGuideDetails" hidden>${details}</div>`;
  guide.dataset.kind = kind;
  bindGuideRefresh();
  const more = $('qqGuideMore');
  if (more) more.onclick = () => openGuideSheet(title, $('qqGuideDetails'), more);
}

function bindGuideRefresh() {
  const btn = $('qqGuideRefresh');
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true;
    await loadCaps();
    await tick(true);
    schedulePoll();
    const again = $('qqGuideRefresh');
    if (again) again.disabled = false;
  };
}


function cancelPendingSearch() {
  searchSeq++;
  if (searchAbort) {
    try { searchAbort.abort(); } catch (_) {}
    searchAbort = null;
  }
}

function clearResultsBusy() {
  const results = $('results');
  results.setAttribute('aria-busy', 'false');
  if (results.querySelector('.search-loading')) results.innerHTML = '';
}

function syncBrowseTabUI() {
  [...document.querySelectorAll('.tab')].forEach(b => {
    const on = b.dataset.platform === platform;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('q').placeholder = '搜歌曲、歌单或链接';
}

function autoMineAllowed(p = platform) {
  if (p === 'qq') {
    if (!platformCaps().webPlayer) return false;
    const q = lastState && lastState.qq;
    if (q && (q.loginRequired || q.loggedIn === false || q.code === 'login-required')) return false;
  }
  return true;
}

function setPlatform(p, options = {}) {
  if (p !== 'ne' && p !== 'qq') p = 'ne';
  rememberViewScroll(activeView);
  const autoMine = options.autoMine !== false;
  let autoMineStarted = false;
  const startAutoMine = () => {
    if (!autoMine || autoMineStarted || platform !== p) return;
    if (p === 'qq' && !stateLoaded) return;
    autoMineStarted = true;
    if (!autoMineAllowed(p)) return;
    void loadMine();
  };
  platform = p; store.platform = p;
  syncBrowseTabUI();
  cancelPendingSearch();
  cancelSearchMore();
  if (mineRequest) {
    try { mineRequest.abort(); } catch (_) {}
    mineRequest = null;
  }
  queueData = null;
  $('results').innerHTML = '';
  $('results').classList.remove('mine-results');
  $('results').setAttribute('aria-busy', 'false');
  $('detail').hidden = true;
  $('detail').innerHTML = '';
  $('results').hidden = false;
  currentDetailAccount = false;
  setToolbarActive('');
  guideSignature = '';
  playerReopenSignature = '';
  playerReopenMessage = '';
  startAutoMine();
  if (stateLoaded && lastState && lastStateEpoch === stateEpoch) renderState(lastState);
  else if (!stateLoaded) renderLoadingDock();
  else if (!lastState) renderSoundSource(null);
  loadCaps().finally(() => {
    tick(true).finally(() => { startAutoMine(); schedulePoll(); });
  });
}

function mmss(v) {
  v = Math.max(0, Math.floor(Number(v) || 0));
  return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0');
}

function updateSeekFill() {
  const seek = $('seek');
  const max = Number(seek.max) || 100;
  const value = Number(seek.value) || 0;
  const pct = Math.max(0, Math.min(100, max > 0 ? (value / max) * 100 : 0));
  seek.style.setProperty('--seek-fill', pct.toFixed(2) + '%');
}

function renderProgress(source, d) {
  const seek = $('seek');
  const c = (caps && source && caps[source]) || {};
  const isQQWeb = source === 'qq' && Boolean(c.webPlayer || (d && d.web));
  const previewOnly = isQQWeb && Boolean(d && d.notice === 'preview-only');
  const showTime = Boolean(source && d && d.ok && d.duration > 0);
  const timeVisibility = showTime ? '' : 'hidden';
  if ($('pos').style.visibility !== timeVisibility) $('pos').style.visibility = timeVisibility;
  if ($('dur').style.visibility !== timeVisibility) $('dur').style.visibility = timeVisibility;
  const canSeek = source === 'ne'
    ? Boolean(c.seek) && Boolean(d && d.ok && d.duration > 0 && d.seekable !== false)
    : (source === 'qq' && isQQWeb && Boolean(c.seek) && Boolean(d && d.duration > 0 && d.ok && d.loggedIn === true && d.seekable !== false && !previewOnly));

  if (source && d && d.ok && d.duration > 0) {
    currentDuration = Number(d.duration);
    const durText = mmss(d.duration);
    if ($('dur').textContent !== durText) $('dur').textContent = durText;
    const maxText = String(Math.max(1, Math.floor(currentDuration)));
    if (seek.max !== maxText) seek.max = maxText;
    if (!isSeeking && !seekCommitLock) {
      const clampedPos = Math.min(currentDuration, Math.max(0, Number(d.position || 0)));
      const posText = mmss(clampedPos);
      if ($('pos').textContent !== posText) $('pos').textContent = posText;
      const valText = String(Math.floor(clampedPos));
      if (seek.value !== valText) seek.value = valText;
    }
    if (seek.disabled !== !canSeek) seek.disabled = !canSeek;
    if (canSeek) {
      if (seek.getAttribute('aria-label') !== '播放进度') seek.setAttribute('aria-label', '播放进度');
      if (seek.title !== '拖动调整进度') seek.title = '拖动调整进度';
    } else if (previewOnly) {
      if (seek.getAttribute('aria-label') !== '播放进度，试听片段不可拖动') seek.setAttribute('aria-label', '播放进度，试听片段不可拖动');
      if (seek.title !== '试听片段不支持拖动进度') seek.title = '试听片段不支持拖动进度';
    } else {
      if (seek.getAttribute('aria-label') !== '播放进度，只读') seek.setAttribute('aria-label', '播放进度，只读');
      if (seek.title !== '只读') seek.title = '只读';
    }
  } else {
    currentDuration = 0;
    isSeeking = false;
    if ($('pos').textContent !== '--:--') $('pos').textContent = '--:--';
    if ($('dur').textContent !== '--:--') $('dur').textContent = '--:--';
    if (seek.max !== '100') seek.max = '100';
    if (seek.value !== '0') seek.value = '0';
    if (!seek.disabled) seek.disabled = true;
    if (seek.getAttribute('aria-label') !== '播放进度不可用') seek.setAttribute('aria-label', '播放进度不可用');
    if (seek.title !== '') seek.title = '';
  }
  updateSeekFill();
  renderLyrics(source, d, canSeek);
}

let volumePanelOpen = false;
let volumeAdjusting = false;
let volumeTouchId = null;
let volumeTouchActive = false;
let volumePointerId = null;
let volumePointerActive = false;
let volumeSource = '';
let volumeAvailable = false;
let volumeActual = null;
let volumeCommitBusy = false;
let volumeCommitPending = null;
let volumePanelCloseTimer = null;
const VOLUME_MAX_ATTEMPTS = 2;
const VOLUME_RETRY_DELAY_MS = 180;

function clampVolumeValue(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
}

function volumeInfoFor(source, state) {
  const src = source === 'qq' || source === 'ne' ? source : '';
  const d = src && state ? state[src] : null;
  const c = (caps && src && caps[src]) || {};
  const raw = d ? d.volume : null;
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : null;
  let available = Boolean(src) && Boolean(c.volume) && value !== null;
  if (available && src === 'qq') {
    available = Boolean(d.ok || d.running) && (d.web === true ? (d.loggedIn !== false && !d.loginRequired) : true);
  } else if (available && src === 'ne') {
    available = Boolean(d.ok || d.running);
  }
  return { source: src, available, value };
}

function setVolumeDisplay(value, options = {}) {
  const v = clampVolumeValue(value);
  if (v === null) return;
  const range = $('volumeRange');
  const pct = Math.round(v * 100);
  if (range) {
    if (options.updateInput !== false && range.value !== String(pct)) range.value = String(pct);
    range.style.setProperty('--vol-fill', pct.toFixed(2) + '%');
  }
  const slider = $('volumeSlider');
  if (slider) slider.style.setProperty('--vol-fill', pct.toFixed(2) + '%');
  const label = $('volumeValue');
  if (label && label.textContent !== pct + '%') label.textContent = pct + '%';
  const btn = $('volume');
  if (btn) {
    const aria = '音量：' + pct + '%';
    if (btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);
    if (btn.title !== '调节音量') btn.title = '调节音量';
  }
}

function renderVolume(source, d) {
  const btn = $('volume');
  const range = $('volumeRange');
  const valueEl = $('volumeValue');
  if (!btn || !range) return;
  const state = source ? { [source]: d } : null;
  const info = volumeInfoFor(source, state);
  const sourceChanged = info.source !== volumeSource;
  volumeSource = info.source;
  volumeAvailable = info.available;
  if (sourceChanged) {
    volumeAdjusting = false;
    volumeTouchActive = false;
    volumeTouchId = null;
    volumePointerActive = false;
    volumePointerId = null;
    volumeCommitPending = null;
    volumeActual = null;
  }
  if (!info.available) {
    volumeActual = null;
    setVolumePanelOpen(false, { restoreFocus: false });
    btn.disabled = true;
    if (btn.getAttribute('aria-label') !== '音量不可用') btn.setAttribute('aria-label', '音量不可用');
    if (btn.title !== '当前播放器音量不可调') btn.title = '当前播放器音量不可调';
    range.disabled = true;
    if (range.value !== '0') range.value = '0';
    range.style.setProperty('--vol-fill', '0%');
    const slider = $('volumeSlider');
    if (slider) slider.style.setProperty('--vol-fill', '0%');
    if (valueEl && valueEl.textContent !== '--') valueEl.textContent = '--';
    return;
  }
  btn.disabled = false;
  range.disabled = false;
  if (sourceChanged || (!volumeAdjusting && !volumeCommitBusy)) volumeActual = info.value;
  if ((sourceChanged || (!volumeAdjusting && !volumeCommitBusy)) && volumeActual !== null) {
    setVolumeDisplay(volumeActual, { updateInput: true });
  }
  btn.setAttribute('aria-expanded', String(volumePanelOpen));
}

function restoreActualVolume() {
  if (volumeActual !== null) setVolumeDisplay(volumeActual, { updateInput: true });
}

function positionVolumePanel() {
  const panel = $('volumePanel');
  const btn = $('volume');
  if (!panel || !btn || panel.hidden) return;
  const b = btn.getBoundingClientRect();
  const panelWidth = panel.offsetWidth;
  const panelHeight = panel.offsetHeight;
  const margin = 8;
  const anchorX = b.left + b.width / 2;
  const maxLeft = Math.max(margin, window.innerWidth - panelWidth - margin);
  const left = Math.min(Math.max(margin, anchorX - panelWidth / 2), maxLeft);
  let top = b.top - panelHeight - 8;
  if (top < margin) top = margin;
  panel.style.left = Math.round(left) + 'px';
  panel.style.top = Math.round(top) + 'px';
  panel.style.setProperty('--vol-anchor-x', Math.round(anchorX - left) + 'px');
}

function setVolumePanelOpen(open, options = {}) {
  if (open && !volumeAvailable) return;
  if (volumePanelOpen === open) return;
  const activeBefore = document.activeElement;
  volumePanelOpen = open;
  const dock = $('playerDock');
  if (dock) dock.classList.toggle('volume-open', open);
  const panel = $('volumePanel');
  const btn = $('volume');
  if (btn) {
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', String(open));
  }
  if (open) {
    if (volumePanelCloseTimer) {
      clearTimeout(volumePanelCloseTimer);
      volumePanelCloseTimer = null;
    }
    if (panel) {
      const wasHidden = panel.hidden;
      panel.hidden = false;
      if (wasHidden) {
        panel.classList.remove('open');
        positionVolumePanel();
        void panel.offsetWidth;
      } else {
        positionVolumePanel();
      }
      panel.classList.add('open');
    }
    if (!volumeAdjusting && !volumeCommitBusy && volumeActual !== null) setVolumeDisplay(volumeActual, { updateInput: true });
    const range = $('volumeRange');
    if (range && !range.disabled) {
      try { range.focus({ preventScroll: true }); } catch (_) { try { range.focus(); } catch (_) {} }
    }
    return;
  }
  volumeTouchActive = false;
  volumeTouchId = null;
  volumePointerActive = false;
  volumePointerId = null;
  if (volumeAdjusting) {
    volumeAdjusting = false;
    restoreActualVolume();
  }
  if (panel) {
    panel.classList.remove('open');
    if (!panel.hidden) {
      if (volumePanelCloseTimer) clearTimeout(volumePanelCloseTimer);
      const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      volumePanelCloseTimer = setTimeout(() => {
        volumePanelCloseTimer = null;
        if (!volumePanelOpen && panel) panel.hidden = true;
      }, reduceMotion ? 0 : 220);
    }
  }
  if (options.restoreFocus !== false && btn && !btn.disabled) {
    const focusInside = Boolean(activeBefore && (activeBefore === btn || (panel && panel.contains(activeBefore))));
    const focusLoose = !activeBefore || activeBefore === document.body || activeBefore === document.documentElement;
    if (focusInside || focusLoose) {
      try { btn.focus({ preventScroll: true }); } catch (_) { try { btn.focus(); } catch (_) {} }
    }
  }
}

function closeVolumePanel(options) { setVolumePanelOpen(false, options); }

function previewVolumePercent(percent) {
  const v = clampVolumeValue(Number(percent) / 100);
  if (v === null) return;
  setVolumeDisplay(v, { updateInput: true });
}

async function commitVolume(rawValue) {
  const value = clampVolumeValue(rawValue);
  if (value === null) return;
  const source = playTarget;
  if (!stateLoaded || !source || dualActive || !volumeAvailable || volumeSource !== source) {
    restoreActualVolume();
    return;
  }
  volumeCommitPending = { source, value };
  if (volumeCommitBusy) return;
  volumeCommitBusy = true;
  stateEpoch += 1;
  const canContinue = job => !volumeCommitPending && job.source === playTarget && !dualActive &&
    volumeAvailable && volumeSource === job.source && !volumeAdjusting;
  try {
    while (volumeCommitPending) {
      const job = volumeCommitPending;
      volumeCommitPending = null;
      if (job.source !== playTarget || dualActive) break;
      let succeeded = false;
      let stopped = false;
      for (let attempt = 1; attempt <= VOLUME_MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 1) {
          if (!canContinue(job)) break;
          await new Promise(resolve => setTimeout(resolve, VOLUME_RETRY_DELAY_MS));
          if (!canContinue(job)) break;
        }
        let r = null;
        try {
          r = await api('/api/volume', { method: 'POST', body: JSON.stringify({ platform: job.source, volume: job.value }) });
        } catch (e) {
          if (e && e.message === '需要配对') { stopped = true; break; }
        }
        if (job.source !== playTarget || dualActive || volumeSource !== job.source) { stopped = true; break; }
        if (r && r.ok) {
          const actual = clampVolumeValue(r.volume);
          volumeActual = actual !== null ? actual : job.value;
          if (lastState && lastState[job.source]) lastState[job.source].volume = volumeActual;
          if (!volumeCommitPending && !volumeAdjusting) setVolumeDisplay(volumeActual, { updateInput: true });
          succeeded = true;
          break;
        }
        if (r && r.code === 'invalid-volume') { stopped = true; break; }
        // 失败不弹技术提示：自动重试一次；仍失败就把滑条退回原音量位置。
      }
      if (succeeded) {
        if (!volumeCommitPending) break;
        continue;
      }
      if (stopped || !volumeCommitPending) {
        if (!volumeCommitPending && !volumeAdjusting && job.source === playTarget) restoreActualVolume();
        if (!volumeCommitPending) break;
      }
    }
  } finally {
    volumeCommitBusy = false;
    if (!volumeAdjusting && !volumeCommitPending && volumeActual !== null) {
      setVolumeDisplay(volumeActual, { updateInput: true });
    }
    try { await tick(true); } catch (_) {}
  }
}

const lyricScroll = $('lyricsScroll');
const playerDock = $('playerDock');
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--dock-measured-h', `${playerDock.offsetHeight}px`);
}).observe(playerDock);
// 顶栏高度随安全区/宽窄布局变化，测出来给吸顶搜索框对齐用。
const topBarEl = document.querySelector('.top');
if (topBarEl) {
  const syncTopBarHeight = () => {
    const h = topBarEl.getBoundingClientRect().height;
    if (h > 0) document.documentElement.style.setProperty('--topbar-h', `${h}px`);
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncTopBarHeight).observe(topBarEl);
  syncTopBarHeight();
  window.addEventListener('resize', syncTopBarHeight);
}
let lyricTrack = null;
let lyricRequest = null;
let lyricLines = [];
let lyricKind = '';
let lyricBrowsing = false;
let lyricCurrent = -1;
let lyricBasePosition = 0;
let lyricBaseAt = 0;
let lyricRunning = false;
let lyricClockTimer = null;
let lyricClockResync = false;
let lyricCanSeek = false;
let lyricReadOnly = '';
let lyricSettle = null;
let lyricJumping = false;
let lyricFeedback = '';
let lyricFeedbackTone = 'quiet';
let lyricReturn = null;
let lyricCentered = false;
let lyricScrollMotion = null;
// null：跟随布局默认（宽屏打开歌词，手机收起）；true/false：用户手动展开/收起后的选择。
let lyricsUserChoice = null;
const LYRIC_RETURN_MS = 3000;
// 歌词比音频时间提前 0.6 秒切到下一句，减少画面慢半拍的感觉。
const LYRIC_LEAD_SECONDS = 0.6;
// 电脑读回的进度可能因整秒取整或缓存短时落后一点；同一次播放里不因这点回退把歌词跳回上一句。
const LYRIC_CLOCK_BACK_TOLERANCE = 3;

function stopLyricReturn() {
  clearTimeout(lyricReturn);
  lyricReturn = null;
}

function scheduleLyricReturn() {
  stopLyricReturn();
  lyricReturn = setTimeout(() => {
    lyricReturn = null;
    if (!lyricBrowsing) return;
    if (lyricJumping) { scheduleLyricReturn(); return; }
    followLyrics();
  }, LYRIC_RETURN_MS);
}

function setLyricsStatus(text, tone) {
  const p = $('lyricsStatus');
  if (p.textContent !== text) p.textContent = text;
  const head = p.parentElement;
  if (head) {
    const next = tone || (text ? 'info' : 'quiet');
    if (head.dataset.tone !== next) head.dataset.tone = next;
  }
}

function resetLyrics(track) {
  lyricRequest?.abort();
  lyricRequest = null;
  clearTimeout(lyricSettle);
  lyricSettle = null;
  stopLyricReturn();
  clearLyricClock();
  lyricRunning = false;
  lyricBasePosition = 0;
  lyricBaseAt = 0;
  lyricClockResync = false;
  stopLyricScrollMotion();
  lyricCentered = false;
  lyricTrack = track;
  lyricLines = [];
  lyricKind = '';
  lyricFeedback = '';
  lyricFeedbackTone = 'quiet';
  setLyricsStatus('', 'quiet');
  lyricBrowsing = false;
  lyricJumping = false;
  lyricCurrent = -1;
  lyricScroll.replaceChildren();
  lyricScroll.removeAttribute('data-kind');
  $('lyricsView').hidden = true;
  $('lyricsRetry').hidden = true;
  $('lyricsJump').hidden = true;
  $('lyricsJumpTime').textContent = '';
  $('lyricsPanel').dataset.state = 'idle';
}

function syncLyricScrollMetrics() {
  const view = $('lyricsView');
  const height = view && !view.hidden ? view.clientHeight : 0;
  if (height > 0) lyricScroll.style.setProperty('--lyrics-scroll-h', height + 'px');
}

function isWideLyricsLayout() {
  return Boolean(window.matchMedia && window.matchMedia('(min-width: 900px)').matches);
}

function applyLyricsLayoutDefault() {
  if (lyricsUserChoice !== null) return;
  const handle = $('lyricsHandle');
  if (!handle || handle.hidden) return;
  const want = isWideLyricsLayout();
  if (handle.getAttribute('aria-expanded') === String(want)) return;
  handle.setAttribute('aria-expanded', String(want));
  if (!want) resetLyrics(lyricTrack);
  renderProgress(playTarget, lastState?.[playTarget]);
}

async function loadLyrics() {
  const track = lyricTrack;
  const epoch = stateEpoch;
  const request = new AbortController();
  lyricRequest = request;
  $('lyricsRetry').hidden = true;
  $('lyricsPanel').dataset.state = 'loading';
  setLyricsStatus('正在读取歌词…', 'info');
  try {
    const data = await api(`/api/lyrics?platform=${track.source}&id=${encodeURIComponent(track.id)}`,
      { signal: request.signal });
    if (lyricRequest !== request) return;
    if (epoch !== stateEpoch) { lyricRequest = null; return; }
    if (!data.ok || data.source !== track.source || data.id !== track.id) throw new Error(data.error);
    lyricKind = data.kind;
    lyricLines = data.lines;
    lyricScroll.dataset.kind = lyricKind;
    $('lyricsPanel').dataset.state = lyricKind;
    lyricScroll.replaceChildren(...lyricLines.map(({ text }) => {
      const line = document.createElement('p');
      line.className = 'lyrics-line';
      line.textContent = text;
      return line;
    }));
    $('lyricsView').hidden = !lyricLines.length;
    syncLyricScrollMetrics();
    const statusText = lyricKind === 'empty' ? '这首歌没有歌词'
      : lyricKind === 'plain' ? '歌词没有时间标记' : lyricReadOnly;
    setLyricsStatus(statusText, lyricKind === 'empty' ? 'info' : 'quiet');
    updateCurrentLyric();
    scheduleLyricClock();
  } catch (_) {
    if (lyricRequest !== request) return;
    if (epoch !== stateEpoch) { lyricRequest = null; return; }
    $('lyricsPanel').dataset.state = 'error';
    setLyricsStatus('歌词暂时取不到', 'error');
    $('lyricsRetry').hidden = false;
  }
}

function karaokeInfo(source) {
  const k = lastState && lastState.karaoke;
  if (!k || k.supported === false) return null;
  const info = k[source];
  return info && typeof info === 'object' ? info : null;
}

function renderKaraoke(source) {
  const btn = $('karaokeToggle');
  if (!btn) return;
  const supported = Boolean(caps && caps.karaoke);
  const srcOk = source === 'ne' || source === 'qq';
  const visible = Boolean(supported && srcOk);
  if (btn.hidden !== !visible) btn.hidden = !visible;
  const info = visible ? karaokeInfo(source) : null;
  karaokeSource = visible ? source : null;
  const hiddenAttr = String(!visible);
  if (btn.getAttribute('aria-hidden') !== hiddenAttr) btn.setAttribute('aria-hidden', hiddenAttr);
  const tabIndex = visible ? 0 : -1;
  if (btn.tabIndex !== tabIndex) btn.tabIndex = tabIndex;
  const pending = visible && karaokePending && karaokePending.source === source ? karaokePending : null;
  const on = pending ? pending.target : Boolean(info && info.on);
  const checked = String(on);
  if (btn.getAttribute('aria-checked') !== checked) btn.setAttribute('aria-checked', checked);
  const disabled = visible && (!info || Boolean(pending));
  if (btn.disabled !== disabled) btn.disabled = disabled;
  btn.classList.toggle('is-busy', Boolean(pending));
  const title = on ? '切换到原唱' : '切换到伴唱';
  if (btn.title !== title) btn.title = title;
  if (srcOk) {
    const error = info && info.error ? String(info.error) : '';
    if (error !== karaokeErrorSeen[source]) {
      karaokeErrorSeen[source] = error;
      if (error) toast(error);
    }
  }
}

async function toggleKaraoke() {
  const source = karaokeSource;
  if (!source || karaokePending) return;
  const info = karaokeInfo(source);
  if (!caps || !caps.karaoke || !info) return;
  const target = !(info.on === true);
  karaokePending = { source, target };
  renderKaraoke(source);
  let snapshot = null;
  let errorText = '';
  try {
    const r = await api('/api/karaoke', { method: 'POST', body: JSON.stringify({ platform: source, on: target }) });
    if (r && r.ok === true) snapshot = r.karaoke || null;
    else {
      snapshot = (r && r.karaoke) || null;
      errorText = (r && r.error) || '伴唱切换失败，请重试';
    }
  } catch (_) {
    errorText = '伴唱切换失败，请检查连接';
  }
  if (snapshot && lastState) lastState.karaoke = snapshot;
  karaokePending = null;
  renderKaraoke(karaokeSource);
  const snapshotError = snapshot && snapshot[source] && snapshot[source].error;
  if (errorText && !snapshotError) toast(errorText);
  void tick(true);
}

function renderLyrics(source, state, canSeek) {
  const id = source === 'qq' ? state?.mid : state?.id;
  const available = Boolean(caps?.chrome && id && state?.ok && state.known !== false && !state.loginRequired &&
    (source !== 'qq' || state.loggedIn === true));
  const handle = $('lyricsHandle');
  const changed = !available || lyricTrack?.source !== source || lyricTrack.id !== String(id);
  if (changed && (available || lyricTrack)) resetLyrics(available ? { source, id: String(id) } : null);
  if (available && lyricsUserChoice === null && handle) {
    const want = isWideLyricsLayout() ? 'true' : 'false';
    if (handle.getAttribute('aria-expanded') !== want) handle.setAttribute('aria-expanded', want);
  }
  const open = available && Boolean(handle && handle.getAttribute('aria-expanded') === 'true');
  $('lyricsPanel').hidden = !open;
  playerDock.classList.toggle('lyrics-open', open);
  if (document.body) document.body.classList.toggle('lyrics-open', open);
  if (handle) {
    if (handle.hidden === available) handle.hidden = !available;
    const expanded = String(open);
    if (handle.getAttribute('aria-expanded') !== expanded) handle.setAttribute('aria-expanded', expanded);
    const dragLabel = open ? '向下拖动收起歌词' : '向上拖动展开歌词';
    if (handle.getAttribute('aria-label') !== dragLabel) handle.setAttribute('aria-label', dragLabel);
  }
  renderKaraoke(source);
  const forceBackward = lyricClockResync;
  lyricClockResync = false;
  if (!open) {
    lyricRunning = false;
    clearLyricClock();
    return;
  }
  const nowAt = performance.now();
  const running = state.playing === true && !isSeeking && !seekCommitLock;
  const wasRunning = lyricRunning;
  const effective = wasRunning ? lyricNowPosition() : lyricBasePosition;
  // 服务端快照可能是缓存值，或状态查询本身花了较久；播放中把快照年龄补回进度，避免歌词落后再回跳。
  const stateAgeMs = Math.max(0, Math.min(15000, Number(lastState && lastState.ageMs) || 0));
  const serverPos = Math.max(0, (Number(state.position) || 0) + (running ? stateAgeMs / 1000 : 0));
  let nextBase = serverPos;
  if (!forceBackward && wasRunning && running && serverPos < effective) {
    nextBase = effective - serverPos <= LYRIC_CLOCK_BACK_TOLERANCE ? effective : serverPos;
  }
  lyricBasePosition = nextBase;
  lyricBaseAt = nowAt;
  lyricRunning = running;
  const seekChanged = lyricCanSeek !== canSeek;
  lyricCanSeek = canSeek;
  lyricReadOnly = canSeek ? '' : state.notice === 'preview-only' ? '试听片段不可跳转' : '当前进度不可跳转';
  if (changed || !lyricRequest) void loadLyrics();
  if (lyricKind === 'timed') {
    const message = lyricFeedback || lyricReadOnly;
    setLyricsStatus(message, lyricFeedbackTone === 'error' ? 'error' : 'quiet');
    updateCurrentLyric();
    scheduleLyricClock();
    if (seekChanged && !lyricSettle) selectCenteredLyric();
    if (!canSeek) $('lyricsJump').hidden = true;
  } else {
    clearLyricClock();
  }
}

function stopLyricScrollMotion() {
  if (lyricScrollMotion) {
    cancelAnimationFrame(lyricScrollMotion.frame);
    lyricScrollMotion = null;
  }
  lyricScroll.classList.remove('is-smooth');
}

// 歌词换句时自己控制滚动时间，比浏览器默认的平滑滚动稍慢一点，便于看清换到哪一句。
function centerLyric(index, smooth = false) {
  const line = lyricScroll.children[index];
  if (!line) return;
  const target = Math.max(0, line.offsetTop + (line.offsetHeight - lyricScroll.clientHeight) / 2);
  stopLyricScrollMotion();
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const from = lyricScroll.scrollTop;
  const distance = target - from;
  if (!smooth || reduceMotion || Math.abs(distance) <= 1) {
    lyricScroll.scrollTop = target;
    return;
  }
  // 一句约半秒，离得越远稍慢一点，但最长不超过约 0.75 秒。
  const duration = Math.min(750, 460 + Math.abs(distance));
  const token = {};
  const scroll = lyricScroll;
  const startAt = performance.now();
  scroll.classList.add('is-smooth');
  const step = now => {
    if (!lyricScrollMotion || lyricScrollMotion.token !== token) return;
    const t = Math.min(1, Math.max(0, (now - startAt) / duration));
    const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    scroll.scrollTop = from + distance * eased;
    if (t < 1) {
      lyricScrollMotion.frame = requestAnimationFrame(step);
    } else {
      lyricScrollMotion = null;
      scroll.scrollTop = target;
      scroll.classList.remove('is-smooth');
    }
  };
  lyricScrollMotion = { token, frame: requestAnimationFrame(step) };
}

function clearLyricClock() {
  clearTimeout(lyricClockTimer);
  lyricClockTimer = null;
}

function lyricNowPosition() {
  if (!lyricRunning) return lyricBasePosition;
  return lyricBasePosition + Math.max(0, (performance.now() - lyricBaseAt) / 1000);
}

// 状态轮询间隔比一句歌词长时，靠本地时钟在下一句该亮起的时刻准时切句，不等到下一次轮询。
function scheduleLyricClock() {
  clearLyricClock();
  if (!lyricRunning || lyricKind !== 'timed' || !lyricLines.length || $('lyricsPanel').hidden) return;
  const pos = lyricNowPosition();
  const index = lyricLines.findLastIndex(line => line.time <= pos + LYRIC_LEAD_SECONDS);
  const next = lyricLines[index + 1];
  if (!next) return;
  const waitMs = Math.max(0, (next.time - LYRIC_LEAD_SECONDS - pos) * 1000) + 20;
  lyricClockTimer = setTimeout(() => {
    lyricClockTimer = null;
    updateCurrentLyric();
    scheduleLyricClock();
  }, waitMs);
}

function updateCurrentLyric(options = {}) {
  if (lyricKind !== 'timed') return;
  const index = lyricLines.findLastIndex(line => line.time <= lyricNowPosition() + LYRIC_LEAD_SECONDS);
  const changed = lyricCurrent !== index;
  if (changed) {
    lyricScroll.children[lyricCurrent]?.removeAttribute('aria-current');
    lyricScroll.children[index]?.setAttribute('aria-current', 'true');
    lyricCurrent = index;
  }
  if (lyricBrowsing) return;
  if (!changed && !options.force) return;
  const smooth = options.smooth !== undefined ? Boolean(options.smooth) : (changed && lyricCentered);
  centerLyric(Math.max(0, index), smooth);
  if (lyricScroll.children.length) lyricCentered = true;
}

function setLyricCapsuleTarget(el, line, jumpable) {
  if (!el) return;
  el.classList.toggle('is-jumpable', jumpable);
  if (!jumpable) {
    el.removeAttribute('role');
    el.removeAttribute('tabindex');
    el.removeAttribute('aria-label');
    el.removeAttribute('aria-disabled');
    return;
  }
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  const label = `跳到 ${mmss(line.time)}：${line.text}`;
  if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
  el.setAttribute('aria-disabled', String(lyricJumping));
}

function clearLyricCapsule(el) {
  if (!el) return;
  el.classList.remove('is-selected', 'is-jumpable');
  el.removeAttribute('role');
  el.removeAttribute('tabindex');
  el.removeAttribute('aria-label');
  el.removeAttribute('aria-disabled');
}

function selectCenteredLyric() {
  if (!lyricBrowsing) return;
  const center = lyricScroll.scrollTop + lyricScroll.clientHeight / 2;
  let selected = -1;
  let distance = Infinity;
  [...lyricScroll.children].forEach((line, index) => {
    const delta = Math.abs(line.offsetTop + line.offsetHeight / 2 - center);
    if (delta < distance) { selected = index; distance = delta; }
  });
  const prev = lyricScroll.querySelector('.lyrics-line.is-selected');
  const next = lyricScroll.children[selected] || null;
  const hadFocus = Boolean(prev && document.activeElement === prev);
  if (prev && prev !== next) clearLyricCapsule(prev);
  const jump = $('lyricsJump');
  const line = lyricLines[selected];
  const showJump = Boolean(line && lyricCanSeek && line.time < currentDuration);
  jump.dataset.index = String(selected);
  jump.hidden = true;
  const timeText = line ? mmss(line.time) : '';
  if ($('lyricsJumpTime').textContent !== timeText) $('lyricsJumpTime').textContent = timeText;
  if (!next) return;
  next.classList.add('is-selected');
  setLyricCapsuleTarget(next, line, showJump);
  if (hadFocus && prev !== next) (showJump ? next : lyricScroll).focus({ preventScroll: true });
  if (!showJump) return;
  // 右侧时间只是提示，放得下才显示；放不下时仍可点击选中的歌词胶囊跳转。
  jump.hidden = false;
  const range = document.createRange();
  range.selectNodeContents(next);
  const textRect = range.getBoundingClientRect();
  const jumpRect = jump.getBoundingClientRect();
  if (textRect.right > jumpRect.left - 6) jump.hidden = true;
}

function browseLyrics() {
  if (lyricKind !== 'timed' || lyricJumping) return;
  lyricBrowsing = true;
  $('lyricsJump').hidden = true;
  scheduleLyricReturn();
  clearTimeout(lyricSettle);
  lyricSettle = setTimeout(() => {
    lyricSettle = null;
    selectCenteredLyric();
  }, 140);
}

function followLyrics() {
  stopLyricReturn();
  clearTimeout(lyricSettle);
  lyricSettle = null;
  const selectedLine = lyricScroll.querySelector('.lyrics-line.is-selected');
  const hadFocus = Boolean(selectedLine && document.activeElement === selectedLine);
  lyricBrowsing = false;
  $('lyricsJump').hidden = true;
  clearLyricCapsule(selectedLine);
  if (hadFocus) lyricScroll.focus({ preventScroll: true });
  updateCurrentLyric({ smooth: true, force: true });
}

function setLyricsOpen(open) {
  const handle = $('lyricsHandle');
  const want = Boolean(open);
  if (!handle || handle.hidden) return;
  lyricsUserChoice = want;
  if (handle.getAttribute('aria-expanded') === String(want)) return;
  handle.setAttribute('aria-expanded', String(want));
  if (!want) resetLyrics(lyricTrack);
  renderProgress(playTarget, lastState?.[playTarget]);
}

(() => {
  const handle = $('lyricsHandle');
  if (!handle) return;
  const dock = playerDock;
  const panel = $('lyricsPanel');
  let drag = null;

  // 拖动时用卡片真实高度变化让手指和顶部横条同步移动；临时切换状态量出收起/展开两端高度，不触发重绘。
  const measureDockHeight = open => {
    const hadOpen = dock.classList.contains('lyrics-open');
    const hadDragging = dock.classList.contains('dragging');
    const prevHeight = dock.style.height;
    const prevPanelHidden = panel.hidden;
    dock.classList.remove('dragging');
    dock.classList.toggle('lyrics-open', open);
    dock.style.height = '';
    if (!open) panel.hidden = true;
    const height = dock.offsetHeight;
    dock.classList.toggle('lyrics-open', hadOpen);
    dock.classList.toggle('dragging', hadDragging);
    dock.style.height = prevHeight;
    panel.hidden = prevPanelHidden;
    // 把测高时的临时展开/收起状态刷回去，避免下一次过渡从临时高度开始。
    void dock.offsetHeight;
    return height;
  };
  const clearDragHeight = () => {
    dock.style.height = '';
    dock.classList.remove('dragging');
    dock.classList.remove('snapping');
  };
  // 松手后用高度过渡滑到完全展开或收起，避免中途松手时卡片突然跳一下。
  const animateDockHeight = (targetHeight, done, fromOverride) => {
    const fromHeight = fromOverride !== undefined ? fromOverride : dock.getBoundingClientRect().height;
    if (Math.abs(targetHeight - fromHeight) < 1) {
      clearDragHeight();
      if (done) done();
      return;
    }
    dock.classList.remove('dragging');
    dock.classList.add('snapping');
    dock.style.height = fromHeight + 'px';
    void dock.offsetHeight;
    dock.style.height = targetHeight + 'px';
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      dock.removeEventListener('transitionend', onEnd);
      clearTimeout(fallback);
      dock.classList.remove('snapping');
      dock.style.height = '';
      if (done) done();
    };
    const onEnd = event => {
      if (event.target === dock && event.propertyName === 'height') finish();
    };
    dock.addEventListener('transitionend', onEnd);
    const fallback = setTimeout(finish, 280);
  };

  handle.addEventListener('pointerdown', event => {
    if (handle.hidden || dock.classList.contains('snapping') || (event.button !== undefined && event.button !== 0)) return;
    const startOpen = !panel.hidden;
    const startHeight = dock.offsetHeight;
    drag = {
      id: event.pointerId,
      startY: event.clientY,
      startOpen,
      startHeight,
      closedHeight: measureDockHeight(false),
      openHeight: measureDockHeight(true),
      moved: false,
      opened: startOpen
    };
    handle.classList.add('dragging');
    try { handle.setPointerCapture(event.pointerId); } catch (_) {}
  });
  handle.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dy) < 4) return;
      drag.moved = true;
      dock.classList.add('dragging');
    }
    const raw = drag.startHeight - dy;
    if (!drag.startOpen && !drag.opened && raw > drag.closedHeight + 1) {
      drag.opened = true;
      setLyricsOpen(true);
    }
    const height = Math.max(drag.closedHeight, Math.min(drag.openHeight, raw));
    dock.style.height = height + 'px';
    if (event.cancelable) event.preventDefault();
  });
  const finish = (event, cancelled) => {
    if (!drag || event.pointerId !== drag.id) return;
    const current = drag;
    drag = null;
    handle.classList.remove('dragging');
    try { handle.releasePointerCapture(current.id); } catch (_) {}
    if (cancelled) {
      setLyricsOpen(current.startOpen);
      clearDragHeight();
      return;
    }
    const dy = event.clientY - current.startY;
    if (!current.moved) {
      if (current.startOpen) {
        animateDockHeight(current.closedHeight, () => setLyricsOpen(false));
      } else {
        setLyricsOpen(true);
        animateDockHeight(current.openHeight, null, current.closedHeight);
      }
      return;
    }
    const extra = Math.max(1, current.openHeight - current.closedHeight);
    const threshold = Math.min(64, Math.max(24, extra * 0.25));
    const targetOpen = current.startOpen ? dy < threshold : dy <= -threshold;
    if (targetOpen) {
      setLyricsOpen(true);
      animateDockHeight(current.openHeight);
    } else {
      animateDockHeight(current.closedHeight, () => setLyricsOpen(false));
    }
  };
  handle.addEventListener('pointerup', event => finish(event, false));
  handle.addEventListener('pointercancel', event => finish(event, true));
  handle.addEventListener('click', event => {
    if (event.detail !== 0) return;
    if (dock.classList.contains('snapping')) {
      // 快速连点：先落定当前动画再反向切换，不让点按失灵。
      clearDragHeight();
      setLyricsOpen(panel.hidden);
      return;
    }
    const startOpen = !panel.hidden;
    const closedHeight = measureDockHeight(false);
    const openHeight = measureDockHeight(true);
    clearDragHeight();
    if (startOpen) {
      animateDockHeight(closedHeight, () => setLyricsOpen(false));
    } else {
      setLyricsOpen(true);
      animateDockHeight(openHeight, null, closedHeight);
    }
  });
})();
$('lyricsRetry').onclick = () => {
  if (lyricTrack) void loadLyrics();
};
$('karaokeToggle').addEventListener('click', () => { void toggleKaraoke(); });
if (typeof ResizeObserver !== 'undefined') {
  const lyricViewObserver = new ResizeObserver(() => {
    const before = lyricScroll.style.getPropertyValue('--lyrics-scroll-h');
    syncLyricScrollMetrics();
    const after = lyricScroll.style.getPropertyValue('--lyrics-scroll-h');
    if (before === after) return;
    if (lyricKind === 'timed' && !lyricBrowsing && lyricCentered) centerLyric(Math.max(0, lyricCurrent), false);
  });
  lyricViewObserver.observe($('lyricsView'));
}
lyricScroll.addEventListener('touchmove', () => { stopLyricScrollMotion(); browseLyrics(); }, { passive: true });
lyricScroll.addEventListener('wheel', () => { stopLyricScrollMotion(); browseLyrics(); }, { passive: true });
lyricScroll.addEventListener('scroll', () => { if (lyricBrowsing) browseLyrics(); }, { passive: true });
lyricScroll.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('.lyrics-line.is-selected.is-jumpable') : null;
  if (!target || !lyricScroll.contains(target) || lyricSettle) return;
  void jumpToSelectedLyric();
});
lyricScroll.addEventListener('keydown', event => {
  if (lyricKind !== 'timed' || lyricJumping) return;
  if (event.key === 'Escape' && lyricBrowsing) {
    event.stopPropagation();
    followLyrics();
    return;
  }
  if (event.key === 'Enter' || event.key === ' ') {
    if (!lyricBrowsing || lyricSettle) return;
    event.preventDefault();
    void jumpToSelectedLyric();
    return;
  }
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  if (lyricBrowsing) selectCenteredLyric();
  const index = lyricBrowsing ? Number($('lyricsJump').dataset.index) : Math.max(0, lyricCurrent);
  browseLyrics();
  centerLyric(Math.max(0, Math.min(lyricLines.length - 1, index + step)), true);
});
async function jumpToSelectedLyric() {
  const track = lyricTrack;
  const index = Number($('lyricsJump').dataset.index);
  const line = lyricLines[index];
  if (!line || !lyricBrowsing || !lyricCanSeek || lyricJumping || seekCommitLock ||
      busy || playRequestBusy || lastStateEpoch !== stateEpoch || line.time >= currentDuration) return;
  stopLyricReturn();
  clearTimeout(lyricSettle);
  lyricSettle = null;
  // 键盘选句后可能还在平滑滚动，跳转时先停稳并把选中的句子固定在中间，避免残留滚动打断失败提示和重试。
  centerLyric(index, false);
  lyricJumping = true;
  lyricScroll.querySelector('.lyrics-line.is-selected')?.setAttribute('aria-disabled', 'true');
  lyricFeedback = '正在跳转…';
  lyricFeedbackTone = 'quiet';
  setLyricsStatus(lyricFeedback, 'quiet');
  const alreadyCurrent = lyricCurrent === index;
  let result;
  if (alreadyCurrent) await tick(true);
  else result = await commitSeek(line.time, track);
  if (lyricTrack !== track) return;
  lyricJumping = false;
  const confirmed = lyricCurrent === index && (alreadyCurrent || result?.ok);
  if (confirmed) followLyrics();
  else { selectCenteredLyric(); scheduleLyricReturn(); }
  lyricFeedback = confirmed
    ? (alreadyCurrent || result?.alreadyAtTarget ? '已在这句' : `已跳到 ${mmss(line.time)}`)
    : (result?.error || '未确认跳到这句，请重试');
  lyricFeedbackTone = confirmed ? 'quiet' : 'error';
  setLyricsStatus(lyricFeedback, lyricFeedbackTone);
}

function qqWebDownBadge(code) {
  if (code === 'browser-disconnected' || code === 'browser-start-failed') return '已断开';
  if (code === 'player-not-running') return '请开播放器';
  if (code === 'player-profile-mismatch') return '配置不符';
  if (code === 'player-unauthorized' || code === 'player-unreachable') return '需重启播放器';
  if (['profile-required', 'unsafe-profile', 'profile-invalid', 'profile-unavailable', 'browser-not-found'].includes(code)) return '需配置';
  if (code === 'closed') return '已关闭';
  return '未就绪';
}

function qqWebBadgeText(d) {
  if (!d) return '离线';
  if (d.playing) return '播放中';
  switch (d.code) {
    case 'no-track': return '待选歌';
    case 'needs-user-gesture': return caps?.chrome ? '待播放' : '需手动播放';
    case 'login-required': return '需要登录';
    case 'playback-restricted': return '歌曲受限';
    case 'preview-only': return '仅可试听';
    case 'playback-error': return '播放失败';
    case 'ambiguous-media': return '多播放器';
    case 'browser-disconnected':
    case 'browser-start-failed': return '已断开';
    case 'player-not-running': return '请开播放器';
    case 'single-track-page':
    case 'document-reloaded':
    case 'document-changed':
    case 'target-changed': return '页面未保持';
    default: return d.status === 'Paused' ? '已暂停' : (d.known ? '未播放' : '待选歌');
  }
}

function qqWebArtistText(d) {
  const artist = d.artist || '';
  let note = '';
  if (d.code === 'needs-user-gesture') note = caps?.chrome
    ? ''
    : '首次播放尚未激活，所选歌曲未开始；请先在电脑官网点一次播放';
  else if (d.code === 'login-required') note = '请先在电脑专用 QQ 音乐窗口登录，完成后自动识别';
  else if (['playback-restricted', 'preview-only', 'playback-error', 'media-error', 'ambiguous-media', 'browser-disconnected', 'browser-start-failed', 'player-not-running', 'player-profile-mismatch', 'player-unauthorized', 'player-unreachable', 'single-track-page', 'queue-required', 'song-not-in-queue', 'storage-unavailable', 'storage-write-failed', 'document-reloaded', 'document-changed', 'target-changed', 'mode-not-changed', 'seek-not-verified', 'seek-unavailable', 'queue-unavailable', 'queue-index-invalid', 'control-missing', 'playback-not-verified', 'other-source-audible'].includes(d.code)) {
    note = d.error || '';
  }
  if (!note && d.notice === 'preview-only') note = '当前歌曲仅可试听，试听片段不支持拖动进度';
  if (note && artist) return artist + ' · ' + note;
  return artist || note;
}

function sourceView(source, d) {
  const view = { song: '—', artist: '', badge: '—', badgeClass: 'badge', toggle: '▶', conn: false };
  if (source === 'qq') {
    if (d && d.web && (d.loginRequired || d.loggedIn === false || d.code === 'login-required')) {
      return {
        song: '请先登录 QQ 音乐',
        artist: `在电脑专用 Chrome 窗口登录后会自动识别`,
        badge: '需要登录', badgeClass: 'badge', toggle: '▶', conn: true
      };
    }
    if (!d || !d.ok) {
      if (d && d.web) {
        return { song: 'QQ 网页播放器未就绪', artist: d.error || '请检查专用浏览器设置', badge: qqWebDownBadge(d.code), badgeClass: 'badge', toggle: '▶', conn: false };
      }
      return {
        song: 'QQ 音乐未运行', artist: '',
        badge: '离线',
        badgeClass: 'badge', toggle: '▶', conn: false
      };
    }
    if (d.web) {
      if (d.known === false) {
        return { song: '尚未选择 QQ 歌曲', artist: d.error || '点歌单里的歌曲交给电脑播放', badge: qqWebBadgeText(d), badgeClass: 'badge', toggle: '▶', conn: true };
      }
      return {
        song: d.title || '—', artist: qqWebArtistText(d), badge: qqWebBadgeText(d),
        badgeClass: 'badge' + (d.playing ? ' playing' : ''), toggle: d.playing ? '⏸' : '▶', conn: true
      };
    }
    if (d.known === false) {
      return { song: d.title || '—', artist: d.artist || '', badge: '—', badgeClass: 'badge', toggle: '▶', conn: true };
    }
    return {
      song: d.title || '—', artist: d.artist || '', badge: d.playing ? '播放中' : '已暂停',
      badgeClass: 'badge' + (d.playing ? ' playing' : ''), toggle: d.playing ? '⏸' : '▶', conn: true
    };
  }
  if (d && d.web && (!d.ok || !d.title)) {
    return {
      song: d.loginRequired ? '请先登录网易云音乐' : d.ok ? '尚未选择网易云歌曲' : '网易云网页播放器未就绪',
      artist: d.error || '从歌曲、歌单或播放队列点播',
      badge: d.loginRequired ? '需要登录' : (d.code === 'player-not-running' ? '请开播放器' : d.ok ? '待播放' : '未就绪'),
      badgeClass: 'badge', toggle: '▶', conn: Boolean(d.running)
    };
  }
  if (d && d.web && (d.code === 'needs-user-gesture' || d.firstPlayRequired)) {
    if (caps?.chrome) {
      // Chrome 专用窗口在点选歌曲或按播放时会自动完成首播激活，启动后不显示手动点击提示。
      return {
        song: d.title || '网易云音乐',
        artist: d.artist || '',
        badge: '待播放', badgeClass: 'badge', toggle: '▶', conn: true
      };
    }
    const blockedNote = 'Chrome 拦截了自动播放，请在电脑网易云音乐窗口点一次播放，再回手机重试';
    return {
      song: d.title || '网易云音乐需在电脑点一次播放',
      artist: d.artist ? d.artist + ' · ' + blockedNote : blockedNote,
      badge: '需手动播放', badgeClass: 'badge', toggle: '▶', conn: true
    };
  }
  if (!d || !d.ok) {
    return {
      song: '网易云未运行', artist: '',
      badge: '离线',
      badgeClass: 'badge', toggle: '▶', conn: false
    };
  }
  if (d.known === false) {
    return { song: d.title || '—', artist: d.artist || '', badge: '—', badgeClass: 'badge', toggle: '▶', conn: true };
  }
  const statusText = d.playing ? '播放中' : '已暂停';
  return {
    song: d.title || '—', artist: d.artist || '', badge: statusText,
    badgeClass: 'badge' + (d.playing ? ' playing' : ''), toggle: d.playing ? '⏸' : '▶', conn: true
  };
}

function setPlayTarget(source) {
  if (source !== 'ne' && source !== 'qq') return;
  if (playTarget !== source) playTarget = source;
  if (store.playSource !== source) store.playSource = source;
}


function renderLoadingDock() {
  const dock = $('playerDock');
  if (!dock) return;
  dock.dataset.source = 'none';
  dock.dataset.target = 'none';
  dock.setAttribute('aria-busy', 'true');
  if ($('song').textContent !== '正在读取播放状态…') $('song').textContent = '正在读取播放状态…';
  if ($('artist').textContent !== '') $('artist').textContent = '';
  if ($('badge').textContent !== '读取中') $('badge').textContent = '读取中';
  $('badge').className = 'badge';
  const sourceEl = $('soundSource');
  if (sourceEl) {
    sourceEl.dataset.source = 'none';
    sourceEl.setAttribute('aria-label', '正在读取电脑状态…');
  }
  if ($('soundSourceText').textContent !== '正在读取电脑状态…') $('soundSourceText').textContent = '正在读取电脑状态…';
  setToggleGlyph('▶');
  $('dualWarning').hidden = true;
  $('dockControls').hidden = false;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, platform);
  renderVolume(null, null);
}

function renderDockEmpty() {
  const dock = $('playerDock');
  dock.dataset.source = 'none';
  dock.dataset.target = 'none';
  if ($('song').textContent !== '未在播放') $('song').textContent = '未在播放';
  if ($('artist').textContent !== '') $('artist').textContent = '';
  if ($('badge').textContent !== '—') $('badge').textContent = '—';
  $('badge').className = 'badge';
  setToggleGlyph('▶');
  $('dualWarning').hidden = true;
  $('dockControls').hidden = false;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, platform);
  renderVolume(null, null);
}

function renderDockFromView(source, d, view) {
  const dock = $('playerDock');
  dock.dataset.source = source;
  dock.dataset.target = source;
  if ($('song').textContent !== view.song) $('song').textContent = view.song;
  if ($('artist').textContent !== view.artist) $('artist').textContent = view.artist;
  if ($('badge').textContent !== view.badge) $('badge').textContent = view.badge;
  $('badge').className = view.badgeClass;
  setToggleGlyph(view.toggle);
  $('dualWarning').hidden = true;
  $('dockControls').hidden = false;
  transportOn = !!(d && d.transport);
  updateTransport();
  renderProgress(source, d);
  const c = (caps && caps[source]) || {};
  const modeEnabled = source === 'ne'
    ? Boolean(c.mode) && Boolean(d && d.ok)
    : (Boolean(c.webPlayer) && Boolean(c.mode) && Boolean(d && d.web) && d.loggedIn !== false && !d.loginRequired && (d.ok || d.running === true));
  renderMode(d && typeof d.playMode === 'number' ? d.playMode : 0, modeEnabled, source);
  renderVolume(source, d);
}

function renderDualDock() {
  const dock = $('playerDock');
  dock.dataset.source = 'both';
  dock.dataset.target = 'both';
  if ($('song').textContent !== '请立即暂停一边') $('song').textContent = '请立即暂停一边';
  if ($('artist').textContent !== '点下面按钮直接暂停') $('artist').textContent = '点下面按钮直接暂停';
  if ($('badge').textContent !== '警告') $('badge').textContent = '警告';
  $('badge').className = 'badge danger';
  setToggleGlyph('▶');
  $('dualWarning').hidden = false;
  $('dockControls').hidden = true;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, null);
  renderVolume(null, null);
}

function renderDock(s) {
  const source = playTarget;
  if (!source) {
    renderDockEmpty();
    return;
  }
  const d = source === 'qq' ? (s && s.qq) : (s && s.ne);
  renderDockFromView(source, d, sourceView(source, d));
}

function renderPlayerReopenState(s) {
  const candidates = [];
  if (playTarget) candidates.push(playTarget === 'ne' ? 'netease' : 'qq');
  const browseSource = platform === 'ne' ? 'netease' : 'qq';
  if (!candidates.includes(browseSource)) candidates.push(browseSource);
  for (const src of candidates) {
    const d = s ? (src === 'netease' ? s.ne : s.qq) : null;
    if (canReopenSource(src) && isClosedPlayerStatus(src, d)) {
      renderPlayerReopen(d, src);
      return;
    }
  }
  renderPlayerReopen(null, null);
}

function renderState(s) {
  lastState = s;
  lastStateEpoch = stateEpoch;
  const dock = $('playerDock');
  if (dock) dock.setAttribute('aria-busy', 'false');
  const ne = s && s.ne;
  const qq = s && s.qq;
  if (ne && (ne.loginRequired === true || ne.loggedIn === false)) {
    mineCache.ne = null;
    clearQueueCache('ne');
  }
  if (qq && (qq.loginRequired === true || qq.loggedIn === false || qq.code === 'login-required')) {
    mineCache.qq = null;
    clearQueueCache('qq');
  }
  const nePlaying = Boolean(ne && ne.playing === true);
  const qqPlaying = Boolean(qq && qq.playing === true);
  dualActive = nePlaying && qqPlaying;
  if (!dualActive) {
    if (nePlaying) setPlayTarget('ne');
    else if (qqPlaying) setPlayTarget('qq');
  }
  renderSoundSource(s);
  const browseView = sourceView(platform, platform === 'qq' ? qq : ne);
  renderQQGuide(s, qq);
  renderPlayerReopenState(s);
  if (dualActive) renderDualDock();
  else renderDock(s);
  updateQueueHighlightFromState(s);
}

function capsNeedSync(s) {
  if (!caps) return true;
  const qq = (s && s.qq) || {};
  const qqCaps = caps.qq || {};
  if (Boolean(qqCaps.webPlayer) !== Boolean(qq.web)) return true;
  if (qqCaps.entryRequired) {
    const notRunning = qq.code === 'player-not-running' || qq.code === 'player-unreachable' || qq.code === 'player-unauthorized';
    const desiredReady = Boolean(qq.web) && qq.ok === true && !notRunning;
    if (Boolean(qqCaps.ready) !== desiredReady) return true;
  }
  return false;
}

async function tick(force) {
  if (!store.token) return;
  if (stateBusy && !force) return;
  if (busy && !force) return;
  const reqId = ++stateReqSeq;
  const startEpoch = stateEpoch;
  const startToken = store.token;
  const stale = () => reqId !== stateReqSeq || startEpoch !== stateEpoch || startToken !== store.token || !store.token;
  if (stateAbort) {
    try { stateAbort.abort(); } catch (_) {}
    stateAbort = null;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  stateAbort = controller;
  stateInFlight += 1;
  stateBusy = true;
  try {
    const s = await api(force ? '/api/state?force=1' : '/api/state', controller ? { signal: controller.signal } : {});
    if (stale()) return;
    if (capsNeedSync(s)) {
      await loadCaps();
      if (stale()) return;
    }
    stateLoaded = true;
    renderState(s);
    hidePair();
  } catch (e) {
    if (stale()) return;
    if (!stateLoaded) {
      renderLoadingDock();
    } else {
      renderLyrics(null, null, false);
      transportOn = false;
      updateTransport();
      renderMode(0, false, null);
      renderVolume(null, null);
    }
  } finally {
    if (stateAbort === controller) stateAbort = null;
    stateInFlight = Math.max(0, stateInFlight - 1);
    stateBusy = stateInFlight > 0;
    pendingForceTick = false;
    maybeRefreshMine();
  }
}

async function actForSource(source, action) {
  if (!stateLoaded || !source || busy) return;
  localQueueActionAt = Date.now();
  busy = true;
  stateEpoch += 1;
  const actionBtn = action === 'toggle' ? $('toggle') : action === 'next' ? $('next') : action === 'prev' ? $('prev') : action === 'mode' ? $('mode') : null;
  const dock = $('playerDock');
  if (dock) dock.setAttribute('aria-busy', 'true');
  if (actionBtn) {
    actionBtn.classList.add('is-pending');
    actionBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const r = await api('/api/act', { method: 'POST', body: JSON.stringify({ platform: source, action }) });
    if (!r || !r.ok) {
      if (action === 'mode') toast((r && r.error) || '播放模式不可用');
      else if (source === 'ne') toast((r && r.error) || '网易云控制不可用');
      else toast(qqWebControlError(r, '操作失败'));
    } else {
      if (action === 'mode' && typeof r.playMode === 'number') {
        renderMode(r.playMode, true, source);
        toast(playModeName(r.playMode, source));
      }
    }
  } catch (e) {
    if (e && e.message !== '需要配对') toast('操作失败');
  } finally {
    if (actionBtn) {
      actionBtn.classList.remove('is-pending');
      actionBtn.removeAttribute('aria-busy');
    }
    if (dock) dock.setAttribute('aria-busy', 'false');
    busy = false;
  }
  try { await tick(true); } catch (_) {}
  schedulePoll();
}

async function act(action) {
  if (!stateLoaded || !playTarget || dualActive) return;
  await actForSource(playTarget, action);
}

async function pauseSource(source) {
  if (!stateLoaded || !source || busy) return;
  await actForSource(source, 'pause');
}

async function commitSeek(rawPos, track) {
  if (!stateLoaded || !playTarget || dualActive || (!track && lyricJumping)) return;
  const source = playTarget;
  if (track && (track !== lyricTrack || track.source !== source || $('seek').disabled)) return;
  lyricClockResync = true;
  const isQQWeb = source === 'qq' && Boolean(caps?.qq?.webPlayer);
  if (source !== 'ne' && !isQQWeb) return;
  const maxDur = currentDuration > 0 ? currentDuration : Number($('seek').max || 0);
  const pos = Math.max(0, Math.min(maxDur, Number(rawPos) || 0));
  const seq = ++seekCommitSeq;
  stateEpoch += 1;
  seekPending += 1;
  seekCommitLock = true;
  if (!track) $('pos').textContent = mmss(pos);
  try {
    const body = { platform: source, position: pos };
    if (track) body.trackId = track.id;
    const r = await api('/api/seek', { method: 'POST', body: JSON.stringify(body) });
    if (!track && seq === seekCommitSeq && (!r || !r.ok)) {
      toast(isQQWeb ? qqWebControlError(r, '拖动进度失败') : ((r && r.error) || '拖动进度失败'));
    }
    return r;
  } catch (e) {
    if (!track && seq === seekCommitSeq) toast('拖动进度失败');
  } finally {
    seekPending = Math.max(0, seekPending - 1);
    if (seekPending === 0) {
      seekCommitLock = false;
      await tick(true);
    }
  }
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function looksLikeShareInput(q) {
  return /^https?:\/\//i.test(q) || /^(?:www\.)?(?:music\.163\.com|y\.music\.163\.com|y\.qq\.com|i\.y\.qq\.com|163cn\.tv|c6\.y\.qq\.com)\//i.test(q);
}

async function openSharedLink(link) {
  $('q').value = '';
  updateSearchClear();
  setPlatform(link.platform, { autoMine: false });
  await openPlaylist(link.id);
}

function renderPlaylistCards(list) {
  return list.map(p => `
    <button class="card" data-id="${esc(p.id)}">
      <span class="cover" aria-hidden="true">${p.pic || p.cover
        ? `<img src="${esc(p.pic || p.cover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.classList.add('is-broken')">`
        : '<img alt="">'}</span>
      <div class="meta">
        <div class="name">${p.isLiked ? '<span class="tag-like">♥</span>' : ''}${esc(p.name)}</div>
        <div class="sub">${p.count ? p.count + ' 首' : ''}${p.creator ? ' · ' + esc(p.creator) : ''}${p.play ? ' · ' + fmt(p.play) + ' 次播放' : ''}</div>
      </div>
    </button>`).join('');
}

function bindCardClicks(container, options = {}) {
  [...container.querySelectorAll('.card')].forEach(el => {
    el.onclick = () => openPlaylist(el.dataset.id, { account: Boolean(options.account) });
  });
}

function markRowPending(row, trigger, line) {
  if (line && line.dataset.origHtml === undefined) line.dataset.origHtml = line.innerHTML;
  if (line) line.removeAttribute('title');
  removeRetryButtons(row);
  if (row) {
    row.classList.remove('has-error');
    row.classList.add('is-pending');
    row.setAttribute('aria-busy', 'true');
  }
  if (trigger) {
    trigger.classList.add('is-pending');
    trigger.setAttribute('aria-busy', 'true');
  }
  if (line) {
    line.classList.remove('row-error-text');
    line.textContent = '正在让电脑播放…';
  }
}

function inlineErrorText(message) {
  const full = String(message || '播放失败').trim() || '播放失败';
  const clause = full.split(/[：:，,；;。]/)[0].trim() || full;
  if (clause.length <= 8) return clause;
  return clause.slice(0, 8) + '…';
}

function removeRetryButtons(row) {
  if (!row) return;
  [...row.querySelectorAll('.retry-btn, .error-detail-btn')].forEach(btn => btn.remove());
}

function finishRowOk(row, trigger, line) {
  removeRetryButtons(row);
  if (row) {
    row.classList.remove('is-pending');
    row.classList.remove('has-error');
    row.removeAttribute('aria-busy');
  }
  if (trigger) {
    trigger.classList.remove('is-pending');
    trigger.removeAttribute('aria-busy');
  }
  if (line) {
    if (line.dataset.origHtml !== undefined) {
      line.innerHTML = line.dataset.origHtml;
      delete line.dataset.origHtml;
    }
    line.classList.remove('row-error-text');
    line.removeAttribute('title');
  }
  if (row && row.isConnected) applyQueueMarker(row, platform);
}

function finishRowError(row, trigger, line, message, retryHandler, retryAria) {
  removeRetryButtons(row);
  if (row) {
    row.classList.remove('is-pending');
    row.classList.add('has-error');
    row.removeAttribute('aria-busy');
  }
  if (trigger) {
    trigger.classList.remove('is-pending');
    trigger.removeAttribute('aria-busy');
  }
  const fullMessage = String(message || '播放失败');
  if (line) {
    line.classList.add('row-error-text');
    line.textContent = inlineErrorText(fullMessage);
    line.title = fullMessage;
  }
  if (row && retryHandler) {
    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'error-detail-btn';
    detailBtn.textContent = '详情';
    detailBtn.setAttribute('aria-label', '查看完整失败原因：' + fullMessage);
    detailBtn.onclick = (e) => {
      if (e) e.stopPropagation();
      openErrorDetail(fullMessage, detailBtn);
    };
    row.appendChild(detailBtn);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'retry-btn';
    btn.textContent = '重试';
    btn.setAttribute('aria-label', retryAria || '重试');
    btn.onclick = (e) => {
      if (e) e.stopPropagation();
      retryHandler();
    };
    row.appendChild(btn);
  }
}

function revealLatestSearch(seq, source, query, guard) {
  if (seq !== searchSeq || source !== platform || activeView || !$('detail').hidden) return;
  if (query !== undefined && ($('q').value || '').trim() !== query) return;
  // 只要用户在本次搜索开始时有滚动/触摸，或搜索等待期间动过页面，就永久让位给用户，不再自动跳页。
  if (guard && (guard.blocked || guard.epoch !== userScrollEpoch)) return;
  if (autoScrollSuppressed()) return;
  const results = $('results');
  const r = results.getBoundingClientRect();
  if (r.height <= 0) return;
  const dockTop = window.matchMedia && window.matchMedia('(min-width: 900px)').matches
    ? window.innerHeight
    : $('playerDock').getBoundingClientRect().top;
  const headerBottom = stickyHeaderBottom();
  const visibleBottom = Math.min(window.innerHeight, dockTop) - 12;
  if (r.top < headerBottom || r.top > Math.max(headerBottom + 80, visibleBottom - 90)) {
    const targetTop = Math.max(72, headerBottom + 8);
    const delta = r.top - targetTop;
    if (Math.abs(delta) > 2) animateWindowScrollTo(Math.max(0, window.scrollY + delta));
  }
}

function autoScrollSuppressed() {
  return document.hidden || isSeeking || touchSeekActive || seekCommitLock || volumeAdjusting ||
    !$('sheet').hidden || activePointerCount > 0 || activeTouchCount > 0 ||
    (Date.now() - lastWheelAt < 250) || (Date.now() - lastTouchMoveAt < 250);
}

async function playSearchTrack(button, source) {
  if (!button || playRequestBusy) return;
  localQueueActionAt = Date.now();
  const row = button.closest('.queue-item');
  const line = button.querySelector('.q-art');
  playRequestBusy = true;
  stateEpoch += 1;
  markRowPending(row, button, line);
  let result = null;
  let failed = false;
  let failMsg = '';
  try {
    result = await api('/api/play', {
      method: 'POST', body: JSON.stringify({ platform: source, kind: 'song', id: button.dataset.songId })
    });
    if (!result || !result.ok) {
      failed = true;
      failMsg = (result && result.error) || '未能确认播放';
    } else {
      setPlayTarget(source);
      void loadQueueKeys(source);
    }
  } catch (e) {
    failed = true;
    failMsg = '发送失败';
  }
  if (result) {
    toast(result.ok ? qqPlaySuccessText(result, '已在电脑开始播放') : result.error || '未能确认播放');
  } else {
    toast('发送失败');
  }
  if (failed) {
    finishRowError(row, button, line, failMsg, () => { void playSearchTrack(button, source); }, '重试播放这首歌');
  } else {
    finishRowOk(row, button, line);
  }
  playRequestBusy = false;
  try { await tick(true); } catch (_) {}
}

function queueKeyFor(source, track) {
  if (!track) return '';
  const raw = source === 'qq' ? (track.mid || track.id || '') : (track.id || '');
  return String(raw).trim();
}

function isQueueKeyKnown(source, track) {
  const keys = queueKeys[source];
  const key = queueKeyFor(source, track);
  return Boolean(key && keys instanceof Set && keys.has(key));
}

function updateQueueAddButton(button, added) {
  if (!button || button.classList.contains('is-added') === added) return;
  const name = button.dataset.addName || '';
  button.classList.toggle('is-added', added);
  button.innerHTML = added ? QUEUE_ADDED_ICON : QUEUE_ADD_ICON;
  button.title = added ? '已在播放列表，点击移到下一首' : '添加到下一首';
  button.setAttribute('aria-label', added ? '已在播放列表：' + name + '，点击移到下一首' : '添加 ' + name + ' 到下一首');
}

function applyQueueMarker(row, source) {
  if (!row || !row.dataset || !('trackKey' in row.dataset)) return;
  if (!row.isConnected) return;
  const key = row.dataset.trackKey || '';
  const keys = queueKeys[source];
  const inQueue = Boolean(key && keys instanceof Set && keys.has(key));
  row.classList.toggle('in-queue', inQueue);
  updateQueueAddButton(row.querySelector('.queue-add'), inQueue);
}

function applyQueueMarkers(source = platform) {
  if (source !== 'ne' && source !== 'qq') return;
  document.querySelectorAll('#results .queue-item[data-track-key], #detail .songlist li[data-track-key]').forEach(row => {
    applyQueueMarker(row, source);
  });
}

// 播放列表缓存：进入队列页先秒开上次列表，再后台校验；未变化时不重绘。
// 数据保存在 localStorage，手机刷新页面后也能立即显示，之后由后台请求纠正。
const QUEUE_CACHE_STORAGE_PREFIX = 'lmr.queueCache.v1.';
const queueCache = { ne: null, qq: null };
const QUEUE_KEYS_FRESH_MS = 30000;

function compactQueueList(list) {
  return (Array.isArray(list) ? list : []).map((t) => {
    if (!t || typeof t !== 'object') return null;
    return {
      id: String(t.id || ''),
      mid: String(t.mid || ''),
      name: String(t.name || ''),
      artist: String(t.artist || ''),
      duration: Number.isFinite(Number(t.duration ?? t.dur)) ? Number(t.duration ?? t.dur) : 0,
      disabled: Boolean(t.disabled)
    };
  }).filter(Boolean);
}

function queueListSignature(source, list) {
  let h1 = 2166136261 >>> 0;
  let h2 = 5381 >>> 0;
  const feed = (text) => {
    const str = String(text || '');
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = (Math.imul(h2, 33) + c) >>> 0;
    }
    h1 ^= 124; h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) + 124) >>> 0;
  };
  for (const t of (Array.isArray(list) ? list : [])) {
    feed(queueKeyFor(source, t));
    feed(t && t.name);
    feed(t && t.artist);
    feed(t && (t.duration ?? t.dur));
    feed(t && t.disabled ? '1' : '0');
  }
  return (Array.isArray(list) ? list.length : 0) + ':' + h1.toString(36) + ':' + h2.toString(36);
}

function readQueueCache(source) {
  if (source !== 'ne' && source !== 'qq') return null;
  if (queueCache[source]) return queueCache[source];
  try {
    const raw = localStorage.getItem(QUEUE_CACHE_STORAGE_PREFIX + source);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.list) || !parsed.list.length) return null;
    const entry = {
      list: parsed.list,
      total: Number(parsed.total) || parsed.list.length,
      currentIndex: Number.isInteger(Number(parsed.currentIndex)) ? Number(parsed.currentIndex) : -1,
      sig: typeof parsed.sig === 'string' ? parsed.sig : queueListSignature(source, parsed.list),
      at: Number(parsed.at) || 0
    };
    queueCache[source] = entry;
    return entry;
  } catch (_) {
    return null;
  }
}

function writeQueueCache(source, data) {
  if (source !== 'ne' && source !== 'qq') return null;
  const list = compactQueueList(data && data.list);
  if (!list.length) {
    clearQueueCache(source);
    return null;
  }
  const entry = {
    list,
    total: Number(data && data.total) || list.length,
    currentIndex: Number.isInteger(Number(data && (data.currentIndex ?? data.index)))
      ? Number(data.currentIndex ?? data.index)
      : -1,
    sig: queueListSignature(source, list),
    at: Date.now()
  };
  queueCache[source] = entry;
  try {
    localStorage.setItem(QUEUE_CACHE_STORAGE_PREFIX + source, JSON.stringify(entry));
  } catch (_) {}
  return entry;
}

function clearQueueCache(source) {
  if (!source) {
    for (const s of ['ne', 'qq']) {
      queueCache[s] = null;
      try { localStorage.removeItem(QUEUE_CACHE_STORAGE_PREFIX + s); } catch (_) {}
    }
    return;
  }
  if (source !== 'ne' && source !== 'qq') return;
  queueCache[source] = null;
  try { localStorage.removeItem(QUEUE_CACHE_STORAGE_PREFIX + source); } catch (_) {}
}

async function loadQueueKeys(source = platform) {
  if (source !== 'ne' && source !== 'qq') return;
  const cached = readQueueCache(source);
  if (cached && cached.list.length) {
    const keys = new Set();
    for (const t of cached.list) {
      const k = queueKeyFor(source, t);
      if (k) keys.add(k);
    }
    queueKeys[source] = keys;
    if (platform === source) applyQueueMarkers(source);
    if (Date.now() - cached.at < QUEUE_KEYS_FRESH_MS) return;
  }
  const seq = (queueKeySeq[source] || 0) + 1;
  queueKeySeq[source] = seq;
  try {
    const r = await api(source === 'qq' ? '/api/queue?platform=qq' : '/api/queue');
    if (queueKeySeq[source] !== seq) return;
    if (!r || !r.ok || !Array.isArray(r.list)) return;
    writeQueueCache(source, r);
    const keys = new Set();
    for (const t of r.list) {
      const k = queueKeyFor(source, t);
      if (k) keys.add(k);
    }
    queueKeys[source] = keys;
    if (platform === source) applyQueueMarkers(source);
  } catch (_) {}
}

function rememberQueueKey(source, key) {
  if (source !== 'ne' && source !== 'qq') return;
  const k = String(key || '').trim();
  if (!k) return;
  if (!(queueKeys[source] instanceof Set)) queueKeys[source] = new Set();
  queueKeys[source].add(k);
  if (platform === source) applyQueueMarkers(source);
}

const QUEUE_ADD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14" /><path d="M12 5v14" /></svg>';
const QUEUE_ADDED_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>';

function queueAddButtonHtml(id, name, disabled = false, added = false) {
  const label = added ? '已在播放列表：' + name + '，点击移到下一首' : '添加 ' + name + ' 到下一首';
  const title = added ? '已在播放列表，点击移到下一首' : '添加到下一首';
  return `<button class="queue-add${added ? ' is-added' : ''}" type="button" data-add-id="${esc(id)}" data-add-name="${esc(name)}" aria-label="${esc(label)}" title="${title}"${disabled ? ' disabled aria-disabled="true"' : ''}>${added ? QUEUE_ADDED_ICON : QUEUE_ADD_ICON}</button>`;
}

function bindQueueAddButtons(container, source) {
  if (!container) return;
  container.querySelectorAll('[data-add-id]').forEach(button => {
    button.onclick = () => {
      if (button.disabled || platform !== source) return;
      void addTrackNext(button, source);
    };
  });
}

async function addTrackNext(button, source) {
  if (!button || button.disabled) return;
  const id = button.dataset.addId || '';
  if (!id) return;
  button.disabled = true;
  button.classList.add('is-pending');
  button.setAttribute('aria-busy', 'true');
  try {
    const body = source === 'qq' ? { platform: 'qq', action: 'add-next', id } : { action: 'add-next', id };
    const r = await api('/api/queue', { method: 'POST', body: JSON.stringify(body) });
    if (r && r.ok) {
      clearQueueCache(source);
      rememberQueueKey(source, id);
      toast(r.already ? '已经在下一首' : '已添加到下一首');
    } else toast(source === 'qq' ? qqWebControlError(r, '添加失败') : ((r && r.error) || '添加失败'));
  } catch (e) {
    if (!(e && e.message === '需要配对')) toast('添加失败');
  } finally {
    button.disabled = false;
    button.classList.remove('is-pending');
    button.removeAttribute('aria-busy');
  }
}

function cancelSearchMore() {
  if (searchMoreState && searchMoreState.controller) {
    try { searchMoreState.controller.abort(); } catch (_) {}
  }
  searchMoreState = null;
}

function searchTrackRowHtml(source, track) {
  return `<li class="queue-item" data-track-key="${esc(queueKeyFor(source, track))}"><button class="queue-play" data-song-id="${esc(track.id)}">
        <span class="q-idx" aria-hidden="true">▶</span><span class="q-meta"><span class="q-name">${esc(track.name)}</span>
        <span class="q-art">${esc(track.artist)}</span></span></button>${queueAddButtonHtml(track.id, track.name, false, isQueueKeyKnown(source, track))}</li>`;
}

function bindSearchTrackRows(container, source) {
  if (!container) return;
  container.querySelectorAll('[data-song-id]').forEach(button => {
    button.onclick = () => {
      if (playRequestBusy || source !== platform) return;
      void playSearchTrack(button, source);
    };
  });
  bindQueueAddButtons(container, source);
}

async function loadMoreSearchTracks() {
  const state = searchMoreState;
  if (!state || state.loading || !state.hasMore || state.source !== platform) return;
  const button = document.getElementById('searchMore');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.loading = true;
  state.controller = controller;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = '正在加载…';
  }
  try {
    const url = '/api/search?platform=' + state.source + '&q=' + encodeURIComponent(state.query) +
      '&offset=' + encodeURIComponent(String(state.offset));
    const r = await api(url, controller ? { signal: controller.signal } : {});
    if (state !== searchMoreState || platform !== state.source) return;
    if (!r || !r.ok || !Array.isArray(r.tracks)) {
      toast('加载更多失败');
      return;
    }
    const tracks = r.tracks;
    if (!tracks.length) toast('没有更多歌曲了');
    const list = document.getElementById('searchSongs');
    if (tracks.length && list) {
      list.insertAdjacentHTML('beforeend', tracks.map(track => searchTrackRowHtml(state.source, track)).join(''));
      bindSearchTrackRows(list, state.source);
      applyQueueMarkers(state.source);
    }
    const nextOffset = Number(r.nextOffset);
    state.offset = Number.isFinite(nextOffset) && nextOffset > state.offset ? nextOffset : state.offset + tracks.length;
    state.hasMore = Boolean(r.hasMore && tracks.length);
    if (!state.hasMore) {
      if (button) button.remove();
      searchMoreState = null;
    } else if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = '更多';
    }
  } catch (e) {
    if (state !== searchMoreState) return;
    if (!(e && (e.name === 'AbortError' || e.message === '需要配对'))) toast('加载更多失败');
  } finally {
    state.loading = false;
    if (state.controller === controller) state.controller = null;
    if (state === searchMoreState && state.hasMore && button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = '更多';
    }
  }
}

async function search() {
  const q = ($('q').value || '').trim();
  if (!q) return;
  rememberViewScroll(activeView);
  cancelPendingSearch();
  const seq = searchSeq;
  const short = window.ShareLink && window.ShareLink.parseOfficialShortLink(q);
  if (short) {
    try {
      const r = await api('/api/share', { method: 'POST', body: JSON.stringify({ url: q }) });
      if (seq !== searchSeq) return;
      if (!r.ok) {
        clearResultsBusy();
        toast(r.error || '短链暂不可用');
        return;
      }
      await openSharedLink(r);
    } catch (_) {
      if (seq !== searchSeq) return;
      clearResultsBusy();
      toast('短链暂不可用');
    }
    return;
  }
  const share = window.ShareLink && window.ShareLink.parseOfficialShareLink(q);
  if (share) { await openSharedLink(share); return; }
  if (looksLikeShareInput(q)) {
    cancelSearchMore();
    $('detail').hidden = true;
    $('results').hidden = false;
    $('results').innerHTML = '';
    $('results').setAttribute('aria-busy', 'false');
    setToolbarActive('');
    queueData = null;
    toast('只支持官方歌单链接');
    return;
  }
  if (mineRequest) {
    try { mineRequest.abort(); } catch (_) {}
    mineRequest = null;
  }
  cancelSearchMore();
  queueData = null;
  $('detail').hidden = true;
  $('detail').innerHTML = '';
  $('results').hidden = false;
  currentDetailAccount = false;
  setToolbarActive('');
  $('results').innerHTML = '<div class="empty-hint search-loading" role="status">正在搜索…</div>';
  $('results').setAttribute('aria-busy', 'true');
  const source = platform;
  void loadQueueKeys(source);
  const revealGuard = { epoch: userScrollEpoch, blocked: autoScrollSuppressed() };
  revealLatestSearch(seq, source, q, revealGuard);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  searchAbort = controller;
  try {
    const opt = controller ? { signal: controller.signal } : {};
    const r = await api('/api/search?platform=' + source + '&q=' + encodeURIComponent(q), opt);
    if (seq !== searchSeq || source !== platform) return;
    if (!r || !r.ok) {
      $('results').innerHTML = '';
      $('results').setAttribute('aria-busy', 'false');
      toast('搜索失败');
      return;
    }
    const tracks = Array.isArray(r.tracks) ? r.tracks : [];
    const playlists = Array.isArray(r.list) ? r.list : [];
    if (!playlists.length && !tracks.length) {
      $('results').innerHTML = '';
      $('results').setAttribute('aria-busy', 'false');
      toast(r.tracks === null ? '歌曲搜索暂不可用，未找到歌单' : '没有找到');
      return;
    }
    const nextOffsetRaw = Number(r.nextOffset);
    const nextOffset = Number.isFinite(nextOffsetRaw) && nextOffsetRaw > tracks.length ? nextOffsetRaw : tracks.length;
    const hasMore = Boolean(r.hasMore && tracks.length);
    searchMoreState = hasMore
      ? { source, query: q, offset: nextOffset, hasMore: true, loading: false, controller: null }
      : null;
    const songList = tracks.length ? `<div class="sec-title">歌曲</div><ul class="queuelist" id="searchSongs">${tracks.map(track => searchTrackRowHtml(source, track)).join('')}</ul>` : '';
    const moreButton = hasMore ? '<button type="button" class="load-more" id="searchMore" aria-label="加载更多歌曲">更多</button>' : '';
    $('results').innerHTML = songList + moreButton + (tracks.length && playlists.length ? '<div class="sec-title">歌单</div>' : '') +
      renderPlaylistCards(playlists);
    $('results').setAttribute('aria-busy', 'false');
    applyQueueMarkers(source);
    bindSearchTrackRows($('results'), source);
    bindCardClicks($('results'));
    const moreBtn = $('searchMore');
    if (moreBtn) moreBtn.onclick = () => { void loadMoreSearchTracks(); };
    revealLatestSearch(seq, source, q, revealGuard);
  } catch (e) {
    if (seq !== searchSeq || source !== platform) return;
    if (e && e.name === 'AbortError') return;
    $('results').innerHTML = '';
    $('results').setAttribute('aria-busy', 'false');
    if (!(e && e.message === '需要配对')) toast('搜索失败');
  } finally {
    if (searchAbort === controller) searchAbort = null;
  }
}

function fmt(n) {
  if (!n) return '';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

function qqPlaySuccessText(r, fallback) {
  const notice = r && (r.notice || (r.state && r.state.notice));
  if (notice === 'preview-only') return '当前歌曲仅可试听，电脑正在播放试听片段';
  return fallback;
}

function qqWebControlError(r, fallback) {
  if (!r) return fallback;
  if (r.code === 'needs-user-gesture') {
    const detail = String(r.error || '').trim();
    if (detail && !/首次播放尚未激活|浏览器要求先在官网页面手动点一次播放/.test(detail)) return detail;
    return caps?.chrome
      ? '首次播放尚未激活，所选歌曲未开始；请在手机重试点选目标，或到电脑专用 QQ 音乐窗口点一次播放'
      : '首次播放尚未激活，所选歌曲未开始；请先在电脑 QQ 音乐官网点一次播放，激活后再点选';
  }
  if (r.code === 'login-required') return '请先在电脑专用 QQ 音乐窗口登录，完成后会自动识别';
  if (r.code === 'playback-restricted') return r.error || '当前歌曲受版权或会员限制，无法播放';
  if (r.code === 'preview-only') return r.error || '当前歌曲仅可试听，未开始原曲播放';
  if (r.code === 'player-not-running') return r.error || (caps?.chrome
    ? 'QQ 音乐专用窗口未运行，请在手机点「重开 QQ 音乐窗口」或重新启动电脑入口'
    : '专用有界面 QQ 播放器未运行，请重开 QQ 音乐专用 Chrome 窗口打开专用窗口');
  if (r.code === 'player-profile-mismatch') return r.error || '电脑上的播放器使用了另一个浏览器配置目录，请重开 QQ 音乐专用 Chrome 窗口';
  if (r.code === 'player-unauthorized' || r.code === 'player-unreachable') return r.error || '专用播放器未响应，请重开 QQ 音乐专用 Chrome 窗口';
  if (r.code === 'mode-not-changed') return r.error || '官网播放模式没有切换成功，请重试';
  if (r.code === 'seek-not-verified') return r.error || '官网进度条没有跳到指定位置，已恢复实际进度，请重试';
  if (r.code === 'seek-unavailable') return r.error || '当前没有可拖动的播放进度';
  if (r.code === 'invalid-position') return r.error || '播放进度位置不正确';
  if (r.code === 'queue-unavailable') return r.error || '官网队列尚未加载，请先在电脑官网播放器打开歌单';
  if (r.code === 'queue-index-invalid') return r.error || '队列位置不正确，请刷新队列后重试';
  if (r.code === 'pause-other-source-failed' || r.code === 'other-source-unresponsive' || r.code === 'other-source-unverified') {
    return r.error || '另一播放器未能暂停，已取消切换';
  }
  return r.error || fallback;
}

function showMineData(entry) {
  const results = $('results');
  const created = entry.account ? entry.created.map((x) => ({ ...x, account: true })) : entry.created;
  const subscribed = entry.account ? entry.subscribed.map((x) => ({ ...x, account: true })) : entry.subscribed;
  if (!created.length && !subscribed.length) {
    results.innerHTML = `<div class="empty-hint">${entry.isQQ ? '还没有个人歌单，可在电脑 QQ 音乐官网创建或收藏' : '暂无歌单'}</div>`;
    restoreViewScroll('mine');
    return;
  }
  let html = '';
  const titleCreated = entry.isQQ ? '我创建的歌单' : '创建歌单';
  const titleSubscribed = entry.isQQ ? '我收藏的歌单' : '收藏歌单';
  if (created.length) {
    html += `<div class="sec-title">${titleCreated} · ${created.length}</div>${renderPlaylistCards(created)}`;
  }
  if (subscribed.length) {
    html += `<div class="sec-title">${titleSubscribed} · ${subscribed.length}</div>${renderPlaylistCards(subscribed)}`;
  }
  results.innerHTML = html;
  restoreViewScroll('mine');
  bindCardClicks(results, { account: entry.account });
}

async function loadMine(options = {}) {
  const results = $('results');
  const detail = $('detail');
  const refresh = Boolean(options && options.refresh);
  if (refresh) {
    // 后台同步只更新“我的歌单”数据，不抢视图、不清空正在看的列表或歌单详情。
    if (!store.token || activeView !== 'mine' || document.hidden) return;
    if (platform === 'qq' && !platformCaps().webPlayer) return;
    if (mineRequest) return;
  } else {
    results.setAttribute('aria-busy', 'false');
    if (activeView === 'mine') {
      if (!detail.hidden) {
        detail.hidden = true;
        detail.innerHTML = '';
        results.hidden = false;
        currentDetailAccount = false;
        maybeRefreshMine(true);
      } else {
        // 已选中“我的歌单”时再次点击只刷新列表，不取消选中、不清空当前歌单。
        maybeRefreshMine(true);
      }
      return;
    }
    if (platform === 'qq' && !platformCaps().webPlayer) {
      toast('QQ 个人歌单需要在电脑专用 QQ 音乐窗口登录后使用');
      return;
    }
    rememberViewScroll(activeView);
    cancelPendingSearch();
    cancelSearchMore();
    clearResultsBusy();
    queueData = null;
    detail.hidden = true;
    results.hidden = false;
    currentDetailAccount = false;
    setToolbarActive('mine');
  }
  const isQQ = platform === 'qq';
  const cacheKey = isQQ ? 'qq' : 'ne';
  const requestPlatform = platform;
  const cached = mineCache[cacheKey];
  if (!refresh) {
    if (cached) showMineData(cached);
    else {
      results.innerHTML = '<div class="empty-hint" role="status">正在读取歌单…</div>';
      restoreViewScroll('mine');
    }
  }
  const request = new AbortController();
  mineRequest = request;
  lastMineRefreshAt = Date.now();
  try {
    const r = await api('/api/mine?platform=' + cacheKey, { signal: request.signal });
    if (request.signal.aborted) return;
    if (!r || !r.ok) {
      if (isQQ) {
        const msg = qqWebControlError(r, '读取个人歌单失败');
        if (r && r.code === 'login-required') {
          mineCache.qq = null;
          if (platform === requestPlatform && activeView === 'mine' && detail.hidden) {
            results.innerHTML = `<div class="empty-hint" role="status">${esc(msg)}</div>`;
          }
          await tick(true);
        } else if (!cached && !refresh) {
          if (platform === requestPlatform && activeView === 'mine' && detail.hidden) {
            results.innerHTML = `<div class="empty-hint" role="status">${esc(msg)}</div>`;
          }
          toast(msg);
        }
        return;
      }
      if (!cached && !refresh) {
        setToolbarActive('');
        results.innerHTML = '';
        toast(r?.error || '读取歌单失败');
      }
      return;
    }
    const created = Array.isArray(r.created) ? r.created : [];
    const subscribed = Array.isArray(r.subscribed) ? r.subscribed : [];
    const sig = JSON.stringify([created, subscribed]);
    const entry = {
      created, subscribed, isQQ, account: isQQ || Boolean(caps?.chrome),
      sig, at: Date.now()
    };
    mineCache[cacheKey] = entry;
    if (platform === requestPlatform && activeView === 'mine') {
      if (!cached || cached.sig !== sig) {
        if (detail.hidden) rememberViewScroll('mine');
        showMineData(entry);
      }
    }
  } catch (e) {
    if (request.signal.aborted) return;
    if (cached) return;
    if (!refresh) {
      if (!isQQ) setToolbarActive('');
      if (platform === requestPlatform && activeView === 'mine' && detail.hidden) {
        results.innerHTML = e && e.message !== '需要配对' ? '<div class="empty-hint" role="status">读取歌单失败</div>' : '';
      }
      if (e && e.message !== '需要配对') toast('读取歌单失败');
    }
  } finally {
    if (mineRequest === request) mineRequest = null;
  }
}

function maybeRefreshMine(force = false) {
  if (!store.token || document.hidden || activeView !== 'mine') return;
  if (platform === 'qq' && !platformCaps().webPlayer) return;
  if (!autoMineAllowed(platform) || mineRequest) return;
  if (!force && Date.now() - lastMineRefreshAt < MINE_REFRESH_MS) return;
  void loadMine({ refresh: true });
}

function queueCurrentIndexForState(s, data) {
  if (!data || !Array.isArray(data.items) || !data.items.length) return -1;
  const isQQ = data.platform === 'qq';
  const d = s ? (isQQ ? s.qq : s.ne) : null;
  if (!d) return -1;
  const rawIdx = d.queueIndex;
  if (typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < data.items.length) return rawIdx;
  const wantMid = d.mid || (d.currentSong && d.currentSong.mid) || '';
  const wantId = d.id || (d.currentSong && d.currentSong.id) || '';
  const wantTitle = d.title || (d.currentSong && d.currentSong.name) || d.name || '';
  if (wantMid) {
    const i = data.items.findIndex(t => String(t.mid || '') === String(wantMid));
    if (i >= 0) return i;
  }
  if (wantId) {
    const i = data.items.findIndex(t => String(t.id || '') === String(wantId));
    if (i >= 0) return i;
  }
  if (wantTitle) {
    const i = data.items.findIndex(t => String(t.name || '') === String(wantTitle) || String(t.title || '') === String(wantTitle));
    if (i >= 0) return i;
  }
  return -1;
}

function updateQueueHighlightFromState(s) {
  if (!queueData || activeView !== 'queue') { cancelQueueFollow(); return; }
  const items = [...$('results').querySelectorAll('.queue-item')];
  if (!items.length) return;
  const prevIdx = queueData.currentIndex;
  const rawIdx = queueCurrentIndexForState(s || lastState, queueData);
  const total = Array.isArray(queueData.items) ? queueData.items.length : items.length;
  const idx = rawIdx >= 0 && rawIdx < total ? rawIdx : -1;
  queueData.currentIndex = idx;
  for (const li of items) {
    const gi = Number(li.dataset.index);
    const current = gi === idx;
    if (li.classList.contains('current') !== current) li.classList.toggle('current', current);
    if (current) li.setAttribute('aria-current', 'true');
    else li.removeAttribute('aria-current');
    const idxEl = li.querySelector('.q-idx');
    if (idxEl) {
      const want = current ? '▶' : String(gi + 1).padStart(2, '0');
      if (idxEl.textContent !== want) idxEl.textContent = want;
    }
  }
  if (idx !== prevIdx && idx >= 0 && queueData.platform === playTarget) {
    // 本页自己点播切歌不抢滚动位置；其他端切歌且用户没有操作时才跟随。
    const localAction = localQueueActionAt && Date.now() - localQueueActionAt < QUEUE_LOCAL_ACTION_MS;
    if (localAction) {
      localQueueActionAt = 0;
      cancelQueueFollow();
      cancelWindowScroll();
    } else {
      scheduleQueueFollow();
    }
  } else if (idx < 0 || queueData.platform !== playTarget) {
    cancelQueueFollow();
  }
}

function renderQueueResponse(r, source) {
  const isQQ = source === 'qq';
  $('detail').hidden = true;
  $('results').hidden = false;
  currentDetailAccount = false;
  setToolbarActive('queue');
  const list = Array.isArray(r.list) ? r.list : [];
  const total = Number(r.total || list.length);
  queueKeys[source] = new Set(list.map(t => queueKeyFor(source, t)).filter(Boolean));
  if (!list.length) {
    queueData = null;
    queueView = null;
    $('results').innerHTML = `<div class="sec-title">${isQQ ? 'QQ 播放队列' : '播放队列'} · 0 首</div><div class="empty-hint">播放队列为空</div>`;
    restoreViewScroll('queue');
    return;
  }
  let curIdx = -1;
  if (Number.isInteger(Number(r.currentIndex))) curIdx = Number(r.currentIndex);
  else if (Number.isInteger(Number(r.index))) curIdx = Number(r.index);
  if (curIdx < 0) curIdx = list.findIndex((t) => t && t.current);
  cancelWindowScroll();
  queueData = { platform: source, items: list, total, currentIndex: curIdx };
  const stateIdx = queueCurrentIndexForState(lastState, queueData);
  if (stateIdx >= 0) {
    queueData.currentIndex = stateIdx;
    curIdx = stateIdx;
  }
  queueView = null;
  $('results').innerHTML = `
    <div class="sec-title">${isQQ ? 'QQ 播放队列' : '播放队列'} · ${total} 首</div>
    <ul class="queuelist"></ul>`;
  const listEl = $('results').querySelector('.queuelist');
  const listTopDoc = listEl.getBoundingClientRect().top + (window.scrollY || 0) + 1;
  const targetScrollY = Math.max(0, savedViewScroll('queue'));
  const initialCenter = Math.floor(((targetScrollY + window.innerHeight / 2) - listTopDoc) / QUEUE_ROW_HEIGHT);
  const initialRange = queueWindowRange(initialCenter);
  renderQueueWindowRange(initialRange.start, initialRange.end);
  restoreViewScroll('queue');
  revealCurrentQueueRow();
}

async function loadQueue() {
  cancelQueueFollow();
  cancelWindowScroll();
  const loadSeq = ++queueLoadSeq;
  const requestPlatform = platform;
  const isQQ = requestPlatform === 'qq';
  if (isQQ && !platformCaps().webPlayer) {
    toast('QQ 播放队列需要在 QQ 音乐专用窗口就绪后使用');
    return;
  }
  cancelPendingSearch();
  cancelSearchMore();
  const viewSeq = searchSeq;
  const previousView = activeView;
  rememberViewScroll(previousView);
  // 点击开队列即记录视图意图：等待期间整张歌单成功时可触发刷新，离开或换来源后旧响应自动失效。
  setToolbarActive('queue');
  clearResultsBusy();
  let renderedFromCache = false;
  let cachedSig = '';
  const cached = isQQ && lastState && lastState.qq && (lastState.qq.loginRequired || lastState.qq.loggedIn === false)
    ? null
    : readQueueCache(requestPlatform);
  if (cached && cached.list.length) {
    cachedSig = cached.sig;
    renderQueueResponse(cached, requestPlatform);
    renderedFromCache = true;
  }
  try {
    const r = await api(isQQ ? '/api/queue?platform=qq' : '/api/queue');
    if (loadSeq !== queueLoadSeq || platform !== requestPlatform || searchSeq !== viewSeq || activeView !== 'queue') return;
    if (!r || !r.ok) {
      if (renderedFromCache) {
        if (isQQ && r && r.code === 'login-required') {
          clearQueueCache('qq');
          setToolbarActive(previousView);
          await tick(true);
        } else if (isQQ) {
          toast(qqWebControlError(r, '播放队列不可用'));
        } else {
          toast(r?.error || '播放队列不可用');
        }
        return;
      }
      setToolbarActive(previousView);
      if (isQQ) {
        const msg = qqWebControlError(r, '播放队列不可用');
        if (r && r.code === 'login-required') await tick(true);
        else toast(msg);
      } else toast(r?.error || '播放队列不可用');
      return;
    }
    const entry = writeQueueCache(requestPlatform, r);
    if (!renderedFromCache) {
      renderQueueResponse(r, requestPlatform);
      return;
    }
    if (entry && entry.sig !== cachedSig) {
      rememberViewScroll('queue');
      renderQueueResponse(r, requestPlatform);
    } else {
      queueKeys[requestPlatform] = new Set((r.list || []).map(t => queueKeyFor(requestPlatform, t)).filter(Boolean));
      if (lastState) updateQueueHighlightFromState(lastState);
    }
  } catch (e) {
    if (loadSeq === queueLoadSeq && platform === requestPlatform && searchSeq === viewSeq && activeView === 'queue' && !renderedFromCache) {
      setToolbarActive(previousView);
      if (e && e.message !== '需要配对') toast('播放队列不可用');
    }
  }
}

function cancelQueueFollow() {
  if (queueFollowTimer) {
    clearTimeout(queueFollowTimer);
    queueFollowTimer = null;
  }
  queueFollowGuard = null;
}

function queueAutoFollowBlocked() {
  return autoScrollSuppressed() || Boolean(queueReorder) || queueMoveBusy;
}

function scheduleQueueFollow() {
  cancelQueueFollow();
  cancelWindowScroll();
  if (activeView !== 'queue' || !queueData) return;
  if (queueData.platform !== playTarget) return;
  if (queueAutoFollowBlocked()) return;
  const data = queueData;
  const guard = { epoch: userScrollEpoch, platform: queueData.platform };
  queueFollowGuard = guard;
  queueFollowTimer = setTimeout(() => {
    queueFollowTimer = null;
    if (queueFollowGuard !== guard) return;
    queueFollowGuard = null;
    if (activeView !== 'queue' || queueData !== data) return;
    if (platform !== data.platform || playTarget !== data.platform) return;
    if (guard.epoch !== userScrollEpoch) return;
    if (queueAutoFollowBlocked()) return;
    revealCurrentQueueRow();
  }, QUEUE_FOLLOW_DELAY_MS);
}

function stickyHeaderBottom() {
  let bottom = 0;
  for (const sel of ['.top', '.searchbox']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const pos = getComputedStyle(el).position;
    if (pos !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.bottom > 0) bottom = Math.max(bottom, Math.min(window.innerHeight, r.bottom));
  }
  return bottom;
}

function queueRowHtml(t, i, total, currentIdx) {
  const current = i === currentIdx;
  return `
        <li class="queue-item${current ? ' current' : ''}" data-index="${i}" data-track-id="${esc(t.id || '')}" data-mid="${esc(t.mid || '')}"${current ? ' aria-current="true"' : ''}>
          <button class="queue-play" data-index="${i}" aria-label="播放 ${esc(t.name)}">
            <span class="q-idx">${current ? '▶' : String(i + 1).padStart(2, '0')}</span>
            <span class="q-meta">
              <div class="q-name">${esc(t.name)}</div>
              <div class="q-art">${esc(t.artist || '')}${t.duration ? ' · ' + mmss(t.duration) : ''}</div>
            </span>
          </button>
          <button class="queue-drag" type="button" data-drag-index="${i}" aria-label="拖动调整 ${esc(t.name)} 的顺序" title="拖动调整顺序"${total < 2 ? ' disabled aria-disabled="true"' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="12" r="1" /><circle cx="9" cy="5" r="1" /><circle cx="9" cy="19" r="1" /><circle cx="15" cy="12" r="1" /><circle cx="15" cy="5" r="1" /><circle cx="15" cy="19" r="1" /></svg></button>
        </li>`;
}

function queueWindowRange(centerIndex) {
  const total = queueData && Array.isArray(queueData.items) ? queueData.items.length : 0;
  if (!total) return { start: 0, end: 0 };
  if (total <= QUEUE_FULL_RENDER_LIMIT) return { start: 0, end: total };
  const span = QUEUE_CHUNK * 3;
  const center = Math.max(0, Math.min(total - 1, Number(centerIndex) || 0));
  const centerChunk = Math.floor(center / QUEUE_CHUNK);
  let start = Math.max(0, (centerChunk - 1) * QUEUE_CHUNK);
  if (start + span > total) start = Math.max(0, total - span);
  return { start, end: Math.min(total, start + span) };
}

function renderQueueWindowRange(start, end) {
  if (!queueData || !Array.isArray(queueData.items)) return;
  const list = $('results').querySelector('.queuelist');
  if (!list) return;
  const items = queueData.items;
  const total = items.length;
  const from = Math.max(0, Math.min(total, Math.floor(start)));
  const to = Math.max(from, Math.min(total, Math.floor(end)));
  const currentIdx = Number.isInteger(queueData.currentIndex) ? queueData.currentIndex : -1;
  let html = '';
  if (from > 0) html += `<li class="queue-spacer" aria-hidden="true" style="height:${from * QUEUE_ROW_HEIGHT}px"></li>`;
  for (let i = from; i < to; i++) html += queueRowHtml(items[i], i, total, currentIdx);
  if (to < total) html += `<li class="queue-spacer" aria-hidden="true" style="height:${(total - to) * QUEUE_ROW_HEIGHT}px"></li>`;
  list.innerHTML = html;
  queueView = { start: from, end: to };
  bindQueueInteractions();
}

function syncQueueWindowToScroll() {
  if (activeView !== 'queue' || !queueData || !queueView || queueReorder) return false;
  const list = $('results').querySelector('.queuelist');
  const items = queueData.items;
  if (!list || !Array.isArray(items) || !items.length) return false;
  const total = items.length;
  const scrollY = window.scrollY || 0;
  const listRect = list.getBoundingClientRect();
  const contentTop = listRect.top + scrollY + 1;
  const firstVisible = Math.floor((scrollY - contentTop) / QUEUE_ROW_HEIGHT);
  const lastVisible = Math.ceil((scrollY + window.innerHeight - contentTop) / QUEUE_ROW_HEIGHT);
  const { start, end } = queueView;
  const margin = 8;
  const coveredTop = firstVisible >= start + (start === 0 ? 0 : margin);
  const coveredBottom = lastVisible <= end - (end === total ? 0 : margin);
  if (coveredTop && coveredBottom) return false;
  const centerIndex = Math.floor(((scrollY + window.innerHeight / 2) - contentTop) / QUEUE_ROW_HEIGHT);
  const range = queueWindowRange(centerIndex);
  if (range.start === start && range.end === end) return false;
  renderQueueWindowRange(range.start, range.end);
  return true;
}

function scheduleQueueWindowSync() {
  if (queueWindowSyncRaf || activeView !== 'queue' || !queueData || !queueView || queueReorder) return;
  queueWindowSyncRaf = requestAnimationFrame(() => {
    queueWindowSyncRaf = 0;
    syncQueueWindowToScroll();
  });
}

function queueRowViewportRect(index) {
  const results = $('results');
  const list = results.querySelector('.queuelist');
  if (!list) return null;
  const row = results.querySelector(`.queue-item[data-index="${index}"]`);
  if (row) {
    const rect = row.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height || QUEUE_ROW_HEIGHT };
  }
  const listRect = list.getBoundingClientRect();
  const height = QUEUE_ROW_HEIGHT;
  const top = listRect.top + 1 + index * height;
  return { top, bottom: top + height, height };
}

// 切入播放列表时把当前播放歌曲平滑滚到可见区域中间（避开冻结的顶栏、搜索框和底部固定播放坞），
// 队列很长时不用手动翻找；已在可见范围内则保持原滚动位置。
function revealCurrentQueueRow() {
  if (activeView !== 'queue' || !queueData) return;
  const idx = Number.isInteger(queueData.currentIndex) ? queueData.currentIndex : -1;
  if (idx < 0) return;
  const rect = queueRowViewportRect(idx);
  if (!rect) return;
  const topBound = stickyHeaderBottom();
  const dockEl = $('playerDock');
  const dockRect = dockEl ? dockEl.getBoundingClientRect() : null;
  const dockFixed = Boolean(dockEl && dockRect && getComputedStyle(dockEl).position === 'fixed');
  const bottomBound = dockFixed
    ? Math.max(topBound, Math.min(window.innerHeight, dockRect.top - 8))
    : window.innerHeight;
  const margin = 6;
  if (rect.top >= topBound + margin && rect.bottom <= bottomBound - margin) {
    cancelWindowScroll();
    return;
  }
  const targetCenter = topBound + (bottomBound - topBound) / 2;
  const rowCenter = rect.top + rect.height / 2;
  animateWindowScrollTo(Math.max(0, window.scrollY + rowCenter - targetCenter), { onScroll: syncQueueWindowToScroll });
}

function setQueueIndices() {
  const rows = [...$('results').querySelectorAll('.queue-item')];
  const base = queueView ? queueView.start : 0;
  rows.forEach((li, i) => {
    const globalIndex = base + i;
    li.dataset.index = String(globalIndex);
    const play = li.querySelector('.queue-play');
    if (play) play.dataset.index = String(globalIndex);
    const drag = li.querySelector('.queue-drag');
    if (drag) drag.dataset.dragIndex = String(globalIndex);
    const idxEl = li.querySelector('.q-idx');
    if (idxEl) idxEl.textContent = li.classList.contains('current') ? '▶' : String(globalIndex + 1).padStart(2, '0');
  });
}

function bindQueueInteractions() {
  const results = $('results');
  results.querySelectorAll('.queue-play').forEach(el => {
    el.onclick = () => { void queuePlay(Number(el.dataset.index)); };
  });
  results.querySelectorAll('.queue-drag').forEach(handle => {
    handle.onpointerdown = (e) => { startQueueDrag(e, handle); };
    handle.onkeydown = (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      if (queueMoveBusy || activeView !== 'queue' || !queueData) return;
      const row = handle.closest('.queue-item');
      if (!row) return;
      const from = Number(row.dataset.index);
      const total = Array.isArray(queueData.items) ? queueData.items.length : 0;
      const to = from + (e.key === 'ArrowUp' ? -1 : 1);
      if (!Number.isInteger(from) || from < 0 || to < 0 || to >= total) return;
      void moveQueueRow(from, to, { focusHandle: true });
    };
  });
}

function startQueueDrag(e, handle) {
  if (queueMoveBusy || playRequestBusy || activeView !== 'queue' || !queueData) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const row = handle.closest('.queue-item');
  if (!row) return;
  const results = $('results');
  const rows = [...results.querySelectorAll('.queue-item')];
  const items = queueData.items;
  if (!Array.isArray(items) || items.length < 2) return;
  const fromLocal = rows.indexOf(row);
  const base = queueView ? queueView.start : 0;
  const from = Number(row.dataset.index);
  if (fromLocal < 0 || !Number.isInteger(from)) return;
  e.preventDefault();
  rows.forEach(r => {
    r.__reorderToken = (r.__reorderToken || 0) + 1;
    r.style.transition = 'none';
    r.style.transform = '';
  });
  const rects = rows.map(r => r.getBoundingClientRect());
  const state = {
    pointerId: e.pointerId, handle, row, rows, from, fromLocal, base, to: from,
    startY: e.clientY, lastClientY: e.clientY, startScrollY: window.scrollY || 0,
    rects, active: true, moved: false
  };
  state.recalc = () => {
    const scrollDelta = (window.scrollY || 0) - state.startScrollY;
    const pointerDelta = state.lastClientY - state.startY;
    const dy = pointerDelta + scrollDelta;
    row.style.transform = `translateY(${dy}px)`;
    const own = rects[fromLocal];
    const center = own.top + own.height / 2 + pointerDelta;
    let target = from;
    for (let j = 0; j < rows.length; j++) {
      if (j === fromLocal) continue;
      const globalIndex = base + j;
      const mid = rects[j].top - scrollDelta + rects[j].height / 2;
      if (globalIndex < from && center < mid) target = Math.min(target, globalIndex);
      else if (globalIndex > from && center > mid) target = Math.max(target, globalIndex);
    }
    if (target !== state.to) {
      state.to = target;
      state.updateShifts();
    }
  };
  state.updateShifts = () => {
    rows.forEach((r, j) => {
      if (j === fromLocal) return;
      const globalIndex = base + j;
      let shift = 0;
      if (state.to > from && globalIndex > from && globalIndex <= state.to) shift = -rects[fromLocal].height;
      else if (state.to < from && globalIndex >= state.to && globalIndex < from) shift = rects[fromLocal].height;
      r.style.transition = 'transform 130ms ease';
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  state.onMove = (ev) => {
    if (!state.active || ev.pointerId !== state.pointerId) return;
    ev.preventDefault();
    state.lastClientY = ev.clientY;
    if (Math.abs(ev.clientY - state.startY) > 4) state.moved = true;
    state.recalc();
  };
  state.onUp = (ev) => {
    if (ev.pointerId !== state.pointerId) return;
    ev.preventDefault();
    finishQueueDrag(true);
  };
  state.onCancel = (ev) => {
    if (ev.pointerId !== state.pointerId) return;
    finishQueueDrag(false);
  };
  queueReorder = state;
  try { handle.setPointerCapture(e.pointerId); } catch (_) {}
  handle.addEventListener('pointermove', state.onMove);
  handle.addEventListener('pointerup', state.onUp);
  handle.addEventListener('pointercancel', state.onCancel);
  row.classList.add('is-dragging');
  const list = results.querySelector('.queuelist');
  if (list) list.classList.add('is-sorting');
  document.body.classList.add('is-reordering');
  // 只把屏幕底部的固定播放坞当作下边界；PC 两栏布局里播放坞在左上角粘性定位，不能算底部遮挡。
  const topEdge = stickyHeaderBottom() + 36;
  const dock = $('playerDock');
  const dockRect = dock ? dock.getBoundingClientRect() : null;
  let dockIsBottomFixed = false;
  if (dock && dockRect && dockRect.top > 0 && dockRect.top < window.innerHeight) {
    try { dockIsBottomFixed = getComputedStyle(dock).position === 'fixed'; } catch (_) {}
  }
  const bottomEdge = (dockIsBottomFixed ? dockRect.top : window.innerHeight) - 56;
  const scrollLoop = () => {
    if (!state.active) return;
    const y = state.lastClientY;
    let delta = 0;
    if (y < topEdge) delta = -12;
    else if (y > bottomEdge) delta = 12;
    if (state.moved && delta) {
      const before = window.scrollY || 0;
      window.scrollBy(0, delta);
      if ((window.scrollY || 0) !== before) state.recalc();
    }
    queueDragRaf = requestAnimationFrame(scrollLoop);
  };
  queueDragRaf = requestAnimationFrame(scrollLoop);
}

function finishQueueDrag(commit) {
  const state = queueReorder;
  if (!state || !state.active) return;
  state.active = false;
  queueReorder = null;
  if (queueDragRaf !== null) {
    cancelAnimationFrame(queueDragRaf);
    queueDragRaf = null;
  }
  const { handle, row, rows, from, to, pointerId, base } = state;
  handle.removeEventListener('pointermove', state.onMove);
  handle.removeEventListener('pointerup', state.onUp);
  handle.removeEventListener('pointercancel', state.onCancel);
  try {
    if (handle.hasPointerCapture && handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  } catch (_) {}
  try { handle.blur(); } catch (_) {}
  document.body.classList.remove('is-reordering');
  const list = $('results').querySelector('.queuelist');
  if (list) list.classList.remove('is-sorting');
  row.classList.remove('is-dragging');
  const firstRects = rows.map(r => r.getBoundingClientRect());
  clearQueueRowMotion(rows);
  if (commit && state.moved && to !== from) {
    void moveQueueRow(from, to, { firstRects, base });
  } else {
    playReorderTransition(rows, firstRects);
  }
}

function clearQueueRowMotion(rows) {
  for (const r of rows) {
    r.__reorderToken = (r.__reorderToken || 0) + 1;
    r.style.transition = 'none';
    r.style.transform = '';
  }
}

// 调序后按前后矩形差做 FLIP：被移动行从松手位置/旧位置滑到新槽位，其余行连续补位，避免瞬间跳行。
function playReorderTransition(rows, firstRects) {
  if (!rows.length || !Array.isArray(firstRects) || prefersReducedMotion()) {
    for (const r of rows) {
      r.style.transition = '';
      r.style.transform = '';
    }
    return;
  }
  const items = rows.map((row, i) => {
    const before = firstRects[i];
    const after = row.getBoundingClientRect();
    return { row, dx: before ? before.left - after.left : 0, dy: before ? before.top - after.top : 0 };
  });
  let moving = false;
  for (const item of items) {
    item.row.__reorderToken = (item.row.__reorderToken || 0) + 1;
    item.row.style.transition = 'none';
    if (Math.abs(item.dx) > 0.5 || Math.abs(item.dy) > 0.5) {
      moving = true;
      item.row.style.transform = `translate(${item.dx}px, ${item.dy}px)`;
    } else {
      item.row.style.transform = '';
    }
  }
  if (!moving) {
    for (const item of items) {
      item.row.style.transition = '';
      item.row.style.transform = '';
    }
    return;
  }
  void document.body.offsetHeight;
  const movingRows = [];
  for (const item of items) {
    if (Math.abs(item.dx) <= 0.5 && Math.abs(item.dy) <= 0.5) {
      item.row.style.transition = '';
      item.row.style.transform = '';
      continue;
    }
    item.row.style.transition = 'transform 220ms cubic-bezier(.22, .8, .25, 1)';
    item.row.style.transform = '';
    movingRows.push({ row: item.row, token: item.row.__reorderToken });
  }
  setTimeout(() => {
    for (const { row, token } of movingRows) {
      if (row.__reorderToken !== token) continue;
      row.style.transition = '';
      row.style.transform = '';
    }
  }, 260);
}

async function moveQueueRow(from, to, options = {}) {
  if (queueMoveBusy || activeView !== 'queue' || !queueData) return;
  const results = $('results');
  const list = results.querySelector('.queuelist');
  const rows = [...results.querySelectorAll('.queue-item')];
  const items = Array.isArray(queueData.items) ? queueData.items : null;
  if (!list || !items || from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return;
  const source = platform;
  const isQQ = source === 'qq';
  const base = Number.isInteger(options.base) ? options.base : (queueView ? queueView.start : 0);
  const localFrom = from - base;
  const localTo = to - base;
  const row = localFrom >= 0 ? rows[localFrom] : null;
  const canUseDom = Boolean(row && row.dataset.index === String(from) && localTo >= 0 && localTo < rows.length);
  const firstRects = canUseDom ? (options.firstRects || rows.map(r => r.getBoundingClientRect())) : null;
  queueMoveBusy = true;
  if (canUseDom) {
    clearQueueRowMotion(rows);
    if (to > from) list.insertBefore(row, rows[localTo].nextSibling);
    else list.insertBefore(row, rows[localTo]);
    playReorderTransition(rows, firstRects);
  }
  const moved = items.splice(from, 1)[0];
  items.splice(to, 0, moved);
  let currentIndex = Number.isInteger(queueData.currentIndex) ? queueData.currentIndex : -1;
  if (currentIndex === from) currentIndex = to;
  else if (from < to && currentIndex > from && currentIndex <= to) currentIndex -= 1;
  else if (from > to && currentIndex >= to && currentIndex < from) currentIndex += 1;
  queueData.currentIndex = currentIndex;
  if (canUseDom) {
    setQueueIndices();
  } else {
    const range = queueWindowRange(to);
    renderQueueWindowRange(range.start, range.end);
  }
  if (options.focusHandle) {
    const nextHandle = row && row.isConnected ? row.querySelector('.queue-drag')
      : results.querySelector(`.queue-item[data-index="${to}"] .queue-drag`);
    if (nextHandle) { try { nextHandle.focus({ preventScroll: true }); } catch (_) { nextHandle.focus(); } }
  }
  try {
    const body = isQQ
      ? { platform: 'qq', action: 'move', from, to }
      : { action: 'move', from, to };
    const r = await api('/api/queue', { method: 'POST', body: JSON.stringify(body) });
    if (!r || !r.ok) {
      clearQueueCache(source);
      toast(isQQ ? qqWebControlError(r, '调整顺序失败') : ((r && r.error) || '调整顺序失败'));
      if (activeView === 'queue' && platform === source) await loadQueue();
    } else {
      if (queueData && queueData.platform === source) {
        writeQueueCache(source, { list: queueData.items, total: queueData.total, currentIndex: queueData.currentIndex });
      }
      try { await tick(true); } catch (_) {}
    }
  } catch (e) {
    if (e && e.message !== '需要配对') toast('调整顺序失败');
    if (activeView === 'queue' && platform === source) {
      try { await loadQueue(); } catch (_) {}
    }
  } finally {
    queueMoveBusy = false;
  }
}

async function queuePlay(index) {
  localQueueActionAt = Date.now();
  const requestPlatform = platform;
  const isQQ = requestPlatform === 'qq';
  if (playRequestBusy) return;
  playRequestBusy = true;
  stateEpoch += 1;
  const row = [...$('results').querySelectorAll('.queue-item')].find(li => Number(li.dataset.index) === Number(index));
  const button = row ? row.querySelector('.queue-play') : null;
  const line = row ? row.querySelector('.q-art') : null;
  markRowPending(row, button, line);
  let failed = false;
  let failMsg = '';
  let r = null;
  try {
    r = await api('/api/queue', { method: 'POST', body: JSON.stringify(isQQ ? { platform: 'qq', action: 'play', index } : { action: 'play', index }) });
    if (!r || !r.ok) {
      failed = true;
      failMsg = isQQ ? qqWebControlError(r, '队列切歌失败') : (r?.error || '切歌失败');
    } else {
      setPlayTarget(isQQ ? 'qq' : 'ne');
    }
  } catch (e) {
    failed = true;
    failMsg = '切歌失败';
  }
  if (failed) {
    toast(failMsg);
    finishRowError(row, button, line, failMsg, () => { void queuePlay(index); }, '重试播放队列中的这首歌');
  } else {
    finishRowOk(row, button, line);
    if (queueData && queueData.platform === requestPlatform && Number.isInteger(Number(index))) {
      queueData.currentIndex = Number(index);
      writeQueueCache(requestPlatform, { list: queueData.items, total: queueData.total, currentIndex: queueData.currentIndex });
    }
    if (isQQ) toast(qqPlaySuccessText(r, '已在电脑 QQ 播放所选歌曲'));
  }
  playRequestBusy = false;
  try { await tick(true); } catch (_) {}
}

async function playAll(id, index, button) {
  localQueueActionAt = Date.now();
  const source = platform;
  const statusEl = $('playStatus');
  const qqStatus = source === 'qq' ? statusEl : null;
  if (button && button.disabled) return;
  if (playRequestBusy) return;
  const webMode = source === 'qq' && Boolean(platformCaps().webPlayer);
  const account = (webMode || caps?.chrome) && currentDetailAccount;
  const report = text => { if (statusEl) statusEl.textContent = text; else toast(text); };
  const controller = qqStatus ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 50000) : null;
  playRequestBusy = true;
  stateEpoch += 1;
  const row = button ? button.closest('li') : null;
  const line = button ? (button.querySelector('.a') || button.querySelector('.name')) : null;
  if (row) markRowPending(row, button, line);
  if (statusEl) {
    statusEl.classList.remove('has-error');
    if (!qqStatus) statusEl.textContent = '';
  }
  if (qqStatus) report('正在电脑 QQ 定位歌曲并确认播放…');
  try {
    const payload = { platform: source, id };
    if (typeof index === 'number' && index >= 0) payload.index = index;
    if (account) payload.account = true;
    const r = await api('/api/play', { method: 'POST', body: JSON.stringify(payload), signal: controller?.signal });
    if (!r || !r.ok) {
      let msg = '';
      if (r && r.source === 'qq-web' && r.code === 'needs-user-gesture') {
        msg = caps?.chrome
          ? '首次播放尚未激活，所选歌曲未开始；请在手机重试点选目标，或到电脑专用 QQ 音乐窗口点一次播放'
          : '首次播放尚未激活，所选歌曲未开始；请先在电脑官网点一次播放，激活后回来重新点选';
      } else if (r && r.source === 'qq-web' && r.code === 'login-required') {
        msg = '请先在电脑专用 QQ 音乐窗口登录，完成后会自动识别';
      } else if (r && r.source === 'qq-web' && r.code === 'pause-other-source-failed') {
        msg = r.error || '无法暂停另一播放器，已取消切换';
      } else if (r && r.source === 'qq-web') {
        msg = qqWebControlError(r, '未能确认原曲开始播放');
      } else {
        msg = (r && r.error) || '客户端不支持';
      }
      report(msg);
      toast(msg);
      if (statusEl) statusEl.classList.add('has-error');
      if (row) finishRowError(row, button, line, msg, () => { void playAll(id, index, button); }, '重试播放这首歌');
      return;
    }
    setPlayTarget(source);
    void loadQueueKeys(source);
    if (row) finishRowOk(row, button, line);
    if (statusEl) statusEl.classList.remove('has-error');
    if (qqStatus && r.source === 'qq-web') {
      report(qqPlaySuccessText(r, '已在电脑 QQ 开始播放'));
      toast(qqPlaySuccessText(r, '已在电脑 QQ 开始播放'));
    } else {
      if (statusEl) statusEl.textContent = '';
      toast(r.mode === 'play' ? '已开始播放' : '已在电脑打开');
    }
    // 点歌成功可能已替换整条播放队列，清掉对应缓存；仍在队列页时重新读取实际列表。
    clearQueueCache(source);
    if (activeView === 'queue' && platform === source) await loadQueue();
  } catch (e) {
    let msg = '发送失败';
    if (controller?.signal.aborted) {
      msg = '等待电脑响应超时，请查看电脑上的专用 Chrome 窗口后重试';
    }
    report(msg);
    toast(msg);
    if (statusEl) statusEl.classList.add('has-error');
    if (row) finishRowError(row, button, line, msg, () => { void playAll(id, index, button); }, '重试播放这首歌');
  } finally {
    if (controller) clearTimeout(timeout);
    playRequestBusy = false;
    try { await tick(true); } catch (_) {}
  }
}

function playlistRowHtml(s, i, selectedPlatform, webQq, canPlayTrack) {
  const missingMid = webQq && !s.mid;
  const addId = String(s.mid || s.id || '');
  const added = isQueueKeyKnown(selectedPlatform, s);
  return `
        <li data-index="${i}" data-track-key="${esc(queueKeyFor(selectedPlatform, s))}">
          <button class="track-btn" data-index="${i}"${canPlayTrack && !missingMid ? '' : ' disabled'} aria-label="${missingMid ? '缺少官方歌曲标识，暂不能播放 ' : '播放 '}${esc(s.name)}"${missingMid ? ' title="缺少官方歌曲标识"' : ''}>
            <span class="idx">${String(i + 1).padStart(2, '0')}</span>
            <span class="t">
              <div class="name">${esc(s.name)}</div>
              <div class="a">${esc(s.artist || '')}${s.dur ? ' · ' + mmss(s.dur) : ''}${missingMid ? ' · 缺少官方歌曲标识' : ''}</div>
            </span>
          </button>
          ${queueAddButtonHtml(addId, s.name, !addId, added)}
        </li>`;
}

function bindPlaylistRows(selectedPlatform, playlistId, canPlayTrack) {
  const detail = $('detail');
  if (!detail) return;
  bindQueueAddButtons(detail, selectedPlatform);
  if (!canPlayTrack) return;
  detail.querySelectorAll('.songlist .track-btn').forEach(el => {
    el.onclick = () => playAll(playlistId, Number(el.dataset.index), el);
  });
}

function playlistWindowRange(centerIndex, total) {
  if (!total) return { start: 0, end: 0 };
  if (total <= PLAYLIST_FULL_RENDER_LIMIT) return { start: 0, end: total };
  const span = PLAYLIST_CHUNK * 3;
  const center = Math.max(0, Math.min(total - 1, Number(centerIndex) || 0));
  const centerChunk = Math.floor(center / PLAYLIST_CHUNK);
  let start = Math.max(0, (centerChunk - 1) * PLAYLIST_CHUNK);
  if (start + span > total) start = Math.max(0, total - span);
  return { start, end: Math.min(total, start + span) };
}

function renderPlaylistWindowRange(start, end) {
  const view = playlistWindow;
  if (!view || !Array.isArray(view.songs)) return;
  const list = $('detail').querySelector('.songlist');
  if (!list) return;
  const total = view.songs.length;
  const from = Math.max(0, Math.min(total, Math.floor(start)));
  const to = Math.max(from, Math.min(total, Math.floor(end)));
  let html = '';
  if (from > 0) html += `<li class="playlist-spacer" aria-hidden="true" style="height:${from * PLAYLIST_ROW_HEIGHT}px"></li>`;
  for (let i = from; i < to; i++) {
    html += playlistRowHtml(view.songs[i], i, view.platform, view.webQq, view.canPlayTrack);
  }
  if (to < total) html += `<li class="playlist-spacer" aria-hidden="true" style="height:${(total - to) * PLAYLIST_ROW_HEIGHT}px"></li>`;
  list.innerHTML = html;
  view.start = from;
  view.end = to;
  bindPlaylistRows(view.platform, view.id, view.canPlayTrack);
  applyQueueMarkers(view.platform);
}

function syncPlaylistWindowToScroll(force = false) {
  const view = playlistWindow;
  if (!view || !Array.isArray(view.songs) || $('detail').hidden) return false;
  const list = $('detail').querySelector('.songlist');
  if (!list) return false;
  const total = view.songs.length;
  if (total <= PLAYLIST_FULL_RENDER_LIMIT) return false;
  const scrollY = window.scrollY || 0;
  const listTop = list.getBoundingClientRect().top + scrollY + 1;
  const center = Math.floor(((scrollY + window.innerHeight / 2) - listTop) / PLAYLIST_ROW_HEIGHT);
  const range = playlistWindowRange(center, total);
  if (range.start === view.start && range.end === view.end) return false;
  if (!force) {
    const firstVisible = Math.floor((scrollY - listTop) / PLAYLIST_ROW_HEIGHT);
    const lastVisible = Math.ceil((scrollY + window.innerHeight - listTop) / PLAYLIST_ROW_HEIGHT);
    const margin = 8;
    const coveredTop = firstVisible >= view.start + (view.start === 0 ? 0 : margin);
    const coveredBottom = lastVisible <= view.end - (view.end === total ? 0 : margin);
    if (coveredTop && coveredBottom) return false;
  }
  renderPlaylistWindowRange(range.start, range.end);
  return true;
}

function schedulePlaylistWindowSync() {
  if (playlistWindowSyncRaf) return;
  playlistWindowSyncRaf = requestAnimationFrame(() => {
    playlistWindowSyncRaf = 0;
    syncPlaylistWindowToScroll();
  });
}

async function openPlaylist(id, options = {}) {
  const detail = $('detail');
  const selectedPlatform = platform;
  const account = (selectedPlatform === 'qq' || caps?.chrome) && Boolean(options && options.account);
  currentDetailAccount = account;
  void loadQueueKeys(selectedPlatform);
  cancelPendingSearch();
  clearResultsBusy();
  cancelWindowScroll();
  queueData = null;
  playlistWindow = null;
  detail.hidden = false;
  $('results').hidden = true;
  detail.innerHTML = '<p class="play-status detail-loading" role="status">正在读取歌单…</p>';
  await loadCaps();
  if (detail.hidden || platform !== selectedPlatform) return;
  const bindBack = () => {
    const btn = $('detailBack');
    if (!btn) return;
    btn.onclick = () => {
      playlistWindow = null;
      detail.hidden = true;
      detail.innerHTML = '';
      $('results').hidden = false;
      currentDetailAccount = false;
    };
  };
  try {
    const url = '/api/playlist?platform=' + selectedPlatform + '&id=' + encodeURIComponent(id) + (account ? '&account=1' : '');
    const r = await api(url);
    if (detail.hidden || platform !== selectedPlatform) return;
    if (!r.ok) {
      const msg = selectedPlatform === 'qq'
        ? qqWebControlError(r, '读取失败')
        : (r?.error || '读取失败');
      detail.innerHTML = `<button type="button" class="back-btn" id="detailBack" aria-label="返回">← 返回</button><p class="play-status has-error" role="status">${esc(msg)}</p>`;
      bindBack();
      if (selectedPlatform === 'qq' && (r.code === 'login-required' || r.code === 'player-not-running')) {
        await tick(true);
      } else {
        toast(msg);
      }
      return;
    }
    const p = r.playlist;
    const c = platformCaps();
    const webQq = platform === 'qq' && Boolean(c.webPlayer);
    const qqLoggedOut = webQq && lastState && lastState.qq && (lastState.qq.loginRequired || lastState.qq.loggedIn === false || lastState.qq.code === 'login-required');
    const canPlayTrack = webQq ? (Boolean(c.trackPlay) && !qqLoggedOut) : (platform === 'ne' && Boolean(c.playlistPlay));
    const songs = Array.isArray(p.songs) ? p.songs : [];
    const initialStatus = webQq && qqLoggedOut
      ? '请先在电脑专用 QQ 音乐窗口登录，完成后会自动识别'
      : (songs.length ? '' : '歌单里还没有歌曲');
    const accountTag = account ? '<span class="tag-account">我的歌单</span>' : '';

    const windowed = songs.length > PLAYLIST_FULL_RENDER_LIMIT;
    const initialEnd = windowed ? Math.min(songs.length, PLAYLIST_CHUNK * 3) : songs.length;
    $('detail').innerHTML = `
      <button type="button" class="back-btn" id="detailBack" aria-label="返回">← 返回</button>
      <h2>${accountTag}${esc(p.name)}</h2>
      <div class="sub">${p.count} 首${p.creator ? ' · ' + esc(p.creator) : ''}</div>
      <p class="play-status" id="playStatus" role="status">${esc(initialStatus)}</p>
      <ul class="songlist${windowed ? ' songlist--windowed' : ''}">${songs.slice(0, initialEnd).map((s, i) => playlistRowHtml(s, i, selectedPlatform, webQq, canPlayTrack)).join('')}</ul>`;

    applyQueueMarkers(selectedPlatform);
    bindBack();
    if (windowed) {
      playlistWindow = {
        id: p.id,
        platform: selectedPlatform,
        webQq,
        canPlayTrack,
        songs,
        start: -1,
        end: -1
      };
      syncPlaylistWindowToScroll(true);
    }
    bindPlaylistRows(selectedPlatform, p.id, canPlayTrack);
  } catch (e) {
    if (detail.hidden || platform !== selectedPlatform) return;
    detail.innerHTML = '<button type="button" class="back-btn" id="detailBack" aria-label="返回">← 返回</button><p class="play-status has-error" role="status">读取失败，请稍后重试</p>';
    bindBack();
    toast('读取失败');
  }
}

const seekEl = $('seek');
let touchSeekId = null;
let touchSeekActive = false;
function seekValueAtX(clientX) {
  const max = Number(seekEl.max);
  if (!Number.isFinite(max) || max <= 0) return Number(seekEl.value) || 0;
  const rect = seekEl.getBoundingClientRect();
  if (!(rect.width > 0)) return Number(seekEl.value) || 0;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.max(0, Math.min(max, Math.round(ratio * max)));
}
function previewSeekValue(value) {
  seekEl.value = String(value);
  $('pos').textContent = mmss(value);
  updateSeekFill();
}
function seekTouchIdOf(t) {
  return t && t.identifier != null ? t.identifier : 0;
}
function finishTouchSeek(commit) {
  if (!touchSeekActive) return;
  touchSeekActive = false;
  touchSeekId = null;
  isSeeking = false;
  if (commit && !seekEl.disabled) commitSeek(Number(seekEl.value));
}
seekEl.addEventListener('pointerdown', () => { if (!seekEl.disabled) isSeeking = true; });
seekEl.addEventListener('mousedown', () => { if (!seekEl.disabled) isSeeking = true; });
seekEl.addEventListener('touchstart', (e) => {
  if (seekEl.disabled) return;
  const t = e.touches && e.touches[0];
  if (!t || !Number.isFinite(Number(t.clientX))) return;
  touchSeekId = seekTouchIdOf(t);
  touchSeekActive = true;
  isSeeking = true;
  previewSeekValue(seekValueAtX(Number(t.clientX)));
  if (e.cancelable) e.preventDefault();
}, { passive: false });
seekEl.addEventListener('touchmove', (e) => {
  if (!touchSeekActive || seekEl.disabled) return;
  const list = [...(e.touches || [])];
  const t = list.find((item) => seekTouchIdOf(item) === touchSeekId) || list[0];
  if (!t || !Number.isFinite(Number(t.clientX))) return;
  previewSeekValue(seekValueAtX(Number(t.clientX)));
  if (e.cancelable) e.preventDefault();
}, { passive: false });
seekEl.addEventListener('touchend', (e) => {
  if (!touchSeekActive) return;
  if (e.cancelable) e.preventDefault();
  finishTouchSeek(true);
}, { passive: false });
seekEl.addEventListener('touchcancel', () => { finishTouchSeek(false); });
seekEl.addEventListener('input', () => {
  if (seekEl.disabled || touchSeekActive) return;
  isSeeking = true;
  $('pos').textContent = mmss(seekEl.value);
  updateSeekFill();
});
seekEl.addEventListener('change', () => {
  if (seekEl.disabled || touchSeekActive) return;
  isSeeking = false;
  commitSeek(Number(seekEl.value));
});
['pointerup', 'pointercancel'].forEach(ev => {
  seekEl.addEventListener(ev, () => {
    setTimeout(() => { if (!touchSeekActive) isSeeking = false; }, 60);
  });
});

const volumeRangeEl = $('volumeRange');
const volumeSliderEl = $('volumeSlider');
function isDesktopVolumeLayout() {
  return Boolean(window.matchMedia && window.matchMedia('(min-width: 900px)').matches);
}
function volumePercentAtY(clientY) {
  const rail = $('volumeRail');
  const desktopRail = isDesktopVolumeLayout() && rail ? rail.getBoundingClientRect() : null;
  const rect = desktopRail && desktopRail.height > 0 ? desktopRail : volumeRangeEl.getBoundingClientRect();
  if (!(rect.height > 0)) return Number(volumeRangeEl.value) || 0;
  const ratio = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
  return Math.round(ratio * 100);
}
function volumeTouchIdOf(t) {
  return t && t.identifier != null ? t.identifier : 0;
}
function finishTouchVolume(commit) {
  if (!volumeTouchActive) return;
  volumeTouchActive = false;
  volumeTouchId = null;
  if (commit && !volumeRangeEl.disabled) {
    volumeAdjusting = false;
    commitVolume(Number(volumeRangeEl.value) / 100);
  } else {
    volumeAdjusting = false;
    restoreActualVolume();
  }
}
volumeRangeEl.addEventListener('input', () => {
  if (volumeRangeEl.disabled || volumeTouchActive) return;
  volumeAdjusting = true;
  previewVolumePercent(Number(volumeRangeEl.value));
});
volumeRangeEl.addEventListener('change', () => {
  if (volumeRangeEl.disabled || volumeTouchActive) return;
  volumeAdjusting = false;
  commitVolume(Number(volumeRangeEl.value) / 100);
});
volumeRangeEl.addEventListener('touchstart', (e) => {
  if (volumeRangeEl.disabled) return;
  const t = e.touches && e.touches[0];
  if (!t || !Number.isFinite(Number(t.clientY))) return;
  volumeTouchId = volumeTouchIdOf(t);
  volumeTouchActive = true;
  volumeAdjusting = true;
  previewVolumePercent(volumePercentAtY(Number(t.clientY)));
  if (e.cancelable) e.preventDefault();
}, { passive: false });
volumeRangeEl.addEventListener('touchmove', (e) => {
  if (!volumeTouchActive || volumeRangeEl.disabled) return;
  const list = [...(e.touches || [])];
  const t = list.find((item) => volumeTouchIdOf(item) === volumeTouchId) || list[0];
  if (!t || !Number.isFinite(Number(t.clientY))) return;
  previewVolumePercent(volumePercentAtY(Number(t.clientY)));
  if (e.cancelable) e.preventDefault();
}, { passive: false });
volumeRangeEl.addEventListener('touchend', (e) => {
  if (!volumeTouchActive) return;
  if (e.cancelable) e.preventDefault();
  finishTouchVolume(true);
}, { passive: false });
volumeRangeEl.addEventListener('touchcancel', () => { finishTouchVolume(false); });
// 桌面宽屏：整条竖向音量轨道接收指针拖动，不再依赖原生 range 的竖排渲染。
function finishPointerVolume(commit, pointerId) {
  if (!volumePointerActive || pointerId !== volumePointerId) return;
  volumePointerActive = false;
  volumePointerId = null;
  if (volumeSliderEl) {
    try { volumeSliderEl.releasePointerCapture(pointerId); } catch (_) {}
  }
  if (commit && !volumeRangeEl.disabled) {
    volumeAdjusting = false;
    commitVolume(Number(volumeRangeEl.value) / 100);
  } else {
    volumeAdjusting = false;
    restoreActualVolume();
  }
}
if (volumeSliderEl) {
  volumeSliderEl.addEventListener('pointerdown', (e) => {
    if (!isDesktopVolumeLayout() || volumeRangeEl.disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    volumePointerId = e.pointerId;
    volumePointerActive = true;
    volumeAdjusting = true;
    try { volumeSliderEl.setPointerCapture(e.pointerId); } catch (_) {}
    previewVolumePercent(volumePercentAtY(Number(e.clientY)));
    try { volumeRangeEl.focus({ preventScroll: true }); } catch (_) { try { volumeRangeEl.focus(); } catch (_) {} }
  });
  volumeSliderEl.addEventListener('pointermove', (e) => {
    if (!volumePointerActive || e.pointerId !== volumePointerId || volumeRangeEl.disabled) return;
    e.preventDefault();
    previewVolumePercent(volumePercentAtY(Number(e.clientY)));
  });
  volumeSliderEl.addEventListener('pointerup', (e) => { finishPointerVolume(true, e.pointerId); });
  volumeSliderEl.addEventListener('pointercancel', (e) => { finishPointerVolume(false, e.pointerId); });
  volumeSliderEl.addEventListener('lostpointercapture', (e) => { finishPointerVolume(false, e.pointerId); });
}
['pointerup', 'pointercancel'].forEach(ev => {
  volumeRangeEl.addEventListener(ev, () => {
    setTimeout(() => {
      if (volumeTouchActive || !volumeAdjusting) return;
      volumeAdjusting = false;
      commitVolume(Number(volumeRangeEl.value) / 100);
    }, 80);
  });
});

function openSheet(title, trigger) {
  const sheet = $('sheet');
  if (sheet.hidden) {
    sheetReturnFocus = trigger || document.activeElement;
    sheetPrevBodyOverflow = document.body.style.overflow;
    sheetPrevHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
  }
  $('sheetTitle').textContent = title || '';
  $('guidePanel').hidden = false;
  $('sheetBody').scrollTop = 0;
  $('sheetBackdrop').hidden = false;
  sheet.hidden = false;
  const close = $('sheetClose');
  if (close) { try { close.focus({ preventScroll: true }); } catch (_) { close.focus(); } }
}

function closeSheet() {
  const sheet = $('sheet');
  if (sheet.hidden) return;
  sheet.hidden = true;
  $('sheetBackdrop').hidden = true;
  document.body.style.overflow = sheetPrevBodyOverflow;
  document.documentElement.style.overflow = sheetPrevHtmlOverflow;
  sheetPrevBodyOverflow = '';
  sheetPrevHtmlOverflow = '';
  const back = sheetReturnFocus;
  sheetReturnFocus = null;
  if (back && typeof back.focus === 'function' && document.contains(back)) {
    try { back.focus({ preventScroll: true }); } catch (_) {}
  }
}

function openGuideSheet(title, detailsEl, trigger) {
  if (!detailsEl) return;
  const panel = $('guidePanel');
  const html = detailsEl.innerHTML.replace(/\sid="[^"]*"/g, '');
  panel.innerHTML = html;
  openSheet(title, trigger || document.activeElement);
}

function openErrorDetail(message, trigger) {
  const panel = $('guidePanel');
  const full = String(message || '未能确认播放');
  panel.innerHTML = `<p class="guide-lead">${esc(full)}</p>`;
  openSheet('播放失败详情', trigger || document.activeElement);
}

function sheetFocusable(sheet) {
  return [...sheet.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')].filter(el => {
    if (el.hidden) return false;
    for (let p = el; p; p = p.parentElement) if (p.hidden) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
}

$('tabs').addEventListener('click', e => {
  const b = e.target.closest('.tab'); if (!b) return;
  setPlatform(b.dataset.platform);
});
$('prev').onclick = () => act('prev');
$('next').onclick = () => act('next');
$('toggle').onclick = () => act('toggle');
$('pauseNe').onclick = () => { void pauseSource('ne'); };
$('pauseQq').onclick = () => { void pauseSource('qq'); };
$('mode').onclick = () => {
  if (volumePanelOpen) closeVolumePanel({ restoreFocus: false });
  act('mode');
};
$('volume').onclick = () => {
  if (volumePanelOpen) closeVolumePanel();
  else setVolumePanelOpen(true);
};
document.addEventListener('pointerdown', (e) => {
  if (!volumePanelOpen) return;
  const t = e.target;
  if (t && t.closest && (t.closest('#volumePanel') || t.closest('#volume'))) return;
  closeVolumePanel({ restoreFocus: false });
}, true);
document.addEventListener('click', (e) => {
  if (!volumePanelOpen) return;
  const t = e.target;
  if (t && t.closest && (t.closest('#volumePanel') || t.closest('#volume'))) return;
  closeVolumePanel({ restoreFocus: false });
});
document.addEventListener('focusin', (e) => {
  if (!volumePanelOpen) return;
  const t = e.target;
  if (t && t.closest && (t.closest('#volumePanel') || t.closest('#volume'))) return;
  closeVolumePanel({ restoreFocus: false });
});
window.addEventListener('resize', () => {
  if (volumePanelOpen) positionVolumePanel();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && volumePanelOpen && $('sheet').hidden) {
    e.preventDefault();
    closeVolumePanel();
  }
});
$('sheetClose').onclick = closeSheet;
$('sheetBackdrop').onclick = closeSheet;
$('mine').onclick = loadMine;
$('queue').onclick = loadQueue;
$('search').onclick = search;
function updateSearchClear() {
  const btn = $('searchClear');
  if (!btn) return;
  const has = Boolean(($('q').value || '').length);
  if (btn.hidden === has) btn.hidden = !has;
}
$('q').addEventListener('input', updateSearchClear);
$('q').addEventListener('search', updateSearchClear);
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
const searchClearBtn = $('searchClear');
if (searchClearBtn) {
  searchClearBtn.onclick = () => {
    $('q').value = '';
    updateSearchClear();
    $('q').focus();
  };
}
updateSearchClear();
$('pairBtn').onclick = pair;
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') pair(); });
const serverUpdateClose = $('serverUpdateClose');
if (serverUpdateClose) {
  serverUpdateClose.onclick = () => {
    const banner = $('serverUpdate');
    if (banner) banner.hidden = true;
    if (serverUpdateVersion) {
      try { localStorage.setItem('server-update-dismissed', serverUpdateVersion); } catch (_) {}
    }
  };
}

document.addEventListener('keydown', (e) => {
  const sheet = $('sheet');
  if (sheet.hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeSheet(); return; }
  if (e.key !== 'Tab') return;
  const items = sheetFocusable(sheet);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!sheet.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
  if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
});
window.addEventListener('pointerdown', () => { activePointerCount += 1; userScrollEpoch += 1; cancelWindowScroll(); }, true);
window.addEventListener('pointerup', () => { activePointerCount = Math.max(0, activePointerCount - 1); }, true);
window.addEventListener('pointercancel', () => { activePointerCount = Math.max(0, activePointerCount - 1); }, true);
window.addEventListener('touchstart', () => { activeTouchCount += 1; userScrollEpoch += 1; cancelWindowScroll(); }, { capture: true, passive: true });
window.addEventListener('touchend', () => { activeTouchCount = Math.max(0, activeTouchCount - 1); }, { capture: true, passive: true });
window.addEventListener('touchcancel', () => { activeTouchCount = Math.max(0, activeTouchCount - 1); }, { capture: true, passive: true });
window.addEventListener('touchmove', () => { lastTouchMoveAt = Date.now(); userScrollEpoch += 1; }, { passive: true });
window.addEventListener('wheel', () => { lastWheelAt = Date.now(); userScrollEpoch += 1; cancelWindowScroll(); }, { passive: true });
window.addEventListener('scroll', () => {
  scheduleQueueWindowSync();
  schedulePlaylistWindowSync();
}, { passive: true });
document.addEventListener('keydown', (e) => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
    userScrollEpoch += 1;
    cancelWindowScroll();
  }
});

window.addEventListener('focus', () => {
  if (document.hidden || !store.token) return;
  clearTimeout(timer);
  timer = null;
  tick(true).finally(() => schedulePoll());
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(timer);
    timer = null;
    cancelWindowScroll();
  } else if (store.token) {
    void checkServerVersion();
    void checkServerUpdate();
    if (document.querySelector('#results .queue-item[data-track-key], #detail .songlist li[data-track-key]')) {
      void loadQueueKeys(platform);
    }
    loadCaps().finally(() => {
      tick(true).finally(() => {
        maybeRefreshMine(true);
        schedulePoll();
      });
    });
  }
});

function syncDockDomOrder() {
  const app = $('app');
  const dock = $('playerDock');
  const browse = $('browseCol');
  if (!app || !dock || !browse) return;
  const desktop = window.matchMedia && window.matchMedia('(min-width: 900px)').matches;
  const active = document.activeElement;
  if (desktop) {
    if (app.firstElementChild !== dock) app.insertBefore(dock, app.firstElementChild);
  } else if (dock.previousElementSibling !== browse) {
    app.insertBefore(dock, browse.nextSibling);
  }
  if (active && active !== document.body && document.contains(active) && !active.matches(':focus')) {
    try { active.focus({ preventScroll: true }); } catch (_) {}
  }
}

if (window.matchMedia) {
  const desktopQuery = window.matchMedia('(min-width: 900px)');
  const onDesktopLayoutChange = () => {
    syncDockDomOrder();
    applyLyricsLayoutDefault();
  };
  if (desktopQuery.addEventListener) desktopQuery.addEventListener('change', onDesktopLayoutChange);
  else if (desktopQuery.addListener) desktopQuery.addListener(onDesktopLayoutChange);
}
window.addEventListener('resize', syncDockDomOrder);

async function place() {
  const u = new URL(location.href);
  const t = u.searchParams.get('token');
  if (t) { store.token = t; u.searchParams.delete('token'); }
  const p = u.searchParams.get('p');
  if (p === 'qq' || p === 'ne') { platform = p; store.platform = p; u.searchParams.delete('p'); }
  if (t || p) history.replaceState(null, '', u.pathname + (u.search ? '?' + u.searchParams.toString() : ''));
  if (!store.token) { showPair(); return; }
  hidePair();
  void checkServerVersion();
  void checkServerUpdate();
  await loadCaps();
  setPlatform(platform);
}

syncDockDomOrder();
place();
