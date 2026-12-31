'use strict';

// 打开页面与切换 QQ/网易云页签时，自动显示当前账号的个人歌单；切回已读过的平台直接显示缓存，不再等待。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('个人歌单自动加载与缓存：首次打开显示网易云歌单，切回 QQ/网易云先立即显示缓存再后台刷新', { timeout: 30000 }, async (t) => {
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

    // 切回网易云：先立即显示已缓存的网易云歌单，同时在后台重新读取最新列表。
    let startAt = Date.now();
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");
    const neSwitchMs = Date.now() - startAt;
    assert.ok(neSwitchMs < 350, `切回网易云应直接显示缓存歌单：${neSwitchMs}ms`);
    ui = await mineState();
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 2, '切回网易云时应后台重新请求最新歌单');
    await sleep(650);

    // 再切回 QQ：同样先立即显示缓存，再后台刷新。
    startAt = Date.now();
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('results').textContent.includes('QQ 虚构歌单（模拟）')");
    const qqSwitchMs = Date.now() - startAt;
    assert.ok(qqSwitchMs < 350, `切回 QQ 应直接显示缓存歌单：${qqSwitchMs}ms`);
    ui = await mineState();
    assert.match(ui.text, /QQ 虚构歌单（模拟）/);
    assert.equal(ui.cards, 1);
    assert.equal(ui.mineOn, true);
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 3, '切回 QQ 时应后台重新请求最新歌单');
    await sleep(650);

    // 回到网易云后，已选中的“我的歌单”再次点击不取消选中也不清空列表，只在后台刷新。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");
    assert.equal(await browser.evalJs('window.__mineFetches.length'), 4);
    await sleep(650);
    await browser.evalJs("document.getElementById('mine').click()");
    const mineKept = await browser.evalJs(`(() => ({
      on: document.getElementById('mine').classList.contains('on'),
      expanded: document.getElementById('mine').getAttribute('aria-expanded'),
      mineResults: document.getElementById('results').classList.contains('mine-results'),
      cards: document.querySelectorAll('#results .card').length,
      text: document.getElementById('results').textContent
    }))()`);
    assert.equal(mineKept.on, true, '再次点击“我的歌单”应保持选中');
    assert.equal(mineKept.expanded, 'true');
    assert.equal(mineKept.mineResults, true);
    assert.equal(mineKept.cards, 1, '歌单列表不应消失');
    assert.match(mineKept.text, /网易云虚构歌单（模拟）/);
    await browser.waitFor('window.__mineFetches.length === 5');
    await sleep(650);
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .card').length"), 1, '后台刷新后歌单列表仍在');
    assert.equal(await browser.evalJs("document.getElementById('mine').classList.contains('on')"), true);

    // “当前播放列表”已选中时再次点击也保持选中，列表保持显示。
    await browser.evalJs(`(() => {
      window.__queueFetches = 0;
      const orig = window.fetch.bind(window);
      window.fetch = (...args) => {
        const u = String(args[0] || '');
        if (u.startsWith('/api/queue')) window.__queueFetches += 1;
        return orig(...args);
      };
    })()`);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 3 && document.getElementById('queue').classList.contains('on')");
    await browser.evalJs("document.getElementById('queue').click()");
    const queueKept = await browser.evalJs(`(() => ({
      queueOn: document.getElementById('queue').classList.contains('on'),
      mineOn: document.getElementById('mine').classList.contains('on'),
      rows: document.querySelectorAll('#results .queue-item').length
    }))()`);
    assert.equal(queueKept.queueOn, true, '再次点击“当前播放列表”应保持选中');
    assert.equal(queueKept.mineOn, false);
    assert.equal(queueKept.rows, 3, '播放列表不应消失');
    await browser.waitFor('window.__queueFetches === 2');
    await sleep(150);
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .queue-item').length"), 3, '刷新后播放列表仍在');
    assert.equal(await browser.evalJs("document.getElementById('queue').classList.contains('on')"), true);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('个人歌单自动同步：新建歌单和收藏歌单后，切回/停留/回到前台都会自动刷新显示', { timeout: 30000 }, async (t) => {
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
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('results').textContent.includes('网易云虚构歌单（模拟）')");

    // 账号侧新创建了一张歌单、收藏了一张歌单。
    let version = 1;
    fixture.setMineHandler(async (platformName) => {
      if (platformName !== 'ne') return null;
      const base = [{ id: 'pl-ne-1', name: '网易云虚构歌单（模拟）', count: 3 }];
      if (version === 1) return { ok: true, created: base, subscribed: [], likedPlaylistId: '' };
      if (version === 2) {
        return {
          ok: true,
          created: [...base, { id: 'pl-ne-2', name: '刚创建的歌单（模拟）', count: 2 }],
          subscribed: [{ id: 'pl-ne-sub-1', name: '刚收藏的歌单（模拟）', count: 5 }],
          likedPlaylistId: ''
        };
      }
      return {
        ok: true,
        created: [...base, { id: 'pl-ne-2', name: '刚创建的歌单（模拟）', count: 2 }, { id: 'pl-ne-3', name: '定时同步歌单（模拟）', count: 1 }],
        subscribed: [{ id: 'pl-ne-sub-1', name: '刚收藏的歌单（模拟）', count: 5 }],
        likedPlaylistId: ''
      };
    });

    // 切到 QQ 再切回网易云会自动重新同步（不依赖整页刷新）。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    version = 2;
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne' && document.getElementById('results').textContent.includes('刚创建的歌单（模拟）') && document.getElementById('results').textContent.includes('刚收藏的歌单（模拟）')");
    const synced = await browser.evalJs(`(() => ({
      text: document.getElementById('results').textContent,
      created: document.querySelectorAll('#results .card').length
    }))()`);
    assert.match(synced.text, /创建歌单 · 2/);
    assert.match(synced.text, /收藏歌单 · 1/);
    assert.equal(synced.created, 3);

    // 停留在“我的歌单”不操作，后台定时同步也会自动出现新歌单。
    version = 3;
    await browser.waitFor("document.getElementById('results').textContent.includes('定时同步歌单（模拟）')", 8000);
    assert.match(await browser.evalJs("document.getElementById('results').textContent"), /创建歌单 · 3/);

    // 从后台回到前台时立即再同步一次（模拟手机切回 App）。
    version = 4;
    fixture.setMineHandler(async (platformName) => {
      if (platformName !== 'ne') return null;
      return {
        ok: true,
        created: [{ id: 'pl-ne-4', name: '回前台同步歌单（模拟）', count: 4 }],
        subscribed: [{ id: 'pl-ne-sub-2', name: '回前台收藏歌单（模拟）', count: 6 }],
        likedPlaylistId: ''
      };
    });
    await browser.evalJs("document.dispatchEvent(new Event('visibilitychange'))");
    await browser.waitFor("document.getElementById('results').textContent.includes('回前台同步歌单（模拟）') && document.getElementById('results').textContent.includes('回前台收藏歌单（模拟）')", 3000);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
