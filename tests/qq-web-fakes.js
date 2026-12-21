'use strict';
// 隔离测试用的 QQ 网页适配器 / 平台假对象与公开歌单夹具。
// 这里的所有媒体状态均为测试模拟，不代表真实 QQ 官网播放结果。
const QQ_TRACKS = [
  { name: 'Warpath', artist: 'MIKS', album: 'Warpath', dur: 150, mid: '002cZQWJ4cEjkr' },
  { name: '上上签', artist: '幸儿ECHASL', album: '上上签', dur: 246, mid: '004WLnRG0YP1dW' },
  { name: '缺少标识', artist: '测试歌手', album: '测试专辑', dur: 100, mid: '' }
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createFakeQQWebAdapter(options = {}) {
  const tracks = options.tracks || QQ_TRACKS;
  const byMid = new Map(tracks.filter((t) => t.mid).map((t) => [t.mid, t]));
  const MODE_TEXT = ['列表循环', '单曲循环', '随机播放', '顺序循环'];
  const config = {
    available: options.available !== false,
    profileConfigured: options.profileConfigured !== false,
    profileSafe: options.profileSafe !== false,
    browser: options.browser || 'edge',
    visible: options.visible === true
  };
  const calls = [];
  const selectFailures = new Map();
  let closed = false;
  let started = false;
  let current = options.currentMid && byMid.has(options.currentMid) ? options.currentMid : null;
  let playing = false;
  let blockedCode = null;
  let blockedError = null;
  let position = 0;
  let pauseFail = false;
  let autoAdvance = options.autoAdvance === true;
  let disconnected = false;
  let selectDelayMs = 0;
  let loggedIn = options.loggedIn !== false;
  let playMode = Number.isInteger(options.playMode) ? options.playMode : 0;
  let userActivated = options.userActivated !== false;
  let seekFail = false;
  let seekDelayMs = Number(options.seekDelayMs) || 0;
  let volume = Number.isFinite(Number(options.volume)) ? Math.max(0, Math.min(1, Number(options.volume))) : 0.65;
  let volumeFail = false;
  let previewOnly = options.previewOnly === true;
  let modeFail = false;
  let queueFail = false;
  let accountFail = false;
  let accountLists = clone(options.accountLists || {
    created: [
      { id: '9821809044', name: '我的测试歌单', count: 2, cover: '' },
      { id: '1678878693', name: '空歌单', count: 0, cover: '' }
    ],
    subscribed: [
      { id: '9821809099', name: '收藏歌单', count: 1, cover: '' }
    ]
  });
  const accountSongs = new Map([
    ['9821809044', tracks.filter((t) => t.mid).slice(0, 2)],
    ['1678878693', []],
    ['9821809099', tracks.filter((t) => t.mid).slice(0, 1)]
  ]);
  let queueMids = (Array.isArray(options.queueMids) ? options.queueMids : tracks.filter((t) => t.mid).map((t) => t.mid))
    .filter((mid) => byMid.has(mid));
  let pendingOfficialActivation = null;
  let officialClickFail = false;
  let officialClickAttempts = 0;
  let queue = Promise.resolve();

  function enqueue(fn) {
    const p = queue.then(fn, fn);
    queue = p.then(() => {}, () => {});
    return p;
  }

  function currentTrack() {
    if (!current) return null;
    return byMid.get(current) || tracks.find((t) => t.mid === current) || null;
  }

  function state(extra = {}) {
    const t = currentTrack();
    const modeText = MODE_TEXT[playMode] || MODE_TEXT[0];
    const base = {
      client: 'qq-web',
      loggedIn,
      loginRequired: !loggedIn,
      firstPlayRequired: Boolean(loggedIn && !userActivated),
      playMode,
      playModeText: modeText,
      volume,
      seekable: false,
      transport: false,
      sm: false,
      position: 0,
      duration: 0,
      mediaCount: 0,
      userActivated
    };
    if (!loggedIn) {
      return {
        ...base,
        ok: false,
        running: started,
        known: false,
        mid: '',
        title: '',
        artist: '',
        album: '',
        playing: false,
        status: 'Blocked',
        code: 'login-required',
        error: '请先在电脑专用 QQ 音乐窗口登录',
        notice: null,
        ...extra
      };
    }
    if (!t) {
      return {
        ...base,
        ok: true, running: started, known: false, mid: '',
        title: '', artist: '', album: '', playing: false, status: 'Unknown',
        code: 'no-track', error: '尚未选择 QQ 音乐歌曲', notice: null,
        ...extra
      };
    }
    const blocked = Boolean(blockedCode);
    const gestureBlocked = Boolean(!blocked && !playing && !userActivated);
    const playingNow = !blocked && playing;
    const seekBlocked = ['playback-restricted', 'playback-error'].includes(blockedCode || '');
    const effectiveCode = blocked ? blockedCode : (gestureBlocked ? 'needs-user-gesture' : null);
    const effectiveError = blocked ? blockedError : (gestureBlocked ? '浏览器要求先在官网页面手动点一次播放' : null);
    return {
      ...base,
      ok: true,
      running: true,
      known: true,
      title: t.name,
      artist: t.artist,
      album: t.album,
      mid: t.mid,
      playing: playingNow,
      status: effectiveCode ? 'Blocked' : playingNow ? 'Playing' : 'Paused',
      position,
      duration: t.dur,
      seekable: Boolean(loggedIn && t.dur > 0 && !seekBlocked && !previewOnly),
      transport: !blocked && !gestureBlocked,
      background: true,
      focused: false,
      visibility: 'hidden',
      userActivated,
      mediaCount: 1,
      code: effectiveCode,
      error: effectiveError,
      notice: previewOnly ? 'preview-only' : null,
      ...extra
    };
  }

  function actLocked(action, context = {}) {
    calls.push({ method: 'act', action, officialPromptClick: Boolean(context && context.officialPromptClick), expectedMid: context && context.expectedMid || null });
    if (closed) return { ...state(), ok: false, action, code: 'closed', error: 'QQ 网页播放器已关闭' };
    if (!loggedIn) return { ...state(), ok: false, action, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
    if (action === 'volume') {
      const value = Number(context && context.value);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        return { ...state(), ok: false, action, code: 'invalid-volume', status: 400, error: '音量必须在 0 到 1 之间' };
      }
      if (volumeFail) {
        return { ...state(), ok: false, action, code: 'volume-not-verified', error: 'QQ 官网未确认音量已改变' };
      }
      volume = value;
      return { ...state(), ok: true, action, verified: true, volume };
    }
    if (action === 'mode') {
      if (modeFail) {
        return { ...state(), ok: false, action: 'mode', verified: false, code: 'mode-not-changed', error: '官网播放模式没有切换，请重试' };
      }
      const previousMode = playMode;
      playMode = (playMode + 1) % 4;
      return { ...state(), ok: true, action: 'mode', verified: true, previousMode, playMode, playModeText: MODE_TEXT[playMode], code: null, error: null };
    }
    if (!current) return { ...state(), ok: false, action, code: 'no-track', error: '尚未选择 QQ 音乐歌曲' };
    if (blockedCode) return { ...state(), ok: false, action, code: blockedCode, error: blockedError };
    if (action === 'pause') {
      if (pauseFail) {
        return { ...state(), ok: false, action: 'pause', code: 'pause-not-verified', error: '未能确认暂停', playing: true };
      }
      playing = false;
      return { ...state(), ok: true, action: 'pause', verified: true, already: false };
    }
    if (action === 'play' && pendingOfficialActivation && context && context.officialPromptClick === true &&
      context.expectedMid === pendingOfficialActivation.targetMid) {
      const pending = pendingOfficialActivation;
      pendingOfficialActivation = null;
      officialClickAttempts++;
      if (officialClickFail) {
        current = pending.beforeMid;
        queueMids = pending.originalQueue;
        position = 0;
        playing = false;
        return {
          ...state(),
          ok: false,
          action: 'play',
          selected: false,
          playing: false,
          verified: false,
          restored: true,
          officialPromptClick: true,
          code: 'needs-user-gesture',
          error: '官网开始播放按钮点击未送达，所选歌曲未开始；请稍后重试或先在电脑专用 QQ 音乐窗口点一次播放'
        };
      }
      if (Array.isArray(pending.originalQueue) && pending.originalQueue.length) queueMids = pending.originalQueue;
      userActivated = true;
      playing = true;
      position = 0;
      const rotated = Boolean(pending.originalQueue[0] && pending.originalQueue[0] !== pending.targetMid);
      return {
        ...state(),
        ok: true,
        action: 'play',
        verified: true,
        already: false,
        positionDelta: 0.5,
        officialPromptClick: true,
        ...(rotated ? { queueRestored: true } : {})
      };
    }
    if (action === 'play' || action === 'toggle') {
      if (action === 'toggle' && playing) return actLocked('pause');
      if (!userActivated) {
        return { ...state(), ok: false, action, code: 'needs-user-gesture', error: '浏览器要求先在官网页面手动点一次播放' };
      }
      playing = true;
      return { ...state(), ok: true, action, verified: true, already: false, positionDelta: 0.5 };
    }
    if (action === 'next' || action === 'prev') {
      if (!userActivated) {
        return { ...state(), ok: false, action, code: 'needs-user-gesture', error: '浏览器要求先在官网页面手动点一次播放' };
      }
      const usable = (queueMids.length ? queueMids.map((mid) => byMid.get(mid)).filter(Boolean) : tracks.filter((t) => t.mid));
      const idx = usable.findIndex((t) => t.mid === current);
      const nextIdx = action === 'next'
        ? (idx + 1) % usable.length
        : (idx - 1 + usable.length) % usable.length;
      const wasPlaying = playing;
      current = usable[nextIdx].mid;
      position = 0;
      playing = wasPlaying;
      return { ...state(), ok: true, action, verified: true, switched: true };
    }
    return { ...state(), ok: false, action, status: 501, code: 'unsupported', error: '不支持的 QQ 网页操作' };
  }

  const adapter = {
    calls,
    async caps() {
      calls.push({ method: 'caps' });
      return {
        adapter: 'qq-web',
        label: 'QQ 官方网页后台控制',
        enabled: true,
        available: config.available,
        profileConfigured: config.profileConfigured,
        profileSafe: config.profileSafe,
        browser: config.browser,
        ...(config.visible ? { visible: true, playerRunning: true } : {}),
        login: loggedIn ? 'logged-in' : 'logged-out',
        capabilities: {
          selectTrack: 'unverified',
          transport: 'unverified',
          seek: true,
          mode: true,
          queue: true,
          accountPlaylists: true,
          fallbackToNetease: false
        },
        notes: ['测试模拟适配器']
      };
    },
    select(mid, context = {}) {
      return enqueue(async () => {
        const incomingQueue = context && Array.isArray(context.queue) ? context.queue : null;
        calls.push({ method: 'select', mid, hasQueue: Boolean(incomingQueue), queueLength: incomingQueue ? incomingQueue.length : 0, officialPromptClick: Boolean(context && context.officialPromptClick) });
        if (selectDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, selectDelayMs));
        if (closed) return { ...state(), ok: false, action: 'select', code: 'closed', error: 'QQ 网页播放器已关闭' };
        started = true;
        if (!loggedIn) return { ...state(), ok: false, action: 'select', selected: false, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        const t = byMid.get(mid);
        if (!t) {
          return {
            ok: false, action: 'select', running: true, known: false, code: 'invalid-mid',
            error: '歌曲编号不正确', mid: String(mid || '')
          };
        }
        const beforeMid = current;
        const beforeQueueMids = [...queueMids];
        const officialContext = Boolean(options.officialPromptClick === true && context && context.officialPromptClick === true);
        if (current && !playing && !userActivated) {
          if (officialContext) {
            pendingOfficialActivation = { targetMid: mid, beforeMid, originalQueue: beforeQueueMids };
            current = mid;
            position = 0;
            playing = false;
            queueMids = [mid, ...beforeQueueMids.filter((x) => x !== mid)];
            return state({
              action: 'select',
              selected: true,
              expectedMid: mid,
              code: 'needs-user-gesture',
              error: '浏览器要求先在官网页面手动点一次播放',
              status: 'Blocked'
            });
          }
          return {
            ...state(),
            ok: false,
            action: 'select',
            selected: false,
            expectedMid: mid,
            code: 'needs-user-gesture',
            error: '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲',
            status: 'Blocked'
          };
        }
        current = mid;
        position = 0;
        playing = false;
        if (incomingQueue && incomingQueue.length) {
          const mids = incomingQueue.map((s) => s && s.mid).filter((m) => byMid.has(m));
          if (mids.includes(mid)) queueMids = [...new Set(mids)];
        }
        if (!queueMids.includes(mid)) queueMids = [mid, ...queueMids];
        const failure = selectFailures.get(mid);
        if (failure && failure.ok === false) {
          blockedCode = null;
          blockedError = null;
          return {
            ok: false,
            action: 'select',
            running: Boolean(failure.running),
            known: false,
            mid,
            code: failure.code || 'select-failed',
            error: failure.error || '未能定位到指定歌曲',
            selected: false
          };
        }
        if (failure) {
          blockedCode = failure.code;
          blockedError = failure.error || '页面受限';
          const result = state({ action: 'select', selected: true, expectedMid: mid });
          return { ...result, ok: Boolean(failure.ok !== false) };
        }
        blockedCode = null;
        blockedError = null;
        if (!userActivated) {
          if (officialContext) {
            const fullQueue = [...queueMids];
            pendingOfficialActivation = { targetMid: mid, beforeMid, originalQueue: fullQueue };
            queueMids = [mid, ...fullQueue.filter((x) => x !== mid)];
            return state({
              action: 'select',
              selected: true,
              expectedMid: mid,
              code: 'needs-user-gesture',
              error: '浏览器要求先在官网页面手动点一次播放',
              status: 'Blocked'
            });
          }
          return state({
            action: 'select',
            selected: true,
            expectedMid: mid,
            code: 'needs-user-gesture',
            error: '浏览器要求先在官网页面手动点一次播放',
            status: 'Blocked'
          });
        }
        return state({ action: 'select', selected: true, expectedMid: mid });
      });
    },
    status() {
      return enqueue(() => {
        calls.push({ method: 'status' });
        if (closed) return { ...state(), ok: false, action: 'status', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!started) {
          if (config.visible) {
            return { ...state({ action: 'status' }), running: true, ...(loggedIn ? { ok: true, code: 'no-track', error: '尚未选择 QQ 音乐歌曲' } : { ok: false, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' }) };
          }
          return {
            ok: false, running: false, known: false, client: 'qq-web', action: 'status',
            code: 'not-started', error: 'QQ 官方网页后台控制未启动'
          };
        }
        if (disconnected) {
          return {
            ok: false, running: false, known: false, client: 'qq-web', action: 'status',
            mid: current || '', playing: false, transport: false,
            code: 'browser-disconnected', error: '专用浏览器连接已断开'
          };
        }
        if (!loggedIn) return state({ action: 'status' });
        if (!current) return state({ action: 'status' });
        if (autoAdvance && playing && !blockedCode) {
          position = Math.min(currentTrack().dur, position + 1);
        }
        return state({ action: 'status' });
      });
    },
    act(action, context = {}) {
      return enqueue(() => actLocked(action, context));
    },
    officialPromptClickEnabled() {
      return options.officialPromptClick === true;
    },
    seek(pos) {
      return enqueue(async () => {
        calls.push({ method: 'seek', position: pos });
        if (seekDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, seekDelayMs));
        if (closed) return { ...state(), ok: false, action: 'seek', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'seek', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!current) return { ...state(), ok: false, action: 'seek', code: 'seek-unavailable', error: '当前没有可拖动的播放进度' };
        const t = currentTrack();
        const target = Number(pos);
        if (!Number.isFinite(target) || target < 0 || target > t.dur + 1) {
          return { ...state(), ok: false, action: 'seek', code: 'invalid-position', error: '播放进度位置不正确' };
        }
        if (previewOnly) return { ...state(), ok: false, action: 'seek', verified: false, code: 'seek-unavailable', error: '当前歌曲仅可试听，官网试听片段不支持拖动进度' };
        if (seekFail) {
          return { ...state(), ok: false, action: 'seek', verified: false, code: 'seek-not-verified', error: '官网进度条没有跳到指定位置，请重试' };
        }
        position = Math.min(Math.max(0, target), Math.max(0, t.dur - 0.1));
        return { ...state(), ok: true, action: 'seek', verified: true, seekTarget: position };
      });
    },
    queue() {
      return enqueue(() => {
        calls.push({ method: 'queue' });
        if (closed) return { ...state(), ok: false, action: 'queue', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'queue', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录', list: [], total: 0, count: 0, currentIndex: -1 };
        if (queueFail) return { ...state(), ok: false, action: 'queue', code: 'queue-unavailable', error: '无法读取 QQ 播放队列', list: [], total: 0, count: 0, currentIndex: -1 };
        const mids = queueMids.filter((mid) => byMid.has(mid));
        const currentIndex = mids.indexOf(current);
        const list = mids.map((mid, index) => {
          const t = byMid.get(mid);
          return {
            index,
            mid,
            name: t.name,
            artist: t.artist,
            duration: t.dur,
            current: index === currentIndex,
            disabled: false
          };
        });
        return {
          ...state(),
          ok: true,
          action: 'queue',
          source: 'qq-web',
          total: list.length,
          count: list.length,
          index: currentIndex,
          currentIndex,
          mid: current || '',
          list
        };
      });
    },
    selectQueueIndex(index) {
      return enqueue(() => {
        const targetIndex = Number(index);
        calls.push({ method: 'selectQueueIndex', index: targetIndex });
        if (closed) return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= queueMids.length) {
          return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'queue-index-invalid', error: '队列位置不正确' };
        }
        if (!userActivated && !playing) {
          return {
            ...state(),
            ok: false,
            action: 'queue-play',
            selected: false,
            queueIndex: targetIndex,
            code: 'needs-user-gesture',
            error: '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲',
            status: 'Blocked'
          };
        }
        current = queueMids[targetIndex];
        position = 0;
        playing = false;
        blockedCode = null;
        blockedError = null;
        const result = state({ action: 'queue-play', selected: true, expectedMid: current, queueIndex: targetIndex });
        if (!userActivated) {
          return { ...result, ok: true, code: 'needs-user-gesture', error: '浏览器要求先在官网页面手动点一次播放', status: 'Blocked' };
        }
        return result;
      });
    },
    queueAddNext(song) {
      return enqueue(() => {
        const mid = String(song && (song.mid || song.songmid) || '');
        calls.push({ method: 'queueAddNext', mid });
        if (closed) return { ...state(), ok: false, action: 'queue-add-next', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'queue-add-next', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!byMid.has(mid)) return { ...state(), ok: false, action: 'queue-add-next', code: 'invalid-mid', error: '歌曲编号不正确' };
        const currentIndex = queueMids.indexOf(current);
        const existingIndex = queueMids.indexOf(mid);
        if (existingIndex >= 0 && existingIndex === currentIndex) {
          return state({ ok: true, action: 'queue-add-next', already: true, queueIndex: existingIndex, queueLength: queueMids.length, code: null, error: null });
        }
        let insertAt;
        if (existingIndex >= 0) {
          queueMids.splice(existingIndex, 1);
          const currentAfter = current ? queueMids.indexOf(current) : -1;
          insertAt = currentAfter >= 0 ? currentAfter + 1 : 0;
          queueMids.splice(insertAt, 0, mid);
        } else {
          insertAt = queueMids.length ? (currentIndex >= 0 ? currentIndex + 1 : 0) : 0;
          queueMids.splice(insertAt, 0, mid);
        }
        return state({ ok: true, action: 'queue-add-next', already: false, queueIndex: insertAt, queueLength: queueMids.length, code: null, error: null });
      });
    },
    queueMove(from, to) {
      return enqueue(() => {
        const source = Number(from);
        const target = Number(to);
        calls.push({ method: 'queueMove', from: source, to: target });
        if (closed) return { ...state(), ok: false, action: 'queue-move', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'queue-move', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!Number.isInteger(source) || !Number.isInteger(target) || source < 0 || target < 0 || source >= queueMids.length || target >= queueMids.length) {
          return { ...state(), ok: false, action: 'queue-move', code: 'queue-index-invalid', error: '队列位置不正确' };
        }
        if (source !== target) {
          const [mid] = queueMids.splice(source, 1);
          queueMids.splice(target, 0, mid);
        }
        return state({ ok: true, action: 'queue-move', queueIndex: Math.max(0, queueMids.indexOf(current)), queueLength: queueMids.length, code: null, error: null });
      });
    },
    queuePlay(index) {
      return enqueue(() => {
        calls.push({ method: 'queuePlay', index: Number(index) });
        if (closed) return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        const targetIndex = Number(index);
        if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= queueMids.length) {
          return { ...state(), ok: false, action: 'queue-play', selected: false, code: 'queue-index-invalid', error: '队列位置不正确' };
        }
        if (!userActivated && !playing) {
          return {
            ...state(),
            action: 'queue-play',
            selected: false,
            selectedMid: '',
            queueIndex: targetIndex,
            ok: false,
            verified: false,
            code: 'needs-user-gesture',
            error: '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲',
            status: 'Blocked'
          };
        }
        current = queueMids[targetIndex];
        position = 0;
        playing = false;
        blockedCode = null;
        blockedError = null;
        playing = true;
        return state({
          action: 'queue-play',
          selected: true,
          selectedMid: current,
          queueIndex: targetIndex,
          ok: true,
          verified: true
        });
      });
    },
    accountPlaylists() {
      return enqueue(() => {
        calls.push({ method: 'accountPlaylists' });
        if (closed) return { ok: false, action: 'account-playlists', code: 'closed', error: 'QQ 网页播放器已关闭', created: [], subscribed: [] };
        if (!loggedIn) return { ok: false, action: 'account-playlists', loggedIn: false, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录', created: [], subscribed: [] };
        if (accountFail) return { ok: false, action: 'account-playlists', code: 'account-playlists-unavailable', error: '无法读取个人歌单，请确认已登录后重试', created: [], subscribed: [] };
        return {
          ...state(),
          ok: true,
          action: 'account-playlists',
          loggedIn: true,
          created: clone(accountLists.created || []),
          subscribed: clone(accountLists.subscribed || [])
        };
      });
    },
    accountPlaylist(id) {
      return enqueue(() => {
        const rawId = String(id || '');
        calls.push({ method: 'accountPlaylist', id: rawId });
        if (closed) return { ok: false, action: 'account-playlist', code: 'closed', error: 'QQ 网页播放器已关闭' };
        if (!loggedIn) return { ok: false, action: 'account-playlist', code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!/^[1-9]\d{0,15}$/.test(rawId)) return { ok: false, action: 'account-playlist', code: 'invalid-id', error: '歌单编号不正确' };
        if (accountFail) return { ok: false, action: 'account-playlist', code: 'playlist-unavailable', error: '无法读取这个 QQ 歌单，请确认歌单可访问或稍后重试' };
        const meta = [...(accountLists.created || []), ...(accountLists.subscribed || [])].find((x) => String(x.id) === rawId);
        if (!meta) return { ok: false, action: 'account-playlist', code: 'playlist-unavailable', error: '无法读取这个 QQ 歌单，请确认歌单可访问或稍后重试' };
        const songs = (accountSongs.get(rawId) || (Array.isArray(meta.songs) ? meta.songs : [])).map((t) => ({
          name: t.name,
          artist: t.artist,
          album: t.album,
          dur: t.dur,
          mid: t.mid || ''
        }));
        const rawSongs = songs.map((t) => ({
          name: t.name,
          singer: [{ name: t.artist }],
          album: { name: t.album },
          interval: t.dur,
          ...(t.mid ? { mid: t.mid } : {})
        }));
        return {
          ...state(),
          ok: true,
          action: 'account-playlist',
          loggedIn: true,
          playlist: { id: rawId, name: meta.name || 'QQ 歌单', count: songs.length, creator: '', songs, account: true },
          rawSongs
        };
      });
    },
    reconnect() {
      return enqueue(() => {
        calls.push({ method: 'reconnect' });
        disconnected = false;
        if (!loggedIn) return { ...state(), action: 'reconnect', ok: true, reconnected: true, code: 'login-required', error: '请先在电脑专用 QQ 音乐窗口登录' };
        if (!current) {
          return { ok: true, running: true, known: false, action: 'reconnect', code: 'no-track', error: '尚未选择 QQ 音乐歌曲', loggedIn, playMode, playModeText: MODE_TEXT[playMode] };
        }
        return state({ action: 'reconnect', reconnected: true, reconnects: 1 });
      });
    },
    close() {
      return enqueue(() => {
        calls.push({ method: 'close' });
        closed = true;
        started = false;
        return { ok: true, closed: true };
      });
    },
    diagnostics() {
      return {
        adapter: 'qq-web',
        connected: started && !closed,
        reconnects: 0,
        browser: config.browser,
        targetId: 'fake-target',
        pid: 1234,
        lastErrorCode: null,
        loggedIn,
        playMode
      };
    },
    // 测试控制接口
    setSelectFailure(mid, failure) {
      if (!failure) selectFailures.delete(mid);
      else selectFailures.set(mid, failure);
    },
    clearSelectFailures() {
      selectFailures.clear();
    },
    clearBlocked() {
      blockedCode = null;
      blockedError = null;
    },
    setPauseFail(value) {
      pauseFail = Boolean(value);
    },
    setVolumeFail(value) {
      volumeFail = Boolean(value);
    },
    volume() {
      return volume;
    },
    setAutoAdvance(value) {
      autoAdvance = Boolean(value);
    },
    setDisconnected(value) {
      disconnected = Boolean(value);
    },
    setSelectDelay(ms) {
      selectDelayMs = Math.max(0, Number(ms) || 0);
    },
    setProfileConfig(patch = {}) {
      Object.assign(config, patch);
    },
    setLoggedIn(value) {
      loggedIn = Boolean(value);
      if (!loggedIn) pendingOfficialActivation = null;
    },
    expireLogin() {
      loggedIn = false;
      pendingOfficialActivation = null;
    },
    restoreLogin() {
      loggedIn = true;
    },
    setUserActivated(value) {
      userActivated = Boolean(value);
      if (userActivated) pendingOfficialActivation = null;
    },
    setOfficialClickFail(value) {
      officialClickFail = Boolean(value);
    },
    officialClickAttempts() {
      return officialClickAttempts;
    },
    setCurrent(value) {
      current = value && byMid.has(value) ? value : null;
      position = 0;
      playing = false;
      blockedCode = null;
      blockedError = null;
    },
    setPlayMode(value) {
      playMode = Number.isInteger(Number(value)) ? Math.max(0, Math.min(3, Number(value))) : 0;
    },
    setSeekFail(value) {
      seekFail = Boolean(value);
    },
    setSeekDelayMs(value) {
      seekDelayMs = Math.max(0, Number(value) || 0);
    },
    setPreviewOnly(value) {
      previewOnly = Boolean(value);
    },
    setModeFail(value) {
      modeFail = Boolean(value);
    },
    setQueueFail(value) {
      queueFail = Boolean(value);
    },
    setAccountFail(value) {
      accountFail = Boolean(value);
    },
    setAccountLists(lists = {}) {
      accountLists = clone({ created: lists.created || [], subscribed: lists.subscribed || [] });
    },
    setQueueMids(mids = []) {
      queueMids = mids.filter((mid) => byMid.has(mid));
    },
    isClosed() {
      return closed;
    }
  };
  return adapter;
}

function createFakePlatform(options = {}) {
  const calls = [];
  let nePlaying = options.nePlaying !== false;
  let nePausedForTest = false;
  let nePosition = 12;
  let nePauseFail = false;
  let neUnverifiable = false;
  const neMode = 0;
  let neVolume = 0.75;
  const favorite = false;
  const caps = {
    os: 'win32',
    osLabel: 'Windows',
    qq: {
      transport: true, status: true, timeline: true, seek: false, queue: false,
      accountPlaylists: 'public-only', publicSearch: true, publicLink: true,
      playlistPlay: false, playlistOpen: false, mode: false
    },
    ne: {
      webPlayer: true, loggedIn: true,
      transport: true, status: true, timeline: true, seek: true, mode: true,
      queue: true, volume: true, favorite: true, accountPlaylists: true,
      playlistPlay: true, playlistOpen: true
    }
  };

  const platform = {
    id: 'win32',
    label: 'Windows',
    async caps() {
      calls.push({ method: 'caps' });
      return clone(caps);
    },
    async neStatus() {
      calls.push({ method: 'neStatus' });
      if (neUnverifiable) {
        return {
          ok: false, running: true, known: false, web: true,
          transport: false, playing: false, error: '当前无法读取网易云官网播放状态'
        };
      }
      return {
        ok: true,
        running: true,
        loggedIn: true,
        known: true,
        title: 'Netease Track',
        artist: 'NE Artist',
        album: 'NE Album',
        playing: nePlaying,
        status: nePlaying ? 'Playing' : 'Paused',
        position: nePosition,
        duration: 200,
        seekable: true,
        transport: true,
        playMode: neMode,
        volume: neVolume,
        favorite,
        queueCount: 0,
        queueLength: 0,
        queueIndex: 0
      };
    },
    async neAct(action) {
      calls.push({ method: 'neAct', action });
      if (action === 'pause') {
        if (nePauseFail) return { ok: false, error: '暂停失败（测试模拟）' };
        nePlaying = false;
        nePausedForTest = true;
        return { ok: true, action: 'pause' };
      }
      if (action === 'play') {
        nePlaying = true;
        return { ok: true, action: 'play' };
      }
      if (action === 'toggle') {
        nePlaying = !nePlaying;
        return { ok: true, action: 'toggle' };
      }
      if (action === 'next' || action === 'prev') {
        nePosition = 0;
        return { ok: true, action };
      }
      if (action === 'mode') return { ok: true, playMode: 1 };
      return { ok: true, action };
    },
    async seek(platformName, pos) {
      calls.push({ method: 'seek', platform: platformName, position: pos });
      nePosition = pos;
      return { ok: true, position: pos };
    },
    async setVolume(source, value) {
      calls.push({ method: 'setVolume', source, volume: value });
      const target = Number(value);
      if (!Number.isFinite(target) || target < 0 || target > 1) {
        return { ok: false, status: 400, code: 'invalid-volume', error: '音量必须在 0 到 1 之间' };
      }
      neVolume = target;
      return { ok: true, action: 'volume', verified: true, volume: neVolume };
    },
    async playPlaylist(platformName, id, opts) {
      calls.push({ method: 'playPlaylist', platform: platformName, id, index: opts.index });
      if (platformName === 'ne') {
        nePlaying = true;
        nePausedForTest = false;
        return { ok: true, mode: 'play' };
      }
      return { ok: false, status: 400, error: '不支持的平台' };
    },
    async getQueue() {
      return { ok: true, list: [], index: 0, playMode: 0, total: 0 };
    },
    async actQueue(action, payload) {
      calls.push({ method: 'actQueue', action, payload });
      if (action === 'play') {
        nePlaying = true;
        nePausedForTest = false;
      }
      return { ok: true, action };
    },
    async getMine() {
      return { ok: true, created: [], subscribed: [], likedPlaylistId: null };
    },
    async getPlaylist(platformName, id) {
      calls.push({ method: 'getPlaylist', platform: platformName, id });
      return { ok: false, fallbackToPublic: true };
    },
    // 测试控制接口
    setNePlaying(value) {
      nePlaying = Boolean(value);
    },
    setNePauseFail(value) {
      nePauseFail = Boolean(value);
    },
    setNeUnverifiable(value) {
      neUnverifiable = Boolean(value);
    },
    isNePlaying() {
      return nePlaying;
    },
    wasNePausedByTest() {
      return nePausedForTest;
    }
  };
  return { platform, calls, caps };
}

function createMockQQFetchJson(tracks = QQ_TRACKS) {
  const calls = [];
  async function fetchJson(url) {
    calls.push(url);
    if (url.includes('client_music_search_songlist')) {
      return {
        data: {
          list: [{
            dissid: '7091034030',
            dissname: '电子派对',
            song_count: tracks.length,
            listennum: 12345,
            creator: { name: '测试创建者' },
            imgurl: ''
          }]
        }
      };
    }
    if (url.includes('fcg_get_diss_by_tag.fcg')) {
      return { data: { list: [] } };
    }
    if (url.includes('get_song_detail_yqq')) {
      const parsed = new URL(url);
      const payload = JSON.parse(parsed.searchParams.get('data') || '{}');
      const mid = String(payload && payload.detail && payload.detail.param && payload.detail.param.song_mid || '');
      const t = tracks.find((x) => x.mid === mid);
      return {
        code: 0,
        detail: {
          code: 0,
          data: {
            track_info: t ? {
              id: 100 + tracks.indexOf(t), mid: t.mid, name: t.name, title: t.name,
              singer: [{ name: t.artist }], album: { id: 1, mid: 'ALBUM000000001', name: t.album },
              interval: t.dur, type: 0, action: { switch: 403 }, pay: { payplay: 0 },
              file: { media_mid: t.mid, size_try: 0 }, vs: []
            } : null
          }
        }
      };
    }
    if (url.includes('u.y.qq.com') || url.includes('musicu.fcg')) {
      return {
        code: 0,
        req_1: {
          code: 0,
          data: {
            dirinfo: {
              id: 7091034030,
              title: '电子派对',
              host_nick: '测试创建者',
              songnum: tracks.length,
              dir_show: 1
            },
            songlist: tracks.map((t) => ({
              name: t.name,
              singer: [{ name: t.artist }],
              album: { name: t.album },
              interval: t.dur,
              ...(t.mid ? { mid: t.mid } : {})
            }))
          }
        }
      };
    }
    if (url.includes('music.163.com')) {
      return {
        code: 200,
        playlist: {
          id: 8801,
          name: '模拟网易云歌单',
          trackCount: 1,
          privacy: 0,
          creator: { nickname: 'TestUser' },
          trackIds: [{ id: 101 }]
        },
        result: { playlists: [] },
        songs: [{ id: 101, name: 'Track One', artists: [{ name: 'Artist One' }], album: { name: 'Album One' }, duration: 200000 }]
      };
    }
    return null;
  }
  return { fetchJson, calls };
}

module.exports = {
  QQ_TRACKS,
  createFakeQQWebAdapter,
  createFakePlatform,
  createMockQQFetchJson,
  createFakeVisibleSession
};

// 仅测试使用的“有界面页面/会话”模拟对象：不启动浏览器，不模拟键鼠，也不代表真实 QQ 音频。
// 通过 simulateNaturalStart 表示官网页面已由用户自然开始播放，用于验证服务与手机页面的接管行为。
function createFakeVisibleSession(options = {}) {
  const tracks = options.tracks || QQ_TRACKS.filter((t) => t.mid);
  const byMid = new Map(tracks.map((t) => [t.mid, t]));
  const MODE_TEXT = ['列表循环', '单曲循环', '随机播放', '顺序循环'];
  const calls = [];
  let alive = true;
  const state = {
    docId: '',
    targetId: options.targetId || 'target-visible-fake-1',
    pageReady: false,
    mid: '',
    title: '',
    artist: '',
    album: '',
    duration: 0,
    position: 0,
    playing: false,
    hasMedia: false,
    userActivated: options.userActivated === true,
    loggedIn: options.loggedIn !== false,
    playMode: Number.isInteger(options.playMode) ? options.playMode : 0,
    queue: [],
    modeStuck: false,
    seekStuck: false,
    queueFail: false,
    accountFail: false,
    accountLists: {
      created: [
        { id: '9821809044', name: '测试创建歌单', count: 2, cover: '' },
        { id: '1678878693', name: '测试空歌单', count: 0, cover: '' }
      ],
      subscribed: [
        { id: '9821809099', name: '测试收藏歌单', count: 1, cover: '' }
      ]
    }
  };
  const accountSongs = new Map([
    ['9821809044', tracks.slice(0, 2)],
    ['1678878693', []],
    ['9821809099', tracks.slice(0, 1)]
  ]);
  function applyTrack(mid) {
    const t = byMid.get(mid);
    state.mid = t ? t.mid : '';
    state.title = t ? t.name : '';
    state.artist = t ? t.artist : '';
    state.album = t ? t.album : '';
    state.duration = t ? t.dur : 0;
    state.position = 0;
  }
  function mmss(v) {
    const n = Math.max(0, Math.floor(v));
    return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  }
  function snapshot() {
    if (state.playing) state.position = Math.min(state.duration || state.position + 1, state.position + 0.5);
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
      loggedIn: state.loggedIn,
      playMode: state.playMode,
      playModeText: MODE_TEXT[state.playMode] || MODE_TEXT[0],
      flags: { loginRequired: !state.loggedIn },
      media,
      controls: {
        play: true,
        playText: state.playing ? '暂停' : '播放',
        next: true,
        prev: true,
        mode: true,
        modeText: MODE_TEXT[state.playMode] || MODE_TEXT[0]
      },
      focused: false,
      visibility: 'visible',
      userActivated: state.userActivated,
      transientActive: false
    };
  }
  function rawSong(t) {
    return {
      name: t.name,
      singer: [{ name: t.artist }],
      album: { name: t.album },
      interval: t.dur,
      ...(t.mid ? { mid: t.mid } : {})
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
      applyTrack(state.queue.length ? state.queue[0] : '');
      state.playing = false;
      state.hasMedia = false;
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
        const unique = mids.filter((mid, idx) => mids.indexOf(mid) === idx);
        const others = unique.filter((mid) => mid !== target);
        state.queue = [target, ...others];
        applyTrack(target);
        state.playing = false;
        state.hasMedia = true;
        return { ok: true, method: 'site-storage-sync', index: Math.max(0, state.queue.indexOf(target)), queueLength: state.queue.length };
      }
      if (expression.includes('/* op:select-queue-index */')) {
        this.storageSyncCalls++;
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        const marker = expression.match(/\/\* queue-index:(\d+) \*\//);
        const index = marker ? Number(marker[1]) : -1;
        if (!state.queue.length) return { ok: false, code: 'queue-unavailable' };
        if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) return { ok: false, code: 'queue-index-invalid' };
        const target = state.queue[index];
        if (!byMid.has(target)) return { ok: false, code: 'queue-index-invalid' };
        applyTrack(target);
        state.playing = false;
        state.hasMedia = true;
        return { ok: true, method: 'site-storage-sync', index, targetMid: target, queueLength: state.queue.length };
      }
      if (expression.includes('/* op:queue-add-next */')) {
        this.storageSyncCalls++;
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        const mid = (expression.match(/"mid":"([0-9A-Za-z]{14})"/) || [])[1] || '';
        if (!byMid.has(mid)) return { ok: false, code: 'invalid-mid' };
        if (!state.queue.length) state.queue = [state.mid || mid];
        const currentIndex = state.queue.indexOf(state.mid);
        const insertAt = currentIndex >= 0 ? currentIndex + 1 : 0;
        state.queue.splice(insertAt, 0, mid);
        return { ok: true, method: 'site-storage-sync', index: insertAt, queueLength: state.queue.length };
      }
      if (expression.includes('/* op:queue-move */')) {
        this.storageSyncCalls++;
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        const marker = expression.match(/"from":(\d+),"to":(\d+)/);
        const from = marker ? Number(marker[1]) : NaN;
        const to = marker ? Number(marker[2]) : NaN;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= state.queue.length || to >= state.queue.length) {
          return { ok: false, code: 'queue-index-invalid' };
        }
        if (from !== to) {
          const [moved] = state.queue.splice(from, 1);
          state.queue.splice(to, 0, moved);
        }
        const currentIndex = Math.max(0, state.queue.indexOf(state.mid));
        return { ok: true, method: 'site-storage-sync', index: currentIndex, queueLength: state.queue.length };
      }
      if (expression.includes('/* op:seek */')) {
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        const marker = expression.match(/\/\* seek-target:([0-9.]+) \*\//);
        const target = marker ? Number(marker[1]) : NaN;
        if (!Number.isFinite(target) || target < 0) return { ok: false, code: 'invalid-position' };
        if (!(state.duration > 0)) return { ok: false, code: 'seek-unavailable' };
        if (state.seekStuck) return { ok: true, method: 'progress-control', target, duration: state.duration };
        state.position = Math.min(Math.max(0, target), Math.max(0, state.duration - 0.1));
        return { ok: true, method: 'progress-control', target: state.position, duration: state.duration };
      }
      if (expression.includes('/* op:mode */')) {
        if (!state.modeStuck) state.playMode = (state.playMode + 1) % 4;
        return { ok: true, method: 'control' };
      }
      if (expression.includes('/* op:queue */')) {
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        if (state.queueFail) return { ok: false, code: 'queue-unavailable' };
        const mids = state.queue.filter((mid) => byMid.has(mid));
        const items = mids.map((mid) => {
          const t = byMid.get(mid);
          return { mid, name: t.name, artist: t.artist, duration: t.dur, disabled: false };
        });
        return { ok: true, items, pageIndex: state.queue.indexOf(state.mid), count: items.length };
      }
      if (expression.includes('/* op:account-playlists */')) {
        if (!state.loggedIn) return { ok: false, code: 'login-required', loggedIn: false };
        if (state.accountFail) return { ok: false, code: 'account-playlists-unavailable' };
        return {
          ok: true,
          loggedIn: true,
          created: clone(state.accountLists.created || []),
          subscribed: clone(state.accountLists.subscribed || [])
        };
      }
      if (expression.includes('/* op:account-playlist */')) {
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
        if (state.accountFail) return { ok: false, code: 'playlist-unavailable' };
        const marker = expression.match(/\/\* account-id:(\d+) \*\//);
        const id = marker ? marker[1] : '';
        const meta = [...(state.accountLists.created || []), ...(state.accountLists.subscribed || [])].find((x) => String(x.id) === id);
        if (!meta) return { ok: false, code: 'playlist-unavailable' };
        const songs = accountSongs.get(id) || (Array.isArray(meta.songs) ? meta.songs : []);
        const songlist = songs.map(rawSong);
        return { ok: true, id, name: meta.name || 'QQ 歌单', total: songlist.length, songlist };
      }
      if (expression.includes('/* op:play */')) {
        this.playActionCalls++;
        if (!state.loggedIn) return { ok: false, code: 'login-required' };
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
        const queue = state.queue.length ? state.queue : tracks.map((t) => t.mid);
        const idx = queue.indexOf(state.mid);
        const target = queue[(idx + dir + queue.length) % queue.length];
        const wasPlaying = state.playing;
        applyTrack(target);
        state.playing = wasPlaying;
        state.hasMedia = true;
        return { ok: true, method: 'control' };
      }
      if (expression.includes('/* op:snapshot */')) return snapshot();
      throw new Error('unexpected expression');
    },
    info() {
      return { pid: 424243, targetId: state.targetId, browser: 'test', alive: this.isAlive() };
    },
    isAlive() { return alive; },
    async close() { alive = false; return { ok: true }; },
    // 测试控制：模拟官网页面由用户自然开始播放（不是输入模拟）。
    simulateNaturalStart() {
      state.userActivated = true;
      state.hasMedia = true;
      state.playing = true;
      state.position = Math.max(state.position, 1);
    },
    simulateNaturalPause() {
      state.playing = false;
    },
    simulateLogin(value = true) {
      state.loggedIn = Boolean(value);
    },
    simulateExpireLogin() {
      state.loggedIn = false;
    },
    setPlayMode(value) {
      state.playMode = Number.isInteger(Number(value)) ? Math.max(0, Math.min(3, Number(value))) : 0;
    },
    setModeStuck(value) {
      state.modeStuck = Boolean(value);
    },
    setSeekStuck(value) {
      state.seekStuck = Boolean(value);
    },
    setQueueFail(value) {
      state.queueFail = Boolean(value);
    },
    setAccountFail(value) {
      state.accountFail = Boolean(value);
    },
    setQueue(mids = []) {
      const list = (Array.isArray(mids) ? mids : [])
        .map((mid) => (typeof mid === 'string' ? mid : mid && mid.mid))
        .filter((mid) => byMid.has(mid));
      state.queue = [...new Set(list)];
      if (state.queue.length && !state.queue.includes(state.mid)) applyTrack(state.queue[0]);
    },
    setAccountLists(lists = {}) {
      state.accountLists = clone({ created: lists.created || [], subscribed: lists.subscribed || [] });
    },
    disconnect() {
      alive = false;
    }
  };
}
