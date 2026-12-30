'use strict';

// 隔离验证：搜索歌曲与歌单详情中，已在当前播放列表（队列）的歌曲把右侧加号换成确认图标，
// 不显示额外文字；添加后立即更新，点歌单替换队列后整张歌单同步；只连假后端，不接触真实账号或服务。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = (browser, expr, timeoutMs = 25000) => browser.waitFor(expr, timeoutMs);

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label);
}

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

test('搜索与歌单：已在播放列表的歌显示确认图标而非加号，不加多余文字，添加和整队替换后同步', { timeout: 90000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.setViewport(320, 568, true);
    await pair(browser);

    // 网易云搜索：队列里已有前两首，第三首未在队列中。
    await searchAndWait(browser, '海风');
    await wait(browser, "document.querySelectorAll('#results .queue-item').length === 3 && document.querySelectorAll('#results .queue-add.is-added').length === 2");
    const searchUi = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return {
        rows: rows.map(li => {
          const btn = li.querySelector('.queue-add');
          const svg = btn.querySelector('svg');
          return {
            key: li.dataset.trackKey,
            marked: li.classList.contains('in-queue'),
            added: btn.classList.contains('is-added'),
            paths: svg ? svg.querySelectorAll('path').length : 0,
            title: btn.title,
            aria: btn.getAttribute('aria-label'),
            addDisabled: btn.disabled,
            artist: li.querySelector('.q-art').textContent,
            text: li.textContent,
            height: li.getBoundingClientRect().height
          };
        }),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        leftoverTags: document.querySelectorAll('#results .inqueue-tag, #results .inqueue-sep').length
      };
    })()`);
    assert.deepEqual(searchUi.rows.map(r => r.key), ['ne-track-01', 'ne-track-02', 'ne-track-long']);
    assert.deepEqual(searchUi.rows.map(r => r.marked), [true, true, false]);
    assert.deepEqual(searchUi.rows.map(r => r.added), [true, true, false]);
    assert.deepEqual(searchUi.rows.map(r => r.paths), [1, 1, 2], '已入队为确认图标，未入队仍为加号');
    assert.equal(searchUi.rows[0].title, '已在播放列表，点击移到下一首');
    assert.equal(searchUi.rows[2].title, '添加到下一首');
    assert.match(searchUi.rows[0].aria, /已在播放列表/);
    assert.match(searchUi.rows[2].aria, /^添加 .* 到下一首$/);
    assert.deepEqual(searchUi.rows.map(r => r.artist), ['虚构组合', '纸船', '虚构组合'], '第二行只保留歌手，不显示状态文字');
    assert.equal(searchUi.rows.some(r => r.text.includes('已在播放列表')), false, '行内不出现“已在播放列表”文字');
    assert.deepEqual(searchUi.rows.map(r => r.addDisabled), [false, false, false], '确认图标按钮仍可点，点击可移到下一首');
    assert.equal(searchUi.leftoverTags, 0);
    assert.ok(Math.max(...searchUi.rows.map(r => r.height)) - Math.min(...searchUi.rows.map(r => r.height)) <= 1, '图标变化不改变行高');
    assert.equal(searchUi.overflow, false, '320px 窄屏不横向溢出');

    // 点未在队列中的歌曲加号：右侧立即换成确认图标，不触发点播、不增加文字。
    await browser.evalJs("document.querySelector('#results .queue-item[data-track-key=\"ne-track-long\"] .queue-add').click()");
    await wait(browser, "document.getElementById('toast').textContent === '已添加到下一首' && document.querySelectorAll('#results .queue-add.is-added').length === 3");
    const afterAdd = await browser.evalJs(`(() => {
      const row = document.querySelector('#results .queue-item[data-track-key="ne-track-long"]');
      const btn = row.querySelector('.queue-add');
      return {
        marked: row.classList.contains('in-queue'),
        added: btn.classList.contains('is-added'),
        paths: btn.querySelectorAll('svg path').length,
        rowText: row.textContent
      };
    })()`);
    assert.equal(afterAdd.marked, true);
    assert.equal(afterAdd.added, true);
    assert.equal(afterAdd.paths, 1);
    assert.equal(afterAdd.rowText.includes('已在播放列表'), false);
    assert.equal(fixture.model.queues.ne.length, 4);

    // 打开网易云歌单：队列里已有的第 1~3 首显示确认图标，其余仍为加号。
    await browser.evalJs("document.querySelector('#results .card').click()");
    await wait(browser, "!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 8 && document.querySelectorAll('#detail .queue-add.is-added').length === 3");
    const detailUi = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#detail .songlist li')];
      return {
        marked: rows.map(li => li.classList.contains('in-queue')),
        added: rows.map(li => li.querySelector('.queue-add').classList.contains('is-added')),
        addButtons: rows.map(li => Boolean(li.querySelector('.queue-add'))),
        addDisabled: rows.map(li => li.querySelector('.queue-add').disabled),
        textHasLabel: rows.some(li => li.textContent.includes('已在播放列表')),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        heights: rows.map(li => li.getBoundingClientRect().height)
      };
    })()`);
    assert.deepEqual(detailUi.marked, [true, true, true, false, false, false, false, false]);
    assert.deepEqual(detailUi.added, [true, true, true, false, false, false, false, false]);
    assert.deepEqual(detailUi.addButtons, Array(8).fill(true));
    assert.deepEqual(detailUi.addDisabled, Array(8).fill(false));
    assert.equal(detailUi.textHasLabel, false, '歌单行内不出现“已在播放列表”文字');
    assert.equal(detailUi.overflow, false, '320px 窄屏歌单不横向溢出');
    assert.ok(Math.max(...detailUi.heights) - Math.min(...detailUi.heights) <= 1, '歌单图标变化不改变行高');

    // 歌单里点第 4 首的加号：该行也换成确认图标。
    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"3\"] .queue-add').click()");
    await wait(browser, "document.querySelectorAll('#detail .queue-add.is-added').length === 4");
    assert.equal(await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"3\"]').classList.contains('in-queue')"), true);

    // 点歌单第 4 首播放：整张歌单替换队列，随后所有 8 行的加号都换成确认图标。
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"3\"]').click()");
    await wait(browser, "document.querySelectorAll('#detail .queue-add.is-added').length === 8");
    await waitUntil(() => fixture.model.queues.ne.length === 8, 3000, '歌单替换播放队列');
    assert.deepEqual(fixture.model.queues.ne.map(t => t.id), fixture.model.playlists.ne.songs.map(t => t.id));

    // QQ：只保留队列前两首，歌单前两首显示确认图标，第 3 首仍为加号；加号后同步替换。
    fixture.model.queues.qq = fixture.model.queues.qq.slice(0, 2);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await wait(browser, "document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await searchAndWait(browser, '歌单');
    await wait(browser, "document.querySelectorAll('#results .card').length >= 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await wait(browser, "!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 6 && document.querySelectorAll('#detail .queue-add.is-added').length === 2");
    const qqDetail = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#detail .songlist li')];
      return {
        keys: rows.map(li => li.dataset.trackKey),
        marked: rows.map(li => li.classList.contains('in-queue')),
        added: rows.map(li => li.querySelector('.queue-add').classList.contains('is-added')),
        textHasLabel: rows.some(li => li.textContent.includes('已在播放列表'))
      };
    })()`);
    assert.equal(qqDetail.keys[0], '002cZQWJ4cEjkr');
    assert.equal(qqDetail.keys[1], '002cZQWJ4cE0001');
    assert.deepEqual(qqDetail.marked, [true, true, false, false, false, false]);
    assert.deepEqual(qqDetail.added, [true, true, false, false, false, false]);
    assert.equal(qqDetail.textHasLabel, false);

    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"2\"] .queue-add').click()");
    await wait(browser, "document.querySelectorAll('#detail .queue-add.is-added').length === 3");
    const qqAddCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue').at(-1);
    assert.deepEqual(qqAddCall.body, { platform: 'qq', action: 'add-next', id: '002cZQWJ4cE0002' });
    assert.equal(await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"2\"]').classList.contains('in-queue')"), true);

    // 队列页本身不显示“已在播放列表”标记或确认按钮。
    await browser.evalJs("document.getElementById('queue').click()");
    await wait(browser, "document.querySelectorAll('#results .queue-item').length === 3");
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .inqueue-tag').length"), 0);
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .queue-add').length"), 0);

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
