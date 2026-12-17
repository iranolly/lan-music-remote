'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createBridgeServer } = require('../alger-bridge/main-server');
const { createRendererHandlers } = require('../alger-bridge/renderer-handlers');
const sanitize = require('../alger-bridge/sanitize');
const { writeBridgeDiscovery } = require('../alger-bridge/discovery');
const { createAlgerClient } = require('../server/platform/alger');
const createWin32 = require('../server/platform/win32');
const { createServer } = require('../server/index');

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findEdgeBinary() {
  for (const p of EDGE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createMockUiContext() {
  let currentPos = 12;
  let isPlayingNow = true;
  let failNextPlayback = false;
  let windowReady = true;
  let loggedInState = { isLoggedIn: true, loginType: 'qr', hasToken: true, user: { userId: 7, nickname: 'AlgerUser' } };

  const track1 = {
    id: 101,
    name: 'Track One',
    ar: [{ name: 'Artist One' }],
    al: { name: 'Album One', picUrl: 'https://p1.music.126.net/one.jpg' },
    dt: 200000,
    playMusicUrl: 'local:///C:/Users/secret/one.mp3',
    filePath: 'C:\\Users\\secret\\one.mp3',
    token: 'SECRET_TRACK_TOKEN',
    cookie: 'MUSIC_U=secret',
    lyric: { lrcArray: ['line'] }
  };
  const track2 = {
    id: 202,
    name: 'Track Two',
    ar: [{ name: 'Artist Two' }],
    al: { name: 'Album Two', picUrl: 'https://p1.music.126.net/two.jpg' },
    dt: 180000
  };
  const track3 = {
    id: 303,
    name: 'Track Three',
    ar: [{ name: 'Artist Three' }],
    al: { name: 'Album Three', picUrl: 'https://p1.music.126.net/three.jpg' },
    dt: 240000
  };

  const playerCore = {
    play: true,
    isPlay: true,
    playMusic: track1,
    volume: 0.75,
    userPlayIntent: true,
    setIsPlay(v) {
      this.play = v;
      this.isPlay = v;
    },
    setPlayMusic(v) {
      if (typeof v === 'boolean') this.setIsPlay(v);
    },
    handlePause: async () => {
      playerCore.setIsPlay(false);
      isPlayingNow = false;
    },
    getVolume: () => playerCore.volume,
    increaseVolume: (s) => (playerCore.volume = Math.min(1, Math.round((playerCore.volume + s) * 100) / 100)),
    decreaseVolume: (s) => (playerCore.volume = Math.max(0, Math.round((playerCore.volume - s) * 100) / 100)),
    checkPlaybackState: () => {}
  };

  const mockSound = {
    playing: () => isPlayingNow,
    seek: (t) => {
      if (typeof t === 'number') currentPos = t;
      return currentPos;
    },
    duration: () => Math.round((playerCore.playMusic?.dt || 200000) / 1000),
    play: () => {
      isPlayingNow = true;
    },
    pause: () => {
      isPlayingNow = false;
    }
  };

  const mockAudioService = {
    getCurrentSound: () => mockSound,
    isLoading: () => false,
    seek: (t) => {
      currentPos = t;
    }
  };

  const playlistStore = {
    playList: [track1, track2],
    playListIndex: 0,
    playMode: 0,
    setPlayList(list) {
      this.playList = [...list];
      this.playListIndex = 0;
    },
    setPlay: async (song) => {
      if (failNextPlayback) {
        failNextPlayback = false;
        return false;
      }
      const idx = playlistStore.playList.findIndex((s) => String(s.id) === String(song.id));
      if (idx !== -1) playlistStore.playListIndex = idx;
      playerCore.playMusic = song;
      playerCore.setIsPlay(true);
      isPlayingNow = true;
      currentPos = 0;
      return true;
    },
    nextPlay: async () => {
      playlistStore.playListIndex = (playlistStore.playListIndex + 1) % playlistStore.playList.length;
      playerCore.playMusic = playlistStore.playList[playlistStore.playListIndex];
    },
    prevPlay: async () => {
      playlistStore.playListIndex =
        (playlistStore.playListIndex - 1 + playlistStore.playList.length) % playlistStore.playList.length;
      playerCore.playMusic = playlistStore.playList[playlistStore.playListIndex];
    },
    togglePlayMode: async () => {
      playlistStore.playMode = (playlistStore.playMode + 1) % 4;
    },
    addToNextPlay: (song) => {
      playlistStore.playList.splice(playlistStore.playListIndex + 1, 0, song);
    },
    removeFromPlayList: (id) => {
      playlistStore.playList = playlistStore.playList.filter((s) => String(s.id) !== String(id));
      if (playlistStore.playListIndex >= playlistStore.playList.length) {
        playlistStore.playListIndex = Math.max(0, playlistStore.playList.length - 1);
      }
    }
  };

  const favSet = new Set();
  const favoriteStore = {
    isFavorite: (id) => favSet.has(id),
    addToFavorite: async (id) => favSet.add(id),
    removeFromFavorite: async (id) => favSet.delete(id)
  };
  const userStore = {
    get user() {
      return loggedInState.user;
    },
    get loginType() {
      return loggedInState.loginType;
    },
    playList: []
  };

  const privatePlaylists = {
    8801: {
      id: 8801,
      name: '我的私密歌单',
      coverImgUrl: '',
      trackCount: 2,
      creator: { nickname: 'AlgerUser' },
      trackIds: [{ id: 101 }, { id: 303 }],
      tracks: [track1, track3]
    }
  };

  const callStats = { seekCalls: [], playCalls: [], queueCalls: [], playlistImport: 0 };

  const requestMock = Object.assign(
    async (cfg) => {
      if (cfg.url === '/playlist/import/task/status') {
        return {
          data: {
            code: 200,
            data: { tasks: [{ status: 'COMPLETE', succCount: 2, msg: '' }] }
          }
        };
      }
      return { data: { code: 404 } };
    },
    {
      get: async (url, opts) => {
        if (url === '/playlist/detail') {
          const id = opts && opts.params && opts.params.id;
          const pl = privatePlaylists[String(id)];
          if (!pl) return { data: { code: 404 } };
          return { data: { code: 200, playlist: pl } };
        }
        return { data: { code: 404 } };
      },
      post: async (url) => {
        if (url === '/playlist/import/name/task/create') {
          callStats.playlistImport += 1;
          return { data: { code: 200, data: { taskId: 'imp_ui_1' } } };
        }
        return { data: { code: 500 } };
      }
    }
  );

  const handlers = createRendererHandlers({
    getStores: () => ({ playerCore, playlistStore, userStore, favoriteStore }),
    audioService: mockAudioService,
    checkLoginStatus: () => loggedInState,
    hasPermission: () => loggedInState.isLoggedIn && loggedInState.loginType !== 'uid',
    getUserPlaylist: async () => ({
      data: {
        playlist: [
          { id: 8800, name: '我喜欢的音乐', specialType: 5, trackCount: 15, creator: { userId: 7 } },
          { id: 8801, name: '我的私密歌单', trackCount: 2, creator: { userId: 7 } },
          { id: 8802, name: '收藏精选', trackCount: 1, subscribed: true, creator: { userId: 99 } }
        ]
      }
    }),
    getMusicDetail: async () => ({ data: { songs: [] } }),
    getSearch: async ({ keywords }) => {
      if (keywords.includes('晴天')) {
        return { data: { result: { songs: [{ id: 5001, name: '晴天', ar: [{ name: '周杰伦' }], al: { name: '叶惠美' }, dt: 269000 }] } } };
      }
      if (keywords.includes('七里香')) {
        return { data: { result: { songs: [{ id: 5002, name: '七里香', ar: [{ name: '周杰伦' }], al: { name: '七里香' }, dt: 299000 }] } } };
      }
      return { data: { result: { songs: [] } } };
    },
    request: requestMock,
    sanitize,
    storage: null
  });

  const actionMap = {
    health: () => handlers.health(),
    state: () => handlers.state(),
    act: (p) => handlers.act(p),
    seek: (p) => {
      callStats.seekCalls.push(p.position);
      return handlers.seek(p);
    },
    queue: (p) => handlers.queue(p),
    queuePlay: (p) => {
      callStats.queueCalls.push({ action: 'play', ...p });
      return handlers.queuePlay(p);
    },
    queueAddNext: (p) => {
      callStats.queueCalls.push({ action: 'add-next', track: p.track });
      return handlers.queueAddNext(p);
    },
    queueRemove: (p) => {
      callStats.queueCalls.push({ action: 'remove', ...p });
      return handlers.queueRemove(p);
    },
    userPlaylists: () => handlers.userPlaylists(),
    playlistDetail: (p) => handlers.playlistDetail(p),
    playlistPlay: (p) => {
      callStats.playCalls.push({ platform: 'ne', ...p });
      return handlers.playlistPlay(p);
    },
    tracksPlay: (p) => {
      callStats.playCalls.push({ platform: 'qq', count: p.tracks.length, index: p.index });
      return handlers.tracksPlay(p);
    },
    playlistImport: (p) => handlers.playlistImport(p),
    playlistImportStatus: (p) => handlers.playlistImportStatus(p)
  };

  return {
    callStats,
    failPlaybackOnce: () => { failNextPlayback = true; },
    setLoggedInState: (next) => {
      loggedInState = next;
    },
    isWindowReady: () => windowReady,
    callRenderer: async (action, payload) => {
      const fn = actionMap[action];
      if (!fn) return { ok: false, status: 404, code: 'not-found', error: 'unknown action' };
      return fn(payload);
    }
  };
}

function createMockUpstreamFetchJson() {
  return async (url) => {
    if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
      return {
        code: 0,
        req_1: {
          code: 0,
          data: {
            dirinfo: { id: 7011264342, dir_show: 1, title: 'QQ 公开精选', songnum: 3, host_nick: 'QCreator' },
            songlist: [
              { name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美' }, interval: 269 },
              { name: '七里香', singer: [{ name: '周杰伦' }], album: { name: '七里香' }, interval: 299 },
              { name: 'UnmatchedOnly', singer: [{ name: 'Nobody' }], album: { name: 'X' }, interval: 180 }
            ]
          }
        }
      };
    }
    if (url.includes('client_music_search_songlist')) {
      return {
        data: {
          list: [
            { dissid: '7011264342', dissname: 'QQ 公开精选', song_count: 3, listennum: 5000, creator: { name: 'QCreator' }, imgurl: '' }
          ]
        }
      };
    }
    if (url.includes('fcg_get_diss_by_tag.fcg')) {
      return { data: { list: [] } };
    }
    return null;
  };
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(e.message || 'CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const fn of handlers) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    const arr = this.listeners.get(method) || [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

async function launchEdgeCdp(url) {
  const edgeBin = findEdgeBinary();
  if (!edgeBin) return null;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-edge-e2e-'));
  const proc = spawn(
    edgeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for Edge DevTools port')), 10000);
    proc.stderr.on('data', (chunk) => {
      const m = chunk.toString().match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Edge exited early with code ${code}`));
    });
  });

  const cdp = new CdpSession(browserWsUrl);
  await cdp.connect();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const consoleErrors = [];
  const pageErrors = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p && p.type === 'error') {
      consoleErrors.push(JSON.stringify(p.args || p));
    }
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(JSON.stringify(p.exceptionDetails || p));
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    sessionId
  );

  const loadPromise = new Promise((resolve) => {
    const handler = () => resolve();
    const list = cdp.listeners.get('Page.loadEventFired') || [];
    list.push(handler);
    cdp.listeners.set('Page.loadEventFired', list);
  });
  await cdp.send('Page.navigate', { url }, sessionId);
  await loadPromise;

  const evalJs = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res && res.exceptionDetails) {
      throw new Error(`Page eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res && res.result ? res.result.value : undefined;
  };

  const waitFor = async (predicateExpr, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await evalJs(`Boolean((() => { return ${predicateExpr}; })())`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for condition: ${predicateExpr}`);
  };

  const close = async () => {
    cdp.close();
    if (!proc.killed) proc.kill();
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  return { evalJs, waitFor, consoleErrors, pageErrors, close };
}

test('无头 Edge 移动端 E2E：桥接无响应时显示明确提示并在恢复后自动回到在线', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-ui-unresponsive-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const sockets = new Set();
  const blackhole = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  const ctx = createMockUiContext();
  let bridge = null;
  let appServer = null;
  let browser = null;
  const fakeSysRun = async (cmd, args) => {
    if (/powershell\.exe$/i.test(cmd)) {
      const filter = args[args.length - 1];
      if (filter === 'Tencent.QQMusic') {
        return {
          stdout: JSON.stringify({ ok: true, status: 'Paused', title: 'QQ Song', artist: 'QQ Singer', position: 10, duration: 100, seekable: true, actionOk: true }),
          stderr: ''
        };
      }
      return { stdout: JSON.stringify({ ok: false, status: 'None', title: '', artist: '' }), stderr: '' };
    }
    if (args[0] === 'windows') return { stdout: '[]', stderr: '' };
    if (args[0] === 'audio') return { stdout: '[]', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  try {
    const blackholePort = await new Promise((resolve) => {
      blackhole.listen(0, '127.0.0.1', () => resolve(blackhole.address().port));
    });
    writeBridgeDiscovery(discoveryPath, {
      pid: process.pid,
      port: blackholePort,
      secret: 'b'.repeat(48),
      version: '1.0.0',
      startedAt: '2026-12-15T00:00:00.000Z'
    });
    const alger = createAlgerClient({
      discoveryPath,
      timeoutMs: 800,
      healthTimeoutMs: 250,
      unresponsiveCooldownMs: 1500
    });
    const platform = createWin32({
      root: path.resolve(__dirname, '..'),
      serial: (fn) => fn(),
      run: fakeSysRun,
      alger
    });
    appServer = createServer({ root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '246810', platform, bridgedStateTtlMs: 300 });
    const { port } = await appServer.start();
    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);

    // 通过受支持配对流程连接，随后应看到明确的桥接无响应提示
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('badge').textContent === '桥接无响应'", 8000);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), 'Alger 桥接无响应');
    assert.equal(await browser.evalJs("document.getElementById('artist').textContent"), '请正常退出并重新打开 Alger');
    assert.equal(await browser.evalJs("document.getElementById('seek').disabled"), true);
    assert.equal(await browser.evalJs("document.getElementById('mode').disabled"), true);
    await browser.waitFor("document.getElementById('toast').textContent.includes('Alger 桥接无响应')");
    assert.equal(await browser.evalJs("document.getElementById('conn').getAttribute('aria-label')"), '未连接');

    // 桥接以新 discovery 恢复后，页面轮询应自动恢复，无需重新配对或刷新
    bridge = createBridgeServer({
      port: 0,
      algerVersion: '5.1.0',
      discoveryPath,
      isWindowReady: ctx.isWindowReady,
      callRenderer: ctx.callRenderer
    });
    await bridge.start();
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.getElementById('song').textContent === 'Track One' && document.getElementById('badge').textContent.includes('播放中')", 8000);
    assert.equal(await browser.evalJs("document.getElementById('conn').getAttribute('aria-label')"), '已连接');
    assert.equal(await browser.evalJs("document.getElementById('seek').disabled"), false);
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    if (appServer) await appServer.close();
    if (bridge) await bridge.close().catch(() => {});
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('前端静态资源约束检查：无 <audio>/<video> 标签、无硬编码敏感路径或凭据', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

  assert.equal(/<audio|<video/i.test(html), false, 'public/index.html must not contain audio/video tags');
  assert.equal(/createElement\s*\(\s*['"](?:audio|video)['"]|<audio|<video/i.test(js), false, 'public/app.js must not create audio/video elements');
  assert.equal(/playMusicUrl|filePath|local:\/\/|C:\\\\/i.test(js), false, 'public/app.js must not reference local disk paths');
  assert.match(js, /visibilitychange/);
  assert.match(js, /BRIDGED_POLL_MS\s*=\s*1200/);
  assert.match(js, /FALLBACK_POLL_MS\s*=\s*4000/);
  assert.match(css, /\.queue-item\.current/);
});

test('无头 Edge 移动端 E2E：配对、状态/音量/喜欢、#seek 拖动、#mode 切换、#mine、#queue、QQ 公开歌单转播与双音源隔离、离线降级', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-ui-e2e-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const ctx = createMockUiContext();
  const bridge = createBridgeServer({
    port: 0,
    algerVersion: '5.1.0',
    discoveryPath,
    isWindowReady: ctx.isWindowReady,
    callRenderer: ctx.callRenderer
  });

  const fakeSysRun = async (cmd, args) => {
    if (/powershell\.exe$/i.test(cmd)) {
      const filter = args[args.length - 1];
      if (filter === 'Tencent.QQMusic') {
        return {
          stdout: JSON.stringify({
            ok: true,
            status: 'Paused',
            title: 'QQ Song',
            artist: 'QQ Singer',
            position: 10,
            duration: 100,
            seekable: true,
            actionOk: true
          }),
          stderr: ''
        };
      }
      return { stdout: JSON.stringify({ ok: false, status: 'None', title: '', artist: '' }), stderr: '' };
    }
    if (args[0] === 'windows') return { stdout: '[]', stderr: '' };
    if (args[0] === 'audio') return { stdout: '[]', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  let appServer = null;
  let browser = null;

  try {
    await bridge.start();
    const alger = createAlgerClient({ discoveryPath, timeoutMs: 3000, longTimeoutMs: 5000 });
    const platform = createWin32({
      root: path.resolve(__dirname, '..'),
      serial: (fn) => fn(),
      run: fakeSysRun,
      alger
    });

    appServer = createServer({
      root: tmpDir,
      host: '127.0.0.1',
      port: 0,
      pairCode: '246810',
      platform,
      bridgedStateTtlMs: 300,
      fetchJson: createMockUpstreamFetchJson(),
      fetch: async (url) => {
        if (url === 'https://c6.y.qq.com/base/fcgi-bin/u?__=abc123') {
          return {
            status: 302,
            headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://y.qq.com/n/ryqq/playlist/7011264342' : null) }
          };
        }
        return { status: 404, headers: { get: () => null } };
      }
    });

    const { port } = await appServer.start();
    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);

    // 1) 配对弹窗与 6 位配对码连接
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === 'Track One'");

    // 2) 校验零 <audio>/<video>、状态、能力按钮、喜欢、音量
    const initial = await browser.evalJs(`(() => ({
      mediaCount: document.querySelectorAll('audio, video').length,
      song: document.getElementById('song').textContent,
      artist: document.getElementById('artist').textContent,
      badge: document.getElementById('badge').textContent,
      seekDisabled: document.getElementById('seek').disabled,
      modeDisabled: document.getElementById('mode').disabled,
      pos: document.getElementById('pos').textContent,
      dur: document.getElementById('dur').textContent,
      vol: document.getElementById('volVal').textContent,
      favHidden: document.getElementById('fav').hidden,
      token: localStorage.getItem('token')
    }))()`);

    assert.equal(initial.mediaCount, 0);
    assert.equal(initial.song, 'Track One');
    assert.equal(initial.artist, 'Artist One');
    assert.match(initial.badge, /播放中/);
    assert.equal(initial.seekDisabled, false);
    assert.equal(initial.modeDisabled, false);
    assert.equal(initial.pos, '0:12');
    assert.equal(initial.dur, '3:20');
    assert.equal(initial.vol, '75%');
    assert.equal(initial.favHidden, false);
    assert.match(initial.token, /^[a-f0-9]{32}$/);

    // 喜欢与音量微调
    await browser.evalJs("document.getElementById('fav').click()");
    await browser.waitFor("document.getElementById('fav').textContent === '♥'");
    await browser.evalJs("document.getElementById('volUp').click()");
    await browser.waitFor("document.getElementById('volVal').textContent === '85%'");
    await browser.evalJs("document.getElementById('volDown').click()");
    await browser.waitFor("document.getElementById('volVal').textContent === '75%'");

    // 3) #seek 拖动：input 实时预览且期间不被轮询覆盖，松手 change 发 /api/seek
    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('pointerdown'));
      s.value = '88';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const previewPos = await browser.evalJs("document.getElementById('pos').textContent");
    assert.equal(previewPos, '1:28');
    // 触发一次立即状态同步，验证拖动期间滑块值不被重置为 12
    await browser.evalJs(`tick(true)`);
    await new Promise((r) => setTimeout(r, 150));
    const heldValue = await browser.evalJs("document.getElementById('seek').value");
    assert.equal(heldValue, '88');

    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitFor("!seekCommitLock && document.getElementById('pos').textContent === '1:28'");
    assert.ok(ctx.callStats.seekCalls.includes(88));

    // 4) #mode 切换：0 -> 1 -> 2
    await browser.evalJs("document.getElementById('mode').click()");
    await browser.waitFor("document.getElementById('mode').dataset.mode === '1'");
    const mode1Label = await browser.evalJs("document.getElementById('mode').getAttribute('aria-label')");
    assert.match(mode1Label, /单曲循环/);

    await browser.evalJs("document.getElementById('mode').click()");
    await browser.waitFor("document.getElementById('mode').dataset.mode === '2'");
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), 'Track One');
    assert.equal(await browser.evalJs("document.getElementById('pos').textContent"), '1:28');
    assert.equal(await browser.evalJs("document.getElementById('badge').textContent"), '播放中');

    // 5) #mine 我的歌单 -> 点进详情 -> 播放单曲(index=1) + 下一首播放
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.querySelectorAll('#results .card').length === 3");
    const mineLayout = await browser.evalJs(`(() => {
      const button = document.getElementById('mine');
      const panel = document.getElementById('results').getBoundingClientRect();
      const card = document.querySelector('#results .card').getBoundingClientRect();
      return {
        expanded: button.getAttribute('aria-expanded'),
        gap: panel.top - button.getBoundingClientRect().bottom,
        cardGap: card.top - button.getBoundingClientRect().bottom,
        cardBottom: card.bottom,
        viewport: innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(mineLayout.expanded, 'true');
    assert.ok(mineLayout.gap >= 0 && mineLayout.gap <= 10);
    assert.ok(mineLayout.cardBottom <= mineLayout.viewport);
    assert.equal(mineLayout.scrollWidth, mineLayout.clientWidth);
    t.diagnostic(`我的歌单布局 ${JSON.stringify(mineLayout)}`);
    const mineText = await browser.evalJs("document.getElementById('results').textContent");
    assert.match(mineText, /创建歌单/);
    assert.match(mineText, /收藏歌单/);
    assert.match(mineText, /我喜欢的音乐/);

    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('mine').getAttribute('aria-expanded') === 'false' && !document.querySelector('#results .card')");
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.querySelectorAll('#results .card').length === 3");

    await browser.evalJs("document.querySelector('#results .card[data-id=\"8801\"]').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 2");

    // 点击第 2 首从 index=1 开播
    await browser.evalJs("document.querySelector('#detail .songlist .track-btn[data-index=\"1\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Track Three'");
    assert.ok(ctx.callStats.playCalls.some((c) => c.platform === 'ne' && c.id === '8801' && c.index === 1));

    // 点击第 1 首的 "下一首播放"
    await browser.evalJs("document.querySelector('#detail .songlist .next-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('已添加到下一首')");
    assert.ok(ctx.callStats.queueCalls.some((c) => c.action === 'add-next' && c.track && c.track.name === 'Track One'));

    // 6) #queue 播放队列：高亮当前 index、点击切歌、点击移出
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length >= 2");
    const currentIdx = await browser.evalJs("document.querySelector('#results .queue-item.current')?.dataset.index");
    assert.equal(currentIdx, '1');

    await browser.evalJs("document.querySelector('#results .queue-play[data-index=\"0\"]').click()");
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '0'");
    assert.ok(ctx.callStats.queueCalls.some((c) => c.action === 'play' && c.index === 0));

    const beforeLen = await browser.evalJs("document.querySelectorAll('#results .queue-item').length");
    await browser.evalJs("document.querySelector('#results .queue-remove[data-index=\"1\"]').click()");
    await browser.waitFor(`document.querySelectorAll('#results .queue-item').length === ${beforeLen - 1}`);
    assert.ok(ctx.callStats.queueCalls.some((c) => c.action === 'remove' && c.index === 1));

    // 7) 切换到 QQ Tab：只换浏览来源，播放坞仍显示实际在响的网易云；QQ 个人歌单提示、短链打开歌单、交给电脑播放不自动导入
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Track One'");
    const browseQqStillNe = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      seekDisabled: document.getElementById('seek').disabled,
      modeDisabled: document.getElementById('mode').disabled,
      favHidden: document.getElementById('fav').hidden
    }))()`);
    assert.equal(browseQqStillNe.song, 'Track One');
    assert.match(browseQqStillNe.badge, /播放中/);
    assert.equal(browseQqStillNe.seekDisabled, false, '播放坞控制实际在响的网易云，不随浏览页签禁用');
    assert.equal(browseQqStillNe.modeDisabled, false);
    assert.equal(browseQqStillNe.favHidden, false);

    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('QQ 个人歌单需要在 QQ 预览模式中登录后使用')");

    await browser.evalJs(`(() => {
      document.getElementById('q').value = 'https://c6.y.qq.com/base/fcgi-bin/u?__=abc123';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 3");

    // QQ 页不再出现“导入网易云”按钮，且不会自动导入
    assert.equal(await browser.evalJs("document.getElementById('importNe')"), null);
    assert.equal(ctx.callStats.playlistImport, 0);

    // 点击 "交给电脑播放"：首点失败行内/就近原因 + 重试，重试成功
    ctx.failPlaybackOnce();
    await browser.evalJs("document.querySelector('#detail .playall').click()");
    await browser.waitFor("document.getElementById('playStatus').textContent.includes('未能开始播放') && !document.querySelector('#detail .playall').disabled");
    assert.match(await browser.evalJs("document.querySelector('#detail .playall').textContent"), /重试/);
    assert.match(await browser.evalJs("document.getElementById('playStatus').textContent"), /未能开始播放/);

    await browser.evalJs("document.querySelector('#detail .playall').click()");
    await browser.waitFor("document.getElementById('playStatus').textContent.includes('2/3')");
    assert.equal(ctx.callStats.playlistImport, 0);

    // QQ 页没有导入网易云入口，也不显示网易云队列
    assert.equal(await browser.evalJs("document.getElementById('importNe') === null"), true);
    assert.equal(ctx.callStats.playlistImport, 0);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('QQ 播放队列需要在 QQ 预览模式中使用')");
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .queue-item').length"), 0);

    // 8) 未登录态与未桥接降级提示
    ctx.setLoggedInState({ isLoggedIn: false, loginType: null, hasToken: false, user: null });
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent.includes('未登录')");
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('请先在电脑端 Alger 登录网易云')");

    // 关闭桥接服务 -> 离线降级与禁用
    await bridge.close();
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('seek').disabled && document.getElementById('mode').disabled && document.getElementById('badge').textContent === '离线'");
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('未开启 Alger 桥接')");
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('未开启 Alger 桥接')");

    // 9) 全程零控制台错误、零页面异常、零敏感内容泄露
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);

    const dumpText = await browser.evalJs(`JSON.stringify({
      body: document.body.innerText,
      storage: Object.entries(localStorage)
    })`);
    assert.equal(dumpText.includes('local://'), false);
    assert.equal(/[a-zA-Z]:\\/.test(dumpText), false);
    assert.equal(dumpText.includes(bridge.secret), false);
    assert.equal(dumpText.includes('SECRET_TRACK_TOKEN'), false);
    assert.equal(dumpText.includes('MUSIC_U='), false);
  } finally {
    if (browser) await browser.close();
    if (appServer) await appServer.close();
    await bridge.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
