'use strict';

// 播放列表自动定位当前歌曲 + 多设备状态同步提速。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function installScrollTrace(browser) {
  await browser.evalJs(`(() => {
    window.__scrollTrace = [];
    if (window.__scrollTraceHandler) window.removeEventListener('scroll', window.__scrollTraceHandler);
    window.__scrollTraceHandler = () => {
      const y = window.scrollY;
      const trace = window.__scrollTrace;
      if (!trace.length || Math.abs(y - trace[trace.length - 1]) > 0.5) trace.push(y);
    };
    window.addEventListener('scroll', window.__scrollTraceHandler, { passive: true });
  })()`);
}

async function resetScrollTrace(browser) {
  await browser.evalJs('window.__scrollTrace = []');
}

async function readScrollTrace(browser) {
  return browser.evalJs('window.__scrollTrace || []');
}

async function waitScrollSettled(browser, timeoutMs = 2500) {
  await browser.waitFor('windowScrollAnim === null', timeoutMs);
  await sleep(40);
}

function assertAnimatedScroll(trace, finalY, label) {
  assert.ok(trace.length >= 5, `${label}：滚动应分多帧完成而不是瞬间跳转：${JSON.stringify(trace)}`);
  const intermediate = trace.filter(y => y > 1 && y < finalY - 1);
  assert.ok(intermediate.length >= 3, `${label}：应观察到中间滚动位置：${JSON.stringify(trace)}`);
  let maxStep = 0;
  for (let i = 1; i < trace.length; i++) maxStep = Math.max(maxStep, Math.abs(trace[i] - trace[i - 1]));
  assert.ok(maxStep < finalY * 0.55, `${label}：单帧不应跨过大部分距离：${JSON.stringify({ trace, maxStep, finalY })}`);
}

async function pair(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = '${PAIR_CODE}';
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
}

test('播放列表：切入时自动滚到当前播放歌曲，再次打开也会定位，轮询更新不拉走页面', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);

    // 当前播放队列中第 25 首：靠近长列表底部。
    const target = fx.model.queues.qq[24];
    fx.model.ne.playing = false;
    fx.model.ne.status = 'Paused';
    fx.applyTrack('qq', target);
    fx.model.qq.queueIndex = 24;
    await browser.evalJs('tick(true)');
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(target.name)}`);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");

    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(40);
    await installScrollTrace(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36 && document.querySelector('#results .queue-item.current')?.dataset.index === '24'");
    await waitScrollSettled(browser);
    const opened = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item.current').getBoundingClientRect();
      const top = document.querySelector('.top').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const headerBottom = Math.max(top.bottom, search.bottom);
      return { scrollY: window.scrollY, row: { top: row.top, bottom: row.bottom }, headerBottom, dockTop: dock.top, innerHeight };
    })()`);
    assert.ok(opened.scrollY > 300, `长队列切入应自动滚动到当前歌曲：${JSON.stringify(opened)}`);
    assert.ok(opened.row.top >= opened.headerBottom, `当前歌曲不应被冻结的顶栏和搜索框遮住：${JSON.stringify(opened)}`);
    assert.ok(opened.row.bottom <= opened.dockTop, `当前歌曲不应被底部播放坞遮住：${JSON.stringify(opened)}`);
    assert.ok(Math.abs((opened.row.top + opened.row.bottom) / 2 - (opened.headerBottom + opened.dockTop) / 2) <= 40,
      `当前歌曲应位于可见区域中间附近：${JSON.stringify(opened)}`);
    assertAnimatedScroll(await readScrollTrace(browser), opened.scrollY, '切入播放列表');

    // 手动滚回顶部后再次点开播放列表，同样平滑回到当前曲目位置。
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(80);
    await resetScrollTrace(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("window.scrollY > 300 && document.querySelectorAll('#results .queue-item').length === 36 && document.querySelector('#results .queue-item.current')?.dataset.index === '24'");
    await waitScrollSettled(browser);
    const reopened = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item.current').getBoundingClientRect();
      const top = document.querySelector('.top').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return { scrollY: window.scrollY, rowTop: row.top, rowBottom: row.bottom, headerBottom: Math.max(top.bottom, search.bottom), dockTop: dock.top };
    })()`);
    assert.ok(reopened.rowTop >= reopened.headerBottom && reopened.rowBottom <= reopened.dockTop,
      `再次打开播放列表仍应定位到当前歌曲：${JSON.stringify(reopened)}`);
    assertAnimatedScroll(await readScrollTrace(browser), reopened.scrollY, '再次打开播放列表');

    // 停在播放列表时其他端切到同一播放器的另一首歌：先留反应时间，再平滑跟随到新的当前歌曲。
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(80);
    await resetScrollTrace(browser);
    const next = fx.model.queues.qq[25];
    fx.applyTrack('qq', next);
    fx.model.qq.queueIndex = 25;
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '25'");
    const beforeFollow = await browser.evalJs('window.scrollY');
    assert.ok(Math.abs(beforeFollow) <= 2, `刚切歌时应留出反应时间，不立即跳页：${beforeFollow}`);
    await browser.waitFor("window.scrollY > 300", 2000);
    await waitScrollSettled(browser);
    const followed = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item.current').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return { scrollY: window.scrollY, rowTop: row.top, rowBottom: row.bottom, headerBottom: search.bottom, dockTop: dock.top };
    })()`);
    assert.ok(followed.rowTop >= followed.headerBottom && followed.rowBottom <= followed.dockTop,
      `同播放器切歌后应自动跟随并避开冻结栏和播放坞：${JSON.stringify(followed)}`);
    assertAnimatedScroll(await readScrollTrace(browser), followed.scrollY, '自动跟随切歌');

    // 宽屏两栏下同样把当前歌曲平滑带入视口。
    await browser.setViewport(1280, 900, false);
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(100);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36 && document.querySelector('#results .queue-item.current')?.dataset.index === '25'");
    await browser.waitFor("window.scrollY > 200", 2000);
    await waitScrollSettled(browser);
    const desktop = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item.current').getBoundingClientRect();
      return { scrollY: window.scrollY, top: row.top, bottom: row.bottom, innerHeight, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`);
    assert.ok(desktop.top >= 0 && desktop.bottom <= desktop.innerHeight, `宽屏当前歌曲应在视口内：${JSON.stringify(desktop)}`);
    assert.equal(desktop.overflowX, 0);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('播放列表跟随：仅同一播放器且未捕捉到拖动/触摸等操作时跟随其他端切歌', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);
    fx.model.ne.playing = false;
    fx.model.ne.status = 'Paused';
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    fx.model.qq.queueIndex = 0;
    await browser.evalJs('tick(true)');
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await browser.evalJs('window.scrollTo(0, 0)');
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36 && document.querySelector('#results .queue-item.current')?.dataset.index === '0'");
    await sleep(80);

    // 1) 触摸按住期间其他端切歌：不跟随。
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 4, y: 300, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await browser.waitFor('activeTouchCount > 0');
    fx.applyTrack('qq', fx.model.queues.qq[10]);
    fx.model.qq.queueIndex = 10;
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '10'");
    await sleep(650);
    const duringTouch = await browser.evalJs('window.scrollY');
    assert.ok(Math.abs(duringTouch) <= 2, `触摸操作期间不应自动跳转：${duringTouch}`);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await browser.waitFor('activeTouchCount === 0');
    await sleep(100);

    // 2) 松开后其他端再切歌：自动跟随到新的当前歌曲。
    fx.applyTrack('qq', fx.model.queues.qq[30]);
    fx.model.qq.queueIndex = 30;
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '30'");
    await browser.waitFor("window.scrollY > 300", 2000);
    await waitScrollSettled(browser);
    const followed = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item.current').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return { scrollY: window.scrollY, rowTop: row.top, rowBottom: row.bottom, headerBottom: search.bottom, dockTop: dock.top };
    })()`);
    assert.ok(followed.rowTop >= followed.headerBottom && followed.rowBottom <= followed.dockTop,
      `无操作时应跟随到当前歌曲：${JSON.stringify(followed)}`);

    // 3) 正在拖动队列排序把手时其他端切歌：不跟随，松手后也不补跳。
    const dragPoint = await browser.evalJs(`(() => {
      const h = document.querySelector('#results .queue-item[data-index="30"] .queue-drag').getBoundingClientRect();
      return { x: h.left + h.width / 2, y: h.top + h.height / 2 };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragPoint.x, y: dragPoint.y });
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragPoint.x, y: dragPoint.y, button: 'left', clickCount: 1 });
    await browser.waitFor('Boolean(queueReorder)');
    const scrollBeforeDragChange = await browser.evalJs('window.scrollY');
    fx.applyTrack('qq', fx.model.queues.qq[12]);
    fx.model.qq.queueIndex = 12;
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '12'");
    await sleep(650);
    const duringDrag = await browser.evalJs('window.scrollY');
    assert.ok(Math.abs(duringDrag - scrollBeforeDragChange) <= 2, `拖动排序期间不应跳转：${duringDrag} vs ${scrollBeforeDragChange}`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragPoint.x, y: dragPoint.y, button: 'left', clickCount: 1 });
    await browser.waitFor('!queueReorder');
    await sleep(500);
    assert.ok(Math.abs((await browser.evalJs('window.scrollY')) - scrollBeforeDragChange) <= 2, '松手后不应补跳到拖动期间切到的歌曲');

    // 4) 浏览器停在 QQ 播放列表，但手机切到网易云歌曲（不同播放器）：不跟随 QQ 队列位置。
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(80);
    fx.applyTrack('ne', fx.model.queues.ne[0]);
    fx.model.qq.queueIndex = 20;
    await browser.evalJs('tick(true)');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '20'");
    assert.equal(await browser.evalJs('playTarget'), 'ne');
    await sleep(650);
    const otherPlayer = await browser.evalJs('window.scrollY');
    assert.ok(Math.abs(otherPlayer) <= 2, `不同播放器切歌不应拉走当前 QQ 队列页面：${otherPlayer}`);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('播放列表平滑滚动：减少动态效果时直接定位，用户操作时立即让位', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);
    fx.model.ne.playing = false;
    fx.model.ne.status = 'Paused';
    fx.applyTrack('qq', fx.model.queues.qq[24]);
    fx.model.qq.queueIndex = 24;
    await browser.evalJs('tick(true)');
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");

    // 减少动态效果：不播放滚动动画，直接到当前歌曲位置。
    await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(60);
    await installScrollTrace(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36 && document.querySelector('#results .queue-item.current')?.dataset.index === '24'");
    await browser.waitFor('window.scrollY > 300', 1500);
    const reducedTrace = await readScrollTrace(browser);
    assert.ok(reducedTrace.length <= 2, `减少动态效果时不应播放滚动动画：${JSON.stringify(reducedTrace)}`);
    await browser.send('Emulation.setEmulatedMedia', { features: [] });

    // 用户滚轮/触摸操作发生时，自动滚动立即停止，不再继续拉走页面。
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(80);
    await installScrollTrace(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("windowScrollAnim !== null && window.scrollY > 10", 2000);
    await browser.evalJs("window.dispatchEvent(new WheelEvent('wheel', { deltaY: 12 }))");
    const stoppedAt = await browser.evalJs('window.scrollY');
    await sleep(220);
    const afterStop = await browser.evalJs('window.scrollY');
    assert.equal(await browser.evalJs('windowScrollAnim === null'), true, '用户操作后应取消自动滚动');
    assert.ok(Math.abs(afterStop - stoppedAt) <= 2, `用户操作后自动滚动应停止：${stoppedAt} -> ${afterStop}`);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('多设备同步：另一台设备切歌后，当前网页在 2.5 秒内跟上（含非 QQ 网页播放器场景）', { timeout: 30000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  // 模拟 QQ 网页播放器未启用/未运行，走较慢的兜底轮询；优化后仍需快速同步。
  fx.model.qq.ok = false;
  fx.model.qq.web = false;
  fx.model.qq.running = false;
  fx.model.qq.known = false;
  fx.model.qq.playing = false;
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);
    await sleep(120);

    const next = fx.model.queues.ne[1];
    const changedAt = Date.now();
    fx.applyTrack('ne', next);
    fx.model.ne.queueIndex = 1;
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(next.name)}`, 2500);
    const elapsed = Date.now() - changedAt;
    assert.ok(elapsed < 2500, `另一设备切歌后同步耗时过长：${elapsed}ms`);
    assert.equal(await browser.evalJs("document.getElementById('soundSource').dataset.source"), 'ne');

    // 再次切歌（暂停/继续）也能很快反映；同时验证轮询在合理间隔内持续请求状态。
    await sleep(100);
    const beforeCalls = fx.calls.filter(c => c.path === '/api/state').length;
    fx.model.ne.playing = false;
    fx.model.ne.status = 'Paused';
    const pausedAt = Date.now();
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'", 2500);
    const pausedElapsed = Date.now() - pausedAt;
    assert.ok(pausedElapsed < 2500, `另一设备暂停后同步耗时过长：${pausedElapsed}ms`);
    assert.ok(fx.calls.filter(c => c.path === '/api/state').length > beforeCalls);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
