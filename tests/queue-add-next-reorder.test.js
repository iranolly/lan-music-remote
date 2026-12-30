'use strict';

// 搜索“添加到下一首”与播放列表拖动排序：页面操作单元 + 隔离假后端手机页回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createFixture, PAIR_CODE, buildTrack } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createNeteaseContext() {
  const list = [
    { id: 101, name: 'A', artists: [{ name: 'a' }], album: {} },
    { id: 102, name: 'B', artists: [{ name: 'b' }], album: {} },
    { id: 103, name: 'C', artists: [{ name: 'c' }], album: {} }
  ];
  const events = [];
  const settings = [];
  let persisted = 0;
  const store = {
    fz6S: 0,
    oe2w: { index: 0, mode: 4 },
    bGB6u() { return list; },
    px8e() { return list[this.fz6S]; },
    bar8O() { persisted++; },
    buX4q() {}
  };
  const QueueClass = { fI8S() { return store; } };
  const bar = { querySelectorAll: () => [], querySelector: () => null };
  const context = {
    window: {
      __lmrAutoplay: { blocked: 0, attempted: 0 },
      nm: { w: { sD4o: QueueClass }, x: { GD0K: value => settings.push({ ...value }) } },
      nej: { v: { z2e: (cls, name, data) => events.push({ cls, name, data }) } }
    },
    document: {
      querySelector: sel => sel === '.m-playbar' ? bar : null,
      querySelectorAll: () => []
    },
    location: { origin: 'https://music.163.com' },
    navigator: { userActivation: { hasBeenActive: true } },
    HTMLMediaElement: class { play() {} },
    URL,
    encodeURIComponent,
    fetch: async url => {
      const ids = JSON.parse(decodeURIComponent(new URL('https://music.163.com' + url).searchParams.get('ids')));
      const id = Number(ids[0]);
      return {
        ok: true,
        json: async () => ({
          code: 200,
          songs: id === 202
            ? [{ id, name: '新歌', artists: [{ id: 9, name: '歌手' }], album: { id: 8, name: '专辑', picUrl: 'https://pic' }, duration: 200000 }]
            : []
        })
      };
    }
  };
  const source = require('../server/platform/netease-web').pageOperation.toString();
  const run = (operation, input) => vm.runInNewContext(
    `(${source})(${JSON.stringify(operation)}, ${JSON.stringify(input)})`, context
  );
  return { list, store, events, settings, run, persistedCount: () => persisted };
}

test('网易云队列页面操作：添加新歌到当前下一首、已在队列移到下一首、当前曲不重复、拖动排序同步当前索引', async () => {
  const ctx = createNeteaseContext();
  let result = await ctx.run('queue-add-next', { id: '202' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(ctx.list.map(t => t.id), [101, 202, 102, 103]);
  assert.equal(ctx.list[1].name, '新歌');
  assert.equal(ctx.list[1].artists[0].name, '歌手');
  assert.equal(ctx.store.fz6S, 0);
  assert.equal(ctx.store.oe2w.index, 0);
  assert.equal(ctx.events.at(-1).data.cmd, 'addto');
  assert.equal(ctx.settings.at(-1).index, 0);

  result = await ctx.run('queue-add-next', { id: '103' });
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.list.map(t => t.id), [101, 103, 202, 102], '队列里已有的歌应移到当前曲后面而不是重复插入');
  assert.equal(ctx.store.fz6S, 0);

  const persistsBefore = ctx.persistedCount();
  result = await ctx.run('queue-add-next', { id: '101' });
  assert.equal(result.ok, true);
  assert.equal(result.already, true);
  assert.equal(ctx.persistedCount(), persistsBefore, '当前播放曲目不应被重复添加');
  assert.deepEqual(ctx.list.map(t => t.id), [101, 103, 202, 102]);

  result = ctx.run('queue-move', { from: 0, to: 2 });
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.list.map(t => t.id), [103, 202, 101, 102]);
  assert.equal(ctx.store.fz6S, 2, '拖动当前曲后当前索引应跟随当前曲');
  assert.equal(ctx.store.oe2w.index, 2);
  assert.equal(ctx.events.at(-1).data.cmd, 'move');

  result = ctx.run('queue-move', { from: 3, to: 0 });
  assert.deepEqual(ctx.list.map(t => t.id), [102, 103, 202, 101]);
  assert.equal(ctx.store.fz6S, 3);

  result = ctx.run('queue-move', { from: 0, to: 99 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'queue-index-invalid');
  assert.deepEqual(ctx.list.map(t => t.id), [102, 103, 202, 101], '非法排序不得改动队列');

  // 随机模式下“下一首”仍应把歌曲放到当前曲的随机顺序之后，而不是被重排冲走。
  ctx.store.oe2w.mode = 5;
  ctx.store.AY0O = [ctx.list[0], ctx.list[2], ctx.list[1], ctx.list[3]];
  const currentTrack = ctx.list[ctx.store.fz6S];
  result = await ctx.run('queue-add-next', { id: '202' });
  assert.equal(result.ok, true);
  const currentAt = ctx.store.AY0O.indexOf(currentTrack);
  const added = ctx.list.find(t => t.id === 202);
  assert.equal(ctx.store.AY0O[currentAt + 1], added, '随机模式下一首应仍指向刚添加的歌曲');
  assert.equal(ctx.store.AY0O.length, 4, '随机顺序不应因操作丢歌或重复');
});

test('QQ 队列页面操作：添加下一首不切换播放，拖动当前曲/其他曲时只更新索引并在需要时同步当前曲', () => {
  let stored = JSON.stringify({
    value: {
      songList: [
        { mid: 'AAAAAAAAAAAAAA', name: 'A' },
        { mid: 'BBBBBBBBBBBBBB', name: 'B' },
        { mid: 'CCCCCCCCCCCCCC', name: 'C' }
      ],
      index: 0, uin: '1', isvip: false
    },
    expire: 0
  });
  const writes = [];
  const localStorage = { getItem: key => key === 'playSongData' ? stored : null };
  const document = {
    getElementById: () => null,
    createElement: () => ({
      style: {}, setAttribute() {}, id: '', tabIndex: 0,
      contentWindow: {
        localStorage: {
          setItem(key, value) { writes.push({ key, value }); stored = value; }
        }
      }
    }),
    body: { appendChild() {} },
    documentElement: {}
  };
  const source = require('../server/platform/qq-web').pageQueueMutation.toString();
  const context = { localStorage, document, Date };
  const run = (kind, input) => vm.runInNewContext(
    `(${source})(${JSON.stringify(kind)}, ${JSON.stringify(input)})`, context
  );
  const lastPayload = () => JSON.parse(writes.at(-1).value).value;
  const lastRaw = () => JSON.parse(writes.at(-1).value);

  let result = run('add-next', { song: { mid: 'DDDDDDDDDDDDDD', name: 'D' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  let payload = lastPayload();
  assert.deepEqual(payload.songList.map(s => s.name), ['A', 'D', 'B', 'C']);
  assert.equal(payload.index, 0);
  assert.equal(payload.isPlay, false, '添加下一首不应触发官网重新播放当前曲');
  assert.equal(lastRaw().expire, 0);

  result = run('move', { from: 0, to: 2 });
  assert.equal(result.ok, true);
  payload = lastPayload();
  assert.deepEqual(payload.songList.map(s => s.name), ['D', 'B', 'A', 'C']);
  assert.equal(payload.index, 2, '当前曲 A 移到第 3 位后索引应同步');
  assert.equal(payload.isPlay, true, '当前曲索引变化需要通过官网同一首判定同步 currentIndex，不重新播放');

  result = run('move', { from: 0, to: 1 });
  payload = lastPayload();
  assert.deepEqual(payload.songList.map(s => s.name), ['B', 'D', 'A', 'C']);
  assert.equal(payload.index, 2);
  assert.equal(payload.isPlay, false, '当前曲索引没变时不必触发官网当前曲同步');

  const writeCount = writes.length;
  result = run('move', { from: 2, to: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.method, 'noop');
  assert.equal(writes.length, writeCount, '原位拖动不应写存储');

  result = run('move', { from: 0, to: 99 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'queue-index-invalid');
  assert.equal(writes.length, writeCount);
});

async function pair(browser) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = '${PAIR_CODE}';
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
}

test('手机页：搜索歌曲右侧加号添加到下一首，播放列表支持拖动与方向键调序并保留当前曲高亮', { timeout: 45000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Edge/Chrome unavailable'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await pair(browser);
    await browser.setViewport(390, 844, true);
    await sleep(100);

    // 搜索网易云歌曲：每一行右侧都有 44px 加号；点加号只加入队列下一首，不点播、不换播放坞。
    await browser.evalJs(`(() => {
      document.getElementById('q').value = '海风';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .queue-add').length >= 2 && document.getElementById('results').getAttribute('aria-busy') === 'false'");
    const addUi = await browser.evalJs(`(() => {
      // 未在播放列表中的歌曲保持加号（已在列表中的前两首会变成确认图标）。
      const addBtn = document.querySelector('#results .queue-add[data-add-id="ne-track-long"]');
      const row = addBtn.closest('li');
      const play = row.querySelector('.queue-play').getBoundingClientRect();
      const add = addBtn.getBoundingClientRect();
      const svg = addBtn.querySelector('svg');
      return {
        right: add.left >= play.right - 1,
        w: add.width, h: add.height,
        stroke: svg.getAttribute('stroke'), fill: svg.getAttribute('fill'), paths: svg.querySelectorAll('path').length,
        aria: addBtn.getAttribute('aria-label'),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(addUi.right, true, '加号应在歌曲行右侧');
    assert.ok(addUi.w >= 44 && addUi.h >= 44, `加号触控尺寸不足：${JSON.stringify(addUi)}`);
    assert.equal(addUi.stroke, 'currentColor');
    assert.equal(addUi.fill, 'none');
    assert.equal(addUi.paths, 2);
    assert.match(addUi.aria, /添加 .* 到下一首/);
    assert.ok(addUi.scrollWidth <= addUi.clientWidth);

    const playCallsBefore = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length;
    // 已在播放列表的歌显示确认图标，但点击仍可把它移到下一首。
    await browser.waitFor("document.querySelector('#results .queue-add[data-add-id=\"ne-track-02\"]').classList.contains('is-added')");
    await browser.evalJs("document.querySelector('#results .queue-add[data-add-id=\"ne-track-02\"]').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('已添加到下一首')");
    const addCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue').at(-1);
    assert.deepEqual(addCall.body, { action: 'add-next', id: 'ne-track-02' });
    assert.equal(fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/play').length, playCallsBefore, '点加号不应触发点播');
    assert.equal(await browser.evalJs("document.getElementById('song').textContent"), '海风信号（模拟曲目）');
    assert.equal(fixture.model.queues.ne.length, 4);
    assert.equal(fixture.model.queues.ne[1].id, 'ne-track-02', '应插到当前曲的下一首');

    // 切到 QQ 搜索：加号同样带 platform: 'qq' 添加到 QQ 队列下一首。
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await browser.evalJs(`(() => { document.getElementById('q').value = '夜航'; document.getElementById('search').click(); })()`);
    await browser.waitFor("document.querySelectorAll('#results .queue-add').length >= 2 && document.getElementById('results').getAttribute('aria-busy') === 'false'");
    await browser.evalJs("document.querySelector('#results .queue-add[data-add-id=\"002cZQWJ4cE0001\"]').click()");
    await browser.waitFor("document.getElementById('toast').textContent.includes('已添加到下一首')");
    const qqAddCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue').at(-1);
    assert.deepEqual(qqAddCall.body, { platform: 'qq', action: 'add-next', id: '002cZQWJ4cE0001' });
    assert.equal(fixture.model.queues.qq[1].mid, '002cZQWJ4cE0001');

    // 打开 QQ 队列：每行有拖动把手；用鼠标真实拖动第 1 行把手到第 2 行下方，验证请求与界面顺序。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 37 && document.querySelectorAll('#results .queue-drag').length === 37");
    const before = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return {
        names: rows.slice(0, 4).map(r => r.querySelector('.q-name').textContent),
        indices: rows.slice(0, 4).map(r => r.dataset.index),
        current: rows.findIndex(r => r.classList.contains('current')),
        dragW: rows[0].querySelector('.queue-drag').getBoundingClientRect().width,
        dragH: rows[0].querySelector('.queue-drag').getBoundingClientRect().height,
        aria: rows[0].querySelector('.queue-drag').getAttribute('aria-label')
      };
    })()`);
    assert.equal(before.current, 0);
    assert.ok(before.dragW >= 44 && before.dragH >= 44);
    assert.match(before.aria, /拖动调整/);
    const dragInfo = await browser.evalJs(`(() => {
      const handle = document.querySelector('#results .queue-item[data-index="0"] .queue-drag');
      const hr = handle.getBoundingClientRect();
      const next = document.querySelector('#results .queue-item[data-index="1"]').getBoundingClientRect();
      return { x: hr.left + hr.width / 2, y: hr.top + hr.height / 2, targetY: next.top + next.height * 0.75 };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragInfo.x, y: dragInfo.y });
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragInfo.x, y: dragInfo.y, button: 'left', clickCount: 1 });
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragInfo.x, y: dragInfo.y + 12, button: 'left', buttons: 1 });
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragInfo.x, y: dragInfo.targetY, button: 'left', buttons: 1 });
    await sleep(80);
    const dragging = await browser.evalJs(`(() => ({
      dragging: document.querySelectorAll('#results .queue-item.is-dragging').length,
      sorting: document.querySelector('.queuelist').classList.contains('is-sorting'),
      bodyClass: document.body.classList.contains('is-reordering')
    }))()`);
    assert.deepEqual(dragging, { dragging: 1, sorting: true, bodyClass: true });
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragInfo.x, y: dragInfo.targetY, button: 'left', clickCount: 1 });
    await browser.waitFor("document.getElementById('toast').textContent === '' || true");
    await browser.waitFor(`document.querySelectorAll('#results .queue-item.is-dragging').length === 0 && !document.body.classList.contains('is-reordering')`);
    await sleep(120);
    const moveCall = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue' && c.body.action === 'move').at(-1);
    assert.deepEqual(moveCall.body, { platform: 'qq', action: 'move', from: 0, to: 1 });
    const after = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return {
        names: rows.slice(0, 4).map(r => r.querySelector('.q-name').textContent),
        indices: rows.slice(0, 4).map(r => r.dataset.index),
        playIndices: rows.slice(0, 4).map(r => r.querySelector('.queue-play').dataset.index),
        dragIndices: rows.slice(0, 4).map(r => r.querySelector('.queue-drag').dataset.dragIndex),
        current: rows.findIndex(r => r.classList.contains('current')),
        currentIdxText: rows[1].querySelector('.q-idx').textContent,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.deepEqual(after.names, [before.names[1], before.names[0], before.names[2], before.names[3]]);
    assert.deepEqual(after.indices, ['0', '1', '2', '3']);
    assert.deepEqual(after.playIndices, ['0', '1', '2', '3']);
    assert.deepEqual(after.dragIndices, ['0', '1', '2', '3']);
    assert.equal(after.current, 1, '当前曲位置应跟随移动后的第 1 行');
    assert.equal(after.currentIdxText, '▶');
    assert.ok(after.scrollWidth <= after.clientWidth);
    const activeAfterDrag = await browser.evalJs("document.activeElement ? document.activeElement.className : ''");
    assert.ok(!String(activeAfterDrag).includes('queue-drag'), '触摸拖动松手后不应把焦点留在拖动按钮上');

    // 触摸设备松手后模拟指针仍停在把手上：没有真实悬停的设备不应残留高亮背景/前景色。
    const hoverHandle = await browser.evalJs(`(() => {
      const h = document.querySelector('#results .queue-item[data-index="1"] .queue-drag');
      const r = h.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverHandle.x, y: hoverHandle.y });
    await sleep(80);
    const touchHover = await browser.evalJs(`(() => {
      const h = document.querySelector('#results .queue-item[data-index="1"] .queue-drag');
      const cs = getComputedStyle(h);
      return { bg: cs.backgroundColor, color: cs.color, hoverFine: matchMedia('(hover: hover) and (pointer: fine)').matches };
    })()`);
    assert.equal(touchHover.hoverFine, false);
    assert.equal(touchHover.bg, 'rgba(0, 0, 0, 0)', '手机触摸不应应用桌面鼠标悬停背景');
    assert.notEqual(touchHover.color, 'rgb(244, 245, 247)', '手机触摸不应残留悬停高亮色');

    // 键盘方向键调序：焦点在拖动把手时按 ArrowUp 把第 2 行移回第 1 行。
    await browser.evalJs(`document.querySelector('#results .queue-item[data-index="1"] .queue-drag').focus()`);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp' });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp' });
    await browser.waitFor(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return rows[0].querySelector('.q-name').textContent === ${JSON.stringify(before.names[0])};
    })()`);
    const keyMove = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue' && c.body.action === 'move').at(-1);
    assert.deepEqual(keyMove.body, { platform: 'qq', action: 'move', from: 1, to: 0 });
    const keyAfter = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return {
        focused: document.activeElement === rows[0].querySelector('.queue-drag'),
        current: rows.findIndex(r => r.classList.contains('current'))
      };
    })()`);
    assert.deepEqual(keyAfter, { focused: true, current: 0 });
    await sleep(200);

    // PC 两栏布局（播放坞在左上角粘性定位）：长列表里拖动歌曲不能自己向下滚动。
    await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await browser.setViewport(1280, 900, false);
    await sleep(120);
    await browser.evalJs('window.scrollTo(0, 0)');
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 37");
    const desktopDrag = await browser.evalJs(`(() => {
      const handle = document.querySelector('#results .queue-item[data-index="0"] .queue-drag');
      const hr = handle.getBoundingClientRect();
      const next = document.querySelector('#results .queue-item[data-index="1"]').getBoundingClientRect();
      const dock = document.getElementById('playerDock').getBoundingClientRect();
      return {
        x: hr.left + hr.width / 2, y: hr.top + hr.height / 2,
        targetY: next.top + next.height * 0.75,
        dockTop: dock.top,
        scrollY: window.scrollY
      };
    })()`);
    assert.ok(desktopDrag.dockTop < 200, 'PC 播放坞应位于左栏顶部而非屏幕底部');
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: desktopDrag.x, y: desktopDrag.y });
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: desktopDrag.x, y: desktopDrag.y, button: 'left', clickCount: 1 });
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: desktopDrag.x, y: desktopDrag.y + 12, button: 'left', buttons: 1 });
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: desktopDrag.x, y: desktopDrag.targetY, button: 'left', buttons: 1 });
    await sleep(260);
    const desktopScrollHeld = await browser.evalJs(`(() => ({
      scrollY: window.scrollY,
      dragging: document.querySelectorAll('#results .queue-item.is-dragging').length
    }))()`);
    assert.equal(desktopScrollHeld.dragging, 1);
    assert.equal(desktopScrollHeld.scrollY, 0, 'PC 拖动歌曲时页面不应自动向下滚动');
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: desktopDrag.x, y: desktopDrag.targetY, button: 'left', clickCount: 1 });
    await browser.waitFor(`document.querySelectorAll('#results .queue-item.is-dragging').length === 0 && !document.body.classList.contains('is-reordering')`);
    await sleep(180);
    const desktopAfter = await browser.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#results .queue-item')];
      return { scrollY: window.scrollY, firstTwo: rows.slice(0, 2).map(r => r.querySelector('.q-name').textContent) };
    })()`);
    assert.equal(desktopAfter.scrollY, 0, 'PC 松手后页面滚动位置也应保持不变');
    const desktopMove = fixture.calls.filter(c => c.method === 'POST' && c.path === '/api/queue' && c.body.action === 'move').at(-1);
    assert.deepEqual(desktopMove.body, { platform: 'qq', action: 'move', from: 0, to: 1 });
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});

function request({ port, method = 'GET', pathName, body, token }) {
  const http = require('node:http');
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathName, method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(token ? { 'x-token': token } : {})
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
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
}

test('服务端队列接口：QQ 添加下一首与调序走独立队列动作，不暂停另一音源；非法参数明确拒绝', async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createServer } = require('../server/index');
  const { createFakeQQWebAdapter, createFakePlatform, createMockQQFetchJson, QQ_TRACKS } = require('./qq-web-fakes');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-queue-api-'));
  const adapter = createFakeQQWebAdapter({ queueMids: [QQ_TRACKS[0].mid, QQ_TRACKS[1].mid] });
  const platform = createFakePlatform().platform;
  const upstream = createMockQQFetchJson(QQ_TRACKS);
  const appServer = createServer({
    root: tmpDir, host: '127.0.0.1', port: 0, pairCode: '135790',
    platform, fetchJson: upstream.fetchJson,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-web-profile' },
    qqWebAdapter: adapter
  });
  const { port } = await appServer.start();
  try {
    const pair = await request({ port, method: 'POST', pathName: '/api/pair', body: { code: '135790' } });
    const token = pair.json.token;
    const api = (pathName, opt = {}) => request({ port, pathName, method: opt.method || 'GET', body: opt.body, token });

    // 先让 QQ 队列处于可操作状态（选 WARPATH 并激活）。
    adapter.setQueueMids([QQ_TRACKS[0].mid, QQ_TRACKS[1].mid]);
    await api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });

    platform.setNePlaying(true);
    const add = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'add-next', id: QQ_TRACKS[1].mid } });
    assert.equal(add.status, 200, add.text);
    assert.equal(add.json.ok, true);
    assert.equal(add.json.action, 'queue-add-next');
    assert.equal(adapter.calls.some(c => c.method === 'queueAddNext' && c.mid === QQ_TRACKS[1].mid), true);
    assert.equal(upstream.calls.some(u => u.includes('get_song_detail_yqq')), true, '应通过官方公开详情确认要添加的歌曲');
    assert.equal(platform.isNePlaying(), true, '添加到下一首不应暂停另一音源');
    const afterAdd = await api('/api/queue?platform=qq');
    assert.equal(afterAdd.json.list.length, 2, '添加已在队列且已在下一首的歌曲不重复');
    assert.deepEqual(afterAdd.json.list.map(x => x.mid), [QQ_TRACKS[0].mid, QQ_TRACKS[1].mid]);
    assert.equal(afterAdd.json.currentIndex, 0);

    const currentAdd = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'add-next', id: QQ_TRACKS[0].mid } });
    assert.equal(currentAdd.status, 200, currentAdd.text);
    assert.equal(currentAdd.json.ok, true);
    assert.equal(currentAdd.json.already, true, '当前曲就是目标时应返回已在位置，不重复插入');
    const afterCurrentAdd = await api('/api/queue?platform=qq');
    assert.equal(afterCurrentAdd.json.list.length, 2);
    assert.equal(afterCurrentAdd.json.currentIndex, 0);

    const move = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'move', from: 0, to: 1 } });
    assert.equal(move.status, 200, move.text);
    assert.equal(move.json.ok, true);
    assert.equal(move.json.action, 'queue-move');
    assert.equal(adapter.calls.some(c => c.method === 'queueMove' && c.from === 0 && c.to === 1), true);
    assert.equal(platform.isNePlaying(), true, '调整顺序不应暂停另一音源');

    const badId = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'add-next', id: 'bad' } });
    assert.equal(badId.status, 400);
    assert.equal(badId.json.code, 'invalid-mid');
    const badMove = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'move', from: -1, to: 2 } });
    assert.equal(badMove.status, 400);
    assert.equal(badMove.json.code, 'queue-index-invalid');
    const remove = await api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'remove', index: 0 } });
    assert.equal(remove.status, 400);
    assert.equal(remove.json.code, 'unsupported');
  } finally {
    await appServer.close().catch(() => {});
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  }
});
