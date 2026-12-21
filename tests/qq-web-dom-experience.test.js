'use strict';
// 本地模拟 QQ 播放器页面 + 真实无头 Chromium/CDP：覆盖官网公开 DOM 的登录识别、
// 模式按钮、进度条 DOM 事件、队列 DOM、个人歌单同源 iframe 与页面 fetch 读取链路。
// 本文件全部是本地模拟页面，不代表真实 QQ 官网播放或真实音频结论。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createQQWebAdapter, pageSeek } = require('../server/platform/qq-web');
const { createBrowserSession } = require('../server/platform/qq-web-cdp');
const { volumeNoAutoplayHtml } = require('./qq-volume-autoplay-fixture');

const WARPATH = '002cZQWJ4cEjkr';
const NEXT = '004WLnRG0YP1dW';

function findBrowserBinary() {
  const override = process.env.QQ_WEB_TEST_BROWSER;
  if (override && fs.existsSync(override)) return override;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        ]
      : [];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return '';
}

function playerHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>QQ音乐本地模拟播放器</title>
<style>
  .player_progress { display:block; width:300px; height:10px; background:#ddd; position:relative; }
  .player_progress__play { display:block; height:10px; background:#1ed760; }
  .yqq-dialog-wrap { position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,.4); display:flex; align-items:center; justify-content:center; }
  .yqq-dialog-wrap[hidden] { display:none; }
  .mod_popup { background:#fff; padding:12px; }
</style></head>
<body>
<div class="mod_player_login"><a class="player_login__link" href="/n/ryqq_v2/profile">头像</a></div>
<div class="mod_song_info"><div class="song_info__info">
  <div class="song_info__name"><a id="songLink" href="/n/ryqq_v2/songDetail/${WARPATH}">Warpath</a></div>
  <div class="song_info__singer">歌手：MIKS</div>
  <div class="song_info__album">专辑：Warpath</div>
</div></div>
<div class="player__ft">
  <a class="btn_big_prev">上一首</a>
  <a class="btn_big_play">播放</a>
  <a class="btn_big_next">下一首</a>
  <a class="btn_big_style_list" title="列表循环">列表循环</a>
  <span class="player_music__time" id="clock">00:00 / 02:30</span>
</div>
<div class="player_progress" id="bar"><div class="player_progress__play" id="progressPlay" style="width:0%"></div></div>
<ul class="songlist__list" id="queueList"></ul>
<script>
(function () {
  var TRACKS = {
    '${WARPATH}': { title: 'Warpath', artist: 'MIKS', album: 'Warpath', dur: 150 },
    '${NEXT}': { title: '上上签', artist: '幸儿ECHASL', album: '上上签', dur: 246 }
  };
  var RAW = [
    { mid: '${WARPATH}', name: 'Warpath', title: 'Warpath', singer: [{ name: 'MIKS' }], album: { name: 'Warpath' }, interval: 150 },
    { mid: '${NEXT}', name: '上上签', title: '上上签', singer: [{ name: '幸儿ECHASL' }], album: { name: '上上签' }, interval: 246 }
  ];
  var MODES = [
    { cls: 'btn_big_style_list', title: '列表循环' },
    { cls: 'btn_big_style_single', title: '单曲循环' },
    { cls: 'btn_big_style_random', title: '随机播放' },
    { cls: 'btn_big_style_order', title: '顺序循环' }
  ];
  var state = {
    mid: '${WARPATH}',
    position: 0,
    duration: 150,
    mode: 0,
    seekFail: false,
    seekIgnored: false,
    previewMode: false,
    playing: false,
    activated: false,
    lastTick: 0,
    docMarker: 'doc-' + Math.random().toString(36).slice(2)
  };
  var playBtn = document.querySelector('.btn_big_play');
  function mmss(v) {
    var n = Math.max(0, Math.floor(Number(v) || 0));
    return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
  }
  function renderQueue() {
    var list = document.getElementById('queueList');
    list.innerHTML = RAW.map(function (song) {
      var t = TRACKS[song.mid];
      return '<li class="songlist__item"><a href="/n/ryqq_v2/songDetail/' + song.mid + '"><span class="songlist__songname_txt">' + t.title + '</span></a>' +
        '<span class="songlist__artist">' + t.artist + '</span><span class="songlist__time">' + mmss(t.dur) + '</span>' +
        '<button class="list_menu__play">播放</button></li>';
    }).join('');
  }
  function updateProgress() {
    document.getElementById('clock').textContent = mmss(state.position) + ' / ' + mmss(state.duration);
    var playEl = document.getElementById('progressPlay');
    if (state.previewMode) {
      // 模拟官网会员试听片段：起始偏移用 margin-left，片段内进度用 width；整首位置=两者相加。
      var baseSec = 69;
      var basePct = state.duration > 0 ? baseSec / state.duration * 100 : 0;
      var elapsedPct = state.duration > 0 ? Math.max(0, state.position - baseSec) / state.duration * 100 : 0;
      playEl.style.width = elapsedPct.toFixed(2) + '%';
      playEl.style.marginLeft = basePct.toFixed(2) + '%';
    } else {
      var pct = state.duration > 0 ? Math.max(0, Math.min(100, state.position / state.duration * 100)) : 0;
      playEl.style.width = pct.toFixed(2) + '%';
      playEl.style.marginLeft = '0%';
    }
  }
  function startPlaying() {
    if (state.position >= state.duration) state.position = 0;
    state.playing = true;
    state.lastTick = performance.now();
    playBtn.className = 'btn_big_play btn_big_play--pause';
    playBtn.textContent = '暂停';
    updateProgress();
  }
  function stopPlaying() {
    if (state.playing) {
      var nowMs = performance.now();
      state.position = Math.min(state.duration, state.position + (nowMs - state.lastTick) / 1000);
    }
    state.playing = false;
    playBtn.className = 'btn_big_play';
    playBtn.textContent = '播放';
    updateProgress();
  }
  function advance() {
    var nowMs = performance.now();
    if (state.seekIgnored && ignoredAt !== null && nowMs - ignoredAt >= 45) {
      state.position = ignoredRestore;
      ignoredRestore = null;
      ignoredAt = null;
      state.lastTick = nowMs;
      updateProgress();
      return;
    }
    if (!state.playing) return;
    var delta = (nowMs - state.lastTick) / 1000;
    state.lastTick = nowMs;
    state.position = Math.min(state.duration, state.position + delta);
    if (state.position >= state.duration) {
      state.playing = false;
      playBtn.className = 'btn_big_play';
      playBtn.textContent = '播放';
    }
    updateProgress();
  }
  setInterval(advance, 60);
  function renderTrack(mid, isPlay) {
    var t = TRACKS[mid] || TRACKS['${WARPATH}'];
    state.mid = mid;
    state.duration = t.dur;
    state.position = 0;
    state.previewMode = false;
    var oldTryNotice = document.querySelector('.player_music__try');
    if (oldTryNotice) oldTryNotice.style.display = 'none';
    var oldFooterPreview = document.getElementById('footerPreviewNote');
    if (oldFooterPreview) oldFooterPreview.style.display = 'none';
    var link = document.getElementById('songLink');
    link.setAttribute('href', '/n/ryqq_v2/songDetail/' + mid);
    link.textContent = t.title;
    document.querySelector('.song_info__singer').textContent = '歌手：' + t.artist;
    document.querySelector('.song_info__album').textContent = '专辑：' + t.album;
    if (isPlay && state.activated) startPlaying();
    else {
      stopPlaying();
      if (isPlay && window.__showAutoplayPrompt) window.__showAutoplayPrompt();
    }
    updateProgress();
  }
  function applyMode() {
    var m = MODES[state.mode];
    var btn = document.querySelector('.btn_big_style_list, .btn_big_style_single, .btn_big_style_random, .btn_big_style_order');
    btn.className = m.cls;
    btn.setAttribute('title', m.title);
    btn.textContent = m.title;
  }
  document.querySelector('.btn_big_style_list').addEventListener('click', function () {
    state.mode = (state.mode + 1) % MODES.length;
    applyMode();
  });
  playBtn.addEventListener('click', function () {
    if (!state.activated) return;
    if (state.playing) stopPlaying();
    else startPlaying();
  });
  var bar = document.getElementById('bar');
  var ignoredRestore = null;
  var ignoredAt = null;
  window.__seekEvents = 0;
  function setFromX(clientX) {
    if (state.seekFail) return;
    window.__seekEvents++;
    var rect = bar.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    var oldPosition = state.position;
    if (state.seekIgnored && ignoredAt === null) {
      ignoredRestore = oldPosition;
      ignoredAt = performance.now();
    }
    state.position = Math.round(frac * state.duration);
    if (state.playing) state.lastTick = performance.now();
    updateProgress();
  }
  var dragging = false;
  bar.addEventListener('mousedown', function (e) { dragging = true; setFromX(e.clientX); });
  document.addEventListener('mousemove', function (e) { if (dragging) setFromX(e.clientX); });
  document.addEventListener('mouseup', function () { dragging = false; });
  bar.addEventListener('click', function (e) { setFromX(e.clientX); });
  window.addEventListener('storage', function (e) {
    if (e.key !== 'playSongData' || !e.newValue) return;
    try {
      var wrapped = JSON.parse(e.newValue);
      var payload = wrapped && wrapped.value;
      if (!payload || !Array.isArray(payload.songList)) return;
      var song = payload.songList[payload.index];
      if (song && TRACKS[song.mid]) renderTrack(song.mid, Boolean(payload.isPlay));
    } catch (err) {}
  });
  window.__simulateNaturalStart = function () {
    state.activated = true;
    try {
      Object.defineProperty(navigator, 'userActivation', {
        configurable: true,
        get: function () { return { hasBeenActive: true, isActive: false }; }
      });
    } catch (err) {}
    startPlaying();
  };
  window.__setSeekIgnored = function (v) { state.seekIgnored = Boolean(v); };
  window.__setLoggedOut = function () {
    document.querySelector('.mod_player_login').innerHTML = '<span>登录</span>';
  };
  window.__setLoggedIn = function () {
    document.querySelector('.mod_player_login').innerHTML = '<a class="player_login__link" href="/n/ryqq_v2/profile">头像</a>';
  };
  window.__setSeekFail = function (v) { state.seekFail = Boolean(v); };
  window.__enablePreviewMode = function () {
    var footerOnly = document.getElementById('footerPreviewNote');
    if (footerOnly) footerOnly.style.display = 'none';
    var notice = document.querySelector('.player_music__try');
    if (!notice) {
      notice = document.createElement('div');
      notice.className = 'player_music__try';
      notice.textContent = '试听中，完整播放需要开通会员';
      document.querySelector('.player__ft').appendChild(notice);
    }
    notice.style.display = '';
    state.previewMode = true;
    state.duration = 299;
    state.position = 70;
    state.playing = false;
    startPlaying();
  };
  window.__enableFooterOnlyPreview = function () {
    var notice = document.querySelector('.player_music__try');
    if (notice) { notice.style.display = 'none'; notice.textContent = ''; }
    var note = document.getElementById('footerPreviewNote');
    if (!note) {
      note = document.createElement('span');
      note.id = 'footerPreviewNote';
      note.textContent = '试听中，完整播放需要开通会员';
      document.querySelector('.player__ft').appendChild(note);
    }
    note.style.display = '';
    state.previewMode = true;
    state.duration = 299;
    state.position = 70;
    state.playing = false;
    startPlaying();
  };
  window.__previewDialogClicks = { cancel: 0, vip: 0 };
  window.__showPreviewDialog = function () {
    var wrap = document.getElementById('previewDialog');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'yqq-dialog-wrap';
      wrap.id = 'previewDialog';
      wrap.innerHTML = '<div class="mod_popup"><h3>QQ音乐提醒您 正在播放30秒歌曲试听片段 开通会员畅享VIP歌曲，支持好音乐</h3><button type="button" id="vipBtn">开通会员</button><button type="button" id="cancelBtn">取消</button></div>';
      wrap.querySelector('#vipBtn').addEventListener('click', function () { window.__previewDialogClicks.vip++; });
      wrap.querySelector('#cancelBtn').addEventListener('click', function () { window.__previewDialogClicks.cancel++; wrap.hidden = true; });
      document.body.appendChild(wrap);
    }
    wrap.hidden = false;
  };
  window.__previewDialogVisible = function () {
    var el = document.getElementById('previewDialog');
    return Boolean(el && !el.hidden && el.getClientRects().length);
  };
  window.__startClicks = 0;
  window.__startClicksWithoutGesture = 0;
  window.__showAutoplayPrompt = function () {
    var wrap = document.getElementById('autoplayPrompt');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'yqq-dialog-wrap';
      wrap.id = 'autoplayPrompt';
      wrap.innerHTML = '<div class="mod_popup"><h3>QQ音乐提醒您 由于您的浏览器设置，音乐无法自动播放，请手动点击播放。</h3><button type="button" id="startPlayBtn">开始播放</button></div>';
      wrap.querySelector('#startPlayBtn').addEventListener('click', function () {
        window.__startClicks++;
        var ua = navigator.userActivation;
        if (!(ua && ua.hasBeenActive)) { window.__startClicksWithoutGesture++; return; }
        state.activated = true;
        wrap.hidden = true;
        startPlaying();
      });
      document.body.appendChild(wrap);
    }
    wrap.hidden = false;
  };
  window.__autoplayPromptVisible = function () {
    var el = document.getElementById('autoplayPrompt');
    return Boolean(el && !el.hidden && el.getClientRects().length);
  };
  window.__docMarker = function () { return state.docMarker; };
  window.__trackInfoRequests = [];
  window.__vipScenario = { accountVip: false, vipMids: {} };
  window.__setVipScenario = function (accountVip, mids) {
    var map = {};
    (mids || []).forEach(function (mid) { map[mid] = true; });
    window.__vipScenario = { accountVip: Boolean(accountVip), vipMids: map };
  };
  var origFetch = window.fetch;
  window.fetch = function (url, opts) {
    var s = String(url || '');
    if (s.indexOf('u.y.qq.com/cgi-bin/musicu.fcg') >= 0) {
      var parsed = new URL(s);
      var data = JSON.parse(decodeURIComponent(parsed.searchParams.get('data') || '{}'));
      var req1 = data && data.req_1 || {};
      if (req1.module === 'music.trackInfo.UniformRuleCtrl' && req1.method === 'CgiGetTrackInfo') {
        var tParam = req1.param || {};
        var tMids = Array.isArray(tParam.mids) ? tParam.mids : [];
        var tTypes = Array.isArray(tParam.types) ? tParam.types : [];
        window.__trackInfoRequests.push({ mids: tMids.slice(), types: tTypes.slice() });
        var vip = window.__vipScenario || { accountVip: false, vipMids: {} };
        var tracksOut = tMids.map(function (mid, i) {
          var meta = TRACKS[mid] || { title: mid, artist: '', album: '', dur: 0 };
          var restricted = Boolean(vip.vipMids[mid]) && !vip.accountVip;
          return {
            id: 100 + i,
            mid: mid,
            type: Number(tTypes[i]) || 0,
            name: meta.title,
            title: meta.title,
            singer: [{ name: meta.artist }],
            album: { id: 1, mid: 'ALBUM000000001', name: meta.album },
            interval: meta.dur,
            pay: restricted ? { pay_play: 1, pay_month: 1 } : { pay_play: 0 },
            action: { switch: restricted ? 16384 : 403 },
            file: { media_mid: mid, size_try: restricted ? 960887 : 0, b_30s: 60964 },
            vs: []
          };
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: function () { return Promise.resolve({ code: 0, req_1: { code: 0, data: { tracks: tracksOut } } }); }
        });
      }
      var id = String(req1 && req1.param && req1.param.disstid || '');
      var list = id === '9821809044' ? RAW : [];
      return Promise.resolve({
        ok: true,
        status: 200,
        json: function () {
          return Promise.resolve({
            code: 0,
            req_1: {
              code: 0,
              data: {
                dirinfo: { id: Number(id), title: '模拟个人歌单', songnum: list.length },
                songlist: list
              }
            }
          });
        }
      });
    }
    return origFetch.apply(window, arguments);
  };
  var savedPlay = null;
  try { savedPlay = JSON.parse(localStorage.getItem('playSongData') || 'null'); } catch (e) { savedPlay = null; }
  var savedValue = savedPlay && (savedPlay.value || savedPlay);
  var hasSavedQueue = !!(savedValue && Array.isArray(savedValue.songList) && savedValue.songList.some(function (x) { return x && TRACKS[x.mid]; }));
  if (!hasSavedQueue) {
    localStorage.setItem('playSongData', JSON.stringify({ value: { songList: RAW, index: 0, isPlay: false, isAdd: false, time: Date.now() }, expire: 0 }));
  }
  var initialPayload = null;
  try {
    var parsedInitial = JSON.parse(localStorage.getItem('playSongData') || 'null');
    initialPayload = parsedInitial && parsedInitial.value;
  } catch (e) { initialPayload = null; }
  var initialList = initialPayload && Array.isArray(initialPayload.songList) ? initialPayload.songList : RAW;
  var initialIndex = initialPayload && Number.isInteger(initialPayload.index) ? initialPayload.index : 0;
  var initialSong = initialList[initialIndex];
  var initialMid = initialSong && TRACKS[initialSong.mid] ? initialSong.mid : WARPATH;
  renderQueue();
  applyMode();
  renderTrack(initialMid, false);
  // 模拟官网：按目标置首队列重载后，文档从持久队列的首曲初始化；若仍处于未激活的
  // 首播尝试（isPlay:true），官网会再次显示自动播放提示，等待外层唯一一次受控点击。
  if (initialPayload && initialPayload.isPlay && !state.activated && window.__showAutoplayPrompt) {
    window.__showAutoplayPrompt();
  }
  // 本地模拟页在每次 DOM 读取前按真实经过时间推进模拟时钟（后台页定时器会被浏览器节流）；
  // 只用于让无媒体元素的公开进度读回可验证，不代表真实 QQ 播放。
  var origQuerySelector = document.querySelector.bind(document);
  document.querySelector = function (selector) {
    advance();
    return origQuerySelector(selector);
  };
})();
</script>
</body></html>`;
}

function profilePageHtml(kind) {
  const card = kind === 'create'
    ? `<li class="playlist__item"><div class="playlist__cover"><a href="/n/ryqq_v2/playlist/9821809044"><span class="playlist__title_txt">模拟创建歌单</span></a></div><span class="playlist__number">2首</span></li>`
    : `<li class="playlist__item"><div class="playlist__cover"><a href="/n/ryqq_v2/playlist/9821809099"><span class="playlist__title_txt">模拟收藏歌单</span></a></div><span class="playlist__number">1首</span></li>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>模拟个人音乐页</title></head><body><div class="mod_tab"></div><ul class="playlist__list">${card}</ul></body></html>`;
}

test('QQ 网页适配器（本地模拟 DOM + 真实无头浏览器）：登录识别、模式、进度事件、队列与个人歌单读取', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(playerHtml());
      return;
    }
    if (url.pathname === '/n/ryqq_v2/profile/create') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(profilePageHtml('create'));
      return;
    }
    if (url.pathname === '/n/ryqq_v2/profile/like/playlist') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(profilePageHtml('subscribed'));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-dom-exp-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  let session = null;
  let adapter = null;
  try {
    session = await createBrowserSession({
      executablePath: browser,
      profileDir,
      muteAudio: true,
      startupTimeoutMs: 12000,
      evaluateTimeoutMs: 5000
    });
    await session.navigate(`${origin}/n/ryqq_v2/player`);
    // 并行全量测试时无头浏览器首帧可能晚于固定等待；轮询到模拟页就绪再读状态。
    const fixtureReadyDeadline = Date.now() + 5000;
    while (Date.now() < fixtureReadyDeadline) {
      const ready = await session.evaluate("document.readyState === 'complete' && Boolean(document.querySelector('.btn_big_play'))").catch(() => false);
      if (ready === true) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    adapter = createQQWebAdapter({
      enabled: true,
      allowLocalFixture: true,
      baseUrl: origin,
      profileDir,
      executablePath: browser,
      preserveDocument: true,
      autoReconnect: false,
      allowPageRecovery: false,
      settleMs: 100,
      pollMs: 20,
      navigationTimeoutMs: 3000,
      sameDocumentSwitchTimeoutMs: 3000,
      evaluateTimeoutMs: 4000,
      playVerifyTimeoutMs: 1400,
      progressSampleMs: 200,
      minProgress: 0.15,
      pauseObserveMs: 120,
      sessionFactory: async () => session
    });
    assert.equal((await adapter.start()).ok, true);
    const initial = await adapter.status();
    assert.equal(initial.ok, true, JSON.stringify(initial));
    assert.equal(initial.loggedIn, true);
    assert.equal(initial.loginRequired, false);
    assert.equal(initial.firstPlayRequired, true);
    assert.equal(initial.playMode, 0);
    assert.equal(initial.playModeText, '列表循环');
    assert.equal(initial.duration, 150);
    assert.equal(initial.seekable, true);
    assert.equal(initial.code, 'needs-user-gesture');
    const docId = initial.documentId;
    assert.ok(docId);

    // 官网模式按钮四态循环并用 class/title 读回；不刷新文档。
    const expectedModes = [[1, '单曲循环'], [2, '随机播放'], [3, '顺序循环'], [0, '列表循环']];
    for (const [mode, text] of expectedModes) {
      const r = await adapter.act('mode');
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.playMode, mode);
      assert.equal(r.playModeText, text);
      assert.equal(r.code, null);
      assert.equal(r.documentId, docId);
    }

    // 进度条 DOM 鼠标事件驱动官网时钟并读回；超界拒绝；忽略事件时不报成功。
    const seeked = await adapter.seek(45);
    assert.equal(seeked.ok, true, JSON.stringify(seeked));
    assert.equal(seeked.verified, true);
    assert.ok(Math.abs(seeked.position - 45) <= 2.5);
    assert.equal(seeked.code, null);
    const clockText = await session.evaluate("document.getElementById('clock').textContent");
    assert.match(clockText, /^00:4[4-6] \/ 02:30$/);
    assert.equal((await adapter.seek(-1)).code, 'invalid-position');
    assert.equal((await adapter.seek(999)).code, 'invalid-position');
    await session.evaluate('window.__setSeekFail(true)');
    const seekFail = await adapter.seek(80);
    assert.equal(seekFail.ok, false);
    assert.equal(seekFail.code, 'seek-not-verified');
    await session.evaluate('window.__setSeekFail(false)');

    // QQ 队列来自页面公开 DOM；点播通过官网队列存储切换并保留同一文档。
    const queue = await adapter.queue();
    assert.equal(queue.ok, true, JSON.stringify(queue));
    assert.deepEqual(queue.list.map((x) => x.name), ['Warpath', '上上签']);
    assert.equal(queue.currentIndex, 0);
    assert.equal(queue.code, null);
    const markerBefore = await session.evaluate('window.__docMarker()');
    const storedBefore = await session.evaluate("localStorage.getItem('playSongData')");
    // 旧当前曲存在且尚未取得用户手势：点选新曲 B 不得改写官网队列假装已选中，也不得谎报成功。
    const selectBlocked = await adapter.select(NEXT, { queue: [{ mid: WARPATH }, { mid: NEXT }] });
    assert.equal(selectBlocked.ok, false);
    assert.equal(selectBlocked.code, 'needs-user-gesture');
    assert.equal(selectBlocked.selected, false);
    assert.equal(selectBlocked.mid, WARPATH);
    assert.equal(selectBlocked.documentId, docId);
    assert.match(selectBlocked.error, /首次播放尚未激活/);
    assert.equal(await session.evaluate("document.getElementById('songLink').textContent"), 'Warpath');
    assert.equal(await session.evaluate("localStorage.getItem('playSongData')"), storedBefore);
    const queueBlocked = await adapter.queuePlay(1);
    assert.equal(queueBlocked.ok, false);
    assert.equal(queueBlocked.code, 'needs-user-gesture');
    assert.equal(queueBlocked.selected, false);
    assert.equal(queueBlocked.mid, WARPATH);
    assert.equal(queueBlocked.documentId, docId);
    assert.equal(await session.evaluate("document.getElementById('songLink').textContent"), 'Warpath');
    assert.equal(await session.evaluate('window.__docMarker()'), markerBefore);
    assert.equal(adapter.diagnostics().documentChanges, 0);

    // 个人歌单：同源隐藏 iframe 解析列表；页面自身 fetch 读取详情；不返回账号敏感字段。
    const mine = await adapter.accountPlaylists();
    assert.equal(mine.ok, true, JSON.stringify(mine));
    assert.equal(mine.loggedIn, true);
    assert.equal(mine.created.length, 1);
    assert.equal(mine.created[0].id, '9821809044');
    assert.equal(mine.created[0].count, 2);
    assert.equal(mine.subscribed.length, 1);
    assert.equal(mine.subscribed[0].id, '9821809099');
    assert.equal(mine.code, null);
    const detail = await adapter.accountPlaylist('9821809044');
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.playlist.name, '模拟个人歌单');
    assert.equal(detail.playlist.count, 2);
    assert.deepEqual(detail.playlist.songs.map((s) => s.mid), [WARPATH, NEXT]);
    assert.equal(detail.rawSongs.length, 2);
    assert.equal(detail.code, null);

    // 登录失效：页面公开登录区变成未登录，状态/歌单/队列/模式都明确要求登录。
    await session.evaluate('window.__setLoggedOut()');
    const out = await adapter.status();
    assert.equal(out.ok, false);
    assert.equal(out.loggedIn, false);
    assert.equal(out.loginRequired, true);
    assert.equal(out.code, 'login-required');
    assert.equal((await adapter.accountPlaylists()).code, 'login-required');
    assert.equal((await adapter.accountPlaylist('9821809044')).code, 'login-required');
    assert.equal((await adapter.queue()).code, 'login-required');
    assert.equal((await adapter.act('mode')).code, 'login-required');
    assert.equal(adapter.diagnostics().documentChanges, 0);

    await session.evaluate('window.__setLoggedIn()');
    const back = await adapter.status();
    assert.equal(back.loggedIn, true);
    assert.equal(back.code, 'needs-user-gesture');
    assert.equal(back.documentId, docId);

    // 官网现代播放器（QMA Web Audio）没有 <audio>/<video>：模拟用户已在官网自然点过首次播放后，
    // 进度条/播放键/切歌必须按官网按钮状态与进度读回工作，不能因为 mediaCount=0 被禁用或谎报成功。
    await session.evaluate('window.__simulateNaturalStart()');
    const natural = await adapter.status();
    assert.equal(natural.ok, true, JSON.stringify(natural));
    assert.equal(natural.loggedIn, true);
    assert.equal(natural.playing, true);
    assert.equal(natural.status, 'Playing');
    assert.equal(natural.firstPlayRequired, false);
    assert.equal(natural.mediaCount, 0);
    assert.equal(natural.transport, true);
    assert.equal(natural.code, null);
    const n1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const n2 = await adapter.status();
    assert.equal(n2.playing, true);
    assert.ok(n2.position > n1.position + 0.1, `无媒体播放器进度应推进：${n1.position} -> ${n2.position}`);

    const pausedUi = await adapter.act('pause');
    assert.equal(pausedUi.ok, true, JSON.stringify(pausedUi));
    assert.equal(pausedUi.playing, false);
    assert.equal(pausedUi.verified, true);
    assert.equal(pausedUi.transport, true);
    assert.equal(pausedUi.code, null);
    assert.equal(pausedUi.status, 'Paused');
    const p1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const p2 = await adapter.status();
    assert.equal(p2.playing, false);
    assert.ok(Math.abs(p2.position - p1.position) <= 0.15, `暂停后进度应停住：${p1.position} -> ${p2.position}`);

    const resumedUi = await adapter.act('play');
    assert.equal(resumedUi.ok, true, JSON.stringify(resumedUi));
    assert.equal(resumedUi.playing, true);
    assert.equal(resumedUi.verified, true);
    assert.equal(resumedUi.code, null);
    assert.ok(resumedUi.positionDelta >= 0.1, `续播应确认连续进度：${resumedUi.positionDelta}`);

    const prevUi = await adapter.act('prev');
    assert.equal(prevUi.ok, true, JSON.stringify(prevUi));
    assert.equal(prevUi.switched, true);
    assert.equal(prevUi.mid, NEXT);
    assert.equal(prevUi.title, '上上签');
    assert.equal(prevUi.playing, true);
    assert.equal(prevUi.verified, true);

    const nextUi = await adapter.act('next');
    assert.equal(nextUi.ok, true, JSON.stringify(nextUi));
    assert.equal(nextUi.switched, true);
    assert.equal(nextUi.mid, WARPATH);
    assert.equal(nextUi.title, 'Warpath');
    assert.equal(nextUi.playing, true);
    assert.equal(nextUi.verified, true);

    const seekUi = await adapter.seek(60);
    assert.equal(seekUi.ok, true, JSON.stringify(seekUi));
    assert.equal(seekUi.verified, true);
    assert.equal(seekUi.code, null);
    assert.ok(Math.abs(seekUi.position - 60) <= 2.5, `进度应读回目标附近：${seekUi.position}`);

    // 模拟官网 DOM 先跳到目标、随后又跳回旧位置（实际音频没接受拖动）：必须报失败，不能假通过。
    await session.evaluate('window.__setSeekIgnored(true)');
    const ignoredSeek = await adapter.seek(120);
    assert.equal(ignoredSeek.ok, false);
    assert.equal(ignoredSeek.verified, false);
    assert.equal(ignoredSeek.code, 'seek-not-verified');
    assert.equal(ignoredSeek.playing, true);
    assert.ok(ignoredSeek.position < 110, `发现拖动被弹回后应读回真实旧位置：${ignoredSeek.position}`);
    await session.evaluate('window.__setSeekIgnored(false)');

    const finalPause = await adapter.act('pause');
    assert.equal(finalPause.ok, true, JSON.stringify(finalPause));
    assert.equal(finalPause.playing, false);
    assert.equal(finalPause.transport, true);
    assert.equal(finalPause.documentId, docId);
    assert.equal(adapter.diagnostics().documentChanges, 0);
    assert.equal(adapter.diagnostics().lastMid, WARPATH);

    // 首次播放激活后再点选目标 B：可以真正切换到目标并推进，仍保留同一文档。
    const retrySelect = await adapter.select(NEXT, { queue: [{ mid: WARPATH }, { mid: NEXT }] });
    assert.equal(retrySelect.ok, true, JSON.stringify(retrySelect));
    assert.equal(retrySelect.selected, true);
    assert.equal(retrySelect.mid, NEXT);
    assert.equal(retrySelect.playing, true);
    assert.equal(retrySelect.documentId, docId);
    assert.equal(await session.evaluate("document.getElementById('songLink').textContent"), '上上签');
    await new Promise((resolve) => setTimeout(resolve, 180));
    const retryProgress = await adapter.status();
    assert.equal(retryProgress.playing, true);
    assert.equal(retryProgress.mid, NEXT);
    assert.ok(retryProgress.position > 0.05, `激活后选曲应真实推进：${retryProgress.position}`);
    const retryPause = await adapter.act('pause');
    assert.equal(retryPause.ok, true, JSON.stringify(retryPause));
    assert.equal(retryPause.playing, false);
    assert.equal(retryPause.documentId, docId);
    assert.equal(adapter.diagnostics().documentChanges, 0);
    assert.equal(adapter.diagnostics().lastMid, NEXT);

    // 官网会员试听片段：进度由 margin-left + width 决定；位置读回必须与官网时钟一致，
    // 且官网试听片段不支持拖动时明确报 seek-unavailable，不能把 0 秒当真实进度或假跳成功。
    await session.evaluate('window.__enablePreviewMode()');
    await new Promise((resolve) => setTimeout(resolve, 160));
    const previewState = await adapter.status();
    assert.equal(previewState.ok, true, JSON.stringify(previewState));
    assert.equal(previewState.playing, true);
    assert.equal(previewState.duration, 299);
    assert.ok(Math.abs(previewState.position - 70) <= 2.5, `试听进度应读回约 70 秒：${previewState.position}`);
    assert.equal(previewState.seekable, false);
    assert.equal(previewState.notice, 'preview-only');
    assert.equal(previewState.code, null);
    const previewSeek = await adapter.seek(100);
    assert.equal(previewSeek.ok, false, JSON.stringify(previewSeek));
    assert.equal(previewSeek.code, 'seek-unavailable');
    assert.match(previewSeek.error, /试听/);
    assert.ok(previewSeek.position < 90, `试听不支持拖动时不能假跳：${previewSeek.position}`);
    assert.equal(previewSeek.documentId, docId);
    const previewPause = await adapter.act('pause');
    assert.equal(previewPause.ok, true, JSON.stringify(previewPause));
    assert.equal(previewPause.playing, false);
    assert.equal(previewPause.documentId, docId);
    assert.equal(adapter.diagnostics().documentChanges, 0);

    // 切到 VIP 账号后，旧的非会员公开队列不得把 VIP 曲继续标成试听；
    // 产品写入官网队列前按当前账号刷新权限字段，仍由官网服务端决定能否完整播放。
    await session.evaluate(`window.__setVipScenario(true, ['${WARPATH}'])`);
    const staleWarpath = {
      mid: WARPATH, type: 0, name: 'Warpath', title: 'Warpath',
      singer: [{ name: 'MIKS' }], album: { name: 'Warpath' }, interval: 150,
      action: { play: 0, play_lq: 0, try: 1 }, pay: { payplay: 1 },
      file: { media_mid: WARPATH, size_try: 960887 }, disabled: false, tryPlay: true
    };
    const staleNext = {
      mid: NEXT, type: 0, name: '上上签', title: '上上签',
      singer: [{ name: '幸儿ECHASL' }], album: { name: '上上签' }, interval: 246,
      action: { play: 1, play_lq: 1 }, pay: { payplay: 0 },
      file: { media_mid: NEXT, size_try: 0 }, disabled: false
    };
    const publicTrialQueue = [staleWarpath, staleNext];
    const vipSelected = await adapter.select(WARPATH, { queue: publicTrialQueue });
    assert.equal(vipSelected.ok, true, JSON.stringify(vipSelected));
    assert.equal(vipSelected.mid, WARPATH);
    const storedVipValue = await session.evaluate("(() => { var p = JSON.parse(localStorage.getItem('playSongData') || 'null'); return p && p.value; })()");
    assert.ok(storedVipValue);
    const storedWarpathVip = storedVipValue.songList.find((song) => song && song.mid === WARPATH);
    assert.ok(storedWarpathVip);
    assert.equal(storedWarpathVip.action.play, 1, 'VIP 账号应使用官网返回的可播放权限字段');
    assert.equal(Boolean(storedWarpathVip.tryPlay), false, 'VIP 账号不应沿用旧队列的试听标记');
    assert.equal(Object.prototype.hasOwnProperty.call(storedVipValue, 'uin'), false, '不得写死空 uin');
    assert.equal(Object.prototype.hasOwnProperty.call(storedVipValue, 'isvip'), false, '不得写死 isvip:false');
    assert.ok((await session.evaluate('window.__trackInfoRequests.length')) > 0, '应向官网曲目信息接口刷新当前账号权限');

    // 队列点播也刷新页面里已有的旧队列，而不是只修 /api/play 新写入的队列。
    await session.evaluate(`window.__setVipScenario(false, ['${WARPATH}'])`);
    const nonVipSelected = await adapter.select(NEXT, { queue: publicTrialQueue });
    assert.equal(nonVipSelected.ok, true, JSON.stringify(nonVipSelected));
    const storedNonVipValue = await session.evaluate("(() => { var p = JSON.parse(localStorage.getItem('playSongData') || 'null'); return p && p.value; })()");
    const storedWarpathNonVip = storedNonVipValue.songList.find((song) => song && song.mid === WARPATH);
    assert.equal(storedWarpathNonVip.action.play, 0, '非 VIP 账号仍按官网返回的试听权限处理');
    assert.equal(storedWarpathNonVip.tryPlay, true, '非 VIP 账号不得被本地伪造成可完整播放');
    await session.evaluate(`window.__setVipScenario(true, ['${WARPATH}'])`);
    const queueVip = await adapter.queuePlay(0);
    assert.equal(queueVip.ok, true, JSON.stringify(queueVip));
    assert.equal(queueVip.mid, WARPATH);
    const storedAfterQueuePlay = await session.evaluate("(() => { var p = JSON.parse(localStorage.getItem('playSongData') || 'null'); return p && p.value; })()");
    assert.equal(storedAfterQueuePlay.songList[0].action.play, 1, '队列点播应按当前 VIP 账号刷新旧队列权限');
    assert.equal(Boolean(storedAfterQueuePlay.songList[0].tryPlay), false);
  } finally {
    if (adapter) await adapter.close();
    if (session && session.isAlive()) await session.close().catch(() => {});
    try { server.close(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
  }
});

test('QQ 网页适配器（本地模拟 DOM + 真实无头浏览器）：首次播放先关闭试听弹窗，再用页面内点击官方“开始播放”完成激活', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(playerHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-firstplay-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  let session = null;
  let adapter = null;
  try {
    session = await createBrowserSession({
      executablePath: browser,
      profileDir,
      muteAudio: true,
      allowInputClick: true,
      startupTimeoutMs: 12000,
      evaluateTimeoutMs: 5000
    });
    await session.navigate(`${origin}/n/ryqq_v2/player`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    adapter = createQQWebAdapter({
      enabled: true,
      allowLocalFixture: true,
      baseUrl: origin,
      profileDir,
      executablePath: browser,
      preserveDocument: true,
      autoReconnect: false,
      allowPageRecovery: false,
      allowOfficialPromptClick: true,
      requireObservedAutoplayBlock: true,
      bootstrapEmptyQueue: true,
      settleMs: 100,
      pollMs: 20,
      navigationTimeoutMs: 3000,
      sameDocumentSwitchTimeoutMs: 3000,
      evaluateTimeoutMs: 4000,
      playVerifyTimeoutMs: 2500,
      progressSampleMs: 200,
      minProgress: 0.15,
      pauseObserveMs: 120,
      sessionFactory: async () => session
    });
    assert.equal((await adapter.start()).ok, true);
    // 页面处于官网“无法自动播放”提示状态。
    await session.evaluate('window.__showAutoplayPrompt();');
    const before = await adapter.status();
    assert.equal(before.code, 'needs-user-gesture');
    assert.equal(before.firstPlayRequired, true);
    assert.equal(before.userActivated, false);
    const queue = [
      { mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], interval: 150 },
      { mid: NEXT, name: '上上签', singer: [{ name: '幸儿ECHASL' }], interval: 246 }
    ];
    const selected = await adapter.select(NEXT, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(selected.mid, NEXT);
    // 重载后的首播提示上再盖一层试听告知弹窗：外层点击前必须先取消它、不点会员。
    await session.evaluate('window.__showPreviewDialog();');
    assert.equal(await session.evaluate('window.__previewDialogVisible()'), true);
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.mid, NEXT);
    assert.equal(played.userActivated, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(await session.evaluate('window.__previewDialogVisible()'), false, '试听告知弹窗应被关闭');
    assert.equal(await session.evaluate('window.__previewDialogClicks.cancel'), 1);
    assert.equal(await session.evaluate('window.__previewDialogClicks.vip'), 0, '不得点击会员按钮');
    assert.equal(await session.evaluate('window.__startClicks'), 1);
    assert.equal(await session.evaluate('window.__startClicksWithoutGesture'), 0, '页面内点击必须携带用户手势');
    assert.equal(await session.evaluate('window.__autoplayPromptVisible()'), false);
  } finally {
    if (adapter) await adapter.close();
    if (session && session.isAlive()) await session.close().catch(() => {});
    try { server.close(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
  }
});

test('QQ 网页适配器（本地模拟 DOM + 真实无头浏览器）：试听暂停后仍可换歌/点普通曲，残留试听弹窗不误报新曲', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(playerHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-preview-control-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  let session = null;
  let adapter = null;
  try {
    session = await createBrowserSession({
      executablePath: browser,
      profileDir,
      muteAudio: true,
      startupTimeoutMs: 12000,
      evaluateTimeoutMs: 5000
    });
    await session.navigate(`${origin}/n/ryqq_v2/player`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    adapter = createQQWebAdapter({
      enabled: true,
      allowLocalFixture: true,
      baseUrl: origin,
      profileDir,
      executablePath: browser,
      preserveDocument: true,
      autoReconnect: false,
      allowPageRecovery: false,
      settleMs: 100,
      pollMs: 20,
      navigationTimeoutMs: 3000,
      sameDocumentSwitchTimeoutMs: 3000,
      evaluateTimeoutMs: 4000,
      playVerifyTimeoutMs: 1400,
      progressSampleMs: 200,
      minProgress: 0.15,
      pauseObserveMs: 120,
      sessionFactory: async () => session
    });
    assert.equal((await adapter.start()).ok, true);
    await session.evaluate('window.__simulateNaturalStart()');
    await session.evaluate('window.__enablePreviewMode(); window.__showPreviewDialog();');
    await new Promise((resolve) => setTimeout(resolve, 180));

    // 试听中：正常暂停，状态仍如实标明仅可试听、进度不可拖，且控件保持可操作。
    const previewPlaying = await adapter.status();
    assert.equal(previewPlaying.ok, true, JSON.stringify(previewPlaying));
    assert.equal(previewPlaying.mid, WARPATH);
    assert.equal(previewPlaying.playing, true);
    assert.equal(previewPlaying.notice, 'preview-only');
    assert.equal(previewPlaying.seekable, false);
    assert.equal(previewPlaying.transport, true);
    assert.equal(previewPlaying.code, null);
    const previewSeek = await adapter.seek(120);
    assert.equal(previewSeek.ok, false, JSON.stringify(previewSeek));
    assert.equal(previewSeek.code, 'seek-unavailable');
    assert.match(previewSeek.error, /试听/);
    const previewPause = await adapter.act('pause');
    assert.equal(previewPause.ok, true, JSON.stringify(previewPause));
    assert.equal(previewPause.playing, false);
    assert.equal(previewPause.status, 'Paused');
    assert.equal(previewPause.notice, 'preview-only');
    assert.equal(previewPause.seekable, false);
    assert.equal(previewPause.code, null);
    assert.equal(previewPause.transport, true, '试听暂停后不能把播放/切歌控件整体禁用');
    assert.equal(previewPause.documentId, previewPlaying.documentId);
    assert.equal(await session.evaluate('window.__previewDialogVisible()'), true);
    assert.deepEqual(await session.evaluate('window.__previewDialogClicks'), { cancel: 0, vip: 0 });

    // 暂停后下一首：切到普通曲成功，残留的旧试听弹窗不得把已确认的新曲继续标成仅可试听。
    const nextAfterPreviewPause = await adapter.act('next');
    assert.equal(nextAfterPreviewPause.ok, true, JSON.stringify(nextAfterPreviewPause));
    assert.equal(nextAfterPreviewPause.mid, NEXT);
    assert.equal(nextAfterPreviewPause.playing, true);
    assert.equal(nextAfterPreviewPause.notice, null, '旧试听弹窗不应误报新曲为试听');
    assert.equal(nextAfterPreviewPause.seekable, true);
    assert.equal(nextAfterPreviewPause.transport, true);
    assert.equal(nextAfterPreviewPause.documentId, previewPlaying.documentId);
    assert.equal(await session.evaluate('window.__previewDialogVisible()'), true, '不得凭本地假 DOM 自动关闭试听弹窗');
    const afterNextState = await adapter.status();
    assert.equal(afterNextState.mid, NEXT);
    assert.equal(afterNextState.notice, null);
    assert.equal(afterNextState.seekable, true);
    assert.equal(afterNextState.transport, true);

    // 再次进入试听并暂停，然后直接点选普通曲：仍可切换成功，且状态不残留旧试听提示。
    await session.evaluate('window.__enablePreviewMode()');
    await new Promise((resolve) => setTimeout(resolve, 140));
    const previewAgain = await adapter.status();
    assert.equal(previewAgain.mid, NEXT);
    assert.equal(previewAgain.notice, 'preview-only');
    assert.equal(previewAgain.seekable, false);
    assert.equal(previewAgain.playing, true);
    const pauseAgain = await adapter.act('pause');
    assert.equal(pauseAgain.ok, true, JSON.stringify(pauseAgain));
    assert.equal(pauseAgain.transport, true);
    assert.equal(pauseAgain.notice, 'preview-only');
    assert.equal(pauseAgain.code, null);
    const selectNormalAfterPause = await adapter.select(WARPATH, { queue: [{ mid: WARPATH }, { mid: NEXT }] });
    assert.equal(selectNormalAfterPause.ok, true, JSON.stringify(selectNormalAfterPause));
    assert.equal(selectNormalAfterPause.selected, true);
    assert.equal(selectNormalAfterPause.mid, WARPATH);
    assert.equal(selectNormalAfterPause.notice, null);
    assert.equal(selectNormalAfterPause.seekable, true);
    assert.equal(selectNormalAfterPause.transport, true);
    const finalState = await adapter.status();
    assert.equal(finalState.mid, WARPATH);
    assert.equal(finalState.notice, null);
    assert.equal(finalState.seekable, true);
    assert.equal(finalState.transport, true);

    // 场景 1：普通曲上残留隐藏的旧试听节点；读回可拖与实际拖动必须一致，实际进度改变后可读回。
    assert.equal(await session.evaluate("(() => { var el = document.querySelector('.player_music__try'); return Boolean(el && el.style.display === 'none' && /试听/.test(el.textContent || '')); })()"), true);
    const seekEventsBefore = await session.evaluate('window.__seekEvents');
    const normalSeek = await adapter.seek(60);
    assert.equal(normalSeek.ok, true, JSON.stringify(normalSeek));
    assert.equal(normalSeek.verified, true);
    assert.equal(normalSeek.code, null);
    assert.equal(normalSeek.seekable, true);
    assert.ok(Math.abs(normalSeek.position - 60) <= 2.5, `普通曲拖动后应读回约 60 秒：${normalSeek.position}`);
    const seekEventsAfter = await session.evaluate('window.__seekEvents');
    assert.ok(seekEventsAfter > seekEventsBefore, `普通曲拖动应实际触发进度条事件：${seekEventsBefore} -> ${seekEventsAfter}`);
    const afterNormalSeek = await adapter.status();
    assert.ok(Math.abs(afterNormalSeek.position - 60) <= 6, `普通曲实际进度改变后应读回新位置：${afterNormalSeek.position}`);
    assert.equal(afterNormalSeek.seekable, true);
    assert.equal(afterNormalSeek.notice, null);

    // 场景 2：旧试听节点隐藏，当前新试听只由可见页脚给出；读回与实际拖动拒绝都要识别为试听。
    await session.evaluate('window.__enableFooterOnlyPreview()');
    await new Promise((resolve) => setTimeout(resolve, 160));
    const footerPreviewState = await adapter.status();
    assert.equal(footerPreviewState.ok, true, JSON.stringify(footerPreviewState));
    assert.equal(footerPreviewState.notice, 'preview-only');
    assert.equal(footerPreviewState.seekable, false);
    assert.equal(footerPreviewState.playing, true);
    const footerPreviewSeek = await adapter.seek(120);
    assert.equal(footerPreviewSeek.ok, false, JSON.stringify(footerPreviewSeek));
    assert.equal(footerPreviewSeek.code, 'seek-unavailable');
    assert.match(footerPreviewSeek.error, /试听/);
    assert.ok(footerPreviewSeek.position < 100, `可见页脚表明试听时不能假跳：${footerPreviewSeek.position}`);
    const rawFooterPreviewSeek = await session.evaluate(`(${pageSeek.toString()})(120)`);
    assert.equal(rawFooterPreviewSeek.ok, false, JSON.stringify(rawFooterPreviewSeek));
    assert.equal(rawFooterPreviewSeek.code, 'seek-unavailable');
    assert.equal(await session.evaluate('window.__previewDialogVisible()'), true);
    assert.deepEqual(await session.evaluate('window.__previewDialogClicks'), { cancel: 0, vip: 0 });
  } finally {
    if (adapter) await adapter.close();
    if (session && session.isAlive()) await session.close().catch(() => {});
    try { server.close(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
  }
});

test('QQ 音量回归（本地模拟官网页面）：音量设置/还原不触发 document 点击播放，提示残留时实际播放状态与 pause 正常', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(volumeNoAutoplayHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-volume-autoplay-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  let session = null;
  let adapter = null;
  try {
    session = await createBrowserSession({
      executablePath: browser,
      profileDir,
      muteAudio: true,
      startupTimeoutMs: 12000,
      evaluateTimeoutMs: 5000
    });
    await session.navigate(`${origin}/n/ryqq_v2/player`);
    const readyDeadline = Date.now() + 5000;
    while (Date.now() < readyDeadline) {
      const ready = await session.evaluate("document.readyState === 'complete' && Boolean(document.querySelector('.btn_big_play'))").catch(() => false);
      if (ready === true) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    adapter = createQQWebAdapter({
      enabled: true,
      allowLocalFixture: true,
      baseUrl: origin,
      profileDir,
      executablePath: browser,
      preserveDocument: true,
      extraControls: true,
      autoReconnect: false,
      allowPageRecovery: false,
      settleMs: 100,
      pollMs: 20,
      navigationTimeoutMs: 3000,
      evaluateTimeoutMs: 4000,
      playVerifyTimeoutMs: 1800,
      progressSampleMs: 80,
      minProgress: 0.12,
      pauseObserveMs: 100,
      blockedPlayProbeMs: 180,
      volumeSettleMs: 80,
      sessionFactory: async () => session
    });
    assert.equal((await adapter.start()).ok, true);

    const before = await adapter.status();
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.equal(before.playing, false);
    assert.equal(before.code, 'needs-user-gesture');
    assert.equal(before.title, 'Warpath');
    assert.equal(before.mediaCount, 0);
    assert.ok(Math.abs(before.volume - 0.5) <= 0.01, String(before.volume));
    const startFixture = await session.evaluate('window.__fixtureState()');
    assert.equal(startFixture.docClicks, 0);
    assert.equal(startFixture.playStarts, 0);
    assert.equal(startFixture.playing, false);

    const changed = await adapter.act('volume', { value: 0.82 });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal(changed.verified, true);
    assert.ok(Math.abs(changed.volume - 0.82) <= 0.02, String(changed.volume));
    assert.equal(changed.playing, false);
    const afterSet = await session.evaluate('window.__fixtureState()');
    assert.equal(afterSet.docClicks, 0, '音量设置不得派发会冒泡到 document 的点击事件');
    assert.equal(afterSet.playStarts, 0, '音量设置不得触发官网顺序播放');
    assert.equal(afterSet.playing, false);
    assert.ok(afterSet.volumeCalls > 0, '应通过官方音量控件处理器更新音量');
    assert.ok(Math.abs(afterSet.position - startFixture.position) <= 0.05, '静止页面播放位置不得推进');

    const restored = await adapter.act('volume', { value: before.volume });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.ok(Math.abs(restored.volume - before.volume) <= 0.02, String(restored.volume));
    assert.equal(restored.playing, false);
    const afterRestore = await session.evaluate('window.__fixtureState()');
    assert.equal(afterRestore.docClicks, 0);
    assert.equal(afterRestore.playStarts, 0);
    assert.equal(afterRestore.playing, false);
    assert.equal(afterRestore.playText, '播放');
    assert.equal(afterRestore.dialogVisible, true);
    assert.ok(Math.abs(afterRestore.position - startFixture.position) <= 0.05, '还原音量后播放位置不得推进');
    const stillBlocked = await adapter.status();
    assert.equal(stillBlocked.playing, false);
    assert.equal(stillBlocked.code, 'needs-user-gesture');
    assert.equal(stillBlocked.title, 'Warpath');

    // 模拟页面在提示仍残留、没有用户手势记录的情况下真的开始播放：状态必须如实、pause 必须可用。
    await session.evaluate('window.__startPlaybackWhilePromptPersists()');
    await new Promise((resolve) => setTimeout(resolve, 220));
    const actual = await adapter.status();
    assert.equal(actual.ok, true, JSON.stringify(actual));
    assert.equal(actual.playing, true, JSON.stringify(actual));
    assert.equal(actual.status, 'Playing');
    assert.equal(actual.code, null);
    assert.equal(actual.firstPlayRequired, false);
    assert.equal(actual.transport, true);
    assert.equal(actual.userActivated, false);
    assert.equal(actual.title, 'Warpath');
    assert.ok(actual.position > afterRestore.position + 0.15, '实际播放进度应被观察');

    const paused = await adapter.act('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.action, 'pause');
    assert.equal(paused.playing, false);
    assert.equal(paused.status, 'Paused');
    assert.equal(paused.code, null);
    const pausedFixture = await session.evaluate('window.__fixtureState()');
    assert.equal(pausedFixture.playing, false);
    assert.equal(pausedFixture.playStarts, 0, '暂停不得额外触发播放');
    await new Promise((resolve) => setTimeout(resolve, 160));
    const stopped = await session.evaluate('window.__fixtureState()');
    assert.ok(Math.abs(stopped.position - pausedFixture.position) <= 0.05, '暂停后进度应停住');
    const afterPause = await adapter.status();
    assert.equal(afterPause.playing, false);
    assert.equal(afterPause.code, 'needs-user-gesture', '提示仍在时暂停后重新播放仍需用户手势');

    const adjustedAfterPause = await adapter.act('volume', { value: 0.66 });
    assert.equal(adjustedAfterPause.ok, true, JSON.stringify(adjustedAfterPause));
    assert.ok(Math.abs(adjustedAfterPause.volume - 0.66) <= 0.02, String(adjustedAfterPause.volume));
    assert.equal(adjustedAfterPause.playing, false);
    const finalFixture = await session.evaluate('window.__fixtureState()');
    assert.equal(finalFixture.playStarts, 0, '暂停后调音量也不得触发播放');
    assert.equal(finalFixture.playing, false);
    assert.ok(Math.abs(finalFixture.position - stopped.position) <= 0.05);
  } finally {
    if (adapter) await adapter.close();
    if (session && session.isAlive()) await session.close().catch(() => {});
    try { server.close(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
