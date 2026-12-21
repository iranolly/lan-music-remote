'use strict';

const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('./index');
const { createQQWebAdapter } = require('./platform/qq-web');
const { createQQWebService } = require('./qq-web-service');
const { createNeteaseWeb } = require('./platform/netease-web');
const createWin32 = require('./platform/win32');
const { SITES, chromeProfiles, chromeProfileExists, openChromePlayer } = require('./chrome-players');
const { playlistNetease } = require('./playlist');
const { checkForUpdate } = require('./update-check');

// 页面明确处于“无曲目/未登录”等安静状态时不是未知状态：QQ 官网在尚无当前曲目时
// 会返回 known:false + code:'no-track'，不能因此阻断另一音源起播。
function isPageStateQuiet(st) {
  if (!st || st.playing !== false) return false;
  if (st.known === true || st.loggedIn === false) return true;
  return ['no-track', 'not-started', 'login-required', 'needs-user-gesture'].includes(st.code);
}

function createChromeService(options = {}) {
  const osPlatform = options.osPlatform || process.platform;
  const sessions = {};
  const profileDir = chromeProfiles({ platform: osPlatform }).qq;
  const profileExists = typeof options.profileExists === 'function'
    ? options.profileExists
    : source => chromeProfileExists(source, { platform: osPlatform });
  const ne = createNeteaseWeb(() => sessions.netease, { allowFirstPlayClick: true });
  const adapter = createQQWebAdapter({
    enabled: true, platform: osPlatform, profileDir, executablePath: 'Google Chrome',
    muteAudio: false, preserveDocument: true, autoReconnect: false, allowPageRecovery: false,
    bootstrapEmptyQueue: true, extraControls: true, requireObservedAutoplayBlock: true,
    allowOfficialPromptClick: true,
    sessionFactory: async () => {
      const session = sessions.qq;
      if (!session?.isAlive()) {
        throw Object.assign(new Error('请在电脑打开 QQ 音乐专用 Chrome 窗口'), { code: 'player-not-running' });
      }
      return { ...session, close: async () => {} };
    }
  });
  const qqWeb = createQQWebService({
    enabled: true, adapter, mode: 'visible', extraControls: true, requireObservedAutoplayBlock: true,
    officialPromptClick: true
  });
  const audioDriver = osPlatform === 'win32' ? createWin32({
    root: path.join(__dirname, '..'),
    serial: fn => fn(),
    run: (cmd, args, timeout) => new Promise(resolve => {
      execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => resolve({ err, stdout }));
    })
  }) : null;

  async function waitForSourceSilent(source, opts) {
    const session = sessions[source === 'ne' ? 'netease' : 'qq'];
    if (!session?.isAlive()) return { ok: true, confirmation: 'no-session' };
    if (audioDriver) return audioDriver.waitForSourceSilent(source, { ...opts, rootPid: session.info().pid });
    // macOS 没有复用 Windows 的系统默认输出音频采样，也不添加额外原生驱动依赖。
    // 这里只依据官网页面状态做两次读回，确认“页面已暂停且进度不动”；这不是系统输出静音采样，
    // 不能把结果表述为 macOS 系统音量/音频会话证据。未知状态不能当作静音。
    const read = source === 'ne' ? ne.status : qqWeb.status;
    const before = await read();
    await delay(350);
    const after = await read();
    return {
      ok: isPageStateQuiet(before) && isPageStateQuiet(after) && before.position === after.position,
      confirmation: 'page-state',
      systemAudioVerified: false
    };
  }

  const platform = {
    id: osPlatform, label: 'Chrome 网页播放器', chrome: true,
    neStatus: ne.status,
    neAct: ne.act,
    setVolume: (source, volume) => ne.setVolume(volume),
    seek: ne.seek,
    getQueue: ne.queue,
    actQueue: (action, body) => {
      if (action === 'play') return ne.queuePlay(Number(body.index));
      if (action === 'add-next') return ne.queueAddNext(body.id !== undefined ? body.id : (body.track && body.track.id));
      if (action === 'move') return ne.queueMove(Number(body.from), Number(body.to));
      return { ok: false, status: 501, error: '网易云网页队列支持查看、点播、添加到下一首和调整顺序' };
    },
    getMine: ne.mine,
    getPlaylist: (_, id, { account } = {}) => account ? ne.playlist(id) : { ok: false, fallbackToPublic: true },
    nePlaybackGate: async action => {
      const state = await ne.status();
      return action === 'toggle' && state.playing ? { ok: true, pauses: true } : ne.playbackGate(state);
    },
    playTrack: id => ne.playItem('song', id),
    playPlaylist: async (source, id, { index, account } = {}) => {
      if (index === undefined) return { ...await ne.playItem('playlist', id), mode: 'play', source: 'netease-web' };
      let playlist;
      if (account) {
        const result = await ne.playlist(id);
        if (!result.ok) return result;
        playlist = result.playlist;
      } else {
        playlist = await playlistNetease(id, { fetchJson: options.fetchJson });
      }
      const song = playlist.songs[index];
      if (!song) return { ok: false, status: 400, code: 'invalid-index', error: '歌曲序号超出歌单范围' };
      // 点歌单里的任意一首都要用整张歌单替换当前官网队列，并从点击的这首开始。
      // 官网“播放全部”先完成整队替换，再由队列点播切到目标曲；全部走现有官方按钮/队列操作并读回核实。
      const replaced = await ne.playItem('playlist', id);
      if (!replaced || !replaced.ok) return { ...(replaced || {}), mode: 'play', source: 'netease-web' };
      if (index === 0) {
        return { ...replaced, mode: 'play', source: 'netease-web', index: 0, queueReplaced: true };
      }
      const jumped = await ne.queuePlay(index);
      if (!jumped || !jumped.ok) return { ...(jumped || {}), mode: 'play', source: 'netease-web', index };
      return { ...jumped, mode: 'play', source: 'netease-web', index, queueReplaced: true };
    },
    waitForSourceSilent,
    caps: async () => ({
      os: osPlatform, label: 'Chrome 网页播放器', chrome: true,
      silenceCheck: osPlatform === 'win32' ? 'system-output-probe' : 'page-state-only',
      ne: {
        webPlayer: true, playlistOpen: true, playlistPlay: true, trackPlay: true,
        accountPlaylists: true, queue: true, mode: true, volume: true, favorite: true, seek: true, timeline: true, transport: true
      },
      qq: { volume: true, favorite: true }
    })
  };
  const updateCheckOption = options.updateCheck === false
    ? false
    : (typeof options.updateCheck === 'function' ? options.updateCheck : checkForUpdate);
  const app = createServer({
    ...options,
    platform,
    qqWeb,
    sourceWatch: true,
    updateCheck: updateCheckOption,
    updatePlatform: osPlatform
  });
  let closed = false;
  const openingSources = new Map();

  function openSource(source) {
    if (closed) return Promise.resolve({ source, ok: false, code: 'closed', error: '服务正在退出' });
    if (sessions[source]?.isAlive()) return Promise.resolve({ source, ok: true, reused: true });
    if (openingSources.has(source)) return openingSources.get(source);
    const opening = (async () => {
      let session = null;
      try {
        const openPlayer = options.openPlayer || (src => openChromePlayer(src, {
          allowInputClick: true,
          // 已有专用配置（已完成首次电脑端登录）后的正常启动/重开不抢当前前台焦点；
          // 首次启动与 start-chrome-login 登录入口仍按普通可见方式打开。
          nonActivating: chromeProfileExists(src, { platform: osPlatform })
        }));
        session = await openPlayer(source);
        if (closed) {
          try { await session.close(); } catch {}
          return { source, ok: false, code: 'closed', error: '服务正在退出' };
        }
        sessions[source] = session;
        if (source === 'qq') {
          const started = await adapter.start();
          if (!started || started.ok !== true) {
            delete sessions[source];
            try { await session.close(); } catch {}
            throw Object.assign(new Error((started && started.error) || 'QQ 音乐专用窗口尚未就绪'), {
              code: (started && started.code) || 'browser-start-failed'
            });
          }
        }
        return { source, ok: true };
      } catch (error) {
        if (session && sessions[source] === session) {
          delete sessions[source];
          try { await session.close(); } catch {}
        }
        return { source, ok: false, code: (error && error.code) || 'reopen-failed', error: (error && error.message) || '专用窗口启动失败' };
      }
    })().finally(() => { openingSources.delete(source); });
    openingSources.set(source, opening);
    return opening;
  }

  function openPlayers() {
    if (closed) return Promise.resolve([]);
    return Promise.all(Object.keys(SITES).map(source => openSource(source)));
  }

  async function reopenPlayer(source) {
    if (!Object.hasOwn(SITES, source)) {
      return { source, ok: false, code: 'invalid-source', error: '只允许重开网易云或 QQ 音乐专用窗口' };
    }
    if (closed) return { source, ok: false, code: 'closed', error: '服务正在退出' };
    if (sessions[source]?.isAlive()) return { source, ok: true, reused: true };
    if (!profileExists(source)) {
      return { source, ok: false, code: 'profile-required', error: '专用 Chrome 配置不存在，请先在电脑打开并完成登录' };
    }
    const result = await openSource(source);
    return result.ok
      ? { source, ok: true, reused: false, opened: true }
      : { source, ok: false, code: result.code || 'reopen-failed', error: result.error || '专用窗口重开失败，请稍后重试' };
  }

  async function close() {
    closed = true;
    await Promise.allSettled([...openingSources.values()]);
    await app.close();
    await Promise.allSettled(Object.values(sessions).map(session => session.close()));
  }

  platform.reopenPlayer = reopenPlayer;
  return { ...app, openPlayers, reopenPlayer, close };
}

async function main() {
  if (!['win32', 'darwin'].includes(process.platform)) throw new Error('专用 Chrome 播放器支持 Windows 和 macOS');
  const service = createChromeService();
  const { host, port, pairCode } = await service.start();
  console.log(`手机和电脑连接同一个 Wi-Fi 后，访问 http://${host}:${port}/，配对码 ${pairCode}`);
  const terminal = readline.createInterface({ input: process.stdin });
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    terminal.close();
    await service.close();
  }
  function handleSignal() {
    void shutdown().finally(() => process.exit(0));
  }
  async function open() {
    for (const result of await service.openPlayers()) {
      const name = SITES[result.source].name;
      console.log(result.ok ? `${name}专用 Chrome 窗口已就绪。首次使用请在官网扫码。` : `${name}：${result.error}`);
    }
  }
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  // macOS 关闭终端窗口/标签页会发送 SIGHUP；只关闭本项目启动的专用 Chrome 会话。
  process.once('SIGHUP', handleSignal);
  terminal.on('line', line => {
    if (line.trim() === 'r') void open();
    if (line.trim() === 'q') void shutdown();
  });
  console.log('输入 r 后回车可重新打开已关闭的专用窗口，输入 q 后回车可退出。');
  void service.checkUpdate().then(info => {
    if (info && info.ok === true && info.updateAvailable === true && info.message) {
      console.log(info.message);
    }
  }).catch(() => {});
  await open();
}

module.exports = { createChromeService, isPageStateQuiet };
if (require.main === module) main().catch(error => {
  console.error(error.code === 'EADDRINUSE'
    ? `端口 ${error.port || process.env.PORT || 8787} 已被占用。本程序不会关闭或干扰现有服务。`
    : error.message);
  process.exitCode = 1;
});
