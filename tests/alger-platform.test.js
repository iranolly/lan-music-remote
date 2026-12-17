'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createBridgeServer } = require('../alger-bridge/main-server');
const { createRendererHandlers } = require('../alger-bridge/renderer-handlers');
const { writeBridgeDiscovery } = require('../alger-bridge/discovery');
const sanitize = require('../alger-bridge/sanitize');
const { createAlgerClient } = require('../server/platform/alger');
const createWin32 = require('../server/platform/win32');
const { createServer } = require('../server/index');

function apiRequest({ port, host = '127.0.0.1', method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: host,
        port,
        path: pathName,
        method,
        headers: {
          ...(payload !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function assertNoSensitiveLeak(text, bridgeSecret = '') {
  assert.equal(text.includes('local://'), false, `Leaked local:// in ${text}`);
  assert.equal(/file:\/\//i.test(text), false, `Leaked file:// in ${text}`);
  assert.equal(/[a-zA-Z]:\\/.test(text), false, `Leaked Windows drive path in ${text}`);
  for (const key of ['playMusicUrl', 'filePath', '"token"', '"cookie"', '"lyric"', '"lrc"', '"tlyric"', '"yrc"']) {
    assert.equal(text.includes(key), false, `Leaked forbidden key ${key} in ${text}`);
  }
  if (bridgeSecret) {
    assert.equal(text.includes(bridgeSecret), false, `Leaked bridge secret in ${text}`);
  }
}

function createMockAlgerContext() {
  let currentPos = 12;
  let isPlayingNow = true;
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

  const playlistStore = {
    playList: [track1, track2],
    playListIndex: 0,
    playMode: 0,
    setPlayList(list) {
      this.playList = [...list];
      this.playListIndex = 0;
    },
    setPlay: async (song) => {
      const idx = playlistStore.playList.findIndex((s) => String(s.id) === String(song.id));
      if (idx !== -1) playlistStore.playListIndex = idx;
      playerCore.playMusic = song;
      playerCore.setIsPlay(true);
      isPlayingNow = true;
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
      playlistStore.playMode = (playlistStore.playMode + 1) % 3;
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
      coverImgUrl: 'https://p1.music.126.net/priv.jpg',
      trackCount: 2,
      creator: { nickname: 'AlgerUser' },
      trackIds: [{ id: 101 }, { id: 303 }],
      tracks: [track1, track3]
    },
    8802: {
      id: 8802,
      name: '公开测试歌单',
      coverImgUrl: 'https://p1.music.126.net/pub.jpg',
      trackCount: 1,
      creator: { nickname: 'AlgerUser' },
      trackIds: [{ id: 202 }],
      tracks: [track2]
    }
  };

  const callStats = { state: 0, act: 0, seek: 0, playlistImport: 0 };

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
          return { data: { code: 200, data: { taskId: 'imp_task_77' } } };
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
          { id: 8801, name: '我的私密歌单', trackCount: 2, creator: { userId: 7 }, coverImgUrl: 'https://p1.music.126.net/priv.jpg' },
          { id: 8802, name: '收藏歌单', trackCount: 1, subscribed: true, creator: { userId: 99 } }
        ]
      }
    }),
    getMusicDetail: async () => ({ data: { songs: [] } }),
    getSearch: async ({ keywords }) => {
      if (keywords.includes('晴天')) {
        return {
          data: {
            result: {
              songs: [{ id: 5001, name: '晴天', ar: [{ name: '周杰伦' }], al: { name: '叶惠美' }, dt: 269000 }]
            }
          }
        };
      }
      if (keywords.includes('七里香')) {
        return {
          data: {
            result: {
              songs: [{ id: 5002, name: '七里香', ar: [{ name: '周杰伦' }], al: { name: '七里香' }, dt: 299000 }]
            }
          }
        };
      }
      return { data: { result: { songs: [] } } };
    },
    request: requestMock,
    sanitize,
    storage: null
  });

  const actionMap = {
    health: () => handlers.health(),
    state: () => {
      callStats.state += 1;
      return handlers.state();
    },
    act: (p) => {
      callStats.act += 1;
      return handlers.act(p);
    },
    seek: (p) => {
      callStats.seek += 1;
      return handlers.seek(p);
    },
    queue: (p) => handlers.queue(p),
    queuePlay: (p) => handlers.queuePlay(p),
    queueAddNext: (p) => handlers.queueAddNext(p),
    queueRemove: (p) => handlers.queueRemove(p),
    userPlaylists: () => handlers.userPlaylists(),
    playlistDetail: (p) => handlers.playlistDetail(p),
    playlistPlay: (p) => handlers.playlistPlay(p),
    tracksPlay: (p) => handlers.tracksPlay(p),
    playlistImport: (p) => handlers.playlistImport(p),
    playlistImportStatus: (p) => handlers.playlistImportStatus(p)
  };

  return {
    callStats,
    setWindowReady: (v) => {
      windowReady = v;
    },
    isWindowReady: () => windowReady,
    setLoggedInState: (next) => {
      loggedInState = next;
    },
    callRenderer: async (action, payload) => {
      const fn = actionMap[action];
      if (!fn) return { ok: false, status: 404, code: 'not-found', error: 'unknown action' };
      return fn(payload);
    }
  };
}

function createFakeSystemRunner(state = {}) {
  const smtcCalls = [];
  const winState = {
    smtc: state.smtc || {},
    windows: state.windows || [],
    audio: state.audio || []
  };

  const run = async (cmd, args) => {
    if (/powershell\.exe$/i.test(cmd)) {
      const action = args[args.length - 2];
      const filter = args[args.length - 1];
      smtcCalls.push({ action, filter });
      const entry = winState.smtc[filter];
      if (!entry) {
        return { stdout: JSON.stringify({ ok: false, error: 'no matching SMTC session', status: 'None', title: '', artist: '' }), stderr: '' };
      }
      if (typeof entry === 'function') {
        return { stdout: JSON.stringify(entry(action, filter)), stderr: '' };
      }
      return { stdout: JSON.stringify({ ...entry, action, actionOk: entry.actionOk ?? true }), stderr: '' };
    }
    if (args[0] === 'windows') return { stdout: JSON.stringify(winState.windows), stderr: '' };
    if (args[0] === 'audio') return { stdout: JSON.stringify(winState.audio), stderr: '' };
    return { stdout: '', stderr: '' };
  };

  return { run, smtcCalls, winState };
}

function createMockUpstreamFetchJson() {
  const qqPlaylists = {
    7011264342: {
      code: 0,
      req_1: {
        code: 0,
        data: {
          dirinfo: { id: 7011264342, dir_show: 1, title: 'QQ 公开精选', songnum: 3, host_nick: 'QCreator' },
          songlist: [
            { name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美' }, interval: 269 },
            { name: '七里香', singer: [{ name: '周杰伦' }], album: { name: '七里香' }, interval: 299 },
            { name: 'UnmatchedQQOnlySong', singer: [{ name: 'Nobody' }], album: { name: 'X' }, interval: 180 }
          ]
        }
      }
    },
    7011264349: {
      code: 0,
      req_1: {
        code: 0,
        data: {
          dirinfo: { id: 7011264349, dir_show: 2, title: 'QQ 隐藏歌单', songnum: 1, host_nick: 'Private' },
          songlist: [{ name: 'Secret', singer: [{ name: 'A' }], album: { name: 'B' }, interval: 100 }]
        }
      }
    }
  };

  const nePlaylists = {
    9001: {
      detail: {
        code: 200,
        playlist: {
          id: 9001,
          privacy: 0,
          name: '网易云公开歌单',
          trackCount: 1,
          trackIds: [{ id: 701 }],
          creator: { nickname: 'PublicUser' }
        }
      },
      songs: {
        code: 200,
        songs: [{ id: 701, name: 'Public Song', artists: [{ name: 'Pub Artist' }], album: { name: 'Pub Alb' }, duration: 210000 }]
      }
    },
    9002: {
      detail: {
        code: 200,
        playlist: {
          id: 9002,
          privacy: 10,
          name: '网易云隐私歌单',
          trackCount: 1,
          trackIds: [{ id: 702 }],
          creator: { nickname: 'PrivateUser' }
        }
      }
    }
  };

  return async (url) => {
    if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
      const dataStr = decodeURIComponent(url.split('data=')[1]);
      const parsed = JSON.parse(dataStr);
      const id = String(parsed.req_1.param.disstid);
      return qqPlaylists[id] || { code: 0, req_1: { code: -1, data: {} } };
    }
    if (url.includes('music.163.com/api/v6/playlist/detail')) {
      const u = new URL(url);
      const id = u.searchParams.get('id');
      return (nePlaylists[id] && nePlaylists[id].detail) || { code: 404 };
    }
    if (url.includes('music.163.com/api/song/detail')) {
      return nePlaylists['9001'].songs;
    }
    if (url.includes('music.163.com/api/search/get/web')) {
      return {
        result: {
          playlists: [
            { id: 9001, name: '网易云公开歌单', trackCount: 1, playCount: 1000, creator: { nickname: 'PublicUser' }, coverImgUrl: '' }
          ]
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

test('alger.js：存在 HTTP_PROXY/HTTPS_PROXY 代理环境变量时仍直连 127.0.0.1，且离线/断连优雅降级不泄密', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-client-proxy-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  let proxyHits = 0;
  const trapProxy = http.createServer((req, res) => {
    proxyHits += 1;
    res.writeHead(502);
    res.end('proxy trap');
  });

  const ctx = createMockAlgerContext();
  const bridge = createBridgeServer({
    port: 0,
    algerVersion: '5.1.0',
    discoveryPath,
    isWindowReady: ctx.isWindowReady,
    callRenderer: ctx.callRenderer
  });

  const savedEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
    all_proxy: process.env.all_proxy
  };

  try {
    const proxyPort = await new Promise((resolve) => {
      trapProxy.listen(0, '127.0.0.1', () => resolve(trapProxy.address().port));
    });
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    process.env.HTTP_PROXY = proxyUrl;
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.ALL_PROXY = proxyUrl;
    process.env.http_proxy = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.all_proxy = proxyUrl;

    await bridge.start();
    const client = createAlgerClient({ discoveryPath, timeoutMs: 2000, longTimeoutMs: 5000 });

    const health = await client.getHealth();
    assert.equal(health.ok, true);
    assert.equal(health.bridged, true);
    assert.equal(health.loggedIn, true);
    assert.equal(proxyHits, 0);

    const state = await client.getState();
    assert.equal(state.ok, true);
    assert.equal(state.currentSong.name, 'Track One');
    assertNoSensitiveLeak(JSON.stringify(state), bridge.secret);
    assert.equal(proxyHits, 0);

    // 关闭桥接后，模拟残留 discovery 文件 -> ECONNREFUSED 降级为 bridge-unreachable，且绝不泄露 secret
    await bridge.close();
    writeBridgeDiscovery(discoveryPath, {
      pid: process.pid,
      port: 65499,
      secret: 'f'.repeat(48),
      version: '1.0.0',
      startedAt: new Date().toISOString()
    });
    const deadConn = await client.getState();
    assert.equal(deadConn.ok, false);
    assert.equal(deadConn.bridged, false);
    assert.equal(deadConn.code, 'bridge-unreachable');
    assertNoSensitiveLeak(JSON.stringify(deadConn), 'f'.repeat(48));

    // 删除 discovery 文件 -> bridge-offline
    fs.unlinkSync(discoveryPath);
    const offline = await client.getHealth();
    assert.equal(offline.ok, false);
    assert.equal(offline.bridged, false);
    assert.equal(offline.code, 'bridge-offline');
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await bridge.close().catch(() => {});
    await new Promise((resolve) => trapProxy.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('桥接无响应熔断与自动重连：超时快速失败、明确错误、新 discovery 立即恢复且不堆积请求', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-unresponsive-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const secret = 'a'.repeat(48);
  const sockets = new Set();
  let connections = 0;
  const blackhole = net.createServer((sock) => {
    connections += 1;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  let bridge = null;
  let appServer = null;
  try {
    const blackholePort = await new Promise((resolve) => {
      blackhole.listen(0, '127.0.0.1', () => resolve(blackhole.address().port));
    });
    writeBridgeDiscovery(discoveryPath, {
      pid: process.pid,
      port: blackholePort,
      secret,
      version: '1.0.0',
      startedAt: '2026-12-15T00:00:00.000Z'
    });
    const ctx = createMockAlgerContext();
    const client = createAlgerClient({
      discoveryPath,
      timeoutMs: 800,
      healthTimeoutMs: 250,
      unresponsiveCooldownMs: 1500
    });
    const platform = createWin32({
      root: path.resolve(__dirname, '..'),
      serial: (fn) => fn(),
      run: createFakeSystemRunner().run,
      alger: client
    });
    appServer = createServer({ root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '135246', platform });
    const { port } = await appServer.start();
    const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '135246' } });
    const auth = { 'x-token': pair.json.token };

    const startedAt = Date.now();
    const st = await apiRequest({ port, pathName: '/api/state', headers: auth });
    const elapsed = Date.now() - startedAt;
    assert.equal(st.status, 200);
    assert.ok(elapsed < 1200, `无响应桥接应快速返回，实际 ${elapsed}ms`);
    assert.equal(st.json.ne.ok, false);
    assert.equal(st.json.ne.bridgeUnresponsive, true);
    assert.equal(st.json.ne.code, 'bridge-unresponsive');
    assert.match(st.json.ne.error, /桥接无响应/);
    assert.ok(connections >= 1);

    const caps = await apiRequest({ port, pathName: '/api/caps', headers: auth });
    assert.equal(caps.status, 200);
    assert.equal(caps.json.alger.bridged, false);
    assert.equal(caps.json.alger.bridgeUnresponsive, true);
    assert.match(caps.json.alger.bridgeError, /桥接无响应/);
    assert.equal(caps.json.ne.bridgeUnresponsive, true);
    assert.equal(caps.json.ne.transport, false);
    assert.equal(caps.json.qq.playViaAlger, false);

    // 冷却窗口内再次请求必须命中熔断，不再向卡死的桥接堆积新连接
    const connBefore = connections;
    const stCooldown = await apiRequest({ port, pathName: '/api/state?force=1', headers: auth });
    assert.equal(stCooldown.status, 200);
    assert.equal(stCooldown.json.ne.bridgeUnresponsive, true);
    assert.equal(connections, connBefore);

    // 重启后的 Alger 写入新 discovery（新端口/PID 时间）后，服务无需重启即可自动重连
    bridge = createBridgeServer({
      port: 0,
      algerVersion: '5.1.0',
      discoveryPath,
      isWindowReady: ctx.isWindowReady,
      callRenderer: ctx.callRenderer
    });
    await bridge.start();
    const recovered = await apiRequest({ port, pathName: '/api/state?force=1', headers: auth });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.json.ne.ok, true);
    assert.equal(recovered.json.ne.bridged, true);
    assert.equal(recovered.json.ne.title, 'Track One');
    const capsRecovered = await apiRequest({ port, pathName: '/api/caps', headers: auth });
    assert.equal(capsRecovered.status, 200);
    assert.equal(capsRecovered.json.alger.bridged, true);
    assert.equal(Boolean(capsRecovered.json.alger.bridgeUnresponsive), false);
  } finally {
    if (appServer) await appServer.close();
    if (bridge) await bridge.close();
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('异常分支：windowReady=false 返回 503 降级、QQ 歌单零匹配诚实返回 404 及未鉴权 401 拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-srv-edge-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const ctx = createMockAlgerContext();
  const bridge = createBridgeServer({
    port: 0,
    algerVersion: '5.1.0',
    discoveryPath,
    isWindowReady: ctx.isWindowReady,
    callRenderer: ctx.callRenderer
  });

  const fakeSys = createFakeSystemRunner();
  const baseFetchJson = createMockUpstreamFetchJson();
  let appServer = null;
  try {
    await bridge.start();
    const alger = createAlgerClient({ discoveryPath, timeoutMs: 3000, longTimeoutMs: 5000 });
    const platform = createWin32({
      root: path.resolve(__dirname, '..'),
      serial: (fn) => fn(),
      run: fakeSys.run,
      alger
    });

    appServer = createServer({
      root: tmpDir,
      host: '127.0.0.1',
      port: 0,
      pairCode: '246810',
      platform,
      fetchJson: async (url) => {
        if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg') && url.includes('7011264355')) {
          return {
            code: 0,
            req_1: {
              code: 0,
              data: {
                dirinfo: { id: 7011264355, dir_show: 1, title: '无匹配歌单', songnum: 2, host_nick: 'Q' },
                songlist: [
                  { name: 'ZeroMatchAlpha', singer: [{ name: 'Nobody' }], album: { name: 'X' }, interval: 100 },
                  { name: 'ZeroMatchBeta', singer: [{ name: 'Nobody' }], album: { name: 'Y' }, interval: 120 }
                ]
              }
            }
          };
        }
        return baseFetchJson(url);
      }
    });
    const { port } = await appServer.start();

    // 未鉴权拦截 401；静态页免鉴权
    assert.equal((await apiRequest({ port, pathName: '/' })).status, 200);
    assert.equal((await apiRequest({ port, pathName: '/api/state' })).status, 401);
    assert.equal((await apiRequest({ port, pathName: '/api/caps' })).status, 401);
    assert.equal((await apiRequest({ port, pathName: '/api/queue' })).status, 401);
    assert.equal((await apiRequest({ port, pathName: '/api/mine' })).status, 401);

    const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '246810' } });
    const auth = { 'x-token': pair.json.token };

    // QQ 公开歌单全部未匹配时诚实返回 404 no-matched-tracks
    const zeroMatch = await apiRequest({
      port,
      method: 'POST',
      pathName: '/api/play',
      headers: auth,
      body: { platform: 'qq', id: '7011264355' }
    });
    assert.equal(zeroMatch.status, 404);
    assert.equal(zeroMatch.json.ok, false);
    assert.equal(zeroMatch.json.code, 'no-matched-tracks');
    assert.equal(zeroMatch.json.matched, 0);
    assert.equal(zeroMatch.json.total, 2);
    assert.equal(zeroMatch.json.unmatchedCount, 2);

    // 窗口关闭/销毁时 windowReady=false
    ctx.setWindowReady(false);
    const capsDown = await apiRequest({ port, pathName: '/api/caps', headers: auth });
    assert.equal(capsDown.status, 200);
    assert.equal(capsDown.json.alger.connected, true);
    assert.equal(capsDown.json.alger.windowReady, false);
    assert.equal(capsDown.json.alger.seek, false);
    assert.equal(capsDown.json.qq.playViaAlger, false);

    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: auth, body: { position: 5 } })).status, 503);
    assert.equal((await apiRequest({ port, pathName: '/api/queue', headers: auth })).status, 503);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: auth, body: { platform: 'ne', action: 'play' } })).status, 503);
  } finally {
    if (appServer) await appServer.close();
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('配对限速 429 独立验证（不影响后续 API 测试）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-pair-limit-'));
  const platform = createWin32({ root: path.resolve(__dirname, '..'), serial: (fn) => fn(), run: createFakeSystemRunner().run });
  const appServer = createServer({ root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '135790', platform });
  try {
    const { port } = await appServer.start();
    for (let i = 0; i < 10; i++) {
      const r = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '999999' } });
      assert.equal(r.status, 401);
    }
    const r429 = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '135790' } });
    assert.equal(r429.status, 429);
  } finally {
    await appServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Alger 桥接集成 API：caps、800ms 状态缓存与并发合流、act/seek/queue/mine/playlist/play/import 与脱敏红线', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-api-e2e-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const ctx = createMockAlgerContext();
  const bridge = createBridgeServer({
    port: 0,
    algerVersion: '5.1.0',
    discoveryPath,
    isWindowReady: ctx.isWindowReady,
    callRenderer: ctx.callRenderer
  });

  const fakeSys = createFakeSystemRunner({
    smtc: {
      'Tencent.QQMusic': { ok: true, status: 'Paused', title: 'QQ Song', artist: 'QQ Singer', position: 10, duration: 100, seekable: true }
    }
  });

  let appServer = null;
  try {
    await bridge.start();
    const alger = createAlgerClient({ discoveryPath, timeoutMs: 3000, longTimeoutMs: 5000 });
    const platform = createWin32({
      root: path.resolve(__dirname, '..'),
      serial: (fn) => fn(),
      run: fakeSys.run,
      alger
    });

    appServer = createServer({
      root: tmpDir,
      host: '127.0.0.1',
      port: 0,
      pairCode: '246810',
      platform,
      bridgedStateTtlMs: 800,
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

    // 配对拿到 32 位 hex token
    const pairRes = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '246810' } });
    assert.equal(pairRes.status, 200);
    assert.equal(pairRes.json.ok, true);
    assert.match(pairRes.json.token, /^[a-f0-9]{32}$/);
    const authHeaders = { 'x-token': pairRes.json.token };

    // 1) /api/caps 能力矩阵
    const caps = await apiRequest({ port, pathName: '/api/caps', headers: authHeaders });
    assert.equal(caps.status, 200);
    assertNoSensitiveLeak(caps.text, bridge.secret);
    assert.equal(caps.json.alger.connected, true);
    assert.equal(caps.json.alger.bridged, true);
    assert.equal(caps.json.alger.loggedIn, true);
    assert.equal(caps.json.alger.seek, true);
    assert.equal(caps.json.alger.mode, true);
    assert.equal(caps.json.alger.queue, true);
    assert.equal(caps.json.alger.accountPlaylists, true);
    assert.equal(caps.json.alger.playlistPlay, true);
    assert.equal(caps.json.alger.importPlaylist, true);
    assert.equal(caps.json.qq.publicSearch, true);
    assert.equal(caps.json.qq.publicLink, true);
    assert.equal(caps.json.qq.playViaAlger, true);
    assert.equal(caps.json.qq.importToNetease, true);

    // 2) /api/state 并发合流 + 800ms 缓存
    const beforeStateCalls = ctx.callStats.state;
    const concurrent = await Promise.all([
      apiRequest({ port, pathName: '/api/state', headers: authHeaders }),
      apiRequest({ port, pathName: '/api/state', headers: authHeaders }),
      apiRequest({ port, pathName: '/api/state', headers: authHeaders })
    ]);
    assert.equal(ctx.callStats.state - beforeStateCalls, 1);
    for (const r of concurrent) {
      assert.equal(r.status, 200);
      assertNoSensitiveLeak(r.text, bridge.secret);
      assert.equal(r.json.ne.bridged, true);
      assert.equal(r.json.ne.loggedIn, true);
      assert.equal(r.json.ne.title, 'Track One');
      assert.equal(r.json.ne.position, 12);
      assert.equal(r.json.ne.duration, 200);
      assert.equal(r.json.ne.playMode, 0);
      assert.equal(r.json.ne.queueCount, 2);
      assert.equal(r.json.ne.queueIndex, 0);
      assert.equal(r.json.ne.volume, 0.75);
      assert.equal(r.json.ne.favorite, false);
    }
    // 800ms 内再次请求应命中缓存
    await apiRequest({ port, pathName: '/api/state', headers: authHeaders });
    assert.equal(ctx.callStats.state - beforeStateCalls, 1);

    // 等待超过 800ms 后应刷新
    await new Promise((r) => setTimeout(r, 850));
    await apiRequest({ port, pathName: '/api/state', headers: authHeaders });
    assert.equal(ctx.callStats.state - beforeStateCalls, 2);

    // 3) /api/act（mode, volumeUp, volumeDown, favorite, next, prev, pause, play）并立即失效缓存
    const modeAct = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: authHeaders, body: { platform: 'ne', action: 'mode' } });
    assert.equal(modeAct.status, 200);
    assert.equal(modeAct.json.playMode, 1);
    // 验证 state 缓存被立即失效
    const afterModeState = await apiRequest({ port, pathName: '/api/state', headers: authHeaders });
    assert.equal(afterModeState.json.ne.playMode, 1);

    const favAct = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: authHeaders, body: { platform: 'ne', action: 'favorite' } });
    assert.equal(favAct.json.isFavorite, true);

    const volUp = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: authHeaders, body: { platform: 'ne', action: 'volumeUp' } });
    assert.equal(volUp.json.volume, 0.85);
    const volDown = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: authHeaders, body: { platform: 'ne', action: 'volumeDown' } });
    assert.equal(volDown.json.volume, 0.75);

    const badAct = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: authHeaders, body: { platform: 'ne', action: 'hack' } });
    assert.equal(badAct.status, 400);

    // 4) /api/seek 边界校验与成功跳转
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { position: -1 } })).status, 400);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { position: '10' } })).status, 400);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { position: null } })).status, 400);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { position: 9999 } })).status, 400);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { platform: 'qq', position: 10 } })).status, 501);

    const okSeek = await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: authHeaders, body: { position: 55.5 } });
    assert.equal(okSeek.status, 200);
    assert.equal(okSeek.json.position, 55.5);

    // 5) /api/queue 读取与 play / add-next / remove
    const q1 = await apiRequest({ port, pathName: '/api/queue', headers: authHeaders });
    assert.equal(q1.status, 200);
    assertNoSensitiveLeak(q1.text, bridge.secret);
    assert.equal(q1.json.list.length, 2);
    assert.equal(q1.json.list[0].name, 'Track One');

    const qAdd = await apiRequest({
      port,
      method: 'POST',
      pathName: '/api/queue',
      headers: authHeaders,
      body: {
        action: 'add-next',
        track: { id: 303, name: 'Inserted Track', artist: 'A3', playMusicUrl: 'local:///C:/bad.mp3' }
      }
    });
    assert.equal(qAdd.status, 200);
    assert.equal(qAdd.json.queueLength, 3);

    const qPlay = await apiRequest({ port, method: 'POST', pathName: '/api/queue', headers: authHeaders, body: { action: 'play', index: 1 } });
    assert.equal(qPlay.status, 200);
    assert.equal(qPlay.json.currentSong.name, 'Inserted Track');

    const qRem = await apiRequest({ port, method: 'POST', pathName: '/api/queue', headers: authHeaders, body: { action: 'remove', id: 303 } });
    assert.equal(qRem.status, 200);
    assert.equal(qRem.json.queueLength, 2);

    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/queue', headers: authHeaders, body: { action: 'unknown' } })).status, 400);

    // 6) /api/mine 登录态与未登录态（未登录不得返回 401 以免触发手机重配对）
    const mineOk = await apiRequest({ port, pathName: '/api/mine', headers: authHeaders });
    assert.equal(mineOk.status, 200);
    assertNoSensitiveLeak(mineOk.text, bridge.secret);
    assert.equal(mineOk.json.likedPlaylistId, '8800');
    assert.equal(mineOk.json.created[0].id, '8800');
    assert.equal(mineOk.json.created[1].id, '8801');
    assert.equal(mineOk.json.subscribed[0].id, '8802');

    // 7) /api/playlist：网易云已登录可读取个人/私有歌单；QQ 仍严格校验 dir_show===1
    const privPl = await apiRequest({ port, pathName: '/api/playlist?platform=ne&id=8801', headers: authHeaders });
    assert.equal(privPl.status, 200);
    assertNoSensitiveLeak(privPl.text, bridge.secret);
    assert.equal(privPl.json.source, 'alger');
    assert.equal(privPl.json.playlist.songs.length, 2);
    assert.equal(privPl.json.playlist.songs[0].dur, 200);

    const qqHidden = await apiRequest({ port, pathName: '/api/playlist?platform=qq&id=7011264349', headers: authHeaders });
    assert.equal(qqHidden.status, 403);
    assert.equal(qqHidden.json.code, 'not-public');

    const qqPublic = await apiRequest({ port, pathName: '/api/playlist?platform=qq&id=7011264342', headers: authHeaders });
    assert.equal(qqPublic.status, 200);
    assert.equal(qqPublic.json.playlist.songs.length, 3);

    // 8) /api/play：网易云整单播放 + QQ 公开歌单转由 Alger 匹配播放 + QQ 隐藏歌单拒绝
    const playNe = await apiRequest({ port, method: 'POST', pathName: '/api/play', headers: authHeaders, body: { platform: 'ne', id: '8801', index: 1 } });
    assert.equal(playNe.status, 200);
    assert.equal(playNe.json.mode, 'play');
    assert.equal(playNe.json.index, 1);

    const playQqPrivate = await apiRequest({ port, method: 'POST', pathName: '/api/play', headers: authHeaders, body: { platform: 'qq', id: '7011264349' } });
    assert.equal(playQqPrivate.status, 403);

    const playQqOk = await apiRequest({ port, method: 'POST', pathName: '/api/play', headers: authHeaders, body: { platform: 'qq', id: '7011264342' } });
    assert.equal(playQqOk.status, 200);
    assertNoSensitiveLeak(playQqOk.text, bridge.secret);
    assert.equal(playQqOk.json.matched, 2);
    assert.equal(playQqOk.json.total, 3);
    assert.equal(playQqOk.json.unmatchedCount, 1);

    // 9) /api/import & GET /api/import?taskId=...：仅用户显式调用导入 QQ 公开歌单
    assert.equal(ctx.callStats.playlistImport, 0); // 上面播放 QQ 歌单时绝不能自动静默导入
    const impHide = await apiRequest({ port, method: 'POST', pathName: '/api/import', headers: authHeaders, body: { id: '7011264349' } });
    assert.equal(impHide.status, 403);

    const impStart = await apiRequest({ port, method: 'POST', pathName: '/api/import', headers: authHeaders, body: { id: '7011264342', playlistName: '我的QQ导入' } });
    assert.equal(impStart.status, 200);
    assert.equal(impStart.json.taskId, 'imp_task_77');
    assert.equal(impStart.json.playlistName, '我的QQ导入');
    assert.equal(ctx.callStats.playlistImport, 1);

    const impPoll = await apiRequest({ port, pathName: '/api/import?taskId=imp_task_77', headers: authHeaders });
    assert.equal(impPoll.status, 200);
    assert.equal(impPoll.json.status, 'success');
    assert.equal(impPoll.json.successCount, 2);

    // 10) 保留 /api/search 与 /api/share
    const sr = await apiRequest({ port, pathName: '/api/search?platform=qq&q=test', headers: authHeaders });
    assert.equal(sr.status, 200);
    assert.equal(sr.json.list[0].id, '7011264342');
    const sh = await apiRequest({ port, method: 'POST', pathName: '/api/share', headers: authHeaders, body: { url: 'https://c6.y.qq.com/base/fcgi-bin/u?__=abc123' } });
    assert.equal(sh.status, 200);
    assert.equal(sh.json.platform, 'qq');
    assert.equal(sh.json.id, '7011264342');

    // 11) 切换为未登录态：/api/mine 返回 409 not-logged-in，/api/playlist?platform=ne 回退公开校验
    ctx.setLoggedInState({ isLoggedIn: false, loginType: null, hasToken: false, user: null });
    const mineUnauth = await apiRequest({ port, pathName: '/api/mine', headers: authHeaders });
    assert.equal(mineUnauth.status, 409);
    assert.equal(mineUnauth.json.code, 'not-logged-in');

    const fallbackPriv = await apiRequest({ port, pathName: '/api/playlist?platform=ne&id=9002', headers: authHeaders });
    assert.equal(fallbackPriv.status, 403);
    const fallbackPub = await apiRequest({ port, pathName: '/api/playlist?platform=ne&id=9001', headers: authHeaders });
    assert.equal(fallbackPub.status, 200);
    assert.equal(fallbackPub.json.playlist.songs[0].name, 'Public Song');
  } finally {
    if (appServer) await appServer.close();
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('未桥接原版 Alger 降级兜底、客户端切换开关，以及防泄漏防御纵深拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-fallback-'));
  const missingDiscovery = path.join(tmpDir, 'nonexistent-bridge.json');
  const alger = createAlgerClient({ discoveryPath: missingDiscovery, timeoutMs: 1000 });

  const fakeSys = createFakeSystemRunner({
    smtc: {
      'Tencent.QQMusic': { ok: true, status: 'Paused', title: 'QQ Song', artist: 'QQ Artist', position: 1, duration: 100, seekable: true },
      'AlgerMusicPlayer.exe': { ok: true, status: 'Playing', title: 'Unbridged Song', artist: 'Unbridged Artist', position: 30, duration: 180, seekable: false },
      'cloudmusic.exe': { ok: true, status: 'Paused', title: 'Official NE', artist: 'NE Artist', position: 0, duration: 0, seekable: false }
    },
    windows: [
      { proc: 'AlgerMusicPlayer', pid: 888, rect: [0, 0, 1000, 700], title: 'Win Song - Win Artist' }
    ],
    audio: [{ pid: 888, state: 1, peak: 0.4 }]
  });

  const platform = createWin32({
    root: path.resolve(__dirname, '..'),
    serial: (fn) => fn(),
    run: fakeSys.run,
    alger
  });

  const appServer = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '112233',
    platform,
    fetchJson: createMockUpstreamFetchJson()
  });

  try {
    const { port } = await appServer.start();
    const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '112233' } });
    const auth = { 'x-token': pair.json.token };

    // 1) 未桥接但原版 Alger SMTC 在线
    const caps1 = await apiRequest({ port, pathName: '/api/caps', headers: auth });
    assert.equal(caps1.status, 200);
    assert.equal(caps1.json.alger.bridged, false);
    assert.equal(caps1.json.alger.unbridgedRunning, true);
    assert.equal(caps1.json.ne.bridged, false);
    assert.equal(caps1.json.ne.unbridged, true);
    assert.equal(caps1.json.ne.seek, false);
    assert.equal(caps1.json.ne.queue, false);
    assert.equal(caps1.json.ne.accountPlaylists, false);
    assert.equal(caps1.json.qq.playViaAlger, false);

    const st1 = await apiRequest({ port, pathName: '/api/state', headers: auth });
    assert.equal(st1.status, 200);
    assert.equal(st1.json.ne.bridged, false);
    assert.equal(st1.json.ne.unbridged, true);
    assert.equal(st1.json.ne.client, 'alger');
    assert.equal(st1.json.ne.title, 'Unbridged Song');
    assert.equal(st1.json.ne.transport, true);

    // 未桥接时基础播放控制走 SMTC，高级功能（seek/mode/queue/mine/play/import）明确返回 501
    const actToggle = await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: auth, body: { platform: 'ne', action: 'toggle' } });
    assert.equal(actToggle.status, 200);
    assert.equal(actToggle.json.ok, true);
    assert.equal(actToggle.json.unbridged, true);

    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/act', headers: auth, body: { platform: 'ne', action: 'mode' } })).status, 501);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/seek', headers: auth, body: { position: 10 } })).status, 501);
    assert.equal((await apiRequest({ port, pathName: '/api/queue', headers: auth })).status, 501);
    assert.equal((await apiRequest({ port, pathName: '/api/mine', headers: auth })).status, 501);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/play', headers: auth, body: { platform: 'ne', id: '9001' } })).status, 501);
    assert.equal((await apiRequest({ port, method: 'POST', pathName: '/api/import', headers: auth, body: { id: '7011264342' } })).status, 501);

    // 2) 原版 Alger 无 SMTC 时降级为窗口/音频只读（transport: false）
    delete fakeSys.winState.smtc['AlgerMusicPlayer.exe'];
    const stWin = await apiRequest({ port, pathName: '/api/state?force=1', headers: auth });
    assert.equal(stWin.status, 200);
    assert.equal(stWin.json.ne.bridged, false);
    assert.equal(stWin.json.ne.unbridged, true);
    assert.equal(stWin.json.ne.title, 'Win Song');
    assert.equal(stWin.json.ne.artist, 'Win Artist');
    assert.equal(stWin.json.ne.playing, true);
    assert.equal(stWin.json.ne.transport, false);

    // 3) 切换开关切到 official 客户端时，回退读取 cloudmusic.exe
    const sw = await apiRequest({ port, method: 'POST', pathName: '/api/client', headers: auth, body: { neSource: 'official' } });
    assert.equal(sw.status, 200);
    assert.equal(sw.json.neSource, 'official');
    const stOff = await apiRequest({ port, pathName: '/api/state', headers: auth });
    assert.equal(stOff.json.ne.client, 'official');
    assert.equal(stOff.json.ne.title, 'Official NE');
  } finally {
    await appServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('隐私红线防御纵深：即使桥接返回包含敏感键/路径/secret，也会被双层拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-leak-guard-'));
  const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
  const secret = crypto.randomBytes(24).toString('hex');

  // 故意构造一个未脱敏的恶意/坏掉的 Mock HTTP Bridge
  const leakyBridge = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/bridge/health') {
      res.end(JSON.stringify({ ok: true, windowReady: true, loggedIn: true, authMode: 'qr', nickname: 'N' }));
      return;
    }
    if (req.url === '/bridge/state') {
      res.end(
        JSON.stringify({
          ok: true,
          currentSong: { id: 1, name: 'Bad', playMusicUrl: 'local:///C:/Users/alice/bad.mp3', token: 'LEAK_TOKEN' },
          playing: true,
          position: 1,
          duration: 10,
          playMode: 0,
          volume: 1,
          queueLength: 1,
          queueIndex: 0
        })
      );
      return;
    }
    if (req.url === '/bridge/queue') {
      res.end(JSON.stringify({ ok: true, index: 0, playMode: 0, total: 1, list: [], leakedSecret: secret }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  let appServer = null;
  try {
    const bridgePort = await new Promise((resolve) => {
      leakyBridge.listen(0, '127.0.0.1', () => resolve(leakyBridge.address().port));
    });
    writeBridgeDiscovery(discoveryPath, {
      pid: process.pid,
      port: bridgePort,
      secret,
      version: '1.0.0',
      startedAt: new Date().toISOString()
    });

    const alger = createAlgerClient({ discoveryPath, timeoutMs: 2000 });
    const platform = createWin32({ root: path.resolve(__dirname, '..'), serial: (fn) => fn(), run: createFakeSystemRunner().run, alger });
    appServer = createServer({ root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '654321', platform });
    const { port } = await appServer.start();

    const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '654321' } });
    const auth = { 'x-token': pair.json.token };

    const st = await apiRequest({ port, pathName: '/api/state', headers: auth });
    assert.equal(st.status, 200);
    assert.equal(st.json.ne.ok, false);
    assert.equal(st.json.ne.code, 'sanitization-blocked');
    assertNoSensitiveLeak(st.text, secret);

    const q = await apiRequest({ port, pathName: '/api/queue', headers: auth });
    assert.equal(q.status, 500);
    assert.equal(q.json.code, 'sanitization-blocked');
    assertNoSensitiveLeak(q.text, secret);
  } finally {
    if (appServer) await appServer.close();
    await new Promise((resolve) => leakyBridge.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
