'use strict';

// 预览入口 + 实际服务 + 实际手机页面（无头 Edge 390×844）端到端验收。
// 注意：QQ 有界面页面/会话由 createFakeVisibleSession 模拟（媒体时钟与自然开始均非真实 QQ 音频），
// 网易云与公开歌单使用测试假平台/假上游；不接触真实账号、不模拟键鼠、不绕过真实站点限制。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startQQWebPreview } = require('../server/qq-web-preview');
const { createFakePlatform, createMockQQFetchJson, createFakeVisibleSession } = require('./qq-web-fakes');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const WARPATH = '002cZQWJ4cEjkr';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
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

function countCalls(calls, method, predicate) {
  return calls.filter((c) => c.method === method && (!predicate || predicate(c))).length;
}

async function waitApi(port, token, pathName, predicate, timeoutMs = 6000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await apiRequest({ port, task: undefined, pathName, token });
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting API ${pathName}: ${JSON.stringify(last)}`);
}

test('QQ 预览实际服务+手机页面 E2E（模拟 QQ 页面）：首播拦截不谎报、自然开始接管无双响、快速切换、窗口关闭与恢复', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-preview-e2e-'));
  const profileDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const fakeBrowser = path.join(tmpDir, 'msedge.exe');
  fs.writeFileSync(fakeBrowser, 'fake');
  const lockPath = path.join(tmpDir, 'preview.lock');
  const port = await freePort();
  const session1 = createFakeVisibleSession();
  const session2 = createFakeVisibleSession();
  const fake = createFakePlatform({ nePlaying: true });
  const upstream = createMockQQFetchJson();
  const hostOptions = {
    windowsHide: true,
    pollMs: 2,
    settleMs: 0,
    progressSampleMs: 5,
    pauseObserveMs: 2,
    playVerifyTimeoutMs: 600,
    navigationTimeoutMs: 1500,
    sameDocumentSwitchTimeoutMs: 300,
    evaluateTimeoutMs: 1000
  };
  let preview = null;
  let hostOnly = null;
  let browser = null;
  try {
    preview = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: tmpDir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      muteAudio: true,
      lockPath,
      sessionFactory: async () => session1,
      hostOptions,
      serverOptions: {
        root: tmpDir,
        platform: fake.platform,
        fetchJson: upstream.fetchJson,
        pairCode: '246810',
        bridgedStateTtlMs: 200
      }
    });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(preview.mode, 'primary');
    assert.equal(preview.server.qqWeb.mode, 'visible');
    assert.equal(preview.server.qqWeb.diagnostics().mode, 'visible');
    assert.equal(preview.port, port);

    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);
    assert.ok(browser);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === 'Netease Track'");
    assert.equal(await browser.evalJs("document.getElementById('badge').textContent"), '播放中');
    const token = await browser.evalJs("localStorage.getItem('token')");
    const api = (pathName, opt = {}) => apiRequest({
      port,
      pathName,
      method: opt.method || 'GET',
      token,
      body: opt.body === undefined ? null : opt.body
    });

    const caps = await api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.qq.webPlayer, true);
    assert.equal(caps.json.qqWeb.playerMode, 'visible');
    assert.equal(caps.json.qqWeb.ready, true);
    assert.equal(caps.json.qqWeb.playerRunning, true);
    assert.equal(caps.json.qqWeb.capabilities.fallbackToNetease, false);
    assert.equal(JSON.stringify(caps.json).includes(profileDir), false);
    assert.equal(fake.platform.isNePlaying(), true, '初始网易云播放中');

    // 打开 QQ 预览 Tab 和公开歌单；只切浏览来源，播放坞仍是实际在响的网易云。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track'");
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 3");

    // 1) 原本网易云正在播放；QQ 首次被自动播放阻拦：先暂停网易云，但手机绝不报成功、不静默转源。
    // 新首版：失败行内常驻原因 + 重试，播放坞保留旧的实际播放目标（网易云，已暂停），不被浏览页签劫持。
    const beforePlayPlatform = fake.calls.length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('playStatus').textContent.includes('首次播放尚未激活') && document.querySelector('#detail .songlist li[data-index=\"0\"] .retry-btn')");
    const blockedUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      artist: document.getElementById('artist').textContent,
      source: document.getElementById('soundSource').dataset.source,
      playStatus: document.getElementById('playStatus').textContent,
      rowText: document.querySelector('#detail .songlist li[data-index=\"0\"]').textContent,
      retryCount: document.querySelectorAll('#detail .songlist li[data-index=\"0\"] .retry-btn').length,
      toggleDisabled: document.getElementById('toggle').disabled,
      guideKind: document.getElementById('qqGuide').dataset.kind,
      guideHidden: document.getElementById('qqGuide').hidden,
      platform: localStorage.getItem('platform'),
      mediaCount: document.querySelectorAll('audio, video').length
    }))()`);
    assert.equal(blockedUi.song, 'Netease Track', '失败后播放坞仍显示旧曲目，不切到未确认的 QQ 新歌');
    assert.equal(blockedUi.badge, '已暂停');
    assert.equal(blockedUi.artist, 'NE Artist');
    assert.equal(blockedUi.source, 'none');
    assert.match(blockedUi.playStatus, /首次播放尚未激活，所选歌曲未开始；请先在电脑官网点一次播放/);
    assert.match(blockedUi.rowText, /首次播放尚未激活/);
    assert.match(blockedUi.rowText, /重试/);
    assert.equal(blockedUi.retryCount, 1);
    assert.equal(blockedUi.playStatus.includes('已开始播放'), false, '首播被拦不能向手机报告成功');
    assert.equal(blockedUi.toggleDisabled, false, '播放坞仍可续播刚暂停的网易云');
    assert.equal(blockedUi.guideHidden, false);
    assert.equal(blockedUi.guideKind, 'firstplay');
    assert.equal(blockedUi.platform, 'qq', '不能静默切回网易云标签');
    assert.equal(blockedUi.mediaCount, 0);
    assert.equal(session1.playActionCalls, 0, '不得调用页面播放动作或模拟点击');
    assert.equal(session1.state.playing, false);
    assert.equal(fake.platform.isNePlaying(), false, 'QQ 播放前应先暂停网易云');
    const blockedState = await api('/api/state?force=1');
    assert.equal(blockedState.json.qq.playing, false);
    assert.equal(blockedState.json.qq.transport, false);
    assert.equal(blockedState.json.qq.code, 'needs-user-gesture');
    assert.equal(blockedState.json.qq.mid, WARPATH);
    assert.equal(blockedState.json.ne.playing, false);
    assert.equal(countCalls(fake.calls.slice(beforePlayPlatform), 'neAct', (c) => c.action === 'pause'), 1);
    assert.equal(countCalls(fake.calls, 'playPlaylist'), 0, '不得回落旧 QQ/Alger 路径');
    assert.equal(countCalls(fake.calls, 'qqAct'), 0);

    // 2) 官网页面由用户自然开始播放（测试模拟页面状态变化，不是输入模拟）：手机应识别并接管。
    const docBefore = session1.state.docId;
    session1.simulateNaturalStart();
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('toggle').textContent === '⏸'", 6000);
    const naturalUi = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      artist: document.getElementById('artist').textContent,
      badge: document.getElementById('badge').textContent,
      toggle: document.getElementById('toggle').textContent,
      toggleDisabled: document.getElementById('toggle').disabled
    }))()`);
    assert.equal(naturalUi.song, 'Warpath');
    assert.match(naturalUi.artist, /MIKS/);
    assert.equal(naturalUi.badge, '播放中');
    assert.equal(naturalUi.toggle, '⏸');
    assert.equal(naturalUi.toggleDisabled, false);
    const naturalState = await api('/api/state?force=1');
    assert.equal(naturalState.json.qq.playing, true);
    assert.equal(naturalState.json.qq.transport, true);
    assert.equal(naturalState.json.ne.playing, false, '网易云不得错误恢复播放');
    assert.equal(fake.platform.isNePlaying(), false);
    assert.equal(session1.state.docId, docBefore, '接管不应刷新文档');
    assert.equal(session1.navigateCalls.length, 1);
    const posA = naturalState.json.qq.position;
    await new Promise((r) => setTimeout(r, 120));
    const posState = await api('/api/state?force=1');
    assert.ok(posState.json.qq.position >= posA, '进度读取不倒退');
    assert.equal(posState.json.ne.playing, false);
    await new Promise((r) => setTimeout(r, 400));
    const stableState = await api('/api/state?force=1');
    assert.equal(stableState.json.qq.playing, true);
    assert.equal(stableState.json.ne.playing, false, '自然开始后不得双响或错误恢复网易云');

    // 3) 换台不换播放目标：QQ 正在响时浏览网易云，播放坞仍控制 QQ；暂停/续播延续 QQ，不劫持控制。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('song').textContent === 'Warpath'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    let switched = await api('/api/state?force=1');
    assert.equal(switched.json.qq.playing, false);
    assert.equal(switched.json.ne.playing, false);
    assert.equal(session1.state.playing, false, '暂停播放坞应暂停正在响的 QQ 页面');
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), 'Warpath', '暂停后播放坞仍停在刚暂停的来源');
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    switched = await api('/api/state?force=1');
    assert.equal(switched.json.qq.playing, true);
    assert.equal(switched.json.ne.playing, false);
    assert.equal(fake.platform.isNePlaying(), false);
    assert.equal(await browser.evalJs("document.querySelector('.tab.on')?.dataset.platform"), 'ne', '续播不改变正在浏览的来源');
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('soundSource').dataset.source === 'qq'");

    // 并发快速切换：同时发出 QQ 切换与网易云切换，服务串行处理，任何结果都不能两边同时播放。
    const [rQq, rNe] = await Promise.all([
      api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'toggle' } }),
      api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'toggle' } })
    ]);
    assert.ok([200, 409].includes(rQq.status));
    assert.ok([200, 409].includes(rNe.status));
    const afterBurst = await api('/api/state?force=1');
    assert.equal(afterBurst.json.qq.playing && afterBurst.json.ne.playing, false, '快速并发切换后不得双响');
    assert.equal(session1.state.playing && fake.platform.isNePlaying(), false);
    // 并发后恢复 QQ 播放（先停另一音源），供后续窗口关闭检查。
    const burstState = await api('/api/state?force=1');
    if (!burstState.json.qq.playing) {
      if (burstState.json.ne.playing) {
        await api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'pause' } });
      }
      const resumed = await api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'play' } });
      assert.equal(resumed.json.ok, true, JSON.stringify(resumed.json));
    }
    await browser.evalJs('tick(true)');
    await waitApi(port, token, '/api/state?force=1', (r) => r.json.qq.playing === true && r.json.ne.playing === false);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('badge').textContent === '播放中'", 6000);

    // 4) 关闭专用窗口：预览服务保留并如实显示“请开播放器”，不回落、不崩溃。
    await preview.host.close();
    assert.equal(preview.closed, false, '关闭专用窗口后预览服务应保留');
    const closedState = await waitApi(port, token, '/api/state?force=1', (r) => r.json.qq.code === 'player-not-running');
    assert.equal(closedState.json.qq.playing, false);
    assert.equal(closedState.json.qq.ok, false);
    assert.equal(closedState.json.ne.playing, false);
    assert.equal(preview.server.qqWeb.hasActiveTrack(), false, '窗口关闭后不得保留旧曲目为活动曲目');
    await browser.waitFor("document.getElementById('badge').textContent === '请开播放器'", 8000);
    const closedUi = await browser.evalJs(`(() => ({
      title: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      connect: document.getElementById('conn').getAttribute('aria-label')
    }))()`);
    assert.match(closedUi.title, /QQ 网页播放器未就绪/);
    assert.equal(closedUi.badge, '请开播放器');
    assert.equal(closedUi.toggleDisabled, true);
    assert.equal(closedUi.connect, '未连接');

    // 5) 模拟重新打开专用窗口（再次运行入口只打开窗口，不启动第二个服务）；服务自动接回。
    hostOnly = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: tmpDir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      muteAudio: true,
      lockPath,
      sessionFactory: async () => session2,
      hostOptions
    });
    assert.equal(hostOnly.ok, true, JSON.stringify(hostOnly));
    assert.equal(hostOnly.mode, 'host-only');
    assert.equal(fs.existsSync(lockPath), true, '重开窗口不得删除原预览服务的锁');
    const recoveredCaps = await waitApi(port, token, '/api/caps', (r) => r.json && r.json.ok === true && r.json.qqWeb && r.json.qqWeb.ready === true);
    assert.equal(recoveredCaps.json.qqWeb.playerMode, 'visible');
    assert.equal(recoveredCaps.json.qqWeb.playerRunning, true);
    const recoveredState = await waitApi(port, token, '/api/state?force=1', (r) => r.json && r.json.qq && r.json.qq.web === true && r.json.qq.ok === true);
    assert.equal(recoveredState.json.qq.mid, '');
    assert.equal(session2.navigateCalls.length, 1);
    // 新窗口页面重新选歌并被识别（仍由模拟页面自然开始）；切过页签后需重新打开歌单。
    await browser.waitFor("document.getElementById('song').textContent === '尚未选择 QQ 歌曲'", 8000);
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '电子派对';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 3");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '需手动播放'", 8000);
    session2.simulateNaturalStart();
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'", 6000);
    const recoveredPlaying = await api('/api/state?force=1');
    assert.equal(recoveredPlaying.json.qq.playing, true);
    assert.equal(recoveredPlaying.json.qq.mid, WARPATH);
    assert.equal(recoveredPlaying.json.ne.playing, false);

    // 6) 关闭重开的窗口（只关闭播放器），再关闭主预览服务与锁。
    await hostOnly.close();
    assert.equal(preview.closed, false);
    await waitApi(port, token, '/api/state?force=1', (r) => r.json.qq.code === 'player-not-running');
    await preview.close();
    assert.equal(preview.closed, true);
    assert.equal(fs.existsSync(lockPath), false);

    // 页面无额外媒体、无敏感路径或控制台/页面异常。
    const finalUi = await browser.evalJs(`(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      viewportWidth: innerWidth,
      mediaCount: document.querySelectorAll('audio, video').length,
      hasSensitive: /[a-zA-Z]:\\\\|local:\\/\\/|file:\\/\\//i.test(document.body.innerText)
    }))()`);
    assert.ok(finalUi.scrollWidth <= finalUi.clientWidth, `页面出现横向溢出：${JSON.stringify(finalUi)}`);
    assert.equal(finalUi.viewportWidth, 390);
    assert.equal(finalUi.mediaCount, 0);
    assert.equal(finalUi.hasSensitive, false);
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
  } finally {
    try { if (browser) await browser.close(); } catch {}
    try { if (hostOnly && hostOnly.ok) await hostOnly.close(); } catch {}
    try { if (preview && preview.ok) await preview.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});


test('QQ 预览实际服务+手机页面 E2E（模拟 QQ 页面）：官网自然首播或网易云外部恢复时自动消除双响并刷新发声状态', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-preview-e2e-sources-'));
  const profileDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const fakeBrowser = path.join(tmpDir, 'msedge.exe');
  fs.writeFileSync(fakeBrowser, 'fake');
  const lockPath = path.join(tmpDir, 'preview.lock');
  const port = await freePort();
  const session = createFakeVisibleSession();
  const fake = createFakePlatform({ nePlaying: true });
  const upstream = createMockQQFetchJson();
  const hostOptions = {
    windowsHide: true,
    pollMs: 2,
    settleMs: 0,
    progressSampleMs: 5,
    pauseObserveMs: 2,
    playVerifyTimeoutMs: 600,
    navigationTimeoutMs: 1500,
    sameDocumentSwitchTimeoutMs: 300,
    evaluateTimeoutMs: 1000
  };
  let preview = null;
  let browser = null;
  try {
    preview = await startQQWebPreview({
      env: {},
      platform: process.platform,
      root: tmpDir,
      host: '127.0.0.1',
      port,
      profile: profileDir,
      browser: fakeBrowser,
      muteAudio: true,
      lockPath,
      sessionFactory: async () => session,
      hostOptions,
      serverOptions: {
        root: tmpDir,
        platform: fake.platform,
        fetchJson: upstream.fetchJson,
        pairCode: '246810',
        bridgedStateTtlMs: 150
      }
    });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(fake.platform.isNePlaying(), true, '初始网易云在播放');

    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/`);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '246810';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('soundSource').dataset.source === 'ne'");
    const token = await browser.evalJs("localStorage.getItem('token')");
    const api = (pathName, opt = {}) => apiRequest({
      port,
      pathName,
      method: opt.method || 'GET',
      token,
      body: opt.body === undefined ? null : opt.body
    });
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.getElementById('qqGuide').dataset.kind === 'firstplay' && document.getElementById('qqGuide').textContent.includes('首次播放')");
    const beforeState = await api('/api/state?force=1');
    assert.equal(beforeState.json.qq.firstPlayRequired, true);
    assert.equal(beforeState.json.qq.playing, false);
    assert.equal(beforeState.json.ne.playing, true, '首播前手机页仍显示原网易云在播放');

    // 官网窗口里由用户自然选歌并首次点播，不经过任何手机接口先暂停网易云。
    const docBefore = session.state.docId;
    session.setQueue([WARPATH]);
    session.simulateNaturalStart();
    await browser.waitFor("document.getElementById('song').textContent === 'Warpath' && document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'qq'", 8000);
    const afterNatural = await api('/api/state?force=1');
    assert.equal(afterNatural.json.qq.playing, true);
    assert.equal(afterNatural.json.qq.firstPlayRequired, false);
    assert.equal(afterNatural.json.ne.playing, false);
    assert.equal(fake.platform.isNePlaying(), false, '官网自然首播后必须自动暂停网易云，不能双响');
    assert.equal(afterNatural.json.qq.playing && afterNatural.json.ne.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('soundSourceText').textContent"), '电脑正在播放：QQ 音乐');
    assert.equal(session.state.docId, docBefore, '自动消除双响不应刷新或重建 QQ 文档');
    assert.equal(session.navigateCalls.length, 1);
    assert.equal(countCalls(fake.calls, 'neAct', (c) => c.action === 'pause'), 1);
    assert.equal(countCalls(fake.calls, 'playPlaylist'), 0);

    // QQ 播放中，网易云被外部开始播放（例如用户在电脑上恢复网易云）：保留网易云并暂停 QQ。
    fake.platform.setNePlaying(true);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === 'Netease Track' && document.getElementById('badge').textContent === '播放中'", 8000);
    const afterNe = await api('/api/state?force=1');
    assert.equal(afterNe.json.ne.playing, true);
    assert.equal(afterNe.json.qq.playing, false);
    assert.equal(fake.platform.isNePlaying(), true);
    assert.equal(session.state.playing, false, '外部恢复网易云后应自动暂停 QQ，避免双响');
    assert.equal(afterNe.json.qq.playing && afterNe.json.ne.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('soundSourceText').textContent"), '电脑正在播放：网易云');
    assert.equal(session.state.docId, docBefore);
    assert.equal(session.navigateCalls.length, 1);
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
  } finally {
    try { if (browser) await browser.close(); } catch {}
    try { if (preview && preview.ok) await preview.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
