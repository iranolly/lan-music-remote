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
  let clicks = 0;
  const activeAnchor = { getAttribute: () => `/song?id=${overrides.activeId ?? '125'}` };
  const overlay = { tagName: 'DIV', closest: () => null };
  const button = {
    dataset: { resAction: 'play', resId: '125', resType: '18' },
    getAttribute: name => name === 'title' ? (overrides.buttonTitle ?? '播放') : null,
    textContent: overrides.buttonText ?? '播放',
    getBoundingClientRect: () => overrides.buttonRect || { left: 100, top: 80, width: 66, height: 31 },
    closest: () => null,
    contains: el => el === button,
    click: () => { clicks++; }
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
    HTMLMediaElement: class {}, navigator: { userActivation: { hasBeenActive: false } }, URLSearchParams,
    __clicks: () => clicks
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

test('网易云页面内首播点击不依赖窗口可见，只点击对应目标官方播放按钮', () => {
  const env = probeEnv({ visibility: 'hidden' });
  const result = vm.runInNewContext(
    '(' + pageOperation.toString() + ')("play-button-click", { kind: "song", id: "125" })',
    env
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.clicked, 1);
  assert.equal(result.hidden, true);
  assert.equal(result.buttonId, '125');
  assert.equal(env.__clicks(), 1);

  for (const [overrides, code] of [
    [{ noButton: true }, 'button-missing'],
    [{ buttonTitle: '暂停' }, 'button-not-play'],
    [{ pathname: '/playlist' }, 'frame-not-ready'],
    [{ search: '?id=999' }, 'frame-not-ready'],
    [{ buttonRect: { left: 0, top: 0, width: 0, height: 0 } }, 'button-offscreen'],
    [{ buttonStyle: { visibility: 'hidden', display: 'block', pointerEvents: 'auto' } }, 'button-obscured']
  ]) {
    const env = probeEnv(overrides);
    const clicked = vm.runInNewContext(
      '(' + pageOperation.toString() + ')("play-button-click", { kind: "song", id: "125" })',
      env
    );
    assert.equal(clicked.ok, false, JSON.stringify(clicked));
    assert.equal(clicked.code, code, JSON.stringify(overrides));
    assert.equal(env.__clicks(), 0);
  }
});

test('网易云整队替换：歌单接口只返回当前页时补齐全部曲目并按顺序替换官网队列', async () => {
  const trackIds = Array.from({ length: 25 }, (_, i) => String(3001 + i));
  const firstPage = trackIds.slice(0, 10).map(id => ({
    id: Number(id), name: `曲${id}`, ar: [{ id: 1, name: '歌手' }], al: { id: 2, name: '专辑' }, dt: 180000
  }));
  const fetched = [];
  let added = null;
  const fetch = async url => {
    fetched.push(url);
    if (url.startsWith('/api/v6/playlist/detail')) {
      return { json: async () => ({ code: 200, playlist: {
        id: 9003, name: '长歌单', trackCount: 25,
        trackIds: trackIds.map(id => ({ id: Number(id) })), tracks: firstPage
      }, privileges: firstPage.map(song => ({ id: song.id, fee: 8 })) }) };
    }
    if (url.startsWith('/api/v3/song/detail')) {
      const ids = JSON.parse(decodeURIComponent(url.split('c=')[1])).map(x => String(x.id));
      return { json: async () => ({ code: 200,
        songs: ids.map(id => ({ id: Number(id), name: `曲${id}`, ar: [{ id: 1, name: '歌手' }], al: { id: 2, name: '专辑' }, dt: 180000 })),
        privileges: ids.map(id => ({ id: Number(id), fee: 8 }))
      }) };
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const queueStore = { bGB6u: () => added || [] };
  const player = { addTo: (tracks, reset, play) => { added = tracks; player.calls = { reset, play }; } };
  const bar = { querySelector: () => null, querySelectorAll: () => [] };
  const document = { querySelector: sel => sel === '.m-playbar' ? bar : null, querySelectorAll: () => [] };
  const window = { nm: { w: { sD4o: { fI8S: () => queueStore } } }, player };
  window.top = window;
  const context = {
    document, window, fetch,
    location: { origin: 'https://music.163.com' },
    HTMLMediaElement: class { play() {} },
    navigator: { userActivation: { hasBeenActive: false } },
    AbortSignal: { timeout: () => undefined }
  };
  const result = await vm.runInNewContext('(' + pageOperation.toString() + ')("queue-replace", "9003")', context);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.total, 25);
  assert.equal(fetched.length, 2, '当前页 10 首之外只补拉缺少的 15 首');
  const batch = JSON.parse(decodeURIComponent(fetched[1].split('c=')[1]));
  assert.deepEqual(Array.from(batch, x => String(x.id)), trackIds.slice(10));
  assert.equal(player.calls.reset, true);
  assert.equal(player.calls.play, false, '只替换队列，起播交给官网队列点播');
  assert.deepEqual(Array.from(added, track => String(track.id)), trackIds);
  assert.equal(added[0].privilege.fee, 8, '当前页曲目也带上官网权限字段');
  assert.equal(added[24].privilege.fee, 8, '补拉曲目带上官网权限字段');
  assert.deepEqual(JSON.parse(JSON.stringify(added[24].artists)), [{ id: 1, name: '歌手' }]);
  assert.equal(added[24].album.name, '专辑');
  assert.equal(added[24].duration, 180000);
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
    blocked: options.initialBlocked === true,
    playing: options.playing === true,
    id: options.initialId !== undefined ? options.initialId : 'old',
    position: options.position || 0,
    progress: options.progress === true,
    attempts: 0,
    restricted: false,
    preview: false
  };
  let dead = false;
  let ignoredPlayItemClick = false;
  const queueTracks = options.queue || [
    { id: '125', name: '目标曲', artist: '歌手', duration: 200 },
    { id: '126', name: '下一首', artist: '歌手', duration: 180 }
  ];
  const calls = { playItem: 0, gestures: 0, clicks: 0, pause: 0, queuePlay: 0, switchAct: 0 };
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
        if (options.ignoreFirstPlayItemClick && !ignoredPlayItemClick && state.blocked) {
          ignoredPlayItemClick = true;
          return true;
        }
        state.attempts++;
        if (options.keepOldTrackAfterPlayItem) {
          state.blocked = true;
          state.playing = false;
          return true;
        }
        state.id = expression.match(/"id":"([^"]+)"/)?.[1] || '125';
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
      if (operation === 'act') {
        const actArg = expression.match(/\)\("act",\s*"([^"]+)"\)/)?.[1] || '';
        if (actArg === 'pause') {
          calls.pause++;
          state.playing = false;
          state.blocked = false;
          return true;
        }
        if (actArg === 'play') {
          if (options.actPlayBlockedWhenInactive && !state.activated) {
            state.blocked = true;
            return true;
          }
          state.playing = true;
          state.blocked = false;
          state.progress = true;
          if (state.position < 1) state.position = 1;
          return true;
        }
        if (actArg === 'next' || actArg === 'prev') {
          calls.switchAct++;
          state.id = options.nextTrack || '126';
          state.position = 0;
          state.progress = false;
          if (state.activated || options.alwaysPlay) {
            state.playing = true;
            state.blocked = false;
            state.position = 1;
            state.progress = true;
          } else {
            // 未激活的新文档里只换曲不动：不产生播放尝试，也不解除阻塞。
            state.playing = false;
            state.blocked = false;
          }
        }
        return true;
      }
      if (operation === 'queue') {
        return { total: queueTracks.length, currentIndex: Math.max(0, queueTracks.findIndex(t => t.id === state.id)), list: queueTracks };
      }
      if (operation === 'queue-play') {
        const targetId = expression.match(/\)\("queue-play", "([^"]+)"\)/)?.[1] || '125';
        calls.queuePlay++;
        state.attempts++;
        state.id = targetId;
        state.position = 0;
        state.progress = false;
        if (state.activated || options.alwaysPlay) {
          state.playing = true;
          state.blocked = false;
          state.position = 1;
          state.progress = true;
        } else {
          state.playing = false;
          state.blocked = true;
        }
        return true;
      }
      throw new Error('unexpected page operation: ' + operation);
    },
    async activateOfficialPrompt(expression) {
      if (dead) throw Object.assign(new Error('closed'), { code: 'page-closed' });
      const operation = expression.match(/\)\("([\w-]+)"/)?.[1];
      if (operation === 'act' && /\)\("act",\s*"play"\)/.test(expression)) {
        calls.gestures++;
        if (options.gesturePlayBlocked) return false;
        calls.clicks++;
        state.activated = true;
        state.blocked = false;
        state.playing = true;
        state.progress = true;
        if (state.position < 1) state.position = 1;
        return true;
      }
      if (operation !== 'play-button-click') throw new Error('unexpected gesture operation: ' + operation);
      const targetId = expression.match(/"id":"([^"]+)"/)?.[1] || '125';
      calls.gestures++;
      if (options.clickFail) return { ok: false, code: 'button-obscured' };
      if (options.clickError) throw Object.assign(new Error('click failed'), { code: options.clickError });
      calls.clicks++;
      if (options.afterClickWrongTrack) {
        state.activated = true; state.blocked = false; state.id = 'old';
        state.playing = true; state.position = 1; state.progress = true;
        return { ok: true, clicked: 1, buttonId: targetId, hidden: true };
      }
      if (options.afterClickNoProgress) {
        state.activated = true; state.blocked = false; state.id = targetId;
        state.playing = true; state.position = 0; state.progress = false;
        return { ok: true, clicked: 1, buttonId: targetId, hidden: true };
      }
      if (options.afterClickDead) { dead = true; return { ok: true, clicked: 1, buttonId: targetId, hidden: true }; }
      if (options.afterClickLoginExpired) {
        state.activated = true; state.loggedIn = false;
        return { ok: true, clicked: 1, buttonId: targetId, hidden: true };
      }
      state.activated = true; state.blocked = false; state.id = targetId;
      state.playing = true; state.position = Math.max(1, state.position); state.progress = true;
      return { ok: true, clicked: 1, buttonId: targetId, hidden: true };
    }
  };
  return { session, state, calls };
}

test('网易云首播：常规路径阻塞时只通过页面内手势点击目标按钮一次，空当前曲与已激活路径不误点', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 };
  // 旧当前曲存在、常规路径被 Chrome 拦截：只通过页面内用户手势点击目标按钮一次。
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
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);
  assert.equal(typeof t.session.clickAt, 'undefined');

  // 空当前曲（无旧曲可读）同样只点目标按钮一次。
  t = makeSession({ initialId: '' });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.officialPlayClick, true);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);

  // 默认关闭：保持原有阻塞失败，不调用页面手势点击。
  t = makeSession({ initialId: 'old' });
  result = await createNeteaseWeb(() => t.session, { pollMs: 1, verifyMs: 120 }).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);
  assert.equal(result.officialPlayClick, undefined);

  // 同一页面已激活且正常起播：不额外点击。
  t = makeSession({ activated: true, playing: true, initialId: '125', position: 10, progress: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verified, true);
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);
  assert.equal(result.officialPlayClick, undefined);

  // 目标按钮未通过页面校验：不点击、不假成功；未点击失败只重试一次校验，不重复点击。
  t = makeSession({ clickFail: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(t.calls.gestures, 2);
  assert.equal(t.calls.clicks, 0);
  assert.equal(result.officialPlayClick, false);
  assert.match(result.error, /未能自动点击官网播放按钮/);
  assert.doesNotMatch(result.error, /再回手机重试/);

  // 页面之前已被拦截过：详情页第一次点击若还没被页面处理器接管，不能被当成已响应而提前放弃。
  t = makeSession({ initialId: 'old', initialBlocked: true, ignoreFirstPlayItemClick: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.playing, true);
  assert.equal(result.officialPlayClick, true);
  assert.ok(t.calls.playItem >= 2, 'should retry the target play button when the first click was not handled');
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);
});

test('网易云首播：重启后当前曲停在未激活状态时，手机按播放也会自动激活当前曲', async () => {
  const t = makeSession({ initialId: '999', initialBlocked: true });
  const web = createNeteaseWeb(() => t.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 });
  const initial = await web.status();
  assert.equal(initial.code, 'needs-user-gesture');
  assert.match(initial.error, /自动激活/);
  assert.doesNotMatch(initial.error, /点一次播放/);
  const result = await web.act('toggle');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.playing, true);
  assert.equal(result.verified, true);
  assert.equal(result.id, '999');
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);

  // 新文档尚未激活但官网还没弹出拦截状态（普通暂停）时，按播放也走同一受控路径。
  const fresh = makeSession({ initialId: '999' });
  const web2 = createNeteaseWeb(() => fresh.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 });
  const initial2 = await web2.status();
  assert.equal(initial2.code, null);
  assert.equal(initial2.activated, false);
  const result2 = await web2.act('toggle');
  assert.equal(result2.ok, true, JSON.stringify(result2));
  assert.equal(result2.verified, true);
  assert.equal(result2.officialPlayClick, true);
  assert.equal(result2.clickCount, 1);
  assert.equal(fresh.calls.gestures, 1);
  assert.equal(fresh.calls.clicks, 1);
});

test('网易云伴唱重启声音：原地续播当前曲，不走 playItem 重播', async () => {
  // 未激活页面：暂停后用一次带手势的页面内播放点击续播，进度接着走。
  const t = makeSession({ initialId: '125', playing: true, position: 42, progress: true, activated: false });
  const web = createNeteaseWeb(() => t.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 });
  const before = await web.status();
  assert.equal(before.playing, true);
  assert.equal(before.activated, false);
  assert.equal((await web.act('pause')).ok, true);
  const resumed = await web.resumeInPlace();
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.playing, true);
  assert.equal(resumed.id, '125');
  assert.equal(resumed.verified, true);
  assert.ok(resumed.position >= 43, `应从暂停位置继续而不是回到开头：${resumed.position}`);
  assert.equal(t.calls.playItem, 0, '不得走 playItem 重新播放当前曲');
  assert.equal(t.calls.gestures, 1, '未激活页面应使用一次带用户手势的页面内播放点击');
  assert.equal(t.calls.pause, 1);

  // 已激活页面：直接点官网播放栏控件，不需要手势点击。
  const active = makeSession({ initialId: '999', playing: true, position: 30, progress: true, activated: true });
  const web2 = createNeteaseWeb(() => active.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 });
  assert.equal((await web2.act('pause')).ok, true);
  const resumed2 = await web2.resumeInPlace();
  assert.equal(resumed2.ok, true, JSON.stringify(resumed2));
  assert.equal(resumed2.id, '999');
  assert.ok(resumed2.position >= 31, `已激活页面也应原地续播：${resumed2.position}`);
  assert.equal(active.calls.playItem, 0);
  assert.equal(active.calls.gestures, 0);

  // 手势点击也未能点下控件：如实失败，不回退到 playItem 重播。
  const blocked = makeSession({ initialId: '125', playing: true, position: 20, progress: true, activated: false, gesturePlayBlocked: true });
  const web3 = createNeteaseWeb(() => blocked.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 120 });
  assert.equal((await web3.act('pause')).ok, true);
  const failed = await web3.resumeInPlace();
  assert.equal(failed.ok, false);
  assert.equal(failed.playing, false);
  assert.equal(blocked.calls.playItem, 0);
});

test('网易云首播边界：旧曲未切换、错曲、点击超时/断开/登录过期都不假成功且不重试', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 200 };
  // 常规路径没有切到目标（仍是旧曲）：不点击旧当前曲。
  let t = makeSession({ initialId: 'old', keepOldTrackAfterPlayItem: true });
  let result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(result.id, 'old');
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);
  assert.match(result.error, /还没切到所选歌曲/);
  assert.doesNotMatch(result.error, /再回手机重试/);

  // 点击后实际播成别的曲目：立即暂停并如实失败，不重试。
  t = makeSession({ afterClickWrongTrack: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'first-play-track-mismatch');
  assert.equal(result.playing, false);
  assert.equal(result.status, 409);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);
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
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 0);

  // 点击时浏览器通道已断开：明确 503，不假成功。
  t = makeSession({ clickError: 'browser-disconnected' });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'browser-disconnected');
  assert.equal(result.status, 503);
  assert.equal(result.officialPlayClick, false);
  assert.equal(result.clickCount, 0);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 0);

  // 点击后窗口断开：明确失败，不重试。
  t = makeSession({ afterClickDead: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.playing, false);
  assert.equal(result.code, 'player-not-running');
  assert.equal(result.status, 503);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);

  // 点击后登录过期：如实返回 login-required。
  t = makeSession({ afterClickLoginExpired: true });
  result = await createNeteaseWeb(() => t.session, opts).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.playing, false);
  assert.equal(result.code, 'login-required');
  assert.equal(result.status, 409);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);

  // 点击后未确认持续推进：不报成功。
  t = makeSession({ afterClickNoProgress: true });
  result = await createNeteaseWeb(() => t.session, { allowFirstPlayClick: true, pollMs: 1, verifyMs: 160 }).playItem('song', '125');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'playback-not-verified');
  assert.equal(result.status, 409);
  assert.equal(result.playing, false);
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);
});

test('网易云首播：手机点播放队列里的歌被拦截后，只对目标曲的官方播放按钮受控点击一次', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 };
  // 队列点播在未激活文档里被拦截：走目标曲详情页的官方“播放”按钮受控激活。
  let t = makeSession({ initialId: 'old' });
  let result = await createNeteaseWeb(() => t.session, opts).queuePlay(0);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.playing, true);
  assert.equal(result.verified, true);
  assert.equal(result.id, '125');
  assert.equal(result.title, '目标曲');
  assert.equal(result.officialPlayClick, true);
  assert.equal(result.clickCount, 1);
  assert.equal(t.calls.queuePlay, 1);
  assert.equal(t.calls.gestures, 1);
  assert.equal(t.calls.clicks, 1);

  // 关闭受控点击时如实失败，不点击也不假成功。
  t = makeSession({ initialId: 'old' });
  result = await createNeteaseWeb(() => t.session, { pollMs: 1, verifyMs: 120 }).queuePlay(0);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.match(result.error, /点一次播放/);
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);

  // 已激活文档里队列点播正常起播：不额外点击。
  t = makeSession({ initialId: 'old', activated: true });
  result = await createNeteaseWeb(() => t.session, opts).queuePlay(0);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verified, true);
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);
});

test('网易云首播：未激活窗口点上一首/下一首时，实际切到的目标曲自动受控激活', async () => {
  const opts = { allowFirstPlayClick: true, pollMs: 1, verifyMs: 220 };
  for (const action of ['next', 'prev']) {
    const t = makeSession({ initialId: 'old' });
    const result = await createNeteaseWeb(() => t.session, opts).act(action);
    assert.equal(result.ok, true, action + ' ' + JSON.stringify(result));
    assert.equal(result.playing, true, action);
    assert.equal(result.verified, true, action);
    assert.equal(result.id, '126', action);
    assert.equal(result.officialPlayClick, true, action);
    assert.equal(result.clickCount, 1, action);
    assert.equal(t.calls.switchAct, 1, action);
    assert.equal(t.calls.gestures, 1, action);
    assert.equal(t.calls.clicks, 1, action);
  }

  // 已激活且切歌正常：不额外点击。
  let t = makeSession({ initialId: 'old', activated: true });
  let result = await createNeteaseWeb(() => t.session, opts).act('next');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verified, true);
  assert.equal(result.id, '126');
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);

  // 关闭受控点击时如实失败，不点击。
  t = makeSession({ initialId: 'old' });
  result = await createNeteaseWeb(() => t.session, { pollMs: 1, verifyMs: 120 }).act('next');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'playback-not-verified');
  assert.equal(t.calls.gestures, 0);
  assert.equal(t.calls.clicks, 0);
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
  const origActivate = fake.session.activateOfficialPrompt;
  fake.session.activateOfficialPrompt = async (expression, evalOptions) => {
    const result = await origActivate(expression, evalOptions);
    if (result && result.ok === true) events.push('click');
    return result;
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
    assert.equal(h.fake.calls.gestures, 0);
    assert.equal(h.events.includes('playTrack'), false);

    h.events.length = 0;
    h.setPauseResult({ ok: true, wasPlaying: true });
    h.setSilentResult({ ok: false });
    res = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', kind: 'song', id: '125' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'other-source-audible');
    assert.equal(h.fake.calls.gestures, 0);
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
    assert.equal(h.fake.calls.gestures, 1);
    assert.equal(h.fake.calls.clicks, 1);
    const pauseIndex = h.events.indexOf('qqPause');
    const silentIndex = h.events.indexOf('waitSilent:qq');
    const trackIndex = h.events.indexOf('playTrack');
    const clickIndex = h.events.indexOf('click');
    assert.ok(pauseIndex >= 0 && silentIndex > pauseIndex && trackIndex > silentIndex && clickIndex > trackIndex, JSON.stringify(h.events));
  } finally {
    await h.close();
  }
});
