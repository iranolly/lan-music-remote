'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createServer } = require('../server/index');
const {
  createFakeQQWebAdapter,
  createFakePlatform,
  createMockQQFetchJson
} = require('./qq-web-fakes');

const WARPATH = '002cZQWJ4cEjkr';
const SHANGSHANGQIAN = '004WLnRG0YP1dW';
const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findEdgeBinary() {
  for (const p of EDGE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function apiRequest({ port, method = 'GET', pathName, token, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method,
        headers: {
          ...(token ? { 'x-token': token } : {}),
          ...(payload !== null
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {})
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(e.message || 'CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const fn of handlers) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    const arr = this.listeners.get(method) || [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function launchEdgeCdp(url) {
  const edgeBin = findEdgeBinary();
  if (!edgeBin) return null;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qqweb-edge-e2e-'));
  const proc = spawn(
    edgeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for Edge DevTools port')), 10000);
    proc.stderr.on('data', (chunk) => {
      const m = chunk.toString().match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Edge exited early with code ${code}`));
    });
  });

  const cdp = new CdpSession(browserWsUrl);
  await cdp.connect();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const consoleErrors = [];
  const pageErrors = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p && p.type === 'error') consoleErrors.push(JSON.stringify(p.args || p));
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(JSON.stringify(p.exceptionDetails || p));
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const setViewport = async (width, height, mobile = false) => {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile: Boolean(mobile) },
      sessionId
    );
  };
  await setViewport(390, 844, true);

  const loadPromise = new Promise((resolve) => {
    const list = cdp.listeners.get('Page.loadEventFired') || [];
    list.push(() => resolve());
    cdp.listeners.set('Page.loadEventFired', list);
  });
  await cdp.send('Page.navigate', { url }, sessionId);
  await loadPromise;

  const evalJs = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res && res.exceptionDetails) {
      throw new Error(`Page eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res && res.result ? res.result.value : undefined;
  };

  const waitFor = async (predicateExpr, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await evalJs(`Boolean((() => { return ${predicateExpr}; })())`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for condition: ${predicateExpr}`);
  };

  const close = async () => {
    cdp.close();
    if (!proc.killed) proc.kill();
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  return { evalJs, waitFor, setViewport, consoleErrors, pageErrors, close };
}

test('无头 Edge 手机宽度 E2E：QQ 网页选曲播放、暂停恢复、切歌、错误提示与网易云互斥回归', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-ui-e2e-'));
  const adapter = createFakeQQWebAdapter({ autoAdvance: true });
  const fake = createFakePlatform({ nePlaying: true });
  const upstream = createMockQQFetchJson();
  const appServer = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '246810',
    platform: fake.platform,
    fetchJson: upstream.fetchJson,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-web-profile' },
    qqWebAdapter: adapter,
    webStateTtlMs: 200
  });

  let browser = null;
  try {
    const { port } = await appServer.start();
    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);

    // 配对并打开默认网易云 Tab，确认旧路径状态正常。
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === 'Netease Track'");
    assert.equal(await browser.evalJs("document.getElementById('badge').textContent"), '播放中');
    const token = await browser.evalJs("localStorage.getItem('token')");
    assert.match(token, /^[a-f0-9]{32}$/);
    const api = (pathName, opt = {}) => apiRequest({
      port,
      pathName,
      method: opt.method || 'GET',
      token,
      body: opt.body === undefined ? null : opt.body
    });

    // 切到 QQ 浏览：不换播放目标，播放坞仍是正在响的网易云、控制可用。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track'");
    const idleUi = await browser.evalJs(`(() => ({
      tab: document.querySelector('.tab.on')?.dataset.platform,
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      source: document.getElementById('soundSource').dataset.source,
      seekDisabled: document.getElementById('seek').disabled,
      transportDisabled: document.getElementById('toggle').disabled || document.getElementById('next').disabled,
      mediaCount: document.querySelectorAll('audio, video').length
    }))()`);
    assert.equal(idleUi.tab, 'qq');
    assert.equal(idleUi.song, 'Netease Track');
    assert.equal(idleUi.badge, '播放中');
    assert.equal(idleUi.source, 'ne');
    assert.equal(idleUi.seekDisabled, false);
    assert.equal(idleUi.transportDisabled, false);
    assert.equal(idleUi.mediaCount, 0);

    // 搜索并打开 QQ 公开歌单：曲目按钮可用；缺失官方 MID 的曲目明确禁用。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    assert.match(await browser.evalJs("document.getElementById('results').textContent"), /电子派对/);
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 3");
    const detailUi = await browser.evalJs(`(() => ({
      playAllExists: Boolean(document.querySelector('#detail .playall')),
      addCount: document.querySelectorAll('#detail .songlist li .queue-add').length,
      addDisabled: [...document.querySelectorAll('#detail .songlist li .queue-add')].map((b) => b.disabled),
      status: document.getElementById('playStatus').textContent,
      trackDisabled: [...document.querySelectorAll('#detail .track-btn')].map((b) => b.disabled),
      thirdLabel: document.querySelector('#detail .track-btn[data-index="2"]').getAttribute('aria-label'),
      thirdText: document.querySelector('#detail .songlist li[data-index="2"]').textContent
    }))()`);
    assert.equal(detailUi.playAllExists, false, '歌单上方不应再有播放整张按钮');
    assert.equal(detailUi.addCount, 3);
    assert.deepEqual(detailUi.addDisabled, [false, false, true]);
    assert.equal(detailUi.status, '', 'QQ 歌单初始不应显示多余文字提示');
    assert.deepEqual(detailUi.trackDisabled, [false, false, true]);
    assert.match(detailUi.thirdLabel, /缺少官方歌曲标识/);
    assert.match(detailUi.thirdText, /缺少官方歌曲标识/);

    // 快捷连点：同一首歌只发起一次选择，最终播放成功；同时先暂停网易云。
    await browser.evalJs(`(() => {
      const b = document.querySelector('#detail .track-btn[data-index="0"]');
      b.click();
      b.click();
    })()`);
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中'");
    assert.equal(adapter.calls.filter((c) => c.method === 'select' && c.mid === WARPATH).length, 1);
    let state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.qq.mid, WARPATH);
    assert.equal(state.json.ne.playing, false);
    const playingUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      artist: document.getElementById('artist').textContent,
      badge: document.getElementById('badge').textContent,
      toggle: document.getElementById('toggle').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      seekDisabled: document.getElementById('seek').disabled,
      modeDisabled: document.getElementById('mode').disabled,
      dur: document.getElementById('dur').textContent,
      playStatus: document.getElementById('playStatus').textContent,
      mediaCount: document.querySelectorAll('audio, video').length
    }))()`);
    assert.equal(playingUi.song, 'Warpath');
    assert.match(playingUi.artist, /MIKS/);
    assert.equal(playingUi.badge, '播放中');
    assert.equal(playingUi.toggle, '⏸');
    assert.equal(playingUi.toggleDisabled, false);
    assert.equal(playingUi.seekDisabled, false);
    assert.equal(playingUi.modeDisabled, false);
    assert.equal(playingUi.dur, '2:30');
    assert.match(playingUi.playStatus, /已在电脑 QQ 开始播放/);
    assert.equal(playingUi.mediaCount, 0);

    // 暂停 / 恢复，均读回真实状态；不要出现两个音源同时播放。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停' && document.getElementById('toggle').textContent === '▶'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, false);
    assert.equal(state.json.ne.playing, false);
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('toggle').textContent === '⏸'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);

    // 下一首 / 上一首按官网控件切换并继续播放。
    await browser.evalJs("document.getElementById('next').click()");
    await browser.waitFor("document.getElementById('song').textContent === '上上签' && document.getElementById('badge').textContent === '播放中'");
    assert.match(await browser.evalJs("document.getElementById('artist').textContent"), /幸儿ECHASL/);
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);
    await browser.evalJs("document.getElementById('prev').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.mid, WARPATH);

    // 错误路径 1：自动播放需手势。已选中但未播放，不把选中当播放成功。
    adapter.setSelectFailure(SHANGSHANGQIAN, {
      code: 'needs-user-gesture',
      error: '浏览器要求先在官网页面手动点一次播放'
    });
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"1\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '需手动播放'");
    const gestureUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      artist: document.getElementById('artist').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      toggleText: document.getElementById('toggle').textContent,
      playStatus: document.getElementById('playStatus').textContent
    }))()`);
    assert.equal(gestureUi.song, '上上签');
    assert.match(gestureUi.artist, /请先在电脑官网点一次播放/);
    assert.equal(gestureUi.toggleDisabled, true);
    assert.equal(gestureUi.toggleText, '▶');
    assert.match(gestureUi.playStatus, /首次播放尚未激活，所选歌曲未开始；请先在电脑官网点一次播放/);
    assert.equal(gestureUi.playStatus.includes('已开始播放'), false);
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.code, 'needs-user-gesture');
    assert.equal(state.json.qq.playing, false);
    assert.equal(state.json.qq.transport, false);
    assert.equal(state.json.ne.playing, false);

    // 错误路径 2：需要登录。手机页显示明确登录引导与步骤，不展示空白。
    adapter.setSelectFailure(WARPATH, {
      code: 'login-required',
      error: '需要在专用浏览器中登录 QQ 音乐'
    });
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '需要登录' && !document.getElementById('qqGuide').hidden");
    const loginUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      guideKind: document.getElementById('qqGuide').dataset.kind,
      guideText: document.getElementById('qqGuide').textContent,
      playStatus: document.getElementById('playStatus').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      guideTitle: document.querySelector('#qqGuide h2') ? document.querySelector('#qqGuide h2').textContent : ''
    }))()`);
    assert.match(loginUi.song, /请先登录/);
    assert.equal(loginUi.guideKind, 'login');
    assert.match(loginUi.guideTitle, /登录 QQ 音乐/);
    assert.match(loginUi.guideText, /专用 Chrome 窗口/);
    assert.match(loginUi.guideText, /扫码/);
    assert.match(loginUi.guideText, /自动识别/);
    assert.match(loginUi.playStatus, /登录/);
    assert.equal(loginUi.toggleDisabled, true);
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.code, 'login-required');
    assert.equal(state.json.qq.playing, false);

    // 恢复：清除错误后可再次点歌并正常播放。
    adapter.clearSelectFailures();
    adapter.clearBlocked();
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('song').textContent === 'Warpath'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);

    // 会员试听片段：手机文案明确仅可试听，不把 30 秒试听报成完整播放成功。
    adapter.setPreviewOnly(true);
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"1\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === '上上签' && document.getElementById('badge').textContent === '播放中' && document.getElementById('playStatus').textContent.includes('仅可试听') && document.getElementById('toast').textContent.includes('仅可试听')");
    const previewUi = await browser.evalJs(`(() => ({
      playStatus: document.getElementById('playStatus').textContent,
      toast: document.getElementById('toast').textContent,
      artist: document.getElementById('artist').textContent,
      badge: document.getElementById('badge').textContent,
      seekDisabled: document.getElementById('seek').disabled,
      seekTitle: document.getElementById('seek').title
    }))()`);
    assert.match(previewUi.playStatus, /当前歌曲仅可试听，电脑正在播放试听片段/);
    assert.equal(previewUi.playStatus.includes('已在电脑 QQ 开始播放'), false);
    assert.match(previewUi.toast, /当前歌曲仅可试听，电脑正在播放试听片段/);
    assert.match(previewUi.artist, /当前歌曲仅可试听/);
    assert.equal(previewUi.badge, '播放中');
    assert.equal(previewUi.seekDisabled, true);
    assert.match(previewUi.seekTitle, /试听片段不支持拖动进度/);
    const previewState = await api('/api/state?force=1');
    assert.equal(previewState.json.qq.notice, 'preview-only');
    assert.equal(previewState.json.qq.seekable, false);

    // 试听中正常暂停：手机播放/上一首/下一首保持可操作，试听进度仍不可拖。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('song').textContent === '上上签' && document.getElementById('badge').textContent === '已暂停'");
    const previewPausedUi = await browser.evalJs(`(() => ({
      artist: document.getElementById('artist').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      prevDisabled: document.getElementById('prev').disabled,
      nextDisabled: document.getElementById('next').disabled,
      seekDisabled: document.getElementById('seek').disabled
    }))()`);
    assert.equal(previewPausedUi.toggleDisabled, false);
    assert.equal(previewPausedUi.prevDisabled, false);
    assert.equal(previewPausedUi.nextDisabled, false);
    assert.equal(previewPausedUi.seekDisabled, true);
    assert.match(previewPausedUi.artist, /当前歌曲仅可试听/);
    const previewPausedState = await api('/api/state?force=1');
    assert.equal(previewPausedState.json.qq.playing, false);
    assert.equal(previewPausedState.json.qq.transport, true);
    assert.equal(previewPausedState.json.qq.notice, 'preview-only');
    assert.equal(previewPausedState.json.qq.seekable, false);

    // 暂停后下一首切到普通曲可操作，且不再沿用旧试听提示。
    adapter.setPreviewOnly(false);
    await browser.evalJs("document.getElementById('next').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath'");
    const afterPreviewNext = await api('/api/state?force=1');
    assert.equal(afterPreviewNext.json.qq.mid, WARPATH);
    assert.equal(afterPreviewNext.json.qq.notice, null);
    assert.equal(afterPreviewNext.json.qq.transport, true);
    assert.equal((await browser.evalJs("document.getElementById('artist').textContent")).includes('仅可试听'), false);
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中'");

    // 点选普通曲仍可正常播放。
    adapter.setPreviewOnly(false);
    const selectsBeforeNormal = adapter.calls.filter((c) => c.method === 'select').length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中'");
    for (let i = 0; i < 100 && adapter.calls.filter((c) => c.method === 'select').length <= selectsBeforeNormal; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(adapter.calls.filter((c) => c.method === 'select').length > selectsBeforeNormal, '普通曲点击应已完成选择');

    // 缺少 MID 的第 3 首按钮禁用，程序化点击也不会发起请求。
    const selectsBeforeMissing = adapter.calls.filter((c) => c.method === 'select').length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click()");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(adapter.calls.filter((c) => c.method === 'select').length, selectsBeforeMissing);

    // 浏览网易云时 QQ 仍在响：播放坞仍控制 QQ；暂停 QQ 失败时明确报错并保留实际状态。
    adapter.setPauseFail(true);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('song').textContent === 'Warpath'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('未能确认暂停')");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('badge').textContent"), '播放中');
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), 'Warpath');

    // 暂停成功后播放坞仍停在 QQ；浏览页签仍是网易云。
    adapter.setPauseFail(false);
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, false);
    assert.equal(await browser.evalJs("document.querySelector('.tab.on')?.dataset.platform"), 'ne');

    // 在浏览的网易云里显式点播（分享链接打开歌单）：先暂停 QQ，再开网易云；两边不同时播放。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = 'https://music.163.com/playlist?id=8801';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 1");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('badge').textContent === '播放中'");
    state = await api('/api/state?force=1');
    assert.equal(state.json.ne.playing, true);
    assert.equal(state.json.qq.playing, false);

    // 浏览 QQ 不劫持仍在响的网易云；在 QQ 里显式点播歌单时先暂停网易云，再开 QQ。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track'");
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 3");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('badge').textContent === '播放中' && document.getElementById('song').textContent === 'Warpath'", 8000);
    state = await api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);

    // 手机宽度页面无横向溢出、零控制台错误、无敏感内容或额外媒体元素。
    const finalUi = await browser.evalJs(`(() => {
      const text = document.body.innerText;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        viewportWidth: innerWidth,
        mediaCount: document.querySelectorAll('audio, video').length,
        hasSensitive: /[a-zA-Z]:\\\\|local:\\/\\/|file:\\/\\//i.test(text),
        sensitiveJson: JSON.stringify(localStorage)
      };
    })()`);
    assert.ok(finalUi.scrollWidth <= finalUi.clientWidth, `页面出现横向溢出：${JSON.stringify(finalUi)}`);
    assert.equal(finalUi.viewportWidth, 390);
    assert.equal(finalUi.mediaCount, 0);
    assert.equal(finalUi.hasSensitive, false);
    assert.equal(finalUi.sensitiveJson.includes('C:\\\\'), false);
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    await appServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  assert.equal(adapter.isClosed(), true);
});

test('无头 Edge 手机/桌面 E2E：QQ 登录/首播引导、完整播控、独立队列与个人歌单、双音源状态、触控键盘与网易云回归', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-ui-exp-e2e-'));
  const adapter = createFakeQQWebAdapter({ visible: true, loggedIn: false, userActivated: false, autoAdvance: true });
  const fake = createFakePlatform({ nePlaying: true });
  const upstream = createMockQQFetchJson();
  const appServer = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '246810',
    platform: fake.platform,
    fetchJson: upstream.fetchJson,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    qqWebAdapter: adapter,
    webStateTtlMs: 200
  });

  let browser = null;
  try {
    const { port } = await appServer.start();
    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === 'Netease Track'");
    const token = await browser.evalJs("localStorage.getItem('token')");
    const api = (pathName, opt = {}) => apiRequest({
      port,
      pathName,
      method: opt.method || 'GET',
      token,
      body: opt.body === undefined ? null : opt.body
    });
    assert.equal(await browser.evalJs("document.getElementById('soundSourceText').textContent"), '电脑正在播放：网易云');

    // 1) 未登录 QQ 页：折叠登录引导出现，但不抢走实际在响的网易云播放坞。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && !document.getElementById('qqGuide').hidden && document.getElementById('qqGuide').dataset.kind === 'login' && document.getElementById('song').textContent === 'Netease Track'");
    const loginUi = await browser.evalJs(`(() => {
      const guide = document.getElementById('qqGuide');
      return {
        song: document.getElementById('song').textContent,
        artist: document.getElementById('artist').textContent,
        badge: document.getElementById('badge').textContent,
        source: document.getElementById('soundSource').dataset.source,
        sourceText: document.getElementById('soundSourceText').textContent,
        guideKind: guide.dataset.kind,
        guideTitle: guide.querySelector('h2') ? guide.querySelector('h2').textContent : '',
        guideText: guide.textContent,
        guideHeight: guide.getBoundingClientRect().height,
        steps: guide.querySelectorAll('.guide-steps li').length,
        refreshExists: Boolean(document.getElementById('qqGuideRefresh')),
        modeDisabled: document.getElementById('mode').disabled,
        seekDisabled: document.getElementById('seek').disabled,
        toggleDisabled: document.getElementById('toggle').disabled,
        favRemoved: !document.getElementById('fav'),
        importNe: document.getElementById('importNe'),
        resultsText: document.getElementById('results').textContent,
        mediaCount: document.querySelectorAll('audio, video').length
      };
    })()`);
    assert.equal(loginUi.song, 'Netease Track');
    assert.equal(loginUi.artist, 'NE Artist');
    assert.equal(loginUi.badge, '播放中');
    assert.equal(loginUi.source, 'ne');
    assert.match(loginUi.sourceText, /网易云/);
    assert.equal(loginUi.guideKind, 'login');
    assert.match(loginUi.guideTitle, /登录 QQ 音乐/);
    assert.ok(loginUi.guideHeight <= 72, `折叠登录引导高度 ${loginUi.guideHeight}`);
    assert.equal(loginUi.steps, 3);
    assert.match(loginUi.guideText, /专用 Chrome 窗口/);
    assert.match(loginUi.guideText, /扫码/);
    assert.match(loginUi.guideText, /自动识别/);
    assert.match(loginUi.guideText, /下次启动直接沿用/);
    assert.equal(loginUi.refreshExists, true);
    assert.equal(loginUi.modeDisabled, false);
    assert.equal(loginUi.seekDisabled, false);
    assert.equal(loginUi.toggleDisabled, false);
    assert.equal(loginUi.favRemoved, true);
    assert.equal(loginUi.importNe, null);
    assert.equal(loginUi.resultsText.trim(), '', '未登录 QQ 自动加载不应重复显示登录文字');
    assert.equal(loginUi.mediaCount, 0);

    await browser.evalJs("document.getElementById('qqGuideRefresh').click()");
    await browser.waitFor("!document.getElementById('qqGuide').hidden && document.getElementById('qqGuide').dataset.kind === 'login' && !document.getElementById('qqGuideRefresh').disabled");

    // 未登录点“我的歌单”：给出登录说明而不是空白或伪造歌单。
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('results').textContent.includes('登录')");
    assert.equal((await browser.evalJs("document.getElementById('results').textContent")).includes('测试创建歌单'), false);
    await browser.evalJs("document.getElementById('mine').click()");

    // 未登录打开发开歌单：无导入网易云按钮，播放按钮明确禁用并提示先登录。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 3");
    const loggedOutDetail = await browser.evalJs(`(() => ({
      playAllExists: Boolean(document.querySelector('#detail .playall')),
      addDisabled: [...document.querySelectorAll('#detail .songlist li .queue-add')].map((b) => b.disabled),
      tracksDisabled: [...document.querySelectorAll('#detail .track-btn')].every((b) => b.disabled),
      importNe: document.getElementById('importNe'),
      status: document.getElementById('playStatus').textContent
    }))()`);
    assert.equal(loggedOutDetail.playAllExists, false);
    assert.deepEqual(loggedOutDetail.addDisabled, [false, false, true]);
    assert.equal(loggedOutDetail.tracksDisabled, true);
    assert.equal(loggedOutDetail.importNe, null);
    assert.match(loggedOutDetail.status, /登录/);
    await browser.evalJs("document.getElementById('detailBack').click()");
    await browser.waitFor("document.getElementById('detail').hidden");

    // 2) 模拟用户在官网自然登录：自动识别、隐藏登录引导，待首播不再常驻提示条；不暂停网易云。
    adapter.setLoggedIn(true);
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('song').textContent === 'Netease Track' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('qqGuide').hidden");
    const firstUi = await browser.evalJs(`(() => ({
      guideHidden: document.getElementById('qqGuide').hidden,
      guideHeight: document.getElementById('qqGuide').getBoundingClientRect().height,
      pageHasFirstPlayHint: document.body.innerText.includes('首次播放会自动开始'),
      badge: document.getElementById('badge').textContent,
      source: document.getElementById('soundSource').dataset.source,
      song: document.getElementById('song').textContent,
      modeDisabled: document.getElementById('mode').disabled,
      modeLabel: document.getElementById('modeName') ? document.getElementById('modeName').textContent : ''
    }))()`);
    assert.equal(firstUi.guideHidden, true);
    assert.equal(firstUi.guideHeight, 0);
    assert.equal(firstUi.pageHasFirstPlayHint, false);
    assert.equal(firstUi.song, 'Netease Track');
    assert.equal(firstUi.badge, '播放中');
    assert.equal(firstUi.source, 'ne');
    assert.equal(firstUi.modeDisabled, false);
    assert.equal(firstUi.modeLabel, '顺序播放');

    // 3) 重新打开公开歌单：首播前点歌先暂停网易云但绝不谎报开始播放。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 3");
    assert.equal(await browser.evalJs("document.querySelector('#detail .playall')"), null);
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('playStatus').textContent.includes('未开始') && document.querySelector('#detail .songlist li[data-index=\"0\"] .retry-btn') && document.getElementById('badge').textContent === '已暂停' && document.getElementById('soundSource').dataset.source === 'none'");
    const blockedUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      source: document.getElementById('soundSource').dataset.source,
      guideHidden: document.getElementById('qqGuide').hidden,
      rowText: document.querySelector('#detail .songlist li[data-index=\"0\"]').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      playStatus: document.getElementById('playStatus').textContent
    }))()`);
    assert.equal(blockedUi.song, 'Netease Track', '失败后播放坞保留旧的实际播放目标');
    assert.equal(blockedUi.badge, '已暂停');
    assert.equal(blockedUi.source, 'none');
    assert.equal(blockedUi.guideHidden, true);
    assert.match(blockedUi.rowText, /重试/);
    assert.equal(blockedUi.toggleDisabled, false, '续播仍沿用刚暂停的网易云');
    assert.equal(blockedUi.playStatus.includes('已开始播放'), false);
    assert.match(blockedUi.playStatus, /首次播放尚未激活/);
    assert.match(blockedUi.playStatus, /所选歌曲未开始/);
    const blockedState = await api('/api/state?force=1');
    assert.equal(blockedState.json.qq.playing, false);
    assert.equal(blockedState.json.ne.playing, false);
    assert.equal(blockedState.json.qq.code, 'needs-user-gesture');

    // 4) 模拟用户自然点过首次播放后：手机可播放、连续进度、拖动、暂停/恢复、上下首。
    adapter.setUserActivated(true);
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中' && document.getElementById('qqGuide').hidden");
    const playingUi = await browser.evalJs(`(() => ({
      source: document.getElementById('soundSource').dataset.source,
      sourceText: document.getElementById('soundSourceText').textContent,
      toggle: document.getElementById('toggle').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      seekDisabled: document.getElementById('seek').disabled,
      modeDisabled: document.getElementById('mode').disabled,
      dur: document.getElementById('dur').textContent,
      playStatus: document.getElementById('playStatus').textContent,
      max: document.getElementById('seek').max,
      mediaCount: document.querySelectorAll('audio, video').length
    }))()`);
    assert.equal(playingUi.source, 'qq');
    assert.match(playingUi.sourceText, /QQ 音乐/);
    assert.equal(playingUi.toggle, '⏸');
    assert.equal(playingUi.toggleDisabled, false);
    assert.equal(playingUi.seekDisabled, false);
    assert.equal(playingUi.modeDisabled, false);
    assert.equal(playingUi.dur, '2:30');
    assert.equal(playingUi.max, '150');
    assert.match(playingUi.playStatus, /已在电脑 QQ 开始播放/);
    assert.equal(playingUi.mediaCount, 0);

    // 播放模式四态：播放坞控制实际在响的 QQ，按官网顺序切换并读回，不打断播放。
    const modeNames = ['单曲循环', '随机播放', '顺序循环', '列表循环'];
    for (let i = 0; i < 4; i++) {
      await browser.evalJs("document.getElementById('mode').click()");
      await browser.waitFor(`document.getElementById('mode').dataset.mode === '${(i + 1) % 4}' && document.getElementById('modeName').textContent === '${modeNames[i]}'`);
      assert.equal(adapter.calls.filter((c) => c.method === 'act' && c.action === 'mode').length, i + 1);
    }
    const afterModes = await api('/api/state?force=1');
    assert.equal(afterModes.json.qq.playing, true);
    assert.equal(afterModes.json.ne.playing, false);

    const progress1 = await api('/api/state?force=1');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const progress2 = await api('/api/state?force=1');
    assert.ok(progress2.json.qq.position > progress1.json.qq.position, '连续进度应随官网读回推进');
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('pos').textContent !== '--:--'");
    adapter.setAutoAdvance(false);

    // 进度条拖动：预览、提交、读回一致；失败提示并回到实际位置。
    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('pointerdown'));
      s.value = '45';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await browser.evalJs("document.getElementById('pos').textContent"), '0:45');
    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitFor("!seekCommitLock && document.getElementById('pos').textContent === '0:45'");
    assert.equal(adapter.calls.some((c) => c.method === 'seek' && c.position === 45), true);
    const seekState = await api('/api/state?force=1');
    assert.equal(Math.round(seekState.json.qq.position), 45);
    assert.equal(seekState.json.qq.seekable, true);

    adapter.setSeekFail(true);
    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('pointerdown'));
      s.value = '80';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await browser.evalJs("document.getElementById('pos').textContent"), '1:20');
    await browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitFor("document.getElementById('toast').textContent.includes('进度条没有跳到指定位置') && !seekCommitLock");
    await browser.waitFor("document.getElementById('pos').textContent === '0:45'");
    const seekFailState = await api('/api/state?force=1');
    assert.equal(Math.round(seekFailState.json.qq.position), 45);
    adapter.setSeekFail(false);

    // 暂停 / 恢复 / 下一首 / 上一首
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停' && document.getElementById('toggle').textContent === '▶'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('toggle').textContent === '⏸'");
    await browser.evalJs("document.getElementById('next').click()");
    await browser.waitFor("document.getElementById('song').textContent === '上上签' && document.getElementById('badge').textContent === '播放中'");
    await browser.evalJs("document.getElementById('prev').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中'");

    // 5) QQ 独立播放队列：不出现网易云队列、无移出按钮，点击队列切歌并核实播放。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 2");
    const queueUi = await browser.evalJs(`(() => ({
      title: document.querySelector('#results .sec-title').textContent,
      names: [...document.querySelectorAll('#results .q-name')].map((e) => e.textContent),
      removeButtons: document.querySelectorAll('#results .queue-remove').length,
      currentIndex: document.querySelector('#results .queue-item.current') ? document.querySelector('#results .queue-item.current').dataset.index : null,
      text: document.getElementById('results').textContent
    }))()`);
    assert.match(queueUi.title, /QQ 播放队列 · 2 首/);
    assert.deepEqual(queueUi.names, ['Warpath', '上上签']);
    assert.equal(queueUi.removeButtons, 0);
    assert.equal(queueUi.currentIndex, '0');
    assert.equal(queueUi.text.includes('Netease Track'), false);
    await browser.evalJs("document.querySelector('#results .queue-play[data-index=\"1\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === '上上签' && document.getElementById('badge').textContent === '播放中' && document.querySelector('#results .queue-item.current')?.dataset.index === '1'");
    assert.equal(adapter.calls.some((c) => c.method === 'queuePlay' && c.index === 1), true);
    const queueState = await api('/api/state?force=1');
    assert.equal(queueState.json.qq.playing, true);
    assert.equal(queueState.json.ne.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('soundSource').dataset.source"), 'qq');

    // 6) 个人歌单：创建/收藏分组、空状态、详情、整单播放、返回；无导入网易云按钮。
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.querySelectorAll('#results .card').length === 3");
    const mineUi = await browser.evalJs(`(() => ({
      text: document.getElementById('results').textContent,
      titles: [...document.querySelectorAll('#results .sec-title')].map((e) => e.textContent),
      importNe: document.getElementById('importNe')
    }))()`);
    assert.match(mineUi.text, /我创建的歌单/);
    assert.match(mineUi.text, /我收藏的歌单/);
    assert.equal(mineUi.titles.length, 2);
    assert.equal(mineUi.importNe, null);
    assert.equal(mineUi.text.includes('Netease Track'), false);

    await browser.evalJs("document.querySelector('#results .card[data-id=\"9821809044\"]').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 2");
    const accountDetail = await browser.evalJs(`(() => ({
      title: document.querySelector('#detail h2').textContent,
      playAllExists: Boolean(document.querySelector('#detail .playall')),
      addCount: document.querySelectorAll('#detail .songlist li .queue-add').length,
      importNe: document.getElementById('importNe'),
      status: document.getElementById('playStatus').textContent
    }))()`);
    assert.match(accountDetail.title, /我的歌单/);
    assert.equal(accountDetail.playAllExists, false);
    assert.equal(accountDetail.addCount, 2);
    assert.equal(accountDetail.importNe, null);
    assert.equal(accountDetail.status, '', 'QQ 个人歌单初始不应显示多余文字提示');
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中' && document.getElementById('playStatus').textContent.includes('已在电脑 QQ 开始播放')");
    assert.equal(adapter.calls.some((c) => c.method === 'accountPlaylist' && c.id === '9821809044'), true);
    const accountPlayState = await api('/api/state?force=1');
    assert.equal(accountPlayState.json.qq.playing, true);
    assert.equal(accountPlayState.json.qq.mid, WARPATH);
    assert.equal(accountPlayState.json.ne.playing, false);

    await browser.evalJs("document.getElementById('detailBack').click()");
    await browser.waitFor("document.getElementById('detail').hidden");
    await browser.evalJs("document.querySelector('#results .card[data-id=\"1678878693\"]').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && Boolean(document.getElementById('playStatus')?.textContent.includes('还没有歌曲'))");
    const emptyUi = await browser.evalJs(`(() => ({
      playAllExists: Boolean(document.querySelector('#detail .playall')),
      songs: document.querySelectorAll('#detail .songlist li').length,
      status: document.getElementById('playStatus').textContent
    }))()`);
    assert.equal(emptyUi.playAllExists, false);
    assert.equal(emptyUi.songs, 0);
    assert.match(emptyUi.status, /还没有歌曲/);
    await browser.evalJs("document.getElementById('detailBack').click()");
    await browser.waitFor("document.getElementById('detail').hidden");

    // 7) 双音源：浏览网易云时 QQ 仍在响要如实显示；显式点播网易云先暂停 QQ，再显式点播 QQ 先暂停网易云。
    assert.equal(await browser.evalJs("document.getElementById('detail').hidden"), true);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('song').textContent === 'Warpath' && document.getElementById('soundSource').dataset.source === 'qq'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    let switchState = await api('/api/state?force=1');
    assert.equal(switchState.json.qq.playing, false);
    assert.equal(switchState.json.ne.playing, false);
    // 在浏览的网易云里显式点播歌单：先暂停 QQ（已暂停），再开网易云。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = 'https://music.163.com/playlist?id=8801';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 1");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'ne'");
    switchState = await api('/api/state?force=1');
    assert.equal(switchState.json.ne.playing, true);
    assert.equal(switchState.json.qq.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), 'Netease Track');
    // 浏览 QQ 不劫持仍在响的网易云；显式点播 QQ 歌单时先暂停网易云。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track'");
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 3");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('song').textContent === 'Warpath'", 8000);
    switchState = await api('/api/state?force=1');
    assert.equal(switchState.json.qq.playing, true);
    assert.equal(switchState.json.ne.playing, false);

    // 8) 登录失效：重新引导、禁用播控、不伪造播放；页面无刷新。
    adapter.expireLogin();
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('song').textContent === '请先登录 QQ 音乐' && document.getElementById('qqGuide').dataset.kind === 'login'");
    const expiredUi = await browser.evalJs(`(() => ({
      source: document.getElementById('soundSource').dataset.source,
      guideTitle: document.querySelector('#qqGuide h2').textContent,
      modeDisabled: document.getElementById('mode').disabled,
      toggleDisabled: document.getElementById('toggle').disabled,
      badge: document.getElementById('badge').textContent
    }))()`);
    assert.equal(expiredUi.source, 'none');
    assert.match(expiredUi.guideTitle, /登录 QQ 音乐/);
    assert.equal(expiredUi.modeDisabled, true);
    assert.equal(expiredUi.toggleDisabled, true);
    assert.equal(expiredUi.badge, '需要登录');
    const expiredState = await api('/api/state?force=1');
    assert.equal(expiredState.json.qq.loggedIn, false);
    assert.equal(expiredState.json.qq.loginRequired, true);
    assert.equal(expiredState.json.qq.playing, false);

    // 9) 手机触控与键盘走查：关键控件 ≥44px、可用 Tab/原生控件聚焦、焦点样式可见、无横向溢出。
    const mobileAudit = await browser.evalJs(`(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const controls = [...document.querySelectorAll('button, input')].filter(visible);
      const sizes = controls.map((el) => {
        const r = el.getBoundingClientRect();
        const name = el.getAttribute('aria-label') || el.textContent.trim().slice(0, 20) || el.id;
        return { name, tag: el.tagName, w: Math.round(r.width), h: Math.round(r.height), disabled: Boolean(el.disabled) };
      });
      const focusables = controls.filter((el) => !el.disabled);
      const focusResults = [];
      for (const el of focusables) {
        el.focus();
        const active = document.activeElement === el;
        const style = getComputedStyle(el);
        const hasName = Boolean((el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim());
        const native = el.tagName === 'BUTTON' || el.tagName === 'INPUT';
        focusResults.push({ name: el.getAttribute('aria-label') || el.textContent.trim().slice(0, 20) || el.id, active, hasName, native, outline: style.outlineStyle, outlineWidth: style.outlineWidth });
      }
      return {
        sizes,
        focusResults,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        importNe: document.getElementById('importNe'),
        bodyText: document.body.innerText,
        mediaCount: document.querySelectorAll('audio, video').length
      };
    })()`);
    assert.equal(mobileAudit.scrollWidth <= mobileAudit.clientWidth, true, `mobile overflow ${JSON.stringify(mobileAudit)}`);
    const smallControls = mobileAudit.sizes.filter((x) => x.h < 44 || x.w < 44);
    assert.deepEqual(smallControls, [], `触控目标不足 44px: ${JSON.stringify(smallControls)}`);
    assert.ok(mobileAudit.focusResults.length >= 5);
    for (const f of mobileAudit.focusResults) {
      assert.equal(f.active, true, `无法聚焦 ${JSON.stringify(f)}`);
      assert.equal(f.hasName, true, `缺少可读名称 ${JSON.stringify(f)}`);
      assert.equal(f.native, true);
    }
    assert.ok(mobileAudit.focusResults.some((f) => f.outlineWidth !== '0px' && f.outline !== 'none'), `未见焦点样式: ${JSON.stringify(mobileAudit.focusResults)}`);
    assert.equal(mobileAudit.importNe, null);
    assert.equal(mobileAudit.bodyText.includes('导入网易云'), false);
    assert.equal(mobileAudit.mediaCount, 0);

    // 10) 桌面视口走查：两栏并排、左 360 固定播放卡、无溢出、主要内容可见。
    await browser.setViewport(1280, 900, false);
    await browser.evalJs("window.scrollTo(0, 0)");
    const desktopAudit = await browser.evalJs(`(() => {
      const top = document.querySelector('.top');
      const app = document.getElementById('app').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const browse = document.getElementById('browseCol').getBoundingClientRect();
      const guide = document.getElementById('qqGuide').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      return {
        viewportWidth: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        display: getComputedStyle(document.getElementById('app')).display,
        topDirection: getComputedStyle(top).flexDirection,
        appWidth: Math.round(app.width),
        dockWidth: Math.round(dock.width),
        dockRight: dock.right,
        browseLeft: browse.left,
        guideVisible: !document.getElementById('qqGuide').hidden && guide.height > 0,
        guideInViewport: guide.left >= 0 && guide.right <= innerWidth,
        searchInViewport: search.left >= 0 && search.right <= innerWidth,
        song: document.getElementById('song').textContent
      };
    })()`);
    assert.equal(desktopAudit.viewportWidth, 1280);
    assert.equal(desktopAudit.scrollWidth <= desktopAudit.clientWidth, true);
    assert.equal(desktopAudit.topDirection, 'row');
    assert.equal(desktopAudit.display, 'grid');
    assert.ok(desktopAudit.appWidth >= 1080 && desktopAudit.appWidth <= 1130, `桌面整页宽度 ${desktopAudit.appWidth}`);
    assert.ok(Math.abs(desktopAudit.dockWidth - 360) <= 2, `左侧播放卡宽度 ${desktopAudit.dockWidth}`);
    assert.ok(desktopAudit.dockRight <= desktopAudit.browseLeft + 1, '桌面两栏应并排');
    assert.equal(desktopAudit.guideVisible, true);
    assert.equal(desktopAudit.guideInViewport, true);
    assert.equal(desktopAudit.searchInViewport, true);
    assert.match(desktopAudit.song, /请先登录/);

    // 11) 全程零控制台/页面错误、零额外媒体元素、零敏感路径。
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
    const sensitive = await browser.evalJs("JSON.stringify({ text: document.body.innerText, storage: Object.entries(localStorage) })");
    assert.equal(sensitive.includes('local://'), false);
    assert.equal(/[a-zA-Z]:\\\\/.test(sensitive), false);
  } finally {
    if (browser) await browser.close();
    await appServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('手机试听成功文案：搜索点歌与歌单点歌都提示仅可试听，不沿用完整播放成功文案', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /function qqPlaySuccessText\(r, fallback\)/);
  assert.match(app, /notice === 'preview-only'\) return '当前歌曲仅可试听，电脑正在播放试听片段'/);
  assert.match(app, /toast\(result\.ok \? qqPlaySuccessText\(result, '已在电脑开始播放'\) : result\.error \|\| '未能确认播放'\)/);
  assert.match(app, /report\(qqPlaySuccessText\(r, '已在电脑 QQ 开始播放'\)\)/);
  assert.match(app, /toast\(qqPlaySuccessText\(r, '已在电脑 QQ 开始播放'\)\)/);
  assert.match(app, /toast\(qqPlaySuccessText\(r, '已在电脑 QQ 播放所选歌曲'\)\)/);
});
