'use strict';

// 大播放列表缓存：先秒开上次列表，再后台校验；没有更新时不重绘，更新后自动替换。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(fn, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(25);
  }
  throw new Error('Timed out waiting for ' + label);
}

test('大播放列表：缓存秒开、后台未变化不重绘、变化后更新', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    const largeQueue = Array.from({ length: 1200 }, (_, i) => ({
      id: 'ne-track-' + i,
      name: '长队列曲目 ' + (i + 1),
      artist: '虚构歌手 ' + (i % 7),
      dur: 180 + (i % 30)
    }));
    fx.model.queues.ne = largeQueue;
    fx.model.ne.id = 'ne-track-250';
    fx.model.ne.title = largeQueue[250].name;
    fx.model.ne.artist = largeQueue[250].artist;
    fx.model.ne.queueIndex = 250;
    fx.setQueueDelay(900);

    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '长队列曲目 251'");

    // 首次打开仍需等待后端，但列表只渲染视口窗口。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelector('#results .sec-title')?.textContent.includes('1200 首') && document.querySelector('#results .queue-item')", 5000);
    const firstGetCount = fx.calls.filter(c => c.method === 'GET' && c.path === '/api/queue').length;
    assert.ok(firstGetCount >= 1);
    const cacheStored = await browser.evalJs("Boolean(localStorage.getItem('lmr.queueCache.v1.ne'))");
    assert.equal(cacheStored, true, '播放列表应写入本地缓存');
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '250'", 3000);
    const firstCurrent = await browser.evalJs("document.querySelector('#results .queue-item.current')?.dataset.index");
    assert.equal(firstCurrent, '250');

    // 离开队列视图再回来：即使后端延迟 900ms，也必须立即从缓存渲染。
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.querySelector('.empty-hint') || document.querySelector('.card')", 5000);
    const getBeforeSecond = fx.calls.filter(c => c.method === 'GET' && c.path === '/api/queue').length;
    const beforeClick = Date.now();
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelector('#results .sec-title')?.textContent.includes('1200 首') && document.querySelector('#results .queue-item')", 500);
    const cacheOpenMs = Date.now() - beforeClick;
    assert.ok(cacheOpenMs < 500, `缓存打开应立即可见：${cacheOpenMs}ms`);
    await browser.evalJs("window.__cachedRow = document.querySelector('#results .queue-item[data-index=\"250\"]')");

    // 等后台刷新返回：列表未变化时沿用同一 DOM，不闪烁重绘。
    await waitUntil(() => fx.calls.filter(c => c.method === 'GET' && c.path === '/api/queue').length > getBeforeSecond, 5000, 'background queue refresh');
    await sleep(1000);
    const sameRow = await browser.evalJs("document.querySelector('#results .queue-item[data-index=\"250\"]') === window.__cachedRow");
    assert.equal(sameRow, true, '后台未变化时不应重绘列表');

    // 队列更新后，后台刷新结果应替换缓存并重绘。
    fx.model.queues.ne[250].name = '更新后的第一首';
    fx.setQueueDelay(0);
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.querySelector('.empty-hint') || document.querySelector('.card')", 5000);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelector('#results .queue-item[data-index=\"250\"] .q-name')?.textContent === '更新后的第一首'", 5000);
    const updatedCache = await browser.evalJs("JSON.parse(localStorage.getItem('lmr.queueCache.v1.ne')).list[250].name");
    assert.equal(updatedCache, '更新后的第一首');

    // 刷新页面后缓存仍可用：localStorage 缓存让队列立即显示，无需等待网络。
    fx.setQueueDelay(900);
    await browser.evalJs("location.reload()");
    await browser.waitFor("!document.getElementById('pair').hidden || document.getElementById('song').textContent === '长队列曲目 251'", 8000);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '长队列曲目 251'", 8000);
    const reloadClick = Date.now();
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelector('#results .sec-title')?.textContent.includes('1200 首') && document.querySelector('#results .queue-item')", 500);
    assert.ok(Date.now() - reloadClick < 500, '刷新页面后本地缓存仍应秒开');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
