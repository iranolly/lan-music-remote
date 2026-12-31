'use strict';

// 整张歌单队列（QQ 不再只取 200 首）与长播放列表按需渲染回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { buildQQPlayerQueue } = require('../server/platform/qq-web-queue');
const vm = require('node:vm');
const { pageFetchTrackInfo, pageQueue, pageSelectQueue, pageExpandStoredQueue } = require('../server/platform/qq-web');
const { pageOperation } = require('../server/platform/netease-web');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function rawSong(index) {
  const mid = 'MID' + String(index).padStart(11, '0');
  return {
    id: index + 1,
    mid,
    name: '整单歌曲 ' + (index + 1),
    title: '整单歌曲 ' + (index + 1),
    singer: [{ name: '歌手 ' + (index % 9) }],
    album: { name: '专辑 ' + (index % 5) },
    interval: 120 + (index % 100),
    type: 0,
    action: { switch: 403 },
    pay: { payplay: 0 }
  };
}

test('QQ 整单队列：1400 首歌单默认全部写入队列，不再截成 200 首', () => {
  const rawSongs = Array.from({ length: 1400 }, (_, i) => rawSong(i));
  const targetMid = rawSongs[900].mid;
  const built = buildQQPlayerQueue(rawSongs, targetMid);
  assert.ok(built);
  assert.equal(built.queue.length, 1400);
  assert.equal(built.offset, 0);
  assert.equal(built.total, 1400);
  assert.equal(built.index, 900);
  assert.equal(built.queue[0].mid, rawSongs[0].mid);
  assert.equal(built.queue[899].mid, rawSongs[899].mid);
  assert.equal(built.queue[900].mid, targetMid);
  assert.equal(built.queue[1399].mid, rawSongs[1399].mid);

  // 显式 maxSongs 仍可用于需要局部窗口的调用方。
  const capped = buildQQPlayerQueue(rawSongs, targetMid, { maxSongs: 200 });
  assert.equal(capped.queue.length, 200);
  assert.equal(capped.index, 100);
  assert.equal(capped.offset, 800);
  assert.equal(capped.queue[100].mid, targetMid);
});

test('QQ 曲目权限刷新：1400 首按 100 首分批并发查询，结果顺序完整', async () => {
  const mids = Array.from({ length: 1400 }, (_, i) => 'MID' + String(i).padStart(11, '0'));
  const types = mids.map((_, i) => i % 3);
  const requests = [];
  let active = 0;
  let maxActive = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const data = JSON.parse(decodeURIComponent(new URL(url).searchParams.get('data')));
    const params = data.req_1.param;
    requests.push({ count: params.mids.length, types: params.types.slice() });
    await sleep(5);
    active -= 1;
    return {
      ok: true,
      json: async () => ({
        code: 0,
        req_1: {
          code: 0,
          data: {
            tracks: params.mids.map((mid, i) => ({ mid, type: params.types[i] }))
          }
        }
      })
    };
  };
  try {
    const result = await pageFetchTrackInfo(mids, types);
    assert.equal(result.ok, true);
    assert.equal(result.tracks.length, 1400);
    assert.deepEqual(result.tracks.map(t => t.mid), mids);
    assert.equal(requests.length, 14);
    assert.ok(requests.every(r => r.count <= 100));
    assert.ok(maxActive <= 4 && maxActive > 1, `应有限并发而不是串行或无限并发：${maxActive}`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('QQ 队列读取：优先读当前队列存储并完整返回超过 500 首的队列', () => {
  const songs = Array.from({ length: 750 }, (_, i) => ({
    mid: 'MID' + String(i).padStart(11, '0'),
    name: '队列歌曲 ' + (i + 1),
    singer: [{ name: '歌手' }],
    interval: 180,
    disabled: false
  }));
  const saved = {
    localStorage: global.localStorage,
    document: global.document,
    location: global.location
  };
  Object.defineProperty(global, 'localStorage', {
    configurable: true,
    writable: true,
    value: { getItem: (key) => (key === 'playSongData' ? JSON.stringify({ value: { songList: songs, index: 600 }, expire: 0 }) : null) }
  });
  Object.defineProperty(global, 'document', {
    configurable: true,
    writable: true,
    value: { querySelectorAll: () => [] }
  });
  Object.defineProperty(global, 'location', {
    configurable: true,
    writable: true,
    value: { href: 'https://y.qq.com/n/ryqq_v2/player' }
  });
  try {
    const queue = pageQueue();
    assert.equal(queue.ok, true);
    assert.equal(queue.items.length, 750);
    assert.equal(queue.pageIndex, 600);
    assert.equal(queue.count, 750);
    assert.equal(queue.items[0].mid, songs[0].mid);
    assert.equal(queue.items[749].name, '队列歌曲 750');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete global[key];
      else Object.defineProperty(global, key, { configurable: true, writable: true, value });
    }
  }
});

test('网易云队列读取：不再只返回前 1000 首', () => {
  const rows = Array.from({ length: 1205 }, (_, i) => ({
    dataset: { id: String(100000 + i) },
    classList: { contains: () => false },
    querySelector(sel) {
      if (sel === '.col-2') return { textContent: '网易云歌曲 ' + (i + 1) };
      if (sel === '.col-4') return { textContent: '网易云歌手' };
      if (sel === '.col-5') return { textContent: '03:20' };
      return null;
    }
  }));
  const bar = { querySelector: () => null, querySelectorAll: () => [] };
  const keys = ['location', 'window', 'document', 'navigator', 'HTMLMediaElement'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(global, key)]));
  const setGlobal = (key, value) => Object.defineProperty(global, key, { configurable: true, writable: true, value });
  setGlobal('location', { origin: 'https://music.163.com' });
  setGlobal('window', { __lmrAutoplay: { blocked: 0, attempted: 0 } });
  setGlobal('navigator', { userActivation: { hasBeenActive: false } });
  setGlobal('HTMLMediaElement', { prototype: { play() {} } });
  setGlobal('document', {
    querySelector(sel) { return sel === '.m-playbar' ? bar : null; },
    querySelectorAll(sel) {
      if (sel === '#g_playlist li[data-action="play"][data-id]') return rows;
      return [];
    },
    getElementById(id) { return id === 'g_playlist' ? {} : null; },
    hasFocus: () => false
  });
  try {
    const queue = pageOperation('queue');
    assert.ok(queue);
    assert.equal(queue.total, 1205);
    assert.equal(queue.list.length, 1205);
    assert.equal(queue.list[0].name, '网易云歌曲 1');
    assert.equal(queue.list[0].duration, 200);
    assert.equal(queue.list[1204].id, String(100000 + 1204));
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(global, key, descriptor);
      else delete global[key];
    }
  }
});


test('QQ 超长歌单：约 5000 首队列瘦身后仍可写入 localStorage 容量上限', () => {
  const bulkyRaw = (index) => ({
    ...rawSong(index),
    action: { switch: 16889603, icons: '8535932' },
    pay: { payalbum: 0, paydownload: 1, payplay: 0, timefree: 0, payinfo: 0, paytrackprice: 0 },
    file: { media_mid: 'MID' + String(index).padStart(11, '0'), size_try: 0, try_begin: 0, try_end: 0, size_24aac: 0, size_48aac: 0, size_96aac: 0, size_192aac: 0 },
    vs: Array.from({ length: 40 }, (_, j) => j % 4 ? '' : 'v' + String(index) + '_' + String(j)),
    volume: { gain: -7.619, peak: 0.991, lra: 3.335 },
    mv: { id: 2483251, vid: '000B9rIz11TnsC', vt: 0 },
    title_hilight: '整单歌曲 ' + (index + 1)
  });
  const rawSongs = Array.from({ length: 4989 }, (_, i) => bulkyRaw(i));
  const targetMid = rawSongs[2500].mid;
  const built = buildQQPlayerQueue(rawSongs, targetMid);
  assert.ok(built);
  assert.equal(built.queue.length, 4989);
  const text = JSON.stringify(built.queue);
  assert.ok(text.length < 3_000_000, `5000 首队列应控制在 localStorage 容量内：${text.length}`);
  assert.equal(built.queue[2500].mid, targetMid);
  assert.equal(built.queue[2500].action.play, 1);
  assert.equal(built.queue[2500].file, undefined, '普通歌曲不携带大块 file 字段');
  assert.equal(built.queue[2500].vs, undefined, '普通歌曲不携带 vs 字段');
});

test('QQ 官网歌单页点击播放全部后的截断队列：补齐全曲目且不重播当前曲', () => {
  const full = Array.from({ length: 1482 }, (_, i) => ({
    mid: 'MID' + String(i).padStart(11, '0'),
    name: '歌曲 ' + (i + 1),
    title: '歌曲 ' + (i + 1)
  }));
  const partial = full.slice(0, 10);
  const targetMid = partial[0].mid;
  let stored = JSON.stringify({ value: { songList: partial, index: 0, isAdd: false, isPlay: true, time: 1 }, expire: 0 });
  let recentPlaylist = '';
  const sessionStore = new Map([['__lmrQQPendingPlaylist', '1009364917']]);
  const storage = {
    getItem(key) {
      if (key === 'playSongData') return stored;
      if (key === '__lmrQQRecentPlaylist') return recentPlaylist || null;
      return null;
    },
    setItem(key, value) {
      if (key === 'playSongData') stored = String(value);
      else if (key === '__lmrQQRecentPlaylist') recentPlaylist = String(value);
    }
  };
  const frame = { id: 'lmr-qq-queue-sync-frame', style: {}, tabIndex: -1, setAttribute() {}, contentWindow: { localStorage: storage }, remove() {} };
  const context = {
    location: { href: 'https://y.qq.com/n/ryqq_v2/player' },
    localStorage: storage,
    sessionStorage: {
      getItem(key) { return sessionStore.has(key) ? sessionStore.get(key) : null; },
      removeItem(key) { sessionStore.delete(key); }
    },
    document: {
      getElementById() { return null; },
      createElement() { return frame; },
      body: { appendChild() {} },
      documentElement: { appendChild() {} }
    },
    JSON,
    Array,
    Date,
    String,
    Number
  };
  const result = vm.runInNewContext(`(${pageExpandStoredQueue.toString()})(${JSON.stringify(full)}, ${JSON.stringify(targetMid)}, '1009364917')`, context);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.method, 'playlist-expand');
  assert.equal(result.queueLength, full.length);
  const saved = JSON.parse(stored);
  assert.equal(saved.value.songList.length, 1482);
  assert.equal(saved.value.index, 0, '当前曲目位置保持不变');
  assert.equal(saved.value.isPlay, false, '补齐队列不应触发重新播放');
  assert.equal(sessionStore.has('__lmrQQPendingPlaylist'), false, '补齐成功后清除待处理歌单标记');
  assert.equal(recentPlaylist, '1009364917', '补齐成功后记住最近歌单供后续恢复使用');
});

test('QQ 队列存储：1400 首队列写入 localStorage 后可完整读回（本地模拟页）', async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html><body><div class="player__ft"><a class="btn_big_play">播放</a></div></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/n/ryqq_v2/player`;
  let browser = null;
  try {
    const rawSongs = Array.from({ length: 1400 }, (_, i) => rawSong(i));
    const targetMid = rawSongs[900].mid;
    const built = buildQQPlayerQueue(rawSongs, targetMid);
    browser = await launchEdgeCdp(url);
    const stored = await browser.evalJs(`(() => {
      const queue = ${JSON.stringify(built.queue)};
      const result = (${pageSelectQueue.toString()})(queue, ${JSON.stringify(targetMid)}, '1009364917');
      const raw = localStorage.getItem('playSongData');
      const parsed = JSON.parse(raw);
      return {
        result,
        length: raw.length,
        listLength: parsed.value.songList.length,
        index: parsed.value.index,
        recentPlaylist: localStorage.getItem('__lmrQQRecentPlaylist')
      };
    })()`);
    assert.equal(stored.result.ok, true, JSON.stringify(stored));
    assert.equal(stored.listLength, 1400);
    assert.equal(stored.index, 900);
    assert.equal(stored.recentPlaylist, '1009364917');
    assert.ok(stored.length < 2 * 1024 * 1024, `队列存储不应接近浏览器 localStorage 配额：${stored.length}`);
    const readBack = await browser.evalJs(`(() => (${pageQueue.toString()})())()`);
    assert.equal(readBack.ok, true);
    assert.equal(readBack.items.length, 1400);
    assert.equal(readBack.pageIndex, 900);
    assert.equal(readBack.items[0].name, rawSongs[0].name);
    assert.equal(readBack.items[900].mid, targetMid);
    assert.equal(readBack.items[1399].name, rawSongs[1399].name);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('长播放列表：1400 首只在页面渲染当前窗口，滚动到底可点播末曲', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fx = await createFixture().start();
  let browser = null;
  try {
    const tracks = Array.from({ length: 1400 }, (_, i) => ({
      id: 'qq-' + i,
      mid: '002cZQWJ4cE' + String(i).padStart(4, '0'),
      name: '长歌单曲目 ' + (i + 1),
      artist: '歌手 ' + (i % 7),
      dur: 180 + (i % 60)
    }));
    fx.model.queues.qq = tracks;
    browser = await launchEdgeCdp(fx.url, { touch: true });
    await browser.setViewport(390, 844, true);
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");

    const target = tracks[900];
    fx.model.ne.playing = false;
    fx.model.ne.status = 'Paused';
    fx.applyTrack('qq', target);
    fx.model.qq.queueIndex = 900;
    await browser.evalJs('tick(true)');
    await browser.waitFor(`document.getElementById('song').textContent === ${JSON.stringify(target.name)}`);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await browser.evalJs('window.scrollTo(0, 0)');
    await sleep(40);

    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '900'", 5000);
    await browser.waitFor('windowScrollAnim === null', 5000);
    await sleep(80);
    const opened = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      const current = document.querySelector('#results .queue-item.current');
      const spacerSum = [...document.querySelectorAll('#results .queue-spacer')].reduce((sum, el) => sum + el.getBoundingClientRect().height, 0);
      const rect = current ? current.getBoundingClientRect() : null;
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return {
        title: document.querySelector('#results .sec-title')?.textContent,
        count: rows.length,
        first: rows[0]?.dataset.index,
        last: rows[rows.length - 1]?.dataset.index,
        spacerSum,
        scrollY: window.scrollY,
        currentTop: rect?.top,
        currentBottom: rect?.bottom,
        dockTop: dock.top,
        hasCurrent: Boolean(current)
      };
    })()`);
    assert.match(opened.title || '', /1400 首/);
    assert.ok(opened.count > 0 && opened.count <= 180, `只应渲染当前窗口的行：${JSON.stringify(opened)}`);
    assert.equal(opened.hasCurrent, true);
    assert.equal(opened.first, '780');
    assert.equal(opened.last, '959');
    assert.ok(opened.scrollY > 1000, `应自动跟到第 901 首附近：${JSON.stringify(opened)}`);
    assert.ok(opened.currentTop >= 0 && opened.currentBottom <= opened.dockTop, `当前歌曲应在视口内：${JSON.stringify(opened)}`);
    const expectedSpacer = (1400 - opened.count) * 60;
    assert.ok(Math.abs(opened.spacerSum - expectedSpacer) <= 2, `上下占位高度应代表未渲染的其余行：${JSON.stringify({ ...opened, expectedSpacer })}`);

    // 长队列窗口内的键盘调序仍按全局位置提交，且当前曲标记跟到新位置。
    await browser.evalJs(`(() => {
      const handle = document.querySelector('#results .queue-item[data-index="900"] .queue-drag');
      handle.focus();
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    })()`);
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '901'", 3000);
    const moveCall = fx.calls.find(c => c.method === 'POST' && c.path === '/api/queue' && c.body && c.body.action === 'move');
    assert.ok(moveCall, '长队列窗口内调序应提交到队列接口');
    assert.deepEqual({ from: moveCall.body.from, to: moveCall.body.to, platform: moveCall.body.platform }, { from: 900, to: 901, platform: 'qq' });

    // 滚到底部时按需换出末尾窗口，末曲可点击并发出正确的队列位置。
    await browser.evalJs('window.scrollTo(0, document.documentElement.scrollHeight)');
    await browser.waitFor("Boolean(document.querySelector('#results .queue-item[data-index=\"1399\"]'))", 3000);
    const bottom = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return {
        count: rows.length,
        first: rows[0]?.dataset.index,
        last: rows[rows.length - 1]?.dataset.index,
        hasEnd: Boolean(document.querySelector('#results .queue-item[data-index="1399"]'))
      };
    })()`);
    assert.ok(bottom.count > 0 && bottom.count <= 180, JSON.stringify(bottom));
    assert.equal(bottom.hasEnd, true);
    assert.equal(bottom.last, '1399');

    await browser.evalJs("document.querySelector('#results .queue-item[data-index=\"1399\"] .queue-play').click()");
    await browser.waitFor("document.querySelector('#results .queue-item.current')?.dataset.index === '1399'", 4000);
    const playCall = fx.calls.find(c => c.method === 'POST' && c.path === '/api/queue' && c.body && c.body.action === 'play');
    assert.ok(playCall, '点播末曲应调用队列播放接口');
    assert.equal(playCall.body.index, 1399);
    assert.equal(playCall.body.platform, 'qq');
  } finally {
    if (browser) await browser.close();
    await fx.close();
  }
});
