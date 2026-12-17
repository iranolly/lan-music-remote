'use strict';

// UI 细节回归：播放坞与内容列对齐、320 播控间距、封面占位、禁用行、配对占位字距、
// 模式键按下不跳位、按钮过渡、歌词点按展开动画、弹层与提示入场动画、详情加载/错误态。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('UI 细节：对齐、间距、封面占位、禁用行、模式键按下与按钮过渡', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    const pairSpacing = await browser.evalJs(`(() => {
      const input = document.getElementById('code');
      return { input: getComputedStyle(input).letterSpacing, placeholder: getComputedStyle(input, '::placeholder').letterSpacing };
    })()`);
    assert.deepEqual(pairSpacing, { input: '8px', placeholder: '1px' });

    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(390, 844, false);
    await sleep(150);

    // 播放坞外缘与搜索框/卡片同列（16px），坞内文字位置保持不变。
    const align = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const search = document.querySelector('.searchbox').getBoundingClientRect();
      const song = document.getElementById('song').getBoundingClientRect();
      return {
        dock: { left: dock.left, right: dock.right },
        search: { left: search.left, right: search.right },
        songLeft: Math.round(song.left),
        padding: getComputedStyle(document.getElementById('playerDock')).padding
      };
    })()`);
    assert.ok(Math.abs(align.dock.left - 16) <= 1, JSON.stringify(align));
    assert.ok(Math.abs(align.dock.right - (390 - 16)) <= 1, JSON.stringify(align));
    assert.equal(align.dock.left, align.search.left);
    assert.equal(align.dock.right, align.search.right);
    assert.equal(align.songLeft, 31, '歌名与坞边应保持 14px 内边距');
    assert.equal(align.padding, '12px 14px');

    // 按钮常态带 transform 过渡（松手平滑回弹）；模式键按下仍保持垂直居中不跳位。
    const transitions = await browser.evalJs(`(() => {
      const read = sel => { const cs = getComputedStyle(document.querySelector(sel)); return { prop: cs.transitionProperty, dur: cs.transitionDuration }; };
      return { prev: read('#prev'), mode: read('#mode'), tab: read('.tab'), card: read('.card') };
    })()`);
    for (const [name, tr] of Object.entries(transitions)) {
      assert.match(tr.prop, /transform/, `${name} 缺少 transform 过渡：${JSON.stringify(tr)}`);
      assert.match(tr.dur, /0\.12s/, `${name} transform 过渡时长异常：${JSON.stringify(tr)}`);
    }
    const modeBefore = await browser.evalJs(`(() => { const r = document.getElementById('mode').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, top: r.top }; })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: modeBefore.x, y: modeBefore.y });
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: modeBefore.x, y: modeBefore.y, button: 'left', clickCount: 1 });
    await sleep(150);
    const modeDuring = await browser.evalJs(`(() => {
      const el = document.getElementById('mode');
      const r = el.getBoundingClientRect();
      return { active: el.matches(':active'), top: r.top, transform: getComputedStyle(el).transform };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: modeBefore.x, y: modeBefore.y, button: 'left', clickCount: 1 });
    assert.equal(modeDuring.active, true);
    assert.ok(Math.abs(modeDuring.top - modeBefore.top) <= 1.5, `模式键按下跳位：${JSON.stringify({ before: modeBefore, during: modeDuring })}`);
    assert.match(modeDuring.transform, /matrix\(0\.94/, `模式键按下应缩放到 .94 且保留居中位移：${JSON.stringify(modeDuring)}`);
    await sleep(250);
    const modeAfter = await browser.evalJs("getComputedStyle(document.getElementById('mode')).transform");
    assert.equal(modeAfter, 'matrix(1, 0, 0, 1, 0, -22)', `模式键松手后应回到居中位置：${modeAfter}`);

    // 封面：无封面 / 加载失败都只显示 56×56 底色占位，不露出浏览器破图描边。
    fx.setSearchHandler(() => ({
      delayMs: 0,
      list: [
        { id: 'pl-ne-1', name: '无封面歌单', count: 8, creator: '虚构', pic: '' },
        { id: 'pl-ne-1', name: '失败封面歌单', count: 8, creator: '虚构', pic: '/missing-cover.png' }
      ],
      tracks: []
    }));
    await browser.evalJs("(() => { const q = document.getElementById('q'); q.value = '封面'; q.dispatchEvent(new Event('input')); document.getElementById('search').click(); })()");
    await browser.waitFor("document.querySelectorAll('#results .card').length === 2 && document.querySelectorAll('#results .card .cover').length === 2");
    await browser.waitFor("[...document.querySelectorAll('#results .card img')].every(img => !img.getAttribute('src') || img.classList.contains('is-broken'))");
    await sleep(120);
    const covers = await browser.evalJs(`(() => [...document.querySelectorAll('#results .card')].map(card => {
      const cover = card.querySelector('.cover').getBoundingClientRect();
      const img = card.querySelector('img');
      const ir = img.getBoundingClientRect();
      const cs = getComputedStyle(img);
      return {
        opacity: cs.opacity,
        cover: [Math.round(cover.width), Math.round(cover.height)],
        img: [Math.round(ir.width), Math.round(ir.height)],
        bg: cs.backgroundColor, radius: cs.borderRadius, fit: cs.objectFit
      };
    }))()`);
    for (const cover of covers) {
      assert.equal(cover.opacity, '0', JSON.stringify(cover));
      assert.deepEqual(cover.cover, [56, 56]);
      assert.deepEqual(cover.img, [56, 56]);
      assert.equal(cover.bg, 'rgb(42, 45, 51)');
      assert.equal(cover.radius, '10px');
      assert.equal(cover.fit, 'cover');
    }
    assert.equal(await browser.evalJs("document.getElementById('q').placeholder"), '搜歌曲、歌单或链接');

    // 歌单详情：加载态不再套第二层卡片；错误态为错误色且与返回键留有间距。
    const loadingUi = await browser.evalJs(`(() => {
      window.__loadP = openPlaylist('pl-ne-1');
      const hint = document.querySelector('#detail .detail-loading');
      return {
        loadingText: hint ? hint.textContent : '',
        loadingBorder: hint ? getComputedStyle(hint).borderTopWidth : '',
        nestedCard: Boolean(document.querySelector('#detail .empty-hint'))
      };
    })()`);
    assert.equal(loadingUi.loadingText, '正在读取歌单…');
    assert.equal(loadingUi.loadingBorder, '0px');
    assert.equal(loadingUi.nestedCard, false);
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length > 0");

    const failedUi = await browser.evalJs(`(async () => {
      await openPlaylist('pl-missing');
      const status = document.querySelector('#detail .play-status');
      const back = document.getElementById('detailBack').getBoundingClientRect();
      const sr = status.getBoundingClientRect();
      return {
        text: status.textContent,
        hasError: status.classList.contains('has-error'),
        color: getComputedStyle(status).color,
        gap: sr.top - back.bottom
      };
    })()`);
    assert.match(failedUi.text, /歌单不存在/);
    assert.equal(failedUi.hasError, true);
    assert.equal(failedUi.color, 'rgb(255, 179, 180)');
    assert.ok(failedUi.gap >= 4, `返回键与错误文字间距过小：${JSON.stringify(failedUi)}`);

    // 禁用的歌曲行外观与可播放行区分。
    fx.model.playlists.qq.songs[1].mid = '';
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    fx.setSearchHandler(() => ({ delayMs: 0, list: [{ id: 'pl-qq-1', name: 'QQ 虚构歌单（模拟）', count: 6, creator: '虚构' }], tracks: [] }));
    await browser.evalJs("(() => { const q = document.getElementById('q'); q.value = '歌单'; q.dispatchEvent(new Event('input')); document.getElementById('search').click(); })()");
    await browser.waitFor("document.querySelectorAll('#results .card').length === 1 && document.getElementById('results').textContent.includes('QQ 虚构歌单')");
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("document.querySelectorAll('#detail .songlist li').length >= 3");
    const disabledRow = await browser.evalJs(`(() => {
      const btn = document.querySelector('#detail .track-btn[data-index="1"]');
      const okBtn = document.querySelector('#detail .track-btn[data-index="0"]');
      return {
        disabled: btn.disabled,
        opacity: getComputedStyle(btn).opacity,
        okDisabled: okBtn.disabled,
        okOpacity: getComputedStyle(okBtn).opacity
      };
    })()`);
    assert.equal(disabledRow.disabled, true);
    assert.equal(disabledRow.opacity, '0.5');
    assert.equal(disabledRow.okDisabled, false);
    assert.equal(disabledRow.okOpacity, '1');

    // 320 窄屏：模式键与下一首不再贴住，触控仍 >= 44px。
    await browser.setViewport(320, 568, true);
    await sleep(150);
    const narrow = await browser.evalJs(`(() => {
      const box = id => document.getElementById(id).getBoundingClientRect();
      const next = box('next'), mode = box('mode'), prev = box('prev'), toggle = box('toggle');
      return {
        nextToMode: Math.round(mode.left - next.right),
        prevToPlay: Math.round(toggle.left - prev.right),
        padding: getComputedStyle(document.getElementById('playerDock')).paddingLeft,
        sizes: ['prev', 'toggle', 'next', 'mode'].map(id => [Math.round(box(id).width), Math.round(box(id).height)]),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    assert.equal(narrow.padding, '12px');
    assert.ok(narrow.nextToMode >= 6, `320 模式键与下一首间距过小：${JSON.stringify(narrow)}`);
    assert.ok(narrow.prevToPlay >= 6, `320 上一首与播放键间距过小：${JSON.stringify(narrow)}`);
    assert.equal(narrow.overflowX, 0);
    for (const s of narrow.sizes) assert.ok(s[0] >= 44 && s[1] >= 44, JSON.stringify(s));
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('UI 动效：点按横条展开/收起也走高度过渡、快速连点可用、弹层与提示入场过渡', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(() => ({
    ok: true, chrome: true, os: 'win32',
    ne: { webPlayer: true, loggedIn: true, transport: true, status: true, timeline: true, seek: true, mode: true, queue: true, volume: true, favorite: true, accountPlaylists: true, playlistPlay: true, playlistOpen: true },
    qq: { webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true, mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true, volume: true, favorite: true, loggedIn: null },
    reopen: { supported: false, sources: [] }
  }));
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(390, 844, true);
    await sleep(150);

    const sampleToggle = () => browser.evalJs(`new Promise(resolve => {
      const dock = document.getElementById('playerDock');
      const frames = [];
      const start = performance.now();
      document.getElementById('lyricsHandle').click();
      function loop() {
        frames.push({ t: Math.round(performance.now() - start), h: Math.round(dock.getBoundingClientRect().height), snapping: dock.classList.contains('snapping') });
        if (performance.now() - start < 360) requestAnimationFrame(loop);
        else resolve(frames);
      }
      requestAnimationFrame(loop);
    })`);
    const openRun = await sampleToggle();
    const openFinal = openRun[openRun.length - 1].h;
    const openMid = openRun.filter(f => f.t > 30 && f.t < 180 && f.h > 185 && f.h < openFinal - 10);
    assert.ok(openMid.length >= 1, `点按展开应有高度过渡中间帧：${JSON.stringify(openRun.slice(0, 12))}`);
    assert.ok(openRun.some(f => f.snapping), '展开过程应标记 snapping');
    assert.ok(openFinal >= 400, `展开后高度异常：${openFinal}`);
    assert.equal(await browser.evalJs("document.getElementById('playerDock').classList.contains('snapping')"), false);
    await browser.waitFor("document.getElementById('lyricsScroll').children.length === 16");

    const closeRun = await sampleToggle();
    const closeFinal = closeRun[closeRun.length - 1].h;
    const closeMid = closeRun.filter(f => f.t > 30 && f.t < 180 && f.h > 185 && f.h < openFinal - 10);
    assert.ok(closeMid.length >= 1, `点按收起应有高度过渡中间帧：${JSON.stringify(closeRun.slice(0, 12))}`);
    assert.ok(Math.abs(closeFinal - 176) <= 1, `收起后高度异常：${closeFinal}`);
    assert.equal(await browser.evalJs("document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'false'"), true);

    // 快速连点：第二次点按立即反向落定，不被动画吞掉。
    await browser.evalJs("document.getElementById('lyricsHandle').click(); document.getElementById('lyricsHandle').click()");
    await sleep(60);
    const doubleTap = await browser.evalJs(`(() => ({
      hidden: document.getElementById('lyricsPanel').hidden,
      expanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'),
      snapping: document.getElementById('playerDock').classList.contains('snapping'),
      height: Math.round(document.getElementById('playerDock').getBoundingClientRect().height)
    }))()`);
    assert.equal(doubleTap.hidden, true);
    assert.equal(doubleTap.expanded, 'false');
    assert.equal(doubleTap.snapping, false);
    assert.ok(Math.abs(doubleTap.height - 176) <= 1);

    // 弹层与提示的出现有入场过渡；桌面弹层保持水平居中（动画包含 -50% 位移）。
    await browser.evalJs("openErrorDetail('模拟错误详情', document.getElementById('mode'))");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const sheetAnim = await browser.evalJs(`(() => ({
      sheet: getComputedStyle(document.getElementById('sheet')).animationName,
      backdrop: getComputedStyle(document.getElementById('sheetBackdrop')).animationName,
      dur: getComputedStyle(document.getElementById('sheet')).animationDuration
    }))()`);
    assert.equal(sheetAnim.sheet, 'sheet-in');
    assert.equal(sheetAnim.backdrop, 'fade-in');
    assert.equal(sheetAnim.dur, '0.22s');
    await browser.evalJs('closeSheet()');
    await browser.setViewport(1280, 800, false);
    await sleep(80);
    await browser.evalJs("openErrorDetail('模拟错误详情', null)");
    await browser.waitFor("!document.getElementById('sheet').hidden");
    const desktopSheet = await browser.evalJs(`(() => {
      const s = document.getElementById('sheet');
      const r = s.getBoundingClientRect();
      return { anim: getComputedStyle(s).animationName, transform: getComputedStyle(s).transform, centerDelta: Math.abs((r.left + r.width / 2) - innerWidth / 2) };
    })()`);
    assert.equal(desktopSheet.anim, 'sheet-in');
    assert.match(desktopSheet.transform, /matrix\(1, 0, 0, 1, -230/, `桌面弹层应保持 -50% 水平位移：${JSON.stringify(desktopSheet)}`);
    await browser.evalJs('closeSheet()');

    await browser.evalJs("toast('测试提示')");
    const toastAnim = await browser.evalJs("(() => ({ name: getComputedStyle(document.getElementById('toast')).animationName, dur: getComputedStyle(document.getElementById('toast')).animationDuration }))()");
    assert.equal(toastAnim.name, 'toast-in');
    assert.equal(toastAnim.dur, '0.18s');
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
