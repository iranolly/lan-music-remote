'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server/index');
const { createNeteaseWeb, pageOperation } = require('../server/platform/netease-web');

function probeEnv(overrides = {}) {
  const activeAnchor = { getAttribute: () => `/song?id=${overrides.activeId ?? '125'}` };
  const overlay = { tagName: 'DIV', closest: () => null };
  const button = {
    dataset: { resAction: 'play', resId: '125', resType: '18' },
    getAttribute: name => name === 'title' ? (overrides.buttonTitle ?? '播放') : null,
    textContent: overrides.buttonText ?? '播放',
    getBoundingClientRect: () => overrides.buttonRect || { left: 100, top: 80, width: 66, height: 31 },
    closest: () => null,
    contains: el => el === button
  };
  const bar = {
    querySelectorAll: () => [],
    querySelector: sel => sel === '.words a[href*="/song?id="]' ? activeAnchor : null
  };
  const frame = {
    contentWindow: {
      innerWidth: 700, innerHeight: 500,
      getComputedStyle: () => overrides.buttonStyle || { visibility: 'visible', display: 'block', pointerEvents: 'auto' },
      location: {
        origin: 'https://music.163.com',
        pathname: overrides.pathname || '/song',
        search: overrides.search || '?id=125'
      }
    },
    contentDocument: {
      readyState: overrides.readyState || 'complete',
      querySelector: () => overrides.noButton ? null : button,
      elementFromPoint: () => overrides.innerHit || button
    },
    getBoundingClientRect: () => overrides.frameRect || { left: 0, top: 0, width: 700, height: 500 },
    clientLeft: 0, clientTop: 0,
    contains: el => el === frame
  };
  const document = {
    visibilityState: overrides.visibility || 'visible',
    title: '网易云音乐',
    hasFocus: () => false,
    querySelector: sel => sel === '.m-playbar' ? bar : sel === '#g_iframe' ? frame : null,
    querySelectorAll: () => [],
    elementFromPoint: () => overrides.topHit !== undefined ? overrides.topHit : frame,
    documentElement: { clientWidth: 800, clientHeight: 600 }
  };
  const window = { innerWidth: overrides.vw ?? 800, innerHeight: overrides.vh ?? 600 };
  return {
    document, window, location: { origin: 'https://music.163.com' },
    HTMLMediaElement: class {}, navigator: { userActivation: { hasBeenActive: false } }, URLSearchParams
  };
}

test('网易云目标播放按钮探测只命中真实可见且对应目标的官方按钮', () => {
  const run = overrides => vm.runInNewContext(
    '(' + pageOperation.toString() + ')("play-button", { kind: "song", id: "125" })',
    probeEnv(overrides)
  );
  const ok = run({});
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.x, 133);
  assert.equal(ok.y, 95.5);
  assert.equal(ok.buttonId, '125');
  assert.equal(ok.barActiveId, '125');
  assert.equal(ok.buttonText, '播放');

  const cases = [
    [{ noButton: true }, 'button-missing'],
    [{ buttonTitle: '暂停' }, 'button-not-play'],
    [{ innerHit: { tagName: 'DIV', closest: () => null } }, 'button-obscured'],
    [{ topHit: { tagName: 'DIV', closest: () => null } }, 'button-obscured'],
    [{ visibility: 'hidden' }, 'page-hidden'],
    [{ pathname: '/playlist' }, 'frame-not-ready'],
    [{ search: '?id=999' }, 'frame-not-ready'],
    [{ buttonRect: { left: 800, top: 80, width: 66, height: 31 } }, 'button-offscreen'],
    [{ frameRect: { left: 760, top: 0, width: 700, height: 500 } }, 'button-offscreen']
  ];
  for (const [overrides, code] of cases) {
    const result = run(overrides);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, code, JSON.stringify(overrides));
  }
});

test('网易云歌词跳转按官网整数坐标命中目标秒，进度未动时拒绝确认', async () => {
  const context = probeEnv();
  const raw = { known: true, loggedIn: true, id: '125', playing: false, position: 24, duration: 326 };
  let moves = true;
  let clicks = 0;
  let lastX;
  const box = {
    offsetWidth: 466, offsetLeft: 251, scrollLeft: 0,
    getBoundingClientRect: () => ({ x: 250.5, y: 100, width: 466, height: 9 }),
    dispatchEvent(event) {
      if (event.type !== 'mousedown') return;
      lastX = event.clientX;
      clicks++;
      if (moves) raw.position = Math.floor((lastX - 251) / 466 * 326.8);
    }
  };
  const bar = context.document.querySelector('.m-playbar');
  const query = bar.querySelector;
  bar.querySelector = sel => sel === '.m-pbar .barbg' ? box
    : sel === '.time' ? { textContent: '00:24 / 05:26' } : query(sel);
  context.getComputedStyle = () => ({ borderLeftWidth: '0px' });
  context.window.scrollX = 0;
  context.MouseEvent = class {
    constructor(type, init) { this.type = type; this.clientX = Math.trunc(init.clientX); }
  };
  const ne = createNeteaseWeb(() => ({
    isAlive: () => true,
    evaluate: async expression => expression.includes(')("status",') ? { ...raw }
      : vm.runInNewContext(expression, context)
  }), { pollMs: 10 });

  const jumped = await ne.seek('ne', 25.11, '125');
  assert.deepEqual([lastX, jumped.ok, jumped.position, jumped.playing], [289, true, 26, false]);
  assert.equal((await ne.seek('ne', 25.11, '125')).alreadyAtTarget, true);
  assert.equal(clicks, 1);

  moves = false;
  raw.position = 30;
  const unchanged = await ne.seek('ne', 31.75, '125');
  assert.equal(unchanged.code, 'seek-not-verified');
  assert.equal(clicks, 2);
  assert.equal(raw.position, 30);
  // 现有普通滑块仍按原路线和容差处理。
  const slider = await ne.seek('ne', 31.75);
  assert.deepEqual([slider.ok, slider.position, clicks], [true, 30, 3]);
});

test('网易云队列面板展开后仍识别播放栏暂停控件，不被队列行 data-action=play 干扰', () => {
  const queueRow = {
    dataset: { action: 'play' }, textContent: '队列歌曲',
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: sel => sel === '#g_playlist' ? {} : null
  };
  const mainPause = {
    dataset: { action: 'pause' }, textContent: '播放/暂停',
    classList: { contains: name => name === 'pas' },
    getAttribute: () => null,
    closest: () => null
  };
  const activeAnchor = { textContent: '目标曲', getAttribute: () => '/song?id=125' };
  const bar = {
    querySelectorAll: sel => sel === '[data-action="play"]' ? [queueRow]
      : sel === '[data-action="pause"]' ? [mainPause] : [],
    querySelector: sel => ({
      '[data-action="play"]': queueRow,
      '.words a[href*="/song?id="]': activeAnchor,
      '.time': { textContent: '00:05 / 03:00' }
    })[sel] || null
  };
  const document = {
    querySelector: sel => sel === '.m-playbar' ? bar : sel === '.m-tophead' ? { querySelector: () => null, textContent: '' } : null,
    querySelectorAll: () => [],
    hasFocus: () => false
  };
  const context = {
    document, window: {}, location: { origin: 'https://music.163.com' },
    HTMLMediaElement: class {}, navigator: { userActivation: { hasBeenActive: true } }
  };
  const state = vm.runInNewContext('(' + pageOperation.toString() + ')("status", undefined)', context);
  assert.equal(state.known, true);
  assert.equal(state.id, '125');
  assert.equal(state.playIntent, true);
  assert.equal(state.playing, true);
  assert.equal(state.position, 5);
  assert.equal(state.duration, 180);
});

function makeSession(options = {}) {
  const state = {
    loggedIn: options.loggedIn !== false,
    activated: options.activated === true,
    blocked: false,
    playing: options.playing === true,
    id: options.initialId !== undefined ? options.initialId : 'old',
    position: options.position || 0,
    progress: options.progress === true,
    attempts: 0,
    restricted: false,
    preview: false
  };
  let dead = false;
  const calls = { playItem: 0, probe: 0, clickArgs: [], pause: 0 };
  const session = {
    isAlive: () => !dead && !options.aliveFalse,
    info: () => ({ autoplayBlocks: state.blocked ? 1 : 0 }),
    async evaluate(expression) {
      if (dead) throw Object.assign(new Error('closed'), { code: 'page-closed' });
      const operation = expression.match(/\)\("([\w-]+)"/)?.[1];
      if (operation === 'status') {
        if (state.progress && state.playing && !state.restricted) state.position += 1;
        const title = state.id === '125' ? '目标曲' : state.id === 'old' ? '旧曲' : '';
        const playbackBlocked = state.blocked && !state.activated;
        return {
          known: true, loggedIn: state.loggedIn, activated: state.activated,
          id: state.id, title, artist: title ? '歌手' : '',
          playing: state.playing && !playbackBlocked, playIntent: state.playing || state.blocked,
          playbackBlocked, autoplayBlocked: false,
          autoplayBlocks: state.blocked ? 1 : 0, autoplayAttempts: state.attempts,
          position: state.position, duration: state.playing || state.blocked ? 200 : 0,
          volume: 0.5, playMode: 0, restricted: state.restricted, preview: state.preview,
          focused: false
        };
      }
      if (operation === 'browse') return true;
      if (operation === 'play-item') {
        calls.playItem++;
        state.attempts++;
        if (options.keepOldTrackAfterPlayItem) {
          state.blocked = true;
          state.playing = false;
          return true;
        }
        state.id = '125';
        if (state.activated || options.alwaysPlay) {
          state.playing = true;
          state.blocked = false;
          state.position = state.position || 1;
          state.progress = true;
        } else {
          state.blocked = true;
          state.playing = false;
        }
        return true;
      }
      if (operation === 'play-button') {
        calls.probe++;
        if (options.probeFail) return { ok: false, code: 'button-obscured' };
        return {
          ok: true, x: options.probeX ?? 133, y: options.probeY ?? 95.5,
          buttonId: '125', buttonType: '18', buttonText: '播放',
          framePath: '/song', frameId: '125', barActiveId: state.id
        };
      }
      if (operation === 'act') {
        if (String(expression).includes('"pause"')) {
          calls.pause++;
          state.playing = false;
          state.blocked = false;
          return true;
        }
        return true;
      }
      throw new Error('unexpected page operation: ' + operation);
    },
    async clickAt(x, y) {
      calls.clickArgs.push({ x, y });
      if (options.clickError) throw Object.assign(new Error('click failed'), { code: options.clickError });
      if (options.afterClickWrongTrack) {
        state.activated = true; state.blocked = false; state.id = 'old';
        state.playing = true; state.position = 1; state.progress = true;
        return { ok: true, x, y };
      }
      if (options.afterClickNoProgress) {
        state.activated = true; state.blocked = false; state.id = '125';
        state.playing = true; state.position = 0; state.progress = false;
        return { ok: true, x, y };
      }
      if (options.afterClickDead) { dead = true; return { ok: true, x, y }; }
      if (options.afterClickLoginExpired) {
        state.activated = true; state.loggedIn = false;
        return { ok: true, x, y };
      }
      state.activated = true; state.blocked = false; state.id = '125';
      state.playing = true; state.position = Math.max(1, state.position); state.progress = true;
      return { ok: true, x, y };
    }
  };
  return { session, state, calls };
}

test('网易云首播：常规路径阻塞时只点击目标播放按钮一次，空当前曲与已激活路径不误点', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 };
  // 旧当前曲存在、常规路径被 Chrome 拦截：只点击探测到的目标按钮一次。
  let t = makeSession({ initialId: 'old' });
  let result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.playing, true);
  assert.equal(result.verified, true);
  assert.equal(result.selected, true);
  assert.equal(result.id, '125');
  assert.equal(result.title, '目标曲');
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.playItem, 1);
  assert.equal(t.calls.probe, 1);
  assert.equal(t.calls.clickArgs.length, 1);
  assert.deepEqual(t.calls.clickArgs[0], { x: 133, y: 95.5 });

  // 坐标来自页面目标按钮探测结果。
  t = makeSession({ initialId: 'old', probeX: 321.25, probeY: 456.5 });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(t.calls.clickArgs, [{ x: 321.25, y: 456.5 }]);

  // 空当前曲（无旧曲可读）同样只点目标按钮一次。
  t = makeSession({ initialId: '' });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.officialPlayClick, true);
  assert.equal(t.calls.clickArgs.length, 1);

  // 默认关闭：保持原有阻塞失败，不调用浏览器输入。
  t = makeSession({ initialId: 'old' });
  result = await createNeteaseWeb(() => t.session, { pollMs: 1, verifyMs: 120 }).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(t.calls.clickArgs.length, 0);
  assert.equal(result.officialPlayClick, undefined);

  // 同一页面已激活且正常起播：不额外点击。
  t = makeSession({ activated: true, playing: true, initialId: '125', position: 10, progress: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verified, true);
  assert.equal(t.calls.clickArgs.length, 0);
  assert.equal(t.calls.probe, 0);
  assert.equal(result.officialPlayClick, undefined);

  // 目标按钮未通过可见/命中校验：不点击、不假成功。
  t = makeSession({ probeFail: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(t.calls.probe, 1);
  assert.equal(t.calls.clickArgs.length, 0);
});

test('网易云首播边界：旧曲未切换、错曲、点击超时/断开/登录过期都不假成功且不重试', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 200 };
  // 常规路径没有切到目标（仍是旧曲）：不点击旧当前曲。
  let t = makeSession({ initialId: 'old', keepOldTrackAfterPlayItem: true });
  let result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(result.id, 'old');
  assert.equal(t.calls.clickArgs.length, 0);
  assert.equal(t.calls.probe, 0);

  // 点击后实际播成别的曲目：立即暂停并如实失败，不重试。
  t = makeSession({ afterClickWrongTrack: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'first-play-track-mismatch');
  assert.equal(result.playing, false);
  assert.equal(result.status, 409);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.clickArgs.length, 1);
  assert.equal(t.calls.pause, 1);

  // 点击超时：失败提示，不重复点击。
  t = makeSession({ clickError: 'browser-timeout' });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(result.status, 409);
  assert.equal(result.playing, false);
  assert.equal(result.officialPlayClick, false);
  assert.equal(result.clickCount, 0);
  assert.match(result.error, /超时或失败/);
  assert.equal(t.calls.clickArgs.length, 1);

  // 点击时浏览器通道已断开：明确 503，不假成功。
  t = makeSession({ clickError: 'browser-disconnected' });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'browser-disconnected');
  assert.equal(result.status, 503);
  assert.equal(result.officialPlayClick, false);
  assert.equal(result.clickCount, 0);
  assert.equal(t.calls.clickArgs.length, 1);

  // 点击后窗口断开：明确失败，不重试。
  t = makeSession({ afterClickDead: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.playing, false);
  assert.equal(result.code, 'player-not-running');
  assert.equal(result.status, 503);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.clickArgs.length, 1);

  // 点击后登录过期：如实返回 login-required。
  t = makeSession({ afterClickLoginExpired: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.playing, false);
  assert.equal(result.code, 'login-required');
  assert.equal(result.status, 409);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.clickArgs.length, 1);

  // 点击后未确认持续推进：不报成功。
  t = makeSession({ afterClickNoProgress: true });
  result = await createNeteaseWeb(() => t.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 160 }).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'playback-not-verified');
  assert.equal(result.status, 409);
  assert.equal(result.playing, false);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.clickArgs.length, 1);
});

function apiRequest({ port, method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathName, method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function startNeteaseChromeServer(sessionOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ne-chrome-http-'));
  const fake = makeSession(sessionOptions);
  const events = [];
  const origClickAt = fake.session.clickAt;
  fake.session.clickAt = async (x, y) => {
    events.push('click');
    return origClickAt(x, y);
  };
  const ne = createNeteaseWeb(() => fake.session, { pollMs: 1, verifyMs: 220, allowFirstPlayClick: true });
  let pauseResult = { ok: true, wasPlaying: false };
  let silentResult = { ok: true };
  const qqWeb = {
    async pauseIfPlaying() { events.push('qqPause'); return pauseResult; },
    async status() { return { ok: true, running: true, web: true, loggedIn: true, playing: false, code: 'needs-user-gesture' }; },
    async act() { events.push('qqAct'); return { ok: true }; },
    diagnostics: () => ({ hostPid: 0 })
  };
  const platform = {
    id: 'win32', label: 'Chrome 网页播放器', chrome: true,
    isBridged: () => false,
    caps: async () => ({ os: 'win32', chrome: true, ne: { webPlayer: true, trackPlay: true }, qq: {} }),
    neStatus: () => ne.status(),
    neAct: action => ne.act(action),
    nePlaybackGate: async () => ({ ok: true }),
    async playTrack(id) {
      events.push('playTrack');
      return ne.playItem('song', id);
    },
    async waitForSourceSilent(source) {
      events.push('waitSilent:' + source);
      return silentResult;
    }
  };
  const app = createServer({
    root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '135790',
    platform, qqWeb, env: {}, sourceWatch: false
  });
  const { port } = await app.start();
  const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: '135790' } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  const api = (pathName, opt = {}) => apiRequest({
    port, pathName, method: opt.method || 'GET',
    body: opt.body === undefined ? null : opt.body,
    headers: { 'x-token': token }
  });
  return {
    api, events, fake,
    setPauseResult(value) { pauseResult = value; },
    setSilentResult(value) { silentResult = value; },
    async close() {
      await app.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  };
}

test('网易云 Chrome 播放接口：另一音源无法静音时不点击不假成功，静音成功后才定位目标', async () => {
  const h = await startNeteaseChromeServer();
  try {
    h.setPauseResult({ ok: false, error: '无法暂停电脑 QQ 网页播放器' });
    let res = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', kind: 'song', id: '125' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'pause-other-source-failed');
    assert.equal(h.fake.calls.clickArgs.length, 0);
    assert.equal(h.events.includes('playTrack'), false);

    h.events.length = 0;
    h.setPauseResult({ ok: true, wasPlaying: true });
    h.setSilentResult({ ok: false });
    res = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', kind: 'song', id: '125' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'other-source-audible');
    assert.equal(h.fake.calls.clickArgs.length, 0);
    assert.equal(h.events.includes('playTrack'), false);

    h.events.length = 0;
    h.setSilentResult({ ok: true });
    res = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', kind: 'song', id: '125' } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.playing, true);
    assert.equal(res.json.verified, true);
    assert.equal(res.json.officialPlayClick, true);
    assert.equal(res.json.clickCount, 1);
    assert.equal(res.json.id, '125');
    assert.equal(h.fake.calls.clickArgs.length, 1);
    const pauseIndex = h.events.indexOf('qqPause');
    const silentIndex = h.events.indexOf('waitSilent:qq');
    const trackIndex = h.events.indexOf('playTrack');
    const clickIndex = h.events.indexOf('click');
    assert.ok(pauseIndex >= 0 && silentIndex > pauseIndex && trackIndex > silentIndex && clickIndex > trackIndex, JSON.stringify(h.events));
  } finally {
    await h.close();
  }
});
