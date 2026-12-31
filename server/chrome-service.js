'use strict';

const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('./index');
const { createQQWebAdapter } = require('./platform/qq-web');
const { createQQWebService } = require('./qq-web-service');
const { createNeteaseWeb } = require('./platform/netease-web');
const { createKaraoke } = require('./karaoke');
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
  const karaoke = createKaraoke({
    getSession: source => sessions[source === 'ne' ? 'netease' : 'qq'],
    extensionDir: options.karaokeExtensionDir,
    afterCapture: source => restartSourceForKaraoke(source),
    recoverPlayback: source => resumeSourceAfterKaraokeFailure(source)
  });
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
  // Chrome tabCapture 在标签页已在播放时新开采集，会把音频切到静音的新管线上；
  // 通过对应官网自己的暂停/续播控件短暂重启一次声音输出，采集流才能收到当前播放的声音。
  const KARAOKE_PAUSE_GAP_MS = 250;
  async function restartSourceForKaraoke(source) {
    const readStatus = () => (source === 'ne' ? ne.status() : qqWeb.status());
    const before = await readStatus().catch(() => null);
    if (!before || before.playing !== true) return;
    const pause = source === 'ne' ? await ne.act('pause') : await qqWeb.act('pause');
    if (!pause || pause.ok !== true) {
      throw Object.assign(new Error('伴唱没能开启，请重试'), { code: 'restart-failed', expose: true });
    }
    await delay(KARAOKE_PAUSE_GAP_MS);
    // 用原地续播，不走手机按播放/首播门禁的回退路径（那会在未激活页面把当前曲从头重播）。
    const play = await (source === 'ne'
      ? ne.resumeInPlace()
      : qqWeb.act('play', { inPlace: true })).catch(() => null);
    if (!play || play.ok !== true || play.playing === false) {
      throw Object.assign(new Error('伴唱没能开启，播放已暂停，请点播放后再试'), {
        code: 'restart-failed', expose: true, pausedByUs: true
      });
    }
    const after = await readStatus().catch(() => null);
    if (!after || after.playing !== true) {
      throw Object.assign(new Error('伴唱没能开启，播放已暂停，请点播放后再试'), {
        code: 'restart-failed', expose: true, pausedByUs: true
      });
    }
  }
  async function resumeSourceAfterKaraokeFailure(source) {
    try {
      const result = source === 'ne'
        ? await ne.resumeInPlace()
        : await qqWeb.act('play', { inPlace: true });
      return Boolean(result && result.ok === true && result.playing !== false);
    } catch (_) {
      return false;
    }
  }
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
    // 页面状态已由 pause 动作确认暂停；这里只留一小段播放器缓冲衰减时间再读回。
    await delay(200);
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
      let targetIndex = 0;
      if (index !== undefined) {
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
        targetIndex = index;
      }
      // 网易云官网歌单页按分页只加载部分曲目（登录后约 20 首），官方“播放”按钮只会把当前页放进队列。
      // 先通过页面自身的播放器队列接口把整张歌单替换进官网队列，再用官网队列切到所点歌曲并读回核实。
      const replaced = await ne.replaceQueue(id);
      if (!replaced || !replaced.ok) return { ...(replaced || {}), mode: 'play', source: 'netease-web' };
      const meta = { mode: 'play', source: 'netease-web', queueReplaced: true };
      if (index !== undefined) meta.index = targetIndex;
      const jumped = await ne.queuePlay(targetIndex);
      if (!jumped || !jumped.ok) return { ...(jumped || {}), ...meta };
      return { ...jumped, ...meta };
    },
    waitForSourceSilent,
    karaokeStatus: () => karaoke.status(),
    karaokeSet: (source, on) => karaoke.set(source, on),
    caps: async () => ({
      os: osPlatform, label: 'Chrome 网页播放器', chrome: true,
      karaoke: karaoke.supported,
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
        karaoke.reset(source);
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
          karaoke.reset(source);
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

  function waitAtMost(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }
  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      await Promise.race([
        Promise.allSettled([...openingSources.values()]),
        waitAtMost(3000)
      ]);
      karaoke.resetAll();
      const activeSessions = Object.entries(sessions);
      for (const [source] of activeSessions) delete sessions[source];
      // 先关闭专用浏览器，确保退出服务时不会留下旧窗口继续播放声音，也不占住专用配置目录。
      await Promise.allSettled(activeSessions.map(async ([, session]) => {
        try {
          await Promise.race([Promise.resolve().then(() => session.close()), waitAtMost(7000)]);
        } catch {}
      }));
      try {
        await Promise.race([Promise.resolve().then(() => app.close()), waitAtMost(5000)]);
      } catch {}
    })();
    return closePromise;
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
    const forceExit = setTimeout(() => process.exit(0), 12000);
    if (typeof forceExit.unref === 'function') forceExit.unref();
    void shutdown().catch(() => {}).finally(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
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
    if (line.trim() === 'q') handleSignal();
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
