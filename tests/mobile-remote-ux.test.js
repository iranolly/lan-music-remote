'use strict';

// 手机遥控首版布局与交互回归：隔离假后端 + 无头 Edge（非真实账号/真实音频/实体手机）。
// 覆盖报告八条标准：三尺寸不横溢、播放坞常驻与安全区留白、换台不劫持控制与双播警告、
// 稳定高度与轮询不换节点/不丢焦点、慢/失败点播就地反馈与重试、最后搜索获胜、
// 队列高亮/滚动保持与 320 首播不再占用顶部提示条、桌面两栏固定播放卡。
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

async function setViewport(browser, width, height, mobile) {
  await browser.setViewport(width, height, mobile);
  await sleep(80);
}

async function tick(browser) {
  await browser.evalJs('tick(true)');
  await sleep(80);
}

function rectDiff(a, b) {
  return {
    x: Math.abs(a.x - b.x), y: Math.abs(a.y - b.y),
    w: Math.abs(a.width - b.width), h: Math.abs(a.height - b.height),
    top: Math.abs(a.top - b.top), bottom: Math.abs(a.bottom - b.bottom)
  };
}

const DOCK_BUTTONS_JS = `(() => {
  const ids = ['prev', 'toggle', 'next', 'mode'];
  const out = {};
  for (const id of ids) {
    const r = document.getElementById(id).getBoundingClientRect();
    out[id] = { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  }
  return out;
})()`;

function assertDockButtonsStable(before, after, label) {
  for (const id of Object.keys(before)) {
    const d = rectDiff(before[id], after[id]);
    assert.ok(Math.max(d.x, d.y, d.w, d.h) <= 1, `${label}: ${id} 位置/尺寸变化 ${JSON.stringify(d)}`);
  }
}

test('首版布局：三尺寸不横溢、播放坞常驻与来源分离、320 待首播无顶部提示条、轮询稳定、桌面两栏', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);

    // 390×844：底部常驻播放坞、搜索框首屏、触控尺寸与留白。
    const base390 = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const toggle = document.getElementById('toggle').getBoundingClientRect();
      const prev = document.getElementById('prev').getBoundingClientRect();
      const next = document.getElementById('next').getBoundingClientRect();
      const mode = document.getElementById('mode').getBoundingClientRect();
      const seek = document.getElementById('seek').getBoundingClientRect();
      const searchbox = document.querySelector('.searchbox').getBoundingClientRect();
      return {
        viewport: { w: innerWidth, h: innerHeight },
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        dock: { left: dock.left, right: dock.right, top: dock.top, bottom: dock.bottom, width: dock.width, height: dock.height },
        toggle: { w: toggle.width, h: toggle.height, bottom: toggle.bottom },
        prev: { w: prev.width, h: prev.height }, next: { w: next.width, h: next.height }, mode: { w: mode.width, h: mode.height },
        seek: { h: seek.height },
        searchbox: { top: searchbox.top, bottom: searchbox.bottom },
        source: document.getElementById('soundSource').dataset.source,
        sourceText: document.getElementById('soundSourceText').textContent,
        dockSource: document.getElementById('playerDock').dataset.source,
        song: document.getElementById('song').textContent,
        badge: document.getElementById('badge').textContent
      };
    })()`);
    assert.equal(base390.viewport.w, 390);
    assert.equal(base390.scrollWidth <= base390.clientWidth, true, `390 横向溢出 ${JSON.stringify(base390)}`);
    assert.ok(Math.abs(base390.dock.left - 16) <= 1);
    assert.ok(Math.abs(base390.dock.right - (390 - 16)) <= 1);
    assert.ok(base390.dock.height >= 160 && base390.dock.height <= 184, `播放坞高度异常 ${base390.dock.height}`);
    assert.ok(base390.dock.bottom <= 844 && base390.dock.bottom >= 844 - 16);
    assert.ok(base390.toggle.w >= 60 && base390.toggle.h >= 52, `播放键尺寸 ${JSON.stringify(base390.toggle)}`);
    assert.ok(base390.prev.w >= 44 && base390.prev.h >= 44 && base390.next.w >= 44 && base390.next.h >= 44 && base390.mode.w >= 44 && base390.mode.h >= 44);
    assert.ok(base390.seek.h >= 44, `进度条触控高度 ${base390.seek.h}`);
    assert.ok(base390.searchbox.top >= 0 && base390.searchbox.bottom <= base390.dock.top, `搜索框不在首屏或被测栏遮挡 ${JSON.stringify(base390.searchbox)} ${JSON.stringify(base390.dock)}`);
    assert.ok(844 - base390.toggle.bottom <= 200, '播放键距底超过 200');
    assert.equal(base390.source, 'ne');
    assert.match(base390.sourceText, /网易云/);
    assert.equal(base390.dockSource, 'ne');
    assert.equal(base390.song, '海风信号（模拟曲目）');
    assert.equal(base390.badge, '播放中');

    // 390：长标题、无空格英文、引导出现/消失在播放坞上不引起 >1px 位移。
    const buttonsBefore = await browser.evalJs(DOCK_BUTTONS_JS);
    fixture.setState('ne', {
      title: '沿着海岸线走到信号消失的地方（QQ 歌单特别加长版，附完整前奏与尾声）',
      artist: '虚构组合与远方的朋友们'
    });
    await tick(browser);
    const longTitleLayout = await browser.evalJs(`(() => {
      const song = document.getElementById('song').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        songHeight: song.height,
        text: document.getElementById('song').textContent
      };
    })()`);
    assert.equal(longTitleLayout.overflow, 0);
    assert.match(longTitleLayout.text, /沿着海岸线/);
    assertDockButtonsStable(buttonsBefore, await browser.evalJs(DOCK_BUTTONS_JS), '长标题');
    fixture.setState('ne', { title: 'Supercalifragilisticexpialidocious_Unbroken_English_Title_Without_Any_Spaces_To_Test_Overflow_1234567890', artist: 'UnbrokenArtistNameWithoutSpaces_0123456789' });
    await tick(browser);
    assert.equal(await browser.evalJs('document.documentElement.scrollWidth - document.documentElement.clientWidth'), 0);
    assertDockButtonsStable(buttonsBefore, await browser.evalJs(DOCK_BUTTONS_JS), '无空格英文');

    // 模拟正在浏览 QQ 且网易云在响：换台只换浏览区，不换播放目标、不触发出声。
    fixture.setState('ne', { title: '海风信号（模拟曲目）', artist: '虚构组合' });
    await tick(browser);
    const callsBeforeTab = fixture.calls.filter(c => c.method === 'POST' && /\/(play|act|queue)$/.test(c.path)).length;
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab[data-platform=\"qq\"]').classList.contains('on') && document.getElementById('soundSource').dataset.source === 'ne'");
    const crossBrowse = await browser.evalJs(`(() => ({
      tab: document.querySelector('.tab.on')?.dataset.platform,
      source: document.getElementById('soundSource').dataset.source,
      sourceText: document.getElementById('soundSourceText').textContent,
      dockSource: document.getElementById('playerDock').dataset.source,
      song: document.getElementById('song').textContent,
      toggleDisabled: document.getElementById('toggle').disabled
    }))()`);
    assert.equal(crossBrowse.tab, 'qq');
    assert.equal(crossBrowse.source, 'ne');
    assert.match(crossBrowse.sourceText, /网易云/);
    assert.equal(crossBrowse.dockSource, 'ne');
    assert.equal(crossBrowse.song, '海风信号（模拟曲目）');
    assert.equal(crossBrowse.toggleDisabled, false);
    const callsAfterTab = fixture.calls.filter(c => c.method === 'POST' && /\/(play|act|queue)$/.test(c.path)).length;
    assert.equal(callsAfterTab, callsBeforeTab, '切换浏览来源不能触发出声或控制');
    // 浏览 QQ 时点播放坞暂停：控制的是正在响的网易云，浏览页签仍是 QQ。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停' && document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    let actCalls = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.equal(actCalls.at(-1).body.platform, 'ne');
    assert.equal(actCalls.at(-1).body.action, 'toggle');
    assert.equal(fixture.model.ne.playing, false);
    assert.equal(fixture.model.qq.playing, false);
    assert.equal(await browser.evalJs("document.getElementById('playerDock').dataset.source"), 'ne');
    // 续播仍延续刚暂停的网易云，不因浏览 QQ 而控制 QQ。
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'ne'");
    assert.equal(fixture.model.ne.playing, true);
    assert.equal(await browser.evalJs("document.querySelector('.tab.on')?.dataset.platform"), 'qq');

    // 反向：QQ 正在响，浏览网易云，播放坞仍显示 QQ，一点即暂停 QQ。
    fixture.model.ne.playing = false;
    fixture.applyTrack('qq', fixture.model.queues.qq[0]);
    await tick(browser);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"ne\"]').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.querySelector('.tab.on')?.dataset.platform === 'ne'");
    const reverse = await browser.evalJs(`(() => ({
      source: document.getElementById('soundSource').dataset.source,
      sourceText: document.getElementById('soundSourceText').textContent,
      song: document.getElementById('song').textContent,
      tab: document.querySelector('.tab.on')?.dataset.platform
    }))()`);
    assert.equal(reverse.source, 'qq');
    assert.match(reverse.sourceText, /QQ 音乐/);
    assert.equal(reverse.song, '夜航（模拟曲目）');
    assert.equal(reverse.tab, 'ne');
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    actCalls = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.equal(actCalls.at(-1).body.platform, 'qq');
    assert.equal(fixture.model.qq.playing, false);
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    assert.equal(fixture.model.qq.playing, true);

    // 两边同时播放：警告 + 两个直接暂停按钮。
    fixture.model.ne.playing = true;
    fixture.model.qq.playing = true;
    await tick(browser);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'both' && !document.getElementById('dualWarning').hidden");
    const dual = await browser.evalJs(`(() => {
      const warning = document.getElementById('dualWarning');
      const p1 = document.getElementById('pauseNe').getBoundingClientRect();
      const p2 = document.getElementById('pauseQq').getBoundingClientRect();
      return {
        source: document.getElementById('soundSource').dataset.source,
        text: warning.textContent,
        visible: !warning.hidden && warning.getBoundingClientRect().height > 0,
        p1: { w: p1.width, h: p1.height, text: document.getElementById('pauseNe').textContent },
        p2: { w: p2.width, h: p2.height, text: document.getElementById('pauseQq').textContent },
        scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        labels: [document.getElementById('pauseNe').getAttribute('aria-label'), document.getElementById('pauseQq').getAttribute('aria-label')]
      };
    })()`);
    assert.equal(dual.source, 'both');
    assert.match(dual.text, /两边同时播放/);
    assert.equal(dual.visible, true);
    assert.match(dual.p1.text, /暂停网易云/);
    assert.match(dual.p2.text, /暂停 QQ 音乐/);
    assert.ok(dual.p1.w >= 44 && dual.p1.h >= 44 && dual.p2.w >= 44 && dual.p2.h >= 44);
    assert.equal(dual.scroll, 0);
    await browser.evalJs("document.getElementById('pauseNe').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'qq' && document.getElementById('dualWarning').hidden");
    actCalls = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.deepEqual({ platform: actCalls.at(-1).body.platform, action: actCalls.at(-1).body.action }, { platform: 'ne', action: 'pause' });
    assert.equal(fixture.model.ne.playing, false);
    assert.equal(fixture.model.qq.playing, true);
    fixture.model.ne.playing = true;
    fixture.model.qq.playing = true;
    await tick(browser);
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'both'");
    await browser.evalJs("document.getElementById('pauseQq').click()");
    await browser.waitFor("document.getElementById('soundSource').dataset.source === 'ne'");
    actCalls = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.deepEqual({ platform: actCalls.at(-1).body.platform, action: actCalls.at(-1).body.action }, { platform: 'qq', action: 'pause' });
    assert.equal(fixture.model.qq.playing, false);
    assert.equal(fixture.model.ne.playing, true);

    // 320×568：待首播不再占用顶部提示条，播放坞和搜索框仍在首屏；首播成功后播放坞位置/按钮不变。
    await setViewport(browser, 320, 568, true);
    await browser.evalJs("window.scrollTo(0, 0)");
    fixture.setState('qq', {
      ok: true, web: true, running: true, loggedIn: true, loginRequired: false, known: false,
      firstPlayRequired: true, title: '', artist: '', mid: '', playing: false, status: 'Unknown',
      position: 0, duration: 0, seekable: false, transport: false, code: 'no-track', error: '尚未选择 QQ 音乐歌曲'
    });
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.getElementById('qqGuide').hidden && document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    const narrow = await browser.evalJs(`(() => {
      const guide = document.getElementById('qqGuide').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const btn = document.getElementById('toggle').getBoundingClientRect();
      return {
        viewport: { w: innerWidth, h: innerHeight },
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        guideHidden: document.getElementById('qqGuide').hidden,
        guide: { top: guide.top, height: guide.height, bottom: guide.bottom },
        dock: { top: dock.top, bottom: dock.bottom, left: dock.left, right: dock.right },
        search: { top: search.top, bottom: search.bottom },
        toggle: { w: btn.width, h: btn.height, bottom: btn.bottom },
        pageHasFirstPlayHint: document.body.innerText.includes('首次播放会自动开始'),
        source: document.getElementById('soundSource').dataset.source
      };
    })()`);
    assert.equal(narrow.viewport.w, 320);
    assert.equal(narrow.overflow, 0, `320 待首播横向溢出 ${JSON.stringify(narrow)}`);
    assert.equal(narrow.guideHidden, true);
    assert.equal(narrow.guide.height, 0);
    assert.equal(narrow.pageHasFirstPlayHint, false);
    assert.ok(narrow.search.top >= 0 && narrow.search.bottom <= narrow.dock.top, `320 搜索框被遮或不在首屏 ${JSON.stringify(narrow)}`);
    assert.ok(narrow.dock.top >= 0 && narrow.dock.bottom <= narrow.viewport.h);
    assert.ok(narrow.toggle.w >= 44 && narrow.toggle.h >= 44);
    assert.equal(narrow.source, 'ne');
    const buttonsBeforePlay = await browser.evalJs(DOCK_BUTTONS_JS);
    // 长文本/无空格英文在 320 也不横溢。
    fixture.setState('ne', { title: 'Supercalifragilisticexpialidocious_Unbroken_English_Title_Without_Any_Spaces_To_Test_Overflow_1234567890', artist: 'UnbrokenArtistNameWithoutSpaces_0123456789' });
    await tick(browser);
    assert.equal(await browser.evalJs('document.documentElement.scrollWidth - document.documentElement.clientWidth'), 0);
    // 首播成功后播放坞位置/按钮不变。
    fixture.setState('qq', { known: true, mid: '002cZQWJ4cEjkr', title: '夜航（模拟曲目）', artist: '虚构电台', duration: 150, position: 0, seekable: true, transport: true, playing: true, status: 'Playing', firstPlayRequired: false, code: null, error: null });
    fixture.setState('ne', { playing: false, status: 'Paused', title: '海风信号（模拟曲目）', artist: '虚构组合' });
    await tick(browser);
    await browser.waitFor("document.getElementById('qqGuide').hidden && document.getElementById('soundSource').dataset.source === 'qq'");
    assertDockButtonsStable(buttonsBeforePlay, await browser.evalJs(DOCK_BUTTONS_JS), '首播状态变化');
    assert.equal(await browser.evalJs("document.querySelector('.tab.on')?.dataset.platform"), 'qq');

    // 390：36 首队列下滚动到第 25 首与列表底部，播放坞都在屏内，末行不被遮，可暂停/续播。
    await setViewport(browser, 390, 844, true);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36");
    await browser.evalJs(`document.querySelector('#results .queue-item[data-index="24"]').scrollIntoView({ block: 'center' })`);
    await sleep(120);
    const queueScrollPos = await browser.evalJs('window.scrollY');
    const queueCheck = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const row = document.querySelector('#results .queue-item[data-index="24"]').getBoundingClientRect();
      const toggle = document.getElementById('toggle').getBoundingClientRect();
      return {
        dockInView: dock.top >= 0 && dock.bottom <= innerHeight,
        rowInView: row.top < dock.top && row.bottom > 0,
        toggleInView: toggle.top >= 0 && toggle.bottom <= dock.bottom && innerHeight - toggle.bottom <= 200,
        toggleW: toggle.width, toggleH: toggle.height
      };
    })()`);
    assert.equal(queueCheck.dockInView, true);
    assert.equal(queueCheck.rowInView, true);
    assert.equal(queueCheck.toggleInView, true);
    assert.ok(queueCheck.toggleW >= 44 && queueCheck.toggleH >= 44);
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    assert.ok(Math.abs((await browser.evalJs('window.scrollY')) - queueScrollPos) <= 2, '暂停后不应跳回顶部');
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    assert.ok(Math.abs((await browser.evalJs('window.scrollY')) - queueScrollPos) <= 2, '续播后不应跳回顶部');
    await browser.evalJs("window.scrollTo(0, document.documentElement.scrollHeight)");
    await sleep(100);
    const lastRowCheck = await browser.evalJs(`(() => {
      const rows = document.querySelectorAll('#results .queue-item');
      const last = rows[rows.length - 1].getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return { lastBottom: last.bottom, dockTop: dock.top, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
    })()`);
    assert.ok(lastRowCheck.scrollWidth <= lastRowCheck.clientWidth);
    assert.ok(lastRowCheck.lastBottom <= lastRowCheck.dockTop + 1, `队列末行被播放坞遮挡 ${JSON.stringify(lastRowCheck)}`);

    // 长歌单在 320 也不横溢、详情打开时列表首屏可见（不靠跳页）。
    await setViewport(browser, 320, 568, true);
    await browser.evalJs("window.scrollTo(0, 0)");
    fixture.model.qq.playing = true;
    await tick(browser);
    const beforeTouch = fixture.model.qq.playing;
    // 真实触摸点按播放坞播放键暂停。
    const toggleBox = await browser.evalJs(`(() => { const r = document.getElementById('toggle').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(toggleBox.x), y: Math.round(toggleBox.y), id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await sleep(50);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    assert.notEqual(fixture.model.qq.playing, beforeTouch);
    // 键盘空格/Enter 激活播放键（原生 button）。
    await browser.evalJs("document.getElementById('toggle').focus()");
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await browser.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await browser.waitFor("document.getElementById('badge').textContent === '播放中'");
    assert.equal(fixture.model.qq.playing, true);
    // 播放模式直接在播放坞右下角切换，不再需要更多面板。
    const modeBefore = await browser.evalJs("document.getElementById('mode').dataset.mode");
    await browser.evalJs("document.getElementById('mode').click()");
    await browser.waitFor(`document.getElementById('mode').dataset.mode !== '${modeBefore}'`);
    assert.equal(await browser.evalJs("Boolean(document.getElementById('more'))"), false);

    // 1280×800：两栏并排，左 360 固定播放卡，右侧浏览列滚动时播放卡不动。
    await setViewport(browser, 1280, 800, false);
    await browser.evalJs("window.scrollTo(0, 0)");
    const desktop = await browser.evalJs(`(() => {
      const app = document.getElementById('app').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const browse = document.getElementById('browseCol').getBoundingClientRect();
      const display = getComputedStyle(document.getElementById('app')).display;
      const position = getComputedStyle(document.getElementById('playerDock')).position;
      return {
        viewport: { w: innerWidth, h: innerHeight },
        display, position,
        app: { left: app.left, right: app.right, width: app.width },
        dock: { left: dock.left, right: dock.right, top: dock.top, bottom: dock.bottom, width: dock.width, height: dock.height },
        browse: { left: browse.left, right: browse.right, top: browse.top },
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(desktop.viewport.w, 1280);
    assert.equal(desktop.display, 'grid');
    assert.ok(Math.abs(desktop.app.width - 1120) <= 2, `整页宽度 ${desktop.app.width}`);
    assert.ok(Math.abs(desktop.dock.width - 360) <= 2, `左侧播放卡宽度 ${desktop.dock.width}`);
    assert.ok(desktop.dock.right <= desktop.browse.left + 1, '两栏应并排不重叠');
    assert.ok(desktop.browse.left - desktop.dock.right >= 16 && desktop.browse.left - desktop.dock.right <= 40, '两栏间距异常');
    assert.equal(desktop.scrollWidth <= desktop.clientWidth, true);
    const dockTopBeforeScroll = desktop.dock.top;
    const scrollMax = await browser.evalJs("Math.max(0, document.documentElement.scrollHeight - innerHeight)");
    assert.ok(scrollMax > 120, '桌面页面应可滚动以验证固定播放卡');
    await browser.evalJs("window.scrollTo(0, Math.min(300, document.documentElement.scrollHeight - innerHeight))");
    await sleep(120);
    const afterScroll = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const browse = document.getElementById('browseCol').getBoundingClientRect();
      return { dockTop: dock.top, dockBottom: dock.bottom, browseTop: browse.top, scrollY: window.scrollY };
    })()`);
    assert.ok(afterScroll.scrollY > 0);
    assert.ok(Math.abs(afterScroll.dockTop - dockTopBeforeScroll) <= 1, `滚动时播放卡位移 ${JSON.stringify({ before: dockTopBeforeScroll, after: afterScroll })}`);
    assert.ok(afterScroll.dockBottom <= 800);
    assert.ok(afterScroll.browseTop < desktop.browse.top, '浏览列应随页面滚动');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('点播反馈：2.6 秒延迟与 3 秒失败覆盖搜索点歌、网易云歌单、QQ 歌单、播放整张，行高不变并可重试', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  let failOnce = true;
  fixture.setPlayHandler(async () => {
    if (failOnce) {
      failOnce = false;
      return { delayMs: 2600, fail: true, message: '模拟点播失败：电脑没有确认开始播放' };
    }
    return { delayMs: 0 };
  });
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);
    const oldSong = await browser.evalJs("document.getElementById('song').textContent");
    assert.equal(oldSong, '海风信号（模拟曲目）');

    async function searchAndWait(q, platform) {
      if (platform === 'qq') {
        await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
        await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
      }
      await browser.evalJs(`(() => {
        document.getElementById('q').value = ${JSON.stringify(q)};
        document.getElementById('search').click();
      })()`);
      await browser.waitFor("document.getElementById('results').getAttribute('aria-busy') === 'false'");
    }
    async function measureRow(selector) {
      return browser.evalJs(`(() => {
        const row = document.querySelector(${JSON.stringify(selector)});
        const r = row.getBoundingClientRect();
        return { top: r.top, height: r.height, text: row.textContent, ariaBusy: row.getAttribute('aria-busy') };
      })()`);
    }

    // 1) 搜索点歌：点第一首中的第二首（雨停以后），首点慢失败 → 行内错误 + 重试；重试成功换播放坞。
    await searchAndWait('夜航', 'ne');
    await browser.waitFor("document.querySelectorAll('#results [data-song-id]').length >= 2");
    const songBtnSelector = '#results [data-song-id="ne-track-02"]';
    await browser.evalJs(`document.querySelector(${JSON.stringify(songBtnSelector)}).scrollIntoView({ block: 'center' })`);
    const rowBefore1 = await measureRow('#results .queue-item:nth-of-type(2)');
    await browser.evalJs(`document.querySelector(${JSON.stringify(songBtnSelector)}).click()`);
    await sleep(160);
    const rowPending1 = await measureRow('#results .queue-item:nth-of-type(2)');
    assert.match(rowPending1.text, /正在/);
    assert.equal(rowPending1.ariaBusy, 'true');
    assert.ok(Math.abs(rowPending1.height - rowBefore1.height) <= 1, `搜索点歌等待时行高变化 ${rowBefore1.height} -> ${rowPending1.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), '海风信号（模拟曲目）', '确认前播放坞不能切到新歌');
    await sleep(2800);
    const rowErr1 = await measureRow('#results .queue-item:nth-of-type(2)');
    assert.match(rowErr1.text, /模拟点播失败/);
    assert.match(rowErr1.text, /重试/);
    assert.ok(Math.abs(rowErr1.height - rowBefore1.height) <= 1, `搜索点歌失败后行高变化 ${rowBefore1.height} -> ${rowErr1.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), '海风信号（模拟曲目）', '失败后播放坞仍显示旧曲目');
    await sleep(350);
    assert.match(await browser.evalJs("document.getElementById('results').textContent"), /模拟点播失败/, '失败原因不应随底部提示消失');
    await browser.evalJs("document.querySelector('#results .queue-item:nth-of-type(2) .retry-btn').click()");
    await browser.waitFor("document.getElementById('song').textContent === '雨停以后（模拟曲目）' && document.getElementById('badge').textContent === '播放中'");
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .retry-btn').length"), 0);
    const playCalls1 = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play');
    assert.equal(playCalls1.at(-1).body.platform, 'ne');
    assert.equal(playCalls1.at(-1).body.kind, 'song');
    assert.equal(playCalls1.at(-1).body.id, 'ne-track-02');

    // 2) 网易云歌单点歌：打开歌单，点第 3 首，首点慢失败 → 行内错误 + 重试；重试成功。
    failOnce = true;
    await searchAndWait('歌单', 'ne');
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 3");
    assert.equal(await browser.evalJs("document.getElementById('results').hidden"), true, '打开歌单后列表应让位到首屏');
    const detailRowSel = '#detail .songlist li[data-index="2"]';
    const rowBefore2 = await measureRow(detailRowSel);
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click()");
    await sleep(160);
    const rowPending2 = await measureRow(detailRowSel);
    assert.match(rowPending2.text, /正在/);
    assert.equal(rowPending2.ariaBusy, 'true');
    assert.ok(Math.abs(rowPending2.height - rowBefore2.height) <= 1, `网易云歌单等待时行高变化 ${rowBefore2.height} -> ${rowPending2.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), '雨停以后（模拟曲目）');
    await sleep(2800);
    const rowErr2 = await measureRow(detailRowSel);
    assert.match(rowErr2.text, /模拟点播失败/);
    assert.match(rowErr2.text, /重试/);
    assert.ok(Math.abs(rowErr2.height - rowBefore2.height) <= 1, `网易云歌单失败后行高变化 ${rowBefore2.height} -> ${rowErr2.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), '雨停以后（模拟曲目）');
    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"2\"] .retry-btn').click()");
    await browser.waitFor("document.getElementById('song').textContent.includes('模拟曲目 03') && document.getElementById('badge').textContent === '播放中'");
    assert.equal(await browser.evalJs("document.querySelectorAll('#detail .retry-btn').length"), 0);

    // 3) QQ 歌单点歌：切换浏览来源不换播放坞，点第 2 首，首点慢失败 → 行内错误 + 重试；重试成功切到 QQ。
    failOnce = true;
    const oldBeforeQq = await browser.evalJs("document.getElementById('song').textContent");
    await searchAndWait('歌单', 'qq');
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 2");
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), oldBeforeQq, '浏览来源切换不能改播放坞');
    const rowBefore3 = await measureRow('#detail .songlist li[data-index="1"]');
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"1\"]').click()");
    await sleep(160);
    const rowPending3 = await measureRow('#detail .songlist li[data-index="1"]');
    assert.match(rowPending3.text, /正在/);
    assert.equal(rowPending3.ariaBusy, 'true');
    assert.ok(Math.abs(rowPending3.height - rowBefore3.height) <= 1, `QQ 歌单等待时行高变化 ${rowBefore3.height} -> ${rowPending3.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), oldBeforeQq);
    await sleep(2800);
    const rowErr3 = await measureRow('#detail .songlist li[data-index="1"]');
    assert.match(rowErr3.text, /模拟点播失败/);
    assert.match(rowErr3.text, /重试/);
    assert.ok(Math.abs(rowErr3.height - rowBefore3.height) <= 1, `QQ 歌单失败后行高变化 ${rowBefore3.height} -> ${rowErr3.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), oldBeforeQq, 'QQ 歌单失败后播放坞仍显示旧曲目');
    await browser.evalJs("document.querySelector('#detail .songlist li[data-index=\"1\"] .retry-btn').click()");
    await browser.waitFor("document.getElementById('song').textContent === '雨停以后（模拟曲目）' && document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'qq'");
    const playCalls3 = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play');
    assert.equal(playCalls3.at(-1).body.platform, 'qq');
    assert.equal(playCalls3.at(-1).body.id, 'pl-qq-1');
    assert.equal(playCalls3.at(-1).body.index, 1);

    // 4) 播放整张：按钮高度不变、就地“正在…”、失败后常驻原因 + 重试；重试成功换到第一首。
    failOnce = true;
    const oldBeforeWhole = await browser.evalJs("document.getElementById('song').textContent");
    const playAllMetrics = await browser.evalJs(`(() => {
      const b = document.querySelector('#detail .playall');
      const r = b.getBoundingClientRect();
      return { height: r.height, width: r.width, text: b.textContent.trim(), disabled: b.disabled };
    })()`);
    await browser.evalJs("document.querySelector('#detail .playall').click()");
    await sleep(160);
    const playAllPending = await browser.evalJs(`(() => {
      const b = document.querySelector('#detail .playall');
      const r = b.getBoundingClientRect();
      return {
        height: r.height, width: r.width, text: b.textContent.trim(),
        ariaBusy: b.getAttribute('aria-busy'),
        status: document.getElementById('playStatus').textContent
      };
    })()`);
    assert.match(playAllPending.text, /正在/);
    assert.match(playAllPending.status, /正在/);
    assert.equal(playAllPending.ariaBusy, 'true');
    assert.ok(Math.abs(playAllPending.height - playAllMetrics.height) <= 1, `播放整张等待时按钮高度变化 ${playAllMetrics.height} -> ${playAllPending.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), oldBeforeWhole);
    await sleep(2800);
    const playAllErr = await browser.evalJs(`(() => {
      const b = document.querySelector('#detail .playall');
      const r = b.getBoundingClientRect();
      return {
        height: r.height, text: b.textContent.trim(),
        status: document.getElementById('playStatus').textContent,
        statusError: document.getElementById('playStatus').classList.contains('has-error'),
        disabled: b.disabled
      };
    })()`);
    assert.match(playAllErr.text, /重试/);
    assert.match(playAllErr.status, /模拟点播失败/);
    assert.equal(playAllErr.statusError, true);
    assert.ok(Math.abs(playAllErr.height - playAllMetrics.height) <= 1, `播放整张失败后按钮高度变化 ${playAllMetrics.height} -> ${playAllErr.height}`);
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), oldBeforeWhole, '播放整张失败后播放坞仍显示旧曲目');
    await browser.evalJs("document.querySelector('#detail .playall').click()");
    await browser.waitFor("document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('badge').textContent === '播放中'");
    const playAllDone = await browser.evalJs(`(() => ({
      text: document.querySelector('#detail .playall').textContent.trim(),
      status: document.getElementById('playStatus').textContent,
      statusError: document.getElementById('playStatus').classList.contains('has-error'),
      retryCount: document.querySelectorAll('#detail .retry-btn').length
    }))()`);
    assert.equal(playAllDone.text, '▶ 播放整张');
    assert.match(playAllDone.status, /已在电脑 QQ 开始播放/);
    assert.equal(playAllDone.statusError, false);
    assert.equal(playAllDone.retryCount, 0);
    assert.ok(Math.abs(await browser.evalJs("document.querySelector('#detail .playall').getBoundingClientRect().height") - playAllMetrics.height) <= 1);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('搜索与队列：最后搜索获胜、慢搜索不覆盖浏览、队列高亮跟随且轮询不重置焦点/滚动/节点', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);
    await setViewport(browser, 320, 568, true);
    await browser.evalJs('window.scrollTo(0,0)');

    // 搜索框聚焦光圈整体可见，不被吸顶首行背景压住顶部。
    const searchRing = await browser.evalJs(`(() => {
      const q = document.getElementById('q');
      q.focus();
      const cs = getComputedStyle(q);
      const ring = (cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth)) + (parseFloat(cs.outlineOffset) || 0);
      const top = document.querySelector('.top').getBoundingClientRect();
      const r = q.getBoundingClientRect();
      q.blur();
      return { gap: r.top - top.bottom, ring };
    })()`);
    assert.ok(searchRing.ring >= 4, `搜索框应有聚焦光圈：${JSON.stringify(searchRing)}`);
    assert.ok(searchRing.gap >= searchRing.ring + 1, `搜索框聚焦光圈顶部不应被吸顶栏遮挡：${JSON.stringify(searchRing)}`);

    // 搜索竞态：1.4 秒慢查询后发 60 毫秒快查询，最终只显示快查询结果且输入一致。
    fixture.setSearchHandler(async (q) => {
      if (q === '慢查询') {
        return { delayMs: 1400, list: [{ id: 'slow-pl', name: '慢查询结果', count: 1, creator: '虚构' }], tracks: [] };
      }
      if (q === '快查询') {
        return { delayMs: 60, list: [{ id: 'fast-pl', name: '快查询结果', count: 1, creator: '虚构' }], tracks: [] };
      }
      return { delayMs: 0, list: [{ id: 'other-pl', name: '其他结果', count: 1, creator: '虚构' }], tracks: [] };
    });
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '慢查询';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.getElementById('results').textContent.includes('正在搜索…')");
    const loadingUi = await browser.evalJs(`(() => {
      const hint = document.querySelector('#results .search-loading');
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const r = hint ? hint.getBoundingClientRect() : { top: 0, bottom: 0 };
      return { text: hint ? hint.textContent : '', visible: r.bottom <= dock.top && r.top >= 0, ariaBusy: document.getElementById('results').getAttribute('aria-busy') };
    })()`);
    assert.equal(loadingUi.text, '正在搜索…');
    assert.equal(loadingUi.ariaBusy, 'true');
    assert.equal(loadingUi.visible, true, '320 屏“正在搜索…”应在首屏可见');
    await sleep(120);
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '快查询';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.getElementById('results').textContent.includes('快查询结果')", 3000);
    await sleep(1600);
    const raceUi = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const card = document.querySelector('#results .card');
      const r = card ? card.getBoundingClientRect() : null;
      return {
        input: document.getElementById('q').value,
        text: document.getElementById('results').textContent,
        ariaBusy: document.getElementById('results').getAttribute('aria-busy'),
        cardVisible: Boolean(r && r.top >= 0 && r.bottom <= dock.top),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(raceUi.input, '快查询');
    assert.match(raceUi.text, /快查询结果/);
    assert.equal(raceUi.text.includes('慢查询结果'), false, '旧请求结果不得覆盖最后一次搜索');
    assert.equal(raceUi.ariaBusy, 'false');
    assert.equal(raceUi.cardVisible, true, '320 屏搜索结果应在可见范围内');
    assert.ok(raceUi.scrollWidth <= raceUi.clientWidth);

    // 进行中的旧搜索在切换浏览来源后必须丢弃，不覆盖新浏览区、不跳页。
    fixture.setSearchHandler(async (q) => {
      await sleep(600);
      return { delayMs: 0, list: [{ id: 'stale-pl', name: '旧搜索结果不应出现', count: 1, creator: '虚构' }], tracks: [] };
    });
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '进行中的搜索';
      document.getElementById('search').click();
    })()`);
    await sleep(80);
    const scrollBeforeBrowse = await browser.evalJs('window.scrollY');
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await sleep(850);
    const staleUi = await browser.evalJs(`(() => ({
      tab: document.querySelector('.tab.on')?.dataset.platform,
      results: document.getElementById('results').textContent,
      scrollY: window.scrollY,
      input: document.getElementById('q').value
    }))()`);
    assert.equal(staleUi.tab, 'qq');
    assert.equal(staleUi.results.includes('旧搜索结果不应出现'), false, '浏览切换后的旧搜索结果不得回填');
    assert.ok(Math.abs(staleUi.scrollY - scrollBeforeBrowse) <= 2, '浏览切换不应被旧搜索跳页');
    assert.equal(staleUi.input, '进行中的搜索', '未提交的输入不应被改掉');

    // 36 首 QQ 队列：滚动到第 25 首，切歌/下一首高亮跟随且滚动位置、节点不重置；轮询 4 秒不换节点、不丢焦点。
    fixture.setSearchHandler(null);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36");
    fixture.model.ne.playing = false;
    fixture.model.ne.status = 'Paused';
    fixture.applyTrack('qq', fixture.model.queues.qq[0]);
    fixture.model.qq.queueIndex = 0;
    await tick(browser);
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '0'");
    await browser.evalJs(`window.__queueRefs = [...document.querySelectorAll('#results .queue-item')]`);
    await browser.evalJs(`window.__playRefs = [...document.querySelectorAll('#results .queue-play')]`);
    await browser.evalJs(`document.querySelector('#results .queue-item[data-index="24"]').scrollIntoView({ block: 'center' })`);
    await sleep(120);
    const scroll25 = await browser.evalJs('window.scrollY');
    const stickyHeader = await browser.evalJs(`(() => {
      const top = document.querySelector('.top');
      const r = top.getBoundingClientRect();
      const tabs = document.getElementById('tabs').getBoundingClientRect();
      const mine = document.getElementById('mine').getBoundingClientRect();
      const queue = document.getElementById('queue').getBoundingClientRect();
      const tabEl = document.querySelector('.tab.on');
      const tr = tabEl.getBoundingClientRect();
      const hitTab = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
      const hitMine = document.elementFromPoint(mine.left + mine.width / 2, mine.top + mine.height / 2);
      return {
        scrollY: window.scrollY,
        position: getComputedStyle(top).position,
        top: r.top, bottom: r.bottom,
        tabsTop: tabs.top, tabsBottom: tabs.bottom,
        mineTop: mine.top, mineBottom: mine.bottom,
        queueTop: queue.top, queueBottom: queue.bottom,
        tabHit: Boolean(hitTab && (hitTab === tabEl || tabEl.contains(hitTab) || hitTab.closest('.tab') === tabEl)),
        mineHit: Boolean(hitMine && (hitMine === document.getElementById('mine') || hitMine.closest('#mine') === document.getElementById('mine')))
      };
    })()`);
    assert.ok(stickyHeader.scrollY > 100, `应先向下滚动查看队列：${JSON.stringify(stickyHeader)}`);
    assert.equal(stickyHeader.position, 'sticky');
    assert.ok(Math.abs(stickyHeader.top) <= 1, `滚动后首行应冻结在屏幕上方：${JSON.stringify(stickyHeader)}`);
    assert.ok(stickyHeader.tabsTop >= 0 && stickyHeader.tabsBottom <= stickyHeader.bottom, `来源切换应在冻结区域内可见：${JSON.stringify(stickyHeader)}`);
    assert.ok(stickyHeader.mineTop >= 0 && stickyHeader.mineBottom <= stickyHeader.bottom && stickyHeader.queueBottom <= stickyHeader.bottom, `我的歌单和播放列表应在冻结区域内可见：${JSON.stringify(stickyHeader)}`);
    assert.equal(stickyHeader.tabHit, true, '冻结的首行应仍能点按来源切换');
    assert.equal(stickyHeader.mineHit, true, '冻结的首行应仍能点按我的歌单');
    await browser.evalJs(`document.querySelector('#results .queue-play[data-index="24"]').focus({ preventScroll: true })`);
    await browser.evalJs(`document.querySelector('#results .queue-play[data-index="24"]').click()`);
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '24' && document.getElementById('song').textContent.includes('模拟曲目 25')", 5000);
    const afterQueueClick = await browser.evalJs(`(() => ({
      scrollY: window.scrollY,
      current: document.querySelector('#results .queue-item.current')?.dataset.index,
      sameNodes: [...document.querySelectorAll('#results .queue-item')].every((el, i) => el === window.__queueRefs[i]),
      samePlay: [...document.querySelectorAll('#results .queue-play')].every((el, i) => el === window.__playRefs[i]),
      focused: document.activeElement === document.querySelector('#results .queue-play[data-index="24"]')
    }))()`);
    assert.equal(afterQueueClick.current, '24');
    assert.ok(Math.abs(afterQueueClick.scrollY - scroll25) <= 2, '队列切歌不得重置滚动位置');
    assert.equal(afterQueueClick.sameNodes, true, '队列切歌不应重建列表节点');
    assert.equal(afterQueueClick.samePlay, true);
    assert.equal(afterQueueClick.focused, true, '点播队列不应丢失焦点');

    // 点下一首：高亮跟到 25，滚动位置不变。
    await browser.evalJs("document.getElementById('next').click()");
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '25' && document.getElementById('song').textContent.includes('模拟曲目 26')", 5000);
    const afterNext = await browser.evalJs(`(() => ({
      scrollY: window.scrollY,
      current: document.querySelector('#results .queue-item.current')?.dataset.index,
      sameNodes: [...document.querySelectorAll('#results .queue-item')].every((el, i) => el === window.__queueRefs[i]),
      rowInView: (() => { const r = document.querySelector('#results .queue-item[data-index="25"]').getBoundingClientRect(); const d = document.getElementById('playerDock').getBoundingClientRect(); return r.top >= 0 && r.bottom <= d.top; })()
    }))()`);
    assert.equal(afterNext.current, '25');
    assert.ok(Math.abs(afterNext.scrollY - scroll25) <= 2, '点下一首不得重置队列滚动位置');
    assert.equal(afterNext.sameNodes, true);
    assert.equal(afterNext.rowInView, true);

    // 状态不变轮询 4 秒：控件节点与队列节点不替换、焦点不丢、滚动不重置、文案不变。
    await browser.evalJs(`(() => {
      const ids = ['toggle', 'prev', 'next', 'mode', 'modeName', 'sheetClose', 'search', 'q'];
      window.__stableRefs = {};
      for (const id of ids) window.__stableRefs[id] = document.getElementById(id);
      window.__stableRefs.queueBtn = document.querySelector('#results .queue-play[data-index="25"]');
      window.__stableRefs.queueRow = document.querySelector('#results .queue-item[data-index="25"]');
      window.__stableSnap = {
        song: document.getElementById('song').textContent,
        badge: document.getElementById('badge').textContent,
        artist: document.getElementById('artist').textContent,
        toggleText: document.getElementById('toggle').textContent,
        scrollY: window.scrollY,
        modeHtml: document.getElementById('mode').innerHTML,
        modeLabel: document.getElementById('modeName').textContent
      };
      window.__stableRefs.queueBtn.focus({ preventScroll: true });
    })()`);
    await sleep(4200);
    const stability = await browser.evalJs(`(() => {
      const r = window.__stableRefs, s = window.__stableSnap;
      const ids = ['toggle', 'prev', 'next', 'mode', 'modeName', 'sheetClose', 'search', 'q'];
      return {
        sameIds: ids.filter(id => document.getElementById(id) !== r[id]),
        sameQueuePlay: document.querySelector('#results .queue-play[data-index="25"]') === r.queueBtn,
        sameQueueRow: document.querySelector('#results .queue-item[data-index="25"]') === r.queueRow,
        focused: document.activeElement === r.queueBtn,
        scrollY: window.scrollY,
        song: document.getElementById('song').textContent,
        badge: document.getElementById('badge').textContent,
        artist: document.getElementById('artist').textContent,
        toggleText: document.getElementById('toggle').textContent,
        modeHtml: document.getElementById('mode').innerHTML,
        modeLabel: document.getElementById('modeName').textContent,
        snapModeHtml: s.modeHtml,
        snapModeLabel: s.modeLabel
      };
    })()`);
    assert.deepEqual(stability.sameIds, [], '状态不变轮询替换了控件节点');
    assert.equal(stability.sameQueuePlay, true, '状态不变轮询替换了队列按钮');
    assert.equal(stability.sameQueueRow, true, '状态不变轮询替换了队列行');
    assert.equal(stability.focused, true, '状态不变轮询丢失了焦点');
    assert.ok(Math.abs(stability.scrollY - afterNext.scrollY) <= 2, '状态不变轮询重置了滚动');
    assert.equal(stability.song, '模拟曲目 26：把窗打开让风进来');
    assert.equal(stability.badge, '播放中');
    assert.equal(stability.toggleText, '⏸');
    assert.equal(stability.modeHtml, stability.snapModeHtml);
    assert.equal(stability.modeLabel, stability.snapModeLabel);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

test('目标为空与轮询滚动：从未取得播放目标时播放坞为空禁用、暂停续播沿用来源、触摸浏览轮询不跳页、队列失配清高亮', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    // 初始两边都未在播放：从未取得播放目标，播放坞明确为空且播控禁用。
    fixture.model.ne.playing = false;
    fixture.model.ne.status = 'Paused';
    fixture.model.qq.playing = false;
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '未在播放'");
    const empty = await browser.evalJs(`(() => ({
      song: document.getElementById('song').textContent,
      badge: document.getElementById('badge').textContent,
      source: document.getElementById('soundSource').dataset.source,
      dockSource: document.getElementById('playerDock').dataset.source,
      target: document.getElementById('playerDock').dataset.target,
      disabled: ['prev', 'toggle', 'next'].every((id) => document.getElementById(id).disabled),
      stored: localStorage.getItem('playSource')
    }))()`);
    assert.equal(empty.song, '未在播放');
    assert.equal(empty.badge, '—');
    assert.equal(empty.source, 'none');
    assert.equal(empty.dockSource, 'none');
    assert.equal(empty.target, 'none');
    assert.equal(empty.disabled, true);
    assert.equal(empty.stored, null);
    await browser.evalJs("document.getElementById('toggle').click()");
    await sleep(120);
    assert.equal(fixture.calls.some(c => c.method === 'POST' && c.path === '/api/act'), false, '空目标不得发播控请求');

    // 外部实际开始网易云：取得目标；暂停后浏览 QQ 仍续播刚暂停的网易云，不被页签改目标。
    fixture.applyTrack('ne', fixture.model.queues.ne[0]);
    await tick(browser);
    await browser.waitFor("document.getElementById('song').textContent === '海风信号（模拟曲目）' && document.getElementById('badge').textContent === '播放中'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '已暂停'");
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq' && document.getElementById('playerDock').dataset.source === 'ne'");
    await browser.evalJs("document.getElementById('toggle').click()");
    await browser.waitFor("document.getElementById('badge').textContent === '播放中' && document.getElementById('soundSource').dataset.source === 'ne'");
    const actCalls = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/act');
    assert.equal(actCalls.at(-1).body.platform, 'ne');
    assert.equal(fixture.model.ne.playing, true);
    assert.equal(await browser.evalJs("document.querySelector('.tab.on')?.dataset.platform"), 'qq');

    // 长队列中触摸/滚动时轮询只更新变化内容，不把页面拉回顶部、不重置滚动。
    await setViewport(browser, 320, 568, true);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    fixture.model.ne.playing = false;
    fixture.model.ne.status = 'Paused';
    fixture.applyTrack('qq', fixture.model.queues.qq[0]);
    fixture.model.qq.queueIndex = 0;
    await tick(browser);
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 36");
    await browser.evalJs("window.scrollTo(0, 520)");
    await sleep(80);
    const scrollStart = await browser.evalJs('window.scrollY');
    assert.ok(scrollStart > 100);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 160, y: 200, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await tick(browser);
    await browser.evalJs("tick(true)");
    await sleep(120);
    const duringTouch = await browser.evalJs(`(() => ({
      scrollY: window.scrollY,
      rows: document.querySelectorAll('#results .queue-item').length,
      current: document.querySelector('#results .queue-item.current')?.dataset.index
    }))()`);
    await browser.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    assert.ok(Math.abs(duringTouch.scrollY - scrollStart) <= 2, '触摸浏览/轮询不得自动跳页');
    assert.equal(duringTouch.rows, 36);
    assert.equal(duringTouch.current, '0');

    // 队列高亮跟随状态：当前曲目不在已加载队列中时清掉旧高亮，不保留错行。
    delete fixture.model.qq.queueIndex;
    fixture.model.qq.mid = 'not-in-any-queue';
    fixture.model.qq.title = '不在队列中的模拟曲目';
    fixture.model.qq.playing = false;
    await tick(browser);
    assert.equal(await browser.evalJs("document.querySelectorAll('#results .queue-item.current').length"), 0);
    fixture.model.qq.mid = fixture.model.queues.qq[24].mid;
    fixture.model.qq.title = fixture.model.queues.qq[24].name;
    await tick(browser);
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '24'");
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
