'use strict';

// 歌词展开布局回归：歌词不再是塞在迷你播放器中间的小窗口，展开后歌词区占据播放卡中间大部分空间；
// 「播放这句」用播放图标+时间呈现，播放卡顶部横条用来展开或收起歌词；三种视口下控件仍在屏内。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function lyricCaps() {
  return {
    ok: true, chrome: true, os: 'win32',
    ne: { webPlayer: true, loggedIn: true, transport: true, status: true, timeline: true, seek: true, mode: true, queue: true, volume: true, favorite: true, accountPlaylists: true, playlistPlay: true, playlistOpen: true },
    qq: { webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true, mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true, volume: true, favorite: true, loggedIn: null },
    reopen: { supported: false, sources: [] }
  };
}

test('歌词展开布局：大块歌词区、滚动查看时按钮不重叠、手机与桌面控件保持可见', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(lyricCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(390, 844, true);
    await sleep(120);

    const closed = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const song = document.getElementById('song').getBoundingClientRect();
      const artist = document.getElementById('artist').getBoundingClientRect();
      const source = document.getElementById('soundSource').getBoundingClientRect();
      return {
        height: dock.height,
        handleHidden: document.getElementById('lyricsHandle').hidden,
        toggleRemoved: !document.getElementById('lyricsToggle'),
        meta: {
          centerDelta: Math.abs((artist.top + artist.bottom) / 2 - (song.top + song.bottom) / 2),
          sourceArtistDelta: Math.abs((artist.top + artist.bottom) / 2 - (source.top + source.bottom) / 2),
          rightGap: dock.right - artist.right,
          toRightOfTitle: source.left > song.right - 1
        }
      };
    })()`);
    assert.ok(Math.abs(closed.height - 176) <= 1, `收起高度应保持 ${closed.height}`);
    assert.equal(closed.handleHidden, false);
    assert.equal(closed.toggleRemoved, true, '横条已经能控制歌词展开，歌词开关按钮应已删除');
    assert.ok(closed.meta.centerDelta <= 1.5, `收起时作者应与歌名垂直居中对齐：${JSON.stringify(closed.meta)}`);
    assert.ok(closed.meta.sourceArtistDelta <= 1.5, `作者与音源图标应在同一行：${JSON.stringify(closed.meta)}`);
    assert.ok(closed.meta.toRightOfTitle, `作者和音源图标应位于歌名右侧：${JSON.stringify(closed.meta)}`);
    assert.ok(closed.meta.rightGap >= 12 && closed.meta.rightGap <= 20, `作者应靠右对齐：${JSON.stringify(closed.meta)}`);

    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('lyricsScroll').children.length === 16 && document.getElementById('playerDock').classList.contains('lyrics-open') && document.getElementById('playerDock').getBoundingClientRect().height >= 400 && !document.getElementById('playerDock').classList.contains('snapping')");
    const open = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const scroll = document.getElementById('lyricsScroll').getBoundingClientRect();
      const handle = document.getElementById('lyricsHandle');
      const line = document.querySelector('.lyrics-line');
      const range = document.createRange();
      range.selectNodeContents(line);
      const lineRect = line.getBoundingClientRect();
      const textRect = range.getBoundingClientRect();
      const currentLine = document.querySelector('.lyrics-line[aria-current="true"]');
      const songRect = document.getElementById('song').getBoundingClientRect();
      const artistRect = document.getElementById('artist').getBoundingClientRect();
      const sourceRect = document.getElementById('soundSource').getBoundingClientRect();
      const mainRect = document.querySelector('.dock-main').getBoundingClientRect();
      const lineStyle = getComputedStyle(line);
      return {
        dock: { top: dock.top, bottom: dock.bottom, height: dock.height, right: dock.right },
        mainHeight: mainRect.height,
        meta: {
          centerDelta: Math.abs((artistRect.top + artistRect.bottom) / 2 - (songRect.top + songRect.bottom) / 2),
          sourceArtistDelta: Math.abs((artistRect.top + artistRect.bottom) / 2 - (sourceRect.top + sourceRect.bottom) / 2),
          rightGap: dock.right - artistRect.right,
          toRightOfTitle: sourceRect.left > songRect.right - 1
        },
        lineMetrics: { fontSize: lineStyle.fontSize, lineHeight: parseFloat(lineStyle.lineHeight), height: lineRect.height },
        scroll: { top: scroll.top, height: scroll.height },
        ariaExpanded: handle.getAttribute('aria-expanded'),
        ariaLabel: handle.getAttribute('aria-label'),
        current: currentLine?.textContent || '',
        linePaddingEnd: getComputedStyle(line).paddingInlineEnd,
        lineTextAlign: getComputedStyle(line).textAlign,
        centerDelta: Math.abs((textRect.left + textRect.width / 2) - (lineRect.left + lineRect.width / 2)),
        currentBar: currentLine ? getComputedStyle(currentLine, '::before').backgroundColor : '',
        currentColor: currentLine ? getComputedStyle(currentLine).color : '',
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        controlsInView: ['prev', 'toggle', 'next', 'seek'].every(id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return r.top >= 0 && r.bottom <= innerHeight;
        })
      };
    })()`);
    assert.ok(open.dock.height >= 400, `展开后播放卡应向上长高：${JSON.stringify(open.dock)}`);
    assert.ok(open.scroll.height >= 300, `歌名与作者同行后歌词区应显示更多行：${JSON.stringify(open.scroll)}`);
    assert.ok(Math.abs(open.mainHeight - 36) <= 1, `展开时歌名栏应收紧到单行高度：${open.mainHeight}`);
    assert.ok(open.meta.centerDelta <= 1.5, `展开时作者应与歌名垂直居中对齐：${JSON.stringify(open.meta)}`);
    assert.ok(open.meta.sourceArtistDelta <= 1.5, `展开时作者与音源图标应在同一行：${JSON.stringify(open.meta)}`);
    assert.ok(open.meta.toRightOfTitle, `展开时作者和音源图标应位于歌名右侧：${JSON.stringify(open.meta)}`);
    assert.ok(open.meta.rightGap >= 12 && open.meta.rightGap <= 20, `展开时作者应靠右对齐：${JSON.stringify(open.meta)}`);
    assert.equal(open.lineMetrics.fontSize, '17px', '歌词字体应更大');
    assert.equal(open.lineMetrics.height, 38, '歌词行距应更紧凑');
    assert.ok(open.lineMetrics.lineHeight >= 20 && open.lineMetrics.lineHeight <= 24, `歌词字号变大后行高应正常：${JSON.stringify(open.lineMetrics)}`);
    assert.equal(open.ariaExpanded, 'true');
    assert.equal(open.ariaLabel, '向下拖动收起歌词');
    assert.equal(open.overflowX, 0);
    assert.equal(open.controlsInView, true);
    assert.equal(open.current, '远处的海面慢慢亮起');
    assert.equal(open.linePaddingEnd, '10px', '跳转按钮隐藏时歌词行不应预留右侧空间');
    assert.equal(open.lineTextAlign, 'center');
    assert.ok(open.centerDelta <= 1, `歌词文字应水平居中：${open.centerDelta}`);
    assert.equal(open.currentBar, open.currentColor, '当前句绿色竖条应贴在居中文字左侧');

    // 触摸拖动进入浏览：选中句出现高亮胶囊，右侧放得下时显示时间提示；顶部横条保持可见，不与提示重叠。
    const point = await browser.evalJs("(() => { const r = document.getElementById('lyricsScroll').getBoundingClientRect(); return { x: r.x + 40, y: r.y + r.height - 30 }; })()");
    await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] });
    for (const dy of [20, 45, 70, 90]) {
      await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - dy }] });
    }
    await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await browser.waitFor("!document.getElementById('lyricsJump').hidden && document.querySelector('.lyrics-line.is-selected')");
    const browsing = await browser.evalJs(`(() => {
      const jump = document.getElementById('lyricsJump').getBoundingClientRect();
      const handle = document.getElementById('lyricsHandle');
      const handleRect = handle.getBoundingClientRect();
      const sel = document.querySelector('.lyrics-line.is-selected');
      const selStyle = sel ? getComputedStyle(sel) : null;
      const other = [...document.querySelectorAll('.lyrics-line')].find(el => el !== sel);
      const selRange = document.createRange();
      if (sel) selRange.selectNodeContents(sel);
      const selRect = sel ? sel.getBoundingClientRect() : null;
      const selTextRect = sel ? selRange.getBoundingClientRect() : null;
      const index = Number(document.getElementById('lyricsJump').dataset.index);
      const lines = [...lyricLines];
      const overlap = !(jump.right <= handleRect.left || jump.left >= handleRect.right || jump.bottom <= handleRect.top || jump.top >= handleRect.bottom);
      return {
        jump: { w: jump.width, h: jump.height },
        jumpTag: document.getElementById('lyricsJump').tagName,
        jumpPointerEvents: getComputedStyle(document.getElementById('lyricsJump')).pointerEvents,
        jumpText: document.getElementById('lyricsJump').textContent,
        expectedTime: mmss(lines[index].time),
        followExists: Boolean(document.getElementById('lyricsFollow')),
        handle: { w: handleRect.width, h: handleRect.height, hidden: handle.hidden, visibility: getComputedStyle(handle).visibility },
        selected: sel ? sel.textContent : '',
        selectedRole: sel ? sel.getAttribute('role') : '',
        selectedJumpable: sel ? sel.classList.contains('is-jumpable') : false,
        selectedLabel: sel ? sel.getAttribute('aria-label') : '',
        selectedPadding: selStyle ? { left: selStyle.paddingLeft, right: selStyle.paddingRight } : null,
        selectedCenterDelta: sel ? Math.abs((selTextRect.left + selTextRect.width / 2) - (selRect.left + selRect.width / 2)) : null,
        otherPaddingEnd: other ? getComputedStyle(other).paddingInlineEnd : '',
        overlap
      };
    })()`);
    assert.equal(browsing.followExists, false);
    assert.equal(browsing.overlap, false, `时间提示与歌词横条重叠：${JSON.stringify(browsing)}`);
    assert.ok(browsing.jump.h >= 44 && browsing.jump.w >= 44);
    assert.equal(browsing.jumpTag, 'SPAN');
    assert.equal(browsing.jumpPointerEvents, 'none', '右侧时间只是提示，不单独承担点击');
    assert.equal(browsing.handle.hidden, false);
    assert.equal(browsing.handle.visibility, 'visible');
    assert.ok(browsing.handle.w >= 44 && browsing.handle.h >= 16 && browsing.handle.h <= 16);
    assert.ok(browsing.selected.length > 0);
    assert.equal(browsing.selectedRole, 'button');
    assert.equal(browsing.selectedJumpable, true);
    assert.ok(browsing.selectedLabel.includes('跳到') && browsing.selectedLabel.includes(browsing.expectedTime), `选中歌词胶囊应带跳转说明：${JSON.stringify(browsing)}`);
    assert.equal(browsing.selectedPadding.left, browsing.selectedPadding.right, '选中行左右内边距应对称');
    assert.equal(browsing.selectedPadding.left, '10px', '短句选中行不应无谓收窄换行');
    assert.ok(browsing.selectedCenterDelta <= 1, `选中行文字应保持居中：${browsing.selectedCenterDelta}`);
    assert.equal(browsing.otherPaddingEnd, '10px', '其它歌词行的位置和宽度不应被按钮改变');
    assert.ok(browsing.jumpText.includes(browsing.expectedTime), `右侧时间提示应带时间：${JSON.stringify(browsing)}`);

    // 点选中的歌词胶囊跳转；右侧时间提示本身不再单独响应点击。
    const beforeSeeks = fx.calls.filter(c => c.path === '/api/seek').length;
    await browser.evalJs("document.getElementById('lyricsJump').click()");
    await sleep(80);
    assert.equal(fx.calls.filter(c => c.path === '/api/seek').length, beforeSeeks, '点击时间提示不应单独触发跳转');
    await browser.evalJs("document.querySelector('.lyrics-line.is-selected').click()");
    await browser.waitFor("document.getElementById('lyricsStatus').textContent.startsWith('已跳到') && document.getElementById('lyricsJump').hidden");
    assert.equal(fx.calls.filter(c => c.path === '/api/seek').length, beforeSeeks + 1);
    assert.equal(await browser.evalJs("getComputedStyle(document.getElementById('lyricsHandle')).visibility === 'visible' && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'true'"), true);

    // 滑动后既没点跳转也没继续滑动：几秒后自动回到正在唱的那句，顶部横条保持可用。
    await browser.evalJs("document.getElementById('lyricsScroll').dispatchEvent(new WheelEvent('wheel'))");
    await browser.waitFor("!document.getElementById('lyricsJump').hidden");
    await browser.waitFor("document.getElementById('lyricsJump').hidden && !document.querySelector('.lyrics-line.is-selected')", 7000);
    assert.equal(await browser.evalJs("!document.getElementById('lyricsHandle').hidden && getComputedStyle(document.getElementById('lyricsHandle')).visibility === 'visible'"), true);

    // 横屏矮视口：保留歌词与全部播控，卡片不顶出屏幕。
    await browser.setViewport(568, 320, true);
    await sleep(160);
    const landscape = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return {
        top: dock.top,
        height: dock.height,
        controlsInView: ['prev', 'toggle', 'next', 'seek'].every(id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return r.top >= 0 && r.bottom <= innerHeight;
        }),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    assert.ok(landscape.top > 0 && landscape.height <= 270, `横屏歌词卡高度异常：${JSON.stringify(landscape)}`);
    assert.equal(landscape.controlsInView, true);
    assert.equal(landscape.overflowX, 0);

    // 桌面两栏：左卡 360 宽、歌词区足够高。
    await browser.setViewport(1280, 900, false);
    await sleep(200);
    const desktop = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      const scroll = document.getElementById('lyricsScroll').getBoundingClientRect();
      return { width: dock.width, bottom: dock.bottom, scrollHeight: scroll.height, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`);
    assert.ok(Math.abs(desktop.width - 360) <= 2, `桌面歌词卡宽度 ${desktop.width}`);
    assert.ok(desktop.scrollHeight >= 240, `桌面歌词区高度不足：${JSON.stringify(desktop)}`);
    assert.ok(desktop.bottom <= 900, `桌面歌词卡超出视口：${JSON.stringify(desktop)}`);
    assert.equal(desktop.overflowX, 0);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('歌词卡横条：上下拖动可直接展开或收起歌词，歌词换句平滑滚动', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(lyricCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(390, 844, true);
    await sleep(120);

    const handleInfo = await browser.evalJs(`(() => {
      const handle = document.getElementById('lyricsHandle');
      const bar = handle.querySelector('.dock-handle-bar');
      const h = handle.getBoundingClientRect();
      const b = bar.getBoundingClientRect();
      const d = document.getElementById('playerDock').getBoundingClientRect();
      return {
        tag: handle.tagName,
        hidden: handle.hidden,
        w: h.width, h: h.height,
        dockW: d.width,
        barW: b.width, barH: b.height,
        centerDelta: Math.abs((h.left + h.width / 2) - (d.left + d.width / 2)),
        topOffset: h.top - d.top,
        x: h.left + h.width / 2,
        y: h.top + 14,
        controlsBottom: document.getElementById('dockControls').getBoundingClientRect().bottom,
        expanded: handle.getAttribute('aria-expanded'),
        label: handle.getAttribute('aria-label'),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    assert.equal(handleInfo.tag, 'BUTTON');
    assert.equal(handleInfo.hidden, false);
    assert.ok(handleInfo.w >= 240 && handleInfo.h === 16, `横条拖动区域异常：${JSON.stringify(handleInfo)}`);
    assert.ok(handleInfo.w <= handleInfo.dockW - 24, `横条不应贴到卡片边缘：${JSON.stringify(handleInfo)}`);
    assert.ok(handleInfo.barW >= 32 && handleInfo.barH >= 2 && handleInfo.barH <= 6, `横条外观异常：${JSON.stringify(handleInfo)}`);
    assert.ok(handleInfo.centerDelta <= 2, `横条未居中：${JSON.stringify(handleInfo)}`);
    assert.ok(Math.abs(handleInfo.topOffset) <= 1, `横条应在卡片顶部：${JSON.stringify(handleInfo)}`);
    assert.equal(handleInfo.expanded, 'false');
    assert.equal(handleInfo.label, '向上拖动展开歌词');
    assert.equal(handleInfo.overflowX, 0);

    // 让歌词读取保持一小会儿“正在读取”状态，验证拖动时加载区不会把播控挤到下方。
    await browser.evalJs(`(() => {
      const orig = window.fetch.bind(window);
      window.fetch = (...args) => {
        const u = String(args[0] || '');
        if (u.startsWith('/api/lyrics')) return new Promise(resolve => setTimeout(() => resolve(orig(...args)), 360));
        return orig(...args);
      };
    })()`);
    const inspectDrag = () => browser.evalJs(`(() => {
      const d = document.getElementById('playerDock');
      const dr = d.getBoundingClientRect();
      const hr = document.getElementById('lyricsHandle').getBoundingClientRect();
      const cr = document.getElementById('dockControls').getBoundingClientRect();
      return {
        top: dr.top, height: dr.height, bottom: dr.bottom, handleTop: hr.top,
        controlsTop: cr.top, controlsBottom: cr.bottom,
        dragging: d.classList.contains('dragging'),
        snapping: d.classList.contains('snapping'),
        expanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'),
        panelState: document.getElementById('lyricsPanel').dataset.state
      };
    })()`);
    const drag = async (x, y, direction, inspect) => {
      await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (const dy of [12, 28, 48, 70]) {
        await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy * direction }] });
        if (inspect && (dy === 28 || dy === 48)) {
          await sleep(30);
          inspect[dy === 28 ? 'midEarly' : 'mid'] = await inspectDrag();
        }
      }
      await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };

    // 向上拖动横条：拖动过程中卡片和横条跟随手指实时上移，松手后展开歌词卡。
    const dragUp = {};
    await drag(handleInfo.x, handleInfo.y, -1, dragUp);
    assert.equal(dragUp.midEarly.panelState, 'loading');
    assert.ok(Math.abs(dragUp.midEarly.controlsBottom - handleInfo.controlsBottom) <= 1,
      `拖动时播控按钮不应被挤到下方：${JSON.stringify({ closed: handleInfo.controlsBottom, during: dragUp.midEarly })}`);
    assert.ok(dragUp.midEarly.controlsBottom <= dragUp.midEarly.bottom - 1, '拖动时播控按钮应留在卡片内');
    const justReleasedUp = await inspectDrag();
    assert.equal(justReleasedUp.snapping, true, '松手后应进入展开动画');
    assert.ok(justReleasedUp.height < 440, `松手瞬间不应直接跳到完全展开：${JSON.stringify(justReleasedUp)}`);
    assert.equal(justReleasedUp.controlsBottom <= justReleasedUp.bottom, true);
    assert.equal(dragUp.mid.dragging, true, '拖动中应处于跟手状态');
    assert.equal(dragUp.mid.expanded, 'true');
    assert.ok(Math.abs(dragUp.mid.top - (656 - 48)) <= 3, `拖动 48 像素时卡片顶部应跟随上移：${JSON.stringify(dragUp.mid)}`);
    assert.ok(Math.abs(dragUp.mid.handleTop - (handleInfo.y - 14 - 48)) <= 3, `拖动时横条应跟随手指：${JSON.stringify(dragUp.mid)}`);
    assert.ok(Math.abs(dragUp.mid.height - (176 + 48)) <= 3, `拖动时卡片高度应随手指增加：${JSON.stringify(dragUp.mid)}`);
    await browser.waitFor("!document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsScroll').children.length === 16 && !document.getElementById('playerDock').classList.contains('snapping')");
    const afterOpen = await browser.evalJs(`(() => ({
      panelHidden: document.getElementById('lyricsPanel').hidden,
      dockOpen: document.getElementById('playerDock').classList.contains('lyrics-open'),
      handleExpanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'),
      handleLabel: document.getElementById('lyricsHandle').getAttribute('aria-label'),
      selected: Boolean(document.querySelector('.lyrics-line.is-selected')),
      height: document.getElementById('playerDock').getBoundingClientRect().height,
      dockTop: document.getElementById('playerDock').getBoundingClientRect().top,
      dockHeight: document.getElementById('playerDock').getBoundingClientRect().height
    }))()`);
    assert.equal(afterOpen.panelHidden, false);
    assert.equal(afterOpen.dockOpen, true);
    assert.equal(afterOpen.handleExpanded, 'true');
    assert.equal(afterOpen.handleLabel, '向下拖动收起歌词');
    assert.equal(afterOpen.selected, false);
    assert.ok(afterOpen.height >= 400);
    await sleep(240);
    const releasedBar = await browser.evalJs(`(() => {
      const h = document.getElementById('lyricsHandle');
      const b = h.querySelector('.dock-handle-bar');
      const cs = getComputedStyle(b);
      return { dragging: h.classList.contains('dragging'), color: cs.backgroundColor, width: cs.width };
    })()`);
    assert.equal(releasedBar.dragging, false, '松手后横条不应仍停在拖动状态');
    assert.equal(releasedBar.color, 'rgb(91, 98, 109)', '手机松手后横条应恢复普通颜色，不能常亮');
    assert.equal(releasedBar.width, '40px');

    // 不依赖手动刷新状态：下一句时间 16 秒、提前 0.6 秒，本地时钟走到 15.4 秒时自动切句。
    fx.setState('ne', { position: 14.85, playing: true });
    await browser.evalJs('tick(true)');
    await sleep(60);
    assert.equal(await browser.evalJs("document.querySelector('.lyrics-line[aria-current=\"true\"]')?.textContent || ''"), '远处的海面慢慢亮起');
    const localStart = Date.now();
    await browser.waitFor("document.querySelector('.lyrics-line[aria-current=\"true\"]')?.textContent === '有人把名字写在纸条上'", 900);
    const localDelay = Date.now() - localStart;
    assert.ok(localDelay >= 250 && localDelay < 700, `下一句应在提前 0.6 秒附近自动切到（实际等待 ${localDelay}ms）`);
    // 同步回来的进度短时略落后（整秒取整/缓存）时，不能把刚切到下一句的歌词瞬间跳回上一句再跳回来。
    fx.setState('ne', { position: 14.9, playing: true });
    const bounce = await browser.evalJs(`new Promise(resolve => {
      const seen = [];
      const read = () => document.querySelector('.lyrics-line[aria-current="true"]')?.textContent || '';
      const start = performance.now();
      tick(true);
      const timer = setInterval(() => {
        const text = read();
        if (seen[seen.length - 1] !== text) seen.push(text);
        if (performance.now() - start > 420) {
          clearInterval(timer);
          resolve(seen);
        }
      }, 12);
    })`);
    assert.deepEqual(bounce, ['有人把名字写在纸条上'], `进度短时落后不应让歌词来回跳：${JSON.stringify(bounce)}`);
    await sleep(120);

    // 换到后面的歌词句：提前 0.6 秒进入下一句，并在连续几帧里逐步滚动过去，而不是一步跳行。
    const scrollBefore = await browser.evalJs("document.getElementById('lyricsScroll').scrollTop");
    fx.setState('ne', { position: 30.5 });
    const scrollRun = await browser.evalJs(`new Promise(resolve => {
      const el = document.getElementById('lyricsScroll');
      const frames = [];
      const start = performance.now();
      tick(true);
      function loop() {
        frames.push({
          t: Math.round(performance.now() - start),
          top: Math.round(el.scrollTop * 10) / 10,
          current: document.querySelector('.lyrics-line[aria-current="true"]')?.textContent || ''
        });
        if (performance.now() - start < 800) requestAnimationFrame(loop);
        else resolve(frames);
      }
      requestAnimationFrame(loop);
    })`);
    const final = scrollRun[scrollRun.length - 1];
    const finalCurrent = await browser.evalJs("document.querySelector('.lyrics-line[aria-current=\"true\"]')?.textContent || ''");
    assert.equal(finalCurrent, '你说今晚不要急着回去');
    assert.ok(final.top > scrollBefore + 100, `应滚动到后面的歌词句：${scrollBefore} -> ${JSON.stringify(final)}`);
    const intermediate = [];
    let previousTop = scrollBefore;
    for (const frame of scrollRun) {
      if (frame.top > previousTop + 0.5 && frame.top < final.top - 0.5) intermediate.push(frame);
      if (frame.top > final.top - 0.5) break;
      previousTop = Math.max(previousTop, frame.top);
    }
    assert.ok(intermediate.length >= 1, `歌词应逐帧平滑滚动，不能直接跳到终点：${JSON.stringify(scrollRun.slice(0, 15))}`);
    assert.ok(intermediate[0].t <= 500, '平滑滚动应在换句后开始');
    const arrived = scrollRun.find(frame => frame.top >= final.top - 0.5);
    assert.ok(arrived && arrived.t >= 300 && arrived.t <= 780,
      `换句滚动应稍慢一点并在一帧内平滑到达（实际到达 ${arrived ? arrived.t : '未到达'}ms）`);
    assert.equal(await browser.evalJs("document.getElementById('lyricsScroll').classList.contains('is-smooth')"), false);

    // 服务端快照因缓存或查询延迟落后 2 秒多时，按快照年龄补回进度后不能把歌词往回跳。
    fx.setState('ne', { position: 30, playing: false });
    fx.model.ageMs = 0;
    await browser.evalJs('tick(true)');
    await sleep(80);
    fx.setState('ne', { position: 30, playing: true });
    await browser.evalJs('tick(true)');
    await sleep(80);
    const beforeAged = await browser.evalJs("document.querySelector('.lyrics-line[aria-current=\"true\"]')?.textContent || ''");
    assert.equal(beforeAged, '街角的钟走过半圈');
    await sleep(2300);
    fx.setState('ne', { position: 30, playing: true });
    fx.model.ageMs = 2300;
    await browser.evalJs('tick(true)');
    await sleep(80);
    const afterAged = await browser.evalJs("document.querySelector('.lyrics-line[aria-current=\"true\"]')?.textContent || ''");
    assert.equal(afterAged, '你说今晚不要急着回去', `带年龄补偿的旧快照不应让歌词回跳：${beforeAged} -> ${afterAged}`);
    fx.model.ageMs = 0;

    // 向下拖动横条：拖动中卡片和横条跟随手指实时下移，松手后收起歌词卡。
    const handleNow = await browser.evalJs("(() => { const h = document.getElementById('lyricsHandle').getBoundingClientRect(); return { x: h.left + h.width / 2, y: h.top + 14 }; })()");
    const dragDown = {};
    await drag(handleNow.x, handleNow.y, 1, dragDown);
    const justReleasedDown = await inspectDrag();
    assert.equal(justReleasedDown.snapping, true, '松手后应进入收起动画');
    assert.ok(justReleasedDown.height > 200, `松手瞬间不应直接跳到完全收起：${JSON.stringify(justReleasedDown)}`);
    assert.equal(dragDown.mid.dragging, true, '向下拖动中应处于跟手状态');
    assert.ok(Math.abs(dragDown.mid.top - (afterOpen.dockTop + 48)) <= 3, `向下拖动 48 像素时卡片顶部应跟手下移：${JSON.stringify(dragDown.mid)}`);
    assert.ok(Math.abs(dragDown.mid.handleTop - (handleNow.y - 14 + 48)) <= 3, `向下拖动时横条应跟随手指：${JSON.stringify(dragDown.mid)}`);
    assert.ok(dragDown.mid.height < afterOpen.dockHeight - 40, `向下拖动 48 像素时卡片应实时变矮：${JSON.stringify(dragDown.mid)}`);
    assert.ok(Math.abs(dragDown.mid.controlsBottom - handleInfo.controlsBottom) <= 1, '向下拖动时播控按钮位置应保持稳定');
    await browser.waitFor("document.getElementById('lyricsPanel').hidden && !document.getElementById('playerDock').classList.contains('lyrics-open') && !document.getElementById('playerDock').classList.contains('snapping')");
    const afterClose = await browser.evalJs(`(() => ({
      handleExpanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'),
      handleLabel: document.getElementById('lyricsHandle').getAttribute('aria-label'),
      height: document.getElementById('playerDock').getBoundingClientRect().height
    }))()`);
    assert.equal(afterClose.handleExpanded, 'false');
    assert.equal(afterClose.handleLabel, '向上拖动展开歌词');
    assert.ok(Math.abs(afterClose.height - 176) <= 1);

    // 横条本身也可点按展开和收起。
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("!document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'true'");
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'false'");
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('窄屏长歌词：文字会碰到时间按钮时隐藏时间，不挤压歌词也不闪烁', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(lyricCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(320, 568, true);
    await sleep(120);
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('lyricsScroll').children.length === 16 && !document.getElementById('playerDock').classList.contains('snapping')");
    await sleep(250);
    await browser.evalJs('tick(true)');
    await sleep(120);
    const result = await browser.evalJs(`new Promise(resolve => {
      const scroll = document.getElementById('lyricsScroll');
      const jump = document.getElementById('lyricsJump');
      const kids = [...scroll.children];
      const center = scroll.scrollTop + scroll.clientHeight / 2;
      let idx = 0, best = Infinity;
      kids.forEach((el, i) => {
        const d = Math.abs(el.offsetTop + el.offsetHeight / 2 - center);
        if (d < best) { best = d; idx = i; }
      });
      const line = kids[idx];
      const original = line.textContent;
      line.textContent = '败将的伤心 永远灭不了记忆';
      browseLyrics();
      const states = [];
      const frames = [];
      const start = performance.now();
      let lastKey = '';
      let stopFrames = false;
      const frameLoop = now => {
        const sel = scroll.querySelector('.lyrics-line.is-selected');
        const style = sel ? getComputedStyle(sel) : null;
        frames.push({
          t: Math.round(now - start),
          visible: !jump.hidden,
          pad: style ? style.paddingLeft : '',
          h: sel ? Math.round(sel.offsetHeight) : 0
        });
        if (!stopFrames) requestAnimationFrame(frameLoop);
      };
      requestAnimationFrame(frameLoop);
      const timer = setInterval(() => {
        const sel = scroll.querySelector('.lyrics-line.is-selected');
        const style = sel ? getComputedStyle(sel) : null;
        const key = sel
          ? [style.paddingLeft, Math.round(sel.offsetHeight), jump.hidden, Math.round(scroll.scrollTop)].join('|')
          : 'none';
        if (key !== lastKey) { states.push({ t: Math.round(performance.now() - start), key }); lastKey = key; }
        if (performance.now() - start > 900) {
          clearInterval(timer);
          stopFrames = true;
          const range = document.createRange();
          if (sel) range.selectNodeContents(sel);
          const textRect = sel ? range.getBoundingClientRect() : null;
          const lineRect = sel ? sel.getBoundingClientRect() : null;
          const info = sel ? {
            states,
            frames,
            paddingLeft: style.paddingLeft,
            paddingRight: style.paddingRight,
            height: Math.round(sel.offsetHeight),
            lineRight: Math.round(lineRect.right),
            textRight: Math.round(textRect.right),
            centerDelta: Math.abs((textRect.left + textRect.width / 2) - (lineRect.left + lineRect.width / 2)),
            jumpHidden: jump.hidden,
            jumpable: sel.classList.contains('is-jumpable'),
            role: sel.getAttribute('role'),
            label: sel.getAttribute('aria-label')
          } : { states };
          line.textContent = original;
          resolve(info);
        }
      }, 25);
    })`);
    assert.equal(result.paddingLeft, '10px');
    assert.equal(result.paddingRight, '10px');
    assert.equal(result.height, 38, `长句在窄屏不应被额外挤压换行：${JSON.stringify(result)}`);
    assert.ok(result.centerDelta <= 1, `选中行文字仍应居中：${JSON.stringify(result)}`);
    assert.ok(result.textRight > result.lineRight - 70, `测试句应确实伸入时间按钮区域：${JSON.stringify(result)}`);
    assert.equal(result.jumpHidden, true, `文字放不下时不应显示时间提示：${JSON.stringify(result)}`);
    assert.equal(result.jumpable, true, `时间提示隐藏时歌词胶囊仍应可点击跳转：${JSON.stringify(result)}`);
    assert.equal(result.role, 'button');
    assert.ok(result.label.includes('跳到'), `歌词胶囊应带无障碍跳转说明：${JSON.stringify(result)}`);
    assert.equal(result.frames.some(f => f.visible), false, `时间提示不应闪现：${JSON.stringify(result.frames)}`);
    const lateChanges = result.states.filter(s => s.t > 500);
    assert.equal(lateChanges.length, 0, `长歌词不应反复换行跳动：${JSON.stringify(result.states)}`);

    // 换回放得下的短句时，时间按钮正常出现。
    const shortResult = await browser.evalJs(`(() => {
      const scroll = document.getElementById('lyricsScroll');
      const jump = document.getElementById('lyricsJump');
      const sel = scroll.querySelector('.lyrics-line.is-selected');
      sel.textContent = '风从窗缝里进来';
      selectCenteredLyric();
      const range = document.createRange();
      range.selectNodeContents(sel);
      const textRect = range.getBoundingClientRect();
      const lineRect = sel.getBoundingClientRect();
      return {
        jumpHidden: jump.hidden,
        paddingLeft: getComputedStyle(sel).paddingLeft,
        centerDelta: Math.abs((textRect.left + textRect.width / 2) - (lineRect.left + lineRect.width / 2))
      };
    })()`);
    assert.equal(shortResult.jumpHidden, false, `短句应显示时间提示：${JSON.stringify(shortResult)}`);
    assert.equal(shortResult.paddingLeft, '10px');
    assert.ok(shortResult.centerDelta <= 1, `短句文字应居中：${JSON.stringify(shortResult)}`);

    // 长句放不下时间提示时，点击高亮的歌词胶囊仍可直接跳转。
    await browser.evalJs(`(() => {
      const sel = document.querySelector('.lyrics-line.is-selected');
      sel.textContent = '败将的伤心 永远灭不了记忆';
      selectCenteredLyric();
    })()`);
    assert.equal(await browser.evalJs("document.getElementById('lyricsJump').hidden && document.querySelector('.lyrics-line.is-selected').classList.contains('is-jumpable')"), true);
    await browser.evalJs("document.querySelector('.lyrics-line.is-selected').click()");
    await browser.waitFor("!document.querySelector('.lyrics-line.is-selected') && document.getElementById('lyricsJump').hidden && ($('lyricsStatus').textContent.startsWith('已跳到') || $('lyricsStatus').textContent === '已在这句')");
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('网页宽屏适配：歌词默认打开并占满可用高度，视口变化跟随，用户收起后保持收起', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(lyricCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'", 15000);
    await sleep(150);
    const mobile = await browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return { height: dock.height, expanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'), hidden: document.getElementById('lyricsPanel').hidden };
    })()`);
    assert.equal(mobile.expanded, 'false');
    assert.equal(mobile.hidden, true);
    assert.ok(Math.abs(mobile.height - 176) <= 1, `手机收起高度异常：${JSON.stringify(mobile)}`);

    // 切到网页宽屏：无需手动点开，歌词默认展开并占满可用高度。
    await browser.setViewport(1280, 900, false);
    await browser.waitFor("document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'true' && !document.getElementById('lyricsPanel').hidden && document.getElementById('playerDock').classList.contains('lyrics-open') && document.getElementById('lyricsScroll').children.length === 16", 15000);
    await sleep(150);
    const measure = () => browser.evalJs(`(() => {
      const dock = document.getElementById('playerDock');
      const dr = dock.getBoundingClientRect();
      const scroll = document.getElementById('lyricsScroll');
      const sr = scroll.getBoundingClientRect();
      const view = document.getElementById('lyricsView').getBoundingClientRect();
      const cs = getComputedStyle(scroll);
      const cur = document.querySelector('.lyrics-line[aria-current="true"]');
      const cr = cur ? cur.getBoundingClientRect() : null;
      return {
        vh: innerHeight,
        dock: { top: dr.top, bottom: dr.bottom, height: dr.height },
        viewH: view.height,
        scroll: { top: sr.top, bottom: sr.bottom, height: sr.height, client: scroll.clientHeight, padTop: parseFloat(cs.paddingTop), padBottom: parseFloat(cs.paddingBottom) },
        curCenter: cr ? (cr.top + cr.bottom) / 2 : null,
        scrollCenter: (sr.top + sr.bottom) / 2,
        controlsInView: ['prev', 'toggle', 'next', 'seek', 'volume', 'mode'].every(id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return r.top >= 0 && r.bottom <= innerHeight;
        }),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    const wide = await measure();
    assert.equal(wide.vh, 900);
    assert.ok(Math.abs(wide.dock.top - 24) <= 1, `宽屏卡片顶部应贴合页面留白：${JSON.stringify(wide.dock)}`);
    assert.ok(Math.abs(wide.dock.height - (wide.vh - 48)) <= 1, `宽屏歌词卡应占满可用高度：${JSON.stringify(wide.dock)}`);
    assert.ok(wide.dock.bottom <= wide.vh);
    assert.ok(Math.abs(wide.scroll.height - wide.viewH) <= 1, '歌词滚动区应占满歌词视图高度');
    assert.ok(wide.scroll.height > 500, `宽屏歌词区高度不足：${JSON.stringify(wide.scroll)}`);
    assert.ok(Math.abs(wide.scroll.padTop - (wide.scroll.client - 38) / 2) <= 1, `首句居中留白异常：${JSON.stringify(wide.scroll)}`);
    assert.ok(Math.abs(wide.scroll.padBottom - (wide.scroll.client - 38) / 2) <= 1);
    assert.ok(Math.abs(wide.curCenter - wide.scrollCenter) <= 1.5, `当前歌词应居中：${JSON.stringify(wide)}`);
    assert.equal(wide.controlsInView, true);
    assert.equal(wide.overflowX, 0);

    // 视口变矮：卡片与歌词区跟随缩小，仍占满可用高度且当前句居中。
    await browser.setViewport(1280, 700, false);
    await sleep(300);
    const short = await measure();
    assert.ok(Math.abs(short.dock.height - (700 - 48)) <= 1, `变矮后未占满可用高度：${JSON.stringify(short.dock)}`);
    assert.ok(short.scroll.height < wide.scroll.height - 100);
    assert.ok(Math.abs(short.scroll.height - short.viewH) <= 1);
    assert.ok(Math.abs(short.scroll.padTop - (short.scroll.client - 38) / 2) <= 1);
    assert.ok(Math.abs(short.curCenter - short.scrollCenter) <= 1.5, `缩放后当前歌词应居中：${JSON.stringify(short)}`);
    assert.equal(short.controlsInView, true);
    assert.equal(short.overflowX, 0);

    // 用户手动收起后保持收起（缩放/轮询不重新强制展开），再点横条可重新展开并继续占满高度。
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'false' && !document.getElementById('playerDock').classList.contains('snapping')", 5000);
    await sleep(100);
    const collapsed = await browser.evalJs("document.getElementById('playerDock').getBoundingClientRect().height");
    assert.ok(collapsed < 300, `收起后应恢复紧凑高度：${collapsed}`);
    await browser.setViewport(1280, 800, false);
    await sleep(200);
    await browser.evalJs('tick(true)');
    await sleep(150);
    const stayedClosed = await browser.evalJs(`(() => ({
      height: document.getElementById('playerDock').getBoundingClientRect().height,
      expanded: document.getElementById('lyricsHandle').getAttribute('aria-expanded'),
      hidden: document.getElementById('lyricsPanel').hidden
    }))()`);
    assert.equal(stayedClosed.expanded, 'false');
    assert.equal(stayedClosed.hidden, true);
    assert.ok(stayedClosed.height < 300, `用户收起后不应被重新展开：${JSON.stringify(stayedClosed)}`);

    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("!document.getElementById('lyricsPanel').hidden && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'true' && !document.getElementById('playerDock').classList.contains('snapping') && document.getElementById('lyricsScroll').children.length === 16", 5000);
    await sleep(150);
    const reopened = await measure();
    assert.ok(Math.abs(reopened.dock.height - (800 - 48)) <= 1, `重新展开后未占满高度：${JSON.stringify(reopened.dock)}`);
    assert.ok(Math.abs(reopened.scroll.height - reopened.viewH) <= 1);
    assert.ok(Math.abs(reopened.scroll.padTop - (reopened.scroll.client - 38) / 2) <= 1);
    assert.ok(Math.abs(reopened.curCenter - reopened.scrollCenter) <= 1.5);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
