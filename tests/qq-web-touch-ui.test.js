'use strict';

// 无头 Edge 390×844 手机视口 + CDP 真实触摸事件（非直接调用前端方法/非仅 set value）。
// 覆盖点按跳转、滑动松手、播放中/暂停、轮询保持、快速连续拖动、失败不假跳、试听只读与网易云回归。
// 本测试的 QQ 页面为本地服务+模拟适配器，不是真实 QQ 音频证据。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createServer } = require('../server/index');
const { createFakeQQWebAdapter, createFakePlatform, createMockQQFetchJson } = require('./qq-web-fakes');
const { launchEdgeCdp, findEdgeBinary } = require('./edge-cdp-helper');

function apiRequest({ port, method = 'GET', pathName, token = '', body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method,
      headers: {
        ...(token ? { 'x-token': token } : {}),
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, { timeout = 6000, interval = 40, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function mmss(v) {
  const n = Math.max(0, Math.floor(Number(v) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

test('无头 Edge 触屏 390×844：真实 touch 点按/拖动/暂停/轮询/连续拖动、试听只读与网易云回归', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-touch-ui-'));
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
    bridgedStateTtlMs: 200
  });
  let browser = null;
  try {
    const { port } = await appServer.start();
    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`, { touch: true });
    const seekRequests = [];
    const seekStatuses = new Map();
    browser.on('Network.requestWillBeSent', (p) => {
      if (p && p.request && /\/api\/seek(?:\?|$)/.test(p.request.url)) {
        seekRequests.push({ requestId: p.requestId, url: p.request.url, postData: p.request.postData });
      }
    });
    browser.on('Network.responseReceived', (p) => {
      if (p && p.response && /\/api\/seek(?:\?|$)/.test(p.response.url)) {
        seekStatuses.set(p.requestId, p.response.status);
      }
    });
    await browser.send('Network.enable');

    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs("document.getElementById('code').value='246810';document.getElementById('pairBtn').click();");
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === 'Netease Track' && document.getElementById('seek').disabled === false");
    const token = await browser.evalJs("localStorage.getItem('token')");
    assert.match(token, /^[a-f0-9]{32}$/);
    const api = (pathName, opt = {}) => apiRequest({
      port,
      pathName,
      method: opt.method || 'GET',
      token,
      body: opt.body === undefined ? null : opt.body
    });

    const rect = () => browser.evalJs(`(() => {
      const s = document.getElementById('seek');
      const r = s.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, value: Number(s.value), max: Number(s.max), disabled: s.disabled, pos: document.getElementById('pos').textContent, title: s.title, aria: s.getAttribute('aria-label') || '' };
    })()`);
    const expectedForX = (r, x) => {
      const ratio = Math.max(0, Math.min(1, (x - r.x) / r.w));
      return Math.max(0, Math.min(r.max, Math.round(ratio * r.max)));
    };
    const touch = (type, touchPoints) => browser.send('Input.dispatchTouchEvent', { type, touchPoints });
    const tapAt = async (frac) => {
      const r = await rect();
      const x = Math.round(r.x + r.w * frac);
      const y = Math.round(r.y + r.h / 2);
      await touch('touchStart', [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
      await sleep(55);
      await touch('touchEnd', []);
      return { x, r };
    };
    const dragAt = async (fracA, fracB, steps = 6, stepMs = 24) => {
      const r = await rect();
      const x0 = Math.round(r.x + r.w * fracA);
      const x1 = Math.round(r.x + r.w * fracB);
      const y = Math.round(r.y + r.h / 2);
      await touch('touchStart', [{ x: x0, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
      await sleep(45);
      for (let i = 1; i <= steps; i++) {
        const x = Math.round(x0 + (x1 - x0) * i / steps);
        await touch('touchMove', [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
        await sleep(stepMs);
      }
      await touch('touchEnd', []);
      return { x: x1, r };
    };
    const waitForSeek = async (beforeCount, timeout = 5000) => {
      const rec = await waitUntil(() => seekRequests.length > beforeCount && seekRequests[beforeCount], { timeout, label: 'seek request' });
      const status = await waitUntil(() => seekStatuses.has(rec.requestId) && seekStatuses.get(rec.requestId), { timeout, label: 'seek response' });
      return { req: rec, body: JSON.parse(rec.postData || '{}'), status };
    };
    const noErrorToast = async () => {
      const text = await browser.evalJs("document.getElementById('toast').textContent");
      assert.equal(/失败|没有跳到|不可拖动/.test(text), false, `不应出现错误提示：${text}`);
    };

    // 1) 网易云回归：滑块真实触摸点按/滑动仍发正确 /api/seek 并读回；不破坏原有默认体验。
    let before = seekRequests.length;
    const neDrag = await dragAt(0.2, 0.55, 6, 24);
    const neReq = await waitForSeek(before);
    assert.equal(neReq.body.platform, 'ne');
    assert.ok(Math.abs(neReq.body.position - expectedForX(neDrag.r, neDrag.x)) <= 1, `网易云拖动位置应匹配触控：${JSON.stringify(neReq.body)}`);
    assert.equal(neReq.status, 200);
    await browser.waitFor(`Math.abs(Number(document.getElementById('seek').value) - ${neReq.body.position}) <= 2`, 4000);
    const neState = await api('/api/state?force=1');
    assert.ok(Math.abs(neState.json.ne.position - neReq.body.position) <= 2, `网易云位置应读回：${neState.json.ne.position}`);
    assert.equal(neState.json.ne.playing, true);
    assert.equal(neState.json.qq.playing, false);
    await noErrorToast();

    // 2) 浏览 QQ 但不改播放目标（播放坞仍是正在响的网易云）；激活后播放 Warpath：手机真实触摸点按跳转。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track'");
    adapter.setUserActivated(true);
    const played = await api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中' && document.getElementById('seek').disabled === false", 7000);

    before = seekRequests.length;
    const tap = await tapAt(0.35);
    const tapReq = await waitForSeek(before);
    assert.equal(tapReq.body.platform, 'qq');
    assert.ok(Math.abs(tapReq.body.position - expectedForX(tap.r, tap.x)) <= 1, `触屏点按位置应匹配：${JSON.stringify(tapReq.body)}`);
    assert.equal(tapReq.status, 200);
    await browser.waitFor(`Math.abs(Number(document.getElementById('seek').value) - ${tapReq.body.position}) <= 4`, 4000);
    let st = await api('/api/state?force=1');
    assert.equal(st.json.qq.mid, '002cZQWJ4cEjkr');
    assert.equal(st.json.qq.playing, true);
    assert.ok(Math.abs(st.json.qq.position - tapReq.body.position) <= 6, `点按后应落在目标附近并继续：${st.json.qq.position} vs ${tapReq.body.position}`);
    await noErrorToast();

    // 3) 播放中触摸滑动后松手：请求位置正确，松手后继续推进、不被旧轮询覆盖。
    before = seekRequests.length;
    const drag = await dragAt(0.35, 0.65, 6, 24);
    const dragReq = await waitForSeek(before);
    assert.equal(dragReq.body.platform, 'qq');
    assert.ok(Math.abs(dragReq.body.position - expectedForX(drag.r, drag.x)) <= 1, `滑动松手位置应匹配：${JSON.stringify(dragReq.body)}`);
    assert.equal(dragReq.status, 200);
    await sleep(1250);
    const uiAfterDrag = await rect();
    st = await api('/api/state?force=1');
    assert.equal(st.json.qq.mid, '002cZQWJ4cEjkr');
    assert.equal(st.json.qq.playing, true);
    assert.ok(st.json.qq.position >= dragReq.body.position - 2 && st.json.qq.position <= dragReq.body.position + 6, `滑动后实际进度应保持/推进：${st.json.qq.position} vs ${dragReq.body.position}`);
    assert.ok(Math.abs(uiAfterDrag.value - st.json.qq.position) <= 4, `手机进度显示不能假跳或停在旧值：${uiAfterDrag.value} vs ${st.json.qq.position}`);
    await noErrorToast();

    // 4) 按住拖动等待超过一次轮询周期：轮询不得覆盖手指预览；松手才发请求并按目标读回。
    before = seekRequests.length;
    const holdR = await rect();
    const holdX0 = Math.round(holdR.x + holdR.w * 0.2);
    const holdX1 = Math.round(holdR.x + holdR.w * 0.72);
    const holdY = Math.round(holdR.y + holdR.h / 2);
    await touch('touchStart', [{ x: holdX0, y: holdY, id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
    await touch('touchMove', [{ x: holdX1, y: holdY, id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
    await sleep(1400);
    const heldUi = await rect();
    const heldTarget = expectedForX(holdR, holdX1);
    assert.ok(Math.abs(heldUi.value - heldTarget) <= 1, `按住期间轮询覆盖了触摸预览：${heldUi.value} vs ${heldTarget}`);
    assert.equal(heldUi.pos, mmss(heldTarget));
    assert.equal(seekRequests.length, before, '按住未松手时不应提前提交');
    await touch('touchEnd', []);
    const holdReq = await waitForSeek(before);
    assert.ok(Math.abs(holdReq.body.position - heldTarget) <= 1, `松手提交位置应与手指预览一致：${JSON.stringify(holdReq.body)} vs ${heldTarget}`);
    assert.equal(holdReq.status, 200);
    await sleep(250);
    const afterHoldUi = await rect();
    assert.ok(Math.abs(afterHoldUi.value - holdReq.body.position) <= 2, `松手后应读回目标附近：${afterHoldUi.value} vs ${holdReq.body.position}`);
    assert.equal(afterHoldUi.pos, mmss(afterHoldUi.value));

    // 5) 暂停后拖动：读回目标位置并保持不动，时间/位置不退。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    before = seekRequests.length;
    const pausedDrag = await dragAt(0.55, 0.25, 6, 24);
    const pausedReq = await waitForSeek(before);
    assert.equal(pausedReq.body.platform, 'qq');
    assert.ok(Math.abs(pausedReq.body.position - expectedForX(pausedDrag.r, pausedDrag.x)) <= 1, `暂停拖动位置应匹配：${JSON.stringify(pausedReq.body)}`);
    assert.equal(pausedReq.status, 200);
    await sleep(1350);
    st = await api('/api/state?force=1');
    assert.equal(st.json.qq.playing, false);
    assert.ok(Math.abs(st.json.qq.position - pausedReq.body.position) <= 1, `暂停后位置应保持读回目标：${st.json.qq.position} vs ${pausedReq.body.position}`);
    const pausedUi = await rect();
    assert.ok(Math.abs(pausedUi.value - pausedReq.body.position) <= 1, `暂停后滑块应回到读回目标：${pausedUi.value}`);
    await noErrorToast();

    // 6) 拖动失败：手机显示预览后必须弹错并回到实际位置，不能假成功/假跳。
    const failPos = st.json.qq.position;
    before = seekRequests.length;
    adapter.setSeekFail(true);
    await dragAt(0.65, 0.85, 5, 22);
    const failReq = await waitForSeek(before);
    assert.equal(failReq.status, 409);
    await browser.waitFor("document.getElementById('toast').textContent.includes('没有跳到指定位置')", 4000);
    await sleep(1250);
    const afterFailUi = await rect();
    st = await api('/api/state?force=1');
    assert.ok(Math.abs(st.json.qq.position - failPos) <= 1, `失败后实际位置不应变化：${st.json.qq.position} vs ${failPos}`);
    assert.ok(Math.abs(afterFailUi.value - failPos) <= 2, `失败后滑块不得停在假目标：${afterFailUi.value} vs ${failPos}`);
    adapter.setSeekFail(false);
    await browser.waitFor("document.getElementById('toast').hidden === true", 3500);

    // 7) 快速连续拖动（后端有延迟）：最终以后一次目标为准，旧响应不能覆盖最终预览/状态。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    adapter.setSeekDelayMs(220);
    before = seekRequests.length;
    const rapid1 = await dragAt(0.15, 0.35, 4, 14);
    await dragAt(0.35, 0.75, 4, 14);
    const rapidRecs = await waitUntil(() => seekRequests.length >= before + 2 && seekRequests.slice(before, before + 2), { timeout: 6000, label: 'two rapid seek requests' });
    const rapidStatuses = await waitUntil(() => rapidRecs.every((r) => seekStatuses.get(r.requestId) === 200) && true, { timeout: 6000, label: 'rapid seek responses' });
    assert.equal(rapidStatuses, true);
    const rapidFirst = JSON.parse(rapidRecs[0].postData || '{}');
    const rapidSecond = JSON.parse(rapidRecs[1].postData || '{}');
    assert.ok(Math.abs(rapidFirst.position - expectedForX(rapid1.r, rapid1.x)) <= 1);
    assert.ok(rapidSecond.position > rapidFirst.position, `连续拖动最终应到更后目标：${rapidFirst.position} -> ${rapidSecond.position}`);
    await sleep(1000);
    const rapidUi = await rect();
    st = await api('/api/state?force=1');
    assert.equal(st.json.qq.mid, '002cZQWJ4cEjkr');
    assert.equal(st.json.qq.playing, true);
    assert.ok(st.json.qq.position >= rapidSecond.position - 2 && st.json.qq.position <= rapidSecond.position + 6, `连续拖动应以后一次目标读回：${st.json.qq.position} vs ${rapidSecond.position}`);
    assert.ok(Math.abs(rapidUi.value - st.json.qq.position) <= 4, `连续拖动后显示应接近最终位置：${rapidUi.value} vs ${st.json.qq.position}`);
    assert.equal(await browser.evalJs("document.getElementById('toast').hidden"), true, '连续拖动不应出现新的错误提示');
    adapter.setSeekDelayMs(0);

    // 8) 试听片段：滑块只读并解释原因；触摸禁用滑块不再发请求，试听不假跳。
    adapter.setPreviewOnly(true);
    await browser.waitFor("document.getElementById('seek').disabled === true && document.getElementById('seek').title.includes('试听片段')", 4000);
    const previewUi = await browser.evalJs(`(() => ({
      disabled: document.getElementById('seek').disabled,
      title: document.getElementById('seek').title,
      aria: document.getElementById('seek').getAttribute('aria-label') || '',
      artist: document.getElementById('artist').textContent
    }))()`);
    assert.equal(previewUi.disabled, true);
    assert.match(previewUi.title, /试听片段不支持拖动进度/);
    assert.match(previewUi.aria, /试听片段不可拖动|只读/);
    assert.match(previewUi.artist, /仅可试听|试听片段/);
    const seeksBeforePreviewTouch = seekRequests.length;
    const previewR = await rect();
    await touch('touchStart', [{ x: Math.round(previewR.x + previewR.w * 0.5), y: Math.round(previewR.y + previewR.h / 2), id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
    await touch('touchMove', [{ x: Math.round(previewR.x + previewR.w * 0.7), y: Math.round(previewR.y + previewR.h / 2), id: 1, radiusX: 4, radiusY: 4, force: 1 }]);
    await touch('touchEnd', []);
    await sleep(250);
    assert.equal(seekRequests.length, seeksBeforePreviewTouch, '试听只读滑块不应发出拖动请求');

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    try { await appServer.close(); } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  }
});
