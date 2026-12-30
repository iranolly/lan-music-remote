'use strict';

// 电视遥控页面回归：隔离假后端 + 无头浏览器带 ?tv=1 与 960×540 / 1920×1080 视口。
// 覆盖方向键焦点移动、确认播放、返回键逐层关闭弹层、音量/进度键调节与合并提交、歌单详情焦点恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function tvCaps() {
  return {
    ok: true, chrome: true, os: 'win32',
    ne: {
      webPlayer: true, loggedIn: true, transport: true, status: true, timeline: true,
      seek: true, mode: true, queue: true, volume: true, favorite: true,
      accountPlaylists: true, playlistPlay: true, playlistOpen: true
    },
    qq: {
      webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true,
      mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true,
      volume: true, favorite: true, loggedIn: null
    },
    reopen: { supported: false, sources: [] }
  };
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label);
}

const VK = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };

async function press(browser, key) {
  const params = { key, code: key, windowsVirtualKeyCode: VK[key], nativeVirtualKeyCode: VK[key] };
  await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  await sleep(40);
}

async function pressEnter(browser) {
  const params = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, text: '\r' });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  await sleep(40);
}

test('电视遥控：方向键焦点、确认播放、返回键分层关闭、音量进度与详情恢复', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not available on this host'); return; }
  const fixture = createFixture();
  fixture.setCaps(tvCaps);
  await fixture.start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url + '?tv=1');
    await browser.setViewport(960, 540, false);
    await sleep(120);

    assert.equal(await browser.evalJs("document.documentElement.classList.contains('tv-mode')"), true);
    await browser.waitFor("document.activeElement && document.activeElement.id === 'code'");
    assert.equal(await browser.evalJs("window.__lanMusicHandleBack()"), false, '配对页按返回键不拦截，交回原生回首页');
    await press(browser, 'ArrowDown');
    await browser.waitFor("document.activeElement.id === 'pairBtn'");
    await press(browser, 'ArrowUp');
    await browser.waitFor("document.activeElement.id === 'code'");

    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）' && document.activeElement && document.activeElement.id === 'toggle'");
    await browser.waitFor("document.getElementById('lyricsScroll').children.length > 0 && document.getElementById('playerDock').classList.contains('lyrics-open')");
    const focusRing = await browser.evalJs("parseFloat(getComputedStyle(document.getElementById('toggle')).outlineWidth)");
    assert.ok(focusRing >= 2.5, `电视焦点应清晰可见：outlineWidth=${focusRing}`);

    // 主播放卡左右键顺序。
    await press(browser, 'ArrowLeft');
    await browser.waitFor("document.activeElement.id === 'prev'");
    await press(browser, 'ArrowLeft');
    await browser.waitFor("document.activeElement.id === 'volume'");
    await press(browser, 'ArrowRight');
    await browser.waitFor("document.activeElement.id === 'prev'");
    await press(browser, 'ArrowRight');
    await browser.waitFor("document.activeElement.id === 'toggle'");
    await press(browser, 'ArrowRight');
    await browser.waitFor("document.activeElement.id === 'next'");

    // 歌词区上下键进入浏览，返回键退出浏览；焦点仍留在歌词区。
    await browser.evalJs("document.getElementById('lyricsScroll').focus()");
    await press(browser, 'ArrowDown');
    await browser.waitFor("lyricBrowsing === true");
    assert.equal(await browser.evalJs("document.activeElement.id"), 'lyricsScroll');
    assert.equal(await browser.evalJs("window.__lanMusicHandleBack()"), true);
    await browser.waitFor("lyricBrowsing === false");

    // 搜索：输入框回车搜索，下键到首条歌曲，右键到加号，左键回歌曲后回车播放。
    await browser.evalJs(`(() => {
      const q = document.getElementById('q');
      q.value = '海风';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      q.focus();
    })()`);
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('#results .queue-play')");
    assert.equal(await browser.evalJs("document.activeElement.id"), 'q');
    await press(browser, 'ArrowDown');
    await browser.waitFor("document.activeElement.classList.contains('queue-play')");
    assert.match(await browser.evalJs("document.activeElement.textContent"), /海风信号/);
    await press(browser, 'ArrowRight');
    await browser.waitFor("document.activeElement.classList.contains('queue-add')");
    assert.match(await browser.evalJs("document.activeElement.getAttribute('aria-label')"), /海风信号/);
    await press(browser, 'ArrowLeft');
    await browser.waitFor("document.activeElement.classList.contains('queue-play')");
    const playCalls = fixture.calls.filter(c => c.path === '/api/play').length;
    await pressEnter(browser);
    await waitUntil(() => fixture.calls.filter(c => c.path === '/api/play').length > playCalls, 4000, '确认键点歌');

    // 歌单详情：打开后焦点落在第一首歌；返回键回到原歌单卡片。
    await browser.evalJs("document.querySelector('#results .card').focus()");
    await waitUntil(() => browser.evalJs("document.querySelector('#results .card') !== null"), 4000, '歌单卡片');
    await pressEnter(browser);
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelector('#detail .track-btn:not([disabled])')");
    await browser.waitFor("document.activeElement.classList.contains('track-btn')");
    assert.equal(await browser.evalJs("window.__lanMusicHandleBack()"), true);
    await browser.waitFor("document.getElementById('detail').hidden && document.getElementById('results').hidden === false && document.activeElement.classList.contains('card')");

    // 音量：确认键打开浮窗并聚焦滑条，上下键每次 5%，停手后合并提交一次。
    await browser.evalJs("document.getElementById('volume').focus()");
    await pressEnter(browser);
    await browser.waitFor("!document.getElementById('volumePanel').hidden && document.activeElement.id === 'volumeRange'");
    const beforeVolume = await browser.evalJs("Number(document.getElementById('volumeRange').value)");
    assert.equal(beforeVolume, 60);
    await press(browser, 'ArrowUp');
    await press(browser, 'ArrowUp');
    assert.equal(await browser.evalJs("Number(document.getElementById('volumeRange').value)"), 70);
    await waitUntil(() => Math.abs(fixture.model.ne.volume - 0.7) < 0.001, 4000, '电视音量写回');
    const volumeCalls = fixture.calls.filter(c => c.path === '/api/volume').length;
    assert.equal(volumeCalls, 1, '连续方向键应合并为一次音量提交');
    assert.equal(await browser.evalJs("window.__lanMusicHandleBack()"), true);
    await browser.waitFor("volumePanelOpen === false && document.getElementById('volumePanel').hidden === true && document.activeElement.id === 'volume'");

    // 进度：左右键每次 5 秒，停手后提交；下键离开进度条。
    await browser.evalJs("document.getElementById('seek').focus()");
    const beforeSeek = await browser.evalJs("Number(document.getElementById('seek').value)");
    await press(browser, 'ArrowRight');
    await press(browser, 'ArrowRight');
    assert.equal(await browser.evalJs("Number(document.getElementById('seek').value)"), beforeSeek + 10);
    await waitUntil(() => Math.abs(fixture.model.ne.position - (beforeSeek + 10)) < 0.001, 4000, '电视进度写回');
    assert.equal(await browser.evalJs("isSeeking"), false);
    await press(browser, 'ArrowDown');
    await browser.waitFor("document.activeElement.id === 'toggle'");

    // 说明弹层：长内容可由方向键滚动；返回键关闭并还给触发按钮。
    await browser.evalJs(`(() => {
      const d = document.createElement('div');
      d.innerHTML = '<p class="guide-lead">' + '很长的步骤说明 '.repeat(160) + '</p>';
      openGuideSheet('测试步骤', d, document.getElementById('queue'));
    })()`);
    await browser.waitFor("!document.getElementById('sheet').hidden && document.activeElement.id === 'sheetClose'");
    assert.ok(await browser.evalJs("document.getElementById('sheet').scrollHeight > document.getElementById('sheet').clientHeight + 20"), '说明弹层应可滚动');
    await press(browser, 'ArrowDown');
    await waitUntil(() => browser.evalJs("document.getElementById('sheet').scrollTop > 0"), 2000, '弹层方向键滚动');
    assert.equal(await browser.evalJs("window.__lanMusicHandleBack()"), true);
    await browser.waitFor("document.getElementById('sheet').hidden && document.activeElement.id === 'queue'");

    // 低密度 1080p 大视口：电视放大样式生效，不横向溢出。
    await browser.setViewport(1920, 1080, false);
    await sleep(150);
    const large = await browser.evalJs(`(() => {
      const toggle = document.getElementById('toggle').getBoundingClientRect();
      const app = document.getElementById('app').getBoundingClientRect();
      return { toggleW: toggle.width, appW: app.width, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`);
    assert.ok(large.toggleW >= 70, `大视口下播放键应放大：${large.toggleW}`);
    assert.ok(large.appW <= 1660, `大视口下内容不应超出可用宽度：${large.appW}`);
    assert.ok(large.overflowX <= 1, `大视口不应横向溢出：${large.overflowX}`);

    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${browser.consoleErrors.join('; ')}`);
    assert.deepEqual(browser.pageErrors, [], `Page errors: ${browser.pageErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
