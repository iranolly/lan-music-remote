'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server/index');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

test('手机歌词：触摸浏览、跳转读回、失败、换曲与换源、试听只读', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-lyrics-test-'));
  const ne = { ok: true, known: true, transport: true, id: '123', title: '纸风车', position: 0, duration: 100, seekable: true, playing: true };
  const qq = {
    ok: true, web: true, known: true, running: true, loggedIn: true, transport: true, mid: '002cZQWJ4cEjkr',
    title: '空港', position: 0, duration: 100, seekable: true, playing: false
  };
  const seekCalls = [];
  let seekFails = false;
  let landsOnPreviousLine = false;
  const played = [];
  let releaseSlow;
  let readSlow;
  const slowStarted = new Promise(resolve => { readSlow = resolve; });
  const slow = new Promise(resolve => { releaseSlow = resolve; });
  const lrc = ['纸片穿过风', '灯影停在岸边', '窗沿落下一粒星', '白雾向南', '路牌转了身', '微光收进信封', '旧纸慢慢摊开']
    .map((text, i) => '[0' + Math.floor(i / 6) + ':' + ((i % 6) * 10 || '00') + '.250]' + text).join('\n');
  const app = createServer({
    root, port: 0, pairCode: '246810',
    // 开发机可用真实 WLAN IP 验证正常入口，CI 默认使用回环。
    host: process.env.LMR_LYRICS_TEST_HOST || '127.0.0.1',
    defaultStateTtlMs: 0, webStateTtlMs: 0, sourceWatch: false,
    platform: {
      chrome: true, neStatus: async () => ({ ...ne }),
      caps: async () => ({ chrome: true, ne: { webPlayer: true, seek: true, trackPlay: true }, qq: {} }),
      waitForSourceSilent: async () => ({ ok: true }),
      playTrack: async id => {
        played.push(id);
        return { ok: true };
      },
      seek: async (source, position, id) => {
        seekCalls.push({ source, position, id });
        if (seekFails) return { ok: false, error: '网易云音乐未确认进度已跳转' };
        ne.position = landsOnPreviousLine ? position - 2 : position;
        return { ...ne };
      }
    },
    qqWeb: {
      status: async () => ({ ...qq }),
      pauseIfPlaying: async () => ({ ok: true, wasPlaying: false }),
      caps: async () => ({ ready: true, capabilities: {}, playerMode: 'visible' }),
      seek: async (position, id) => {
        seekCalls.push({ source: 'qq', position, id });
        qq.position = position;
        return { ...qq, verified: true };
      }
    },
    fetchJson: async (url) => {
      const query = new URL(url).searchParams;
      if (query.get('type') === '1000') return { result: { playlists: [] } };
      if (query.get('type') === '1') {
        return { result: { songs: Array.from({ length: 15 }, (_, i) => ({ id: 200 + i, name: '点播测试 ' + i })) } };
      }
      const id = query.get('id');
      if (id === '124') {
        readSlow();
        await slow;
        return { code: 200, lrc: { lyric: '[00:05.75]旧请求里的风声' } };
      }
      if (id === '125') return { code: 200, lrc: { lyric: '窗前一盏小灯' } };
      if (id === '126') return { code: 200, nolyric: true };
      if (id === '127') throw new Error('timeout');
      if (!id) return { code: 0, retcode: 0, lyric: '[offset:-250]\n' + lrc.replace('纸片穿过风', '远处微光') };
      return { code: 200, lrc: { lyric: lrc } };
    }
  });
  let browser;
  t.after(async () => {
    releaseSlow();
    await browser?.close();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { host, port } = await app.start();
  const url = 'http://' + host + ':' + port + '/';
  t.diagnostic('控制页 ' + url + '，触屏 320×568');
  browser = await launchEdgeCdp(url, { touch: true });
  await browser.setViewport(320, 568, true);
  const js = browser.evalJs;
  const wait = browser.waitFor;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const touch = (type, touchPoints) => browser.send('Input.dispatchTouchEvent', { type, touchPoints });
  const tap = async id => {
    const point = await js('(() => { const r = $(' + JSON.stringify(id) + ').getBoundingClientRect();' +
      'return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    await touch('touchStart', [point]);
    await touch('touchEnd', []);
  };
  const tapSelected = async () => {
    const point = await js("(() => { const r = document.querySelector('.lyrics-line.is-selected').getBoundingClientRect();" +
      "return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    await touch('touchStart', [point]);
    await touch('touchEnd', []);
  };
  await wait("!$('pair').hidden");
  await js("$('code').value = '246810'; $('pairBtn').click()");
  await wait("$('pair').hidden && !$('lyricsHandle').hidden");
  await tap('lyricsHandle');
  await wait("$('lyricsScroll').children.length === 7 && !$('playerDock').classList.contains('snapping')");
  // 歌词提前 0.6 秒切换：第一句时间是 0.25 秒，进度为 0 时已经亮起。
  assert.equal(await js("document.querySelector('.lyrics-line[aria-current]')?.textContent || ''"), '纸片穿过风');
  ne.position = 0.25;
  await js('tick(true)');
  await wait("document.querySelector('.lyrics-line[aria-current]')?.textContent === '纸片穿过风'");

  const { x, y } = await js("(() => { const r = $('lyricsScroll').getBoundingClientRect(); return { x: r.x + 38, y: r.bottom - 16 }; })()");
  await touch('touchStart', [{ x, y }]);
  for (const dy of [14, 29, 45, 62, 78, 94]) await touch('touchMove', [{ x, y: y - dy }]);
  await touch('touchEnd', []);
  await wait("!$('lyricsJump').hidden && document.querySelector('.lyrics-line.is-selected') !== $('lyricsScroll').firstChild");
  assert.equal(await js("!$('lyricsFollow') && !$('lyricsHandle').hidden && getComputedStyle($('lyricsHandle')).visibility === 'visible' && $('lyricsHandle').getAttribute('aria-expanded') === 'true'"), true);
  assert.equal(seekCalls.length, 0);
  assert.equal(await js("document.documentElement.scrollWidth === innerWidth && $('toggle').getBoundingClientRect().bottom <= innerHeight"), true);
  const index = await js("Number($('lyricsJump').dataset.index)");
  assert.equal(await js("document.querySelector('.lyrics-line.is-selected').getAttribute('aria-label').includes('跳到') && $('lyricsJump').getBoundingClientRect().height >= 44"), true);
  await tapSelected();
  await wait("$('lyricsStatus').textContent.startsWith('已跳到') && $('lyricsJump').hidden");
  assert.deepEqual(seekCalls, [{ source: 'ne', position: index * 10 + 0.25, id: '123' }]);
  assert.equal(ne.playing, true);
  t.diagnostic('网易云滑动请求数 0，点击后读回 ' + ne.position + ' 秒，保持播放');

  await js("$('lyricsScroll').dispatchEvent(new WheelEvent('wheel'))");
  await wait("!$('lyricsJump').hidden && Number($('lyricsJump').dataset.index) === lyricCurrent");
  await tapSelected();
  await wait("$('lyricsStatus').textContent === '已在这句' && $('lyricsJump').hidden");
  assert.equal(seekCalls.length, 1);

  ne.playing = false;
  seekFails = true;
  await js("tick(true).then(() => $('lyricsScroll').focus())");
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp' });
  await wait("!$('lyricsJump').hidden");
  await js("document.querySelector('.lyrics-line.is-selected').focus()");
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await wait("$('lyricsStatus').textContent === '网易云音乐未确认进度已跳转'");
  assert.equal(ne.position, index * 10 + 0.25);
  assert.equal(ne.playing, false);
  seekFails = false;
  landsOnPreviousLine = true;
  await tapSelected();
  await wait("$('lyricsStatus').textContent === '未确认跳到这句，请重试'");
  assert.equal(await js("!$('lyricsFollow') && !$('lyricsJump').hidden && document.querySelector('.lyrics-line.is-selected')?.getAttribute('aria-disabled') === 'false'"), true);
  landsOnPreviousLine = false;
  // 没有跳转也没有继续滑动：几秒后自动回到正在唱的那句。
  await wait("$('lyricsJump').hidden && !document.querySelector('.lyrics-line.is-selected')");
  assert.equal(await js("!$('lyricsHandle').hidden && getComputedStyle($('lyricsHandle')).visibility === 'visible' && $('lyricsHandle').getAttribute('aria-expanded') === 'true'"), true);

  ne.id = '124';
  await js('tick(true)');
  await slowStarted;
  assert.equal(await js("$('lyricsScroll').children.length"), 0);
  Object.assign(qq, { playing: true, seekable: false, notice: 'preview-only' });
  await js('tick(true)');
  await wait("document.querySelector('.lyrics-line[aria-current]')?.textContent === '远处微光'");
  releaseSlow();
  await js('tick(true)');
  assert.equal(await js("$('lyricsScroll').textContent.includes('旧请求里的风声')"), false);
  assert.equal(await js("$('lyricsStatus').textContent"), '试听片段不可跳转');
  await js("$('lyricsScroll').focus()");
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
  await wait("Boolean(document.querySelector('.lyrics-line.is-selected'))");
  assert.equal(await js("$('lyricsJump').hidden && $('seek').disabled && !document.querySelector('.lyrics-line.is-selected').classList.contains('is-jumpable') && !document.querySelector('.lyrics-line.is-selected').hasAttribute('role')"), true);
  assert.equal(seekCalls.length, 3);
  await tapSelected();
  await sleep(80);
  assert.equal(seekCalls.length, 3, '试听片段点击选中的歌词也不应发起跳转');
  const rejected = await js("api('/api/seek',{ method:'POST', body:JSON.stringify({platform:'ne',trackId:'124',position:12}) })");
  assert.equal(rejected.code, 'track-changed');
  Object.assign(qq, { playing: false, seekable: true, notice: null });
  await js('tick(true)');
  await wait("!$('lyricsJump').hidden");
  await tapSelected();
  await wait("$('lyricsStatus').textContent.startsWith('已跳到') && $('lyricsJump').hidden");
  assert.deepEqual(seekCalls.at(-1), { source: 'qq', position: 10, id: qq.mid });
  assert.equal(qq.playing, false);
  t.diagnostic('QQ 试听时没有跳转，恢复可拖状态后读回 ' + qq.position + ' 秒，保持暂停');
  ne.playing = true;
  for (const [id, message] of [['125', '歌词没有时间标记'], ['126', '这首歌没有歌词'], ['127', '歌词暂时取不到']]) {
    ne.id = id;
    await js('tick(true)');
    await wait("$('lyricsStatus').textContent === " + JSON.stringify(message));
    assert.equal(await js("$('lyricsJump').hidden"), true);
  }
  assert.equal(seekCalls.length, 4);

  ne.id = '123';
  await js("tick(true).then(() => { $('q').value = '点播测试'; return search(); })");
  await wait("$('lyricsScroll').children.length === 7 && document.querySelectorAll('[data-song-id]').length === 15");
  const lastTrackArea = "(() => {" +
    "window.scrollTo(0, document.body.scrollHeight);" +
    "const row = document.querySelector('[data-song-id=\"214\"]'); const dock = $('playerDock').getBoundingClientRect();" +
    "if (row.getBoundingClientRect().top < 0) window.scrollBy(0, row.getBoundingClientRect().bottom - dock.top + 6);" +
    "const r = row.getBoundingClientRect(); const x = r.x + r.width / 2; const y = r.y + r.height / 2;" +
    "return { x, y, hit: row.contains(document.elementFromPoint(x, y)), gap: dock.top - r.bottom };" +
    "})()";
  for (const [width, height] of [[320, 568], [390, 844], [568, 320]]) {
    await browser.setViewport(width, height, true);
    await wait("Math.abs(parseFloat(getComputedStyle($('browseCol')).paddingBottom) - $('playerDock').offsetHeight - 32) <= 1");
    const { x, y, hit, gap } = await js(lastTrackArea);
    assert.ok(hit && gap > 0, width + '×' + height + ' 最后一行被遮挡');
    await touch('touchStart', [{ x, y }]);
    await touch('touchEnd', []);
    await wait("!playRequestBusy && $('toast').textContent === '已在电脑开始播放'");
    assert.equal(played.at(-1), '214');
    assert.equal(await js("['prev','toggle','next','seek'].every(id => { const r = $(id).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })"), true);
    t.diagnostic(width + '×' + height + ' 歌词展开，末行与坞间距 ' + gap + ' px，触摸点播 ' + played.at(-1));
  }
  assert.equal(played.length, 3);
  // 浏览歌词时横条仍可直接收起播放卡。
  await js("$('lyricsScroll').dispatchEvent(new WheelEvent('wheel'))");
  await wait("!$('lyricsJump').hidden");
  await tap('lyricsHandle');
  await wait("$('lyricsPanel').hidden && parseFloat(getComputedStyle($('browseCol')).paddingBottom) === 208");
  assert.equal((await js(lastTrackArea)).hit, true);
  assert.deepEqual(browser.pageErrors, []);
});
