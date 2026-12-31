'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  createQQWebAdapter,
  normalizeBaseUrl,
  isValidMid,
  QQWebError,
  pageQueueMutation,
  pageResetShuffle
} = require('../server/platform/qq-web');
const {
  buildBrowserArgs,
  resolveBrowserExecutable,
  isDefaultProfilePath,
  QQWebError: CdpError
} = require('../server/platform/qq-web-cdp');

const WARPATH = '002cZQWJ4cEjkr';
const NEXT_TRACK = '004WLnRG0YP1dW';
const LOGIN_MID = 'LOGIN000000001';
const BLOCKED_MID = 'BLOCKED0000001';
const RESTRICT_MID = 'RESTRICT000000';
const PLAY_ERROR_MID = 'PLAYERR0000001';

const FAKE_TRACKS = {
  [WARPATH]: { mid: WARPATH, title: 'Warpath', artist: 'MIKS', album: 'Warpath', duration: 150 },
  [NEXT_TRACK]: { mid: NEXT_TRACK, title: '上上签', artist: '幸儿ECHASL', album: '上上签', duration: 246 },
  [LOGIN_MID]: { mid: LOGIN_MID, title: '登录样本', artist: '测试歌手', album: '测试专辑', duration: 60, flags: { loginRequired: true }, hasMedia: false },
  [BLOCKED_MID]: { mid: BLOCKED_MID, title: '拦截样本', artist: '测试歌手', album: '测试专辑', duration: 60, flags: { autoplayBlocked: true }, hasMedia: false },
  [RESTRICT_MID]: { mid: RESTRICT_MID, title: '受限样本', artist: '测试歌手', album: '测试专辑', duration: 60, flags: { restricted: true }, hasMedia: false },
  [PLAY_ERROR_MID]: { mid: PLAY_ERROR_MID, title: '错误样本', artist: '测试歌手', album: '测试专辑', duration: 60, flags: { playbackError: true }, hasMedia: false }
};

function createFakeWorld(overrides = {}) {
  const configs = [];
  const sessions = [];
  const tracks = { ...FAKE_TRACKS, ...(overrides.tracks || {}) };
  const factory = async (config) => {
    configs.push(config);
    const session = {
      config,
      alive: true,
      pageClosed: false,
      closedCount: 0,
      recoverCount: 0,
      navigateCalls: [],
      evaluateCalls: [],
      clickCalls: [],
      activationCalls: [],
      queueSyncs: [],
      trackInfoCalls: [],
      queueAddCalls: [],
      queueIndexCalls: [],
      backupCalls: 0,
      restoreCalls: 0,
      shuffleResetCalls: [],
      staleShuffleRepairCalls: [],
      documentLoads: 0,
      clickOutcome: 'ok',
      failNextEvaluate: null,
      failAfterAction: false,
      ignoreNext: false,
      targetId: `target-${sessions.length + 1}`,
      state: null,
      setTrack(mid) {
        const base = tracks[mid] || tracks[WARPATH];
        this.state = {
          mid: base.mid,
          title: base.title,
          artist: base.artist,
          album: base.album,
          duration: base.duration,
          position: 0,
          playing: false,
          hasMedia: base.hasMedia !== false,
          flags: { ...(base.flags || {}) },
          nextMid: base.nextMid || null,
          prevMid: base.prevMid || null,
          muted: false,
          volume: 0.45,
          volumeStuck: false,
          volumeMissing: false,
          loggedIn: true,
          playMode: 0,
          queue: [WARPATH, NEXT_TRACK],
          modeStuck: false,
          seekStuck: false,
          queueFail: false,
          accountFail: false,
          uiPausedOptimistic: false,
          ...(overrides.pageState || {})
        };
        if (!Number.isInteger(this.state.docInitialIndex)) {
          const q = Array.isArray(this.state.queue) ? this.state.queue : [];
          this.state.docInitialIndex = Math.max(0, q.indexOf(this.state.mid));
        }
      },
      isAlive() { return this.alive; },
      async navigate(url) {
        this.navigateCalls.push(url);
        if (overrides.navigateError) throw new CdpError(overrides.navigateError.code || 'navigation-failed', '导航失败');
        if (this.pageClosed) throw new CdpError('page-closed', '页面已关闭');
        const mid = new URL(url).searchParams.get('mid');
        if (!mid && this.officialPromptMode && this.state) {
          // 模拟官网播放器按当前存储队列重新载入文档：首次提示点击使用新文档装载时的索引。
          const prev = this.state;
          const queue = Array.isArray(prev.queue) ? prev.queue.slice() : [];
          const currentMid = prev.mid || queue[0] || WARPATH;
          const base = tracks[currentMid] || tracks[WARPATH];
          this.documentLoads++;
          this.state = {
            ...prev,
            mid: base.mid,
            title: base.title,
            artist: base.artist,
            album: base.album,
            duration: base.duration,
            position: 0,
            playing: false,
            hasMedia: base.hasMedia !== false,
            flags: { ...(prev.flags || {}), autoplayBlocked: true },
            userActivated: false,
            queue,
            docInitialIndex: Math.max(0, queue.indexOf(currentMid)),
            uiPausedOptimistic: false
          };
          return { ok: true };
        }
        this.setTrack(mid);
        return { ok: true };
      },
      async recoverPage() {
        this.recoverCount++;
        if (!this.alive) throw new CdpError('browser-disconnected', '连接已断开');
        this.pageClosed = false;
        return this.targetId;
      },
      async close() {
        this.closedCount++;
        this.alive = false;
        return { ok: true };
      },
      applyOfficialPromptClick() {
        if (this.clickOutcome === 'fail') return { ok: false, code: 'click-failed' };
        if (this.clickOutcome === 'no-activate') {
          this.state.flags = { ...(this.state.flags || {}), autoplayBlocked: true };
          this.state.userActivated = false;
          this.state.playing = false;
          return { ok: true, clicked: true, buttonText: '开始播放', x: 123.5, y: 456.5 };
        }
        this.state.userActivated = true;
        this.state.flags = { ...(this.state.flags || {}), autoplayBlocked: false };
        this.state.uiPausedOptimistic = false;
        if (this.clickOutcome === 'wrong-track' || this.clickOutcome === 'wrong-track-late') {
          const wrong = tracks[WARPATH] || tracks[NEXT_TRACK];
          this.state.mid = wrong.mid;
          this.state.title = wrong.title;
          this.state.artist = wrong.artist;
          this.state.album = wrong.album;
          this.state.duration = wrong.duration;
          this.state.playing = false;
          this.state.position = 0;
          // late 模拟实测：点击返回约 0.2 秒后才开始播成另一首。
          this.pendingLateStart = this.clickOutcome === 'wrong-track-late' ? 2 : 0;
          return { ok: true, clicked: true, buttonText: '开始播放', x: 123.5, y: 456.5 };
        }
        // 官网首播提示点击会沿用当前文档装载时记住的队列索引；只同步队列存储、
        // 不重载文档时，非零旧索引会落到调序后的其他曲目上。
        const queue = Array.isArray(this.state.queue) ? this.state.queue : [];
        const staleIndex = Number.isInteger(this.state.docInitialIndex)
          ? this.state.docInitialIndex
          : Math.max(0, queue.indexOf(this.state.mid));
        const chosenMid = queue[staleIndex] || this.state.mid;
        if (chosenMid && chosenMid !== this.state.mid) {
          const wrong = tracks[chosenMid] || tracks[NEXT_TRACK];
          this.state.mid = wrong.mid;
          this.state.title = wrong.title;
          this.state.artist = wrong.artist;
          this.state.album = wrong.album;
          this.state.duration = wrong.duration;
          this.state.playing = true;
          this.state.position = 0;
          return { ok: true, clicked: true, buttonText: '开始播放', x: 123.5, y: 456.5 };
        }
        this.state.playing = true;
        this.state.position = 0;
        return { ok: true, clicked: true, buttonText: '开始播放', x: 123.5, y: 456.5 };
      },
      async activateOfficialPrompt(expression) {
        if (String(expression).includes('/* op:play */')) {
          this.activationCalls.push({ expression, userActivatedBefore: Boolean(this.state.userActivated) });
          if (!this.alive) throw new CdpError('browser-disconnected', '连接已断开');
          this.state.userActivated = true;
          this.state.playing = true;
          return { ok: true, method: 'media' };
        }
        if (!String(expression).includes('/* op:official-prompt-click */')) throw new Error('unexpected user gesture expression');
        this.activationCalls.push({ expression, userActivatedBefore: Boolean(this.state.userActivated) });
        if (!this.alive) throw new CdpError('browser-disconnected', '连接已断开');
        return this.applyOfficialPromptClick();
      },
      async clickAt(x, y) {
        this.clickCalls.push({ x, y });
        this.clickCalls[this.clickCalls.length - 1].userActivatedBefore = Boolean(this.state.userActivated);
        if (!this.alive) throw new CdpError('browser-disconnected', '连接已断开');
        return this.applyOfficialPromptClick();
      },
      info() {
        return { pid: 1000 + sessions.length, targetId: this.targetId, browser: 'test', alive: this.isAlive() };
      },
      async evaluate(expression, evalOptions = {}) {
        this.evaluateCalls.push({ expression, options: evalOptions });
        if (this.failNextEvaluate) {
          const error = this.failNextEvaluate;
          this.failNextEvaluate = null;
          throw error;
        }
        if (!this.alive) throw new CdpError('browser-disconnected', '连接已断开');
        if (this.pageClosed) throw new CdpError('page-closed', '页面已关闭');
        if (evalOptions.userGesture !== undefined) throw new Error('adapter must not set userGesture');
        if (expression.includes('/* op:snapshot */')) return this.snapshot();
        if (expression.includes('/* op:track-info */')) {
          this.trackInfoCalls.push(expression);
          const configured = overrides.trackInfoTracks;
          if (Array.isArray(configured)) return { ok: true, tracks: configured };
          if (configured && typeof configured === 'object' && Array.isArray(configured.tracks)) return { ok: true, tracks: configured.tracks };
          return { ok: false, code: 'track-info-unavailable' };
        }
        if (expression.includes('/* op:stored-queue */')) {
          if (overrides.storedQueue && Array.isArray(overrides.storedQueue.queue)) {
            return { ok: true, queue: overrides.storedQueue.queue, index: Number(overrides.storedQueue.index) || 0 };
          }
          return { ok: false, code: 'queue-unavailable' };
        }
        if (expression.includes('/* op:reset-stale-shuffle */')) {
          this.staleShuffleRepairCalls.push(expression);
          return { ok: true, reset: true, method: 'player-instance' };
        }
        if (expression.includes('/* op:reset-shuffle */')) {
          this.shuffleResetCalls.push(expression);
          return { ok: true, method: 'player-instance' };
        }
        if (expression.includes('/* op:queue-move */')) {
          return { ok: true, method: 'site-storage-sync', index: 0, queueLength: 2 };
        }
        if (expression.includes('/* op:queue-add-next */')) {
          this.queueAddCalls.push(expression);
          if (this.queueAddResult) return this.queueAddResult;
          return { ok: true, method: 'site-storage-sync', index: 1, queueLength: 2 };
        }
        if (expression.includes('/* op:extra */')) {
          if (this.state.volumeMissing) return { ok: false };
          const matched = expression.match(/"volume",\s*(-?[0-9.]+)/);
          if (!matched) return { ok: false };
          const coord = Number(matched[1]);
          if (!this.state.volumeStuck) {
            this.state.volume = Math.max(0, Math.min(1, 0.94 * coord + 0.03));
          }
          return { ok: true };
        }
        if (expression.includes('/* op:mode */')) {
          if (!this.state.modeStuck) this.state.playMode = (Number(this.state.playMode) + 1) % 4;
          return { ok: true, method: 'control' };
        }
        if (expression.includes('/* op:seek */')) {
          const marker = expression.match(/\/\* seek-target:([0-9.]+) \*\//);
          const target = marker ? Number(marker[1]) : NaN;
          if (!Number.isFinite(target) || target < 0) return { ok: false, code: 'invalid-position' };
          if (!(this.state.duration > 0)) return { ok: false, code: 'seek-unavailable' };
          if (!this.state.seekStuck) {
            this.state.position = Math.min(Math.max(0, target), Math.max(0, this.state.duration - 0.1));
          }
          return { ok: true, method: 'progress-control', target };
        }
        if (expression.includes('/* op:queue */')) {
          if (this.state.queueFail) return { ok: false, code: 'queue-unavailable' };
          const queue = Array.isArray(this.state.queue) ? this.state.queue : [];
          return {
            ok: true,
            items: queue.map((mid) => {
              const base = tracks[mid] || { mid, title: mid, artist: '', duration: 0 };
              return { mid, name: base.title, artist: base.artist, duration: base.duration, disabled: false };
            }),
            pageIndex: Math.max(0, queue.indexOf(this.state.mid)),
            count: queue.length
          };
        }
        if (expression.includes('/* op:select-queue */')) {
          const match = expression.match(/\)\((\[[\s\S]*?\]),\s*"([0-9A-Za-z]+)"\)/);
          let list = [];
          let target = '';
          try {
            list = match ? JSON.parse(match[1]) : [];
            target = match ? match[2] : '';
          } catch { list = []; }
          this.queueSyncs.push({ queue: list, target });
          const base = tracks[target] || tracks[WARPATH];
          const wasPlaying = Boolean(this.state.playing) && this.state.mid === target;
          this.state.mid = target || base.mid;
          this.state.title = base.title;
          this.state.artist = base.artist;
          this.state.album = base.album;
          this.state.duration = base.duration;
          this.state.hasMedia = base.hasMedia !== false;
          if (!wasPlaying) {
            this.state.playing = false;
            this.state.position = 0;
          }
          this.state.queue = list.map((song) => song && song.mid).filter(Boolean);
          this.state.queueFirstMid = this.state.queue[0] || this.state.mid;
          this.state.queueCurrentMid = this.state.mid;
          this.state.queueCount = list.length;
          if (this.officialPromptMode && !wasPlaying) {
            this.state.flags = { ...(this.state.flags || {}), autoplayBlocked: true };
            this.state.userActivated = false;
            this.state.uiPausedOptimistic = this.state.optimisticPauseWhileBlocked === true;
          }
          return {
            ok: true,
            method: 'site-storage-sync',
            index: Math.max(0, list.findIndex((song) => song && song.mid === target)),
            queueLength: list.length
          };
        }
        if (expression.includes('/* op:backup-activation-queue */')) {
          this.backupCalls++;
          this.activationBackup = { state: JSON.parse(JSON.stringify(this.state)) };
          return { ok: true, hadQueue: Boolean(this.state.hasStoredQueue !== false) };
        }
        if (expression.includes('/* op:clear-activation-queue */')) {
          this.clearBackupCalls = (this.clearBackupCalls || 0) + 1;
          return { ok: true };
        }
        if (expression.includes('/* op:restore-activation-queue */')) {
          this.restoreCalls++;
          if (!this.activationBackup) return { ok: false, code: 'no-backup' };
          this.state = this.activationBackup.state;
          return { ok: true, restored: 'queue' };
        }
        if (expression.includes('/* op:dismiss-trial-notice */')) {
          if (this.state.trialNotice) {
            this.state.trialNotice = false;
            this.state.promptObscured = false;
            return { ok: true, dismissed: 1 };
          }
          return { ok: true, dismissed: 0 };
        }
        if (expression.includes('/* op:official-prompt */')) {
          const st = this.state;
          const flags = st.flags || {};
          const queueFirstMid = st.queueFirstMid || '';
          const queueCurrentMid = st.queueCurrentMid || st.mid;
          if (st.promptMissing) return { ok: false, code: 'prompt-missing' };
          if (st.promptObscured) return { ok: false, code: 'button-obscured' };
          if (!(st.mid && flags.autoplayBlocked && !st.userActivated)) return { ok: false, code: 'prompt-missing' };
          return {
            ok: true,
            code: null,
            dialogText: '由于您的浏览器设置，音乐无法自动播放，请手动点击播放。 开始播放',
            buttonText: '开始播放',
            x: 123.5,
            y: 456.5,
            hitOk: true,
            queueFirstMid: queueFirstMid || st.mid,
            queueCurrentMid,
            queueIndex: 0,
            queueCount: st.queueCount || 1,
            pointerEvents: 'auto'
          };
        }
        if (expression.includes('/* op:select-queue-index */')) {
          this.queueIndexCalls.push(expression);
          const marker = expression.match(/\/\* queue-index:(\d+) \*\//);
          const index = marker ? Number(marker[1]) : -1;
          const queue = Array.isArray(this.state.queue) ? this.state.queue : [];
          if (!queue.length) return { ok: false, code: 'queue-unavailable' };
          if (!Number.isInteger(index) || index < 0 || index >= queue.length) return { ok: false, code: 'queue-index-invalid' };
          const targetMid = queue[index];
          if (!tracks[targetMid]) return { ok: false, code: 'queue-index-invalid' };
          const keep = { ...this.state };
          this.setTrack(targetMid);
          this.state.playMode = keep.playMode;
          this.state.queue = queue;
          this.state.loggedIn = keep.loggedIn;
          this.state.userActivated = keep.userActivated;
          return { ok: true, index, targetMid, queueLength: queue.length };
        }
        if (expression.includes('/* op:account-playlists */')) {
          if (this.state.accountFail) return { ok: false, code: 'account-playlists-unavailable' };
          return {
            ok: true,
            loggedIn: true,
            created: overrides.accountPlaylists && overrides.accountPlaylists.created
              ? overrides.accountPlaylists.created
              : [{ id: '9821809044', name: '测试创建歌单', count: 2, cover: '' }],
            subscribed: overrides.accountPlaylists && overrides.accountPlaylists.subscribed
              ? overrides.accountPlaylists.subscribed
              : []
          };
        }
        if (expression.includes('/* op:account-playlist */')) {
          if (this.state.accountFail) return { ok: false, code: 'playlist-unavailable' };
          const marker = expression.match(/\/\* account-id:(\d+) \*\//);
          const id = marker ? marker[1] : '';
          if (id !== '9821809044') return { ok: false, code: 'playlist-unavailable' };
          const songlist = [WARPATH, NEXT_TRACK].map((mid) => ({
            name: tracks[mid].title,
            singer: [{ name: tracks[mid].artist }],
            album: { name: tracks[mid].album },
            interval: tracks[mid].duration,
            mid
          }));
          return { ok: true, id, name: '测试创建歌单', total: songlist.length, songlist };
        }
        if (expression.includes('/* op:pause */')) {
          if (!this.state.hasMedia && !this.state.playing) return { ok: false, code: 'not-playing' };
          this.state.playing = false;
          return { ok: true, method: this.state.hasMedia ? 'media' : 'control' };
        }
        if (expression.includes('/* op:play */')) {
          const flags = this.state.flags || {};
          if (flags.loginRequired || flags.restricted || flags.playbackError) return { ok: false, code: 'blocked' };
          if (flags.autoplayBlocked) return { ok: false, code: 'needs-user-gesture' };
          if (!this.state.hasMedia) return { ok: false, code: 'no-media' };
          this.state.playing = true;
          if (this.failAfterAction) {
            this.failAfterAction = false;
            this.failNextEvaluate = new CdpError('browser-disconnected', '动作后连接中断');
          }
          return { ok: true, method: 'media' };
        }
        if (expression.includes('/* op:next */')) {
          if (this.state.nextMid) {
            const wasPlaying = this.state.playing;
            this.setTrack(this.state.nextMid);
            this.state.playing = wasPlaying;
          } else if (!this.ignoreNext) {
            // no next track configured: keep UI unchanged
          }
          return { ok: true, method: 'control' };
        }
        if (expression.includes('/* op:prev */')) {
          if (this.state.prevMid) {
            const wasPlaying = this.state.playing;
            this.setTrack(this.state.prevMid);
            this.state.playing = wasPlaying;
          }
          return { ok: true, method: 'control' };
        }
        throw new Error('unexpected page expression');
      },
      snapshot() {
        if (this.pendingLateStart > 0) {
          this.pendingLateStart--;
          if (this.pendingLateStart === 0) {
            this.state.playing = true;
            this.state.position = 0;
          }
        }
        const s = this.state;
        if (s.playing) s.position += 0.25;
        const media = s.hasMedia ? [{
          currentTime: s.position,
          duration: s.duration,
          paused: !s.playing,
          ended: false,
          muted: s.muted,
          errorCode: null,
          readyState: 4
        }] : [];
        const mmss = (v) => `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(Math.floor(v % 60)).padStart(2, '0')}`;
        return {
          pageReady: true,
          wrongPage: false,
          originOk: true,
          pathOk: true,
          mid: s.mid,
          title: s.title,
          artist: s.artist,
          album: s.album,
          clockText: `${mmss(s.position)} / ${mmss(s.duration)}`,
          clockPosition: Math.floor(s.position),
          clockDuration: s.duration,
          progressPercent: s.duration > 0 ? Math.max(0, Math.min(100, s.position / s.duration * 100)) : null,
          flags: { ...s.flags },
          media,
          loggedIn: s.loggedIn !== false,
          playMode: Number.isInteger(s.playMode) ? s.playMode : 0,
          playModeText: ['列表循环', '单曲循环', '随机播放', '顺序循环'][Number(s.playMode) || 0],
          volume: Number.isFinite(Number(s.volume)) ? Number(s.volume) : null,
          controls: {
            play: true,
            playActive: Boolean(s.playing || s.uiPausedOptimistic),
            playText: (s.playing || s.uiPausedOptimistic) ? '暂停' : '播放',
            next: true,
            prev: true,
            mode: true,
            modeText: ['列表循环', '单曲循环', '随机播放', '顺序循环'][Number(s.playMode) || 0]
          },
          focused: Boolean(overrides.focused),
          visibility: overrides.visibility || 'hidden',
          userActivated: Boolean(s.userActivated),
          transientActive: false
        };
      }
    };
    session.setTrack(WARPATH);
    sessions.push(session);
    return session;
  };
  return { factory, configs, sessions };
}

function fastOptions(extra = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-adapter-unit-'));
  return {
    profileDir,
    pollMs: 2,
    settleMs: 15,
    navigationTimeoutMs: 300,
    playVerifyTimeoutMs: 500,
    progressSampleMs: 12,
    minProgress: 0.1,
    pauseObserveMs: 8,
    blockedPlayProbeMs: 5,
    trackSwitchTimeoutMs: 150,
    evaluateTimeoutMs: 2000,
    ...extra
  };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

test('QQ Chrome：空白的手势状态可发起播放，官网报告拦截时按实返回', async () => {
  const world = createFakeWorld({ pageState: { userActivated: false } });
  const opts = fastOptions({
    enabled: true, preserveDocument: true, requireObservedAutoplayBlock: true, sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const initial = await adapter.status();
    assert.equal(initial.firstPlayRequired, false);
    const played = await adapter.act('play');
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.ok(played.positionDelta > 0);
    const session = world.sessions[0];
    session.setTrack(BLOCKED_MID);
    const blocked = await adapter.act('play');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'needs-user-gesture');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 适配器：按官网读回校准设置任意音量，控制缺失或未变化不假成功', async () => {
  const world = createFakeWorld();
  const opts = fastOptions({
    enabled: true, preserveDocument: true, extraControls: true, volumeSettleMs: 30, sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const session = world.sessions[0];
    const before = await adapter.status();
    assert.equal(before.volume, 0.45);

    const set = await adapter.act('volume', { value: 0.82 });
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(set.verified, true);
    assert.ok(Math.abs(set.volume - 0.82) <= 0.02, String(set.volume));
    assert.ok(Math.abs(session.state.volume - 0.82) <= 0.02);
    assert.ok(session.evaluateCalls.filter(c => c.expression.includes('/* op:extra */')).length >= 2, '应按官网实际读回调校坐标');

    const invalid = await adapter.act('volume', { value: 1.2 });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'invalid-volume');
    assert.equal(invalid.status, 400);

    const unchanged = await adapter.act('volume', { value: set.volume });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.unchanged, true);

    session.state.volumeMissing = true;
    const missing = await adapter.act('volume', { value: 0.5 });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'volume-unavailable');
    session.state.volumeMissing = false;

    session.state.volumeStuck = true;
    const stuck = await adapter.act('volume', { value: 0.22 });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.code, 'volume-not-verified');
    assert.equal(await adapter.status().then(s => s.volume), set.volume, '未确认时不改写真实读回值');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：默认关闭、显式启用，不静默回落网易云', async () => {
  const disabled = createQQWebAdapter();
  const caps = await disabled.caps();
  assert.equal(caps.adapter, 'qq-web');
  assert.equal(caps.mode, 'opt-in');
  assert.equal(caps.defaultEnabled, false);
  assert.equal(caps.enabled, false);
  assert.equal(caps.capabilities.fallbackToNetease, false);
  const start = await disabled.start();
  assert.equal(start.ok, false);
  assert.equal(start.code, 'disabled');
  const select = await disabled.select(WARPATH);
  assert.equal(select.ok, false);
  assert.equal(select.code, 'disabled');
  const status = await disabled.status();
  assert.equal(status.ok, false);
  assert.equal(status.code, 'disabled');
  const act = await disabled.act('play');
  assert.equal(act.ok, false);
  assert.equal(act.code, 'disabled');
  const reconnect = await disabled.reconnect();
  assert.equal(reconnect.code, 'disabled');
});

test('QQ 网页适配器：只允许官网地址，本地测试地址需显式允许，歌曲编号严格校验', () => {
  assert.equal(normalizeBaseUrl('https://y.qq.com', false), 'https://y.qq.com');
  assert.equal(normalizeBaseUrl('https://y.qq.com/', false), 'https://y.qq.com');
  for (const bad of [
    'https://evil.example',
    'http://y.qq.com',
    'https://y.qq.com.evil.example',
    'https://y.qq.com/path',
    'https://user:pass@y.qq.com',
    'https://y.qq.com?x=1'
  ]) {
    assert.throws(() => normalizeBaseUrl(bad, false), (error) => error instanceof QQWebError && error.code === 'invalid-origin');
  }
  assert.throws(() => normalizeBaseUrl('http://127.0.0.1:1234', false), (error) => error.code === 'invalid-origin');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:1234', true), 'http://127.0.0.1:1234');
  assert.equal(normalizeBaseUrl('http://localhost:2222/', true), 'http://localhost:2222');
  assert.throws(() => normalizeBaseUrl('http://127.0.0.1.evil.example', true), (error) => error.code === 'invalid-origin');
  assert.equal(isValidMid(WARPATH), true);
  assert.equal(isValidMid(NEXT_TRACK), true);
  for (const bad of ['', '123', '002cZQWJ4cEjkrx', '../x', 'abc def', '上上签']) {
    assert.equal(isValidMid(bad), false);
  }
});

test('QQ 网页适配器：拒绝日常浏览器配置与不安全根目录，浏览器参数不绕过限制', async () => {
  const winEnv = {
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERPROFILE: 'C:\\Users\\test'
  };
  assert.equal(isDefaultProfilePath('C:\\Users\\test\\AppData\\Local\\Microsoft\\Edge\\User Data', { platform: 'win32', env: winEnv }), true);
  assert.equal(isDefaultProfilePath('C:\\Users\\test\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default', { platform: 'win32', env: winEnv }), true);
  assert.equal(isDefaultProfilePath('C:\\Users\\test\\AppData\\Local\\Google\\Chrome\\User Data', { platform: 'win32', env: winEnv }), true);
  assert.equal(isDefaultProfilePath('C:\\Users\\test\\AppData\\Local\\Temp\\lmr-qq-profile', { platform: 'win32', env: winEnv }), false);
  assert.equal(isDefaultProfilePath('/Users/test/Library/Application Support/Google/Chrome', { platform: 'darwin', env: { HOME: '/Users/test' } }), true);
  assert.equal(isDefaultProfilePath('/Users/test/Library/Application Support/Microsoft Edge/Default', { platform: 'darwin', env: { HOME: '/Users/test' } }), true);
  assert.equal(isDefaultProfilePath('/Users/test/qq-dedicated-profile', { platform: 'darwin', env: { HOME: '/Users/test' } }), false);

  let created = 0;
  const world = createFakeWorld();
  const fakeFactory = async (config) => { created++; return world.factory(config); };
  const unsafe = createQQWebAdapter({
    ...fastOptions(),
    enabled: true,
    platform: 'win32',
    env: winEnv,
    profileDir: 'C:\\Users\\test\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default',
    sessionFactory: fakeFactory
  });
  const start = await unsafe.start();
  assert.equal(start.ok, false);
  assert.equal(start.code, 'unsafe-profile');
  assert.equal(created, 0);

  const args = buildBrowserArgs({ profileDir: 'C:\\temp\\lmr-profile', muteAudio: true });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.includes('--mute-audio'));
  assert.ok(args.includes('--user-data-dir=C:\\temp\\lmr-profile'));
  const joined = args.join(' ');
  assert.ok(!/autoplay-policy|no-sandbox|disable-web-security|disable-features/.test(joined));
  const unmutedArgs = buildBrowserArgs({ profileDir: '/tmp/lmr-profile', muteAudio: false });
  assert.ok(!unmutedArgs.includes('--mute-audio'));
  const normalHeadedArgs = buildBrowserArgs({ profileDir: 'C:\\temp\\lmr-profile', muteAudio: false, headed: true });
  assert.ok(!normalHeadedArgs.includes('--no-startup-window'));
  assert.ok(normalHeadedArgs.includes('about:blank'));
  const nonActivatingArgs = buildBrowserArgs({ profileDir: 'C:\\temp\\lmr-profile', muteAudio: false, headed: true, nonActivating: true });
  assert.ok(nonActivatingArgs.includes('--no-startup-window'));
  assert.ok(!nonActivatingArgs.includes('about:blank'));
  assert.ok(!nonActivatingArgs.includes('--headless=new'));
  assert.ok(nonActivatingArgs.includes('--remote-debugging-pipe'));
  assert.ok(!/autoplay-policy|no-sandbox|disable-web-security|disable-features/.test(nonActivatingArgs.join(' ')));

  const winExe = resolveBrowserExecutable({
    platform: 'win32',
    env: winEnv,
    exists: (p) => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  assert.equal(winExe.name, 'edge');
  assert.equal(winExe.path, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  const macExe = resolveBrowserExecutable({
    platform: 'darwin',
    env: { HOME: '/Users/test' },
    exists: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  });
  assert.equal(macExe.name, 'chrome');
  assert.equal(macExe.path, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const userMacExe = resolveBrowserExecutable({
    platform: 'darwin',
    env: { HOME: '/Users/test' },
    exists: (p) => p === '/Users/test/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  });
  assert.equal(userMacExe.name, 'chrome');
  assert.equal(userMacExe.path, '/Users/test/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const macChromeFirst = resolveBrowserExecutable({
    platform: 'darwin',
    env: { HOME: '/Users/test' },
    exists: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' || p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  });
  assert.equal(macChromeFirst.name, 'chrome', 'macOS 默认优先 Google Chrome，不要求安装 Edge');
  assert.equal(resolveBrowserExecutable({ platform: 'darwin', env: { HOME: '/Users/test' }, exists: () => false }).path, '');
  assert.equal(resolveBrowserExecutable({ platform: 'win32', env: winEnv, executablePath: 'msedge.exe', exists: () => true }).reason, 'invalid-browser-path');
});

test('QQ 网页适配器：官方提示点击是唯一的 userGesture 入口，只点官网“开始播放”并拒绝置前与其它放行开关', () => {
  const cdpSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'platform', 'qq-web-cdp.js'), 'utf8');
  const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'platform', 'qq-web.js'), 'utf8');
  const all = cdpSource + '\n' + adapterSource;
  for (const pattern of [
    /Page\.bringToFront/,
    /Target\.activateTarget/,
    /Input\.insertText/,
    /autoplay-policy/,
    /--no-sandbox/,
    /upload_btns__item/,
    /netscape|cookie\.sqlite|Local State/i
  ]) {
    assert.equal(pattern.test(all), false, String(pattern));
  }
  assert.match(cdpSource, /const allowInputClick = options\.allowInputClick === true;/);
  // 唯一允许 userGesture: true 的位置：CDP 的 activateOfficialPrompt，且必须先显式 allowInputClick。
  const actStart = cdpSource.indexOf('async function activateOfficialPrompt(');
  const actEnd = cdpSource.indexOf('async function clickAt(x, y)', actStart);
  assert.ok(actStart > 0 && actEnd > actStart);
  const actSource = cdpSource.slice(actStart, actEnd);
  assert.match(actSource, /allowInputClick/);
  assert.match(actSource, /Runtime\.evaluate/);
  assert.match(actSource, /userGesture:\s*true/);
  assert.equal(/userGesture:\s*true/.test(cdpSource.slice(0, actStart) + cdpSource.slice(actEnd) + adapterSource), false);
  assert.match(cdpSource, /userGesture:\s*false/);
  // QQ 适配器只调用这一个受控入口，不再用坐标输入；只有出现官网自动播放提示时才走到它。
  assert.equal(/session\.clickAt/.test(adapterSource), false);
  assert.match(adapterSource, /session\.activateOfficialPrompt\(activateOfficialPromptExpression\(origin\)/);
  assert.match(adapterSource, /\/\* op:official-prompt-click \*\//);
  // 自动关闭的只能是官网“30秒试听片段”告知弹窗里的取消/关闭按钮，不碰会员或播放键。
  assert.match(adapterSource, /正在播放30秒歌曲试听片段\|开通会员畅享VIP歌曲/);
  assert.match(adapterSource, /\^\(取消\|关闭\|知道了\)\$/);
  // 仍保留的唯一坐标输入入口（网易云复用 CDP clickAt），且只有这一处 dispatchMouseEvent。
  assert.equal((cdpSource.match(/Input\.dispatchMouseEvent/g) || []).length, 1);
  assert.equal((adapterSource.match(/Input\.dispatch/g) || []).length, 0);
  const clickStart = cdpSource.indexOf('async function clickAt(x, y)');
  const clickEnd = cdpSource.indexOf('function info()', clickStart);
  assert.ok(clickStart > 0 && clickEnd > clickStart);
  const clickSource = cdpSource.slice(clickStart, clickEnd);
  assert.match(clickSource, /allowInputClick/);
  assert.match(clickSource, /Input\.dispatchMouseEvent/);
  assert.match(clickSource, /mousePressed/);
  assert.match(clickSource, /mouseReleased/);
  assert.equal(/Input\.dispatch/.test(cdpSource.slice(0, clickStart) + cdpSource.slice(clickEnd)), false);
});

test('QQ 网页适配器：后台读取曲名歌手、连续进度、暂停恢复、指定切歌与同一播放器', async () => {
  const world = createFakeWorld({
    tracks: {
      [WARPATH]: { ...FAKE_TRACKS[WARPATH], nextMid: NEXT_TRACK },
      [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], prevMid: WARPATH }
    }
  });
  const opts = fastOptions({ enabled: true, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    assert.equal((await adapter.start()).ok, true);
    const first = await adapter.select(WARPATH);
    assert.equal(first.ok, true);
    assert.equal(first.selected, true);
    assert.equal(first.mid, WARPATH);
    assert.equal(first.title, 'Warpath');
    assert.equal(first.artist, 'MIKS');
    assert.equal(first.album, 'Warpath');
    assert.equal(first.duration, 150);
    assert.equal(first.background, true);
    assert.equal(first.focused, false);
    assert.equal(first.visibility, 'hidden');
    assert.equal(first.playing, false);
    assert.equal(first.transport, true);
    assert.equal(world.sessions.length, 1);
    const firstTarget = adapter.diagnostics().targetId;

    const started = await adapter.act('play');
    assert.equal(started.ok, true);
    assert.equal(started.action, 'play');
    assert.equal(started.playing, true);
    assert.equal(started.status, 'Playing');
    assert.ok(started.positionDelta >= 0.1);

    const s1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const s2 = await adapter.status();
    assert.equal(s1.playing, true);
    assert.equal(s2.playing, true);
    assert.ok(s2.position > s1.position + 0.1, '连续进度应推进');

    const paused = await adapter.act('pause');
    assert.equal(paused.ok, true);
    assert.equal(paused.playing, false);
    assert.equal(paused.verified, true);
    const p1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const p2 = await adapter.status();
    assert.equal(p1.playing, false);
    assert.ok(Math.abs(p2.position - p1.position) <= 0.1, '暂停后进度应保持');

    const resumed = await adapter.act('play');
    assert.equal(resumed.ok, true);
    assert.equal(resumed.playing, true);
    assert.ok(resumed.position >= paused.position - 0.1);

    const toggled = await adapter.act('toggle');
    assert.equal(toggled.ok, true);
    assert.equal(toggled.action, 'toggle');
    assert.equal(toggled.toggleDirection, 'pause');
    assert.equal(toggled.playing, false);
    const toggledBack = await adapter.act('toggle');
    assert.equal(toggledBack.ok, true);
    assert.equal(toggledBack.toggleDirection, 'play');
    assert.equal(toggledBack.playing, true);

    const next = await adapter.act('next');
    assert.equal(next.ok, true);
    assert.equal(next.action, 'next');
    assert.equal(next.switched, true);
    assert.equal(next.mid, NEXT_TRACK);
    assert.equal(next.title, '上上签');
    assert.equal(next.artist, '幸儿ECHASL');
    assert.equal(next.playing, true);
    assert.ok(next.positionDelta >= 0.1);

    const prev = await adapter.act('prev');
    assert.equal(prev.ok, true);
    assert.equal(prev.mid, WARPATH);
    assert.equal(prev.title, 'Warpath');
    assert.equal(prev.playing, true);

    const reselected = await adapter.select(NEXT_TRACK);
    assert.equal(reselected.ok, true);
    assert.equal(reselected.title, '上上签');
    assert.equal(reselected.artist, '幸儿ECHASL');
    assert.equal(reselected.duration, 246);
    assert.equal(adapter.diagnostics().targetId, firstTarget, '指定切歌应保持同一播放器页面');
    assert.equal(world.sessions.length, 1);
    assert.equal(world.sessions[0].navigateCalls.length, 2);
    assert.ok(world.sessions[0].evaluateCalls.every((call) => call.options.userGesture === undefined));
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：登录、自动播放拦截、版权限制与播放错误如实降级且不点击手势按钮', async () => {
  const world = createFakeWorld();
  const opts = fastOptions({ enabled: true, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const blocked = await adapter.select(BLOCKED_MID);
    assert.equal(blocked.ok, true);
    assert.equal(blocked.known, true);
    assert.equal(blocked.code, 'needs-user-gesture');
    assert.equal(blocked.error, '浏览器要求先在官网页面手动点一次播放');
    assert.equal(blocked.playing, false);
    assert.equal(blocked.transport, false);
    const playBlocked = await adapter.act('play');
    assert.equal(playBlocked.ok, false);
    assert.equal(playBlocked.code, 'needs-user-gesture');
    assert.equal(playBlocked.playing, false);

    const login = await adapter.select(LOGIN_MID);
    assert.equal(login.ok, false);
    assert.equal(login.code, 'login-required');
    assert.equal(login.playing, false);
    assert.equal(login.transport, false);
    const playLogin = await adapter.act('play');
    assert.equal(playLogin.ok, false);
    assert.equal(playLogin.code, 'login-required');

    const restricted = await adapter.select(RESTRICT_MID);
    assert.equal(restricted.ok, true);
    assert.equal(restricted.code, 'playback-restricted');
    const playRestricted = await adapter.act('play');
    assert.equal(playRestricted.ok, false);
    assert.equal(playRestricted.code, 'playback-restricted');

    const error = await adapter.select(PLAY_ERROR_MID);
    assert.equal(error.ok, true);
    assert.equal(error.code, 'playback-error');
    const playError = await adapter.act('play');
    assert.equal(playError.ok, false);
    assert.equal(playError.code, 'playback-error');

    // 自动播放拦截时不应尝试操作弹窗内的“开始播放”按钮或任何手势。
    const allExpressions = world.sessions.flatMap((s) => s.evaluateCalls.map((c) => c.expression));
    assert.ok(allExpressions.every((expr) => !expr.includes('upload_btns__item')));
    assert.ok(allExpressions.every((expr) => !expr.includes('startPlay')));
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：后台焦点不改变，页面被置前时如实报告', async () => {
  const focusedWorld = createFakeWorld({ focused: true, visibility: 'visible', pageState: { focused: true, visibility: 'visible' } });
  const opts = fastOptions({ enabled: true, sessionFactory: focusedWorld.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const state = await adapter.select(WARPATH);
    assert.equal(state.focused, true);
    assert.equal(state.visibility, 'visible');
    assert.equal(state.background, false);
    const expressions = focusedWorld.sessions[0].evaluateCalls.map((c) => c.expression).join('\n');
    assert.ok(!/Page\.bringToFront|Target\.activateTarget|window\.focus\(|dispatchMouseEvent|Input\./.test(expressions));
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：断线自动重连同配置并恢复原曲目，不重复创建其它播放器', async () => {
  const world = createFakeWorld();
  const opts = fastOptions({ enabled: true, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    await adapter.select(WARPATH);
    const current = world.sessions[0];
    assert.equal(world.sessions.length, 1);
    current.alive = false;
    const reconnected = await adapter.status();
    assert.equal(reconnected.ok, true);
    assert.equal(reconnected.mid, WARPATH);
    assert.equal(reconnected.title, 'Warpath');
    assert.equal(world.sessions.length, 2);
    assert.equal(world.configs[1].profileDir, opts.profileDir);
    assert.equal(world.configs[1].muteAudio, true);
    assert.equal(adapter.diagnostics().reconnects, 1);

    // 断线后执行动作前先重连，再在同一播放器上恢复。
    world.sessions[1].alive = false;
    const played = await adapter.act('play');
    assert.equal(played.ok, true);
    assert.equal(played.playing, true);
    assert.equal(world.sessions.length, 3);
    assert.equal(adapter.diagnostics().reconnects, 2);

    // 页面目标丢失但浏览器仍存活：只重建页面目标，不重建浏览器。
    const session = world.sessions[2];
    session.pageClosed = true;
    const recovered = await adapter.status();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.title, 'Warpath');
    assert.equal(session.recoverCount, 1);
    assert.equal(world.sessions.length, 3);

    // 显式重连：关闭自己的浏览器实例并用同一专用配置重新打开原曲目。
    const explicit = await adapter.reconnect();
    assert.equal(explicit.ok, true);
    assert.equal(explicit.reconnected, true);
    assert.equal(explicit.mid, WARPATH);
    assert.equal(world.sessions.length, 4);
    assert.equal(world.sessions[2].closedCount, 1);
    assert.equal(world.configs[3].profileDir, opts.profileDir);
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：连接断开且关闭自动重连时明确失败，不抛出卡死', async () => {
  const world = createFakeWorld();
  const opts = fastOptions({ enabled: true, autoReconnect: false, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    await adapter.select(WARPATH);
    world.sessions[0].alive = false;
    const status = await adapter.status();
    assert.equal(status.ok, false);
    assert.equal(status.code, 'browser-disconnected');
    const play = await adapter.act('play');
    assert.equal(play.ok, false);
    assert.equal(play.code, 'browser-disconnected');
    assert.equal(world.sessions.length, 1);
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：页面读取异常、导航失败、切歌无效与非法编号均返回明确错误', async () => {
  const world = createFakeWorld();
  const opts = fastOptions({ enabled: true, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    assert.equal((await adapter.status()).code, 'not-started');
    assert.equal((await adapter.act('play')).code, 'not-started');
    assert.equal((await adapter.select('bad-mid')).code, 'invalid-mid');

    assert.equal((await adapter.start()).ok, true);
    assert.equal((await adapter.status()).code, 'no-track');
    assert.equal((await adapter.act('play')).code, 'no-track');
    const idleMode = await adapter.act('mode');
    assert.equal(idleMode.ok, true);
    assert.equal(idleMode.playMode, 1);

    await adapter.select(WARPATH);
    assert.equal(world.sessions[0].navigateCalls.length, 1);
    const badMid = await adapter.select('../not-a-mid');
    assert.equal(badMid.code, 'invalid-mid');
    assert.equal(world.sessions[0].navigateCalls.length, 1);

    const noNext = await adapter.act('next');
    assert.equal(noNext.ok, false);
    assert.equal(noNext.code, 'track-not-changed');

    // 评估期间丢失连接：一次读取会自动重连；动作结果未知时明确报断线。
    world.sessions[0].failNextEvaluate = new CdpError('browser-disconnected', '连接中断');
    const afterEvalFail = await adapter.status();
    assert.equal(afterEvalFail.ok, true);
    assert.equal(world.sessions.length, 2);

    world.sessions[1].failAfterAction = true;
    const actionLost = await adapter.act('play');
    assert.equal(actionLost.ok, false);
    assert.equal(actionLost.code, 'browser-disconnected');
    assert.equal(adapter.diagnostics().connected, false);
    assert.equal(world.sessions.length, 2);

    // 下一次动作会重连并继续。
    const recovered = await adapter.act('play');
    assert.equal(recovered.ok, true);
    assert.equal(recovered.playing, true);
    assert.equal(world.sessions.length, 3);
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：导航失败如实返回，关闭保留专用配置', async () => {
  const world = createFakeWorld({ navigateError: { code: 'navigation-failed' } });
  const opts = fastOptions({ enabled: true, sessionFactory: world.factory });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const bad = await adapter.select(WARPATH);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'navigation-failed');
    assert.ok(fs.existsSync(opts.profileDir), '专用配置目录应保留');
    const closed = await adapter.close();
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    assert.ok(fs.existsSync(opts.profileDir), '关闭后不得删除专用配置目录');
    assert.equal((await adapter.status()).code, 'not-started');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 网页适配器：登录/失效、播放模式、进度读回、队列与个人歌单接口（模拟页面）', async () => {
  const world = createFakeWorld();
  const adapter = createQQWebAdapter(fastOptions({ enabled: true, sessionFactory: world.factory }));
  try {
    await adapter.start();
    const selected = await adapter.select(WARPATH);
    assert.equal(selected.ok, true);
    assert.equal(selected.loggedIn, true);
    assert.equal(selected.loginRequired, false);
    assert.equal(selected.firstPlayRequired, true);
    assert.equal(selected.playMode, 0);
    assert.equal(selected.playModeText, '列表循环');
    assert.equal((await adapter.caps()).login, 'logged-in');

    // 登录失效：状态、播控、个人歌单与队列都明确要求登录，不伪装播放或空歌单。
    world.sessions[0].state.loggedIn = false;
    const expired = await adapter.status();
    assert.equal(expired.ok, false);
    assert.equal(expired.loggedIn, false);
    assert.equal(expired.loginRequired, true);
    assert.equal(expired.code, 'login-required');
    assert.equal(expired.playing, false);
    assert.equal(expired.transport, false);
    const blockedPlay = await adapter.act('play');
    assert.equal(blockedPlay.ok, false);
    assert.equal(blockedPlay.code, 'login-required');
    const blockedMine = await adapter.accountPlaylists();
    assert.equal(blockedMine.ok, false);
    assert.equal(blockedMine.code, 'login-required');
    const blockedQueue = await adapter.queue();
    assert.equal(blockedQueue.ok, false);
    assert.equal(blockedQueue.code, 'login-required');
    assert.equal((await adapter.caps()).login, 'logged-out');

    world.sessions[0].state.loggedIn = true;
    const back = await adapter.status();
    assert.equal(back.loggedIn, true);
    assert.equal(back.code, null);
    assert.equal((await adapter.caps()).login, 'logged-in');

    // 播放模式四态循环与失败读回。
    const expected = [[1, '单曲循环'], [2, '随机播放'], [3, '顺序循环'], [0, '列表循环']];
    for (const [mode, text] of expected) {
      const r = await adapter.act('mode');
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.verified, true);
      assert.equal(r.playMode, mode);
      assert.equal(r.playModeText, text);
      assert.equal(r.code, null);
    }
    world.sessions[0].state.modeStuck = true;
    const modeStuck = await adapter.act('mode');
    assert.equal(modeStuck.ok, false);
    assert.equal(modeStuck.code, 'mode-not-changed');
    world.sessions[0].state.modeStuck = false;

    // 进度拖动：有效位置读回一致；超界/非法位置明确拒绝；未读回一致不报成功。
    const seeked = await adapter.seek(30);
    assert.equal(seeked.ok, true, JSON.stringify(seeked));
    assert.equal(seeked.verified, true);
    assert.equal(Math.round(seeked.position), 30);
    assert.equal(seeked.code, null);
    const invalidSeek = await adapter.seek(-1);
    assert.equal(invalidSeek.ok, false);
    assert.equal(invalidSeek.code, 'invalid-position');
    const tooFar = await adapter.seek(999);
    assert.equal(tooFar.ok, false);
    assert.equal(tooFar.code, 'invalid-position');
    world.sessions[0].state.seekStuck = true;
    const unverifiedSeek = await adapter.seek(40);
    assert.equal(unverifiedSeek.ok, false);
    assert.equal(unverifiedSeek.verified, false);
    assert.equal(unverifiedSeek.code, 'seek-not-verified');
    world.sessions[0].state.seekStuck = false;

    // QQ 待播队列：列表、当前索引、队列点播。不把“选中”当成功。
    const queue = await adapter.queue();
    assert.equal(queue.ok, true);
    assert.equal(queue.total, 2);
    assert.deepEqual(queue.list.map((x) => x.mid), [WARPATH, NEXT_TRACK]);
    assert.equal(queue.currentIndex, 0);
    assert.equal(queue.list[0].current, true);
    assert.equal(queue.code, null);
    // 尚未完成官网首次播放激活：队列点播不得改写当前曲目，也不得谎报已选中/播放。
    const queueBlocked = await adapter.queuePlay(1);
    assert.equal(queueBlocked.ok, false, JSON.stringify(queueBlocked));
    assert.equal(queueBlocked.action, 'queue-play');
    assert.equal(queueBlocked.selected, false);
    assert.equal(queueBlocked.playing, false);
    assert.equal(queueBlocked.code, 'needs-user-gesture');
    assert.equal(queueBlocked.mid, WARPATH);
    assert.match(queueBlocked.error, /首次播放尚未激活/);
    assert.equal(world.sessions[0].state.mid, WARPATH);
    // 测试准备：模拟用户在官网完成一次首次播放手势（不是产品模拟输入）。
    world.sessions[0].state.userActivated = true;
    const queuePlayed = await adapter.queuePlay(1);
    assert.equal(queuePlayed.ok, true, JSON.stringify(queuePlayed));
    assert.equal(queuePlayed.action, 'queue-play');
    assert.equal(queuePlayed.selected, true);
    assert.equal(queuePlayed.playing, true);
    assert.equal(queuePlayed.verified, true);
    assert.equal(queuePlayed.mid, NEXT_TRACK);
    const invalidQueue = await adapter.queuePlay(99);
    assert.equal(invalidQueue.ok, false);
    assert.equal(invalidQueue.code, 'queue-index-invalid');
    world.sessions[0].state.queueFail = true;
    const queueFailed = await adapter.queue();
    assert.equal(queueFailed.ok, false);
    assert.equal(queueFailed.code, 'queue-unavailable');
    world.sessions[0].state.queueFail = false;

    // 个人歌单：列表、详情与内部队列原始字段；失败不伪造。
    const mine = await adapter.accountPlaylists();
    assert.equal(mine.ok, true);
    assert.equal(mine.loggedIn, true);
    assert.equal(mine.created.length, 1);
    assert.equal(mine.created[0].account, true);
    assert.equal(mine.code, null);
    const detail = await adapter.accountPlaylist('9821809044');
    assert.equal(detail.ok, true);
    assert.equal(detail.playlist.account, true);
    assert.equal(detail.playlist.count, 2);
    assert.deepEqual(detail.playlist.songs.map((x) => x.mid), [WARPATH, NEXT_TRACK]);
    assert.equal(Array.isArray(detail.rawSongs), true);
    assert.equal(detail.rawSongs.length, 2);
    const badId = await adapter.accountPlaylist('../../private');
    assert.equal(badId.ok, false);
    assert.equal(badId.code, 'invalid-id');
    world.sessions[0].state.accountFail = true;
    assert.equal((await adapter.accountPlaylists()).code, 'account-playlists-unavailable');
    assert.equal((await adapter.accountPlaylist('9821809044')).code, 'playlist-unavailable');
    world.sessions[0].state.accountFail = false;
  } finally {
    await adapter.close();
    cleanup(profileDirOf(world));
  }
});

function profileDirOf(world) {
  for (const s of world.sessions) {
    if (s && s.config && s.config.profileDir) return s.config.profileDir;
  }
  return '';
}

// ---------------- 可选：本地真实无头浏览器 + 模拟播放器页面 E2E ----------------
// 这里的页面和媒体时钟是本地模拟，不是 QQ 官网实测结论；用真实 Chromium/CDP 管道验证
// 适配器对官方页面公开控件与标准 <audio> 能力的操作链路。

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

function fixtureHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>QQ音乐模拟页面</title></head>
<body>
<div class="mod_song_info"><div class="song_info__info">
  <div class="song_info__name"><a id="songLink" href="/n/ryqq_v2/songDetail/${WARPATH}">Warpath</a></div>
  <div class="song_info__singer">歌手：MIKS</div>
  <div class="song_info__album">专辑：Warpath</div>
</div></div>
<div class="player__ft">
  <a class="btn_big_prev">上一首</a>
  <a class="btn_big_play">播放</a>
  <a class="btn_big_next">下一首</a>
  <a class="btn_big_style_list">列表循环</a>
  <span id="clock">00:00 / 00:08</span>
</div>
<audio id="audio"></audio>
<script>
(function () {
  // 本地模拟媒体时钟：只验证页面控件与标准媒体属性/方法调用链路，不代表真实 QQ 音频。
  var TRACKS = {
    '${WARPATH}': { title: 'Warpath', artist: 'MIKS', album: 'Warpath' },
    '${NEXT_TRACK}': { title: '上上签', artist: '幸儿ECHASL', album: '上上签' },
    '${BLOCKED_MID}': { title: '拦截样本', artist: '测试歌手', album: '测试专辑', scenario: 'blocked' },
    '${LOGIN_MID}': { title: '登录样本', artist: '测试歌手', album: '测试专辑', scenario: 'login' },
    '${RESTRICT_MID}': { title: '受限样本', artist: '测试歌手', album: '测试专辑', scenario: 'restricted' },
    '${PLAY_ERROR_MID}': { title: '错误样本', artist: '测试歌手', album: '测试专辑', scenario: 'error' }
  };
  var ORDER = ['${WARPATH}', '${NEXT_TRACK}'];
  var params = new URLSearchParams(location.search);
  var currentMid = params.get('mid') || '${WARPATH}';
  var audio = document.getElementById('audio');
  var playBtn = document.querySelector('.btn_big_play');
  var link = document.getElementById('songLink');
  var clock = document.getElementById('clock');
  var media = { position: 0, duration: 8, paused: true, ended: false, startedAt: 0 };
  function advance() {
    if (media.paused || media.ended) return;
    var nowMs = performance.now();
    var delta = (nowMs - media.startedAt) / 1000;
    media.startedAt = nowMs;
    media.position = Math.min(media.duration, media.position + delta);
    if (media.position >= media.duration) {
      media.ended = true;
      media.paused = true;
      playBtn.textContent = '播放';
    }
    updateClock();
  }
  Object.defineProperty(audio, 'currentTime', {
    get: function () { advance(); return media.position; },
    set: function (v) { media.position = Number(v) || 0; if (!media.paused) media.startedAt = performance.now(); updateClock(); },
    configurable: true
  });
  Object.defineProperty(audio, 'duration', { get: function () { return media.duration; }, configurable: true });
  Object.defineProperty(audio, 'paused', { get: function () { return media.paused; }, configurable: true });
  Object.defineProperty(audio, 'ended', { get: function () { advance(); return media.ended; }, configurable: true });
  Object.defineProperty(audio, 'muted', { get: function () { return false; }, configurable: true });
  Object.defineProperty(audio, 'error', { get: function () { return null; }, configurable: true });
  Object.defineProperty(audio, 'readyState', { get: function () { return 4; }, configurable: true });
  audio.play = function () {
    if (media.ended) { media.position = 0; media.ended = false; }
    media.paused = false;
    media.startedAt = performance.now();
    playBtn.textContent = '暂停';
    return Promise.resolve();
  };
  audio.pause = function () {
    advance();
    media.paused = true;
    playBtn.textContent = '播放';
  };
  function mmss(v) {
    v = Math.max(0, Math.floor(Number(v) || 0));
    return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
  }
  function updateClock() {
    clock.textContent = mmss(media.position) + ' / ' + mmss(media.duration);
  }
  function render(mid) {
    currentMid = mid;
    var track = TRACKS[mid] || TRACKS['${WARPATH}'];
    link.setAttribute('href', '/n/ryqq_v2/songDetail/' + mid);
    link.textContent = track.title;
    document.querySelector('.song_info__singer').textContent = '歌手：' + track.artist;
    document.querySelector('.song_info__album').textContent = '专辑：' + track.album;
    if (track.scenario) {
      if (audio && audio.parentNode) audio.parentNode.removeChild(audio);
      audio = null;
      var wrap = document.createElement('div');
      wrap.className = 'yqq-dialog-wrap';
      wrap.setAttribute('role', 'dialog');
      var text = track.scenario === 'blocked'
        ? '由于您的浏览器设置，音乐无法自动播放，请手动点击播放。'
        : track.scenario === 'login'
          ? '请先登录 QQ登录 微信登录'
          : track.scenario === 'restricted'
            ? '暂无版权，无法播放'
            : '播放失败，请稍后再试';
      wrap.textContent = text;
      if (track.scenario === 'blocked') {
        var btn = document.createElement('button');
        btn.className = 'upload_btns__item';
        btn.textContent = '开始播放';
        btn.onclick = function () { document.body.setAttribute('data-start-clicked', '1'); };
        wrap.appendChild(btn);
      }
      document.body.appendChild(wrap);
      playBtn.textContent = '播放';
      return;
    }
    media.paused = true;
    media.ended = false;
    media.position = 0;
    playBtn.textContent = '播放';
    updateClock();
  }
  playBtn.addEventListener('click', function () {
    if (!audio) return;
    if (audio.paused) {
      var p = audio.play();
      if (p && p.catch) p.catch(function () {});
    } else {
      audio.pause();
    }
  });
  document.querySelector('.btn_big_next').addEventListener('click', function () {
    if (!audio) return;
    var index = ORDER.indexOf(currentMid);
    var nextMid = ORDER[(index + 1 + ORDER.length) % ORDER.length];
    var wasPlaying = !media.paused;
    render(nextMid);
    if (wasPlaying && audio) {
      var p = audio.play();
      if (p && p.catch) p.catch(function () {});
    }
  });
  document.querySelector('.btn_big_prev').addEventListener('click', function () {
    if (!audio) return;
    var index = ORDER.indexOf(currentMid);
    var prevMid = ORDER[(index - 1 + ORDER.length) % ORDER.length];
    var wasPlaying = !media.paused;
    render(prevMid);
    if (wasPlaying && audio) {
      var p = audio.play();
      if (p && p.catch) p.catch(function () {});
    }
  });
  render(currentMid);
})();
</script>
</body></html>`;
}

test('QQ 网页适配器（本地模拟页面 + 真实无头浏览器）：完整链路与降级', async (t) => {
  const browser = findBrowserBinary();
  if (!browser) return t.skip('未找到可用于本地模拟页面测试的 Edge/Chrome');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/n/ryqq_v2/player') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fixtureHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-adapter-e2e-'));
  const adapter = createQQWebAdapter({
    enabled: true,
    allowLocalFixture: true,
    baseUrl: origin,
    profileDir,
    executablePath: browser,
    muteAudio: true,
    pollMs: 25,
    settleMs: 150,
    navigationTimeoutMs: 8000,
    playVerifyTimeoutMs: 3000,
    progressSampleMs: 450,
    minProgress: 0.1,
    pauseObserveMs: 180,
    trackSwitchTimeoutMs: 2500,
    evaluateTimeoutMs: 5000,
    startupTimeoutMs: 12000
  });
  try {
    const start = await adapter.start();
    assert.equal(start.ok, true, JSON.stringify(start));

    const first = await adapter.select(WARPATH);
    assert.equal(first.ok, true);
    assert.equal(first.title, 'Warpath');
    assert.equal(first.artist, 'MIKS');
    assert.equal(first.album, 'Warpath');
    assert.equal(first.mid, WARPATH);
    assert.equal(first.background, true);
    assert.equal(first.focused, false);
    assert.equal(first.visibility, 'hidden');
    assert.equal(first.playing, false);
    const targetId = adapter.diagnostics().targetId;
    const pid = adapter.diagnostics().pid;

    const played = await adapter.act('play');
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.status, 'Playing');
    assert.ok(played.positionDelta >= 0.1);

    const s1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const s2 = await adapter.status();
    assert.ok(s1.playing && s2.playing);
    assert.ok(s2.position > s1.position + 0.15, '模拟媒体时钟应连续推进');

    const paused = await adapter.act('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.playing, false);
    const p1 = await adapter.status();
    await new Promise((resolve) => setTimeout(resolve, 350));
    const p2 = await adapter.status();
    assert.equal(p1.playing, false);
    assert.ok(Math.abs(p2.position - p1.position) <= 0.1, '暂停后模拟媒体时钟应停住');

    const resumed = await adapter.act('play');
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.playing, true);
    assert.ok(resumed.position >= paused.position - 0.1);

    const next = await adapter.act('next');
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(next.mid, NEXT_TRACK);
    assert.equal(next.title, '上上签');
    assert.equal(next.artist, '幸儿ECHASL');
    assert.equal(next.playing, true);
    assert.equal(next.switched, true);

    const prev = await adapter.act('prev');
    assert.equal(prev.ok, true, JSON.stringify(prev));
    assert.equal(prev.mid, WARPATH);
    assert.equal(prev.title, 'Warpath');
    assert.equal(prev.playing, true);

    const selected = await adapter.select(NEXT_TRACK);
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.title, '上上签');
    assert.equal(selected.artist, '幸儿ECHASL');
    assert.equal(adapter.diagnostics().targetId, targetId, '同一播放器目标');
    assert.equal(adapter.diagnostics().pid, pid, '同一浏览器实例');

    const blocked = await adapter.select(BLOCKED_MID);
    assert.equal(blocked.code, 'needs-user-gesture');
    const playBlocked = await adapter.act('play');
    assert.equal(playBlocked.ok, false);
    assert.equal(playBlocked.code, 'needs-user-gesture');

    const login = await adapter.select(LOGIN_MID);
    assert.equal(login.code, 'login-required');
    const playLogin = await adapter.act('play');
    assert.equal(playLogin.ok, false);
    assert.equal(playLogin.code, 'login-required');

    const restricted = await adapter.select(RESTRICT_MID);
    assert.equal(restricted.code, 'playback-restricted');
    const error = await adapter.select(PLAY_ERROR_MID);
    assert.equal(error.code, 'playback-error');

    const back = await adapter.select(WARPATH);
    assert.equal(back.ok, true);
    assert.equal(back.title, 'Warpath');
    const reconnected = await adapter.reconnect();
    assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
    assert.equal(reconnected.reconnected, true);
    assert.equal(reconnected.title, 'Warpath');
    assert.equal(reconnected.background, true);
    assert.ok(adapter.diagnostics().reconnects >= 1);
    assert.notEqual(adapter.diagnostics().pid, pid, '重连应启动新的专用浏览器实例');
    assert.ok(fs.existsSync(profileDir), '重连与关闭后专用配置应保留');
  } finally {
    await adapter.close();
    await new Promise((resolve) => server.close(resolve));
    cleanup(profileDir);
  }
});


async function officialPromptAdapterWorld(overrides = {}) {
  const world = createFakeWorld({
    tracks: {
      [WARPATH]: { ...FAKE_TRACKS[WARPATH], hasMedia: false },
      [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], hasMedia: false },
      ...(overrides.tracks || {})
    },
    pageState: {
      userActivated: false,
      flags: { autoplayBlocked: true },
      queue: [WARPATH, NEXT_TRACK],
      queueFirstMid: WARPATH,
      queueCurrentMid: WARPATH,
      queueCount: 2,
      ...(overrides.pageState || {})
    },
    ...(overrides.storedQueue ? { storedQueue: overrides.storedQueue } : {})
  });
  const adapter = createQQWebAdapter(fastOptions({
    enabled: true,
    preserveDocument: true,
    requireObservedAutoplayBlock: true,
    bootstrapEmptyQueue: true,
    allowOfficialPromptClick: overrides.allowOfficialPromptClick !== false,
    sessionFactory: world.factory
  }));
  await adapter.start();
  const session = world.sessions[0];
  session.officialPromptMode = true;
  return { world, adapter, session };
}

function officialQueue() {
  return [
    { mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], interval: 150 },
    { mid: NEXT_TRACK, name: '上上签', singer: [{ name: '幸儿ECHASL' }], interval: 246 }
  ];
}

test('QQ Chrome 首次提示点击：旧曲存在时把目标置首、点击一次官方开始播放、恢复原队列并只认目标', async () => {
  const { world, adapter, session } = await officialPromptAdapterWorld();
  try {
    const queue = officialQueue();
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(selected.mid, NEXT_TRACK);
    assert.equal(selected.userActivated, false);
    assert.equal(session.activationCalls.length, 0);
    assert.equal(session.backupCalls, 1);
    assert.equal(session.queueSyncs.length, 1);
    assert.equal(session.queueSyncs[0].queue[0].mid, NEXT_TRACK, '激活用队列必须把目标曲放在第一首');
    assert.equal(session.queueSyncs[0].target, NEXT_TRACK);
    const docBefore = 'target-1';
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.mid, NEXT_TRACK);
    assert.equal(played.title, '上上签');
    assert.equal(played.userActivated, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(played.queueRestored, true);
    assert.ok(played.positionDelta > 0.1);
    assert.equal(session.activationCalls.length, 1, '一次播放请求只允许执行一次官方提示点击');
    assert.ok(session.activationCalls[0].expression.includes('/* op:official-prompt-click */'));
    assert.equal(session.activationCalls[0].userActivatedBefore, false);
    assert.equal(session.clickCalls.length, 0, 'QQ 官方提示点击不再走坐标输入');
    assert.equal(session.queueSyncs.length, 2);
    assert.deepEqual(session.queueSyncs[1].queue.map((x) => x.mid), [WARPATH, NEXT_TRACK], '播放成功后恢复原队列顺序');
    assert.equal(session.queueSyncs[1].target, NEXT_TRACK);
    assert.equal(world.sessions.length, 1);
    assert.equal(adapter.diagnostics().targetId, docBefore);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：旧文档队列索引非零时先重载目标置首队列，再点击目标曲', async () => {
  const { adapter, session } = await officialPromptAdapterWorld();
  try {
    // 模拟旧文档落在索引 1（上上签）且首播提示仍在；目标曲 Warpath 已在队列首位。
    session.setTrack(NEXT_TRACK);
    session.state.queue = [WARPATH, NEXT_TRACK];
    session.state.queueFirstMid = WARPATH;
    session.state.queueCurrentMid = NEXT_TRACK;
    session.state.queueCount = 2;
    session.state.docInitialIndex = 1;
    session.state.hasMedia = false;
    session.state.playing = false;
    session.state.userActivated = false;
    session.state.flags = { autoplayBlocked: true };
    const loadsBefore = session.documentLoads;
    const queue = officialQueue(); // 原歌单顺序 [Warpath, 上上签]，目标 Warpath
    const selected = await adapter.select(WARPATH, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.mid, WARPATH);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(session.documentLoads, loadsBefore + 1, '首次提示点击前应重载官网播放器以重置首播索引');
    assert.equal(session.state.docInitialIndex, 0, '新文档应按目标置首后的队列从索引 0 启动');
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: WARPATH, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.mid, WARPATH);
    assert.equal(played.officialPromptClick, true);
    assert.equal(session.activationCalls.length, 1, '重载后仍只点击官方提示一次');
  } finally {
    await adapter.close();
  }
});

test('QQ 适配器回归：首播提示残留但页面实际播放时状态如实反映 playing，pause 可用', async () => {
  const { adapter, session } = await officialPromptAdapterWorld();
  try {
    session.state.userActivated = false;
    session.state.flags = { autoplayBlocked: true };
    session.state.hasMedia = false;
    session.state.playing = false;
    session.state.position = 12.5;
    session.state.uiPausedOptimistic = true;
    const optimistic = await adapter.status();
    assert.equal(optimistic.playing, false, '静止且只有乐观暂停图标时不能误报播放中');
    assert.equal(optimistic.code, 'needs-user-gesture');

    session.state.uiPausedOptimistic = false;
    session.state.playing = true;
    session.state.flags = { autoplayBlocked: true };
    const playing = await adapter.status();
    assert.equal(playing.ok, true, JSON.stringify(playing));
    assert.equal(playing.playing, true, JSON.stringify(playing));
    assert.equal(playing.status, 'Playing');
    assert.equal(playing.code, null);
    assert.equal(playing.firstPlayRequired, false);
    assert.equal(playing.transport, true);
    assert.equal(playing.userActivated, false);
    const playing2 = await adapter.status();
    assert.equal(playing2.playing, true);
    assert.ok(playing2.position > playing.position + 0.1, '实际播放进度应被观察并如实推进');

    const paused = await adapter.act('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.action, 'pause');
    assert.equal(paused.playing, false);
    assert.equal(paused.code, null);
    assert.equal(paused.status, 'Paused');
    const after = await adapter.status();
    assert.equal(after.playing, false);
    assert.equal(after.code, 'needs-user-gesture');
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：官网拦截时的暂停图标只是乐观 UI，不当作正在播放', async () => {
  const { adapter, session } = await officialPromptAdapterWorld({ pageState: { optimisticPauseWhileBlocked: true } });
  try {
    session.setTrack(NEXT_TRACK);
    session.state.queue = [WARPATH, NEXT_TRACK];
    session.state.queueFirstMid = WARPATH;
    session.state.queueCurrentMid = NEXT_TRACK;
    session.state.queueCount = 2;
    session.state.docInitialIndex = 1;
    session.state.hasMedia = false;
    session.state.playing = false;
    session.state.userActivated = false;
    session.state.flags = { autoplayBlocked: true };
    session.state.uiPausedOptimistic = true;
    const blocked = await adapter.status();
    assert.equal(blocked.playing, false, '暂停图标不能把被拦截状态误报成播放中');
    assert.equal(blocked.code, 'needs-user-gesture');
    const queue = officialQueue();
    const selected = await adapter.select(WARPATH, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: WARPATH, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.mid, WARPATH);
    assert.equal(session.activationCalls.length, 1, '乐观暂停 UI 下仍应执行一次受控官方提示点击');
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：先关闭官网试听告知弹窗，再用页面内点击激活官方开始播放', async () => {
  const { adapter, session } = await officialPromptAdapterWorld({
    pageState: { trialNotice: true, promptObscured: true }
  });
  try {
    const queue = officialQueue();
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(selected.mid, NEXT_TRACK);
    assert.equal(session.state.trialNotice, false, '探测官方提示前应关闭试听告知弹窗');
    assert.ok(session.evaluateCalls.some((call) => call.expression.includes('/* op:dismiss-trial-notice */')));
    assert.equal(session.activationCalls.length, 0, '选曲阶段只准备队列，不点击开始播放');
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.mid, NEXT_TRACK);
    assert.equal(played.officialPromptClick, true);
    assert.equal(session.activationCalls.length, 1);
    assert.ok(session.activationCalls[0].expression.includes('/* op:official-prompt-click */'));
    assert.equal(session.clickCalls.length, 0, '不再依赖坐标鼠标点击');
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：当前曲目已是目标时点击前不改写队列，确认播放后写回整张歌单队列', async () => {
  // 新点开的歌单以当前曲为目标且排在首位；旧官网队列顺序不同。
  const queue = [
    { mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], interval: 150 },
    { mid: NEXT_TRACK, name: '上上签', singer: [{ name: '幸儿ECHASL' }], interval: 246 }
  ];
  const world = createFakeWorld({
    tracks: {
      [WARPATH]: { ...FAKE_TRACKS[WARPATH], hasMedia: false },
      [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], hasMedia: false }
    },
    pageState: {
      userActivated: false,
      flags: { autoplayBlocked: true },
      queue: [NEXT_TRACK, WARPATH],
      queueFirstMid: NEXT_TRACK,
      queueCurrentMid: WARPATH,
      queueCount: 2
    }
  });
  const adapter = createQQWebAdapter(fastOptions({
    enabled: true,
    preserveDocument: true,
    requireObservedAutoplayBlock: true,
    bootstrapEmptyQueue: true,
    allowOfficialPromptClick: true,
    sessionFactory: world.factory
  }));
  await adapter.start();
  const session = world.sessions[0];
  session.officialPromptMode = true;
  try {
    const selected = await adapter.select(WARPATH, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(selected.mid, WARPATH);
    assert.equal(session.backupCalls, 1);
    assert.equal(session.queueSyncs.length, 0, '首播提示下当前曲已是目标时点击前不改写官网队列，避免触发点击前自动播放');
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: WARPATH, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.mid, WARPATH);
    assert.equal(played.officialPromptClick, true);
    assert.equal(played.queueRestored, true);
    assert.equal(session.activationCalls.length, 1, '只点击官方开始播放按钮一次');
    assert.equal(session.queueSyncs.length, 1, '播放确认后写回点开的整张歌单队列');
    assert.deepEqual(session.queueSyncs[0].queue.map((x) => x.mid), [WARPATH, NEXT_TRACK]);
    assert.equal(session.queueSyncs[0].target, WARPATH);
    assert.deepEqual(session.state.queue, [WARPATH, NEXT_TRACK], '即使目标曲在歌单首位，也要替换旧队列');
    assert.equal(adapter.diagnostics().targetId, 'target-1');
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：空队列冷启动只播放目标，不依赖旧当前曲', async () => {
  const { adapter, session } = await officialPromptAdapterWorld();
  try {
    session.state = {
      ...session.state,
      mid: '', title: '', artist: '', album: '', duration: 0, position: 0,
      playing: false, hasMedia: false, userActivated: false,
      flags: {}, queue: [], queueFirstMid: '', queueCurrentMid: '', queueCount: 0
    };
    const queue = officialQueue();
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.selected, true);
    assert.equal(selected.code, 'needs-user-gesture');
    assert.equal(selected.mid, NEXT_TRACK);
    assert.equal(session.backupCalls, 1);
    assert.equal(session.queueSyncs[0].queue[0].mid, NEXT_TRACK, '空队列首次点播也把目标置首');
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.mid, NEXT_TRACK);
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.queueRestored, true);
    assert.deepEqual(session.queueSyncs[1].queue.map((x) => x.mid), [WARPATH, NEXT_TRACK], '播放后恢复原歌单顺序');
    assert.equal(session.activationCalls.length, 1);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：点击失败恢复原队列且不残留请求，重试必须由手机重新点选', async () => {
  const { world, adapter, session } = await officialPromptAdapterWorld();
  try {
    const queue = officialQueue();
    session.clickOutcome = 'fail';
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.selected, true);
    const failed = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.code, 'needs-user-gesture');
    assert.equal(failed.selected, false);
    assert.equal(failed.playing, false);
    assert.equal(failed.restored, true);
    assert.equal(failed.mid, WARPATH);
    assert.equal(session.restoreCalls, 1);
    assert.equal(session.activationCalls.length, 1);
    assert.equal(session.state.mid, WARPATH, '失败后官网当前曲必须回到旧曲，不留目标待播意图');
    assert.equal(session.state.playing, false);
    assert.equal(session.state.userActivated, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(session.activationCalls.length, 1, '失败后不得自动重试');
    assert.equal(world.sessions.length, 1);

    // 手机重新点选并成功：仍然只点击一次，不沿用上次失败请求。
    session.clickOutcome = 'ok';
    const retrySelected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(retrySelected.selected, true);
    const retried = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.mid, NEXT_TRACK);
    assert.equal(session.activationCalls.length, 2);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：实际播成别的曲目时立即停止并如实失败，不恢复旧队列避免二次出声', async () => {
  const { adapter, session } = await officialPromptAdapterWorld();
  try {
    const queue = officialQueue();
    session.clickOutcome = 'wrong-track';
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.selected, true);
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(played.ok, false, JSON.stringify(played));
    assert.equal(played.code, 'first-play-track-mismatch');
    assert.equal(played.selected, false);
    assert.equal(played.mid, WARPATH);
    assert.equal(session.state.playing, false, '错误曲目必须立即停止');
    assert.equal(session.restoreCalls, 0, '已取得激活后不写回旧队列，避免旧曲再次出声');
    assert.equal(session.activationCalls.length, 1);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：点击后延迟开始的错误曲目也必须被压回暂停，不留后台出声', async () => {
  const { adapter, session } = await officialPromptAdapterWorld();
  try {
    const queue = officialQueue();
    session.clickOutcome = 'wrong-track-late';
    const selected = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(selected.selected, true);
    const played = await adapter.act('play', { officialPromptClick: true, expectedMid: NEXT_TRACK, originalQueue: queue });
    assert.equal(played.ok, false, JSON.stringify(played));
    assert.equal(played.code, 'first-play-track-mismatch');
    assert.equal(played.selected, false);
    assert.equal(played.playing, false);
    assert.equal(session.pendingLateStart, 0, '失败后的观察窗口应覆盖延迟启动');
    assert.equal(session.state.playing, false, '延迟开始的错误曲目必须被压回暂停');
    assert.equal(session.restoreCalls, 0, '已取得激活后不写回旧队列，避免旧曲再次出声');
    assert.equal(session.activationCalls.length, 1);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：未显式选项或非官方提示上下文时保持旧拦截，不调用点击', async () => {
  const world = createFakeWorld({
    tracks: {
      [WARPATH]: { ...FAKE_TRACKS[WARPATH], hasMedia: false },
      [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], hasMedia: false }
    },
    pageState: { userActivated: false, flags: { autoplayBlocked: true }, queueFirstMid: WARPATH, queueCurrentMid: WARPATH, queueCount: 2 }
  });
  const adapter = createQQWebAdapter(fastOptions({
    enabled: true, preserveDocument: true, requireObservedAutoplayBlock: true, sessionFactory: world.factory
  }));
  try {
    await adapter.start();
    const session = world.sessions[0];
    assert.equal(adapter.officialPromptClickEnabled(), false);
    session.officialPromptMode = true;
    const queue = officialQueue();
    const blocked = await adapter.select(NEXT_TRACK, { queue, officialPromptClick: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.selected, false);
    assert.equal(blocked.code, 'needs-user-gesture');
    assert.equal(session.activationCalls.length, 0);
    assert.equal(session.queueSyncs.length, 0);
    assert.equal(session.backupCalls, 0);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 队列：按当前账号刷新歌曲权限字段，不写死空 uin / false isvip，也不绕过非会员试听', async () => {
  const freshPlayable = (mid, extra = {}) => ({
    id: mid === WARPATH ? 101 : 102,
    mid,
    type: 0,
    name: mid === WARPATH ? 'Warpath' : '上上签',
    title: mid === WARPATH ? 'Warpath' : '上上签',
    singer: [{ name: mid === WARPATH ? 'MIKS' : '幸儿ECHASL' }],
    album: { id: 1, mid: 'ALBUM000000001', name: mid === WARPATH ? 'Warpath' : '上上签' },
    interval: mid === WARPATH ? 150 : 246,
    pay: { pay_play: mid === WARPATH ? 0 : 1, pay_month: 1 },
    action: { switch: 403 },
    file: { media_mid: mid, size_try: 0 },
    vs: [],
    ...extra
  });
  const staleWarpath = { mid: WARPATH, type: 0, name: 'Warpath', interval: 150, action: { play: 1 }, pay: { payplay: 0 }, disabled: false };
  const staleVip = {
    mid: NEXT_TRACK, type: 0, name: '上上签', title: '上上签',
    singer: [{ name: '幸儿ECHASL' }], album: { name: '上上签' }, interval: 246,
    action: { play: 0, play_lq: 0, try: 1 }, pay: { payplay: 1 },
    file: { media_mid: NEXT_TRACK, size_try: 960887 }, disabled: false, tryPlay: true
  };
  const world = createFakeWorld({
    tracks: {
      [WARPATH]: { ...FAKE_TRACKS[WARPATH], hasMedia: true },
      [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], hasMedia: true }
    },
    pageState: { userActivated: true, hasMedia: true, queue: [WARPATH, NEXT_TRACK] },
    trackInfoTracks: [freshPlayable(WARPATH), freshPlayable(NEXT_TRACK)],
    storedQueue: { queue: [staleWarpath, staleVip], index: 0 }
  });
  const adapter = createQQWebAdapter(fastOptions({
    enabled: true,
    preserveDocument: true,
    sessionFactory: world.factory
  }));
  try {
    await adapter.start();
    const session = world.sessions[0];

    const selected = await adapter.select(NEXT_TRACK, { queue: [staleWarpath, staleVip] });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    const sync = session.queueSyncs[session.queueSyncs.length - 1];
    const syncedVip = sync.queue.find((song) => song && song.mid === NEXT_TRACK);
    assert.ok(syncedVip);
    assert.equal(syncedVip.action.play, 1, 'VIP 账号点歌应使用服务端返回的可播放权限');
    assert.equal(Boolean(syncedVip.tryPlay), false, '不能沿用旧队列的 tryPlay');
    const selectExpr = session.evaluateCalls.filter((c) => c.expression.includes('/* op:select-queue */')).pop().expression;
    assert.equal(/"uin":""/.test(selectExpr), false, '不得写死空 uin');
    assert.equal(/"isvip":false/.test(selectExpr), false, '不得写死 isvip:false');

    const added = await adapter.queueAddNext(staleVip);
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(added.already, false);
    session.queueAddResult = { ok: true, method: 'noop', already: true, index: 0, queueLength: 2 };
    const alreadyAdded = await adapter.queueAddNext(staleVip);
    assert.equal(alreadyAdded.ok, true, JSON.stringify(alreadyAdded));
    assert.equal(alreadyAdded.already, true, '官网判定当前曲已在目标位置时应透传 already');
    assert.equal(alreadyAdded.queueIndex, 0);
    assert.equal(alreadyAdded.queueLength, 2);
    session.queueAddResult = null;
    const addExpr = session.queueAddCalls[session.queueAddCalls.length - 1];
    assert.ok(addExpr);
    assert.match(addExpr, /"play_lq":1/);
    assert.equal(/"tryPlay":true/.test(addExpr), false, '加入下一首也应使用当前账号权限');

    const queuePlayed = await adapter.queuePlay(0);
    assert.equal(queuePlayed.ok, true, JSON.stringify(queuePlayed));
    assert.equal(queuePlayed.mid, WARPATH);
    const queueIndexExpr = session.queueIndexCalls[session.queueIndexCalls.length - 1];
    assert.ok(queueIndexExpr);
    assert.match(queueIndexExpr, /"play_lq":1/, '旧队列点播应按当前账号刷新后写回');
    assert.equal(/"tryPlay":true/.test(queueIndexExpr), false, '旧队列点播不能残留试听标记');
  } finally {
    await adapter.close();
    cleanup(profileDirOf(world));
  }
});

test('QQ 适配器回归：随机模式切歌/换队列后清空官网随机缓存，避免下一首反复回退到第一首', async () => {
  const world = createFakeWorld({ pageState: { playMode: 1, userActivated: true, playing: true, queue: [WARPATH, NEXT_TRACK] } });
  const opts = fastOptions({
    enabled: true,
    preserveDocument: true,
    sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const session = world.sessions[0];
    const resetCount = () => session.shuffleResetCalls.length;
    assert.equal(resetCount(), 0);

    // 整队替换后必须清空旧随机列表。
    const selected = await adapter.select(WARPATH, { queue: [{ mid: NEXT_TRACK }, { mid: WARPATH }] });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    const afterSelect = resetCount();
    assert.equal(afterSelect, 1, '替换官网队列后应清空官网随机缓存');
    assert.ok(session.shuffleResetCalls[0].includes('/* op:reset-shuffle */'));

    // 进入随机播放模式时也应重新开始随机序列；进入非随机模式不额外清空。
    const toRandom = await adapter.act('mode');
    assert.equal(toRandom.ok, true, JSON.stringify(toRandom));
    assert.equal(toRandom.playMode, 2);
    assert.equal(resetCount(), afterSelect + 1, '进入随机播放模式应清空旧随机序列');
    const afterRandom = resetCount();
    const toOrder = await adapter.act('mode');
    assert.equal(toOrder.ok, true, JSON.stringify(toOrder));
    assert.equal(toOrder.playMode, 3);
    assert.equal(resetCount(), afterRandom, '进入非随机模式不需要清空随机缓存');

    // 队列增删/移动与队列点播改写官网队列后同样清空随机缓存。
    const added = await adapter.queueAddNext({ mid: NEXT_TRACK, name: '上上签' });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(resetCount(), afterRandom + 1);
    const moved = await adapter.queueMove(0, 1);
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(resetCount(), afterRandom + 1 + 1);

    // 随机模式下切歌前检查遗留随机缓存；官方缓存过期时先清理再点官网下一首。
    session.state.playMode = 2;
    session.state.nextMid = NEXT_TRACK;
    const next = await adapter.act('next');
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(session.staleShuffleRepairCalls.length, 1);
    const staleIndex = session.evaluateCalls.findIndex((call) => call.expression.includes('/* op:reset-stale-shuffle */'));
    const nextIndex = session.evaluateCalls.findIndex((call) => call.expression.includes('/* op:next */'));
    assert.ok(staleIndex >= 0 && nextIndex > staleIndex, '随机切歌应在点击官网下一首前检查并清理过期随机缓存');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 适配器回归：pageResetShuffle 沿 React 光纤清空播放器随机列表，找不到缓存时如实返回', () => {
  const inst = {
    shuffeSonglist: [{ mid: WARPATH, type: 0 }, { mid: NEXT_TRACK, type: 0 }],
    shuffeSongIndex: 3,
    handleRandomPlay() {},
    state: { songList: [{ mid: WARPATH, type: 0 }, { mid: NEXT_TRACK, type: 0 }] }
  };
  const fiber = { stateNode: inst, return: null };
  const player = { __reactFiber$lmr: fiber };
  const document = {
    querySelector(selector) {
      if (selector === '.player__ft') return player;
      return null;
    },
    body: {}
  };
  const result = vm.runInNewContext(`(${pageResetShuffle.toString()})()`, { document });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.method, 'player-instance');
  assert.equal(Array.isArray(inst.shuffeSonglist), true);
  assert.equal(inst.shuffeSonglist.length, 0);
  assert.equal(inst.shuffeSongIndex, -1);

  const missing = vm.runInNewContext(`(${pageResetShuffle.toString()})()`, {
    document: { querySelector: () => ({}), body: {} }
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'shuffle-state-unavailable');

  // 仅清理过期缓存：队列一致时保留官网随机不重复序列，队列对不上时清空。
  const staleInst = {
    shuffeSonglist: [{ mid: WARPATH, type: 0 }, { mid: NEXT_TRACK, type: 0 }],
    shuffeSongIndex: 1,
    handleRandomPlay() {},
    state: { songList: [{ mid: WARPATH, type: 0 }, { mid: NEXT_TRACK, type: 0 }] }
  };
  const staleDoc = { querySelector: () => ({ __reactFiber$lmr: { stateNode: staleInst, return: null } }), body: {} };
  const fresh = vm.runInNewContext(`(${pageResetShuffle.toString()})('stale')`, { document: staleDoc });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.reset, false, '队列一致的随机序列不应被清空');
  assert.equal(staleInst.shuffeSonglist.length, 2);
  assert.equal(staleInst.shuffeSongIndex, 1);

  staleInst.state.songList = [{ mid: NEXT_TRACK, type: 0 }, { mid: WARPATH, type: 0 }, { mid: LOGIN_MID, type: 0 }];
  const repaired = vm.runInNewContext(`(${pageResetShuffle.toString()})('stale')`, { document: staleDoc });
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  assert.equal(repaired.reset, true, '新队列对不上旧随机列表时应清理');
  assert.equal(staleInst.shuffeSonglist.length, 0);
  assert.equal(staleInst.shuffeSongIndex, -1);
});

test('QQ 适配器回归：添加到下一首对已在队列歌曲去重并移到当前下一首，当前曲不重复', () => {
  const A = 'AAAAAAAAAAAAAA';
  const B = 'BBBBBBBBBBBBBB';
  const C = 'CCCCCCCCCCCCCC';
  let stored = JSON.stringify({
    value: { songList: [{ mid: A, name: 'A' }, { mid: B, name: 'B' }, { mid: C, name: 'C' }], index: 1 },
    expire: 0
  });
  const writes = [];
  const localStorage = { getItem: (key) => key === 'playSongData' ? stored : null };
  const document = {
    getElementById: () => null,
    createElement: () => ({
      style: {}, setAttribute() {}, id: '', tabIndex: 0,
      contentWindow: {
        localStorage: {
          setItem(key, value) { writes.push({ key, value }); stored = value; }
        }
      }
    }),
    body: { appendChild() {} },
    documentElement: {}
  };
  const context = { localStorage, document, Date, URL, location: { href: 'https://y.qq.com/n/ryqq_v2/player' } };
  const run = (kind, input) => vm.runInNewContext(`(${pageQueueMutation.toString()})(${JSON.stringify(kind)}, ${JSON.stringify(input)})`, context);
  const lastPayload = () => JSON.parse(writes.at(-1).value).value;

  // 当前曲就是目标：不写队列、不重复插入当前曲。
  let result = run('add-next', { song: { mid: B, name: 'B' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.already, true);
  assert.equal(result.queueLength, 3);
  assert.equal(writes.length, 0, '当前曲已在目标位置时不应写存储');
  assert.deepEqual(JSON.parse(stored).value.songList.map((s) => s.mid), [A, B, C]);
  assert.equal(JSON.parse(stored).value.index, 1);

  // 目标在当前曲之前：去重并移到当前曲之后，当前索引随 B 前移同步为 0。
  result = run('add-next', { song: { mid: A, name: 'A' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.already, false);
  let payload = lastPayload();
  assert.deepEqual(payload.songList.map((s) => s.mid), [B, A, C]);
  assert.equal(payload.songList.length, 3, '已在队列中的歌曲不应重复插入');
  assert.equal(payload.index, 0, '当前曲 B 的索引应同步');
  assert.equal(payload.isPlay, true, '当前曲索引变化时需让官网同步 currentIndex');

  // 目标已在当前下一首位置：仍然只保留一首，顺序不变，且不误触发播放。
  const writesBeforeNext = writes.length;
  result = run('add-next', { song: { mid: A, name: 'A' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.already, false);
  assert.ok(writes.length > writesBeforeNext);
  payload = lastPayload();
  assert.deepEqual(payload.songList.map((s) => s.mid), [B, A, C]);
  assert.equal(payload.index, 0);
  assert.equal(payload.isPlay, false, '当前索引不变时无需重新同步播放状态');

  // 目标在当前曲之后：去重并插到当前曲之后。
  result = run('add-next', { song: { mid: C, name: 'C' } });
  payload = lastPayload();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(payload.songList.map((s) => s.mid), [B, C, A]);
  assert.equal(payload.songList.length, 3);
  assert.equal(payload.index, 0);
  assert.equal(result.queueLength, 3);
});

test('QQ 适配器：当前曲为目标且已激活/播放中点歌单仍整队替换并从该曲播放', async () => {
  const queue = [
    { mid: NEXT_TRACK, name: '上上签', singer: [{ name: '幸儿ECHASL' }], interval: 246 },
    { mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], interval: 150 }
  ];
  const cases = [
    { label: '播放中', pageState: { userActivated: true, playing: true, hasMedia: true, queue: [WARPATH, NEXT_TRACK], queueFirstMid: WARPATH, queueCurrentMid: WARPATH, queueCount: 2 } },
    { label: '已激活暂停', pageState: { userActivated: true, playing: false, hasMedia: true, queue: [WARPATH, NEXT_TRACK], queueFirstMid: WARPATH, queueCurrentMid: WARPATH, queueCount: 2 } }
  ];
  for (const item of cases) {
    const world = createFakeWorld({ pageState: item.pageState });
    const opts = fastOptions({
      enabled: true,
      preserveDocument: true,
      sessionFactory: world.factory
    });
    const adapter = createQQWebAdapter(opts);
    try {
      await adapter.start();
      const session = world.sessions[0];
      assert.equal(session.state.mid, WARPATH);
      const selected = await adapter.select(WARPATH, { queue });
      assert.equal(selected.ok, true, `${item.label}: ${JSON.stringify(selected)}`);
      assert.equal(selected.selected, true);
      assert.equal(selected.mid, WARPATH);
      assert.equal(session.queueSyncs.length, 1, `${item.label}: 当前曲为目标也要替换整张歌单队列`);
      assert.deepEqual(session.queueSyncs[0].queue.map((s) => s.mid), [NEXT_TRACK, WARPATH]);
      assert.equal(session.queueSyncs[0].target, WARPATH);
      assert.deepEqual(session.state.queue, [NEXT_TRACK, WARPATH], `${item.label}: 官网队列应更新为整张歌单`);
      const played = await adapter.act('play');
      assert.equal(played.ok, true, `${item.label}: ${JSON.stringify(played)}`);
      assert.equal(played.playing, true, `${item.label}: 应从目标曲继续/开始播放`);
      assert.equal(played.mid, WARPATH);
      assert.equal(played.verified, true);
    } finally {
      await adapter.close();
      cleanup(opts.profileDir);
    }
  }
});

test('QQ Chrome 首次提示点击：队列点播其他曲目时置首重载、点击一次并恢复原队列与当前曲', async () => {
  const { adapter, session } = await officialPromptAdapterWorld({
    storedQueue: { queue: officialQueue(), index: 0 }
  });
  try {
    const played = await adapter.queuePlay(1);
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.selected, true);
    assert.equal(played.selectedMid, NEXT_TRACK);
    assert.equal(played.action, 'queue-play');
    assert.equal(played.queueIndex, 1);
    assert.equal(played.mid, NEXT_TRACK);
    assert.equal(played.title, '上上签');
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.userActivated, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(played.queueRestored, true);
    assert.equal(session.documentLoads, 1, '目标曲非当前曲时应先置首并重载同一个官网播放器');
    assert.equal(session.backupCalls, 1);
    assert.equal(session.activationCalls.length, 1, '一次队列点播只允许点击官方“开始播放”一次');
    assert.equal(session.activationCalls[0].userActivatedBefore, false);
    assert.equal(session.queueSyncs.length, 2);
    assert.equal(session.queueSyncs[0].queue[0].mid, NEXT_TRACK, '激活前应把目标曲放在队列首位');
    assert.equal(session.queueSyncs[0].target, NEXT_TRACK);
    assert.deepEqual(session.queueSyncs[1].queue.map((song) => song.mid), [WARPATH, NEXT_TRACK], '激活后应恢复原队列顺序');
    assert.equal(session.queueSyncs[1].target, NEXT_TRACK);
    assert.equal(session.state.mid, NEXT_TRACK);
    assert.equal(session.state.playing, true);
    assert.deepEqual(session.state.queue, [WARPATH, NEXT_TRACK]);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：队列点当前曲只点击一次提示，不重载也不多改队列', async () => {
  const { adapter, session } = await officialPromptAdapterWorld({
    storedQueue: { queue: officialQueue(), index: 0 }
  });
  try {
    const played = await adapter.queuePlay(0);
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.selected, true);
    assert.equal(played.queueIndex, 0);
    assert.equal(played.mid, WARPATH);
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(played.queueRestored, true);
    assert.equal(session.documentLoads, 0, '目标已是当前曲时不应重载页面');
    assert.equal(session.activationCalls.length, 1);
    assert.equal(session.queueSyncs.length, 1);
    assert.deepEqual(session.queueSyncs[0].queue.map((song) => song.mid), [WARPATH, NEXT_TRACK]);
    assert.equal(session.queueSyncs[0].target, WARPATH);
    assert.equal(session.state.mid, WARPATH);
    assert.equal(session.state.playing, true);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：未激活窗口点下一首/上一首时切到相邻曲并只点击一次提示', async () => {
  const scenarios = [
    { action: 'next', start: WARPATH, storedIndex: 0, expectMid: NEXT_TRACK, expectIndex: 1 },
    { action: 'prev', start: NEXT_TRACK, storedIndex: 1, expectMid: WARPATH, expectIndex: 0 }
  ];
  for (const scenario of scenarios) {
    const label = `${scenario.action} -> ${scenario.expectMid}`;
    const { adapter, session } = await officialPromptAdapterWorld({
      storedQueue: { queue: officialQueue(), index: scenario.storedIndex }
    });
    try {
      if (scenario.start === NEXT_TRACK) {
        session.setTrack(NEXT_TRACK);
        session.state.queue = [WARPATH, NEXT_TRACK];
        session.state.queueFirstMid = WARPATH;
        session.state.queueCurrentMid = NEXT_TRACK;
        session.state.queueCount = 2;
        session.state.docInitialIndex = 1;
        session.state.flags = { autoplayBlocked: true };
        session.state.userActivated = false;
        session.state.playing = false;
      }
      await adapter.status();
      const played = await adapter.act(scenario.action);
      assert.equal(played.ok, true, `${label}: ${JSON.stringify(played)}`);
      assert.equal(played.action, scenario.action, label);
      assert.equal(played.switched, true, label);
      assert.equal(played.mid, scenario.expectMid, label);
      assert.equal(played.queueIndex, scenario.expectIndex, label);
      assert.equal(played.playing, true, label);
      assert.equal(played.verified, true, label);
      assert.equal(played.officialPromptClick, true, label);
      assert.equal(played.queueRestored, true, label);
      assert.equal(session.documentLoads, 1, `${label}: 应先置首相邻目标曲并重载官网播放器`);
      assert.equal(session.activationCalls.length, 1, `${label}: 只允许点击官方提示一次`);
      assert.equal(session.activationCalls[0].userActivatedBefore, false, label);
      assert.equal(session.queueSyncs.length, 2, label);
      assert.equal(session.queueSyncs[0].queue[0].mid, scenario.expectMid, `${label}: 激活前目标曲应在队列首位`);
      assert.deepEqual(session.queueSyncs[1].queue.map((song) => song.mid), [WARPATH, NEXT_TRACK], `${label}: 激活后应恢复原队列顺序`);
      assert.equal(session.queueSyncs[1].target, scenario.expectMid, label);
      assert.deepEqual(session.state.queue, [WARPATH, NEXT_TRACK], label);
      assert.equal(session.state.mid, scenario.expectMid, label);
    } finally {
      await adapter.close();
    }
  }
});

test('QQ Chrome 首次提示点击：播放坞播放/暂停与播放入口未激活时只点击一次，激活后不重复点击', async () => {
  const mediaTracks = {
    [WARPATH]: { ...FAKE_TRACKS[WARPATH], hasMedia: true },
    [NEXT_TRACK]: { ...FAKE_TRACKS[NEXT_TRACK], hasMedia: true }
  };
  let { adapter, session } = await officialPromptAdapterWorld({ tracks: mediaTracks });
  try {
    await adapter.status();
    const played = await adapter.act('toggle');
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.action, 'toggle');
    assert.equal(played.toggleDirection, 'play');
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.userActivated, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(session.activationCalls.length, 1);
    assert.equal(session.activationCalls[0].userActivatedBefore, false);
    assert.equal(session.documentLoads, 0, '当前曲首次提示点击不重载页面');
    assert.equal(session.queueSyncs.length, 0, '当前曲首次提示点击不改写队列');
    const paused = await adapter.act('toggle');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.playing, false);
    assert.equal(paused.toggleDirection, 'pause');
    assert.equal(session.activationCalls.length, 1, '暂停不应再次点击官方提示');
    const resumed = await adapter.act('toggle');
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.playing, true);
    assert.equal(resumed.verified, true);
    assert.equal(resumed.toggleDirection, 'play');
    assert.notEqual(resumed.officialPromptClick, true, '已激活页面不再调用官方提示点击');
    assert.equal(session.activationCalls.length, 1);
  } finally {
    await adapter.close();
  }
  ({ adapter, session } = await officialPromptAdapterWorld());
  try {
    await adapter.status();
    const played = await adapter.act('play');
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.action, 'play');
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.userActivated, true);
    assert.equal(played.officialPromptClick, true);
    assert.equal(played.mid, WARPATH);
    assert.equal(session.activationCalls.length, 1);
    assert.equal(session.documentLoads, 0);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 首次提示点击：关闭受控点击时仍如实返回需手动激活，不点击也不改队列', async () => {
  const { adapter, session } = await officialPromptAdapterWorld({ allowOfficialPromptClick: false });
  try {
    await adapter.status();
    const toggled = await adapter.act('toggle');
    assert.equal(toggled.ok, false, JSON.stringify(toggled));
    assert.equal(toggled.code, 'needs-user-gesture');
    assert.equal(toggled.playing, false);
    assert.equal(session.activationCalls.length, 0);
    assert.equal(session.queueSyncs.length, 0);
    const next = await adapter.act('next');
    assert.equal(next.ok, false, JSON.stringify(next));
    assert.equal(next.code, 'needs-user-gesture');
    assert.equal(session.activationCalls.length, 0);
    assert.equal(session.queueSyncs.length, 0);
  } finally {
    await adapter.close();
  }
});

test('QQ Chrome 伴唱重启声音：inPlace 原地续播当前曲，不走首播提示或重载页面', async () => {
  const world = createFakeWorld({
    pageState: {
      mid: WARPATH,
      playing: false,
      position: 42,
      userActivated: false,
      flags: { autoplayBlocked: true },
      queue: [WARPATH, NEXT_TRACK]
    }
  });
  const opts = fastOptions({
    enabled: true,
    preserveDocument: true,
    requireObservedAutoplayBlock: true,
    allowOfficialPromptClick: true,
    sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const initial = await adapter.status();
    assert.equal(initial.mid, WARPATH, JSON.stringify(initial));
    const session = world.sessions[0];
    session.navigateCalls.length = 0;
    const resumed = await adapter.act('play', { inPlace: true });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.playing, true);
    assert.equal(resumed.verified, true);
    assert.equal(resumed.mid, WARPATH);
    assert.ok(resumed.positionDelta > 0.1, '应确认进度继续推进');
    assert.equal(session.activationCalls.length, 1, '未激活页面用一次带用户手势的页面内 play()');
    assert.ok(session.activationCalls[0].expression.includes('/* op:play */'));
    assert.equal(session.activationCalls[0].userActivatedBefore, false);
    assert.equal(session.navigateCalls.length, 0, '原地续播不应重载或导航页面');
    assert.equal(session.queueSyncs.length, 0, '原地续播不应改动播放队列');
  } finally {
    await adapter.close().catch(() => {});
    cleanup(opts.profileDir);
  }

  // 已激活页面：直接调媒体 play()，不使用手势注入。
  const activeWorld = createFakeWorld({
    pageState: {
      mid: WARPATH,
      playing: false,
      position: 60,
      userActivated: true,
      flags: {},
      queue: [WARPATH, NEXT_TRACK]
    }
  });
  const activeOpts = fastOptions({ enabled: true, preserveDocument: true, sessionFactory: activeWorld.factory });
  const activeAdapter = createQQWebAdapter(activeOpts);
  try {
    await activeAdapter.start();
    const initial = await activeAdapter.status();
    assert.equal(initial.mid, WARPATH, JSON.stringify(initial));
    const activeSession = activeWorld.sessions[0];
    activeSession.navigateCalls.length = 0;
    const resumed = await activeAdapter.act('play', { inPlace: true });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.playing, true);
    assert.equal(resumed.verified, true);
    assert.equal(resumed.mid, WARPATH);
    assert.equal(activeSession.activationCalls.length, 0);
    assert.equal(activeSession.navigateCalls.length, 0);
  } finally {
    await activeAdapter.close().catch(() => {});
    cleanup(activeOpts.profileDir);
  }
});


test('QQ 适配器：现代无 audio 页面选曲不空等整个 settle 窗口', async () => {
  const world = createFakeWorld({
    pageState: {
      mid: WARPATH,
      playing: false,
      hasMedia: false,
      userActivated: true,
      flags: {},
      queue: [WARPATH, NEXT_TRACK]
    }
  });
  const opts = fastOptions({
    enabled: true,
    preserveDocument: true,
    requireObservedAutoplayBlock: true,
    pollMs: 5,
    settleMs: 3000,
    sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const queue = [
      { mid: WARPATH, name: 'Warpath', singer: [{ name: 'MIKS' }], interval: 150 },
      { mid: NEXT_TRACK, name: '上上签', singer: [{ name: '幸儿ECHASL' }], interval: 246 }
    ];
    const startedAt = Date.now();
    const selected = await adapter.select(NEXT_TRACK, { queue });
    const elapsed = Date.now() - startedAt;
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.mid, NEXT_TRACK);
    assert.equal(selected.selected, true);
    assert.ok(elapsed < 1200, '选曲完成后应立即返回，不应空等 settleMs=' + elapsed + 'ms');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});

test('QQ 适配器：未激活但未观察到自动播放拦截时，暂停后按播放直接继续而不走首播激活重载', async () => {
  const world = createFakeWorld({
    pageState: {
      mid: WARPATH,
      playing: false,
      hasMedia: true,
      userActivated: false,
      flags: {},
      queue: [WARPATH, NEXT_TRACK]
    }
  });
  const opts = fastOptions({
    enabled: true,
    preserveDocument: true,
    requireObservedAutoplayBlock: true,
    allowOfficialPromptClick: true,
    sessionFactory: world.factory
  });
  const adapter = createQQWebAdapter(opts);
  try {
    await adapter.start();
    const initial = await adapter.status();
    assert.equal(initial.known, true, JSON.stringify(initial));
    const session = world.sessions[0];
    const played = await adapter.act('toggle');
    assert.equal(played.ok, true, JSON.stringify(played));
    assert.equal(played.playing, true);
    assert.equal(played.verified, true);
    assert.equal(played.toggleDirection, 'play');
    assert.equal(session.activationCalls.length, 0, '没有看到官网首播提示时不应执行受控点击');
    assert.equal(session.documentLoads, 0, '没有看到首播拦截时不应重载页面');
    assert.equal(session.queueSyncs.length, 0, '普通继续播放不应改写播放队列');
  } finally {
    await adapter.close();
    cleanup(opts.profileDir);
  }
});
