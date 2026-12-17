'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const sanitize = require('../alger-bridge/sanitize');
const discovery = require('../alger-bridge/discovery');
const { createBridgeServer, installProcessStdioGuard } = require('../alger-bridge/main-server');
const { createRendererHandlers } = require('../alger-bridge/renderer-handlers');

function requestJson({ port, method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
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

function assertCleanResponseText(text) {
  assert.equal(text.includes('local://'), false, `Response leaked local://: ${text}`);
  assert.equal(/file:\/\//i.test(text), false, `Response leaked file://: ${text}`);
  assert.equal(/[a-zA-Z]:\\/.test(text), false, `Response leaked Windows drive path: ${text}`);
  for (const key of ['playMusicUrl', 'filePath', '"token"', '"cookie"', '"lyric"', '"lrc"', '"tlyric"', '"yrc"']) {
    assert.equal(text.includes(key), false, `Response leaked forbidden key ${key}: ${text}`);
  }
}

test('sanitizeTrack 白名单脱敏：剔除 local://、C:\\、playMusicUrl、token、cookie、lyric 等敏感字段', () => {
  const dirty = {
    id: 'local_123',
    name: 'Test C:\\Users\\alice\\Music\\Song.wav',
    picUrl: 'local:///C:/Users/alice/cover.jpg',
    ar: [{ id: 1, name: 'Artist A' }, { id: 2, name: 'local:///D:/secret/Artist B' }],
    al: { id: 9, name: 'Album X', picUrl: 'https://p1.music.126.net/cover.jpg' },
    dt: 215400,
    playMusicUrl: 'local:///C:/Users/alice/Music/Song.wav',
    filePath: 'C:\\Users\\alice\\Music\\Song.wav',
    token: 'SECRET_COOKIE_TOKEN',
    cookie: 'MUSIC_U=secret',
    lyric: { lrcArray: [{ text: 'hello' }], lrcTimeArray: [0] },
    song: { artists: [{ name: 'Artist A' }], album: { name: 'Album X' }, privilege: { fee: 0 } },
    source: 'netease'
  };

  const clean = sanitize.sanitizeTrack(dirty);
  assert.deepEqual(Object.keys(clean).sort(), [
    'album',
    'artist',
    'cover',
    'duration',
    'id',
    'name',
    'source',
    'trackKey'
  ]);
  assert.equal(clean.source, 'local');
  assert.equal(clean.trackKey, 'local:local_123');
  assert.equal(clean.name, 'Test Song.wav');
  assert.equal(clean.artist, 'Artist A / Artist B');
  assert.equal(clean.album, 'Album X');
  assert.equal(clean.duration, 215);
  assert.equal(clean.cover, ''); // local:/// picUrl rejected, never falls back to leaked local path
  assertCleanResponseText(JSON.stringify(clean));
  assert.equal(sanitize.findSensitiveLeak(clean), null);
});

test('sanitize 纯函数边界：空输入、非法 cover URL、歌单分组与置顶、findSensitiveLeak 拦截', () => {
  assert.equal(sanitize.sanitizeTrack(null), null);
  assert.equal(sanitize.sanitizeTrack({}), null);
  assert.equal(sanitize.sanitizeCoverUrl('file:///etc/passwd'), '');
  assert.equal(sanitize.sanitizeCoverUrl('https://p1.music.126.net/x.jpg?token=123'), '');
  assert.equal(sanitize.sanitizeCoverUrl('https://p1.music.126.net/x.jpg?param=200y200'), 'https://p1.music.126.net/x.jpg?param=200y200');

  const grouped = sanitize.sanitizeUserPlaylists(
    [
      { id: 101, name: 'Created Normal', trackCount: 5, creator: { userId: 42 }, coverImgUrl: 'https://a.com/1.jpg' },
      { id: 102, name: 'Subscribed', trackCount: 8, creator: { userId: 99 }, subscribed: true, coverImgUrl: 'http://a.com/2.jpg' },
      { id: 100, name: '我喜欢的音乐', trackCount: 20, specialType: 5, creator: { userId: 42 } }
    ],
    42
  );
  assert.equal(grouped.likedPlaylistId, '100');
  assert.equal(grouped.created[0].id, '100');
  assert.equal(grouped.created[0].isLiked, true);
  assert.equal(grouped.created[1].id, '101');
  assert.equal(grouped.subscribed.length, 1);
  assert.equal(grouped.subscribed[0].id, '102');

  assert.match(sanitize.findSensitiveLeak({ nested: [{ playMusicUrl: 'http://x' }] }), /forbidden-key:playMusicUrl/);
  assert.match(sanitize.findSensitiveLeak({ msg: 'local:///C:/a.mp3' }), /sensitive-path/);
});

test('discovery 读写与 PID 存活校验：忽略无效/过期 PID 文件并清理残留', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-bridge-disc-'));
  try {
    const filePath = path.join(tmpDir, '.lan-remote-bridge.json');
    const secret = crypto.randomBytes(24).toString('hex');

    // 无效 PID（进程不存在）应被忽略并在 removeStale 时清理
    discovery.writeBridgeDiscovery(filePath, {
      pid: 999999,
      port: 31889,
      secret,
      version: '1.0.0',
      startedAt: new Date().toISOString()
    });
    const dead = discovery.readBridgeDiscovery({
      filePath,
      isPidAlive: () => false,
      removeStale: true
    });
    assert.equal(dead, null);
    assert.equal(fs.existsSync(filePath), false);

    // 坏格式 secret 应被拒绝
    fs.writeFileSync(filePath, JSON.stringify({ pid: process.pid, port: 31889, secret: 'short' }));
    assert.equal(discovery.readBridgeDiscovery({ filePath, isPidAlive: () => true }), null);

    // 合法且存活 PID 正常读取，并受 expectedPid 保护删除
    discovery.writeBridgeDiscovery(filePath, {
      pid: process.pid,
      port: 31890,
      secret,
      version: '1.0.0',
      startedAt: '2026-12-15T00:00:00.000Z'
    });
    const alive = discovery.readBridgeDiscovery({ filePath });
    assert.equal(alive.pid, process.pid);
    assert.equal(alive.port, 31890);
    assert.equal(alive.secret, secret);

    assert.equal(discovery.removeBridgeDiscovery(filePath, process.pid + 1), false);
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(discovery.removeBridgeDiscovery(filePath, process.pid), true);
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bridge HTTP 服务：Secret 鉴权拒绝、脱敏响应、端口回退与窗口销毁 503', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-bridge-http-'));
  const occupied = http.createServer((_, res) => res.end('busy'));
  let bridge = null;

  try {
    const busyPort = await new Promise((resolve) => {
      occupied.listen(0, '127.0.0.1', () => resolve(occupied.address().port));
    });

    const discoveryPath = path.join(tmpDir, '.lan-remote-bridge.json');
    let windowReady = true;

    bridge = createBridgeServer({
      port: busyPort,
      algerVersion: '5.1.0',
      discoveryPath,
      isWindowReady: () => windowReady,
      callRenderer: async (action) => {
        if (action === 'health') {
          return {
            ok: true,
            data: { loggedIn: false, authMode: null, nickname: null }
          };
        }
        if (action === 'state') {
          return {
            ok: true,
            data: {
              currentSong: {
                id: 888,
                name: 'C:\\Users\\alice\\demo.wav',
                ar: [{ name: 'Tester' }],
                al: { name: 'Local', picUrl: 'local:///C:/cover.png' },
                playMusicUrl: 'local:///C:/Users/alice/demo.wav',
                filePath: 'C:\\Users\\alice\\demo.wav',
                token: 'TOP_SECRET',
                cookie: 'COOKIE_SECRET',
                lyric: { lrcArray: ['hi'] },
                dt: 5000
              },
              playing: true,
              position: 1.5,
              duration: 5,
              playMode: 1,
              volume: 0.8,
              queueLength: 1,
              queueIndex: 0
            }
          };
        }
        if (action === 'act') {
          return { ok: true, data: { ok: true, action: 'play', playing: true, changed: false } };
        }
        return { ok: true, data: { ok: true } };
      }
    });

    const started = await bridge.start();
    // 端口被占时自动回退到下一个空闲端口
    assert.notEqual(started.port, busyPort);
    assert.ok(started.port > busyPort);

    assert.equal(bridge.server.headersTimeout, 10000);
    assert.equal(bridge.server.requestTimeout, 15000);
    assert.equal(bridge.server.keepAliveTimeout, 5000);

    // 验证发现文件写入
    const disc = discovery.readBridgeDiscovery({ filePath: discoveryPath });
    assert.equal(disc.port, started.port);
    assert.equal(disc.secret, bridge.secret);

    // 1) 无 Secret / 错误 Secret 拒绝 (401)
    const noAuth = await requestJson({ port: started.port, pathName: '/bridge/health' });
    assert.equal(noAuth.status, 401);
    const badAuth = await requestJson({
      port: started.port,
      pathName: '/bridge/state',
      headers: { 'x-bridge-secret': '0'.repeat(48) }
    });
    assert.equal(badAuth.status, 401);

    // 2) 正确 Secret 访问 /bridge/health 和 /bridge/state，且零敏感信息泄露
    const authHeaders = { 'x-bridge-secret': bridge.secret };
    const health = await requestJson({ port: started.port, pathName: '/bridge/health', headers: authHeaders });
    assert.equal(health.status, 200);
    assert.equal(health.json.windowReady, true);
    assert.equal(health.json.algerVersion, '5.1.0');

    const state = await requestJson({ port: started.port, pathName: '/bridge/state', headers: authHeaders });
    assert.equal(state.status, 200);
    assert.equal(state.json.currentSong.name, 'demo.wav');
    assert.equal(state.json.currentSong.source, 'local');
    assertCleanResponseText(state.text);

    // 3) 窗口销毁/未就绪时：operational 端点返回 503，health 返回 windowReady: false
    windowReady = false;
    const state503 = await requestJson({ port: started.port, pathName: '/bridge/state', headers: authHeaders });
    assert.equal(state503.status, 503);
    assert.equal(state503.json.code, 'window-unavailable');

    const act503 = await requestJson({
      port: started.port,
      method: 'POST',
      pathName: '/bridge/act',
      headers: authHeaders,
      body: { action: 'play' }
    });
    assert.equal(act503.status, 503);

    const healthDown = await requestJson({ port: started.port, pathName: '/bridge/health', headers: authHeaders });
    assert.equal(healthDown.status, 200);
    assert.equal(healthDown.json.windowReady, false);

    // 4) 拦截漏网的敏感响应字段（防御纵深）
    windowReady = true;
    const leakBridge = createBridgeServer({
      port: 0,
      callRenderer: async () => ({ ok: true, data: { ok: true, token: 'LEAKED' } })
    });
    const leakStarted = await leakBridge.start();
    try {
      const blocked = await requestJson({
        port: leakStarted.port,
        method: 'POST',
        pathName: '/bridge/act',
        headers: { 'x-bridge-secret': leakBridge.secret },
        body: { action: 'toggle' }
      });
      assert.equal(blocked.status, 500);
      assert.equal(blocked.json.code, 'sanitization-blocked');
      assert.equal(blocked.text.includes('LEAKED'), false);
    } finally {
      await leakBridge.close();
    }

    await bridge.close();
    bridge = null;
    assert.equal(fs.existsSync(discoveryPath), false);
  } finally {
    if (bridge) await bridge.close();
    await new Promise((resolve) => occupied.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderer-handlers：幂等播控、seek 校验、未登录拦截、tracksPlay 匹配与歌单导入追踪', async () => {
  let currentPos = 0;
  let isPlayingNow = false;
  const mockSound = {
    playing: () => isPlayingNow,
    seek: (t) => {
      if (typeof t === 'number') currentPos = t;
      return currentPos;
    },
    duration: () => 120,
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

  const track1 = { id: 10, name: 'Song 1', ar: [{ name: 'A1' }], al: { name: 'Al1' }, dt: 120000 };
  const track2 = { id: 20, name: 'Song 2', ar: [{ name: 'A2' }], al: { name: 'Al2' }, dt: 180000 };

  const playerCore = {
    play: false,
    isPlay: false,
    playMusic: track1,
    volume: 0.7,
    userPlayIntent: false,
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
    increaseVolume: (s) => (playerCore.volume = Math.min(1, playerCore.volume + s)),
    decreaseVolume: (s) => (playerCore.volume = Math.max(0, playerCore.volume - s)),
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
      const idx = playlistStore.playList.findIndex((s) => s.id === song.id);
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
      playlistStore.playList = playlistStore.playList.filter((s) => s.id !== id);
    }
  };

  const favSet = new Set();
  const favoriteStore = {
    isFavorite: (id) => favSet.has(id),
    addToFavorite: async (id) => favSet.add(id),
    removeFromFavorite: async (id) => favSet.delete(id)
  };

  let loggedInState = { isLoggedIn: false, loginType: null, hasToken: false, user: null };
  const userStore = { user: null, loginType: null, playList: [] };

  const reqFn = Object.assign(
    async (cfg) => {
      if (cfg.url === '/playlist/import/task/status') {
        return { data: { code: 200, data: { tasks: [{ status: 'COMPLETE', succCount: 2 }] } } };
      }
      return { data: { code: 404 } };
    },
    {
      get: async () => ({ data: { code: 404 } }),
      post: async (url) => {
        if (url === '/playlist/import/name/task/create') {
          return { data: { code: 200, data: { taskId: 'task_99' } } };
        }
        return { data: { code: 500 } };
      }
    }
  );
  const h = createRendererHandlers({
    getStores: () => ({ playerCore, playlistStore, userStore, favoriteStore }),
    audioService: mockAudioService,
    checkLoginStatus: () => loggedInState,
    hasPermission: () => loggedInState.isLoggedIn && loggedInState.loginType !== 'uid',
    getUserPlaylist: async () => ({
      data: {
        playlist: [
          { id: 500, name: '我喜欢的音乐', specialType: 5, trackCount: 3, creator: { userId: 7 } },
          { id: 501, name: '别人歌单', trackCount: 9, subscribed: true, creator: { userId: 99 } }
        ]
      }
    }),
    getMusicDetail: async () => ({ data: { songs: [] } }),
    getSearch: async ({ keywords }) => {
      if (keywords.includes('MatchMe')) {
        return {
          data: {
            result: {
              songs: [
                { id: 9001, name: 'MatchMe', ar: [{ name: 'Singer' }], al: { name: 'Alb' }, dt: 200000 }
              ]
            }
          }
        };
      }
      return { data: { result: { songs: [] } } };
    },
    request: reqFn,
    sanitize,
    storage: null
  });

  // 幂等 play / pause
  const p1 = await h.act({ action: 'play' });
  assert.equal(p1.data.playing, true);
  assert.equal(p1.data.changed, true);
  const p2 = await h.act({ action: 'play' });
  assert.equal(p2.data.playing, true);
  assert.equal(p2.data.changed, false);

  const pa1 = await h.act({ action: 'pause' });
  assert.equal(pa1.data.playing, false);
  assert.equal(pa1.data.changed, true);
  const pa2 = await h.act({ action: 'pause' });
  assert.equal(pa2.data.playing, false);
  assert.equal(pa2.data.changed, false);

  // seek 边界校验
  const badSeek = await h.seek({ position: 999 });
  assert.equal(badSeek.ok, false);
  assert.equal(badSeek.status, 400);
  const okSeek = await h.seek({ position: 42.5 });
  assert.equal(okSeek.ok, true);
  assert.equal(okSeek.data.position, 42.5);

  // Alger 洗牌按队列索引定位当前歌曲，即使该索引已经与播放器状态不一致。
  playerCore.playMusic = track2;
  playlistStore.playMode = 1;
  playlistStore.playListIndex = 0;
  playlistStore.togglePlayMode = async () => {
    playlistStore.playMode = (playlistStore.playMode + 1) % 3;
    if (playlistStore.playMode === 2) {
      if (playlistStore.playListIndex === 1) playlistStore.playList.reverse();
      playlistStore.playListIndex = 0;
    } else {
      playlistStore.playList = [track1, track2];
    }
  };
  const setPlay = playlistStore.setPlay;
  playlistStore.setPlay = () => assert.fail('切换模式不应重新播放');
  assert.equal((await h.act({ action: 'mode' })).data.playMode, 2);
  assert.equal(playlistStore.playList[playlistStore.playListIndex], track2);
  assert.equal((await h.act({ action: 'mode' })).data.playMode, 0);
  assert.equal(playlistStore.playList[playlistStore.playListIndex], track2);
  assert.equal(playerCore.playMusic, track2);
  assert.equal(currentPos, 42.5);
  assert.equal(isPlayingNow, false);
  playerCore.setIsPlay(true);
  isPlayingNow = true;
  assert.equal((await h.act({ action: 'mode' })).data.playMode, 1);
  assert.equal((await h.act({ action: 'mode' })).data.playMode, 2);
  assert.equal(playerCore.playMusic, track2);
  assert.equal(currentPos, 42.5);
  assert.equal(isPlayingNow, true);
  await h.act({ action: 'next' });
  assert.equal(playerCore.playMusic, track1);
  playlistStore.setPlay = setPlay;

  // 未登录 /user/playlists 返回 not-logged-in
  const unauth = await h.userPlaylists();
  assert.equal(unauth.ok, false);
  assert.equal(unauth.code, 'not-logged-in');

  // 仅 UID 登录同样拦截
  loggedInState = { isLoggedIn: true, loginType: 'uid', hasToken: false, user: { userId: 7 } };
  userStore.user = { userId: 7, nickname: 'UidOnly' };
  const uidBlocked = await h.userPlaylists();
  assert.equal(uidBlocked.ok, false);
  assert.equal(uidBlocked.code, 'not-logged-in');

  // 完整登录读取歌单并导入追踪
  loggedInState = { isLoggedIn: true, loginType: 'qr', hasToken: true, user: { userId: 7, nickname: 'Tester' } };
  const myLists = await h.userPlaylists();
  assert.equal(myLists.ok, true);
  assert.equal(myLists.data.playlists.length, 2);

  const imp = await h.playlistImport({
    playlistName: 'QQ Import',
    tracks: [{ name: 'A', artist: 'B', album: 'C' }]
  });
  assert.equal(imp.ok, true);
  assert.equal(imp.data.taskId, 'task_99');

  const impStat = await h.playlistImportStatus({ taskId: 'task_99' });
  assert.equal(impStat.ok, true);
  assert.equal(impStat.data.status, 'success');
  assert.equal(impStat.data.successCount, 2);

  // tracksPlay 诚实返回 matched / unmatchedCount
  const tp = await h.tracksPlay({
    tracks: [
      { name: 'MatchMe', artist: 'Singer', dur: 200 },
      { name: 'UnmatchedSongXYZ', artist: 'Nobody', dur: 100 }
    ]
  });
  assert.equal(tp.ok, true);
  assert.equal(tp.data.matched, 1);
  assert.equal(tp.data.total, 2);
  assert.equal(tp.data.unmatchedCount, 1);
  playlistStore.setPlay = async () => false;
  const failedPlay = await h.tracksPlay({ tracks: [{ name: 'MatchMe', artist: 'Singer' }] });
  assert.equal(failedPlay.ok, false);
  assert.equal(failedPlay.code, 'track-playback-failed');
  playlistStore.setPlay = setPlay;
});

test('prepare-bridged-app 补丁与 ASAR integrity 计算幂等性', async () => {
  const mod = await import('../alger-bridge/prepare-bridged-app.mjs');
  const { computeIntegrity } = require('../alger-bridge/asar');

  const mainSample = '"use strict";\ninitializeShortcuts(mainWindow);\n  initializeRemoteControl(mainWindow);\n  setupUpdateHandlers(mainWindow);';
  const patchedMain = mod.patchMainIndex(mainSample);
  assert.match(patchedMain, /initializeLanRemoteBridge/);
  assert.match(patchedMain, /installProcessStdioGuard\(process\)/);
  assert.ok(patchedMain.startsWith('"use strict";\nrequire("./alger-bridge/main-server.js").installProcessStdioGuard(process);'));
  assert.equal(mod.patchMainIndex(patchedMain), patchedMain);

  const preloadSample = 'if (process.contextIsolated) {\n  electron.contextBridge.exposeInMainWorld("ipcRenderer", ipc);\n} else {\n  window.ipcRenderer = ipc;\n}';
  const patchedPreload = mod.patchPreloadIndex(preloadSample);
  assert.match(patchedPreload, /exposeInMainWorld\("algerBridge"/);
  assert.equal(mod.patchPreloadIndex(patchedPreload), patchedPreload);

  const htmlSample = '<html><body><div id="app"></div></body></html>';
  const patchedHtml = mod.patchRendererHtml(htmlSample);
  assert.match(patchedHtml, /alger-bridge-renderer\.js/);
  assert.equal(mod.patchRendererHtml(patchedHtml), patchedHtml);

  const emptyIntegrity = computeIntegrity(Buffer.alloc(0));
  assert.equal(emptyIntegrity.algorithm, 'SHA256');
  assert.equal(emptyIntegrity.blocks.length, 1);

  // 固定可复用运行时路径不得使用随机片段
  assert.equal(typeof mod.DEFAULT_FIXED_RUNTIME_DIR, 'string');
  assert.ok(mod.DEFAULT_FIXED_RUNTIME_DIR.includes('alger-bridged-runtime'));
  assert.equal(mod.getRecommendedRuntimeDir(), mod.DEFAULT_FIXED_RUNTIME_DIR);
  await assert.rejects(
    () => Promise.resolve().then(() => mod.prepareIsolatedRuntime({ runtimeDir: '' })),
    /non-empty fixed directory/
  );
});

test('installProcessStdioGuard：吞掉 stdout/stderr 的 EPIPE/流销毁异常，防止主进程弹错误框卡死桥接', () => {
  const { Console } = require('node:console');
  const makeStream = (code) => ({
    write() {
      const err = new Error('stdio failure: ' + code);
      err.code = code;
      throw err;
    },
    on() {},
    removeListener() {}
  });
  const fakeStdout = makeStream('EPIPE');
  const fakeStderr = makeStream('ERR_STREAM_DESTROYED');
  const fakeProc = { stdout: fakeStdout, stderr: fakeStderr };
  installProcessStdioGuard(fakeProc);
  const fakeConsole = new Console(fakeStdout, fakeStderr);
  assert.doesNotThrow(() => fakeConsole.log('probe line'));
  assert.doesNotThrow(() => fakeConsole.error('probe error'));
  assert.equal(fakeStdout.__lanRemoteStdioGuard, true);
  assert.equal(fakeStderr.__lanRemoteStdioGuard, true);
  // 幂等调用不得重复包裹或破坏其它错误
  installProcessStdioGuard(fakeProc);
  assert.doesNotThrow(() => fakeConsole.log('probe line 2'));

  const nonEpipe = makeStream('EIO');
  installProcessStdioGuard({ stdout: nonEpipe, stderr: null });
  assert.throws(() => nonEpipe.write('x'), /stdio failure: EIO/);
});

function createSyntheticOfficialAsar(outputPath, extraFiles = {}) {
  const { computeIntegrity } = require('../alger-bridge/asar');
  const files = {
    'package.json': JSON.stringify({ name: 'alger-music-player', version: '5.1.0' }),
    'out/main/index.js':
      'const electron = require("electron");\ninitializeRemoteControl(mainWindow);\n',
    'out/preload/index.js':
      'if (process.contextIsolated) {\n  electron.contextBridge.exposeInMainWorld("ipcRenderer", ipc);\n} else {\n  window.ipcRenderer = ipc;\n}\n',
    'out/renderer/index.html': '<html><body><div id="app"></div></body></html>',
    'out/renderer/assets/index-demo.js':
      'function AudioService(){} const stores=["playerCore","user"]; const audioService=new AudioService(); const request={}; const pinia={}; const checkLoginStatus=()=>{}; const hasPermission=()=>{}; const getUserPlaylist=()=>{}; const getMusicDetail=()=>{}; const getSearch=()=>{}; const usePlayerStore=()=>{}; const usePlayerCoreStore=()=>{}; const useUserStore=()=>{};\n' +
      'export { audioService, request, pinia, checkLoginStatus, hasPermission, getUserPlaylist, getMusicDetail, getSearch, usePlayerStore, usePlayerCoreStore, useUserStore };',
    ...extraFiles
  };

  const rootMeta = { files: {} };
  const chunks = [];
  let cursor = 0;

  for (const [relPath, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const parts = relPath.split('/').filter(Boolean);
    let cur = rootMeta;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur.files[parts[i]]) cur.files[parts[i]] = { files: {} };
      cur = cur.files[parts[i]];
    }
    cur.files[parts[parts.length - 1]] = {
      size: buf.length,
      offset: String(cursor),
      integrity: computeIntegrity(buf)
    };
    chunks.push(buf);
    cursor += buf.length;
  }

  const jsonBuf = Buffer.from(JSON.stringify(rootMeta), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const headerSize = 8 + jsonBuf.length + pad;
  const headerBuf = Buffer.alloc(8 + headerSize, 0);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerSize, 4);
  headerBuf.writeUInt32LE(headerSize - 4, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.concat([headerBuf, ...chunks]));
}

function sha256OfFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('install-patch：--apply 自动备份与幂等重打、--restore 哈希一致还原、--status 查询', async () => {
  const mod = await import('../alger-bridge/install-patch.mjs');
  const { readAsarArchive, readAsarFile, listAsarFiles } = require('../alger-bridge/asar');
  const { spawnSync } = require('node:child_process');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-patch-ok-'));
  try {
    const exePath = path.join(tmpDir, 'AlgerMusicPlayer.exe');
    fs.writeFileSync(exePath, 'FAKE_EXE_DO_NOT_TOUCH');
    const exeHashBefore = sha256OfFile(exePath);

    const appAsar = path.join(tmpDir, 'resources', 'app.asar');
    const backupAsar = path.join(tmpDir, 'resources', 'app.asar.official.bak');
    createSyntheticOfficialAsar(appAsar);
    const officialHash = sha256OfFile(appAsar);
    const officialSize = fs.statSync(appAsar).size;

    // 1) 初始状态：未打补丁、无备份
    const s0 = await mod.getPatchStatus({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(s0.dirExists, true);
    assert.equal(s0.appAsarExists, true);
    assert.equal(s0.appAsarValid, true);
    assert.equal(s0.patched, false);
    assert.equal(s0.backupExists, false);
    assert.equal(s0.appAsarSha256, officialHash);
    assert.equal(s0.processRunning, false);

    // 2) 首次 --apply：创建备份并生成合法桥接 ASAR
    const r1 = await mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(r1.ok, true);
    assert.equal(r1.backupCreated, true);
    assert.equal(r1.backupSha256, officialHash);
    assert.equal(r1.backupSize, officialSize);
    assert.equal(fs.existsSync(backupAsar), true);
    assert.equal(sha256OfFile(backupAsar), officialHash);
    assert.notEqual(sha256OfFile(appAsar), officialHash);
    assert.equal(sha256OfFile(exePath), exeHashBefore);

    const bridgedArchive = readAsarArchive(appAsar);
    const bridgedFiles = listAsarFiles(bridgedArchive);
    assert.ok(bridgedFiles.includes('out/main/alger-bridge/main-server.js'));
    assert.ok(bridgedFiles.includes('out/renderer/alger-bridge-renderer.js'));
    const bridgedMain = readAsarFile(bridgedArchive, 'out/main/index.js').toString('utf8');
    assert.match(bridgedMain, /initializeLanRemoteBridge/);
    assert.match(bridgedMain, /installProcessStdioGuard\(process\)/);
    assert.ok(bridgedMain.indexOf('installProcessStdioGuard(process)') < bridgedMain.indexOf('initializeRemoteControl(mainWindow);'));
    assert.equal(JSON.parse(readAsarFile(bridgedArchive, 'package.json').toString('utf8')).version, '5.1.0');

    // 3) 重复 --apply 幂等：从 .official.bak 重建，备份不被改写
    const r2 = await mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(r2.ok, true);
    assert.equal(r2.backupCreated, false);
    assert.equal(sha256OfFile(backupAsar), officialHash);

    const s1 = await mod.getPatchStatus({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(s1.patched, true);
    assert.equal(s1.bridgeComplete, true);
    assert.equal(s1.backupExists, true);
    assert.equal(s1.backupValid, true);
    assert.equal(s1.matchesOfficialBackup, false);

    // 4) CLI --status --json 输出合法 JSON
    const cliStatus = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../alger-bridge/install-patch.mjs'), '--status', '--json', '--alger-dir', tmpDir],
      { encoding: 'utf8' }
    );
    assert.equal(cliStatus.status, 0);
    const statusJson = JSON.parse(cliStatus.stdout);
    assert.equal(statusJson.patched, true);
    assert.equal(statusJson.backupExists, true);
    assert.equal(statusJson.backupSha256, officialHash);

    // 5) --restore 默认保留官方备份，字节与哈希与原版完全一致
    const resRestore = await mod.restorePatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(resRestore.ok, true);
    assert.equal(resRestore.backupDeleted, false);
    assert.equal(resRestore.restoredSha256, officialHash);
    assert.equal(sha256OfFile(appAsar), officialHash);
    assert.equal(fs.statSync(appAsar).size, officialSize);
    assert.equal(fs.existsSync(backupAsar), true);

    const s2 = await mod.getPatchStatus({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(s2.patched, false);
    assert.equal(s2.matchesOfficialBackup, true);

    // 6) --restore --delete-backup 可选清理备份
    await mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    const resDel = await mod.restorePatch({
      algerDir: tmpDir,
      deleteBackup: true,
      isAlgerRunning: () => false
    });
    assert.equal(resDel.backupDeleted, true);
    assert.equal(sha256OfFile(appAsar), officialHash);
    assert.equal(fs.existsSync(backupAsar), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-patch：拦截运行中进程、拒绝无备份已补丁覆盖、拒绝损坏 ASAR', async () => {
  const mod = await import('../alger-bridge/install-patch.mjs');
  const { spawnSync } = require('node:child_process');

  // 1) tasklist 解析器单元测试
  assert.equal(
    await mod.isAlgerProcessRunning({
      platform: 'win32',
      execFileSyncFn: () => '"AlgerMusicPlayer.exe","4512","Console","1","120,000 K"\r\n'
    }),
    true
  );
  assert.equal(
    await mod.isAlgerProcessRunning({
      platform: 'win32',
      execFileSyncFn: () => 'INFO: No tasks are running which match the specified criteria.\r\n'
    }),
    false
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-patch-guard-'));
  try {
    const appAsar = path.join(tmpDir, 'resources', 'app.asar');
    const backupAsar = path.join(tmpDir, 'resources', 'app.asar.official.bak');
    createSyntheticOfficialAsar(appAsar);
    const initialHash = sha256OfFile(appAsar);

    // 2) 运行中进程拦截拒绝（--apply 与 --restore 均拒绝且不改动文件）
    await assert.rejects(
      () => mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => true }),
      (err) => err.code === 'PROCESS_RUNNING' && /检测到 AlgerMusicPlayer 正在运行/.test(err.message)
    );
    await assert.rejects(
      () => mod.restorePatch({ algerDir: tmpDir, isAlgerRunning: () => true }),
      (err) => err.code === 'PROCESS_RUNNING' && /检测到 AlgerMusicPlayer 正在运行/.test(err.message)
    );
    assert.equal(sha256OfFile(appAsar), initialHash);
    assert.equal(fs.existsSync(backupAsar), false);

    // 3) 无备份但当前 app.asar 已打过桥接补丁 -> 拒绝创建备份或覆盖
    createSyntheticOfficialAsar(appAsar, {
      'out/main/alger-bridge/main-server.js': '// already patched'
    });
    const patchedNoBakHash = sha256OfFile(appAsar);
    await assert.rejects(
      () => mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false }),
      (err) => err.code === 'ALREADY_PATCHED_NO_BACKUP' && /缺少官方备份/.test(err.message)
    );
    assert.equal(fs.existsSync(backupAsar), false);
    assert.equal(sha256OfFile(appAsar), patchedNoBakHash);

    // 4) 坏 app.asar 拒绝破坏原文件且不创建备份
    fs.writeFileSync(appAsar, 'CORRUPTED_NOT_AN_ASAR_ARCHIVE_0123456789');
    const badHash = sha256OfFile(appAsar);
    await assert.rejects(
      () => mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false }),
      (err) => err.code === 'INVALID_ASAR'
    );
    assert.equal(fs.existsSync(backupAsar), false);
    assert.equal(sha256OfFile(appAsar), badHash);

    // 5) 坏 .official.bak 拒绝破坏当前 app.asar（无论是 --apply 还是 --restore）
    createSyntheticOfficialAsar(appAsar);
    const validAppHash = sha256OfFile(appAsar);
    fs.writeFileSync(backupAsar, 'BROKEN_BACKUP_ASAR_BYTES');
    await assert.rejects(
      () => mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false }),
      (err) => err.code === 'INVALID_BACKUP_ASAR'
    );
    await assert.rejects(
      () => mod.restorePatch({ algerDir: tmpDir, isAlgerRunning: () => false }),
      (err) => err.code === 'INVALID_BACKUP_ASAR'
    );
    assert.equal(sha256OfFile(appAsar), validAppHash);

    // 6) CLI 缺失目录或进程运行拦截均返回非 0 退出码
    const missingDir = path.join(tmpDir, 'non-existent-dir');
    const cliFail = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../alger-bridge/install-patch.mjs'), '--apply', '--alger-dir', missingDir],
      { encoding: 'utf8' }
    );
    assert.notEqual(cliFail.status, 0);
    assert.match(cliFail.stderr, /未找到|检测到 AlgerMusicPlayer 正在运行/);

    const cliBadArgs = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../alger-bridge/install-patch.mjs'), '--unknown-flag'],
      { encoding: 'utf8' }
    );
    assert.notEqual(cliBadArgs.status, 0);
    assert.match(cliBadArgs.stderr, /未知参数/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-patch：在临时复制的真实官方 app.asar 样本上验证完整补丁与还原（不触碰安装目录）', async (t) => {
  const installedAsar = 'D:\\Program Files\\AlgerMusicPlayer\\resources\\app.asar';
  const officialBackup = installedAsar + '.official.bak';
  const officialAsarSrc = fs.existsSync(officialBackup) ? officialBackup : installedAsar;
  if (!fs.existsSync(officialAsarSrc)) {
    t.skip('Official AlgerMusicPlayer app.asar not present on this machine');
    return;
  }

  const mod = await import('../alger-bridge/install-patch.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-real-asar-'));
  try {
    const resDir = path.join(tmpDir, 'resources');
    fs.mkdirSync(resDir, { recursive: true });
    const copiedAsar = path.join(resDir, 'app.asar');
    fs.copyFileSync(officialAsarSrc, copiedAsar);
    const origHash = sha256OfFile(copiedAsar);

    const applied = await mod.applyPatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(applied.ok, true);
    assert.equal(applied.backupCreated, true);
    assert.equal(applied.backupSha256, origHash);
    assert.equal(applied.patched, true);
    assert.equal(applied.bridgeComplete, true);

    const restored = await mod.restorePatch({ algerDir: tmpDir, isAlgerRunning: () => false });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredSha256, origHash);
    assert.equal(sha256OfFile(copiedAsar), origHash);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
