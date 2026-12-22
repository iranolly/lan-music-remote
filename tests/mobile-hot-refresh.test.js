'use strict';

// 前端热更新：电脑端更新后，手机页面回到前台会自动刷新到新版本；版本接口失败时静默保留当前页面。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('手机页面回到前台发现电脑端版本变化后自动刷新，失败静默', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden");
    for (let i = 0; i < 60 && !fixture.calls.some(c => c.path === '/api/health'); i++) await sleep(25);
    assert.ok(fixture.calls.some(c => c.path === '/api/health'), '配对后应读取电脑端版本作为基线');

    const fireVisible = () => browser.evalJs(`(() => {
      try { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); } catch (_) {}
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);

    await browser.evalJs("window.__hotMarker = 'keep'");
    fixture.setHealthFail(true);
    await fireVisible();
    await sleep(250);
    assert.equal(await browser.evalJs('window.__hotMarker'), 'keep', '版本检查失败时不得刷新或打断页面');

    let reloaded = false;
    browser.on('Page.loadEventFired', () => { reloaded = true; });
    fixture.setHealthFail(false);
    fixture.setVersion('1.4.2');
    await fireVisible();
    for (let i = 0; i < 80 && !reloaded; i++) await sleep(50);
    assert.ok(reloaded, '电脑端版本变化后，手机页面回到前台应自动刷新');
    await browser.waitFor("document.readyState === 'complete' && document.getElementById('pair').hidden");
    assert.equal(await browser.evalJs('typeof window.__hotMarker'), 'undefined', '刷新后应加载新页面');
    const healthAfterReload = fixture.calls.filter(c => c.path === '/api/health').length;
    assert.ok(healthAfterReload >= 3, '刷新后应重新读取当前版本作为新基线');

    reloaded = false;
    await fireVisible();
    await sleep(300);
    assert.equal(reloaded, false, '版本未变化时不得反复刷新');
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
