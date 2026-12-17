'use strict';
// Windows 播放器控制：网易云优先走受限 Alger 环回桥接；未桥接时兼容原版 Alger/官方 SMTC 与只读窗口探测。
// QQ 音乐走系统媒体会话（SMTC）；本文件不包含鼠标点击、键盘注入、焦点切换或界面按钮调用。
const path = require('path');

module.exports = function createWin32({ root, serial, run, env = process.env, alger = null, neSource: initialSource }) {
  const DRIVER = path.join(root, 'pc-driver', 'mc.exe');
  const SMTC = path.join(root, 'pc-driver', 'smtc.ps1');
  const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const NE_PROC = 'cloudmusic';
  const ALGER_PROC_RE = /^algermusicplayer$/i;
  const BRIDGE_UNRESPONSIVE_ERROR = 'Alger 桥接无响应，请在电脑上正常退出并重新打开 Alger';
  // SMTC session IDs are exact; do not use wildcards that could match a browser/other app.
  const SMTC_IDS = Object.freeze({
    qq: 'Tencent.QQMusic',
    ne: 'cloudmusic.exe',
    alger: 'AlgerMusicPlayer.exe'
  });

  const algerDisabledByEnv = env && (env.ALGER_DISABLED === '1' || env.ALGER_DISABLED === 'true');
  let neSource = ['auto', 'alger', 'official'].includes(initialSource)
    ? initialSource
    : algerDisabledByEnv
      ? 'official'
      : 'auto';

  function setNeSource(mode) {
    if (!['auto', 'alger', 'official'].includes(mode)) {
      return { ok: false, status: 400, code: 'invalid-source', error: 'neSource 必须是 auto、alger 或 official' };
    }
    neSource = mode;
    return { ok: true, neSource };
  }

  function getNeSource() {
    return neSource;
  }

  function hasLiveBridgeDiscovery() {
    if (!alger || neSource === 'official') return false;
    if (typeof alger.discover === 'function') {
      return Boolean(alger.discover());
    }
    return true;
  }

  function isBridged() {
    return hasLiveBridgeDiscovery();
  }

  function mc(args, timeout = 60000) {
    return serial(() => run(DRIVER, args, timeout));
  }
  function ps(script, args = [], timeout = 20000) {
    return serial(() => run(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], timeout));
  }
  async function mcJson(args, timeout) {
    const r = await mc(args, timeout);
    const line = (r.stdout || '').split(/\r?\n/).find((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function treePids(rootPid) {
    const root = Number(rootPid);
    if (!Number.isInteger(root) || root <= 0) return null;
    const arr = await mcJson(['pids', String(root)], 10000);
    if (!Array.isArray(arr)) return null;
    return [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  }

  // 暂停另一音源后，桥接/页面状态可能先变为暂停，默认输出端点仍会短暂输出音频缓冲。
  // 只有等到目标进程树的实际输出电平连续为静音后才允许开始新音源，避免切换时双响。
  async function waitForSourceSilent(source, options = {}) {
    const timeoutMs = Math.max(60, Math.min(3000, Number(options.timeoutMs) || 1200));
    const minSettleMs = Math.max(0, Math.min(timeoutMs, Number(options.minSettleMs) >= 0 ? Number(options.minSettleMs) : 260));
    const intervalMs = Math.max(10, Math.min(200, Number(options.intervalMs) || 25));
    const threshold = Number.isFinite(Number(options.threshold)) ? Math.max(0, Number(options.threshold)) : 0.01;
    let rootPid = Number(options.rootPid) || 0;
    if (source === 'qq') {
      if (rootPid <= 0) {
        return { ok: false, silent: false, code: 'audio-unverified', error: '无法定位 QQ 音乐播放窗口进程，已取消切换' };
      }
    } else if (source === 'ne') {
      try {
        const disc = alger && typeof alger.discover === 'function' ? alger.discover() : null;
        if (rootPid <= 0 && disc && Number(disc.pid) > 0) rootPid = Number(disc.pid);
      } catch (_) {}
      if (rootPid <= 0) {
        const wins = await listWindows();
        const w = pickLargestWindow(wins, (item) => item.proc === NE_PROC || ALGER_PROC_RE.test(String(item.proc || '')));
        if (w) rootPid = Number(w.pid) || 0;
      }
      if (rootPid <= 0) return { ok: true, silent: true, skipped: true, reason: 'no-process', waitedMs: 0 };
    } else {
      return { ok: true, silent: true, skipped: true, reason: 'unknown-source', waitedMs: 0 };
    }

    const started = Date.now();
    const pids = await treePids(rootPid);
    if (!pids) {
      return { ok: false, silent: false, code: 'audio-unverified', error: '无法读取前一音源的进程列表，已取消切换' };
    }
    const target = new Set(pids.length ? pids : [rootPid]);
    let peak = 0;
    let polls = 0;
    let silentStreak = 0;
    let sawAudioSession = false;
    for (;;) {
      const arr = await mcJson(['audio'], 10000);
      if (!Array.isArray(arr)) {
        return { ok: false, silent: false, code: 'audio-unverified', error: '无法读取默认输出设备的声音状态，已取消切换' };
      }
      const rows = arr.filter((x) => x && target.has(Number(x.pid)) && Number(x.state) === 1);
      if (rows.length > 0) sawAudioSession = true;
      peak = rows.reduce((m, x) => Math.max(m, Number(x.peak) || 0), 0);
      polls++;
      if (peak <= threshold) silentStreak++;
      else silentStreak = 0;
      const elapsed = Date.now() - started;
      if (elapsed >= minSettleMs && silentStreak >= 2) {
        return {
          ok: true,
          silent: true,
          source,
          rootPid,
          peak: Number(peak.toFixed(3)),
          waitedMs: elapsed,
          polls,
          sawAudioSession
        };
      }
      if (elapsed >= timeoutMs) break;
      await sleepMs(intervalMs);
    }
    return {
      ok: false,
      silent: false,
      code: 'audio-not-silent',
      error: source === 'qq'
        ? 'QQ 音乐暂停后仍有声音输出，已取消切换，请稍后重试'
        : '网易云暂停后仍有声音输出，已取消切换，请稍后重试',
      source,
      rootPid,
      peak: Number(peak.toFixed(3)),
      waitedMs: Date.now() - started,
      polls
    };
  }

  async function smtcStatus(filter) {
    const r = await ps(SMTC, ['status', filter], 20000);
    const line = (r.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
    try {
      const o = JSON.parse(line);
      return {
        ok: !!o.ok, title: o.title || '', artist: o.artist || '', status: o.status || 'Unknown',
        playing: o.status === 'Playing', position: Number(o.position || 0),
        duration: Number(o.duration || 0), seekable: !!o.seekable,
        transport: !!o.ok, sm: !!o.ok
      };
    } catch {
      return { ok: false, title: '', artist: '', status: 'Unknown', playing: false, position: 0, duration: 0, seekable: false, transport: false, sm: false, error: 'smtc' };
    }
  }

  async function smtcAct(filter, action) {
    const map = { toggle: 'toggle', play: 'play', pause: 'pause', next: 'next', prev: 'prev' };
    if (action === 'mode') return { ok: false, error: '客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已禁用）' };
    const a = map[action];
    if (!a) return { ok: false, error: 'unsupported' };
    const r = await ps(SMTC, [a, filter], 20000);
    const line = (r.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
    try {
      const o = JSON.parse(line);
      // smtc.ps1 reports ok=true even when the action itself failed; do not surface a false success.
      if (o && o.ok && o.actionOk === false) return { ...o, ok: false, error: o.error || 'SMTC action failed' };
      return o;
    } catch { return { ok: false, error: 'smtc' }; }
  }

  async function qqStatus() { return smtcStatus(SMTC_IDS.qq); }
  async function qqAct(action) {
    if (action === 'mode') return { ok: false, error: 'QQ 音乐客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已按无点击要求禁用）' };
    return smtcAct(SMTC_IDS.qq, action);
  }

  async function listWindows() {
    const list = await mcJson(['windows', '--all'], 20000);
    return Array.isArray(list) ? list : [];
  }

  function pickLargestWindow(list, matchFn) {
    const wins = list.filter((w) => w && matchFn(w) && Array.isArray(w.rect) && w.rect[2] > 300 && w.rect[3] > 200);
    if (!wins.length) return null;
    wins.sort((a, b) => (b.rect[2] * b.rect[3]) - (a.rect[2] * a.rect[3]));
    return wins[0];
  }

  async function neAudio(pid) {
    const arr = await mcJson(['audio'], 20000);
    if (!Array.isArray(arr) || !pid) return { active: false, peak: 0 };
    const s = arr.find((x) => x.pid === pid);
    return { active: !!s && s.state === 1, peak: s ? s.peak : 0 };
  }

  function splitTitle(title) {
    if (!title) return { title: '', artist: '' };
    const t = title.replace(/\s+-\s+/, ' - ');
    const i = t.lastIndexOf(' - ');
    if (i > 0) return { title: t.slice(0, i), artist: t.slice(i + 3) };
    return { title: t, artist: '' };
  }

  async function readUnbridgedAlgerStatus(preloadedWindows = null) {
    const sm = await smtcStatus(SMTC_IDS.alger);
    if (sm.ok) {
      return {
        ...sm,
        running: true,
        bridged: false,
        unbridged: true,
        client: 'alger',
        loggedIn: false,
        seekable: false,
        playMode: 0,
        queueCount: 0,
        queueLength: 0,
        queueIndex: 0,
        volume: 1,
        favorite: false,
        transport: true,
        sm: true,
        note: '检测到原版 AlgerMusicPlayer（未桥接），已降级为 SMTC 有限模式'
      };
    }

    const wins = preloadedWindows || (await listWindows());
    const w = pickLargestWindow(wins, (item) => ALGER_PROC_RE.test(String(item.proc || '')));
    if (!w) return null;

    const { title, artist } = splitTitle(w.title);
    const a = await neAudio(w.pid);
    return {
      ok: true,
      running: true,
      bridged: false,
      unbridged: true,
      client: 'alger',
      loggedIn: false,
      title,
      artist,
      playing: a.active && a.peak > 0.01,
      peak: a.peak,
      position: 0,
      duration: 0,
      seekable: false,
      playMode: 0,
      queueCount: 0,
      queueLength: 0,
      queueIndex: 0,
      volume: 1,
      favorite: false,
      transport: false,
      sm: false,
      note: '检测到原版 AlgerMusicPlayer（未桥接），仅可读取窗口/音频状态'
    };
  }

  async function readOfficialNeStatus() {
    // 网易云在设置里开启 SMTC 且真正注册了会话时，优先走系统媒体会话。
    const sm = await smtcStatus(SMTC_IDS.ne);
    if (sm.ok) return { ...sm, running: true, bridged: false, client: 'official', transport: true };
    const wins = await listWindows();
    const w = pickLargestWindow(wins, (item) => item.proc === NE_PROC);
    if (!w) {
      // Without an alger client configured, check if an unbridged Alger window exists only after official check.
      if (!alger) {
        const algerWin = pickLargestWindow(wins, (item) => ALGER_PROC_RE.test(String(item.proc || '')));
        if (algerWin) {
          const { title, artist } = splitTitle(algerWin.title);
          const a = await neAudio(algerWin.pid);
          return {
            ok: true,
            running: true,
            bridged: false,
            unbridged: true,
            client: 'alger',
            title,
            artist,
            playing: a.active && a.peak > 0.01,
            peak: a.peak,
            transport: false,
            sm: false
          };
        }
      }
      return {
        ok: false,
        running: false,
        bridged: false,
        title: '',
        artist: '',
        playing: false,
        transport: false,
        sm: false,
        error: '客户端未运行'
      };
    }
    const { title, artist } = splitTitle(w.title);
    const a = await neAudio(w.pid);
    return {
      ok: true,
      running: true,
      bridged: false,
      client: 'official',
      title,
      artist,
      playing: a.active && a.peak > 0.01,
      peak: a.peak,
      transport: false,
      sm: false
    };
  }

  function bridgeUnresponsiveStatus(error) {
    return {
      ok: false,
      running: true,
      bridged: false,
      bridgeUnresponsive: true,
      windowReady: false,
      client: 'alger',
      loggedIn: false,
      authMode: null,
      nickname: null,
      currentSong: null,
      title: '',
      artist: '',
      playing: false,
      position: 0,
      duration: 0,
      seekable: false,
      playMode: 0,
      volume: 1,
      queueCount: 0,
      queueLength: 0,
      queueIndex: 0,
      favorite: false,
      transport: false,
      sm: false,
      code: 'bridge-unresponsive',
      error: error || BRIDGE_UNRESPONSIVE_ERROR
    };
  }

  async function neStatus() {
    if (alger && neSource !== 'official') {
      if (hasLiveBridgeDiscovery()) {
        const health = await alger.getHealth();
        if (health.bridgeUnresponsive) {
          return bridgeUnresponsiveStatus(health.error);
        }
        if (health.bridged && health.windowReady) {
          const state = await alger.getState();
          if (state.bridgeUnresponsive) {
            return bridgeUnresponsiveStatus(state.error);
          }
          if (state.ok) {
            const song = state.currentSong || null;
            return {
              ok: true,
              running: true,
              bridged: true,
              windowReady: true,
              client: 'alger',
              loggedIn: Boolean(health.loggedIn),
              authMode: health.authMode || null,
              nickname: health.nickname || null,
              currentSong: song,
              title: song ? song.name : '',
              artist: song ? song.artist : '',
              album: song ? song.album : '',
              cover: song ? song.cover : '',
              trackKey: song ? song.trackKey : '',
              trackId: song ? song.id : '',
              source: song ? song.source : '',
              status: state.playing ? 'Playing' : song ? 'Paused' : 'Stopped',
              playing: Boolean(state.playing),
              position: state.position,
              duration: state.duration,
              seekable: state.duration > 0,
              playMode: state.playMode,
              volume: state.volume,
              queueCount: state.queueLength,
              queueLength: state.queueLength,
              queueIndex: state.queueIndex,
              favorite: Boolean(state.favorite),
              transport: true,
              sm: false
            };
          }
          const winReady = Boolean(health.windowReady && state.code !== 'window-unavailable');
          return {
            ok: false,
            running: true,
            bridged: true,
            windowReady: winReady,
            client: 'alger',
            loggedIn: Boolean(health.loggedIn),
            currentSong: null,
            title: '',
            artist: '',
            playing: false,
            position: 0,
            duration: 0,
            seekable: false,
            playMode: 0,
            volume: 1,
            queueCount: 0,
            queueLength: 0,
            queueIndex: 0,
            favorite: false,
            transport: false,
            sm: false,
            code: state.code || 'window-unavailable',
            error: state.error || 'Alger 主窗口未就绪'
          };
        }
        if (health.bridged) {
          return {
            ok: false,
            running: true,
            bridged: true,
            windowReady: false,
            client: 'alger',
            loggedIn: Boolean(health.loggedIn),
            authMode: health.authMode || null,
            nickname: health.nickname || null,
            currentSong: null,
            title: '',
            artist: '',
            playing: false,
            position: 0,
            duration: 0,
            seekable: false,
            playMode: 0,
            volume: 1,
            queueCount: 0,
            queueLength: 0,
            queueIndex: 0,
            favorite: false,
            transport: false,
            sm: false,
            code: 'window-unavailable',
            error: 'Alger 主窗口未就绪'
          };
        }
      }

      // Bridge is offline: gracefully degrade to unbridged Alger SMTC/window if present (never kill original process).
      const unbridged = await readUnbridgedAlgerStatus();
      if (unbridged) return unbridged;
      if (neSource === 'alger') {
        return {
          ok: false,
          running: false,
          bridged: false,
          unbridged: false,
          client: 'alger',
          loggedIn: false,
          title: '',
          artist: '',
          playing: false,
          position: 0,
          duration: 0,
          playMode: 0,
          queueCount: 0,
          queueLength: 0,
          queueIndex: 0,
          volume: 1,
          favorite: false,
          transport: false,
          sm: false,
          error: 'AlgerMusicPlayer 未运行'
        };
      }
    }

    return readOfficialNeStatus();
  }

  async function neAct(action) {
    if (alger && neSource !== 'official') {
      if (hasLiveBridgeDiscovery()) {
        const r = await alger.act(action);
        if (r.bridgeUnresponsive) return r;
        if (r.bridged || r.status === 400) return r;
      }

      // Unbridged Alger SMTC fallback
      if (['play', 'pause', 'toggle', 'next', 'prev'].includes(action)) {
        const smRes = await smtcAct(SMTC_IDS.alger, action);
        if (smRes && smRes.ok) {
          return { ...smRes, bridged: false, unbridged: true, client: 'alger' };
        }
        if (smRes && smRes.actionOk === false) {
          return { ...smRes, bridged: false, unbridged: true, client: 'alger' };
        }
        if (neSource === 'alger') {
          return {
            ok: false,
            bridged: false,
            client: 'alger',
            error: '原版 AlgerMusicPlayer 无活跃 SMTC 会话（若已开启桥接请检查桥接服务）'
          };
        }
      } else {
        // Advanced actions (mode/favorite/volume) require bridge when targeting Alger.
        const algerSm = await smtcStatus(SMTC_IDS.alger);
        if (algerSm.ok || neSource === 'alger') {
          return {
            ok: false,
            status: 501,
            code: 'not-bridged',
            bridged: false,
            error: `原版 AlgerMusicPlayer 未开启桥接，不支持 ${action}`
          };
        }
      }
    }

    if (action === 'mode') return { ok: false, error: '网易云客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已禁用）' };
    return smtcAct(SMTC_IDS.ne, action);
  }

  async function seek(platform, position) {
    if (platform === 'qq') {
      return {
        ok: false,
        status: 501,
        code: 'unsupported',
        error: 'QQ 客户端不执行系统媒体跳转（实测返回成功但位置不变），不支持拖动进度。'
      };
    }
    if (!hasLiveBridgeDiscovery()) {
      return {
        ok: false,
        status: 501,
        code: 'not-bridged',
        error: '未开启 Alger 桥接，不支持拖动进度。'
      };
    }
    return alger.seek(position);
  }

  async function getQueue(opts = {}) {
    if (!hasLiveBridgeDiscovery()) {
      return { ok: false, status: 501, code: 'not-bridged', error: '未开启 Alger 桥接，无法读取播放队列' };
    }
    return alger.getQueue(opts);
  }

  async function actQueue(action, payload = {}) {
    if (!hasLiveBridgeDiscovery()) {
      return { ok: false, status: 501, code: 'not-bridged', error: '未开启 Alger 桥接，无法操作播放队列' };
    }
    if (action === 'play') return alger.queuePlay(payload);
    if (action === 'add-next') return alger.queueAddNext(payload.track || payload.song || payload);
    if (action === 'remove') return alger.queueRemove(payload);
    return { ok: false, status: 400, code: 'invalid-action', error: `不支持的队列操作: ${String(action)}` };
  }

  async function getMine(platform = 'ne') {
    if (platform === 'qq') {
      return { ok: false, status: 501, code: 'unsupported', error: 'QQ 音乐仅支持公开歌单搜索与分享链接' };
    }
    if (!hasLiveBridgeDiscovery()) {
      return { ok: false, status: 501, code: 'not-bridged', bridged: false, error: '未开启 Alger 桥接，无法读取账号歌单' };
    }
    return alger.getUserPlaylists();
  }

  async function getPlaylist(platform, id) {
    if (platform !== 'ne' || !hasLiveBridgeDiscovery()) {
      return { ok: false, fallbackToPublic: true };
    }
    const health = await alger.getHealth();
    if (health.bridgeUnresponsive) {
      return {
        ok: false,
        status: 504,
        code: 'bridge-unresponsive',
        bridged: false,
        bridgeUnresponsive: true,
        error: health.error || BRIDGE_UNRESPONSIVE_ERROR
      };
    }
    if (!health.bridged || !health.windowReady || !health.loggedIn || health.authMode === 'uid') {
      return { ok: false, fallbackToPublic: true };
    }
    const r = await alger.getPlaylist(id);
    if (!r.ok) {
      if (['bridge-offline', 'bridge-unreachable', 'bridge-timeout', 'window-unavailable', 'not-logged-in'].includes(r.code)) {
        return { ok: false, fallbackToPublic: true };
      }
      return r;
    }
    return r;
  }

  async function playPlaylist(platform, id, opts = {}) {
    const index = opts.index !== undefined ? Math.max(0, Math.trunc(Number(opts.index) || 0)) : 0;
    if (platform === 'ne') {
      if (hasLiveBridgeDiscovery()) {
        const r = await alger.playPlaylist(id, index);
        if (r.bridgeUnresponsive) return r;
        if (r.bridged || r.status === 400) return r;
      }
      return {
        ok: false,
        code: 501,
        status: 501,
        error: 'Windows 上官方网易云的 orpheus 协议命令会抢前台已禁用；请启动带桥接的 AlgerMusicPlayer 播放整张歌单。'
      };
    }

    if (platform === 'qq') {
      if (hasLiveBridgeDiscovery()) {
        if (Array.isArray(opts.tracks)) {
          return alger.playTracks(opts.tracks, index);
        }
        return { ok: false, status: 400, code: 'missing-tracks', error: 'QQ 公开歌单需要先解析完整曲目列表' };
      }
      return {
        ok: false,
        code: 501,
        status: 501,
        error: '未开启 Alger 桥接：Windows 上 QQ 官方客户端无可用的无点击整单播放入口。'
      };
    }

    return { ok: false, code: 400, status: 400, error: '不支持的平台' };
  }

  async function importPlaylist(opts = {}) {
    if (!hasLiveBridgeDiscovery()) {
      return { ok: false, status: 501, code: 'not-bridged', error: '未开启 Alger 桥接，无法导入歌单到网易云' };
    }
    return alger.importPlaylist(opts);
  }

  async function getImportStatus(taskId) {
    if (!hasLiveBridgeDiscovery()) {
      return { ok: false, status: 501, code: 'not-bridged', error: '未开启 Alger 桥接，无法查询导入状态' };
    }
    return alger.getImportStatus(taskId);
  }

  async function caps() {
    let health = {
      ok: false,
      connected: false,
      bridged: false,
      windowReady: false,
      loggedIn: false,
      authMode: null,
      nickname: null,
      bridgeVersion: '',
      algerVersion: ''
    };
    let unbridged = null;

    if (alger && neSource !== 'official') {
      if (hasLiveBridgeDiscovery()) {
        health = await alger.getHealth();
      }
      if (!health.bridged && !health.bridgeUnresponsive) {
        unbridged = await readUnbridgedAlgerStatus();
      }
    }

    const bridgeUnresponsive = Boolean(health.bridgeUnresponsive);
    const bridgedOnline = Boolean(health.bridged && !bridgeUnresponsive);
    const ready = Boolean(bridgedOnline && health.windowReady);
    const realLoggedIn = Boolean(ready && health.loggedIn && health.authMode !== 'uid');
    const unbridgedRunning = Boolean(!bridgedOnline && unbridged && unbridged.running);
    const unbridgedSm = Boolean(unbridgedRunning && unbridged.sm);

    const algerCaps = {
      enabled: neSource !== 'official',
      connected: bridgedOnline,
      bridged: bridgedOnline,
      bridgeUnresponsive,
      bridgeError: bridgeUnresponsive ? (health.error || BRIDGE_UNRESPONSIVE_ERROR) : null,
      windowReady: Boolean(health.windowReady),
      loggedIn: Boolean(health.loggedIn),
      authMode: health.authMode || null,
      nickname: health.nickname || null,
      bridgeVersion: health.bridgeVersion || '',
      algerVersion: health.algerVersion || '',
      unbridgedRunning,
      transport: ready || unbridgedSm,
      status: ready || unbridgedRunning,
      timeline: ready || Boolean(unbridgedSm && unbridged.duration > 0),
      seek: ready,
      mode: ready,
      queue: ready,
      volume: ready,
      favorite: ready,
      accountPlaylists: realLoggedIn,
      playlistPlay: ready,
      importPlaylist: realLoggedIn
    };

    const neCaps = ready
      ? {
          bridged: true,
          client: 'alger',
          loggedIn: Boolean(health.loggedIn),
          transport: true,
          status: true,
          timeline: true,
          seek: true,
          mode: true,
          queue: true,
          volume: true,
          favorite: true,
          accountPlaylists: realLoggedIn,
          playlistPlay: true,
          playlistOpen: true,
          importPlaylist: realLoggedIn
        }
      : bridgedOnline
        ? {
            bridged: true,
            windowReady: false,
            client: 'alger',
            loggedIn: Boolean(health.loggedIn),
            transport: false,
            status: false,
            timeline: false,
            seek: false,
            mode: false,
            queue: false,
            volume: false,
            favorite: false,
            accountPlaylists: false,
            playlistPlay: false,
            playlistOpen: false,
            importPlaylist: false
          }
        : bridgeUnresponsive
          ? {
              bridged: false,
              bridgeUnresponsive: true,
              bridgeError: health.error || BRIDGE_UNRESPONSIVE_ERROR,
              client: 'alger',
              loggedIn: false,
              transport: false,
              status: false,
              timeline: false,
              seek: false,
              mode: false,
              queue: false,
              volume: false,
              favorite: false,
              accountPlaylists: false,
              playlistPlay: false,
              playlistOpen: false,
              importPlaylist: false
            }
        : unbridgedRunning
          ? {
              bridged: false,
              unbridged: true,
              client: 'alger',
              loggedIn: false,
              transport: unbridgedSm ? true : 'conditional',
              status: true,
              timeline: unbridgedSm ? 'conditional' : false,
              seek: false,
              mode: false,
              queue: false,
              volume: false,
              favorite: false,
              accountPlaylists: false,
              playlistPlay: false,
              playlistOpen: false,
              importPlaylist: false
            }
          : {
              bridged: false,
              client: 'official',
              loggedIn: false,
              transport: 'conditional',
              status: true,
              timeline: 'conditional',
              seek: false,
              mode: false,
              queue: false,
              accountPlaylists: 'unverified',
              playlistPlay: false,
              playlistOpen: false
            };

    return {
      os: 'win32',
      osLabel: 'Windows',
      neSource,
      alger: algerCaps,
      qq: {
        transport: true,
        status: true,
        timeline: true,
        seek: false,
        queue: false,
        accountPlaylists: 'public-only',
        publicSearch: true,
        publicLink: true,
        playlistPlay: ready,
        playlistOpen: false,
        mode: false,
        playViaAlger: ready,
        importToNetease: realLoggedIn
      },
      ne: neCaps,
      notes: {
        alger: ready
          ? 'Alger 环回桥接在线：已启用播控、Seek、队列、模式、账号歌单及 QQ 公开歌单转播/导入。'
          : bridgeUnresponsive
            ? 'Alger 环回桥接无响应：请正常退出并重新打开 Alger，服务会自动重连。'
            : unbridgedRunning
              ? '检测到原版 AlgerMusicPlayer（未桥接），已降级为有限模式（不强杀原版进程）。'
              : '未检测到 Alger 桥接，使用系统 SMTC / 窗口探测兜底。',
        seek: ready ? '由 Alger 环回桥接提供实时进度与 Seek 跳转。' : 'QQ 的 TryChangePlaybackPositionAsync 返回 true 但位置不变；未桥接时禁用。',
        queue: ready ? '由 Alger 桥接提供队列读取与点播/插播/移出。' : '未桥接时无法读写队列。',
        accountPlaylists: realLoggedIn
          ? '已登录 Alger 网易云账号，可读取创建/收藏歌单。'
          : '需在电脑端 Alger 登录网易云账号（非纯 UID 模式）后才可读取个人歌单。',
        playlistPlay: ready ? '支持网易云整单播放及 QQ 公开歌单转由 Alger 匹配开播。' : '未桥接时禁用。',
        mode: ready ? '支持 Alger 顺序/循环/随机/心动模式切换。' : '未桥接时禁用。'
      }
    };
  }

  return {
    id: 'win32',
    label: 'Windows',
    qqStatus,
    qqAct,
    neStatus,
    neAct,
    seek,
    getQueue,
    actQueue,
    getMine,
    getPlaylist,
    playPlaylist,
    importPlaylist,
    getImportStatus,
    isBridged,
    setNeSource,
    getNeSource,
    waitForSourceSilent,
    caps
  };
};
