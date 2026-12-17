'use strict';

// 打开页面与切换 QQ/网易云页签时，自动显示当前账号的个人歌单；切回已读过的平台直接显示缓存，不再等待。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

test('个人歌单自动加载与缓存：首次打开显示网易云歌单，切回 QQ/网易云直接显示已读歌单不等待', { timeout: 30000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    const mineState = () => browser.evalJs(`(() => ({
      text: document.getElementById('results').textContent,
      cards: document.querySelectorAll('#results .card').length,
      mineOn: document.getElementById('mine').classList.contains('on'),
      mineExpanded: document.getElementById('mine').getAttribute('aria-expanded'),
      mineResults: document.getElementById('results').classList.contains('mine-results'),
      tab: document.querySelector('.tab.on')?.dataset.platform || '',
      source: document.getElementById('soundSource').dataset.source
    }))()`);

    // 首次打开默认显示网易云个人歌单。
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1 && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");
    let ui = await mineState();
    assert.match(ui.text, /网易云虚构歌单（模拟）/);
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(ui.mineExpanded, 'true');
    assert.equal(ui.mineResults, true);
    assert.equal(ui.tab, 'ne');

    // 从这里开始把所有个人歌单请求延迟 500ms，方便验证切回已读过的平台时不需要再等网络。
    await browser.evalJs(`(() => {
      window.__mineFetches = [];
      const orig = window.fetch.bind(window);
      window.fetch = (...args) => {
        const u = String(args[0] || '');
        if (u.startsWith('/api/mine')) {
          window.__mineFetches.push(u);
          return new Promise(resolve => setTimeout(() => resolve(orig(...args)), 500));
        }
        return orig(...args);
      };
    })()`);

    // 第一次切到 QQ：自动读取 QQ 账号歌单；浏览切换不改变正在播放的网易云。
    const mineCallsBeforeQq = fixture.calls.filter(c => c.path === '/api/mine').length;
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('results').textContent.includes('QQ 虚构歌单（模拟）')");
    ui = await mineState();
    assert.match(ui.text, /QQ 虚构歌单（模拟）/);
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(ui.mineExpanded, 'true');
    assert.equal(ui.mineResults, true);
    assert.equal(ui.source, 'ne');
    const mineCalls = fixture.calls.filter(c => c.path === '/api/mine');
    assert.equal(mineCalls.length, mineCallsBeforeQq + 1, '第一次切到 QQ 应自动读取 QQ 歌单');
    assert.match(mineCalls.at(-1).query || '', /platform=qq/);
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 1);

    // 切回网易云：直接显示已缓存的网易云歌单，不重新请求、不等待。
    let startAt = Date.now();
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");
    const neSwitchMs = Date.now() - startAt;
    assert.ok(neSwitchMs < 350, `切回网易云应直接显示缓存歌单：${neSwitchMs}ms`);
    ui = await mineState();
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 1, '缓存有效时切回网易云不应重新请求');

    // 再切回 QQ：直接显示缓存的 QQ 歌单，不等待首次读取 QQ 的 500ms 延迟。
    startAt = Date.now();
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('results').textContent.includes('QQ 虚构歌单（模拟）')");
    const qqSwitchMs = Date.now() - startAt;
    assert.ok(qqSwitchMs < 350, `切回 QQ 应直接显示缓存歌单：${qqSwitchMs}ms`);
    ui = await mineState();
    assert.match(ui.text, /QQ 虚构歌单（模拟）/);
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 1, '缓存有效时切回 QQ 不应重新请求');

    // 回到网易云后，歌单按钮仍可收起并立即重新打开缓存歌单。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('results').innerHTML === '' && !document.getElementById('mine').classList.contains('on')");
    await browser.evalJs("document.getElementById('mine').click()");
    await browser.waitFor("document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）') && document.getElementById('mine').classList.contains('on')");
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 1);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
