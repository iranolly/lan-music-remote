'use strict';

// 隔离验证：歌曲搜索结果按 20 首分页，歌曲列表下方“更多”按钮续读下一批 20 首，
// 歌单结果仍在歌曲列表之后；加载失败可重试，新搜索不会混入旧“更多”响应。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = (browser, expr, timeoutMs = 25000) => browser.waitFor(expr, timeoutMs);

async function pair(browser) {
  await wait(browser, "!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = ${JSON.stringify(PAIR_CODE)};
    document.getElementById('pairBtn').click();
  })()`);
  // 等播放坞真正读到状态（不是“正在读取播放状态…”），配对后的自动歌单加载才不会晚到并覆盖随后的搜索。
  await wait(browser, "document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
}

async function searchAndWait(browser, q) {
  await browser.evalJs(`(() => {
    document.getElementById('q').value = ${JSON.stringify(q)};
    document.getElementById('search').click();
  })()`);
  await wait(browser, "document.getElementById('results').getAttribute('aria-busy') === 'false'");
}

function longTrackList(prefix, count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: overrides[i] || `${prefix}-${i}`,
    name: `${prefix}歌曲 ${String(i + 1).padStart(2, '0')}`,
    artist: `歌手${i % 5}`
  }));
}

test('搜索歌曲每次 20 首：更多按钮在歌曲下方、歌单之前，点一次加 20 首，失败可重试', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  let failMore = false;
  try {
    fixture.setSearchHandler(async (q, platform, offset) => {
      if (q !== '多页') return { list: [], tracks: [] };
      if (failMore && offset > 0) return { fail: true, list: [], tracks: [] };
      return {
        list: [{ id: 'pl-ne-1', name: '分页歌单（模拟）', count: 8, creator: '虚构创建者', play: 1200, pic: '' }],
        // 第 1 首与第 26 首已在初始播放队列中，用来确认新追加的行也会带队列标记。
        tracks: longTrackList('分页', 45, { 0: 'ne-track-01', 25: 'ne-track-02' })
      };
    });
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.setViewport(320, 568, true);
    await pair(browser);

    await searchAndWait(browser, '多页');
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-item').length === 20 && document.getElementById('searchMore') && document.querySelectorAll('#searchSongs .queue-add.is-added').length === 1");
    const firstPage = await browser.evalJs(`(() => {
      const results = document.getElementById('results');
      const list = document.getElementById('searchSongs');
      const more = document.getElementById('searchMore');
      const r = more.getBoundingClientRect();
      return {
        order: [...results.children].slice(0, 4).map(el => el.id || el.className),
        moreText: more.textContent,
        moreAria: more.getAttribute('aria-label'),
        moreH: r.height,
        moreAfterList: Boolean(list.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING),
        cards: results.querySelectorAll('.card').length,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    })()`);
    assert.deepEqual(firstPage.order.slice(0, 3), ['sec-title', 'searchSongs', 'searchMore']);
    assert.equal(firstPage.order[3], 'sec-title', '“更多”后面紧跟歌单标题');
    assert.equal(firstPage.moreText, '更多');
    assert.match(firstPage.moreAria, /加载更多歌曲/);
    assert.ok(firstPage.moreH >= 44, '更多按钮可触控');
    assert.equal(firstPage.moreAfterList, true);
    assert.equal(firstPage.cards, 1, '歌单结果仍显示在歌曲列表下方');
    assert.equal(firstPage.overflow, false, '320px 窄屏不横向溢出');

    // 加载失败：保留已加载的 20 首和按钮，可再次点击重试。
    failMore = true;
    await browser.evalJs("document.getElementById('searchMore').click()");
    await wait(browser, "document.getElementById('toast').textContent === '加载更多失败'");
    await wait(browser, "!document.getElementById('searchMore').disabled && document.getElementById('searchMore').textContent === '更多'");
    assert.equal(await browser.evalJs("document.querySelectorAll('#searchSongs .queue-item').length"), 20);

    // 重试成功：追加 20 首，歌单卡片不重复渲染，新追加的已入队歌曲带标记。
    failMore = false;
    await browser.evalJs("document.getElementById('searchMore').click()");
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-item').length === 40 && !document.getElementById('searchMore').disabled");
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-add.is-added').length === 2");
    const secondPage = await browser.evalJs(`(() => ({
      moreText: document.getElementById('searchMore').textContent,
      moreNext: document.getElementById('searchMore').nextElementSibling?.textContent || '',
      cards: document.querySelectorAll('#results .card').length,
      order: [...document.getElementById('results').children].slice(0, 4).map(el => el.id || el.className),
      markedSecond: Boolean(document.querySelector('#searchSongs .queue-item[data-track-key="ne-track-02"] .queue-add.is-added'))
    }))()`);
    assert.equal(secondPage.moreText, '更多');
    assert.equal(secondPage.moreNext, '歌单');
    assert.equal(secondPage.cards, 1, '续读歌曲不会重复渲染歌单');
    assert.deepEqual(secondPage.order.slice(0, 3), ['sec-title', 'searchSongs', 'searchMore']);
    assert.equal(secondPage.markedSecond, true, '追加的已入队歌曲也把加号换成确认图标');
    assert.equal(await browser.evalJs("document.querySelectorAll('#searchSongs .inqueue-tag').length"), 0, '不显示额外文字标记');

    // 最后 5 首加载完后按钮消失。
    await browser.evalJs("document.getElementById('searchMore').click()");
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-item').length === 45 && !document.getElementById('searchMore')");
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .card').length"), 1);
    assert.equal(await browser.evalJs("document.querySelectorAll('#searchSongs .queue-add.is-added').length"), 2);

    const offsets = fixture.calls
      .filter(c => c.path === '/api/search')
      .map(c => new URLSearchParams(c.query).get('offset') || '0');
    assert.deepEqual(offsets, ['0', '20', '20', '40']);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('搜索“更多”在途时发起新搜索：旧响应不会追加到新列表', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    fixture.setSearchHandler(async (q, platform, offset) => {
      if (q === '慢更多') {
        return {
          delayMs: offset > 0 ? 450 : 0,
          list: [{ id: 'pl-ne-1', name: '旧搜索歌单', count: 8, creator: '虚构', play: 1, pic: '' }],
          tracks: longTrackList('旧更多', 45)
        };
      }
      if (q === '新搜索') {
        return {
          list: [],
          tracks: [{ id: 'ne-track-01', name: '新搜索歌曲', artist: '新歌手' }]
        };
      }
      return { list: [], tracks: [] };
    });
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await pair(browser);

    await searchAndWait(browser, '慢更多');
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-item').length === 20 && document.getElementById('searchMore')");
    await browser.evalJs("document.getElementById('searchMore').click()");
    await wait(browser, "document.getElementById('searchMore').disabled && document.getElementById('searchMore').textContent === '正在加载…'");
    await searchAndWait(browser, '新搜索');
    await wait(browser, "document.querySelectorAll('#searchSongs .queue-item').length === 1 && document.querySelector('#searchSongs .q-name').textContent === '新搜索歌曲'");

    await sleep(700);
    const after = await browser.evalJs(`(() => ({
      rows: document.querySelectorAll('#searchSongs .queue-item').length,
      names: [...document.querySelectorAll('#searchSongs .q-name')].map(el => el.textContent),
      more: Boolean(document.getElementById('searchMore'))
    }))()`);
    assert.equal(after.rows, 1);
    assert.deepEqual(after.names, ['新搜索歌曲'], '旧“更多”响应不能混入新搜索结果');
    assert.equal(after.more, false, '新搜索不足 20 首时不显示更多按钮');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
