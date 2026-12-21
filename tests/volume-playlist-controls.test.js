'use strict';

// 隔离验证：播放坞音量按钮/滑条、歌单点歌替换队列、歌单歌曲加号与移除播放整张。
// 浏览器用例只连假后端；服务端用例使用假播放器/假适配器，不接触真实账号或 8787。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createNeteaseWeb } = require('../server/platform/netease-web');
const { createQQWebService } = require('../server/qq-web-service');
const { createServer } = require('../server/index');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { launchEdgeCdp, findEdgeBinary } = require('./edge-cdp-helper');
const {
  createFakeQQWebAdapter,
  createFakePlatform,
  createMockQQFetchJson
} = require('./qq-web-fakes');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function pair(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = ${JSON.stringify(PAIR_CODE)};
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent.length > 0");
}

function setRangeValue(browser, value) {
  return browser.evalJs(`(() => {
    const range = document.getElementById('volumeRange');
    range.value = ${JSON.stringify(String(value))};
    range.dispatchEvent(new Event('input', { bubbles: true }));
    range.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

test('播放坞音量：与模式键对称，点击/触屏调真实音量并读回，切源同步、失败回退、不可用禁用', async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('volume').disabled === false");

    const layout = await browser.evalJs(`(() => {
      const box = id => {
        const r = document.getElementById(id).getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const transport = document.querySelector('.transport').getBoundingClientRect();
      const progress = document.querySelector('.progress').getBoundingClientRect();
      return {
        volume: box('volume'), mode: box('mode'), dockHeight: box('playerDock').height,
        transportLeft: transport.left, transportRight: transport.right, progressBottom: progress.bottom,
        panelHidden: document.getElementById('volumePanel').hidden,
        label: document.getElementById('volume').getAttribute('aria-label'),
        sliderValue: document.getElementById('volumeRange').value,
        valueText: document.getElementById('volumeValue').textContent
      };
    })()`);
    assert.ok(layout.volume.width >= 44 && layout.volume.height >= 44, '音量按钮可触控');
    assert.ok(Math.abs(layout.volume.left - layout.transportLeft) <= 2, '音量按钮位于播放卡左下角');
    assert.ok(Math.abs(layout.mode.right - layout.transportRight) <= 2, '模式按钮位于播放卡右下角');
    assert.ok(Math.abs(layout.volume.top - layout.mode.top) <= 1.5 && Math.abs(layout.volume.height - layout.mode.height) <= 1.5, '音量按钮与模式按钮左右对称');
    assert.ok(layout.volume.bottom > layout.progressBottom, '音量按钮在进度条下方，不覆盖进度条');
    assert.equal(layout.panelHidden, true);
    assert.equal(layout.label, '音量：60%');
    assert.equal(layout.sliderValue, '60');
    assert.equal(layout.valueText, '60%');

    // 点击打开滑条，卡片向上展开，播放控件仍完整可见可操作。
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("!document.getElementById('volumePanel').hidden && document.getElementById('playerDock').classList.contains('volume-open')");
    const openUi = await browser.evalJs(`(() => ({
      expanded: document.getElementById('volume').getAttribute('aria-expanded'),
      dockHeight: document.getElementById('playerDock').getBoundingClientRect().height,
      rangeDisabled: document.getElementById('volumeRange').disabled,
      rangeValue: document.getElementById('volumeRange').value,
      valueText: document.getElementById('volumeValue').textContent,
      toggleHeight: document.getElementById('toggle').getBoundingClientRect().height,
      modeDisabled: document.getElementById('mode').disabled,
      panelRect: (() => { const r = document.getElementById('volumePanel').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })(),
      progressRect: (() => { const r = document.getElementById('toggle').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()
    }))()`);
    assert.equal(openUi.expanded, 'true');
    assert.equal(openUi.rangeDisabled, false);
    assert.equal(openUi.rangeValue, '60');
    assert.equal(openUi.valueText, '60%');
    assert.ok(openUi.dockHeight > layout.dockHeight + 30, '打开滑条时卡片向上展开，不挤压原有内容');
    assert.ok(openUi.panelRect.bottom <= openUi.progressRect.top, '滑条位于播放键上方，不遮挡播放键');
    assert.ok(openUi.toggleHeight >= 44);
    assert.equal(openUi.modeDisabled, false);

    // 鼠标/键盘式 input+change：实际发请求并读回。
    await setRangeValue(browser, 35);
    await waitUntil(() => Math.abs(fixture.model.ne.volume - 0.35) < 0.001, 4000, '网易云音量更新为 35%');
    await browser.waitFor("document.getElementById('volumeRange').value === '35' && document.getElementById('volumeValue').textContent === '35%' && document.getElementById('volume').getAttribute('aria-label') === '音量：35%'");
    const volumeCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/volume').at(-1);
    assert.deepEqual(volumeCall.body, { platform: 'ne', volume: 0.35 });

    // 失败不假成功：提示原因并把滑条恢复为真实音量。
    fixture.setVolumeHandler(async () => ({ fail: true, message: '模拟音量调节失败：未读回变化' }));
    await setRangeValue(browser, 80);
    await browser.waitFor("document.getElementById('toast').textContent.includes('模拟音量调节失败') && document.getElementById('volumeRange').value === '35' && document.getElementById('volumeValue').textContent === '35%'");
    assert.equal(fixture.model.ne.volume, 0.35, '失败后真实音量未被伪改');

    // 成功后按后端读回值校准显示（模拟点击坐标偏差导致实际落在 62%）。
    fixture.setVolumeHandler(async () => ({ actual: 0.62, delayMs: 20 }));
    await setRangeValue(browser, 50);
    await waitUntil(() => Math.abs(fixture.model.ne.volume - 0.62) < 0.001, 4000, '后端读回实际 62%');
    await browser.waitFor("document.getElementById('volumeRange').value === '62' && document.getElementById('volumeValue').textContent === '62%' && document.getElementById('volume').getAttribute('aria-label') === '音量：62%'");
    fixture.setVolumeHandler(null);

    // 触屏拖动滑条：touchstart/move/end 同样提交并读回。
    const sliderBox = await browser.evalJs(`(() => {
      const r = document.getElementById('volumeRange').getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    const y = Math.round(sliderBox.top + sliderBox.height / 2);
    const xAt = ratio => Math.round(sliderBox.left + sliderBox.width * ratio);
    const point = x => ({ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 });
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(xAt(0.2))] });
    await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(xAt(0.5))] });
    await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(xAt(0.76))] });
    await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitUntil(() => Math.abs(fixture.model.ne.volume - 0.76) <= 0.04, 4000, '触屏拖动后网易云音量约 76%');
    const neVolumeAfterTouch = fixture.model.ne.volume;
    const expectedPct = Math.round(neVolumeAfterTouch * 100) + '%';
    await browser.waitFor(`document.getElementById('volumeValue').textContent === ${JSON.stringify(expectedPct)}`);

    // 关闭方式：再次点音量键、点击外部、按 Esc、点模式键（互斥收起）。
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("document.getElementById('volumePanel').hidden && !document.getElementById('playerDock').classList.contains('volume-open') && document.getElementById('volume').getAttribute('aria-expanded') === 'false'");
    assert.ok(Math.abs(await browser.evalJs("document.getElementById('playerDock').getBoundingClientRect().height") - layout.dockHeight) <= 1, '收起后恢复原高度');

    await browser.evalJs("document.getElementById('volume').click(); document.getElementById('song').click()");
    await browser.waitFor("document.getElementById('volumePanel').hidden");
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("!document.getElementById('volumePanel').hidden");
    await browser.evalJs("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await browser.waitFor("document.getElementById('volumePanel').hidden");

    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("!document.getElementById('volumePanel').hidden");
    await browser.evalJs("document.getElementById('mode').click()");
    await browser.waitFor("document.getElementById('volumePanel').hidden");
    await browser.waitFor("document.getElementById('mode').getAttribute('data-mode') === '1'");

    // 切换音源：播放坞切到 QQ 后显示对应播放器音量，操作也发给 QQ。
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("!document.getElementById('volumePanel').hidden");
    fixture.applyTrack('qq', fixture.model.queues.qq[0]);
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('volume').getAttribute('aria-label') === '音量：70%' && document.getElementById('volumeRange').value === '70' && !document.getElementById('volumePanel').hidden");
    await setRangeValue(browser, 42);
    await waitUntil(() => Math.abs(fixture.model.qq.volume - 0.42) < 0.001, 4000, 'QQ 音量更新为 42%');
    assert.ok(Math.abs(fixture.model.ne.volume - neVolumeAfterTouch) < 0.001, '调 QQ 音量不应改动网易云音量');
    await browser.waitFor("document.getElementById('volumeRange').value === '42' && document.getElementById('volumeValue').textContent === '42%'");
    const qqCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/volume').at(-1);
    assert.deepEqual(qqCall.body, { platform: 'qq', volume: 0.42 });

    // 播放器侧读不到音量：按钮禁用并收起滑条，不假报可调。
    const volumeCallsBefore = fixture.calls.filter(c => c.path === '/api/volume').length;
    fixture.setState('qq', { volume: null });
    await browser.evalJs("tick(true)");
    await browser.waitFor("document.getElementById('volume').disabled === true && document.getElementById('volume').getAttribute('aria-label') === '音量不可用' && document.getElementById('volumePanel').hidden");
    await browser.evalJs("document.getElementById('volume').click()");
    await sleep(120);
    assert.equal(await browser.evalJs("document.getElementById('volumePanel').hidden"), true);
    assert.equal(fixture.calls.filter(c => c.path === '/api/volume').length, volumeCallsBefore);

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('音量面板键盘焦点与 568×320 矮横屏歌词+音量布局', async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  fixture.setCaps(() => ({
    ok: true, chrome: true, os: 'win32',
    ne: {
      webPlayer: false, loggedIn: true, transport: true, status: true, timeline: true,
      seek: true, mode: true, queue: true, volume: true, favorite: true,
      accountPlaylists: true, playlistPlay: true, playlistOpen: true
    },
    qq: {
      webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true,
      mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true,
      volume: true, favorite: true, loggedIn: null
    },
    reopen: { supported: false, sources: [] }
  }));
  let browser = null;
  const pressKey = async (key, code, keyCode) => {
    const params = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    if (key === 'Enter') params.text = '\r';
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  };
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);
    await browser.waitFor("document.getElementById('volume').disabled === false && !document.getElementById('lyricsHandle').hidden");

    // 键盘 Enter 打开面板后立即聚焦滑条，方向键直接生效。
    await browser.evalJs("document.getElementById('volume').focus()");
    await pressKey('Enter', 'Enter', 13);
    await browser.waitFor("!document.getElementById('volumePanel').hidden && document.activeElement && document.activeElement.id === 'volumeRange'");
    const beforeRange = await browser.evalJs("Number(document.getElementById('volumeRange').value)");
    await pressKey('ArrowRight', 'ArrowRight', 39);
    await waitUntil(() => Math.abs(fixture.model.ne.volume - (beforeRange + 1) / 100) < 0.001, 4000, '方向键调节音量');
    await browser.waitFor(`document.activeElement.id === 'volumeRange' && Number(document.getElementById('volumeRange').value) === ${beforeRange + 1}`);

    // Escape 关闭后把焦点还给音量按钮。
    await pressKey('Escape', 'Escape', 27);
    await browser.waitFor("document.getElementById('volumePanel').hidden && document.activeElement && document.activeElement.id === 'volume'");

    // 568×320 矮横屏：同时展开歌词和音量，dock 不得盖住顶部栏或纵向溢出。
    await browser.setViewport(568, 320, true);
    await sleep(120);
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('playerDock').classList.contains('lyrics-open') && !document.getElementById('lyricsPanel').hidden");
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("document.getElementById('playerDock').classList.contains('volume-open') && !document.getElementById('volumePanel').hidden && !document.getElementById('playerDock').classList.contains('snapping') && document.getElementById('playerDock').style.height === ''");
    await sleep(80);
    const layout = await browser.evalJs(`(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const top = document.querySelector('.top');
      const dock = document.getElementById('playerDock');
      const controls = document.getElementById('dockControls');
      const toggle = document.getElementById('toggle');
      const mode = document.getElementById('mode');
      const volume = document.getElementById('volume');
      const range = document.getElementById('volumeRange');
      const lyrics = document.getElementById('lyricsPanel');
      return {
        top: rect(top), dock: rect(dock), controls: rect(controls), toggle: rect(toggle),
        mode: rect(mode), volume: rect(volume), range: rect(range), lyrics: rect(lyrics),
        innerHeight, innerWidth,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        overflowY: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1
      };
    })()`);
    assert.ok(layout.dock.top >= layout.top.bottom, `dock 不应盖住顶部栏：dock.top=${layout.dock.top}, top.bottom=${layout.top.bottom}`);
    assert.ok(layout.dock.top >= 0 && layout.dock.bottom <= layout.innerHeight, 'dock 应完整位于视口内');
    assert.ok(layout.dock.bottom <= layout.innerHeight, 'dock 不应纵向溢出视口');
    assert.ok(layout.toggle.bottom <= layout.dock.bottom && layout.toggle.top >= layout.dock.top, '播放键应留在 dock 内');
    assert.ok(layout.volume.top >= layout.dock.top && layout.volume.bottom <= layout.dock.bottom, '音量键应完整可见');
    assert.ok(layout.mode.top >= layout.dock.top && layout.mode.bottom <= layout.dock.bottom, '模式键应完整可见');
    assert.ok(layout.range.top >= layout.dock.top && layout.range.bottom <= layout.toggle.top, '音量滑条应在播放键上方且完整位于 dock 内');
    assert.ok(layout.controls.bottom <= layout.dock.bottom, '播控区不应溢出 dock');
    assert.ok(layout.lyrics.top >= layout.dock.top && layout.lyrics.bottom <= layout.controls.top, '歌词区不应挤压播控');
    assert.equal(layout.overflowX, false, '矮横屏不应横向溢出');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('歌单：无播放整张按钮，每首右侧加号只插入下一首，点歌用整张歌单替换队列并从该首开始', async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.setViewport(320, 568, true);
    await pair(browser);
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");

    // 打开网易云歌单：没有播放整张按钮，每行右侧都有与搜索结果一致的加号。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '歌单';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1 && document.getElementById('results').getAttribute('aria-busy') === 'false'");
    const searchAdd = await browser.evalJs(`(() => {
      const b = document.querySelector('#results [data-add-id]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { className: b.className, title: b.title, aria: b.getAttribute('aria-label'), width: r.width, height: r.height, svg: b.querySelector('svg')?.innerHTML || '' };
    })()`);
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 8");
    const detailUi = await browser.evalJs(`(() => {
      const addButtons = [...document.querySelectorAll('#detail .songlist li .queue-add')];
      const row = document.querySelector('#detail .songlist li').getBoundingClientRect();
      const plus = addButtons[0].getBoundingClientRect();
      const first = addButtons[0];
      return {
        playAll: Boolean(document.querySelector('#detail .playall') || document.querySelector('#detail .detail-actions')),
        addCount: addButtons.length,
        addDisabled: addButtons.map(b => b.disabled),
        plus: { className: first.className, title: first.title, aria: first.getAttribute('aria-label'), width: plus.width, height: plus.height, svg: first.querySelector('svg')?.innerHTML || '', rightGap: row.right - plus.right },
        rowsOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    })()`);
    assert.equal(detailUi.playAll, false, '歌单上方播放整张按钮已移除');
    assert.equal(detailUi.addCount, 8);
    assert.deepEqual(detailUi.addDisabled, Array(8).fill(false));
    assert.equal(detailUi.rowsOverflow, false);
    if (searchAdd) {
      assert.equal(detailUi.plus.className, searchAdd.className);
      assert.equal(detailUi.plus.title, searchAdd.title);
      assert.equal(detailUi.plus.svg, searchAdd.svg);
      assert.ok(Math.abs(detailUi.plus.width - searchAdd.width) <= 1 && Math.abs(detailUi.plus.height - searchAdd.height) <= 1);
    }
    assert.ok(detailUi.plus.width >= 44 && detailUi.plus.height >= 44);
    assert.ok(detailUi.plus.rightGap >= 0 && detailUi.plus.rightGap <= 8, '加号位于每行最右侧');

    // 点加号：只插入当前曲下一首，不替换播放列表、不触发点播。
    const playCallsBefore = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length;
    const queueBefore = fixture.model.queues.ne.map(t => t.id);
    const songBefore = await browser.evalJs("document.getElementById('song').textContent");
    const targetSong = fixture.model.playlists.ne.songs[3];
    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"3\"] .queue-add').click()");
    await waitUntil(() => fixture.model.queues.ne.some(t => t.id === targetSong.id), 3000, '歌单加号插入歌曲');
    assert.equal(fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length, playCallsBefore, '加号不应触发点播');
    assert.deepEqual(fixture.model.queues.ne.map(t => t.id), [queueBefore[0], targetSong.id, ...queueBefore.slice(1)], '只把歌曲插入下一首');
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), songBefore);
    const addCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue').at(-1);
    assert.deepEqual(addCall.body, { action: 'add-next', id: targetSong.id });
    await browser.waitFor("document.getElementById('toast').textContent === '已添加到下一首'");
    assert.equal(await browser.evalJs("document.querySelectorAll('#detail .songlist li .queue-add.is-pending').length"), 0);

    // 点击歌单第 5 首：请求携带 index:4，队列换成整张歌单并从第 5 首开始。
    const playlistSongs = fixture.model.playlists.ne.songs;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"4\"]').click()");
    await waitUntil(() => fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').some(c => c.body.index === 4), 4000, '点歌请求携带 index:4');
    const playCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').at(-1);
    assert.deepEqual(playCall.body, { platform: 'ne', id: 'pl-ne-1', index: 4 });
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(playlistSongs[4].name)} && document.getElementById('badge').textContent === '播放中'`);
    assert.deepEqual(fixture.model.queues.ne.map(t => t.id), playlistSongs.map(t => t.id), '播放队列应替换为整张歌单');
    assert.equal(fixture.model.ne.queueIndex, 4);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 8 && document.querySelector('#results .queue-item.current')?.dataset.index === '4'");
    assert.deepEqual(await browser.evalJs("[...document.querySelectorAll('#results .queue-item .q-name')].map(e => e.textContent)"), playlistSongs.map(t => t.name));

    // QQ 歌单：加号按 QQ 歌曲标识插入下一首；点歌同样替换队列并从该首开始。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '歌单';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1 && document.getElementById('results').getAttribute('aria-busy') === 'false'");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length === 6");
    assert.equal(await browser.evalJs("Boolean(document.querySelector('#detail .playall'))"), false);
    const qqSongs = fixture.model.playlists.qq.songs;
    const qqQueueBefore = fixture.model.queues.qq.map(t => t.mid);
    const qqAddCallsBefore = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue' && c.body.platform === 'qq').length;
    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"2\"] .queue-add').click()");
    await waitUntil(() => fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue' && c.body.platform === 'qq').length > qqAddCallsBefore && fixture.model.queues.qq.length === qqQueueBefore.length + 1, 3000, 'QQ 歌单加号插入歌曲');
    const qqAddCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue').at(-1);
    assert.deepEqual(qqAddCall.body, { platform: 'qq', action: 'add-next', id: qqSongs[2].mid });
    assert.equal(fixture.model.queues.qq.length, qqQueueBefore.length + 1);
    assert.equal(fixture.model.queues.qq[1].mid, qqSongs[2].mid, 'QQ 加号只插入下一首');
    const playCallsBeforeQq = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"1\"]').click()");
    await waitUntil(() => fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length > playCallsBeforeQq, 4000, 'QQ 歌单点歌请求');
    const qqPlayCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').at(-1);
    assert.deepEqual(qqPlayCall.body, { platform: 'qq', id: 'pl-qq-1', index: 1 });
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(qqSongs[1].name)} && document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'qq'`, 6000);
    assert.deepEqual(fixture.model.queues.qq.map(t => t.mid), qqSongs.map(t => t.mid), 'QQ 点歌应替换为整张歌单');
    assert.equal(fixture.model.qq.queueIndex, 1);

    // 空歌单与窄屏：显示空状态、无播放整张按钮、不横向溢出。
    fixture.model.playlists.ne.songs = [];
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'ne'");
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '歌单';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1 && document.getElementById('results').getAttribute('aria-busy') === 'false'");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && Boolean(document.getElementById('playStatus')?.textContent.includes('还没有歌曲'))");
    const emptyUi = await browser.evalJs(`(() => ({
      playAll: Boolean(document.querySelector('#detail .playall') || document.querySelector('#detail .detail-actions')),
      rows: document.querySelectorAll('#detail .songlist li').length,
      status: document.getElementById('playStatus').textContent,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
    }))()`);
    assert.equal(emptyUi.playAll, false);
    assert.equal(emptyUi.rows, 0);
    assert.match(emptyUi.status, /还没有歌曲/);
    assert.equal(emptyUi.overflow, false, '320px 窄屏空歌单不横向溢出');

    // 窄屏打开音量滑条也不横向溢出或遮挡播放键。
    await browser.evalJs("document.getElementById('volume').click()");
    await browser.waitFor("!document.getElementById('volumePanel').hidden");
    const narrowUi = await browser.evalJs(`(() => {
      const panel = document.getElementById('volumePanel').getBoundingClientRect();
      const toggle = document.getElementById('toggle').getBoundingClientRect();
      const volume = document.getElementById('volume').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        panelInside: panel.left >= 0 && panel.right <= innerWidth,
        panelAboveToggle: panel.bottom <= toggle.top,
        volumeVisible: volume.width >= 44 && volume.height >= 44
      };
    })()`);
    assert.equal(narrowUi.overflow, false);
    assert.equal(narrowUi.panelInside, true);
    assert.equal(narrowUi.panelAboveToggle, true);
    assert.equal(narrowUi.volumeVisible, true);

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('网易云 setVolume：校准并读回实际音量，非法值或无法读回时明确失败', async () => {
  let actual = 0.2;
  const coords = [];
  const session = {
    isAlive: () => true,
    evaluate: async expression => {
      const operation = expression.match(/\)\("([\w-]+)", /)?.[1];
      if (operation === 'status') {
        return {
          known: true, loggedIn: true, activated: true, id: '125', title: '曲目',
          playing: false, playingIntent: false, playbackBlocked: false, autoplayBlocked: false,
          autoplayBlocks: 0, autoplayAttempts: 0, position: 0, duration: 0, volume: actual,
          playMode: 0, focused: false
        };
      }
      if (operation === 'volume') {
        const matched = expression.match(/\)\("volume", (-?[\d.]+)\)/);
        assert.ok(matched);
        const coord = Number(matched[1]);
        coords.push(coord);
        actual = Math.max(0, Math.min(1, 1.08 * coord - 0.07));
        return true;
      }
      throw new Error('unexpected operation: ' + operation);
    }
  };
  const web = createNeteaseWeb(() => session, { pollMs: 1 });
  const result = await web.setVolume(0.67);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verified, true);
  assert.ok(Math.abs(result.volume - 0.67) <= 0.01, String(result.volume));
  assert.ok(coords.length >= 2, '应按官网实际读回校准坐标');
  assert.ok(Math.abs(actual - 0.67) <= 0.01);

  const invalid = await web.setVolume(1.2);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid-volume');
  assert.equal(invalid.status, 400);

  const unchanged = await web.setVolume(result.volume);
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.unchanged, true);

  const deadSession = {
    isAlive: () => true,
    evaluate: async expression => {
      const operation = expression.match(/\)\("([\w-]+)", /)?.[1];
      if (operation === 'status') {
        return {
          known: true, loggedIn: true, activated: true, id: '125', title: '曲目',
          playing: false, playingIntent: false, playbackBlocked: false, autoplayBlocked: false,
          autoplayBlocks: 0, autoplayAttempts: 0, position: 0, duration: 0, volume: 0.3,
          playMode: 0, focused: false
        };
      }
      if (operation === 'volume') return false;
      throw new Error('unexpected operation: ' + operation);
    }
  };
  const blocked = await createNeteaseWeb(() => deadSession, { pollMs: 1 }).setVolume(0.8);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'volume-not-verified');
  assert.equal(blocked.status, 409);
  assert.equal(blocked.volume, 0.3);
});

test('QQ 服务 headless 路径透传 extraControls，能力声明与音量动作一致', async () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qq-extra-controls-'));
  const service = createQQWebService({
    enabled: true, mode: 'headless', extraControls: true, profileDir, env: {}, platform: process.platform
  });
  try {
    assert.ok(service);
    const caps = await service.caps();
    assert.equal(caps.capabilities.volume, true);
    const result = await service.act('volume', { value: 0.5 });
    assert.notEqual(result.code, 'unsupported', '启用 extraControls 的 headless 适配器应接受音量动作而不是报 unsupported');
    assert.equal(result.code, 'not-started');
  } finally {
    await service.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
});

test('服务端 /api/volume：QQ 与网易云分别设置并读回，失败/非法值不假成功', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-volume-api-'));
  const adapter = createFakeQQWebAdapter({ userActivated: true, visible: true });
  const fakePlatform = createFakePlatform({ nePlaying: true });
  const upstream = createMockQQFetchJson();
  const appServer = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '135790',
    platform: fakePlatform.platform,
    fetchJson: upstream.fetchJson,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-web-profile' },
    qqWebAdapter: adapter,
    extraControls: true,
    webStateTtlMs: 0
  });
  const request = ({ method = 'GET', pathName, body, token }) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(token ? { 'x-token': token } : {})
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
  let port;
  try {
    const started = await appServer.start();
    port = started.port;
    const paired = await request({ method: 'POST', pathName: '/api/pair', body: { code: '135790' } });
    assert.equal(paired.status, 200);
    const token = paired.json.token;
    const api = (pathName, opt = {}) => request({ port, pathName, method: opt.method || 'GET', body: opt.body, token });

    const bad = await api('/api/volume', { method: 'POST', body: { platform: 'qq', volume: 2 } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.equal(bad.json.code, 'invalid-volume');

    const qqSet = await api('/api/volume', { method: 'POST', body: { platform: 'qq', volume: 0.28 } });
    assert.equal(qqSet.status, 200, qqSet.text);
    assert.equal(qqSet.json.ok, true);
    assert.equal(qqSet.json.volume, 0.28);
    assert.equal(adapter.volume(), 0.28);
    const qqState = await api('/api/state?force=1');
    assert.equal(qqState.json.qq.volume, 0.28);

    const neSet = await api('/api/volume', { method: 'POST', body: { platform: 'ne', volume: 0.42 } });
    assert.equal(neSet.status, 200, neSet.text);
    assert.equal(neSet.json.ok, true);
    assert.equal(neSet.json.volume, 0.42);
    const neState = await api('/api/state?force=1');
    assert.equal(neState.json.ne.volume, 0.42);
    assert.equal(fakePlatform.calls.filter(c => c.method === 'setVolume').at(-1).volume, 0.42);

    adapter.setVolumeFail(true);
    const failed = await api('/api/volume', { method: 'POST', body: { platform: 'qq', volume: 0.8 } });
    assert.equal(failed.status, 409);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.code, 'volume-not-verified');
    assert.equal(adapter.volume(), 0.28, '失败时不应改写音量或假成功');
  } finally {
    await appServer.close().catch(() => {});
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  }
});
