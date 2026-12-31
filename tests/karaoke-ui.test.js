'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function karaokeCaps() {
  return {
    ok: true, chrome: true, os: 'win32', karaoke: true,
    ne: {
      webPlayer: true, loggedIn: true, transport: true, status: true, timeline: true, seek: true, mode: true,
      queue: true, volume: true, favorite: true, accountPlaylists: true, playlistPlay: true, playlistOpen: true
    },
    qq: {
      webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true, mode: true,
      trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true, volume: true,
      favorite: true, loggedIn: null
    },
    reopen: { supported: false, sources: [] }
  };
}

async function pairAndWait(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => { document.getElementById('code').value = '${PAIR_CODE}'; document.getElementById('pairBtn').click(); })()`);
  await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
}

function readToggleExpr() {
  return `(() => {
    const dock = document.getElementById('playerDock');
    const btn = document.getElementById('karaokeToggle');
    const song = document.getElementById('song');
    const sub = document.querySelector('.dock-sub');
    const artist = document.getElementById('artist');
    const br = btn.getBoundingClientRect();
    const sr = song.getBoundingClientRect();
    const subR = sub.getBoundingClientRect();
    const ar = artist.getBoundingClientRect();
    const dr = dock.getBoundingClientRect();
    const cs = getComputedStyle(btn);
    const icons = [...btn.querySelectorAll('.karaoke-icon')].map(el => ({
      name: el.classList.contains('karaoke-icon-original') ? 'original' : 'accompaniment',
      opacity: Number(getComputedStyle(el).opacity),
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height
    }));
    return {
      hidden: btn.hidden,
      checked: btn.getAttribute('aria-checked'),
      ariaHidden: btn.getAttribute('aria-hidden'),
      ariaLabel: btn.getAttribute('aria-label'),
      title: btn.title,
      disabled: btn.disabled,
      tabIndex: btn.tabIndex,
      busy: btn.classList.contains('is-busy'),
      dockOpen: dock.classList.contains('lyrics-open'),
      dockHeight: dr.height,
      btn: { left: br.left, right: br.right, top: br.top, bottom: br.bottom, width: br.width, height: br.height, cx: br.left + br.width / 2, cy: br.top + br.height / 2 },
      song: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, width: sr.width, height: sr.height, cy: sr.top + sr.height / 2 },
      sub: { left: subR.left, right: subR.right, top: subR.top, bottom: subR.bottom, cy: subR.top + subR.height / 2 },
      artist: { right: ar.right, top: ar.top, bottom: ar.bottom, cy: ar.top + ar.height / 2 },
      visibility: cs.visibility,
      opacity: Number(cs.opacity),
      display: cs.display,
      transitionProperty: cs.transitionProperty,
      color: cs.color,
      background: cs.backgroundColor,
      icons,
      visibleIcons: icons.filter(icon => icon.opacity >= 0.99).map(icon => icon.name),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      controlsInView: ['prev', 'toggle', 'next', 'seek'].every(id => {
        const r = document.getElementById(id).getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight;
      })
    };
  })()`;
}

test('伴唱切换：只在歌词展开时出现，点按真实接口并读回，收起隐藏，切源状态独立，失败回退', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(karaokeCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await pairAndWait(browser);
    await browser.setViewport(390, 844, true);
    await sleep(180);

    const closed = await browser.evalJs(readToggleExpr());
    assert.equal(closed.hidden, false, '支持伴唱的版本应保留切换控件，用于展开/收起动画');
    assert.equal(closed.dockOpen, false);
    assert.equal(closed.visibility, 'hidden', '歌词收起时切换控件不可见');
    assert.ok(closed.btn.width <= 0.5, `收起时切换控件不占宽度：${closed.btn.width}`);
    assert.equal(closed.ariaHidden, 'true');
    assert.equal(closed.tabIndex, -1);
    assert.equal(closed.transitionProperty.includes('width'), true, '切换控件应有宽度过渡');
    const closedRightGap = await browser.evalJs("document.getElementById('playerDock').getBoundingClientRect().right - document.getElementById('artist').getBoundingClientRect().right");
    assert.ok(closedRightGap >= 12 && closedRightGap <= 20, `收起时作者仍应靠右：${closedRightGap}`);
    assert.equal(closed.icons.length, 2, '图标按钮包含原唱/伴唱两个状态图标');

    // 展开歌词，切换控件在歌名与作者之间滑出。
    await browser.evalJs("document.getElementById('lyricsHandle').click()");
    await browser.waitFor("document.getElementById('lyricsScroll').children.length === 16 && document.getElementById('playerDock').classList.contains('lyrics-open') && !document.getElementById('playerDock').classList.contains('snapping')");
    await sleep(380);
    const open = await browser.evalJs(readToggleExpr());
    assert.equal(open.visibility, 'visible');
    assert.ok(open.opacity >= 0.99);
    assert.ok(Math.abs(open.btn.width - 28) <= 1, `手机展开后切换控件宽度应到位：${open.btn.width}`);
    assert.ok(Math.abs(open.btn.height - 28) <= 1, `手机展开后切换控件高度应到位：${open.btn.height}`);
    assert.deepEqual(open.visibleIcons, ['original'], '原唱状态只显示麦克风图标');
    assert.ok(open.song.height <= 20, `普通歌名在图标按钮旁不应换行：${open.song.height}`);
    assert.equal(open.checked, 'false');
    assert.equal(open.disabled, false);
    assert.equal(open.ariaHidden, 'false');
    assert.equal(open.tabIndex, 0);
    assert.equal(open.title, '切换到伴唱');
    assert.equal(open.ariaLabel, '伴唱模式');
    assert.ok(open.btn.left >= open.song.right + 6, `切换控件应在歌名右侧并留出间距：${JSON.stringify({ song: open.song, btn: open.btn })}`);
    assert.ok(open.sub.left >= open.btn.right + 6, `作者区应在切换控件右侧并留出间距：${JSON.stringify({ btn: open.btn, sub: open.sub })}`);
    assert.ok(Math.abs(open.btn.cy - open.song.cy) <= 1.5, '切换控件与歌名垂直居中');
    assert.ok(Math.abs(open.btn.cy - open.sub.cy) <= 1.5, '切换控件与作者行垂直居中');
    assert.ok(open.btn.top >= 0 && open.btn.bottom <= 844);
    assert.equal(open.overflowX, 0);
    assert.equal(open.controlsInView, true);
    const toggleHit = await browser.evalJs(`(() => {
      const btn = document.getElementById('karaokeToggle');
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const pts = [[cx, cy], [cx, r.top + 3], [cx, r.bottom - 3], [r.left + 5, cy], [r.right - 5, cy]];
      return pts.map(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest('#karaokeToggle')));
    })()`);
    assert.deepEqual(toggleHit, [true, true, true, true, true], '歌词展开后拖动条触发区域不应盖住伴唱按钮');

    // 点按切换：请求在途时立即给出目标状态和忙碌态，不等轮询。
    fx.setKaraokeHandler(async () => ({ delayMs: 200 }));
    await browser.evalJs("document.getElementById('karaokeToggle').click()");
    await sleep(60);
    const pending = await browser.evalJs(readToggleExpr());
    assert.equal(pending.checked, 'true', '点按后应立即显示目标状态');
    assert.equal(pending.disabled, true, '请求在途时应禁用重复点按');
    assert.equal(pending.busy, true);
    assert.equal(pending.title, '切换到原唱');

    await browser.waitFor("!document.getElementById('karaokeToggle').classList.contains('is-busy') && !document.getElementById('karaokeToggle').disabled");
    const on = await browser.evalJs(readToggleExpr());
    assert.equal(on.checked, 'true');
    assert.equal(on.title, '切换到原唱');
    assert.equal(on.disabled, false);
    assert.equal(fx.model.karaoke.ne.on, true);
    const firstCalls = fx.calls.filter(c => c.path === '/api/karaoke');
    assert.equal(firstCalls.length, 1);
    assert.deepEqual(firstCalls[0].body, { platform: 'ne', on: true });
    assert.equal(on.color, 'rgb(30, 215, 96)', '伴唱态图标应以强调色显示');
    assert.deepEqual(on.visibleIcons, ['accompaniment'], '伴唱状态只显示音符图标');
    const onOriginal = on.icons.find(icon => icon.name === 'original');
    const onAccompaniment = on.icons.find(icon => icon.name === 'accompaniment');
    assert.equal(onOriginal.opacity, 0);
    assert.equal(onAccompaniment.opacity, 1);

    // 轮询到服务端真实状态后保持开启，不闪回原唱。
    await sleep(750);
    const afterPoll = await browser.evalJs(readToggleExpr());
    assert.equal(afterPoll.checked, 'true');
    assert.equal(fx.calls.filter(c => c.path === '/api/karaoke').length, 1);

    // 切到 QQ 歌曲：切换控件保持可见，但显示 QQ 自己的原唱状态，不串用网易云。
    fx.applyTrack('qq', { mid: '002cZQWJ4cEjkr', name: '夜航（模拟曲目）', artist: '虚构电台', dur: 200 });
    await browser.waitFor("document.getElementById('song').textContent === '夜航（模拟曲目）' && document.getElementById('karaokeToggle').getAttribute('aria-checked') === 'false'");
    const qqOff = await browser.evalJs(readToggleExpr());
    assert.equal(qqOff.dockOpen, true, '切换歌曲不应自动收起歌词');
    assert.equal(qqOff.visibility, 'visible');
    assert.equal(qqOff.disabled, false);
    assert.equal(fx.model.karaoke.ne.on, true, '网易云伴唱状态不受换源影响');

    await browser.evalJs("document.getElementById('karaokeToggle').click()");
    await browser.waitFor("!document.getElementById('karaokeToggle').classList.contains('is-busy') && !document.getElementById('karaokeToggle').disabled && document.getElementById('karaokeToggle').getAttribute('aria-checked') === 'true'");
    const qqCalls = fx.calls.filter(c => c.path === '/api/karaoke');
    assert.equal(qqCalls.length, 2);
    assert.deepEqual(qqCalls[1].body, { platform: 'qq', on: true });
    assert.equal(fx.model.karaoke.qq.on, true);
    assert.equal(fx.model.karaoke.ne.on, true);

    // 关闭失败：如实提示并回到服务端真实状态（仍是伴唱），不能假装恢复原唱。
    fx.setKaraokeHandler(async () => ({ delayMs: 60, fail: true, message: '恢复原唱失败，请重试' }));
    await browser.evalJs("document.getElementById('karaokeToggle').click()");
    await sleep(25);
    const pendingOff = await browser.evalJs(readToggleExpr());
    assert.equal(pendingOff.checked, 'false', '点按关闭时先显示乐观状态');
    await browser.waitFor("document.getElementById('toast').textContent === '恢复原唱失败，请重试' && !document.getElementById('karaokeToggle').disabled");
    const failedOff = await browser.evalJs(readToggleExpr());
    assert.equal(failedOff.checked, 'true', '关闭失败应回到真实开启状态');
    assert.equal(failedOff.busy, false);
    assert.equal(fx.model.karaoke.qq.on, true);
    assert.equal(fx.calls.filter(c => c.path === '/api/karaoke').length, 3);

    // 收起歌词：控件宽度和透明度平滑收起，结束后不可见、不可聚焦。
    fx.setKaraokeHandler(null);
    const collapseSamples = await browser.evalJs(`(async () => {
      document.getElementById('lyricsHandle').click();
      const out = [];
      const start = performance.now();
      while (performance.now() - start < 1600) {
        const dock = document.getElementById('playerDock');
        const btn = document.getElementById('karaokeToggle');
        const cs = getComputedStyle(btn);
        out.push({
          t: Math.round(performance.now() - start),
          open: dock.classList.contains('lyrics-open'),
          snapping: dock.classList.contains('snapping'),
          w: Number(btn.getBoundingClientRect().width.toFixed(1)),
          opacity: Number(Number(cs.opacity).toFixed(2)),
          visibility: cs.visibility
        });
        await new Promise(r => setTimeout(r, 25));
        const last = out[out.length - 1];
        if (!last.open && !last.snapping && last.w === 0 && last.visibility === 'hidden') break;
      }
      return out;
    })()`);
    const collapsing = collapseSamples.filter(s => !s.open && s.w > 0.5 && s.w < 27.5);
    assert.ok(collapsing.length >= 2, `收起时应能看到宽度过渡中的采样：${JSON.stringify(collapseSamples)}`);
    const finalClosed = await browser.evalJs(readToggleExpr());
    assert.equal(finalClosed.dockOpen, false);
    assert.equal(finalClosed.visibility, 'hidden');
    assert.ok(finalClosed.btn.width <= 0.5);
    assert.equal(finalClosed.ariaHidden, 'true');
    assert.equal(finalClosed.tabIndex, -1);
    assert.ok(Math.abs(finalClosed.dockHeight - 176) <= 1, `收起后播放卡高度应回到 176：${finalClosed.dockHeight}`);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});

test('伴唱切换：桌面宽屏与窄屏附近布局不挤压，展开/收起有可观察的过渡', { timeout: 60000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  fx.setCaps(karaokeCaps);
  let browser = null;
  try {
    browser = await launchEdgeCdp(fx.url, { touch: false });
    await pairAndWait(browser);

    // 桌面宽屏：歌词默认展开，控件出现在歌名和作者之间且完整显示。
    await browser.setViewport(1280, 900, false);
    await browser.waitFor("document.getElementById('lyricsScroll').children.length === 16 && document.getElementById('lyricsHandle').getAttribute('aria-expanded') === 'true' && document.getElementById('playerDock').classList.contains('lyrics-open')");
    await sleep(400);
    const wide = await browser.evalJs(readToggleExpr());
    assert.equal(wide.visibility, 'visible');
    assert.ok(Math.abs(wide.btn.width - 28) <= 1, `宽屏展开后切换控件宽度：${wide.btn.width}`);
    assert.deepEqual(wide.visibleIcons, ['original']);
    assert.ok(wide.song.width > wide.btn.width * 4, `桌面歌名列应获得主要宽度：${JSON.stringify({ song: wide.song.width, btn: wide.btn.width })}`);
    assert.ok(wide.song.height <= 26, `桌面普通歌名在图标按钮旁不应换行：${wide.song.height}`);
    assert.ok(wide.btn.left >= wide.song.right + 6);
    assert.ok(wide.sub.left >= wide.btn.right + 6);
    assert.ok(Math.abs(wide.btn.cy - wide.song.cy) <= 1.5);
    assert.ok(Math.abs(wide.btn.cy - wide.sub.cy) <= 1.5);
    assert.ok(wide.artist.right <= 1280 - 16);
    assert.equal(wide.overflowX, 0);
    assert.equal(wide.disabled, false);

    // 收起/再展开：采样到中间宽度，说明不是瞬间跳变。
    const samples = await browser.evalJs(`(async () => {
      const btn = () => document.getElementById('karaokeToggle');
      const dock = () => document.getElementById('playerDock');
      const read = () => ({ open: dock().classList.contains('lyrics-open'), snapping: dock().classList.contains('snapping'), w: Number(btn().getBoundingClientRect().width.toFixed(1)), vis: getComputedStyle(btn()).visibility });
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const out = [];
      document.getElementById('lyricsHandle').click();
      let t0 = performance.now();
      while (performance.now() - t0 < 1600) {
        out.push({ phase: 'close', ...read() });
        await wait(25);
        const last = out[out.length - 1];
        if (!last.open && !last.snapping && last.w === 0 && last.vis === 'hidden') break;
      }
      document.getElementById('lyricsHandle').click();
      t0 = performance.now();
      while (performance.now() - t0 < 1600) {
        out.push({ phase: 'open', ...read() });
        await wait(25);
        const last = out[out.length - 1];
        if (last.open && !last.snapping && last.w >= 27.5) break;
      }
      return out;
    })()`);
    const closeMid = samples.filter(s => s.phase === 'close' && !s.open && s.w > 0.5 && s.w < 27.5);
    const openMid = samples.filter(s => s.phase === 'open' && s.open && s.w > 0.5 && s.w < 27.5);
    assert.ok(closeMid.length >= 2, `收起时应有宽度过渡采样：${JSON.stringify(samples.filter(s => s.phase === 'close'))}`);
    assert.ok(openMid.length >= 1, `展开时应有宽度过渡采样：${JSON.stringify(samples.filter(s => s.phase === 'open'))}`);

    // 横屏矮视口：控件和歌词都在屏内。
    await browser.setViewport(568, 320, true);
    await browser.waitFor("document.getElementById('playerDock').classList.contains('lyrics-open')");
    await sleep(380);
    const landscape = await browser.evalJs(readToggleExpr());
    assert.equal(landscape.visibility, 'visible');
    assert.ok(Math.abs(landscape.btn.width - 26) <= 1, `横屏控件宽度：${landscape.btn.width}`);
    assert.ok(landscape.btn.top >= 0 && landscape.btn.bottom <= 320, '横屏控件应在视口内');
    assert.ok(landscape.dockHeight <= 270, `横屏歌词卡不应顶出屏幕：${landscape.dockHeight}`);
    assert.equal(landscape.controlsInView, true);
    assert.equal(landscape.overflowX, 0);

    // 320px 窄屏 + 超长歌名/作者：三列都放得下，不溢出、不遮住控件。
    fx.applyTrack('qq', {
      mid: '002cZQWJ4cE0001',
      name: '沿着海岸线走到信号消失的地方（QQ 歌单特别加长版，附完整前奏与尾声）',
      artist: '虚构组合与远方的朋友们',
      dur: 240
    });
    await browser.setViewport(320, 700, true);
    await browser.waitFor("document.getElementById('song').textContent.startsWith('沿着海岸线') && document.getElementById('karaokeToggle').getAttribute('aria-checked') === 'false'");
    await browser.evalJs("document.getElementById('karaokeToggle').click()");
    await browser.waitFor("!document.getElementById('karaokeToggle').disabled && document.getElementById('karaokeToggle').getAttribute('aria-checked') === 'true' && !document.getElementById('karaokeToggle').classList.contains('is-busy')");
    await browser.waitFor("!document.getElementById('playerDock').classList.contains('snapping')");
    await sleep(380);
    const narrow = await browser.evalJs(readToggleExpr());
    assert.equal(narrow.dockOpen, true, '窄屏应保持歌词展开');
    assert.equal(narrow.visibility, 'visible');
    assert.ok(Math.abs(narrow.btn.width - 26) <= 1, `320px 下控件宽度：${narrow.btn.width}`);
    assert.ok(narrow.btn.left >= narrow.song.right + 5, `长歌名不能压到控件：${JSON.stringify({ song: narrow.song, btn: narrow.btn })}`);
    assert.ok(narrow.sub.left >= narrow.btn.right + 5, `长作者不能压到控件：${JSON.stringify({ btn: narrow.btn, sub: narrow.sub })}`);
    assert.ok(narrow.sub.right <= 320 && narrow.btn.top >= 0 && narrow.btn.bottom <= 700);
    assert.equal(narrow.controlsInView, true);
    assert.equal(narrow.overflowX, 0);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
