'use strict';

// 独立验收返修回归：F1 首次状态前禁用/读取中、F2 旧状态响应作废与不阻塞新鲜读取、
// F3 中间宽度播放坞贴合、F4/F5 文案去重与对比度、F6 弹层焦点/桌面播控入口、F7 320 行内错误。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pairOnce(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = '${PAIR_CODE}';
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor("document.getElementById('pair').hidden");
}

async function reloadPage(browser) {
  await browser.send('Page.reload');
  await browser.waitFor("document.readyState === 'complete'");
}

async function centerOf(browser, selector) {
  return browser.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
  })()`);
}

async function touchStartAt(browser, point) {
  await browser.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }]
  });
  await sleep(45);
}

async function touchEnd(browser) {
  await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(60);
}

async function touchTapSel(browser, selector) {
  const c = await centerOf(browser, selector);
  assert.ok(c, `not tappable: ${selector}`);
  await touchStartAt(browser, c);
  await touchEnd(browser);
}

async function setViewport(browser, width, height, mobile) {
  await browser.setViewport(width, height, mobile);
  await sleep(100);
}

async function waitStateCall(fx, predicate, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fx.calls.some(predicate)) return true;
    await sleep(20);
  }
  return false;
}

function holdNextState(fx) {
  let held = null;
  let releaseResolve = null;
  let armed = true;
  fx.setStateHandler(async (snap, call) => {
    if (!armed) return;
    armed = false;
    held = { snap, call };
    await new Promise(resolve => { releaseResolve = resolve; });
  });
  return {
    get held() { return held; },
    release() {
      if (releaseResolve) {
        const fn = releaseResolve;
        releaseResolve = null;
        fn();
      }
    },
    stop() {
      fx.setStateHandler(null);
      fx.state.delayMs = 0;
    }
  };
}

async function waitHeld(holder, timeout = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (holder.held) return holder.held;
    await sleep(20);
  }
  throw new Error('state request was not held');
}

async function searchAndOpenPlaylist(browser, platform, q = '歌单') {
  await browser.evalJs(`document.querySelector('.tab[data-platform="${platform}"]').click()`);
  await browser.waitFor(`document.querySelector('.tab.on')?.dataset.platform === '${platform}'`);
  await browser.evalJs(`(() => {
    document.getElementById('q').value = ${JSON.stringify(q)};
    document.getElementById('search').click();
  })()`);
  await browser.waitFor("document.getElementById('results').getAttribute('aria-busy') === 'false' && document.querySelector('#results .card')");
  await browser.evalJs("document.querySelector('#results .card').click()");
  await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length > 0");
}

async function tick(browser) {
  await browser.evalJs('tick(true)');
  await sleep(90);
}

test('F1 首次可信状态前显示读取并禁用记忆来源播控；新鲜状态实际播放优先；双暂停沿用上次来源；重新配对同样安全', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await pairOnce(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    // 1) 重开页面：记住 ne，实际 QQ 在播；首次 state 延迟 1.5s，期间界面读取中、控件全禁用且不发请求。
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    await browser.evalJs("localStorage.setItem('playSource', 'ne')");
    fx.setStateDelay(1500);
    await reloadPage(browser);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('toggle') !== null");
    const early1 = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      artist: document.getElementById('artist').textContent,
      badge: document.getElementById('badge').textContent,
      sourceText: document.getElementById('soundSourceText').textContent,
      source: document.getElementById('soundSource').dataset.source,
      target: document.getElementById('playerDock').dataset.target,
      dockBusy: document.getElementById('playerDock').getAttribute('aria-busy'),
      toggleDisabled: document.getElementById('toggle').disabled,
      prevDisabled: document.getElementById('prev').disabled,
      nextDisabled: document.getElementById('next').disabled,
      seekDisabled: document.getElementById('seek').disabled,
      modeDisabled: document.getElementById('mode').disabled,
      favHidden: document.getElementById('fav').hidden,
      volHidden: document.getElementById('volWrap').hidden,
      stored: localStorage.getItem('playSource')
    }))()`);
    assert.match(early1.song, /正在读取/, `首次状态前应显示正在读取而不是未在播：${JSON.stringify(early1)}`);
    assert.match(early1.sourceText, /正在读取/);
    assert.notEqual(early1.song, '未在播放');
    assert.equal(early1.target, 'none');
    assert.equal(early1.toggleDisabled, true);
    assert.equal(early1.prevDisabled, true);
    assert.equal(early1.nextDisabled, true);
    assert.equal(early1.seekDisabled, true);
    assert.equal(early1.modeDisabled, true);
    assert.equal(early1.favHidden, true);
    assert.equal(early1.volHidden, true);
    assert.equal(early1.dockBusy, 'true');
    const earlyCallStart = fx.calls.length;
    // 真实触摸禁用按钮、拖动禁用进度条；打开更多面板后点模式/音量/喜欢也不得发请求。
    await touchTapSel(browser, '#toggle');
    await touchTapSel(browser, '#prev');
    await touchTapSel(browser, '#next');
    const seekBefore = await browser.evalJs(`(() => { const s = document.getElementById('seek'); const r = s.getBoundingClientRect(); return { left: r.left, width: r.width, y: r.top + r.height / 2 }; })()`);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(seekBefore.left + seekBefore.width * 0.2), y: Math.round(seekBefore.y), id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(seekBefore.left + seekBefore.width * 0.8), y: Math.round(seekBefore.y), id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await touchEnd(browser);
    await browser.evalJs("document.getElementById('more').click()");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('mode').click();
      document.getElementById('volUp').click();
      document.getElementById('volDown').click();
      document.getElementById('fav').click();
    })()`);
    await browser.evalJs('closeSheet()');
    await sleep(150);
    const earlyPosts1 = fx.calls.slice(earlyCallStart).filter(c => c.method === 'POST' && /\/(act|seek|play|queue)$/.test(c.path));
    assert.deepEqual(earlyPosts1.map(c => c.body), [], `首次状态确认前不得用记忆来源发播控/拖动请求：${JSON.stringify(earlyPosts1)}`);

    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('badge').textContent === '播放中'", 4000);
    const afterFresh1 = await browser.evalJs(`(() => ({
      target: document.getElementById('playerDock').dataset.target,
      stored: localStorage.getItem('playSource'),
      toggleDisabled: document.getElementById('toggle').disabled,
      seekDisabled: document.getElementById('seek').disabled,
      dockBusy: document.getElementById('playerDock').getAttribute('aria-busy')
    }))()`);
    assert.equal(afterFresh1.target, 'qq');
    assert.equal(afterFresh1.stored, 'qq', '新鲜状态实际在播 QQ 时优先取它并更新持久记忆');
    assert.equal(afterFresh1.toggleDisabled, false);
    assert.equal(afterFresh1.seekDisabled, false);
    assert.equal(afterFresh1.dockBusy, 'false');
    fx.setStateDelay(0);

    // 2) 双方都暂停 + 记住 qq：重开先读取禁用，首次状态回来后仍恢复上次 qq 来源并只控制 qq。
    fx.model.ne.playing = false; fx.model.ne.status = 'Paused';
    fx.model.qq.playing = false; fx.model.qq.status = 'Paused';
    await browser.evalJs("localStorage.setItem('playSource', 'qq')");
    fx.setStateDelay(1200);
    await reloadPage(browser);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('toggle') !== null");
    assert.match(await browser.evalJs("document.getElementById('song').textContent"), /正在读取/);
    assert.equal(await browser.evalJs("document.getElementById('toggle').disabled"), true);
    const early2Start = fx.calls.length;
    await touchTapSel(browser, '#toggle');
    await sleep(120);
    assert.equal(fx.calls.slice(early2Start).filter(c => c.method === 'POST' && c.path === '/api/act').length, 0);
    await browser.waitFor("document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('badge').textContent === '已暂停' && document.getElementById('playerDock').dataset.target === 'qq'", 4000);
    assert.equal(await browser.evalJs("localStorage.getItem('playSource')"), 'qq');
    assert.equal(await browser.evalJs("document.getElementById('toggle').disabled"), false);
    const actBefore2 = fx.calls.length;
    await touchTapSel(browser, '#toggle');
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    await sleep(120);
    const acts2 = fx.calls.slice(actBefore2).filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.equal(acts2.length, 1);
    assert.deepEqual(acts2[0].body, { platform: 'qq', action: 'toggle' });
    assert.equal(fx.model.qq.playing, true);
    assert.equal(fx.model.ne.playing, false);
    fx.setStateDelay(0);

    // 3) 重新配对：无 token 打开页面走配对，配对数后首次 state 仍延迟；不得在读取期间用记忆 ne 触控或发请求。
    await browser.evalJs("localStorage.removeItem('token'); localStorage.setItem('playSource', 'ne')");
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    fx.setStateDelay(1300);
    await reloadPage(browser);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('toggle') !== null");
    assert.match(await browser.evalJs("document.getElementById('song').textContent"), /正在读取/);
    assert.equal(await browser.evalJs("document.getElementById('toggle').disabled"), true);
    const early3Start = fx.calls.length;
    await touchTapSel(browser, '#toggle');
    await sleep(120);
    assert.equal(fx.calls.slice(early3Start).filter(c => c.method === 'POST' && /\/(act|seek)$/.test(c.path)).length, 0, '重新配对后首次状态前不得发播控');
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('badge').textContent === '播放中'", 4000);
    assert.equal(await browser.evalJs("document.getElementById('playerDock').dataset.target"), 'qq');
    assert.equal(await browser.evalJs("localStorage.getItem('playSource')"), 'qq');
    assert.equal(await browser.evalJs("document.getElementById('toggle').disabled"), false);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('F2 双向慢轮询旧快照作废且不阻塞新鲜读取；拖动跨轮询与触摸窗口请求正确源；外部换源仍更新；失败不假成功', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await pairOnce(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）' && document.getElementById('badge').textContent === '播放中'");

    // A) NE -> QQ：动作前发出的慢 /api/state（NE 在播）被挂在半路；显式点 QQ 歌单成功后必须立刻发新鲜读取且不被旧快照覆盖。
    await searchAndOpenPlaylist(browser, 'qq', '歌单');
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 6");
    const nePosBefore = fx.model.ne.position;
    const holderA = holdNextState(fx);
    await browser.evalJs("(() => { tick(false); return true; })()");
    const heldA = await waitHeld(holderA);
    assert.equal(heldA.snap.ne.playing, true);
    assert.equal(heldA.snap.qq.playing, false);
    const beforePlayA = fx.calls.length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.getElementById('playerDock').dataset.target === 'qq' && document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('badge').textContent === '播放中'", 1800);
    const freshStateA = fx.calls.slice(beforePlayA).filter(c => c.path === '/api/state');
    assert.ok(freshStateA.length >= 1, '显式播放成功后必须立即发新鲜 /api/state，不能被旧轮询阻塞');
    assert.equal(await browser.evalJs("localStorage.getItem('playSource')"), 'qq');
    assert.equal(await browser.evalJs("playTarget"), 'qq');

    // 手指按住进度条拖动到约 70%，期间放回旧 NE 快照；旧响应必须被丢弃、预览不回弹、目标不变。
    const seekRect = await browser.evalJs(`(() => { const s = document.getElementById('seek'); const r = s.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, max: Number(s.max), disabled: s.disabled }; })()`);
    assert.equal(seekRect.disabled, false);
    const y = Math.round(seekRect.top + seekRect.height / 2);
    const x0 = Math.round(seekRect.left + seekRect.width * 0.2);
    const x1 = Math.round(seekRect.left + seekRect.width * 0.7);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await sleep(45);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await sleep(80);
    const previewMid = await browser.evalJs("({ value: Number(document.getElementById('seek').value), pos: document.getElementById('pos').textContent })");
    fx.state.delayMs = 150;
    holderA.release();
    await sleep(380);
    const duringStaleDrag = await browser.evalJs(`(() => ({
      value: Number(document.getElementById('seek').value),
      pos: document.getElementById('pos').textContent,
      target: document.getElementById('playerDock').dataset.target,
      source: document.getElementById('soundSource').dataset.source,
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      stored: localStorage.getItem('playSource')
    }))()`);
    assert.equal(duringStaleDrag.value, previewMid.value, '拖动中旧快照不得重置进度预览');
    assert.equal(duringStaleDrag.pos, previewMid.pos);
    assert.equal(duringStaleDrag.target, 'qq');
    assert.equal(duringStaleDrag.source, 'qq');
    assert.equal(duringStaleDrag.song, '夜航（模拟曲目）');
    assert.equal(duringStaleDrag.badge, '播放中');
    assert.equal(duringStaleDrag.stored, 'qq');
    const beforeSeekCommit = fx.calls.length;
    await touchEnd(browser);
    await waitStateCall(fx, c => c.method === 'POST' && c.path === '/api/seek', 2500);
    await sleep(250);
    const seekBody = fx.calls.filter(c => c.method === 'POST' && c.path === '/api/seek').at(-1)?.body;
    assert.ok(seekBody, '松手后应发 /api/seek');
    assert.equal(seekBody.platform, 'qq', `拖动提交必须发到拖动开始目标 QQ：${JSON.stringify(seekBody)}`);
    assert.ok(Math.abs(seekBody.position - Math.round(seekRect.max * 0.7)) <= Math.max(8, seekRect.max * 0.08), `拖动位置异常：${JSON.stringify(seekBody)} expected ~${Math.round(seekRect.max * 0.7)}`);
    assert.equal(fx.model.ne.position, nePosBefore, '旧来源进度不得被误改');
    assert.ok(fx.calls.slice(beforeSeekCommit).filter(c => c.path === '/api/seek').length === 1);
    holderA.stop();
    await sleep(120);

    // B) 反向 QQ -> NE：QQ 在播时点网易云歌单 Songs；动作前的旧 QQ 快照返回时用户正按住播放键，随后松手必须只控制 NE。
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    fx.model.ne.playing = false; fx.model.ne.status = 'Paused';
    await tick(browser);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('playerDock').dataset.target === 'qq'");
    await searchAndOpenPlaylist(browser, 'ne', '歌单');
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length >= 8");
    const holderB = holdNextState(fx);
    await browser.evalJs("(() => { tick(false); return true; })()");
    const heldB = await waitHeld(holderB);
    assert.equal(heldB.snap.qq.playing, true);
    assert.equal(heldB.snap.ne.playing, false);
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"1\"]').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('song').textContent === '雨停以后（模拟曲目）' && document.getElementById('badge').textContent === '播放中'", 1800);
    assert.equal(await browser.evalJs("localStorage.getItem('playSource')"), 'ne');
    const togglePoint = await centerOf(browser, '#toggle');
    await touchStartAt(browser, togglePoint);
    fx.state.delayMs = 150;
    holderB.release();
    await sleep(380);
    const duringStaleTouch = await browser.evalJs(`(() => ({
      target: document.getElementById('playerDock').dataset.target,
      source: document.getElementById('soundSource').dataset.source,
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      stored: localStorage.getItem('playSource'),
      toggleText: document.getElementById('toggle').textContent
    }))()`);
    assert.equal(duringStaleTouch.target, 'ne');
    assert.equal(duringStaleTouch.source, 'ne');
    assert.equal(duringStaleTouch.song, '雨停以后（模拟曲目）');
    assert.equal(duringStaleTouch.badge, '播放中');
    assert.equal(duringStaleTouch.stored, 'ne');
    const beforeTouchAct = fx.calls.length;
    await touchEnd(browser);
    await waitStateCall(fx, c => c.method === 'POST' && c.path === '/api/act', 2500);
    await sleep(250);
    const touchActs = fx.calls.slice(beforeTouchAct).filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.equal(touchActs.length, 1);
    assert.deepEqual(touchActs[0].body, { platform: 'ne', action: 'toggle' });
    assert.equal(fx.model.ne.playing, false);
    assert.equal(fx.model.qq.playing, false);
    holderB.stop();
    await sleep(100);

    // C) 真实外部换源仍可更新目标/持久记忆（不能被版本号/作废机制永久钉死）。
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    fx.model.qq.queueIndex = 0;
    await browser.evalJs("(() => { tick(false); return true; })()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('playerDock').dataset.target === 'qq' && document.getElementById('song').textContent === '夜航（模拟曲目）'", 2500);
    assert.equal(await browser.evalJs("localStorage.getItem('playSource')"), 'qq');

    // D) 显式播放失败不假成功：回到 NE 播放，点 QQ 歌单曲目失败后目标/记忆/旧坞保持 NE，不写 QQ。
    fx.applyTrack('ne', fx.model.queues.ne[0]);
    await tick(browser);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'ne' && document.getElementById('playerDock').dataset.target === 'ne'");
    await searchAndOpenPlaylist(browser, 'qq', '歌单');
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length === 6");
    fx.setPlayHandler(async () => ({ delayMs: 350, fail: true, message: '模拟点播失败：电脑没有确认开始播放' }));
    const beforeFail = fx.calls.length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor("document.querySelector('#detail .songlist li[data-index=\"0\"] .retry-btn') && document.getElementById('playStatus').textContent.includes('模拟点播失败')", 3000);
    await sleep(200);
    const afterFail = await browser.evalJs(`(() => ({
      target: document.getElementById('playerDock').dataset.target,
      source: document.getElementById('soundSource').dataset.source,
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      stored: localStorage.getItem('playSource'),
      playTarget
    }))()`);
    assert.equal(afterFail.target, 'ne');
    assert.equal(afterFail.source, 'ne');
    assert.equal(afterFail.song, '海风信号（模拟曲目）');
    assert.equal(afterFail.badge, '播放中');
    assert.equal(afterFail.stored, 'ne');
    assert.equal(afterFail.playTarget, 'ne');
    assert.equal(fx.model.qq.playing, false);
    assert.equal(fx.model.ne.playing, true);
    assert.equal(fx.calls.slice(beforeFail).filter(c => c.method === 'POST' && c.path === '/api/play').length, 1);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('F3 中间宽度 561–899px 播放坞贴合内容列且常用触控不缩小', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await pairOnce(browser);
    for (const [w, h] of [[844, 390], [800, 700], [600, 700]]) {
      await setViewport(browser, w, h, false);
      await sleep(120);
      const m = await browser.evalJs(`(() => {
        const app = document.getElementById('app').getBoundingClientRect();
        const dock = document.getElementById('playerDock').getBoundingClientRect();
        const size = id => { const r = document.getElementById(id).getBoundingClientRect(); return { w: r.width, h: r.height }; };
        return {
          viewport: { w: innerWidth, h: innerHeight },
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          app: { left: app.left, right: app.right, width: app.width },
          dock: { left: dock.left, right: dock.right, width: dock.width, height: dock.height },
          toggle: size('toggle'), prev: size('prev'), next: size('next'), more: size('more'),
          seek: size('seek'), search: size('search')
        };
      })()`);
      assert.equal(m.overflowX, 0);
      assert.ok(m.dock.width <= 560 + 1, `${w}x${h} 播放坞过宽 ${JSON.stringify(m.dock)}`);
      assert.ok(Math.abs(m.dock.width - m.app.width) <= 1, `${w}x${h} 播放坞应与内容列同宽：dock ${m.dock.width} app ${m.app.width}`);
      assert.ok(Math.abs(m.dock.left - m.app.left) <= 1, `${w}x${h} 播放坞应与内容列左对齐：${JSON.stringify({ dock: m.dock, app: m.app })}`);
      assert.ok(m.dock.height >= 160 && m.dock.height <= 184);
      assert.ok(m.toggle.w >= 60 && m.toggle.h >= 52, `播放键被缩小 ${JSON.stringify(m.toggle)}`);
      for (const [name, s] of [['prev', m.prev], ['next', m.next], ['more', m.more], ['seek', m.seek], ['search', m.search]]) {
        assert.ok(s.w >= 44 && s.h >= 44, `${w}x${h} ${name} 触控被缩小：${JSON.stringify(s)}`);
      }
    }
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('F4/F5 步骤标题去重、320 重开简短不截断、输入占位文字达 AA 对比度', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await setViewport(browser, 320, 568, true);
    await pairOnce(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    // 首播步骤弹层只留一个可见标题，正文/步骤仍完整。
    fx.model.ne.playing = false; fx.model.ne.status = 'Paused';
    Object.assign(fx.model.qq, {
      ok: true, web: true, running: true, loggedIn: true, loginRequired: false,
      firstPlayRequired: true, known: false, title: '', artist: '', mid: '', playing: false,
      status: 'Unknown', position: 0, duration: 0, seekable: false, transport: false,
      code: 'no-track', error: '尚未选择 QQ 音乐歌曲'
    });
    await tick(browser);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("!document.getElementById('qqGuide').hidden && document.getElementById('qqGuide').dataset.kind === 'firstplay'");
    await browser.evalJs("document.getElementById('qqGuideMore').click()");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const guideSheet = await browser.evalJs(`(() => {
      const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      return {
        headings: [...document.querySelectorAll('#sheet h2, #sheet h3')].filter(visible).map(el => el.textContent),
        sheetTitle: document.getElementById('sheetTitle').textContent,
        lead: (document.querySelector('#sheet .guide-lead') || {}).textContent || '',
        steps: document.querySelectorAll('#sheet .guide-steps li').length
      };
    })()`);
    assert.equal(guideSheet.headings.length, 1, `步骤弹层标题应只出现一次：${JSON.stringify(guideSheet)}`);
    assert.match(guideSheet.lead, /浏览器只允许官网窗口首次手动启动/);
    assert.ok(guideSheet.steps >= 0);
    await browser.evalJs('closeSheet()');
    await sleep(80);

    // 320 重开条：标题不截断、按钮短文案无缺空格，步骤弹层标题去重。
    fx.setCaps(() => {
      return {
        ok: true, chrome: true, os: 'win32',
        alger: { bridged: false, windowReady: false, loggedIn: false, enabled: false, connected: false },
        ne: { webPlayer: true, bridged: false, loggedIn: false, transport: false, status: true, timeline: true, seek: true, mode: true, queue: true, volume: true, favorite: true, accountPlaylists: true, playlistPlay: true, playlistOpen: true },
        qq: { webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true, mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true, volume: true, favorite: true, loggedIn: null },
        reopen: { supported: true, sources: ['netease', 'qq'] }
      };
    });
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    await tick(browser);
    Object.assign(fx.model.qq, { ok: false, running: false, known: true, web: true, playing: false, status: 'Unknown', transport: false, code: 'player-not-running', error: '专用有界面 QQ 播放器未运行' });
    await tick(browser);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click(); window.scrollTo(0,0)");
    await browser.waitFor("!document.getElementById('playerReopen').hidden");
    const reopenUi = await browser.evalJs(`(() => {
      const title = document.getElementById('playerReopenTitle');
      const btn = document.getElementById('playerReopenBtn');
      const guide = document.getElementById('playerReopen').getBoundingClientRect();
      return {
        title: title.textContent,
        titleClipped: title.scrollHeight > title.clientHeight + 1,
        btnText: btn.textContent.trim(),
        btnHex: btn.getBoundingClientRect().width + 'x' + btn.getBoundingClientRect().height,
        guideH: guide.height,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        leadText: document.getElementById('playerReopenDetails').textContent
      };
    })()`);
    assert.equal(reopenUi.titleClipped, false, `320 重开标题被截断：${JSON.stringify(reopenUi)}`);
    assert.equal(/重开QQ/.test(reopenUi.btnText), false, `重开按钮缺空格或过长：${reopenUi.btnText}`);
    assert.match(reopenUi.btnText, /重开/);
    assert.ok(reopenUi.guideH <= 72);
    assert.equal(reopenUi.overflowX, 0);
    assert.equal(/上的QQ/.test(reopenUi.leadText), false, `重开说明缺空格：${reopenUi.leadText}`);
    await browser.evalJs("document.getElementById('playerReopenMore').click()");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const reopenHeadings = await browser.evalJs(`(() => [...document.querySelectorAll('#sheet h2, #sheet h3')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map(el => el.textContent))()`);
    assert.equal(reopenHeadings.length, 1, `重开步骤弹层标题重复：${JSON.stringify(reopenHeadings)}`);
    await browser.evalJs('closeSheet()');

    // 搜索/配对占位文字对比度 >= 4.5:1。
    const contrastInfo = await browser.evalJs(`(() => {
      const lum = rgb => { const [r, g, b] = rgb.map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const parse = s => s.match(/\\d+/g).slice(0, 3).map(Number);
      const contrast = (a, b) => { const L1 = lum(parse(a)), L2 = lum(parse(b)); return Math.round(((Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)) * 100) / 100; };
      const read = id => { const el = document.getElementById(id); const color = getComputedStyle(el, '::placeholder').color; const bg = getComputedStyle(el).backgroundColor; return { color, bg, contrast: contrast(color, bg) }; };
      return { q: read('q'), code: read('code') };
    })()`);
    assert.ok(contrastInfo.q.contrast >= 4.5, `搜索占位对比度不足：${JSON.stringify(contrastInfo.q)}`);
    assert.ok(contrastInfo.code.contrast >= 4.5, `配对占位对比度不足：${JSON.stringify(contrastInfo.code)}`);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('F6 弹层 Tab 圈闭、锁背景滚动、关闭返回；桌面长列表前有易达播放键盘入口且手机顺序保持', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await pairOnce(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    // 弹层焦点圈闭 + 背景滚动锁 + Esc 返回原按钮。
    await browser.evalJs("document.getElementById('more').focus(); document.getElementById('more').click()");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const opened = await browser.evalJs(`(() => ({
      active: document.activeElement?.id,
      inSheet: document.getElementById('sheet').contains(document.activeElement),
      bodyOverflow: getComputedStyle(document.body).overflow
    }))()`);
    assert.equal(opened.active, 'sheetClose');
    assert.equal(opened.inSheet, true);
    assert.equal(opened.bodyOverflow, 'hidden', '弹层打开时背景应锁滚动');
    const tabSeq = [];
    for (let i = 0; i < 7; i++) {
      await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 0 });
      await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 0 });
      await sleep(25);
      tabSeq.push(await browser.evalJs(`(() => { const el = document.activeElement; return { id: el?.id || '', tag: el?.tagName, inSheet: document.getElementById('sheet').contains(el) }; })()`));
    }
    assert.ok(tabSeq.every(x => x.inSheet), `Tab 焦点逃出弹层：${JSON.stringify(tabSeq)}`);
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await browser.waitFor("document.getElementById('sheet').hidden");
    const closed = await browser.evalJs(`(() => ({
      active: document.activeElement?.id,
      bodyOverflow: getComputedStyle(document.body).overflow
    }))()`);
    assert.equal(closed.active, 'more', '关闭弹层后焦点应返回触发按钮');
    assert.notEqual(closed.bodyOverflow, 'hidden', '关闭弹层后应恢复背景滚动');

    // 桌面：播放坞在 DOM 面板顺序上先于浏览长列表，键盘 Tab 可先到播控；手机保持浏览在前。
    await setViewport(browser, 1280, 800, false);
    fx.applyTrack('qq', fx.model.queues.qq[0]);
    fx.model.qq.queueIndex = 0;
    await tick(browser);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    fx.model.ne.playing = false; fx.model.ne.status = 'Paused';
    await tick(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36");
    const desktopOrder = await browser.evalJs(`(() => {
      const all = [...document.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')].filter(el => {
        if (el.disabled) return false;
        const st = getComputedStyle(el); const r = el.getBoundingClientRect();
        if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0) return false;
        for (let p = el; p; p = p.parentElement) if (p.hidden) return false;
        return true;
      });
      const idx = id => all.indexOf(document.getElementById(id));
      const firstTab = all.findIndex(el => el.classList.contains('tab'));
      const firstQueue = all.findIndex(el => el.classList.contains('queue-play'));
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const browse = document.getElementById('browseCol').getBoundingClientRect();
      return {
        total: all.length, firstTab, firstQueue,
        prev: idx('prev'), toggle: idx('toggle'), next: idx('next'), more: idx('more'),
        dockLeft: dock.left, browseLeft: browse.left,
        firstIds: all.slice(0, 10).map(el => el.id || el.className || el.tagName)
      };
    })()`);
    assert.ok(desktopOrder.dockLeft < desktopOrder.browseLeft);
    assert.ok(desktopOrder.toggle >= 0 && desktopOrder.toggle < desktopOrder.firstTab, `桌面播放键应在浏览页签前：${JSON.stringify(desktopOrder)}`);
    assert.ok(desktopOrder.toggle < desktopOrder.firstQueue, `桌面播放键应在长队列前：${JSON.stringify(desktopOrder)}`);
    for (const id of ['prev', 'toggle', 'next', 'more']) {
      assert.ok(desktopOrder[id] < desktopOrder.firstQueue, `桌面 ${id} 应在队列前可聚焦：${JSON.stringify(desktopOrder)}`);
    }

    await setViewport(browser, 390, 844, true);
    await sleep(120);
    const mobileOrder = await browser.evalJs(`(() => {
      const all = [...document.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')].filter(el => {
        if (el.disabled) return false;
        const st = getComputedStyle(el); const r = el.getBoundingClientRect();
        if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0) return false;
        for (let p = el; p; p = p.parentElement) if (p.hidden) return false;
        return true;
      });
      return { firstTab: all.findIndex(el => el.classList.contains('tab')), toggle: all.indexOf(document.getElementById('toggle')) };
    })()`);
    assert.ok(mobileOrder.firstTab >= 0 && mobileOrder.toggle > mobileOrder.firstTab, `手机应按浏览在前、底部播控在后的顺序：${JSON.stringify(mobileOrder)}`);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('F7 320 行内失败简短不截断、完整详情可触达、等待与失败行高稳定', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await setViewport(browser, 320, 568, true);
    await pairOnce(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    fx.setSearchHandler(async () => ({
      delayMs: 0,
      list: [],
      tracks: fx.model.catalog.ne.map(t => ({ id: t.id || t.mid, name: t.name, artist: t.artist }))
    }));
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '夜航';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results [data-song-id]').length >= 2");
    fx.setPlayHandler(async () => ({ delayMs: 1500, fail: true, message: '模拟点播失败：电脑没有确认开始播放' }));
    const rowSel = '#results [data-song-id="ne-track-02"]';
    const rowBefore = await browser.evalJs(`(() => { const row = document.querySelector(${JSON.stringify(rowSel)}).closest('li'); const r = row.getBoundingClientRect(); return { h: r.height }; })()`);
    await browser.evalJs(`document.querySelector(${JSON.stringify(rowSel)}).click()`);
    await sleep(180);
    const pending = await browser.evalJs(`(() => { const row = document.querySelector(${JSON.stringify(rowSel)}).closest('li'); const r = row.getBoundingClientRect(); return { h: r.height, text: row.textContent, ariaBusy: row.getAttribute('aria-busy') }; })()`);
    assert.match(pending.text, /正在/);
    assert.equal(pending.ariaBusy, 'true');
    assert.ok(Math.abs(pending.h - rowBefore.h) <= 1, `等待时行高变化 ${rowBefore.h}->${pending.h}`);
    await browser.waitFor("document.querySelector('#results .queue-item .retry-btn')", 4000);
    await sleep(2300); // 让 toast 消失，检查常驻行内错误
    const errorUi = await browser.evalJs(`(() => {
      const row = document.querySelector(${JSON.stringify(rowSel)}).closest('li');
      const r = row.getBoundingClientRect();
      const art = row.querySelector('.q-art');
      const detail = row.querySelector('.error-detail-btn');
      const retry = row.querySelector('.retry-btn');
      return {
        h: r.height,
        rowText: row.textContent,
        artText: art.textContent,
        artClientW: art.clientWidth,
        artScrollW: art.scrollWidth,
        artTruncated: art.scrollWidth > art.clientWidth,
        artTitle: art.title,
        detail: detail ? { w: detail.getBoundingClientRect().width, h: detail.getBoundingClientRect().height, text: detail.textContent, aria: detail.getAttribute('aria-label') } : null,
        retry: retry ? { w: retry.getBoundingClientRect().width, h: retry.getBoundingClientRect().height } : null,
        toastHidden: document.getElementById('toast').hidden,
        dockSong: document.getElementById('song').textContent,
        dockBadge: document.getElementById('badge').textContent
      };
    })()`);
    assert.equal(errorUi.toastHidden, true);
    assert.ok(Math.abs(errorUi.h - rowBefore.h) <= 1, `失败后行高应保持稳定 ${rowBefore.h}->${errorUi.h}`);
    assert.match(errorUi.artText, /模拟点播失败/);
    assert.equal(errorUi.artTruncated, false, `320 行内错误仍被截断：${JSON.stringify(errorUi)}`);
    assert.ok(errorUi.artText.length <= 12, `320 行内错误应为简短文案：${errorUi.artText}`);
    assert.equal(errorUi.artTitle, '模拟点播失败：电脑没有确认开始播放');
    assert.ok(errorUi.retry && errorUi.retry.w >= 44 && errorUi.retry.h >= 44);
    assert.ok(errorUi.detail && errorUi.detail.w >= 44 && errorUi.detail.h >= 44, '应提供可触达的详情按钮');
    assert.match(errorUi.detail.text, /详情/);
    assert.match(errorUi.detail.aria, /模拟点播失败：电脑没有确认开始播放/);
    assert.equal(errorUi.dockSong, '海风信号（模拟曲目）');
    assert.equal(errorUi.dockBadge, '播放中');

    // 点“详情”：弹层显示完整失败详情，关闭后焦点返回详情按钮。
    await browser.evalJs("document.querySelector('#results .queue-item .error-detail-btn').focus()");
    await browser.evalJs("document.querySelector('#results .queue-item .error-detail-btn').click()");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const detailSheet = await browser.evalJs(`(() => ({
      text: document.getElementById('sheet').textContent,
      title: document.getElementById('sheetTitle').textContent,
      headings: [...document.querySelectorAll('#sheet h2, #sheet h3')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length
    }))()`);
    assert.match(detailSheet.text, /电脑没有确认开始播放/);
    assert.match(detailSheet.title, /失败|详情/);
    assert.equal(detailSheet.headings, 1);
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await browser.waitFor("document.getElementById('sheet').hidden");
    assert.equal(await browser.evalJs("document.activeElement?.className || ''"), 'error-detail-btn');
    // 重试成功清除错误行与详情按钮，仍不发假成功。
    fx.setPlayHandler(async () => ({ delayMs: 0 }));
    await browser.evalJs("document.querySelector('#results .retry-btn').click()");
    await browser.waitFor("document.getElementById('song').textContent === '雨停以后（模拟曲目）' && document.getElementById('badge').textContent === '播放中'");
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .error-detail-btn, #results .retry-btn').length"), 0);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
