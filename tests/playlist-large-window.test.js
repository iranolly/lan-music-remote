'use strict';

// 超长歌单详情按视口窗口渲染：只保留当前附近的行，滚动到第 700+ 首仍可点击并提交正确 index。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('超长歌单：只渲染视口窗口，滚动到 700+ 首可点击', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    const songs = Array.from({ length: 800 }, (_, i) => ({
      id: 'qq-long-' + i,
      mid: '00' + String(i).padStart(12, '0'),
      name: '超长歌单曲目 ' + (i + 1),
      artist: '虚构歌手 ' + (i % 9),
      dur: 180 + (i % 60)
    }));
    fx.model.playlists.qq = { id: 'pl-qq-long', name: '超长歌单', creator: '虚构创建者', songs };
    const playCalls = [];
    fx.setPlayHandler(async (body) => {
      playCalls.push(body);
      await sleep(40);
      return {};
    });
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");

    await browser.evalJs("openPlaylist('pl-qq-long', { account: true })");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li[data-index]').length > 0");
    const initial = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#detail .songlist li[data-index]')];
      const spacers = [...document.querySelectorAll('#detail .songlist li.playlist-spacer')];
      return {
        rendered: rows.length,
        indexes: rows.slice(0, 3).map(r => Number(r.dataset.index)),
        totalHeight: spacers.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0) + rows.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    })()`);
    assert.ok(initial.rendered > 0 && initial.rendered <= 200, `只渲染视口窗口：${initial.rendered}`);
    assert.deepEqual(initial.indexes, [0, 1, 2]);
    assert.ok(initial.totalHeight >= 790 * 60, `长列表滚动高度保持完整：${initial.totalHeight}`);
    assert.equal(initial.overflow, false);

    // 直接滚到第 783 首附近；虚拟窗口应重建并出现对应行。
    await browser.evalJs(`(() => {
      const list = document.querySelector('#detail .songlist');
      const top = list.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, top + 780 * 60);
    })()`);
    await browser.waitFor("Boolean(document.querySelector('#detail .track-btn[data-index=\"783\"]'))");
    const jumped = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#detail .songlist li[data-index]')];
      const row = document.querySelector('#detail .songlist li[data-index="783"]');
      return {
        rendered: rows.length,
        has783: Boolean(row),
        rowHeight: row ? row.getBoundingClientRect().height : 0,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    })()`);
    assert.ok(jumped.rendered > 0 && jumped.rendered <= 200, `滚动后仍只渲染窗口：${jumped.rendered}`);
    assert.equal(jumped.has783, true);
    assert.ok(Math.abs(jumped.rowHeight - 60) <= 1, `长歌单行高固定便于虚拟滚动：${jumped.rowHeight}`);
    assert.equal(jumped.overflow, false);

    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"783\"]').click()");
    await browser.waitFor("document.querySelector('#detail .songlist li[data-index=\"783\"] .track-btn').classList.contains('is-pending')");
    const end = Date.now() + 5000;
    while (Date.now() < end && !playCalls.length) await sleep(30);
    assert.equal(playCalls.length, 1);
    assert.equal(playCalls[0].platform, 'qq');
    assert.equal(playCalls[0].id, 'pl-qq-long');
    assert.equal(playCalls[0].index, 783);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
