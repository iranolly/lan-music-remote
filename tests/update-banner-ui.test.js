'use strict';

// 手机网页上的“电脑端有新版本”提示：隔离假后端 + 无头浏览器，不访问真实 GitHub。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pair(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = '${PAIR_CODE}';
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor("document.getElementById('pair').hidden");
}

async function reload(browser) {
  await browser.send('Page.reload');
  await browser.waitFor("document.readyState === 'complete'");
  await sleep(120);
}

test('手机网页只在电脑端有新版本时提示，可关闭记住，换版本会重新提示', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  let latest = '1.3.2';
  let available = true;
  let fail = false;
  fixture.setUpdateHandler(() => (fail
    ? { ok: false, code: 'rate-limited', error: '暂时无法检查更新' }
    : {
        ok: true, checkedAt: Date.now(), currentVersion: '1.3.1', latestVersion: latest,
        updateAvailable: available, action: 'download', message: `发现新版本 v${latest}`
      }));
  const updateCalls = () => fixture.calls.filter(c => c.path === '/api/update').length;
  const waitUpdateCalls = async (count) => {
    await browser.waitFor('true');
    for (let i = 0; i < 60 && updateCalls() < count; i++) await sleep(25);
    assert.ok(updateCalls() >= count, '页面应请求 /api/update');
    await sleep(80);
  };

  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    assert.equal(await browser.evalJs("document.getElementById('serverUpdate').hidden"), true, '配对前不显示更新提示');
    await pair(browser);
    await browser.waitFor("!document.getElementById('serverUpdate').hidden && document.getElementById('serverUpdateText').textContent.includes('1.3.2')");

    const layout = await browser.evalJs(`(() => {
      const banner = document.getElementById('serverUpdate');
      const text = document.getElementById('serverUpdateText');
      const close = document.getElementById('serverUpdateClose');
      const r = banner.getBoundingClientRect();
      const c = close.getBoundingClientRect();
      return {
        text: text.textContent, right: r.right, width: r.width, height: r.height,
        viewport: innerWidth, closeW: c.width, closeH: c.height,
        scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(layout.text, '电脑端有新版本 1.3.2，请在电脑上升级');
    assert.ok(layout.right <= layout.viewport + 1);
    assert.ok(layout.scrollW <= layout.clientW + 1);
    assert.ok(layout.closeW >= 44 && layout.closeH >= 44);

    // 320 宽小屏不横溢，关闭按钮仍在横幅内。
    await browser.setViewport(320, 568, true);
    await sleep(120);
    const small = await browser.evalJs(`(() => {
      const banner = document.getElementById('serverUpdate').getBoundingClientRect();
      const close = document.getElementById('serverUpdateClose').getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
        height: banner.height, closeRight: close.right, bannerRight: banner.right
      };
    })()`);
    assert.ok(small.scrollW <= small.clientW + 1);
    assert.ok(small.height >= 44 && small.height <= 90);
    assert.ok(small.closeRight <= small.bannerRight + 1);
    await browser.setViewport(390, 844, true);
    await sleep(80);

    // 关闭后隐藏，并记住当前版本；刷新同一版本不再出现。
    await browser.evalJs("document.getElementById('serverUpdateClose').click()");
    assert.equal(await browser.evalJs("document.getElementById('serverUpdate').hidden"), true);
    assert.equal(await browser.evalJs("localStorage.getItem('server-update-dismissed')"), '1.3.2');
    let callsBefore = updateCalls();
    await reload(browser);
    await waitUpdateCalls(callsBefore + 1);
    assert.equal(await browser.evalJs("document.getElementById('serverUpdate').hidden"), true, '已关闭的版本刷新后不再显示');

    // 关闭 1.3.2 后出现 1.3.3：新版本重新提示。
    latest = '1.3.3';
    callsBefore = updateCalls();
    await reload(browser);
    await waitUpdateCalls(callsBefore + 1);
    await browser.waitFor("!document.getElementById('serverUpdate').hidden && document.getElementById('serverUpdateText').textContent.includes('1.3.3')");

    // 没有新版本或检查失败都不显示提示，也不报错。
    available = false;
    callsBefore = updateCalls();
    await reload(browser);
    await waitUpdateCalls(callsBefore + 1);
    assert.equal(await browser.evalJs("document.getElementById('serverUpdate').hidden"), true);

    available = true;
    fail = true;
    callsBefore = updateCalls();
    await reload(browser);
    await waitUpdateCalls(callsBefore + 1);
    assert.equal(await browser.evalJs("document.getElementById('serverUpdate').hidden"), true);

    assert.deepEqual(browser.pageErrors, []);
    assert.deepEqual(browser.consoleErrors.filter(e => !e.includes('favicon')), []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
