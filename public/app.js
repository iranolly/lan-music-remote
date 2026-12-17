'use strict';
// 手机端界面逻辑：与电脑端同一个网页，安卓壳里也用这一套。
const $ = id => document.getElementById(id);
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

const BRIDGED_POLL_MS = 1200;
const FALLBACK_POLL_MS = 4000;

const PLAY_MODES = {
  0: {
    name: '顺序播放',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>'
  },
  1: {
    name: '单曲循环',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><path d="M11 10h1v5" stroke-width="2.2"/></svg>'
  },
  2: {
    name: '随机播放',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>'
  },
  3: {
    name: '心动模式',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>'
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
let bridgeWarned = false;
let playRequestBusy = false;
let currentDetailAccount = false;
let guideSignature = '';
let playerReopenBusy = false;
let playerReopenMessage = '';
let playerReopenSignature = '';
let playTarget = store.playSource || null;
let dualActive = false;
let searchSeq = 0;
let searchAbort = null;
let queueData = null;
let queueLoadSeq = 0;
let sheetMode = '';
let sheetReturnFocus = null;
let sheetPrevBodyOverflow = '';
let sheetPrevHtmlOverflow = '';
let modeIconKey = '';
let lastWheelAt = 0;
let lastTouchMoveAt = 0;
let activePointerCount = 0;
let activeTouchCount = 0;
let userScrollEpoch = 0;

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
  setConn(false);
}
function hidePair() { $('pair').hidden = true; }

function setConn(ok) {
  const c = $('conn');
  c.className = 'dot' + (ok ? ' on' : '');
  c.setAttribute('aria-label', ok ? '已连接' : '未连接');
}

function setToolbarActive(view) {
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

function isBridgedActive() {
  if (caps && caps.alger && caps.alger.bridged && caps.alger.windowReady) return true;
  if (lastState && lastState.ne && lastState.ne.bridged && lastState.ne.windowReady !== false) return true;
  return false;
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
  const interval = isBridgedActive() || isQQWebActive() ? BRIDGED_POLL_MS : FALLBACK_POLL_MS;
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
    $('pairErr').textContent = '';
    $('code').value = '';
    stateEpoch += 1;
    stateLoaded = false;
    lastState = null;
    lastStateEpoch = -1;
    dualActive = false;
    renderLoadingDock();
    hidePair();
    await loadCaps();
    syncBrowseTabUI();
    await tick(true);
    schedulePoll();
  } catch (e) {
    $('pairErr').textContent = '连接失败';
  }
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
    btn.innerHTML = info.icon + `<span class="mode-label" id="modeName">${esc(playModeName(m, src))}</span>`;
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
  else if (d.loggedIn === true && (d.firstPlayRequired || code === 'needs-user-gesture') && !d.playing) kind = 'firstplay';
  else if (d.loggedIn !== false && code === 'needs-user-gesture') kind = 'firstplay';
  if (!kind) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  if (kind === 'player' && canReopenSource('qq') && isClosedPlayerStatus('qq', d)) {
    if (!guide.hidden) { guide.hidden = true; guide.innerHTML = ''; guideSignature = ''; }
    return;
  }
  const sig = kind + '|' + code + '|' + (d && d.title ? 't' : '') + '|' + (d && d.playing ? 'p' : '') + '|' + (caps?.chrome ? 'c' : 'e') + '|' + ((d && d.error) || '');
  if (guideSignature === sig && !guide.hidden) {
    const statusEl = guide.querySelector('#qqGuideStatus');
    if (statusEl && kind === 'firstplay') {
      statusEl.textContent = code === 'needs-user-gesture'
        ? (caps?.chrome ? '首次播放尚未激活；请重试手机点选，或到电脑专用窗口点一次播放' : '首次播放尚未激活，所选歌曲未开始，等待电脑点一次播放')
        : '登录已保存，下次启动自动沿用';
    }
    return;
  }
  guideSignature = sig;
  guide.hidden = false;
  let title = '';
  let details = '';
  if (kind === 'player') {
    const reason = (d && d.error) || (code === 'player-not-running' ? '专用有界面 QQ 播放器未运行' : '专用 QQ 播放器尚未就绪');
    const chromeMode = Boolean(caps?.chrome);
    title = '请打开电脑 QQ 音乐播放器';
    details = `
      <p class="guide-lead">${esc(reason)}</p>
      <ol class="guide-steps">
        <li>在电脑上运行 <code>start.cmd</code>，打开专用 QQ 音乐窗口。</li>
        <li>窗口打开后会自动连接，手机无需重新配对。</li>
      </ol>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">等待专用播放器运行</span></div>`;
  } else if (kind === 'login') {
    title = '登录 QQ 音乐';
    details = `
      <p class="guide-lead">QQ 音乐需要登录才能播放歌单和歌曲。只需第一次登录，之后由同一个专用浏览器配置保存，下次启动直接沿用。</p>
      <ol class="guide-steps">
        <li>在电脑已打开的专用 ${caps?.chrome ? 'Chrome' : 'Edge'} 窗口，点击 QQ 音乐官网的“登录”。</li>
        <li>用 QQ 或微信扫码完成登录（二维码只在电脑官网显示，不会发送或保存）。</li>
        <li>登录完成后这里会自动识别，无需重启服务或重新配置。</li>
      </ol>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">等待登录…</span></div>`;
  } else {
    const chromeMode = Boolean(caps?.chrome);
    title = '首次播放需在电脑点一次';
    details = chromeMode
      ? `
      <p class="guide-lead">Chrome 专用 QQ 窗口在官网出现“无法自动播放”提示时，会自动点击官方“开始播放”按钮一次；请在手机直接点选目标歌曲，第一首就会播放所选曲目。若仍提示未激活，再到电脑专用 QQ 音乐窗口点一次播放，然后回手机重新点选。完成后手机可直接暂停、续播、切歌、拖动进度、切换播放模式和点队列。</p>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">${code === 'needs-user-gesture' ? '首次播放尚未激活；请重试手机点选，或到电脑专用窗口点一次播放' : '登录已保存，下次启动自动沿用'}</span></div>`
      : `
      <p class="guide-lead">浏览器只允许官网窗口首次手动启动。请先在电脑专用 QQ 音乐窗口点一次播放完成首次激活；手机先点选的歌曲在激活前不会开始，激活后回到手机重新点选即可播放。完成后手机可直接暂停、续播、切歌、拖动进度、切换播放模式和点队列。</p>
      <div class="guide-foot"><span class="guide-status" id="qqGuideStatus" role="status">${code === 'needs-user-gesture' ? '首次播放尚未激活，所选歌曲未开始，等待电脑点一次播放' : '登录已保存，下次启动自动沿用'}</span></div>`;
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

function renderExtras(d, source) {
  const c = (caps && source && caps[source]) || {};
  const favBtn = $('fav');
  const volWrap = $('volWrap');
  const canFav = Boolean(c.favorite) && Boolean(d && d.ok);
  const canVol = Boolean(c.volume) && Boolean(d && d.ok);

  favBtn.hidden = !canFav;
  if (!canFav) favBtn.disabled = true;
  if (canFav) {
    const hasSong = Boolean(d.currentSong || d.title);
    const liked = Boolean(d.favorite);
    if (favBtn.disabled !== !hasSong) favBtn.disabled = !hasSong;
    const txt = liked ? '♥' : '♡';
    if (favBtn.textContent !== txt) favBtn.textContent = txt;
    favBtn.classList.toggle('on', liked);
    const aria = liked ? '取消喜欢' : '喜欢当前歌曲';
    if (favBtn.getAttribute('aria-label') !== aria) favBtn.setAttribute('aria-label', aria);
  }

  volWrap.hidden = !canVol;
  ['volDown', 'volUp'].forEach(id => {
    const btn = $(id);
    if (btn) btn.disabled = !canVol;
  });
  if (canVol) {
    const pct = Math.round(Math.max(0, Math.min(1, Number(d.volume ?? 1))) * 100);
    const text = pct + '%';
    if ($('volVal').textContent !== text) $('volVal').textContent = text;
  }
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
  const what = caps?.chrome ? '歌曲、歌单' : '歌单';
  $('q').placeholder = `搜${platform === 'qq' ? ' QQ ' : '网易云'}${what}或粘贴官方链接`;
}

function setPlatform(p) {
  if (p !== 'ne' && p !== 'qq') p = 'ne';
  platform = p; store.platform = p;
  syncBrowseTabUI();
  cancelPendingSearch();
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
  if (stateLoaded && lastState && lastStateEpoch === stateEpoch) renderState(lastState);
  else if (!stateLoaded) renderLoadingDock();
  else if (!lastState) renderSoundSource(null);
  loadCaps().finally(() => {
    tick(true).finally(() => { schedulePoll(); });
  });
}

function mmss(v) {
  v = Math.max(0, Math.floor(Number(v) || 0));
  return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0');
}

function renderProgress(source, d) {
  const seek = $('seek');
  const c = (caps && source && caps[source]) || {};
  const isQQWeb = source === 'qq' && Boolean(c.webPlayer || (d && d.web));
  const previewOnly = isQQWeb && Boolean(d && d.notice === 'preview-only');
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
  renderLyrics(source, d, canSeek);
}

const lyricScroll = $('lyricsScroll');
const playerDock = $('playerDock');
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--dock-measured-h', `${playerDock.offsetHeight}px`);
}).observe(playerDock);
let lyricTrack = null;
let lyricRequest = null;
let lyricLines = [];
let lyricKind = '';
let lyricBrowsing = false;
let lyricCurrent = -1;
let lyricPosition = 0;
let lyricCanSeek = false;
let lyricReadOnly = '';
let lyricSettle = null;
let lyricJumping = false;
let lyricFeedback = '';

function resetLyrics(track) {
  lyricRequest?.abort();
  lyricRequest = null;
  clearTimeout(lyricSettle);
  lyricSettle = null;
  lyricTrack = track;
  lyricLines = [];
  lyricKind = '';
  lyricFeedback = '';
  lyricBrowsing = false;
  lyricJumping = false;
  lyricCurrent = -1;
  lyricScroll.replaceChildren();
  $('lyricsView').hidden = true;
  $('lyricsFollow').hidden = true;
  $('lyricsRetry').hidden = true;
  $('lyricsJump').hidden = true;
}

async function loadLyrics() {
  const track = lyricTrack;
  const epoch = stateEpoch;
  const request = new AbortController();
  lyricRequest = request;
  $('lyricsRetry').hidden = true;
  $('lyricsStatus').textContent = '正在读取歌词…';
  try {
    const data = await api(`/api/lyrics?platform=${track.source}&id=${encodeURIComponent(track.id)}`,
      { signal: request.signal });
    if (lyricRequest !== request) return;
    if (epoch !== stateEpoch) { lyricRequest = null; return; }
    if (!data.ok || data.source !== track.source || data.id !== track.id) throw new Error(data.error);
    lyricKind = data.kind;
    lyricLines = data.lines;
    lyricScroll.dataset.kind = lyricKind;
    lyricScroll.replaceChildren(...lyricLines.map(({ text }) => {
      const line = document.createElement('p');
      line.className = 'lyrics-line';
      line.textContent = text;
      return line;
    }));
    $('lyricsView').hidden = !lyricLines.length;
    $('lyricsStatus').textContent = lyricKind === 'empty' ? '这首歌没有歌词'
      : lyricKind === 'plain' ? '歌词没有时间标记' : lyricReadOnly;
    updateCurrentLyric();
  } catch (_) {
    if (lyricRequest !== request) return;
    if (epoch !== stateEpoch) { lyricRequest = null; return; }
    $('lyricsStatus').textContent = '歌词暂时取不到';
    $('lyricsRetry').hidden = false;
  }
}

function renderLyrics(source, state, canSeek) {
  const id = source === 'qq' ? state?.mid : state?.id;
  const available = Boolean(caps?.chrome && id && state?.ok && state.known !== false && !state.loginRequired &&
    (source !== 'qq' || state.loggedIn === true));
  $('lyricsToggle').hidden = !available;
  const changed = !available || lyricTrack?.source !== source || lyricTrack.id !== String(id);
  if (changed && (available || lyricTrack)) resetLyrics(available ? { source, id: String(id) } : null);
  const open = available && $('lyricsToggle').getAttribute('aria-expanded') === 'true';
  $('lyricsPanel').hidden = !open;
  if (!open) return;
  lyricPosition = Number(state.position) || 0;
  const seekChanged = lyricCanSeek !== canSeek;
  lyricCanSeek = canSeek;
  lyricReadOnly = canSeek ? '' : state.notice === 'preview-only' ? '试听片段不可跳转' : '当前进度不可跳转';
  if (changed || !lyricRequest) void loadLyrics();
  if (lyricKind === 'timed') {
    const message = lyricFeedback || lyricReadOnly;
    if ($('lyricsStatus').textContent !== message) $('lyricsStatus').textContent = message;
    updateCurrentLyric();
    if (seekChanged && !lyricSettle) selectCenteredLyric();
    if (!canSeek) $('lyricsJump').hidden = true;
  }
}

function centerLyric(index) {
  const line = lyricScroll.children[index];
  if (line) lyricScroll.scrollTop = line.offsetTop + (line.offsetHeight - lyricScroll.clientHeight) / 2;
}

function updateCurrentLyric() {
  if (lyricKind !== 'timed') return;
  const index = lyricLines.findLastIndex(line => line.time <= lyricPosition);
  if (lyricCurrent !== index) {
    lyricScroll.children[lyricCurrent]?.removeAttribute('aria-current');
    lyricScroll.children[index]?.setAttribute('aria-current', 'true');
    lyricCurrent = index;
  }
  if (!lyricBrowsing) centerLyric(Math.max(0, index));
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
  lyricScroll.querySelector('.is-selected')?.classList.remove('is-selected');
  lyricScroll.children[selected]?.classList.add('is-selected');
  const jump = $('lyricsJump');
  const line = lyricLines[selected];
  jump.dataset.index = String(selected);
  jump.hidden = !line || !lyricCanSeek || line.time >= currentDuration;
  jump.setAttribute('aria-disabled', String(lyricJumping));
  if (line) jump.setAttribute('aria-label', `跳到 ${mmss(line.time)}：${line.text}`);
}

function browseLyrics() {
  if (lyricKind !== 'timed' || lyricJumping) return;
  lyricBrowsing = true;
  $('lyricsFollow').hidden = false;
  $('lyricsJump').hidden = true;
  clearTimeout(lyricSettle);
  lyricSettle = setTimeout(() => {
    lyricSettle = null;
    selectCenteredLyric();
  }, 140);
}

function followLyrics() {
  if (document.activeElement === $('lyricsJump') || document.activeElement === $('lyricsFollow')) {
    lyricScroll.focus({ preventScroll: true });
  }
  lyricBrowsing = false;
  $('lyricsFollow').hidden = true;
  $('lyricsJump').hidden = true;
  lyricScroll.querySelector('.is-selected')?.classList.remove('is-selected');
  updateCurrentLyric();
}

$('lyricsToggle').onclick = () => {
  const open = $('lyricsPanel').hidden;
  $('lyricsToggle').setAttribute('aria-expanded', String(open));
  if (!open) resetLyrics(lyricTrack);
  renderProgress(playTarget, lastState?.[playTarget]);
};
$('lyricsRetry').onclick = () => {
  if (lyricTrack) void loadLyrics();
};
$('lyricsFollow').onclick = followLyrics;
lyricScroll.addEventListener('touchmove', browseLyrics, { passive: true });
lyricScroll.addEventListener('wheel', browseLyrics, { passive: true });
lyricScroll.addEventListener('scroll', () => { if (lyricBrowsing) browseLyrics(); }, { passive: true });
lyricScroll.addEventListener('keydown', event => {
  if (lyricKind !== 'timed' || lyricJumping) return;
  if (event.key === 'Escape' && lyricBrowsing) {
    event.stopPropagation();
    followLyrics();
    return;
  }
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  if (lyricBrowsing) selectCenteredLyric();
  const index = lyricBrowsing ? Number($('lyricsJump').dataset.index) : Math.max(0, lyricCurrent);
  browseLyrics();
  centerLyric(Math.max(0, Math.min(lyricLines.length - 1, index + step)));
});
$('lyricsJump').onclick = async () => {
  const track = lyricTrack;
  const index = Number($('lyricsJump').dataset.index);
  const line = lyricLines[index];
  if (!line || !lyricBrowsing || !lyricCanSeek || lyricJumping || seekCommitLock ||
      busy || playRequestBusy || lastStateEpoch !== stateEpoch || line.time >= currentDuration) return;
  lyricJumping = true;
  $('lyricsJump').setAttribute('aria-disabled', 'true');
  lyricFeedback = $('lyricsStatus').textContent = '正在跳转…';
  const alreadyCurrent = lyricCurrent === index;
  let result;
  if (alreadyCurrent) await tick(true);
  else result = await commitSeek(line.time, track);
  if (lyricTrack !== track) return;
  lyricJumping = false;
  const confirmed = lyricCurrent === index && (alreadyCurrent || result?.ok);
  if (confirmed) followLyrics();
  else selectCenteredLyric();
  lyricFeedback = $('lyricsStatus').textContent = confirmed
    ? (alreadyCurrent || result?.alreadyAtTarget ? '已在这句' : `已跳到 ${mmss(line.time)}`)
    : (result?.error || '未确认跳到这句，请重试');
};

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
    case 'needs-user-gesture': return '需手动播放';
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
    ? '首次播放尚未激活；请重试手机点选，或先在电脑官网点一次播放'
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
        artist: `在电脑专用 ${caps?.chrome ? 'Chrome' : 'Edge'} 窗口登录后会自动识别`,
        badge: '需要登录', badgeClass: 'badge', toggle: '▶', conn: true
      };
    }
    if (!d || !d.ok) {
      if (d && d.bridgeUnresponsive) {
        return { song: 'Alger 桥接无响应', artist: '请正常退出并重新打开 Alger', badge: '桥接无响应', badgeClass: 'badge', toggle: '▶', conn: false };
      }
      if (d && d.web) {
        return { song: 'QQ 网页播放器未就绪', artist: d.error || '请检查专用浏览器设置', badge: qqWebDownBadge(d.code), badgeClass: 'badge', toggle: '▶', conn: false };
      }
      return {
        song: 'QQ 音乐未运行', artist: '',
        badge: d && d.bridged && d.windowReady === false ? '窗口未就绪' : '离线',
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
    const blockedNote = 'Chrome 拦截了自动播放，请在电脑网易云音乐窗口点一次播放，再回手机重试';
    return {
      song: d.title || '网易云音乐需在电脑点一次播放',
      artist: d.artist ? d.artist + ' · ' + blockedNote : blockedNote,
      badge: '需手动播放', badgeClass: 'badge', toggle: '▶', conn: true
    };
  }
  if (!d || !d.ok) {
    if (d && d.bridgeUnresponsive) {
      return { song: 'Alger 桥接无响应', artist: '请正常退出并重新打开 Alger', badge: '桥接无响应', badgeClass: 'badge', toggle: '▶', conn: false };
    }
    return {
      song: '网易云未运行', artist: '',
      badge: d && d.bridged && d.windowReady === false ? '窗口未就绪' : '离线',
      badgeClass: 'badge', toggle: '▶', conn: false
    };
  }
  if (d.known === false) {
    return { song: d.title || '—', artist: d.artist || '', badge: '—', badgeClass: 'badge', toggle: '▶', conn: true };
  }
  let statusText = d.playing ? '播放中' : '已暂停';
  if (d.unbridged) statusText += ' · 未桥接';
  else if (d.bridged && d.loggedIn === false) statusText += ' · 未登录';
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

function updateSheetFullTitle(title, artist) {
  const t = $('sheetFullTitle');
  const a = $('sheetFullArtist');
  if (t && t.textContent !== (title || '—')) t.textContent = title || '—';
  const artistText = artist || '';
  if (a && a.textContent !== artistText) a.textContent = artistText;
}

function renderLoadingDock() {
  const dock = $('playerDock');
  if (!dock) return;
  dock.dataset.source = 'none';
  dock.dataset.target = 'none';
  dock.setAttribute('aria-busy', 'true');
  if ($('song').textContent !== '正在读取播放状态…') $('song').textContent = '正在读取播放状态…';
  if ($('artist').textContent !== '请稍候…') $('artist').textContent = '请稍候…';
  if ($('badge').textContent !== '读取中') $('badge').textContent = '读取中';
  $('badge').className = 'badge';
  const sourceEl = $('soundSource');
  if (sourceEl) {
    sourceEl.dataset.source = 'none';
    sourceEl.setAttribute('aria-label', '正在读取电脑状态…');
  }
  if ($('soundSourceText').textContent !== '正在读取电脑状态…') $('soundSourceText').textContent = '正在读取电脑状态…';
  if ($('toggle').textContent !== '▶') $('toggle').textContent = '▶';
  $('dualWarning').hidden = true;
  $('dockControls').hidden = false;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, platform);
  renderExtras(null, null);
  updateSheetFullTitle('正在读取播放状态…', '请稍候…');
}

function renderDockEmpty() {
  const dock = $('playerDock');
  dock.dataset.source = 'none';
  dock.dataset.target = 'none';
  if ($('song').textContent !== '未在播放') $('song').textContent = '未在播放';
  if ($('artist').textContent !== '点歌后由电脑播放') $('artist').textContent = '点歌后由电脑播放';
  if ($('badge').textContent !== '—') $('badge').textContent = '—';
  $('badge').className = 'badge';
  if ($('toggle').textContent !== '▶') $('toggle').textContent = '▶';
  $('dualWarning').hidden = true;
  $('dockControls').hidden = false;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, platform);
  renderExtras(null, null);
  updateSheetFullTitle('—', '');
}

function renderDockFromView(source, d, view) {
  const dock = $('playerDock');
  dock.dataset.source = source;
  dock.dataset.target = source;
  if ($('song').textContent !== view.song) $('song').textContent = view.song;
  if ($('artist').textContent !== view.artist) $('artist').textContent = view.artist;
  if ($('badge').textContent !== view.badge) $('badge').textContent = view.badge;
  $('badge').className = view.badgeClass;
  if ($('toggle').textContent !== view.toggle) $('toggle').textContent = view.toggle;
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
  renderExtras(d, source);
  updateSheetFullTitle(d && d.title ? d.title : view.song, d && d.artist ? d.artist : view.artist);
}

function renderDualDock() {
  const dock = $('playerDock');
  dock.dataset.source = 'both';
  dock.dataset.target = 'both';
  if ($('song').textContent !== '请立即暂停一边') $('song').textContent = '请立即暂停一边';
  if ($('artist').textContent !== '点下面按钮直接暂停') $('artist').textContent = '点下面按钮直接暂停';
  if ($('badge').textContent !== '警告') $('badge').textContent = '警告';
  $('badge').className = 'badge danger';
  if ($('toggle').textContent !== '▶') $('toggle').textContent = '▶';
  $('dualWarning').hidden = false;
  $('dockControls').hidden = true;
  transportOn = false;
  updateTransport();
  renderProgress(null, null);
  renderMode(0, false, null);
  renderExtras(null, null);
  updateSheetFullTitle('两边同时播放', '请立即暂停一边');
}

function renderDock(s) {
  const source = playTarget;
  if (!source) {
    const ne = s && s.ne;
    const qq = s && s.qq;
    if (ne && ne.bridgeUnresponsive) {
      renderDockFromView('ne', ne, sourceView('ne', ne));
      $('playerDock').dataset.source = 'none';
      $('playerDock').dataset.target = 'none';
      // 异常提示只读，不把未取得的目标当成播放来源。
      transportOn = false;
      updateTransport();
      return;
    }
    if (qq && qq.bridgeUnresponsive) {
      renderDockFromView('qq', qq, sourceView('qq', qq));
      $('playerDock').dataset.source = 'none';
      $('playerDock').dataset.target = 'none';
      transportOn = false;
      updateTransport();
      return;
    }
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
  const nePlaying = Boolean(ne && ne.playing === true);
  const qqPlaying = Boolean(qq && qq.playing === true);
  dualActive = nePlaying && qqPlaying;
  if (!dualActive) {
    if (nePlaying) setPlayTarget('ne');
    else if (qqPlaying) setPlayTarget('qq');
  }
  renderSoundSource(s);
  const browseView = sourceView(platform, platform === 'qq' ? qq : ne);
  setConn(Boolean(browseView.conn));
  if ((platform === 'ne' || playTarget === 'ne') && ne && ne.bridgeUnresponsive) {
    if (!bridgeWarned) {
      bridgeWarned = true;
      toast('Alger 桥接无响应，请重启 Alger');
    }
  } else if (!ne || !ne.bridgeUnresponsive) {
    bridgeWarned = false;
  }
  renderQQGuide(s, qq);
  renderPlayerReopenState(s);
  if (dualActive) renderDualDock();
  else renderDock(s);
  updateQueueHighlightFromState(s);
}

function capsNeedSync(s) {
  if (!caps) return true;
  const a = caps.alger || {};
  const ne = (s && s.ne) || {};
  const qq = (s && s.qq) || {};
  const qqCaps = caps.qq || {};
  if (Boolean(qqCaps.webPlayer) !== Boolean(qq.web)) return true;
  if (qqCaps.entryRequired) {
    const notRunning = qq.code === 'player-not-running' || qq.code === 'player-unreachable' || qq.code === 'player-unauthorized';
    const desiredReady = Boolean(qq.web) && qq.ok === true && !notRunning;
    if (Boolean(qqCaps.ready) !== desiredReady) return true;
  }
  if (Boolean(a.bridged) !== Boolean(ne.bridged)) return true;
  if (Boolean(a.unbridgedRunning) !== Boolean(ne.unbridged)) return true;
  if (ne.bridged && Boolean(a.loggedIn) !== Boolean(ne.loggedIn)) return true;
  if (ne.bridged && ne.windowReady !== undefined && Boolean(a.windowReady) !== Boolean(ne.windowReady)) return true;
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
    setConn(false);
    if (!stateLoaded) {
      renderLoadingDock();
    } else {
      renderLyrics(null, null, false);
      transportOn = false;
      updateTransport();
      renderMode(0, false, null);
      renderExtras(null, null);
    }
  } finally {
    if (stateAbort === controller) stateAbort = null;
    stateInFlight = Math.max(0, stateInFlight - 1);
    stateBusy = stateInFlight > 0;
    pendingForceTick = false;
  }
}

async function actForSource(source, action) {
  if (!stateLoaded || !source || busy) return;
  busy = true;
  stateEpoch += 1;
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
      } else if (action === 'favorite' && typeof r.isFavorite === 'boolean') {
        const favBtn = $('fav');
        favBtn.textContent = r.isFavorite ? '♥' : '♡';
        favBtn.classList.toggle('on', r.isFavorite);
        favBtn.setAttribute('aria-label', r.isFavorite ? '取消喜欢' : '喜欢当前歌曲');
        toast(r.isFavorite ? '已喜欢' : '已取消喜欢');
      } else if ((action === 'volumeUp' || action === 'volumeDown') && typeof r.volume === 'number') {
        $('volVal').textContent = Math.round(Math.max(0, Math.min(1, r.volume)) * 100) + '%';
      }
    }
  } catch (e) {
    if (e && e.message !== '需要配对') toast('操作失败');
  } finally {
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
  setPlatform(link.platform);
  await openPlaylist(link.id);
}

function renderPlaylistCards(list) {
  return list.map(p => `
    <button class="card" data-id="${esc(p.id)}">
      ${p.pic || p.cover ? `<img src="${esc(p.pic || p.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<img alt="">'}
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
  if (line && line.dataset.origText === undefined) line.dataset.origText = line.textContent;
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
    if (line.dataset.origText !== undefined) {
      line.textContent = line.dataset.origText;
      delete line.dataset.origText;
    }
    line.classList.remove('row-error-text');
    line.removeAttribute('title');
  }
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
  const visibleBottom = Math.min(window.innerHeight, dockTop) - 12;
  if (r.top < 0 || r.top > Math.max(80, visibleBottom - 90)) {
    const targetTop = 72;
    const delta = r.top - targetTop;
    if (Math.abs(delta) > 2) window.scrollBy(0, delta);
  }
}

function autoScrollSuppressed() {
  return document.hidden || isSeeking || touchSeekActive || seekCommitLock ||
    !$('sheet').hidden || activePointerCount > 0 || activeTouchCount > 0 ||
    (Date.now() - lastWheelAt < 250) || (Date.now() - lastTouchMoveAt < 250);
}

async function playSearchTrack(button, source) {
  if (!button || playRequestBusy) return;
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

async function search() {
  const q = ($('q').value || '').trim();
  if (!q) return;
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
  queueData = null;
  $('detail').hidden = true;
  $('detail').innerHTML = '';
  $('results').hidden = false;
  currentDetailAccount = false;
  setToolbarActive('');
  $('results').innerHTML = '<div class="empty-hint search-loading" role="status">正在搜索…</div>';
  $('results').setAttribute('aria-busy', 'true');
  const source = platform;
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
    const songList = tracks.length ? `<div class="sec-title">歌曲</div><ul class="queuelist">${tracks.map(track =>
      `<li class="queue-item"><button class="queue-play" data-song-id="${esc(track.id)}">
        <span class="q-idx" aria-hidden="true">▶</span><span class="q-meta"><span class="q-name">${esc(track.name)}</span>
        <span class="q-art">${esc(track.artist)}</span></span></button></li>`).join('')}</ul>` : '';
    $('results').innerHTML = songList + (tracks.length && playlists.length ? '<div class="sec-title">歌单</div>' : '') +
      renderPlaylistCards(playlists);
    $('results').setAttribute('aria-busy', 'false');
    $('results').querySelectorAll('[data-song-id]').forEach(button => {
      button.onclick = () => {
        if (playRequestBusy || source !== platform) return;
        void playSearchTrack(button, source);
      };
    });
    bindCardClicks($('results'));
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

function isBridgeErrorCode(code) {
  return code === 'not-bridged' || code === 'bridge-offline' || code === 'bridge-unreachable';
}

function isBridgeUnresponsiveCode(code) {
  return code === 'bridge-unresponsive' || code === 'bridge-timeout' || code === 'rpc-timeout';
}

function bridgeFailureText(r, fallback) {
  if (r && isBridgeUnresponsiveCode(r.code)) return 'Alger 桥接无响应，请重启 Alger';
  if (r && isBridgeErrorCode(r.code)) return '未开启 Alger 桥接';
  return (r && r.error) || fallback;
}

function qqPlaySuccessText(r, fallback) {
  const notice = r && (r.notice || (r.state && r.state.notice));
  if (notice === 'preview-only') return '当前歌曲仅可试听，电脑正在播放试听片段';
  return fallback;
}

function qqWebControlError(r, fallback) {
  if (!r) return fallback;
  if (r.code === 'needs-user-gesture') return caps?.chrome
    ? '首次播放尚未激活，所选歌曲未开始；请在手机重试点选目标，或到电脑专用 QQ 音乐窗口点一次播放'
    : '首次播放尚未激活，所选歌曲未开始；请先在电脑 QQ 音乐官网点一次播放，激活后再点选';
  if (r.code === 'login-required') return '请先在电脑专用 QQ 音乐窗口登录，完成后会自动识别';
  if (r.code === 'playback-restricted') return r.error || '当前歌曲受版权或会员限制，无法播放';
  if (r.code === 'preview-only') return r.error || '当前歌曲仅可试听，未开始原曲播放';
  if (r.code === 'player-not-running') return r.error || (caps?.chrome
    ? 'QQ 音乐专用窗口未运行，请在手机点「重开 QQ 音乐窗口」或重新启动电脑入口'
    : '专用有界面 QQ 播放器未运行，请重新运行 QQ 预览入口打开专用窗口');
  if (r.code === 'player-profile-mismatch') return r.error || '电脑上的播放器使用了另一个浏览器配置目录，请重新运行 QQ 预览入口';
  if (r.code === 'player-unauthorized' || r.code === 'player-unreachable') return r.error || '专用播放器未响应，请重新运行 QQ 预览入口';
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

async function loadMine() {
  const results = $('results');
  const detail = $('detail');
  results.setAttribute('aria-busy', 'false');
  if (activeView === 'mine') {
    if (!detail.hidden) {
      detail.hidden = true;
      detail.innerHTML = '';
      results.hidden = false;
      currentDetailAccount = false;
    } else {
      setToolbarActive('');
      results.innerHTML = '';
    }
    return;
  }
  if (platform === 'qq' && !platformCaps().webPlayer) {
    toast('QQ 个人歌单需要在 QQ 预览模式中登录后使用');
    return;
  }
  cancelPendingSearch();
  clearResultsBusy();
  queueData = null;
  detail.hidden = true;
  results.hidden = false;
  currentDetailAccount = false;
  setToolbarActive('mine');
  results.innerHTML = '<div class="empty-hint" role="status">正在读取歌单…</div>';
  const request = new AbortController();
  mineRequest = request;
  const isQQ = platform === 'qq';
  try {
    const r = await api('/api/mine?platform=' + (isQQ ? 'qq' : 'ne'), { signal: request.signal });
    if (request.signal.aborted) return;
    if (!r || !r.ok) {
      if (isQQ) {
        const msg = qqWebControlError(r, '读取个人歌单失败');
        results.innerHTML = `<div class="empty-hint" role="status">${esc(msg)}</div>`;
        if (r && r.code === 'login-required') {
          await tick(true);
        } else {
          toast(msg);
        }
        return;
      }
      setToolbarActive('');
      results.innerHTML = '';
      if (r && r.code === 'not-logged-in') toast('请先在电脑端 Alger 登录网易云');
      else if (r && isBridgeUnresponsiveCode(r.code)) toast('Alger 桥接无响应，请重启 Alger');
      else if (r && isBridgeErrorCode(r.code)) toast('未开启 Alger 桥接');
      else toast((r && r.error) || '读取歌单失败');
      return;
    }
    const created = Array.isArray(r.created) ? r.created : [];
    const subscribed = Array.isArray(r.subscribed) ? r.subscribed : [];
    const createdAt = (isQQ || caps?.chrome) ? created.map((x) => ({ ...x, account: true })) : created;
    const subscribedAt = (isQQ || caps?.chrome) ? subscribed.map((x) => ({ ...x, account: true })) : subscribed;
    if (!created.length && !subscribed.length) {
      results.innerHTML = `<div class="empty-hint">${isQQ ? '还没有个人歌单，可在电脑 QQ 音乐官网创建或收藏' : '暂无歌单'}</div>`;
      return;
    }
    let html = '';
    const titleCreated = isQQ ? '我创建的歌单' : '创建歌单';
    const titleSubscribed = isQQ ? '我收藏的歌单' : '收藏歌单';
    if (created.length) {
      html += `<div class="sec-title">${titleCreated} · ${created.length}</div>${renderPlaylistCards(createdAt)}`;
    }
    if (subscribed.length) {
      html += `<div class="sec-title">${titleSubscribed} · ${subscribed.length}</div>${renderPlaylistCards(subscribedAt)}`;
    }
    results.innerHTML = html;
    results.scrollTop = 0;
    bindCardClicks(results, { account: isQQ || caps?.chrome });
  } catch (e) {
    if (request.signal.aborted) return;
    if (!isQQ) setToolbarActive('');
    results.innerHTML = e && e.message !== '需要配对' ? `<div class="empty-hint" role="status">读取歌单失败</div>` : '';
    if (e && e.message !== '需要配对') toast('读取歌单失败');
  } finally {
    if (mineRequest === request) mineRequest = null;
  }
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
  if (!queueData || activeView !== 'queue') return;
  const items = [...$('results').querySelectorAll('.queue-item')];
  if (!items.length) return;
  const rawIdx = queueCurrentIndexForState(s || lastState, queueData);
  const idx = rawIdx >= 0 && rawIdx < items.length ? rawIdx : -1;
  queueData.currentIndex = idx;
  for (let i = 0; i < items.length; i++) {
    const li = items[i];
    const current = i === idx;
    if (li.classList.contains('current') !== current) li.classList.toggle('current', current);
    if (current) li.setAttribute('aria-current', 'true');
    else li.removeAttribute('aria-current');
    const idxEl = li.querySelector('.q-idx');
    if (idxEl) {
      const want = current ? '▶' : String(i + 1).padStart(2, '0');
      if (idxEl.textContent !== want) idxEl.textContent = want;
    }
  }
}

async function loadQueue() {
  const loadSeq = ++queueLoadSeq;
  const requestPlatform = platform;
  const isQQ = requestPlatform === 'qq';
  if (isQQ && !platformCaps().webPlayer) {
    toast('QQ 播放队列需要在 QQ 预览模式中使用');
    return;
  }
  cancelPendingSearch();
  const viewSeq = searchSeq;
  const previousView = activeView;
  // 点击开队列即记录视图意图：等待期间整张歌单成功时可触发刷新，离开或换来源后旧响应自动失效。
  setToolbarActive('queue');
  clearResultsBusy();
  try {
    const r = await api(isQQ ? '/api/queue?platform=qq' : '/api/queue');
    if (loadSeq !== queueLoadSeq || platform !== requestPlatform || searchSeq !== viewSeq || activeView !== 'queue') return;
    if (!r || !r.ok) {
      setToolbarActive(previousView);
      if (isQQ) {
        const msg = qqWebControlError(r, '播放队列不可用');
        if (r && r.code === 'login-required') await tick(true);
        else toast(msg);
      } else if (r && isBridgeUnresponsiveCode(r.code)) toast('Alger 桥接无响应，请重启 Alger');
      else if (r && isBridgeErrorCode(r.code)) toast('未开启 Alger 桥接');
      else toast((r && r.error) || '播放队列不可用');
      return;
    }
    $('detail').hidden = true;
    $('results').hidden = false;
    currentDetailAccount = false;
    setToolbarActive('queue');
    const list = Array.isArray(r.list) ? r.list : [];
    const total = Number(r.total || list.length);
    if (!list.length) {
      queueData = null;
      $('results').innerHTML = `<div class="sec-title">${isQQ ? 'QQ 播放队列' : '播放队列'} · 0 首</div><div class="empty-hint">播放队列为空</div>`;
      return;
    }
    let curIdx = -1;
    if (Number.isInteger(Number(r.currentIndex))) curIdx = Number(r.currentIndex);
    else if (Number.isInteger(Number(r.index))) curIdx = Number(r.index);
    if (curIdx < 0) curIdx = list.findIndex((t) => t && t.current);
    queueData = { platform: requestPlatform, items: list, total, currentIndex: curIdx };
    const stateIdx = queueCurrentIndexForState(lastState, queueData);
    if (stateIdx >= 0) {
      queueData.currentIndex = stateIdx;
      curIdx = stateIdx;
    }
    $('results').innerHTML = `
      <div class="sec-title">${isQQ ? 'QQ 播放队列' : '播放队列'} · ${total} 首</div>
      <ul class="queuelist">${list.map((t, i) => `
        <li class="queue-item${i === curIdx ? ' current' : ''}" data-index="${i}" data-track-id="${esc(t.id || '')}" data-mid="${esc(t.mid || '')}"${i === curIdx ? ' aria-current="true"' : ''}>
          <button class="queue-play" data-index="${i}" aria-label="播放 ${esc(t.name)}">
            <span class="q-idx">${i === curIdx ? '▶' : String(i + 1).padStart(2, '0')}</span>
            <span class="q-meta">
              <div class="q-name">${esc(t.name)}</div>
              <div class="q-art">${esc(t.artist || '')}${t.duration ? ' · ' + mmss(t.duration) : ''}</div>
            </span>
          </button>
          ${isQQ || caps?.chrome ? '' : `<button class="queue-remove" data-index="${i}" aria-label="移出队列" title="移出队列">✕</button>`}
        </li>`).join('')}
      </ul>`;

    [...$('results').querySelectorAll('.queue-play')].forEach(el => {
      el.onclick = () => { void queuePlay(Number(el.dataset.index)); };
    });
    [...$('results').querySelectorAll('.queue-remove')].forEach(el => {
      el.onclick = (e) => {
        e.stopPropagation();
        void queueRemove(Number(el.dataset.index));
      };
    });
  } catch (e) {
    if (loadSeq === queueLoadSeq && platform === requestPlatform && searchSeq === viewSeq && activeView === 'queue') {
      setToolbarActive(previousView);
      if (e && e.message !== '需要配对') toast('播放队列不可用');
    }
  }
}

async function queuePlay(index) {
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
      failMsg = isQQ ? qqWebControlError(r, '队列切歌失败') : bridgeFailureText(r, '切歌失败');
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
    if (isQQ) toast(qqPlaySuccessText(r, '已在电脑 QQ 播放所选歌曲'));
  }
  playRequestBusy = false;
  try { await tick(true); } catch (_) {}
}

async function queueRemove(index) {
  if (platform === 'qq') return;
  try {
    const r = await api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'remove', index }) });
    if (!r || !r.ok) { toast(bridgeFailureText(r, '移出失败')); return; }
    toast('已移出队列');
    const keepY = window.scrollY;
    await loadQueue();
    await tick(true);
    window.scrollTo(0, keepY);
  } catch (e) {
    toast('移出失败');
  }
}

async function addNextTrack(song) {
  try {
    const track = {
      id: song.id,
      name: song.name,
      artist: song.artist || '',
      album: song.album || '',
      duration: Number(song.dur || song.duration || 0),
      cover: song.cover || '',
      source: song.source || 'netease'
    };
    const r = await api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'add-next', track }) });
    if (!r || !r.ok) {
      toast(bridgeFailureText(r, '添加失败'));
      return;
    }
    toast('已添加到下一首');
    await tick(true);
  } catch (e) {
    toast('添加失败');
  }
}

function detailActionsHtml(id) {
  const c = platformCaps();
  const webQq = platform === 'qq' && Boolean(c.webPlayer);
  const qqLoggedOut = webQq && lastState && lastState.qq && (lastState.qq.loginRequired || lastState.qq.loggedIn === false || lastState.qq.code === 'login-required');
  const canPlay = webQq ? Boolean(c.trackPlay) && !qqLoggedOut : Boolean(c.playlistPlay);
  const canOpen = Boolean(c.playlistOpen) && !webQq;
  let playBtn = '';
  if (platform === 'qq') {
    if (webQq) {
      if (qqLoggedOut) {
        playBtn = `<button class="playall" disabled aria-disabled="true" aria-label="请先登录 QQ 音乐">▶ 请先登录 QQ 音乐</button>`;
      } else if (canPlay) {
        playBtn = `<button class="playall" data-play="${esc(id)}" aria-label="播放整张歌单">▶ 播放整张</button>`;
      } else {
        playBtn = `<button class="playall" disabled aria-disabled="true" aria-label="QQ 网页播放器未就绪">▶ 播放整张</button>`;
      }
    } else {
      playBtn = canPlay
        ? `<button class="playall" data-play="${esc(id)}" aria-label="交给电脑播放">▶ 交给电脑播放</button>`
        : `<button class="playall" disabled aria-disabled="true" aria-label="交给电脑播放（未开启桥接）">▶ 交给电脑播放</button>`;
    }
  } else if (canPlay || canOpen) {
    const label = canPlay ? '播放整张' : '在电脑上打开歌单';
    const icon = canPlay ? '▶ 播放整张' : '↗ 打开歌单';
    playBtn = `<button class="playall" data-play="${esc(id)}" aria-label="${label}">${icon}</button>`;
  } else {
    playBtn = `<button class="playall" disabled aria-disabled="true" aria-label="播放整张歌单（不支持）">▶ 播放整张</button>`;
  }
  return `<div class="detail-actions">${playBtn}</div>`;
}

async function playAll(id, index, button) {
  const source = platform;
  const qqStatus = source === 'qq' ? $('playStatus') : null;
  const statusEl = $('playStatus');
  const triggerIsWhole = Boolean(button && button.classList && button.classList.contains('playall'));
  if (button && button.disabled) return;
  if (playRequestBusy) return;
  const webMode = source === 'qq' && Boolean(platformCaps().webPlayer);
  const account = (webMode || caps?.chrome) && currentDetailAccount;
  const report = text => { if (statusEl) statusEl.textContent = text; else toast(text); };
  const controller = qqStatus ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 50000) : null;
  playRequestBusy = true;
  stateEpoch += 1;
  const trackButton = triggerIsWhole ? null : button;
  const row = trackButton ? trackButton.closest('li') : null;
  const line = trackButton ? (trackButton.querySelector('.a') || trackButton.querySelector('.name')) : null;
  let origLabel = button && triggerIsWhole ? button.textContent : '';
  if (button && triggerIsWhole && button.dataset.origLabel) origLabel = button.dataset.origLabel;
  if (button && triggerIsWhole) button.dataset.origLabel = origLabel;
  if (row) markRowPending(row, trackButton, line);
  if (button && triggerIsWhole) {
    button.classList.add('is-pending');
    button.classList.remove('is-retry');
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
    button.textContent = webMode ? '正在定位并播放…' : '正在交给电脑…';
  }
  if (statusEl) {
    statusEl.classList.remove('has-error');
    if (!qqStatus) statusEl.textContent = '';
  }
  if (qqStatus) {
    report(webMode ? '正在电脑 QQ 定位歌曲并确认播放…' : '正在匹配曲目并交给电脑播放…');
  }
  try {
    const payload = { platform: source, id };
    // 播放整张歌单必须省略 index，让网易云 Chrome 路径触发官网“播放全部”整队替换；
    // 明确点某一首（包括第 1 首）才携带 index:0。
    if (!triggerIsWhole && typeof index === 'number' && index >= 0) payload.index = index;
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
      } else if (r && r.code === 'no-matched-tracks') {
        msg = `网易云未匹配到曲目（0/${r.total || 0}）`;
      } else if (r && isBridgeUnresponsiveCode(r.code)) {
        msg = 'Alger 桥接无响应，请重启 Alger 后重试';
      } else if (r && isBridgeErrorCode(r.code)) {
        msg = '未开启 Alger 桥接';
      } else {
        msg = (r && r.error) || '客户端不支持';
      }
      report(msg);
      toast(msg);
      if (statusEl) statusEl.classList.add('has-error');
      if (row) {
        finishRowError(row, trackButton, line, msg, () => { void playAll(id, index, trackButton); }, '重试播放这首歌');
      } else if (button && triggerIsWhole) {
        button.disabled = false;
        button.textContent = '↻ 重试';
        button.setAttribute('aria-label', '重试播放整张');
        button.classList.remove('is-pending');
        button.classList.add('is-retry');
        button.removeAttribute('aria-busy');
        if (button.textContent.trim() === '↻ 重试') button.onclick = () => { void playAll(id, index, button); };
      }
      return;
    }
    setPlayTarget(source);
    if (row) finishRowOk(row, trackButton, line);
    if (button && triggerIsWhole) {
      button.disabled = false;
      button.setAttribute('aria-busy', 'false');
      button.removeAttribute('aria-busy');
      button.classList.remove('is-pending');
      button.classList.remove('is-retry');
      button.textContent = origLabel || (webMode ? '▶ 播放整张' : '▶ 交给电脑播放');
      if (origLabel) button.setAttribute('aria-label', origLabel.replace(/^[▶↗↻]\s*/, ''));
    }
    if (statusEl) statusEl.classList.remove('has-error');
    if (qqStatus && r.source === 'qq-web') {
      report(qqPlaySuccessText(r, '已在电脑 QQ 开始播放'));
    } else if (qqStatus && typeof r.matched === 'number' && typeof r.total === 'number') {
      report(r.unmatchedCount > 0
        ? `已在 Alger 开播，匹配 ${r.matched}/${r.total} 首（${r.unmatchedCount} 首未匹配）`
        : `已在 Alger 开播，匹配 ${r.matched}/${r.total} 首`);
    } else {
      toast(r.mode === 'play' ? '已开始播放' : '已在电脑打开');
    }
    if (qqStatus && r.source === 'qq-web') toast(qqPlaySuccessText(r, '已在电脑 QQ 开始播放'));
    // 请求期间用户已切到队列页时，成功后刷新实际列表内容，不能只靠状态轮询改高亮。
    if (activeView === 'queue' && platform === source) await loadQueue();
  } catch (e) {
    let msg = '发送失败';
    if (controller?.signal.aborted) {
      msg = webMode ? '等待电脑响应超时，请查看电脑上的 QQ 音乐后重试' : '等待电脑响应超时，请查看 Alger 后重试';
    }
    report(msg);
    toast(msg);
    if (statusEl) statusEl.classList.add('has-error');
    if (row) {
      finishRowError(row, trackButton, line, msg, () => { void playAll(id, index, trackButton); }, '重试播放这首歌');
    } else if (button && triggerIsWhole) {
      button.disabled = false;
      button.classList.remove('is-pending');
      button.classList.add('is-retry');
      button.removeAttribute('aria-busy');
      button.textContent = '↻ 重试';
      button.setAttribute('aria-label', '重试播放整张');
    }
  } finally {
    if (controller) {
      clearTimeout(timeout);
      if (button && triggerIsWhole && button.disabled) button.disabled = false;
    }
    if (button && triggerIsWhole) {
      button.classList.remove('is-pending');
      button.removeAttribute('aria-busy');
    }
    playRequestBusy = false;
    try { await tick(true); } catch (_) {}
  }
}

async function openPlaylist(id, options = {}) {
  const detail = $('detail');
  const selectedPlatform = platform;
  const account = (selectedPlatform === 'qq' || caps?.chrome) && Boolean(options && options.account);
  currentDetailAccount = account;
  cancelPendingSearch();
  clearResultsBusy();
  queueData = null;
  detail.hidden = false;
  $('results').hidden = true;
  detail.innerHTML = '<div class="empty-hint" role="status">正在读取歌单…</div>';
  await loadCaps();
  if (detail.hidden || platform !== selectedPlatform) return;
  const bindBack = () => {
    const btn = $('detailBack');
    if (!btn) return;
    btn.onclick = () => {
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
        : bridgeFailureText(r, '读取失败');
      detail.innerHTML = `<button type="button" class="back-btn" id="detailBack" aria-label="返回">← 返回</button><p class="play-status" role="status">${esc(msg)}</p>`;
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
    const canQueueNext = platform === 'ne' && Boolean(c.queue);
    const songs = Array.isArray(p.songs) ? p.songs : [];
    const initialStatus = webQq
      ? (qqLoggedOut
        ? '请先在电脑专用 QQ 音乐窗口登录，完成后会自动识别'
        : (songs.length
          ? (c.chrome ? '点歌曲或“播放整张”交给电脑 QQ；首次播放由电脑自动点击官网提示' : '点歌曲或“播放整张”交给电脑 QQ；首次播放可能需在电脑点一次')
          : '歌单里还没有歌曲'))
      : '';
    const accountTag = account ? '<span class="tag-account">我的歌单</span>' : '';

    $('detail').innerHTML = `
      <button type="button" class="back-btn" id="detailBack" aria-label="返回">← 返回</button>
      <h2>${accountTag}${esc(p.name)}</h2>
      <div class="sub">${p.count} 首${p.creator ? ' · ' + esc(p.creator) : ''}</div>
      ${detailActionsHtml(p.id)}
      <p class="play-status" id="playStatus" role="status">${esc(initialStatus)}</p>
      <ul class="songlist">${songs.map((s, i) => {
        const missingMid = webQq && !s.mid;
        return `
        <li data-index="${i}">
          <button class="track-btn" data-index="${i}"${canPlayTrack && !missingMid ? '' : ' disabled'} aria-label="${missingMid ? '缺少官方歌曲标识，暂不能播放 ' : '播放 '}${esc(s.name)}"${missingMid ? ' title="缺少官方歌曲标识"' : ''}>
            <span class="idx">${String(i + 1).padStart(2, '0')}</span>
            <span class="t">
              <div class="name">${esc(s.name)}</div>
              <div class="a">${esc(s.artist || '')}${s.dur ? ' · ' + mmss(s.dur) : ''}${missingMid ? ' · 缺少官方歌曲标识' : ''}</div>
            </span>
          </button>
          ${canQueueNext ? `<button class="next-btn" data-index="${i}" aria-label="下一首播放" title="下一首播放">＋</button>` : ''}
        </li>`;
      }).join('')}
      </ul>`;

    bindBack();
    const pa = $('detail').querySelector('.playall');
    if (pa && !pa.disabled && songs.length === 0) {
      pa.disabled = true;
      pa.setAttribute('aria-disabled', 'true');
      pa.setAttribute('aria-label', '歌单为空');
      pa.textContent = '▶ 歌单为空';
    }
    if (pa && !pa.disabled) {
      pa.dataset.origLabel = pa.textContent.trim();
      pa.onclick = () => playAll(p.id, undefined, pa);
    }

    if (canPlayTrack) {
      [...$('detail').querySelectorAll('.track-btn')].forEach(el => {
        el.onclick = () => playAll(p.id, Number(el.dataset.index), el);
      });
    }
    if (canQueueNext) {
      [...$('detail').querySelectorAll('.next-btn')].forEach(el => {
        el.onclick = (e) => {
          e.stopPropagation();
          const s = songs[Number(el.dataset.index)];
          if (s) addNextTrack(s);
        };
      });
    }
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

function openSheet(kind, title, trigger) {
  const sheet = $('sheet');
  if (sheet.hidden) {
    sheetReturnFocus = trigger || document.activeElement;
    sheetPrevBodyOverflow = document.body.style.overflow;
    sheetPrevHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
  }
  sheetMode = kind;
  $('sheetTitle').textContent = title || (kind === 'more' ? '更多' : '');
  if (kind === 'more') {
    $('morePanel').hidden = false;
    $('guidePanel').hidden = true;
    $('sheetBody').scrollTop = 0;
  } else if (kind === 'guide') {
    $('morePanel').hidden = true;
    $('guidePanel').hidden = false;
  }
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
  sheetMode = '';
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
  openSheet('guide', title, trigger || document.activeElement);
}

function openErrorDetail(message, trigger) {
  const panel = $('guidePanel');
  const full = String(message || '未能确认播放');
  panel.innerHTML = `<p class="guide-lead">${esc(full)}</p>`;
  openSheet('guide', '播放失败详情', trigger || document.activeElement);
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
$('fav').onclick = () => act('favorite');
$('volDown').onclick = () => act('volumeDown');
$('volUp').onclick = () => act('volumeUp');
$('more').onclick = () => openSheet('more', '更多', $('more'));
$('pauseNe').onclick = () => { void pauseSource('ne'); };
$('pauseQq').onclick = () => { void pauseSource('qq'); };
$('mode').onclick = () => act('mode');
$('sheetClose').onclick = closeSheet;
$('sheetBackdrop').onclick = closeSheet;
$('mine').onclick = loadMine;
$('queue').onclick = loadQueue;
$('search').onclick = search;
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
$('pairBtn').onclick = pair;
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') pair(); });
$('reload').onclick = () => place();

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
window.addEventListener('pointerdown', () => { activePointerCount += 1; userScrollEpoch += 1; }, true);
window.addEventListener('pointerup', () => { activePointerCount = Math.max(0, activePointerCount - 1); }, true);
window.addEventListener('pointercancel', () => { activePointerCount = Math.max(0, activePointerCount - 1); }, true);
window.addEventListener('touchstart', () => { activeTouchCount += 1; userScrollEpoch += 1; }, { capture: true, passive: true });
window.addEventListener('touchend', () => { activeTouchCount = Math.max(0, activeTouchCount - 1); }, { capture: true, passive: true });
window.addEventListener('touchcancel', () => { activeTouchCount = Math.max(0, activeTouchCount - 1); }, { capture: true, passive: true });
window.addEventListener('touchmove', () => { lastTouchMoveAt = Date.now(); userScrollEpoch += 1; }, { passive: true });
window.addEventListener('wheel', () => { lastWheelAt = Date.now(); userScrollEpoch += 1; }, { passive: true });
document.addEventListener('keydown', (e) => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) userScrollEpoch += 1;
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(timer);
    timer = null;
  } else if (store.token) {
    loadCaps().finally(() => {
      tick(true).finally(() => { schedulePoll(); });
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
  if (desktopQuery.addEventListener) desktopQuery.addEventListener('change', syncDockDomOrder);
  else if (desktopQuery.addListener) desktopQuery.addListener(syncDockDomOrder);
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
  await loadCaps();
  setPlatform(platform);
}

syncDockDomOrder();
place();
