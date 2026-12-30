'use strict';

// 手机与网页宽屏：顶部来源切换栏 + 搜索框作为首行区域一起冻结，滚动后仍可直接操作。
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
  await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
}

async function prepareLongQueue(browser) {
  await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
  await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
  await browser.evalJs('window.scrollTo(0, 0)');
  await browser.evalJs("document.getElementById('queue').click()");
  await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36");
  await sleep(80);
}

async function inspectSticky(browser) {
  return browser.evalJs(`(() => {
    const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const topEl = document.querySelector('.top');
    const searchEl = document.querySelector('.searchbox');
    const q = document.getElementById('q');
    const searchBtn = document.getElementById('search');
    const tabs = [...document.querySelectorAll('.tab')];
    const activeTab = document.querySelector('.tab.on');
    const qRect = q.getBoundingClientRect();
    const btnRect = searchBtn.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    const hitQ = document.elementFromPoint(qRect.left + qRect.width / 2, qRect.top + qRect.height / 2);
    const hitBtn = document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2);
    const hitTab = document.elementFromPoint(tabRect.left + tabRect.width / 2, tabRect.top + tabRect.height / 2);
    return {
      scrollY: window.scrollY,
      top: { rect: rect(topEl), position: getComputedStyle(topEl).position },
      search: { rect: rect(searchEl), position: getComputedStyle(searchEl).position },
      input: rect(q),
      searchBtn: rect(searchBtn),
      tabs: tabs.map(t => rect(t)),
      hitQ: Boolean(hitQ && (hitQ === q || q.contains(hitQ))),
      hitBtn: Boolean(hitBtn && (hitBtn === searchBtn || searchBtn.contains(hitBtn))),
      hitTab: Boolean(hitTab && activeTab.contains(hitTab)),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
    };
  })()`);
}

test('首行冻结：手机竖屏来源切换栏与搜索框一起吸顶，滚动后仍可点按', { timeout: 30000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);
    await prepareLongQueue(browser);

    await browser.evalJs('window.scrollTo(0, 500)');
    await sleep(120);
    const s = await inspectSticky(browser);
    assert.ok(s.scrollY >= 400, `页面应已滚动：${JSON.stringify(s)}`);
    assert.equal(s.top.position, 'sticky');
    assert.equal(s.search.position, 'sticky');
    assert.ok(Math.abs(s.top.rect.top) <= 1, `来源切换栏应冻结在顶部：${JSON.stringify(s.top.rect)}`);
    assert.ok(Math.abs(s.search.rect.top - s.top.rect.bottom) <= 1,
      `搜索框应紧贴在冻结的来源切换栏下方：${JSON.stringify({ top: s.top.rect, search: s.search.rect })}`);
    assert.ok(s.input.top >= s.search.rect.top && s.input.bottom <= s.search.rect.bottom, '搜索输入框应完整位于冻结区域');
    assert.ok(s.input.top >= 0 && s.search.rect.bottom <= 844, '冻结区域应完整在视口上方');
    assert.equal(s.hitQ, true, '滚动后搜索框仍可直接点按');
    assert.equal(s.hitBtn, true, '滚动后搜索按钮仍可直接点按');
    assert.equal(s.hitTab, true, '滚动后播放器切换栏仍可直接点按');
    for (const tab of s.tabs) {
      assert.ok(tab.top >= s.top.rect.top - 1 && tab.bottom <= s.top.rect.bottom + 1, '来源切换按钮应完整留在冻结栏内');
    }
    assert.equal(s.overflowX, 0);

    // 窄屏 320 仍保持相同冻结关系，且不横向溢出。
    await browser.setViewport(320, 568, true);
    await browser.evalJs('window.scrollTo(0, 400)');
    await sleep(120);
    const narrow = await inspectSticky(browser);
    assert.equal(narrow.top.position, 'sticky');
    assert.equal(narrow.search.position, 'sticky');
    assert.ok(Math.abs(narrow.search.rect.top - narrow.top.rect.bottom) <= 1);
    assert.ok(narrow.input.top >= 0 && narrow.input.bottom <= 568);
    assert.equal(narrow.hitQ, true);
    assert.equal(narrow.hitTab, true);
    assert.equal(narrow.overflowX, 0);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('首行冻结：网页宽屏两栏下右侧来源切换栏与搜索框一起吸顶，左栏播放卡仍固定', { timeout: 30000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(1280, 800, false);
    await pair(browser);
    await prepareLongQueue(browser);

    await browser.evalJs('window.scrollTo(0, 500)');
    await sleep(120);
    const s = await inspectSticky(browser);
    const layout = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const browse = document.getElementById('browseCol').getBoundingClientRect();
      const row = document.querySelector('#results .queue-item').getBoundingClientRect();
      return { dock: { top: dock.top, bottom: dock.bottom, left: dock.left, right: dock.right }, browse: { left: browse.left, right: browse.right }, rowBottom: row.bottom };
    })()`);
    assert.ok(s.scrollY >= 400, `网页应已滚动：${JSON.stringify(s)}`);
    assert.equal(s.top.position, 'sticky');
    assert.equal(s.search.position, 'sticky');
    assert.ok(Math.abs(s.top.rect.top) <= 1, `宽屏来源切换栏应冻结在页面顶端：${JSON.stringify(s.top.rect)}`);
    assert.ok(Math.abs(s.search.rect.top - s.top.rect.bottom) <= 1,
      `宽屏搜索框应贴在来源切换栏下方：${JSON.stringify({ top: s.top.rect, search: s.search.rect })}`);
    assert.ok(s.input.top >= s.search.rect.top && s.input.bottom <= s.search.rect.bottom);
    assert.ok(s.search.rect.bottom <= 800);
    assert.equal(s.hitQ, true, '宽屏滚动后搜索框仍可直接点按');
    assert.equal(s.hitBtn, true, '宽屏滚动后搜索按钮仍可直接点按');
    assert.equal(s.hitTab, true, '宽屏滚动后播放器切换栏仍可直接点按');
    assert.equal(s.overflowX, 0);
    assert.ok(Math.abs(layout.dock.top - 24) <= 1, `宽屏左栏播放卡应保持固定：${JSON.stringify(layout.dock)}`);
    assert.ok(layout.browse.left > layout.dock.right, '两栏布局仍左右并排');
    assert.ok(layout.rowBottom < s.search.rect.top, '队列内容应从冻结栏下方滚过，不被冻结栏遮挡操作');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
