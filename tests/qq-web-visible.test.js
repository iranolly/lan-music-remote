'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildQQPlayerQueue, normalizeSong } = require('../server/platform/qq-web-queue');
const {
  createVisiblePlayerHost,
  createQQWebVisibleAdapter,
  readDiscoveryFile,
  profileFingerprint
} = require('../server/platform/qq-web-visible');
const { createQQWebService } = require('../server/qq-web-service');
const { createFakeVisibleSession } = require('./qq-web-fakes');

const WARPATH = '002cZQWJ4cEjkr';
const NEXT = '004WLnRG0YP1dW';

const RAW_SONGS = [
  { id: 101, mid: WARPATH, name: 'Warpath', title: 'Warpath', singer: [{ name: 'MIKS', title: 'MIKS' }], album: { id: 1, mid: 'ALBUM000000001', name: 'Warpath' }, interval: 150, type: 0, action: { switch: 403 }, pay: { payplay: 0 }, file: { media_mid: WARPATH, size_try: 0 }, vs: [] },
  { id: 102, mid: NEXT, name: '上上签', title: '上上签', singer: [{ name: '幸儿ECHASL', title: '幸儿ECHASL' }], album: { id: 2, mid: 'ALBUM000000002', name: '上上签' }, interval: 246, type: 0, action: { switch: 403 }, pay: { payplay: 0 }, file: { media_mid: NEXT, size_try: 0 }, vs: [] }
];

function fakeSession({ tracks = RAW_SONGS } = {}) {
  const byMid = new Map(tracks.map((t) => [t.mid, t]));
  const calls = [];
  let alive = true;
  const state = {
    docId: '',
    targetId: 'target-visible-1',
    pageReady: false,
    mid: '',
    title: '',
    artist: '',
    album: '',
    duration: 0,
    position: 0,
    playing: false,
    hasMedia: false,
    userActivated: false,
    queue: []
  };
  function applyTrack(mid) {
    const t = byMid.get(mid);
    state.mid = t ? t.mid : '';
    state.title = t ? t.title : '';
    state.artist = t ? t.singer.map((s) => s.name).join(' / ') : '';
    state.album = t ? t.album.name : '';
    state.duration = t ? t.interval : 0;
    state.position = 0;
  }
  function mmss(v) {
    const n = Math.max(0, Math.floor(v));
    return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  }
  function snapshot() {
    if (state.playing) state.position += 0.5;
    const media = state.hasMedia ? [{
      currentTime: state.position,
      duration: state.duration,
      paused: !state.playing,
      ended: false,
      muted: false,
      errorCode: null,
      readyState: 4
    }] : [];
    return {
      pageReady: state.pageReady,
      wrongPage: false,
      originOk: true,
      pathOk: true,
      documentId: state.docId,
      singleTrackMode: false,
      mid: state.mid,
      title: state.title,
      artist: state.artist,
      album: state.album,
      clockText: state.duration ? `${mmss(state.position)} / ${mmss(state.duration)}` : null,
      clockPosition: state.position,
      clockDuration: state.duration,
      flags: {},
      media,
      controls: { play: true, playText: state.playing ? '暂停' : '播放', next: true, prev: true, modeText: '列表循环' },
      focused: false,
      visibility: 'visible',
      userActivated: state.userActivated,
      transientActive: false
    };
  }
  return {
    state,
    calls,
    navigateCalls: [],
    playActionCalls: 0,
    storageSyncCalls: 0,
    async navigate(url) {
      this.navigateCalls.push(url);
      state.pageReady = true;
      state.docId = `doc-${this.navigateCalls.length}`;
      applyTrack('');
      return { ok: true };
    },
    async evaluate(expression, evalOptions = {}) {
      calls.push({ expression, options: evalOptions });
      if (!alive) throw Object.assign(new Error('连接已断开'), { code: 'browser-disconnected' });
      if (evalOptions.userGesture !== undefined) throw new Error('不得设置 userGesture');
      if (expression.includes('/* op:track-info */')) return { ok: false, code: 'track-info-unavailable' };
      if (expression.includes('/* op:stored-queue */')) return { ok: false, code: 'queue-unavailable' };
      if (expression.includes('/* op:select-queue */')) {
        this.storageSyncCalls++;
        const mids = [...expression.matchAll(/"([0-9A-Za-z]{14})"/g)]
          .map((m) => m[1])
          .filter((mid) => byMid.has(mid));
        const target = mids[mids.length - 1];
        const queue = mids.slice(0, -1).filter((mid, idx, arr) => arr.indexOf(mid) === idx);
        state.queue = queue;
        applyTrack(target);
        state.playing = false;
        state.hasMedia = true;
        return { ok: true, method: 'site-storage-sync', index: Math.max(0, queue.indexOf(target)), queueLength: queue.length };
      }
      if (expression.includes('/* op:play */')) {
        this.playActionCalls++;
        if (!state.userActivated) return { ok: false, code: 'needs-user-gesture' };
        state.hasMedia = true;
        state.playing = true;
        return { ok: true, method: 'media' };
      }
      if (expression.includes('/* op:pause */')) {
        if (!state.hasMedia || !state.playing) return { ok: false, code: 'not-playing' };
        state.playing = false;
        return { ok: true, method: 'media' };
      }
      if (expression.includes('/* op:next */') || expression.includes('/* op:prev */')) {
        const dir = expression.includes('/* op:next */') ? 1 : -1;
        const idx = state.queue.indexOf(state.mid);
        const target = state.queue[(idx + dir + state.queue.length) % state.queue.length];
        const wasPlaying = state.playing;
        applyTrack(target);
        state.playing = wasPlaying;
        return { ok: true, method: 'control' };
      }
      if (expression.includes('/* op:snapshot */')) return snapshot();
      throw new Error('unexpected expression');
    },
    info() {
      return { pid: 424242, targetId: state.targetId, browser: 'test', alive: this.isAlive() };
    },
    isAlive() { return alive; },
    async close() { alive = false; return { ok: true }; }
  };
}

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-visible-test-'));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const fakeBrowser = path.join(dir, 'msedge.exe');
  fs.writeFileSync(fakeBrowser, 'fake');
  const discoveryPath = path.join(dir, 'player.json');
  return { dir, profileDir, fakeBrowser, discoveryPath };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

test('QQ 可见播放器：公开歌单队列映射保留官网字段并按目标截取', () => {
  const built = buildQQPlayerQueue(RAW_SONGS, NEXT, { maxSongs: 1 });
  assert.ok(built);
  assert.equal(built.queue.length, 1);
  assert.equal(built.queue[0].mid, NEXT);
  assert.equal(built.queue[0].title, '上上签');
  assert.equal(built.queue[0].singer[0].name, '幸儿ECHASL');
  assert.equal(built.queue[0].album.name, '上上签');
  assert.equal(built.queue[0].playTime, '04:06');
  assert.equal(built.queue[0].action.play, 1);
  assert.equal(built.queue[0].type, 0);
  assert.equal(buildQQPlayerQueue(RAW_SONGS, 'MISSING0000000'), null);
  const single = normalizeSong({ mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], album: { name: 'Warpath' }, interval: 150 });
  assert.equal(single.playTime, '02:30');
  assert.ok(single.mid === WARPATH);
});

test('QQ 可见播放器：本地入口进程 + 客户端保持同一文档，服务重启可重新接入且不关闭窗口', async () => {
  const { dir, profileDir, fakeBrowser, discoveryPath } = makeTempEnv();
  const session = fakeSession();
  let host = null;
  try {
    host = await createVisiblePlayerHost({
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      windowsHide: true,
      sessionFactory: async () => session,
      pollMs: 2,
      settleMs: 0,
      progressSampleMs: 5,
      pauseObserveMs: 2,
      playVerifyTimeoutMs: 600,
      navigationTimeoutMs: 500,
      sameDocumentSwitchTimeoutMs: 300,
      evaluateTimeoutMs: 1000
    });
    assert.equal(host.ok, true, JSON.stringify(host));
    assert.equal(session.navigateCalls.length, 1, '入口只加载一次官网基础页面');
    const disc = readDiscoveryFile(discoveryPath);
    assert.ok(disc);
    assert.equal(disc.app, 'lan-music-remote-qq-web-player');
    assert.equal(disc.profileHash, profileFingerprint(profileDir, { platform: process.platform }));

    // 本地接口必须带令牌；响应不泄露配置路径或令牌。
    const unauth = await fetch(`http://127.0.0.1:${disc.port}/v1/caps`);
    assert.equal(unauth.status, 401);
    const rawCapsRes = await fetch(`http://127.0.0.1:${disc.port}/v1/caps`, {
      headers: { 'x-lmr-token': disc.token }
    });
    assert.equal(rawCapsRes.status, 200);
    const rawCaps = await rawCapsRes.json();
    assert.equal(rawCaps.visible, true);
    assert.equal(JSON.stringify(rawCaps).includes(profileDir), false);
    assert.equal(JSON.stringify(rawCaps).includes(disc.token), false);

    const client = createQQWebVisibleAdapter({
      enabled: true,
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      requestTimeoutMs: 3000,
      capsTimeoutMs: 1500
    });
    const caps = await client.caps();
    assert.equal(caps.visible, true);
    assert.equal(caps.ready, true);
    assert.equal(caps.playerRunning, true);
    assert.equal(JSON.stringify(caps).includes(profileDir), false);
    assert.equal(JSON.stringify(caps).includes(disc.token), false);

    const built = buildQQPlayerQueue(RAW_SONGS, WARPATH);
    const first = await client.select(WARPATH, { queue: built.queue });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.mid, WARPATH);
    assert.equal(first.title, 'Warpath');
    assert.equal(first.documentId, 'doc-1');
    assert.equal(first.documentKept, true);
    assert.equal(first.code, 'needs-user-gesture');
    assert.equal(session.navigateCalls.length, 1, '队列切换不应重载页面');
    assert.equal(session.info().targetId, 'target-visible-1');
    assert.equal(host.adapter.diagnostics().documentChanges, 0);

    // 首播前手机播放只提示手势，不代替用户点官网。
    const blocked = await client.act('play');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'needs-user-gesture');
    assert.equal(session.playActionCalls, 0);

    // 模拟用户在可见页面自然点了一次播放后的正常控制（这里只验证文档保持）。
    session.state.userActivated = true;
    session.state.hasMedia = true;
    session.state.playing = false;
    const played = await client.act('play');
    assert.ok(played.ok);
    assert.equal(played.playing, true);
    assert.equal(played.documentId, 'doc-1');
    const paused = await client.act('pause');
    assert.equal(paused.ok, true);
    assert.equal(paused.playing, false);
    assert.equal(paused.documentId, 'doc-1');

    const switched = await client.select(NEXT, { queue: built.queue });
    assert.equal(switched.ok, true, JSON.stringify(switched));
    assert.equal(switched.mid, NEXT);
    assert.equal(switched.title, '上上签');
    assert.equal(switched.documentId, 'doc-1');
    assert.equal(switched.documentKept, true);
    assert.equal(session.navigateCalls.length, 1);
    assert.equal(host.adapter.diagnostics().documentChanges, 0);
    assert.ok(session.storageSyncCalls >= 2);

    const resumed = await client.act('play');
    assert.equal(resumed.ok, true);
    assert.equal(resumed.documentId, 'doc-1');
    const next = await client.act('next');
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(next.documentId, 'doc-1');
    assert.equal(next.switched, true);
    const prev = await client.act('prev');
    assert.equal(prev.ok, true, JSON.stringify(prev));
    assert.equal(prev.documentId, 'doc-1');

    const reconnected = await client.reconnect();
    assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
    assert.equal(reconnected.documentId, 'doc-1');
    assert.equal(reconnected.sameDocument, true);
    assert.equal(reconnected.reusedSession, true);
    assert.equal(session.navigateCalls.length, 1);
    assert.equal(session.isAlive(), true);

    const closed = await client.close();
    assert.equal(closed.owned, false);
    assert.equal(session.isAlive(), true, '服务/客户端关闭不应关闭用户启动的窗口');
    const client2 = createQQWebVisibleAdapter({
      enabled: true,
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      requestTimeoutMs: 3000,
      capsTimeoutMs: 1500
    });
    const afterClose = await client2.caps();
    assert.equal(afterClose.ready, true, '服务重连后仍能发现同一播放器');

    // 服务 A 选择并随后关闭；服务 B 重连应接管同一文档和当前歌曲。
    const env = {
      QQ_WEB_ENABLED: '1',
      QQ_WEB_MODE: 'visible',
      QQ_WEB_PROFILE_DIR: profileDir,
      QQ_WEB_PLAYER_DISCOVERY: discoveryPath,
      QQ_WEB_BROWSER: fakeBrowser
    };
    const svcA = createQQWebService({
      env,
      platform: process.platform,
      adapterOptions: { executablePath: fakeBrowser, pollMs: 2, settleMs: 0, progressSampleMs: 5, pauseObserveMs: 2, playVerifyTimeoutMs: 600, navigationTimeoutMs: 500, sameDocumentSwitchTimeoutMs: 300, evaluateTimeoutMs: 1000 }
    });
    assert.equal(svcA.mode, 'visible');
    const beforeSelect = host.adapter.diagnostics();
    const svcSelected = await svcA.select(WARPATH, { queue: built.queue });
    assert.ok(svcSelected.ok);
    assert.equal(svcSelected.mid, WARPATH);
    await svcA.close();
    assert.equal(session.isAlive(), true, '服务关闭后可见播放器仍存活');

    session.state.playing = true;
    session.state.hasMedia = true;
    session.state.userActivated = true;
    const svcB = createQQWebService({
      env,
      platform: process.platform,
      adapterOptions: { executablePath: fakeBrowser, pollMs: 2, settleMs: 0, progressSampleMs: 5, pauseObserveMs: 2, playVerifyTimeoutMs: 600, navigationTimeoutMs: 500, sameDocumentSwitchTimeoutMs: 300, evaluateTimeoutMs: 1000 }
    });
    const capsB = await svcB.caps();
    assert.equal(capsB.ready, true);
    assert.equal(capsB.playerMode, 'visible');
    const stateB = await svcB.status();
    assert.equal(stateB.ok, true, JSON.stringify(stateB));
    assert.equal(stateB.mid, WARPATH);
    assert.equal(stateB.playing, true);
    assert.equal(stateB.documentId, 'doc-1');
    assert.equal(session.navigateCalls.length, 1);
    const pauseOther = await svcB.pauseIfPlaying();
    assert.equal(pauseOther.ok, true);
    assert.equal(pauseOther.wasPlaying, true);
    assert.equal(session.state.playing, false);
    assert.equal(session.navigateCalls.length, 1);
    await svcB.close();
    assert.equal(session.isAlive(), true);
    assert.ok(host.adapter.diagnostics().documentChanges >= 0);
    assert.equal(host.adapter.diagnostics().targetId, 'target-visible-1');
  } finally {
    if (host && host.ok) await host.close();
    cleanup(dir);
  }
});

test('QQ 可见播放器：入口源码不含输入模拟、置前或绕过自动播放限制', () => {
  const files = [
    'server/platform/qq-web-visible.js',
    'server/platform/qq-web-queue.js'
  ];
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
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const re of forbidden) {
      assert.equal(re.test(text), false, `${file} 不得包含禁止模式 ${re}`);
    }
  }
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'start-qq-web-player.cmd')), false, '临时启动脚本不应保留');
});

test('QQ 可见播放器：未启动、配置不匹配时如实失败，不启动浏览器也不回落', async () => {
  const { dir, profileDir, fakeBrowser, discoveryPath } = makeTempEnv();
  try {
    const env = {
      QQ_WEB_ENABLED: '1',
      QQ_WEB_MODE: 'visible',
      QQ_WEB_PROFILE_DIR: profileDir,
      QQ_WEB_PLAYER_DISCOVERY: discoveryPath,
      QQ_WEB_BROWSER: fakeBrowser
    };
    const svc = createQQWebService({
      env,
      platform: process.platform,
      adapterOptions: { executablePath: fakeBrowser }
    });
    assert.equal(svc.mode, 'visible');
    const caps = await svc.caps();
    assert.equal(caps.defaultEnabled, false);
    assert.equal(caps.ready, false);
    assert.equal(caps.code, 'player-not-running');
    assert.equal(caps.playerRunning, false);
    const status = await svc.status();
    assert.equal(status.ok, false);
    assert.equal(status.code, 'player-not-running');
    assert.match(status.error, /启动专用有界面/);
    const select = await svc.select(WARPATH);
    assert.equal(select.ok, false);
    assert.equal(select.code, 'player-not-running');
    const pre = await svc.preflight();
    assert.equal(pre.ok, false);
    assert.equal(pre.code, 'player-not-running');
    const pause = await svc.pauseIfPlaying();
    assert.equal(pause.ok, true);
    assert.equal(pause.wasPlaying, false);

    // 发现文件指向另一个配置指纹时必须拒绝连接。
    const foreign = {
      app: 'lan-music-remote-qq-web-player',
      version: 1,
      pid: process.pid,
      port: 65530,
      token: 'a'.repeat(64),
      profileHash: 'b'.repeat(64),
      startedAt: Date.now()
    };
    fs.writeFileSync(discoveryPath, JSON.stringify(foreign));
    const client = createQQWebVisibleAdapter({
      enabled: true,
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env
    });
    const mismatch = await client.caps();
    assert.equal(mismatch.playerRunning, false);
    assert.equal(mismatch.code, 'player-profile-mismatch');

    // 默认仍未启用：显式模式也必须配合 QQ_WEB_ENABLED。
    assert.equal(createQQWebService({ env: { QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: profileDir } }), null);
    const disabled = createQQWebVisibleAdapter({ enabled: false, profileDir, executablePath: fakeBrowser, discoveryPath });
    assert.equal((await disabled.caps()).enabled, false);
    assert.equal((await disabled.select(WARPATH)).code, 'disabled');
  } finally {
    cleanup(dir);
  }
});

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

function queueFixtureHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>QQ音乐队列模拟页面</title></head>
<body>
<div class="mod_song_info"><div class="song_info__info">
  <div class="song_info__name"></div>
  <div class="song_info__singer">歌手：</div>
  <div class="song_info__album">专辑：</div>
</div></div>
<div class="player__ft">
  <a class="btn_big_prev">上一首</a>
  <a class="btn_big_play">播放</a>
  <a class="btn_big_next">下一首</a>
  <span id="clock">00:00 / 00:00</span>
</div>
<script>
(function () {
  window.__docMarker = 'doc-marker-' + Math.random().toString(36).slice(2);
  var TRACKS = {
    '${WARPATH}': { title: 'Warpath', artist: 'MIKS', album: 'Warpath', dur: 150 },
    '${NEXT}': { title: '上上签', artist: '幸儿ECHASL', album: '上上签', dur: 246 }
  };
  window.fetch = function (url) {
    if (String(url || '').indexOf('u.y.qq.com/cgi-bin/musicu.fcg') >= 0) {
      return Promise.resolve({ ok: false, status: 503, json: function () { return Promise.resolve({}); } });
    }
    return Promise.reject(new Error('unexpected local fixture fetch'));
  };
  function render(mid) {
    var t = TRACKS[mid];
    if (!t) return;
    document.querySelector('.song_info__name').innerHTML = '<a id="songLink" href="/n/ryqq_v2/songDetail/' + mid + '">' + t.title + '</a>';
    document.querySelector('.song_info__singer').textContent = '歌手：' + t.artist;
    document.querySelector('.song_info__album').textContent = '专辑：' + t.album;
    document.getElementById('clock').textContent = '00:00 / ' + String(Math.floor(t.dur / 60)).padStart(2, '0') + ':' + String(t.dur % 60).padStart(2, '0');
  }
  window.addEventListener('storage', function (e) {
    if (e.key !== 'playSongData' || !e.newValue) return;
    try {
      var wrapped = JSON.parse(e.newValue);
      var payload = wrapped && wrapped.value;
      if (!payload || !Array.isArray(payload.songList)) return;
      var song = payload.songList[payload.index];
      if (song && song.mid) {
        render(song.mid);
        window.__lastQueueSwitch = { mid: song.mid, count: payload.songList.length, marker: window.__docMarker };
      }
    } catch (err) {}
  });
  window.__renderPlaceholder = function () { render('${WARPATH}'); };
  // 本地模拟页面的测试钩子：代表用户在可见官网窗口完成一次真实首次播放手势（不是输入模拟）。
  window.__simulateNaturalActivation = function () {
    try {
      Object.defineProperty(navigator, 'userActivation', {
        configurable: true,
        value: { hasBeenActive: true, isActive: false }
      });
      window.__lastQueueSwitch = window.__lastQueueSwitch || { mid: '${WARPATH}', count: 2, marker: window.__docMarker };
    } catch (err) {}
  };
})();
</script>
</body></html>`;
}

test('QQ 可见播放器（本地模拟页面 + 真实无头浏览器）：队列切换保留同一文档，重连不刷新', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const http = require('node:http');
  const { createBrowserSession } = require('../server/platform/qq-web-cdp');
  const { createQQWebAdapter } = require('../server/platform/qq-web');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(queueFixtureHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { dir, profileDir } = makeTempEnv();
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
      trackSwitchTimeoutMs: 1500,
      evaluateTimeoutMs: 4000,
      sessionFactory: async () => session
    });
    const started = await adapter.start();
    assert.equal(started.ok, true, JSON.stringify(started));
    const built = buildQQPlayerQueue(RAW_SONGS, WARPATH);
    assert.ok(built);
    const first = await adapter.select(WARPATH, { queue: built.queue });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.mid, WARPATH);
    assert.equal(first.documentId, first.documentId && typeof first.documentId === 'string' ? first.documentId : '');
    assert.ok(first.documentId);
    assert.equal(first.documentKept, true);
    assert.equal(first.code, 'needs-user-gesture');
    const doc1 = first.documentId;
    const targetId = adapter.diagnostics().targetId;
    const marker1 = await session.evaluate('window.__docMarker');
    const lastSwitch1 = await session.evaluate('window.__lastQueueSwitch');
    assert.equal(lastSwitch1.mid, WARPATH);
    assert.equal(lastSwitch1.count, 2);
    assert.equal(lastSwitch1.marker, marker1);

    const s1 = await adapter.status();
    assert.equal(s1.documentId, doc1);
    assert.equal(s1.mid, WARPATH);

    // 旧当前曲 WARPATH 存在且尚未首播激活：再点选 NEXT 不得改写队列冒充已选中。
    const secondBlocked = await adapter.select(NEXT, { queue: built.queue });
    assert.equal(secondBlocked.ok, false, JSON.stringify(secondBlocked));
    assert.equal(secondBlocked.selected, false);
    assert.equal(secondBlocked.code, 'needs-user-gesture');
    assert.equal(secondBlocked.mid, WARPATH);
    assert.equal(secondBlocked.documentId, doc1);
    assert.match(secondBlocked.error, /首次播放尚未激活/);
    assert.equal(await session.evaluate('window.__lastQueueSwitch.mid'), WARPATH);
    // 测试准备：模拟官网窗口已完成首次播放手势（自然首播，不是产品模拟输入）。
    await session.evaluate('window.__simulateNaturalActivation()');
    const activatedStatus = await adapter.status();
    assert.equal(activatedStatus.userActivated, true);
    const second = await adapter.select(NEXT, { queue: built.queue });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.mid, NEXT);
    assert.equal(second.title, '上上签');
    assert.equal(second.documentId, doc1, '切歌必须保留同一文档');
    assert.equal(second.documentKept, true);
    assert.equal(adapter.diagnostics().targetId, targetId);
    assert.equal(adapter.diagnostics().documentChanges, 0);
    const marker2 = await session.evaluate('window.__docMarker');
    assert.equal(marker2, marker1, '文档内标记必须保持不变（未刷新）');
    const lastSwitch2 = await session.evaluate('window.__lastQueueSwitch');
    assert.equal(lastSwitch2.mid, NEXT);
    assert.equal(lastSwitch2.marker, marker1);

    const again = await adapter.status();
    assert.equal(again.documentId, doc1);
    assert.equal(again.mid, NEXT);
    const reconnected = await adapter.reconnect();
    assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
    assert.equal(reconnected.documentId, doc1);
    assert.equal(reconnected.sameDocument, true);
    assert.equal(reconnected.reusedSession, true);
    const marker3 = await session.evaluate('window.__docMarker');
    assert.equal(marker3, marker1);
    assert.equal(adapter.diagnostics().documentChanges, 0);
    assert.equal(adapter.diagnostics().targetId, targetId);
  } finally {
    try { if (adapter) await adapter.close(); } catch {}
    try { if (session && session.isAlive()) await session.close(); } catch {}
    server.close();
    cleanup(dir);
  }
});

test('QQ 可见播放器：登录引导、首次播放/过期提示、进度/模式/队列/个人歌单与同文档保持（模拟会话）', async () => {
  const { dir, profileDir, fakeBrowser, discoveryPath } = makeTempEnv();
  const session = createFakeVisibleSession({ loggedIn: false, userActivated: false });
  const logLines = [];
  let host = null;
  try {
    host = await createVisiblePlayerHost({
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      windowsHide: true,
      sessionFactory: async () => session,
      log: (line) => logLines.push(line),
      guidanceMonitor: true,
      guidanceIntervalMs: 300,
      pollMs: 2,
      settleMs: 0,
      progressSampleMs: 5,
      pauseObserveMs: 2,
      playVerifyTimeoutMs: 500,
      navigationTimeoutMs: 500,
      sameDocumentSwitchTimeoutMs: 300,
      evaluateTimeoutMs: 1000
    });
    assert.equal(host.ok, true, JSON.stringify(host));
    assert.equal(session.navigateCalls.length, 1);
    assert.equal(host.logLines.some((l) => /需要登录/.test(l) && /专用 Edge 窗口/.test(l)), true, JSON.stringify(host.logLines));
    assert.equal(host.logLines.some((l) => /扫码/.test(l)), true);

    const client = createQQWebVisibleAdapter({
      enabled: true,
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      requestTimeoutMs: 3000,
      capsTimeoutMs: 1500
    });
    const capsOut = await client.caps();
    assert.equal(capsOut.ready, true);
    assert.equal(capsOut.login, 'logged-out');
    const outStatus = await client.status();
    assert.equal(outStatus.ok, false);
    assert.equal(outStatus.loggedIn, false);
    assert.equal(outStatus.loginRequired, true);
    assert.equal(outStatus.code, 'login-required');
    const outMine = await client.accountPlaylists();
    assert.equal(outMine.ok, false);
    assert.equal(outMine.code, 'login-required');
    const outQueue = await client.queue();
    assert.equal(outQueue.ok, false);
    assert.equal(outQueue.code, 'login-required');
    const outMode = await client.act('mode');
    assert.equal(outMode.ok, false);
    assert.equal(outMode.code, 'login-required');

    // 模拟用户在官网自然登录：监控只在状态变化时打印引导；不刷新文档、不要求重启。
    session.simulateLogin(true);
    const waitForLog = async (re, timeout = 2500) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (logLines.some((l) => re.test(l))) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`未出现日志 ${re}：${JSON.stringify(logLines)}`);
    };
    await waitForLog(/已检测到 QQ 音乐登录/);
    await waitForLog(/【首次播放】/);
    const stLogged = await client.status();
    assert.equal(stLogged.ok, true, JSON.stringify(stLogged));
    assert.equal(stLogged.loggedIn, true);
    assert.equal(stLogged.firstPlayRequired, true);
    assert.equal(stLogged.code, 'no-track');
    assert.equal((await client.caps()).login, 'logged-in');

    // 模式在未选歌时也可切换并读回。
    const mode1 = await client.act('mode');
    assert.equal(mode1.ok, true, JSON.stringify(mode1));
    assert.equal(mode1.playMode, 1);
    assert.equal(mode1.playModeText, '单曲循环');
    assert.equal(mode1.code, null);
    session.setModeStuck(true);
    const modeStuck = await client.act('mode');
    assert.equal(modeStuck.ok, false);
    assert.equal(modeStuck.code, 'mode-not-changed');
    session.setModeStuck(false);

    const built = buildQQPlayerQueue(RAW_SONGS, WARPATH);
    const selected = await client.select(WARPATH, { queue: built.queue });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.code, 'needs-user-gesture');
    const docId = selected.documentId;
    assert.ok(docId);
    assert.equal(selected.documentKept, true);

    // 进度拖动：读回一致；失败不报成功。
    const seeked = await client.seek(40);
    assert.equal(seeked.ok, true, JSON.stringify(seeked));
    assert.equal(seeked.verified, true);
    assert.equal(Math.round(seeked.position), 40);
    assert.equal(seeked.documentId, docId);
    assert.equal(seeked.code, null);
    session.setSeekStuck(true);
    const seekStuck = await client.seek(60);
    assert.equal(seekStuck.ok, false);
    assert.equal(seekStuck.code, 'seek-not-verified');
    session.setSeekStuck(false);

    // 队列读取与队列点播：首播前不谎报成功；自然首播后成功并保持同一文档。
    const q = await client.queue();
    assert.equal(q.ok, true, JSON.stringify(q));
    assert.equal(q.total, 2);
    assert.equal(q.list[0].mid, WARPATH);
    assert.equal(q.list.every((item) => /^[0-9A-Za-z]{14}$/.test(item.mid)), true);
    const queueBlocked = await client.queuePlay(1);
    assert.equal(queueBlocked.ok, false);
    assert.equal(queueBlocked.code, 'needs-user-gesture');
    assert.equal(queueBlocked.selected, false);
    assert.equal(queueBlocked.mid, WARPATH);
    assert.equal(queueBlocked.documentId, docId);
    assert.match(queueBlocked.error, /首次播放尚未激活/);
    session.simulateNaturalStart();
    const statusStarted = await client.status();
    assert.equal(statusStarted.playing, true);
    assert.equal(statusStarted.firstPlayRequired, false);
    assert.equal(statusStarted.documentId, docId);
    const queuePlayed = await client.queuePlay(0);
    assert.equal(queuePlayed.ok, true, JSON.stringify(queuePlayed));
    assert.equal(queuePlayed.playing, true);
    assert.equal(queuePlayed.verified, true);
    assert.equal(queuePlayed.selected, true);
    assert.equal(queuePlayed.mid, WARPATH);
    assert.equal(queuePlayed.documentId, docId);

    // 个人歌单列表与详情：接口可用；账号数据仍由同一专用配置正常访问。
    const mine = await client.accountPlaylists();
    assert.equal(mine.ok, true, JSON.stringify(mine));
    assert.equal(mine.created.length, 2);
    assert.equal(mine.subscribed.length, 1);
    const pl = await client.accountPlaylist(mine.created[0].id);
    assert.equal(pl.ok, true, JSON.stringify(pl));
    assert.equal(pl.playlist.count, 2);
    assert.equal(Array.isArray(pl.rawSongs), true);
    assert.equal(pl.playlist.songs.every((song) => /^[0-9A-Za-z]{14}$/.test(song.mid)), true);

    // 会话失效：只给出准确的“需要重新登录”引导，不重复刷屏，不刷新文档/窗口。
    session.simulateExpireLogin();
    await waitForLog(/需要重新登录/);
    await new Promise((r) => setTimeout(r, 400));
    const expired = await client.status();
    assert.equal(expired.ok, false);
    assert.equal(expired.loggedIn, false);
    assert.equal(expired.loginRequired, true);
    assert.equal(expired.code, 'login-required');
    assert.equal(session.isAlive(), true);
    assert.equal(session.navigateCalls.length, 1);
    assert.equal(host.diagnostics().documentChanges, 0);
    const expiredLogs = host.logLines.filter((l) => /需要重新登录/.test(l));
    assert.equal(expiredLogs.length, 1, JSON.stringify(host.logLines));
    assert.match(expiredLogs[0], /登录已失效/);
    assert.equal(host.logLines.some((l) => /已检测到 QQ 音乐登录/.test(l) && /失效/.test(l)), false);
    const loginLogs = host.logLines.filter((l) => /需要登录|需要重新登录/.test(l));
    assert.equal(loginLogs.length >= 2, true);
    assert.match(loginLogs[loginLogs.length - 1], /需要重新登录/);
  } finally {
    if (host && host.ok) await host.close();
    cleanup(dir);
  }
});

test('QQ 可见播放器：同一专用配置重启沿用登录态与配置，不重复要求登录', async () => {
  const { dir, profileDir, fakeBrowser, discoveryPath } = makeTempEnv();
  fs.writeFileSync(path.join(profileDir, 'profile-marker'), 'kept');
  const logs1 = [];
  const session1 = createFakeVisibleSession({ loggedIn: true, userActivated: false });
  let host1 = null;
  let host2 = null;
  try {
    host1 = await createVisiblePlayerHost({
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      windowsHide: true,
      sessionFactory: async () => session1,
      log: (line) => logs1.push(line),
      guidanceMonitor: false,
      pollMs: 2,
      settleMs: 0,
      progressSampleMs: 5,
      pauseObserveMs: 2,
      playVerifyTimeoutMs: 500,
      navigationTimeoutMs: 500,
      sameDocumentSwitchTimeoutMs: 300,
      evaluateTimeoutMs: 1000
    });
    assert.equal(host1.ok, true, JSON.stringify(host1));
    assert.equal(logs1.some((l) => /已登录/.test(l)), true, JSON.stringify(logs1));
    assert.equal(logs1.some((l) => /下次启动会继续沿用/.test(l)), true);
    assert.equal(logs1.some((l) => /需要登录|需要重新登录/.test(l)), false);
    const st1 = await host1.adapter.status();
    assert.equal(st1.loggedIn, true);
    assert.equal(st1.loginRequired, false);
    const discPath = host1.discoveryPath;
    await host1.close();
    host1 = null;
    assert.equal(fs.existsSync(discPath), false);
    assert.equal(fs.existsSync(path.join(profileDir, 'profile-marker')), true, '关闭不得删除专用配置');

    // 模拟同一专用配置再次启动浏览器：新会话直接为已登录，入口不要求重登。
    const logs2 = [];
    const session2 = createFakeVisibleSession({ loggedIn: true, userActivated: true });
    host2 = await createVisiblePlayerHost({
      profileDir,
      executablePath: fakeBrowser,
      discoveryPath,
      platform: process.platform,
      env: process.env,
      windowsHide: true,
      sessionFactory: async () => session2,
      log: (line) => logs2.push(line),
      guidanceMonitor: false,
      pollMs: 2,
      settleMs: 0,
      progressSampleMs: 5,
      pauseObserveMs: 2,
      playVerifyTimeoutMs: 500,
      navigationTimeoutMs: 500,
      sameDocumentSwitchTimeoutMs: 300,
      evaluateTimeoutMs: 1000
    });
    assert.equal(host2.ok, true, JSON.stringify(host2));
    assert.equal(logs2.some((l) => /已登录/.test(l)), true, JSON.stringify(logs2));
    assert.equal(logs2.some((l) => /需要登录|需要重新登录/.test(l)), false);
    assert.equal(logs2.some((l) => /【首次播放】/.test(l)), false, '已自然操作过的会话不再提示首播');
    const st2 = await host2.adapter.status();
    assert.equal(st2.loggedIn, true);
    assert.equal(st2.firstPlayRequired, false);
    assert.equal(session2.navigateCalls.length, 1);
    assert.equal(session2.navigateCalls[0].endsWith('/n/ryqq_v2/player'), true);
    assert.equal(fs.existsSync(path.join(profileDir, 'profile-marker')), true);
  } finally {
    if (host1 && host1.ok) await host1.close();
    if (host2 && host2.ok) await host2.close();
    cleanup(dir);
  }
});
