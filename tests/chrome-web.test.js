'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { chromeProfiles } = require('../server/chrome-players');
const { createNeteaseWeb } = require('../server/platform/netease-web');
const { pageSnapshot, pageExtra, pageStartupAudioHold } = require('../server/platform/qq-web');

test('双 Chrome 在 Windows 和 macOS 始终使用独立的项目配置', () => {
  assert.deepEqual(chromeProfiles({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Local' } }), {
    netease: 'C:\\Local\\lan-music-remote\\chrome-netease',
    qq: 'C:\\Local\\lan-music-remote\\chrome-qq'
  });
  assert.deepEqual(chromeProfiles({ platform: 'darwin', home: '/Users/music' }), {
    netease: '/Users/music/Library/Application Support/lan-music-remote/chrome-netease',
    qq: '/Users/music/Library/Application Support/lan-music-remote/chrome-qq'
  });
});

test('网易云播放状态可从官网的暂停控件和时钟读回', async () => {
  const pause = { classList: { contains: name => name === 'pas' }, dataset: { action: 'pause' } };
  const song = { textContent: '曲目', getAttribute: () => '/song?id=125' };
  const bar = {
    querySelector: selector => ({
      '[data-action="pause"]': pause, '.words a[href*="/song?id="]': song, '.time': { textContent: '00:37 / 03:21' }
    })[selector]
  };
  const document = {
    querySelector: selector => ({
      '.m-playbar': bar, '.m-tophead': { querySelector: () => ({}) }
    })[selector],
    querySelectorAll: () => [],
    hasFocus: () => false
  };
  const session = {
    isAlive: () => true,
    evaluate: expression => vm.runInNewContext(expression, {
      document, window: {}, location: { origin: 'https://music.163.com' },
      HTMLMediaElement: class {}, navigator: { userActivation: { hasBeenActive: true } }
    })
  };
  const state = await createNeteaseWeb(() => session).status();
  assert.equal(state.known, true);
  assert.equal(state.playing, true);
  assert.equal(state.position, 37);
  assert.equal(state.duration, 201);
});

test('网易云在登录标识加载完成后读取歌单，未知状态不会被误报为未登录', async () => {
  let reads = 0;
  const session = {
    isAlive: () => true,
    evaluate: expression => {
      if (expression.endsWith('("status", undefined)')) return { known: true, loggedIn: ++reads > 1 ? true : null };
      if (expression.endsWith('("mine", undefined)')) return { created: [{ id: '1', name: '歌单' }], subscribed: [] };
      throw new Error('unexpected page operation');
    }
  };
  const result = await createNeteaseWeb(() => session, { pollMs: 1, verifyMs: 100 }).mine();
  assert.equal(result.ok, true);
  assert.equal(result.created.length, 1);
});

test('网易云在没有页面激活时仍检验官网播放，明确区分播放成功和真实自动播放拒绝', async () => {
  for (const blocked of [false, true]) {
    let started = false;
    let position = 0;
    const session = {
      isAlive: () => true,
      info: () => ({ autoplayBlocks: 0 }),
      evaluate: expression => {
        const operation = expression.match(/\)\("([\w-]+)", /)?.[1];
        if (operation === 'status') return {
          known: true, loggedIn: true, activated: false, id: started ? '125' : '',
          playing: started && !blocked, position: started && !blocked ? ++position : 0,
          autoplayBlocks: started && blocked ? 1 : 0
        };
        if (operation === 'browse') return true;
        if (operation === 'play-item') { started = true; return true; }
        throw new Error('unexpected page operation');
      }
    };
    const result = await createNeteaseWeb(() => session, { pollMs: 1, verifyMs: 70 }).playItem('song', '125');
    assert.equal(started, true);
    assert.equal(result.ok, !blocked);
    if (blocked) assert.equal(result.code, 'needs-user-gesture');
    else assert.equal(result.verified, true);
  }
});

test('网易云自动播放被 Chrome 拒绝后，不把界面暂停图标误报成正在播放', async () => {
  const pause = { classList: { contains: name => name === 'pas' }, dataset: { action: 'pause' } };
  const bar = {
    querySelector: selector => ({
      '[data-action="pause"]': pause,
      '.time': { textContent: '00:00 / 00:00' }
    })[selector] || null
  };
  const document = {
    querySelector: selector => ({
      '.m-playbar': bar,
      '.m-tophead': { querySelector: () => ({}) }
    })[selector] || null,
    querySelectorAll: () => [],
    hasFocus: () => false
  };
  const session = {
    isAlive: () => true,
    info: () => ({ autoplayBlocks: 0 }),
    evaluate: expression => vm.runInNewContext(expression, {
      document, window: { __lmrAutoplay: { blocked: 2, attempted: 3 } },
      location: { origin: 'https://music.163.com' },
      HTMLMediaElement: class {}, navigator: { userActivation: { hasBeenActive: false } }
    })
  };
  const state = await createNeteaseWeb(() => session).status();
  assert.equal(state.playing, false);
  assert.equal(state.playIntent, true);
  assert.equal(state.playbackBlocked, true);
  assert.equal(state.code, 'needs-user-gesture');
  assert.equal(state.firstPlayRequired, true);
  assert.equal(state.status, 'Blocked');
});

test('网易云详情页播放按钮未响应时会重试，重试后如实返回 Chrome 自动播放拦截和目标曲目', async () => {
  let clicks = 0;
  let selectedId = 'old';
  let attempts = 0;
  let blocked = 0;
  const session = {
    isAlive: () => true,
    info: () => ({ autoplayBlocks: 0 }),
    evaluate: expression => {
      const operation = expression.match(/\)\("([\w-]+)", /)?.[1];
      if (operation === 'status') return {
        known: true, loggedIn: true, activated: false, id: selectedId,
        title: selectedId === '125' ? '目标曲' : '旧曲', playing: false, playIntent: false,
        playbackBlocked: blocked > 0, autoplayBlocked: false,
        autoplayBlocks: blocked, autoplayAttempts: attempts,
        position: 0, duration: 0, volume: 0.5, playMode: 0
      };
      if (operation === 'browse') return true;
      if (operation === 'play-item') {
        clicks++;
        if (clicks >= 2) {
          selectedId = '125';
          attempts += 3;
          blocked += 2;
        }
        return true;
      }
      throw new Error('unexpected page operation: ' + operation);
    }
  };
  const result = await createNeteaseWeb(() => session, { pollMs: 1, verifyMs: 70 }).playItem('song', '125');
  assert.equal(clicks, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'needs-user-gesture');
  assert.equal(result.id, '125');
  assert.equal(result.title, '目标曲');
  assert.equal(result.playing, false);
});

test('网易云音量调节会按官网实际读回校准，避免点击坐标偏差导致音量不准', async () => {
  let actual = 0.08;
  const coords = [];
  const session = {
    isAlive: () => true,
    evaluate: async expression => {
      const operation = expression.match(/\)\("([\w-]+)", /)?.[1];
      if (operation === 'status') return {
        known: true, loggedIn: true, activated: false, id: '125', title: '曲目',
        playing: false, playingIntent: false, playbackBlocked: false, autoplayBlocked: false,
        autoplayBlocks: 0, autoplayAttempts: 0, position: 0, duration: 0, volume: actual,
        playMode: 0, activated: false
      };
      if (operation === 'volume') {
        const matched = expression.match(/\)\("volume", (-?[\d.]+)\)/);
        assert.ok(matched);
        const coord = Number(matched[1]);
        coords.push(coord);
        actual = Math.max(0, Math.min(1, 1.137 * coord - 0.102));
        return true;
      }
      throw new Error('unexpected page operation: ' + operation);
    }
  };
  const web = createNeteaseWeb(() => session, { pollMs: 1 });
  const up = await web.act('volumeUp');
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.ok(Math.abs(up.volume - 0.18) <= 0.02, String(up.volume));
  assert.ok(coords.length >= 2);
  const down = await web.act('volumeDown');
  assert.equal(down.ok, true, JSON.stringify(down));
  assert.ok(Math.abs(down.volume - 0.08) <= 0.02, String(down.volume));
});

test('QQ 官网音量条读写使用页面实际控件，不再固定读成未知', () => {
  const volumeFill = { style: { width: '50%' } };
  const events = [];
  const bar = {
    getBoundingClientRect: () => ({ left: 100, top: 10, width: 100, height: 2 }),
    dispatchEvent: event => { events.push({ type: event.type, clientX: event.clientX, clientY: event.clientY }); }
  };
  const document = {
    readyState: 'complete',
    body: { innerText: '', textContent: '' },
    hasFocus: () => false,
    querySelector: selector => {
      if (selector === '.player_voice .player_progress__inner .player_progress__play') return volumeFill;
      if (selector === '.player_voice .player_progress__inner') return bar;
      return null;
    },
    querySelectorAll: () => []
  };
  const context = {
    document,
    location: { href: 'https://y.qq.com/n/ryqq_v2/player' },
    performance: { now: () => 10000 },
    navigator: { userActivation: { hasBeenActive: false } },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    URL
  };
  const snap = vm.runInNewContext('(' + pageSnapshot.toString() + ')(false)', context);
  assert.equal(snap.volume, 0.5);
  const result = vm.runInNewContext('(' + pageExtra.toString() + ')("volumeUp", 0.7)', context);
  assert.equal(result.ok, true);
  assert.deepEqual(events.map(event => event.type), ['mousedown', 'mouseup', 'click']);
  assert.ok(Math.abs(events[0].clientX - 170) < 0.001);
});

test('QQ 官网音量写入优先直调官方控件处理器，不派发会冒泡到 document 的点击事件', () => {
  const calls = [];
  const bar = {
    __reactProps$fixture: {
      onClick: (event) => { calls.push(event.clientX); }
    },
    getBoundingClientRect: () => ({ left: 100, top: 10, width: 100, height: 2 }),
    dispatchEvent: () => { throw new Error('不应派发 DOM 点击事件'); }
  };
  const document = {
    querySelector: selector => selector === '.player_voice .player_progress__inner' ? bar : null,
    querySelectorAll: () => []
  };
  const context = {
    document,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  };
  const result = vm.runInNewContext('(' + pageExtra.toString() + ')("volume", 0.33)', context);
  assert.equal(result.ok, true);
  assert.equal(result.method, 'react-props');
  assert.deepEqual(calls, [133]);
});

test('QQ 官网首播提示可见且无控件处理器时，音量写入不通过冒泡点击触发播放', () => {
  const events = [];
  const dialog = {
    getClientRects: () => [{}],
    innerText: '由于您的浏览器设置，音乐无法自动播放，请手动点击播放。'
  };
  const bar = {
    getBoundingClientRect: () => ({ left: 100, top: 10, width: 100, height: 2 }),
    dispatchEvent: event => { events.push(event.type); }
  };
  const document = {
    querySelector: selector => selector === '.player_voice .player_progress__inner' ? bar : null,
    querySelectorAll: () => [dialog]
  };
  const context = {
    document,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  };
  const result = vm.runInNewContext('(' + pageExtra.toString() + ') ("volumeUp", 0.6)', context);
  assert.equal(result.ok, false);
  assert.deepEqual(events, [], '不得派发会冒泡到 document 的点击事件');
});

test('Chrome 专用窗口按来源显式开启官方首播点击通道，默认关闭且登录入口不启用', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openChromePlayer } = require('../server/chrome-players');
  const serviceSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'chrome-service.js'), 'utf8');
  const loginSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'chrome-login.js'), 'utf8');
  assert.match(serviceSource, /createNeteaseWeb\(\(\) => sessions\.netease, \{ allowFirstPlayClick: true \}\)/);
  assert.match(serviceSource, /allowOfficialPromptClick:\s*true/);
  assert.match(serviceSource, /officialPromptClick:\s*true/);
  assert.match(serviceSource, /allowInputClick:\s*true/);
  assert.match(serviceSource, /nonActivating:\s*chromeProfileExists\(src,\s*\{\s*platform:\s*osPlatform\s*\}\)/);
  assert.equal(/allowInputClick|allowFirstPlayClick/.test(loginSource), false, '登录入口不开启首播点击');
  if (!['win32', 'darwin'].includes(process.platform)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-chrome-player-'));
  const env = process.platform === 'win32'
    ? { ...process.env, LOCALAPPDATA: tmp }
    : { ...process.env, HOME: tmp };
  let captured = null;
  const expressions = [];
  const session = {
    isAlive: () => true,
    async navigate() { return { ok: true }; },
    async evaluate(expression) {
      expressions.push(String(expression));
      if (String(expression).includes('/* op:startup-audio-hold */')) {
        return { __wrongPage: true, originOk: true, pathOk: false, pageReady: true, active: false, paused: false, method: '' };
      }
      return true;
    },
    async close() { return { ok: true }; },
    info() { return { targetId: 'fake', pid: 0 }; }
  };
  const open = (source, extra = {}) => openChromePlayer(source, {
    platform: process.platform,
    env,
    exists: p => /chrome\.exe$|Google Chrome$/i.test(p),
    createSession: async cfg => { captured = cfg; return session; },
    ...extra
  });
  try {
    await open('qq', { allowInputClick: true });
    assert.equal(captured.allowInputClick, true);
    assert.equal(captured.nonActivating, false);
    captured = null;
    await open('qq', { nonActivating: true });
    assert.equal(captured.nonActivating, true);
    captured = null;
    await open('qq');
    assert.equal(captured.allowInputClick, false);
    assert.equal(captured.nonActivating, false);
    captured = null;
    const qqGuardCalls = expressions.filter((expr) => expr.includes('/* op:startup-audio-hold */')).length;
    assert.ok(qqGuardCalls > 0, 'QQ 专用窗口打开时执行启动音频压住检查');
    expressions.length = 0;
    await open('netease', { allowInputClick: true });
    assert.equal(captured.allowInputClick, true, '网易云专用窗口只在调用方显式开启时允许定向输入');
    assert.equal(expressions.some((expr) => expr.includes('/* op:startup-audio-hold */')), false, '网易云窗口不执行 QQ 启动压住检查');
    captured = null;
    await open('netease');
    assert.equal(captured.allowInputClick, false, '默认不开启网易云输入点击');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});


test('Chrome QQ 启动先通过官网暂停控件压住自动续播，不调用浏览器输入或置前', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openChromePlayer } = require('../server/chrome-players');
  const playerSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'chrome-players.js'), 'utf8');
  assert.match(playerSource, /source === 'qq'/);
  assert.equal(/Input\.|clickAt|Page\.bringToFront|Target\.activateTarget|userGesture:\s*true|autoplay-policy|--no-sandbox/.test(playerSource), false, '启动压住只走官网页面暂停，不用浏览器输入或放行开关');
  // 页面函数本身：按钮显示“暂停”时点击官网暂停控件一次，随后不再重复点击。
  const buttonState = { active: true, clicks: 0 };
  const button = {
    get innerText() { return buttonState.active ? '暂停' : '播放'; },
    get textContent() { return buttonState.active ? '暂停' : '播放'; },
    classList: { contains: (name) => name === 'btn_big_play--pause' && buttonState.active },
    click() { buttonState.clicks++; buttonState.active = false; }
  };
  let promptShown = false;
  const dialog = { get innerText() { return promptShown ? 'QQ音乐提醒您 由于您的浏览器设置，音乐无法自动播放，请手动点击播放。 开始播放' : ''; } };
  const document = {
    readyState: 'complete', title: 'QQ音乐',
    querySelectorAll: (selector) => selector === '.yqq-dialog-wrap,[role="dialog"]' && promptShown ? [dialog] : [],
    querySelector: (selector) => selector === '.btn_big_play' ? button : null
  };
  const first = vm.runInNewContext('(' + pageStartupAudioHold.toString() + ')()', { document });
  assert.equal(first.paused, true);
  assert.equal(first.method, 'control');
  assert.equal(first.promptVisible, false);
  promptShown = true;
  assert.equal(buttonState.clicks, 1);
  const second = vm.runInNewContext('(' + pageStartupAudioHold.toString() + ')()', { document });
  assert.equal(second.paused, false);
  assert.equal(buttonState.clicks, 1, '压回暂停后不重复点击');
  // 页面使用标准媒体元素时只暂停媒体，不点击控件。
  let mediaPaused = 0;
  const mediaDocument = {
    readyState: 'complete', title: 'QQ音乐',
    querySelectorAll: (selector) => selector === 'audio,video' ? [{ paused: false, ended: false, pause() { mediaPaused++; } }] : [],
    querySelector: () => { throw new Error('有媒体元素时不应点击按钮'); }
  };
  const mediaResult = vm.runInNewContext('(' + pageStartupAudioHold.toString() + ')()', { document: mediaDocument });
  assert.equal(mediaResult.paused, true);
  assert.equal(mediaResult.method, 'media');
  assert.equal(mediaPaused, 1);

  if (!['win32', 'darwin'].includes(process.platform)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-chrome-guard-'));
  const env = process.platform === 'win32'
    ? { ...process.env, LOCALAPPDATA: tmp }
    : { ...process.env, HOME: tmp };
  const seen = [];
  let clickAtCalls = 0;
  let guardPaused = false;
  let guardPrompt = false;
  const dom = {
    readyState: 'complete', title: 'QQ音乐',
    querySelectorAll: (selector) => selector === '.yqq-dialog-wrap,[role="dialog"]' && guardPrompt
      ? [{ innerText: '由于您的浏览器设置，音乐无法自动播放，请手动点击播放。' }] : [],
    querySelector: (selector) => selector === '.btn_big_play' ? {
      innerText: guardPaused ? '播放' : '暂停',
      textContent: guardPaused ? '播放' : '暂停',
      classList: { contains: (name) => name === 'btn_big_play--pause' && !guardPaused },
      click() { guardPaused = true; guardPrompt = true; seen.push('dom-pause-click'); }
    } : null
  };
  const session = {
    isAlive: () => true,
    async navigate() { return { ok: true }; },
    async evaluate(expression) {
      const text = String(expression);
      seen.push(text);
      if (text.includes('/* op:startup-audio-hold */')) {
        return vm.runInNewContext(text, {
          document: dom,
          location: { origin: 'https://y.qq.com', pathname: '/n/ryqq_v2/player' }
        });
      }
      return true;
    },
    async clickAt() { clickAtCalls++; throw new Error('启动压住不得使用浏览器输入点击'); },
    async close() { return { ok: true }; },
    info() { return { targetId: 'fake', pid: 0 }; }
  };
  try {
    const opened = await openChromePlayer('qq', {
      platform: process.platform, env,
      exists: p => /chrome\.exe$|Google Chrome$/i.test(p),
      createSession: async () => session
    });
    assert.equal(opened, session);
    assert.equal(guardPaused, true, '启动阶段检测到官网开始续播后压回暂停');
    assert.equal(seen.filter((item) => item === 'dom-pause-click').length, 1);
    assert.equal(clickAtCalls, 0);
    assert.ok(seen.some((item) => item.includes('/* op:startup-audio-hold */')));
    assert.ok(!seen.some((item) => /Input\.|Page\.bringToFront|Target\.activateTarget|userGesture:\s*true/.test(item)));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});


test('Chrome 已有专用配置后正常启动与重开复用现有非激活窗口路径，首次登录与重新登录保持普通打开', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { chromeProfileExists, openChromePlayer } = require('../server/chrome-players');
  const root = path.resolve(__dirname, '..');
  const cdpSource = fs.readFileSync(path.join(root, 'server', 'platform', 'qq-web-cdp.js'), 'utf8');
  const serviceSource = fs.readFileSync(path.join(root, 'server', 'chrome-service.js'), 'utf8');
  const loginSource = fs.readFileSync(path.join(root, 'server', 'chrome-login.js'), 'utf8');
  assert.match(cdpSource, /--no-startup-window/);
  assert.match(cdpSource, /background: true/);
  assert.match(cdpSource, /\(platform === 'win32' \|\| platform === 'darwin'\) && options\.nonActivating === true/);
  assert.equal(/Page\.bringToFront|Target\.activateTarget|window\.focus\(/.test(cdpSource + serviceSource), false);
  assert.match(serviceSource, /nonActivating:\s*chromeProfileExists\(src,\s*\{\s*platform:\s*osPlatform\s*\}\)/);
  assert.match(loginSource, /openChromePlayer\(source\)/);
  assert.equal(/nonActivating/.test(loginSource), false, '登录入口保持普通可见打开，便于首次扫码');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-chrome-profile-'));
  const env = process.platform === 'win32'
    ? { ...process.env, LOCALAPPDATA: tmp }
    : { ...process.env, HOME: tmp };
  try {
    assert.equal(chromeProfileExists('qq', { platform: process.platform, env }), false);
    assert.equal(fs.existsSync(path.join(tmp, 'lan-music-remote')), false, '只读检查不创建配置目录');
    const profileRoot = process.platform === 'win32'
      ? path.join(tmp, 'lan-music-remote')
      : path.join(tmp, 'Library', 'Application Support', 'lan-music-remote');
    const qqDir = path.join(profileRoot, 'chrome-qq');
    fs.mkdirSync(qqDir, { recursive: true });
    assert.equal(chromeProfileExists('qq', { platform: process.platform, env }), true);
    assert.equal(chromeProfileExists('netease', { platform: process.platform, env }), false);
    assert.equal(chromeProfileExists('missing', { platform: process.platform, env }), false);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});


test('Chrome QQ 打开前在页面内观察官网暂停控件，就绪后立即移除，网易云不安装启动观察器', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openChromePlayer } = require('../server/chrome-players');
  const cdpSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'platform', 'qq-web-cdp.js'), 'utf8');
  const playerSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'chrome-players.js'), 'utf8');
  assert.match(cdpSource, /async function holdStartupMedia\(\)/);
  assert.match(cdpSource, /async function releaseStartupMedia\(handle\)/);
  assert.match(cdpSource, /Page\.addScriptToEvaluateOnNewDocument/);
  assert.match(cdpSource, /Page\.removeScriptToEvaluateOnNewDocument/);
  assert.match(cdpSource, /new MutationObserver/);
  assert.match(cdpSource, /btn\.classList\.contains\('btn_big_play--pause'\)/);
  assert.match(cdpSource, /btn\.click\(\)/);
  assert.match(playerSource, /if \(source === 'qq' && typeof session\.holdStartupMedia === 'function'\)/);
  assert.match(playerSource, /finally \{[\s\S]*releaseStartupMedia\(mediaHold\)/);
  if (!['win32', 'darwin'].includes(process.platform)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-chrome-media-hold-'));
  const env = process.platform === 'win32'
    ? { ...process.env, LOCALAPPDATA: tmp }
    : { ...process.env, HOME: tmp };
  try {
    for (const source of ['qq', 'netease']) {
      const calls = [];
      const session = {
        isAlive: () => true,
        async holdStartupMedia() { calls.push('hold'); return { identifier: 'hold-1' }; },
        async releaseStartupMedia(handle) { calls.push('release:' + handle.identifier); return { ok: true }; },
        async navigate() { calls.push('navigate'); return { ok: true }; },
        async evaluate(expression) {
          if (String(expression).includes('/* op:startup-audio-hold */')) {
            return { __wrongPage: true, originOk: false, pathOk: false, pageReady: true, active: false, paused: false, method: '' };
          }
          return true;
        },
        async close() { calls.push('close'); return { ok: true }; },
        info() { return { targetId: 'fake', pid: 0 }; }
      };
      const opened = await openChromePlayer(source, {
        platform: process.platform,
        env,
        exists: p => /chrome\.exe$|Google Chrome$/i.test(p),
        createSession: async () => session
      });
      assert.equal(opened, session);
      if (source === 'qq') {
        assert.deepEqual(calls.slice(0, 3), ['hold', 'navigate', 'release:hold-1']);
        assert.equal(calls.includes('close'), false);
      } else {
        assert.deepEqual(calls, ['navigate'], '网易云不安装也不释放 QQ 启动媒体观察器');
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('Chrome 专用窗口启动偶发失败会重试一次；仍失败时如实提示启动超时或配置占用', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openChromePlayer } = require('../server/chrome-players');
  if (!['win32', 'darwin'].includes(process.platform)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-chrome-retry-'));
  const env = process.platform === 'win32'
    ? { ...process.env, LOCALAPPDATA: tmp }
    : { ...process.env, HOME: tmp };
  const missing = () => Object.assign(new Error('专用浏览器启动失败（专用配置可能已被占用，或启动超时）'), { code: 'browser-start-failed' });
  const session = {
    isAlive: () => true,
    async navigate() { return { ok: true }; },
    async evaluate(expression) {
      if (String(expression).includes('/* op:startup-audio-hold */')) {
        return { __wrongPage: true, originOk: true, pathOk: false, pageReady: true, active: false, paused: false, method: '' };
      }
      return true;
    },
    async close() { return { ok: true }; },
    info() { return { targetId: 'fake', pid: 0 }; }
  };
  try {
    let attempts = 0;
    const opened = await openChromePlayer('qq', {
      platform: process.platform, env,
      exists: p => /chrome\.exe$|Google Chrome$/i.test(p),
      retryDelayMs: 1,
      createSession: async () => {
        attempts++;
        if (attempts === 1) throw missing();
        return session;
      }
    });
    assert.equal(opened, session);
    assert.equal(attempts, 2, '首次启动失败后应重试一次');

    let failedAttempts = 0;
    await assert.rejects(openChromePlayer('qq', {
      platform: process.platform, env,
      exists: p => /chrome\.exe$|Google Chrome$/i.test(p),
      retryDelayMs: 1,
      createSession: async () => {
        failedAttempts++;
        throw missing();
      }
    }), error => error && error.code === 'browser-start-failed' && /启动超时/.test(error.message));
    assert.equal(failedAttempts, 2);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
