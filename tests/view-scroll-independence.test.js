'use strict';

// “我的歌单”和“播放列表”各自保留独立的滚动位置，切换时不能继承另一个视图的滚动距离。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('我的歌单与播放列表滚动位置相互独立', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    const playlists = Array.from({ length: 40 }, (_, i) => ({
      id: 'mine-pl-' + i,
      name: '我的歌单 ' + (i + 1),
      count: 3,
      creator: '虚构创建者'
    }));
    fx.setMineHandler(async () => ({ ok: true, created: playlists, subscribed: [], likedPlaylistId: '' }));
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    const target = fx.model.queues.qq[24];
    fx.model.ne.playing = false;
    fx.applyTrack('qq', target);
    fx.model.qq.queueIndex = 24;
    await browser.evalJs('tick(true)');
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(target.name)}`);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.querySelectorAll('#results .card').length === 40");
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(60);

    // 播放列表打开时自动定位到当前歌曲（第 25 首，页面已滚到下方）。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length > 0 && window.scrollY > 300");
    await browser.waitFor('windowScrollAnim === null', 2500);
    await sleep(60);
    const queueScrollY = await browser.evalJs('window.scrollY');
    assert.ok(queueScrollY > 300, `播放列表应自动滚到当前歌曲附近：${queueScrollY}`);

    // 首次切回“我的歌单”：从顶部开始，不能继承播放列表的滚动位置。
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('mine').classList.contains('on') && document.querySelectorAll('#results .card').length === 40");
    await sleep(80);
    let mineScrollY = await browser.evalJs('window.scrollY');
    assert.ok(mineScrollY <= 2, `从播放列表切到我的歌单不应继承滚动位置：${mineScrollY}`);

    // 在我的歌单内滚动后切去播放列表，再切回时应恢复歌单自己的滚动位置。
    await browser.evalJs('window.scrollTo(0, 320)');
    await sleep(80);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length > 0 && window.scrollY > 300");
    await browser.waitFor('windowScrollAnim === null', 2500);
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('mine').classList.contains('on') && document.querySelectorAll('#results .card').length === 40");
    await sleep(80);
    mineScrollY = await browser.evalJs('window.scrollY');
    assert.ok(Math.abs(mineScrollY - 320) <= 3, `我的歌单应恢复自己的滚动位置：${mineScrollY}`);

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
