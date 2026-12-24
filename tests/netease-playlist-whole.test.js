'use strict';

// 隔离回归：真实前端 + 真实服务端（隔离假网易云页面/假公开歌单），不连接真实账号、8787 或在用 Chrome。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createChromeService } = require('../server/chrome-service');
const { createServer } = require('../server/index');
const { launchEdgeCdp, findEdgeBinary } = require('./edge-cdp-helper');

const PAIR_CODE = '135790';
const SONGS = {
  '1001': '旧歌单第一首（模拟）',
  '1002': '旧歌单第二首（模拟）',
  '1003': '旧歌单第三首（模拟）',
  '2001': '新歌单第一首（模拟）',
  '2002': '新歌单第二首（模拟）',
  '2003': '新歌单第三首（模拟）',
  '2004': '新歌单第四首（模拟）'
};
for (let i = 1; i <= 25; i++) SONGS[String(3000 + i)] = `长歌单第${i}首（模拟）`;
const PLAYLISTS = {
  '9001': { id: '9001', name: '旧歌单（模拟）', ids: ['1001', '1002', '1003'] },
  '9002': { id: '9002', name: '新歌单（模拟）', ids: ['2001', '2002', '2003', '2004'] },
  '9003': { id: '9003', name: '长歌单（模拟）', ids: Array.from({ length: 25 }, (_, i) => String(3001 + i)) }
};
const OLD_QUEUE = ['1001', '1002', '1003'];
const NEW_QUEUE = ['2001', '2002', '2003', '2004'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function song(id) {
  return { id, name: SONGS[id], artist: '模拟歌手', dur: 180 };
}

function fakeFetchJson(url) {
  const u = String(url);
  const pm = u.match(/playlist\/detail\?id=(\d+)/);
  if (pm) {
    const pl = PLAYLISTS[pm[1]];
    if (!pl) return { code: 404 };
    return {
      code: 200,
      playlist: {
        id: pl.id, name: pl.name, privacy: 0, creator: { nickname: '模拟创建者' },
        trackCount: pl.ids.length, trackIds: pl.ids.map(id => ({ id }))
      }
    };
  }
  const sm = u.match(/song\/detail\?ids=([^&]+)/);
  if (sm) {
    const ids = JSON.parse(decodeURIComponent(sm[1]));
    return {
      code: 200,
      songs: ids.map(id => ({
        id, name: SONGS[id], artists: [{ name: '模拟歌手' }], album: { name: '模拟专辑' }, duration: 180000
      }))
    };
  }
  if (u.includes('/api/search/get/web')) {
    const parsed = new URL(u);
    if (parsed.searchParams.get('type') === '1') return { code: 200, result: { songs: [] } };
    const picked = /长歌单/.test(parsed.searchParams.get('s') || '') ? PLAYLISTS['9003'] : PLAYLISTS['9002'];
    return {
      code: 200,
      result: {
        playlists: [{
          id: Number(picked.id), name: picked.name, trackCount: picked.ids.length,
          playCount: 1234, creator: { nickname: '模拟创建者' }, coverImgUrl: ''
        }]
      }
    };
  }
  throw new Error('unexpected fetchJson: ' + u);
}

function makeFakeNeteaseSession(options = {}) {
  // 只模拟最小官网行为：旧队列 A，单曲播放不换队（追加/选中），播放全部才换整队。
  const st = {
    queue: [...OLD_QUEUE], currentIndex: 0, playing: true, position: 1, activated: true,
    playingItemDelayMs: options.playingItemDelayMs || 0,
    ops: []
  };
  function currentId() { return st.queue[st.currentIndex] || ''; }
  function parseArgs(expression) {
    const m = expression.match(/\)\("([\w-]+)",\s*/);
    if (!m) throw new Error('cannot parse operation: ' + expression.slice(0, 160));
    const rest = expression.slice(m.index + m[0].length).replace(/\)\s*$/, '');
    let input;
    try { input = rest === 'undefined' ? undefined : JSON.parse(rest); } catch (_) { input = rest; }
    return { op: m[1], input };
  }
  const session = {
    st,
    isAlive: () => true,
    info: () => ({ pid: 1, autoplayBlocks: 0, documentId: 'fake-doc' }),
    async clickAt() { throw Object.assign(new Error('not expected'), { code: 'input-click-disabled' }); },
    async evaluate(expression) {
      const { op, input } = parseArgs(expression);
      const entry = { op, input };
      st.ops.push(entry);
      if (op === 'status') {
        if (st.playing) st.position += 1;
        const id = currentId();
        return {
          known: true, loggedIn: true, activated: st.activated, id,
          title: SONGS[id] || '', artist: SONGS[id] ? '模拟歌手' : '',
          playing: st.playing, playIntent: st.playing, playbackBlocked: false, autoplayBlocked: false,
          autoplayBlocks: 0, autoplayAttempts: 1, position: st.position,
          duration: id ? 180 : 0, volume: 0.5, playMode: 0,
          restricted: false, preview: false, focused: false
        };
      }
      if (op === 'browse') {
        const [kind, query] = String(input).split('?');
        const p = new URLSearchParams(query || '');
        entry.frame = { kind, id: p.get('id') || '' };
        return true;
      }
      if (op === 'play-item') {
        const kind = input && input.kind;
        const id = input && input.id;
        entry.handled = { kind, id };
        if (st.playingItemDelayMs) await sleep(st.playingItemDelayMs);
        if (kind === 'playlist') {
          const pl = PLAYLISTS[id];
          if (!pl) return false;
          // 模拟官网歌单页：官方“播放全部”只把当前分页（约 20 首）放进队列。
          st.queue = pl.ids.slice(0, 20);
          st.currentIndex = 0;
          st.playing = true;
          st.position = 0;
          return true;
        }
        if (kind === 'song') {
          let idx = st.queue.indexOf(id);
          if (idx < 0) { st.queue.push(id); idx = st.queue.length - 1; }
          st.currentIndex = idx;
          st.playing = true;
          st.position = 0;
          return true;
        }
        return false;
      }
      if (op === 'queue-replace') {
        const pl = PLAYLISTS[input];
        if (!pl) return { ok: false, code: 'playlist-unavailable' };
        if (st.playingItemDelayMs) await sleep(st.playingItemDelayMs);
        st.queue = [...pl.ids];
        st.currentIndex = 0;
        st.playing = true;
        st.position = 0;
        return { ok: true, total: pl.ids.length };
      }
      if (op === 'queue') {
        return {
          total: st.queue.length,
          currentIndex: st.currentIndex,
          list: st.queue.slice(0, 1000).map(id => song(id))
        };
      }
      if (op === 'queue-play') {
        const idx = st.queue.indexOf(input);
        if (idx < 0) return false;
        st.currentIndex = idx;
        return true;
      }
      if (op === 'act') {
        if (input === 'pause') { st.playing = false; return true; }
        if (input === 'play') { st.playing = true; return true; }
        if (input === 'next' || input === 'prev') {
          if (!st.queue.length) return false;
          st.currentIndex = (st.currentIndex + (input === 'next' ? 1 : -1) + st.queue.length) % st.queue.length;
          st.position = 0;
          return true;
        }
        return true;
      }
      if (op === 'play-button') return { ok: false, code: 'button-missing' };
      if (op === 'mine') return { created: [], subscribed: [] };
      if (op === 'playlist') return null;
      throw new Error('unexpected op: ' + op);
    }
  };
  session.resetOldQueue = () => {
    st.queue = [...OLD_QUEUE];
    st.currentIndex = 0;
    st.playing = true;
    st.position = 1;
  };
  return session;
}

function request({ port, method = 'GET', pathName, body, token }) {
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

async function startIsolatedHarness(options = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ne-queue-whole-'));
  const fake = makeFakeNeteaseSession(options);
  const service = createChromeService({
    root: tmpRoot, host: '127.0.0.1', port: 0, pairCode: PAIR_CODE,
    osPlatform: process.platform, env: {},
    profileExists: source => source === 'netease',
    openPlayer: async source => {
      if (source !== 'netease') throw Object.assign(new Error('qq not started in fixture'), { code: 'player-not-running' });
      return fake;
    },
    fetchJson: fakeFetchJson,
    sourceWatchIntervalMs: 600000
  });
  const reopened = await service.reopenPlayer('netease');
  assert.equal(reopened && reopened.ok, true, '隔离网易云会话应能就绪');
  const { port } = await service.start();
  const pair = await request({ port, method: 'POST', pathName: '/api/pair', body: { code: PAIR_CODE } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  const api = (pathName, opt = {}) => request({
    port, pathName, method: opt.method || 'GET', body: opt.body, token
  });
  return {
    service, fake, port, token, api,
    async close() {
      await service.close().catch(() => {});
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
    }
  };
}

async function pairBrowser(browser, expectedSong) {
  await browser.waitFor("!document.getElementById('pair').hidden");
  await browser.evalJs(`(() => {
    document.getElementById('code').value = '${PAIR_CODE}';
    document.getElementById('pairBtn').click();
  })()`);
  await browser.waitFor(`document.getElementById('pair').hidden && document.getElementById('song').textContent === ${JSON.stringify(expectedSong)}`);
}

async function capturePlayBodies(browser) {
  await browser.evalJs(`(() => {
    window.__playBodies = [];
    const orig = window.fetch.bind(window);
    window.fetch = (...args) => {
      try {
        const u = String(args[0]);
        if (u.indexOf('/api/play') === 0 && args[1] && args[1].body) window.__playBodies.push(JSON.parse(args[1].body));
      } catch (_) {}
      return orig(...args);
    };
  })()`);
}

async function searchAndOpenPlaylist(browser, name) {
  await browser.evalJs(`(() => {
    const input = document.getElementById('q');
    input.value = ${JSON.stringify(name)};
    document.getElementById('search').click();
  })()`);
  await browser.waitFor("document.querySelectorAll('#results .card').length >= 1 && !document.getElementById('results').hidden");
  await browser.evalJs("document.querySelector('#results .card').click()");
  await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 1");
}

function replaceQueueOpsSince(fake, start) {
  return fake.st.ops.slice(start).filter(o => o.op === 'queue-replace').map(o => o.input);
}

function queuePlayOpsSince(fake, start) {
  return fake.st.ops.slice(start).filter(o => o.op === 'queue-play').map(o => o.input);
}

test('网易云歌单点歌：点击任意一首用整张歌单替换旧队列并从该首开始，不再显示播放整张按钮', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const h = await startIsolatedHarness();
  let browser = null;
  try {
    browser = await launchEdgeCdp(`http://127.0.0.1:${h.port}/`, { touch: true });
    await pairBrowser(browser, SONGS['1001']);
    await capturePlayBodies(browser);

    // 先展开旧队列 A，确认基线内容来自真实队列接口。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 3");
    const oldUi = await browser.evalJs(`(() => ({
      heading: document.querySelector('#results .sec-title').textContent,
      names: [...document.querySelectorAll('#results .queue-item .q-name')].map(e => e.textContent),
      current: document.querySelector('#results .queue-item.current .q-name')?.textContent || ''
    }))()`);
    assert.match(oldUi.heading, /3 首/);
    assert.deepEqual(oldUi.names, OLD_QUEUE.map(id => SONGS[id]));
    assert.equal(oldUi.current, SONGS['1001']);

    // 打开新歌单 B 详情：没有播放整张按钮，每首歌右侧都有加号。
    await searchAndOpenPlaylist(browser, '新歌单');
    assert.equal(await browser.evalJs("document.querySelector('#detail h2').textContent"), PLAYLISTS['9002'].name);
    assert.equal(await browser.evalJs("document.querySelector('#detail .playall')"), null);
    assert.equal(await browser.evalJs("document.querySelectorAll('#detail .songlist li .queue-add').length"), 4);
    const opsBefore = h.fake.st.ops.length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click()");
    await browser.waitFor("window.__playBodies.length >= 1 && document.getElementById('song').textContent === '新歌单第三首（模拟）'", 8000);
    const body = (await browser.evalJs('window.__playBodies')).at(-1);
    assert.deepEqual(body, { platform: 'ne', id: '9002', index: 2 }, '点第 3 首必须携带 index:2');
    assert.deepEqual(replaceQueueOpsSince(h.fake, opsBefore), ['9002'], '先通过官网播放器队列替换整张歌单');
    assert.deepEqual(queuePlayOpsSince(h.fake, opsBefore), ['2003'], '再通过官网队列点播切到点击的歌曲');

    const queue = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(queue.ok, true);
    assert.equal(queue.total, 4);
    assert.equal(queue.currentIndex, 2);
    assert.deepEqual(queue.list.map(x => x.id), NEW_QUEUE);
    assert.deepEqual(queue.list.map(x => x.name), NEW_QUEUE.map(id => SONGS[id]));

    // 成功后打开手机队列：应真实刷新为 B 的顺序/条数/当前项，而不是仅改高亮。
    await browser.evalJs("document.getElementById('queue').click()");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 4 && document.querySelector('#results .queue-item.current')?.dataset.index === '2'");
    const refreshedUi = await browser.evalJs(`(() => ({
      heading: document.querySelector('#results .sec-title').textContent,
      names: [...document.querySelectorAll('#results .queue-item .q-name')].map(e => e.textContent),
      current: document.querySelector('#results .queue-item.current .q-name')?.textContent || ''
    }))()`);
    assert.match(refreshedUi.heading, /4 首/);
    assert.deepEqual(refreshedUi.names, NEW_QUEUE.map(id => SONGS[id]));
    assert.equal(refreshedUi.current, SONGS['2003']);

    // 下一首必须是 B4，且队列顺序/当前项同步。
    await browser.evalJs("document.getElementById('next').click()");
    await browser.waitFor("document.getElementById('song').textContent === '新歌单第四首（模拟）' && document.querySelector('#results .queue-item.current')?.dataset.index === '3'");
    const afterNext = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(afterNext.total, 4);
    assert.equal(afterNext.currentIndex, 3);
    assert.deepEqual(afterNext.list.map(x => x.id), NEW_QUEUE);

    // 点第 1 首 B1：同样整队替换，并从第 1 首开始播放。
    h.fake.resetOldQueue();
    h.fake.st.playingItemDelayMs = 0;
    await searchAndOpenPlaylist(browser, '新歌单');
    const opsBeforeB1 = h.fake.st.ops.length;
    const bodiesBeforeB1 = (await browser.evalJs('window.__playBodies')).length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click()");
    await browser.waitFor(`window.__playBodies.length > ${bodiesBeforeB1} && document.getElementById('song').textContent === '新歌单第一首（模拟）'`, 8000);
    const b1Body = (await browser.evalJs('window.__playBodies')).at(-1);
    assert.deepEqual(b1Body, { platform: 'ne', id: '9002', index: 0 }, '点第 1 首保留 index:0');
    assert.deepEqual(replaceQueueOpsSince(h.fake, opsBeforeB1), ['9002'], '点第 1 首也用整张歌单替换队列');
    assert.deepEqual(queuePlayOpsSince(h.fake, opsBeforeB1), ['2001'], '再由官网队列从第 1 首开始播放');
    const queueB1 = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(queueB1.total, 4);
    assert.equal(queueB1.currentIndex, 0);
    assert.deepEqual(queueB1.list.map(x => x.id), NEW_QUEUE);

    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await h.close();
  }
});

test('网易云歌单点歌：长歌单分页时点第 25 首仍用整张歌单替换队列并播放目标曲', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const h = await startIsolatedHarness();
  let browser = null;
  try {
    browser = await launchEdgeCdp(`http://127.0.0.1:${h.port}/`, { touch: true });
    await pairBrowser(browser, SONGS['1001']);
    await capturePlayBodies(browser);
    await searchAndOpenPlaylist(browser, '长歌单');
    assert.equal(await browser.evalJs("document.querySelectorAll('#detail .songlist li').length"), 25);
    const opsBefore = h.fake.st.ops.length;
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"24\"]').click()");
    await browser.waitFor("window.__playBodies.length >= 1 && document.getElementById('song').textContent === '长歌单第25首（模拟）'", 8000);
    const body = (await browser.evalJs('window.__playBodies')).at(-1);
    assert.deepEqual(body, { platform: 'ne', id: '9003', index: 24 });
    assert.deepEqual(replaceQueueOpsSince(h.fake, opsBefore), ['9003']);
    assert.deepEqual(queuePlayOpsSince(h.fake, opsBefore), ['3025']);
    const queue = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(queue.ok, true);
    assert.equal(queue.total, 25);
    assert.equal(queue.currentIndex, 24);
    assert.deepEqual(queue.list.map(x => x.id), PLAYLISTS['9003'].ids);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await h.close();
  }
});

test('网易云歌单点歌：等待期间手机队列已展开时，成功后刷新实际内容而非只改高亮', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const h = await startIsolatedHarness({ playingItemDelayMs: 350 });
  let browser = null;
  try {
    browser = await launchEdgeCdp(`http://127.0.0.1:${h.port}/`, { touch: true });
    await pairBrowser(browser, SONGS['1001']);
    await searchAndOpenPlaylist(browser, '新歌单');

    // 点第 3 首后立即点开队列；此时官网尚在旧队列 A，手机先显示 A。
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click(); document.getElementById('queue').click();");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 3 && document.querySelector('#results .queue-item .q-name')?.textContent === '旧歌单第一首（模拟）'");

    // 等官网成功切到 B 并完成状态更新：队列展开时内容必须刷新到 4 首 B，而非停在 A 只改高亮。
    await browser.waitFor("document.getElementById('song').textContent === '新歌单第三首（模拟）'", 8000);
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 4 && document.querySelector('#results .queue-item.current')?.dataset.index === '2'", 8000);
    const ui = await browser.evalJs(`(() => ({
      heading: document.querySelector('#results .sec-title').textContent,
      names: [...document.querySelectorAll('#results .queue-item .q-name')].map(e => e.textContent),
      current: document.querySelector('#results .queue-item.current .q-name')?.textContent || ''
    }))()`);
    assert.match(ui.heading, /4 首/);
    assert.deepEqual(ui.names, NEW_QUEUE.map(id => SONGS[id]));
    assert.equal(ui.current, SONGS['2003']);
    const queue = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(queue.total, 4);
    assert.equal(queue.currentIndex, 2);
    assert.deepEqual(queue.list.map(x => x.id), NEW_QUEUE);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await h.close();
  }
});

async function installQueueHold(browser) {
  await browser.evalJs(`(() => {
    window.__qBaseFetch = window.fetch.bind(window);
    window.__qHoldArmed = false;
    window.__qHoldStarted = false;
    window.__qRelease = null;
    window.fetch = (...args) => {
      const url = String(args[0] || '');
      const method = String((args[1] && args[1].method) || 'GET').toUpperCase();
      const isQueueGet = url.indexOf('/api/queue') === 0 && method === 'GET';
      if (isQueueGet && window.__qHoldArmed) {
        window.__qHoldArmed = false;
        const pending = window.__qBaseFetch(...args);
        let release;
        const held = new Promise((resolve, reject) => {
          release = () => pending.then(resolve, reject);
        });
        window.__qHoldStarted = true;
        window.__qRelease = () => { if (release) { const fn = release; release = null; fn(); } };
        return held;
      }
      return window.__qBaseFetch(...args);
    };
    window.__armQueueHold = () => { window.__qHoldArmed = true; window.__qHoldStarted = false; window.__qRelease = null; };
    window.__releaseQueueHold = () => { if (window.__qRelease) window.__qRelease(); };
  })()`);
}

test('异步收口：队列旧 GET 挂起时点歌先刷新 B，晚到 A 响应不能覆写', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const h = await startIsolatedHarness();
  let browser = null;
  try {
    browser = await launchEdgeCdp(`http://127.0.0.1:${h.port}/`, { touch: true });
    await pairBrowser(browser, SONGS['1001']);
    await searchAndOpenPlaylist(browser, '新歌单');
    await installQueueHold(browser);

    // 打开队列的旧 GET 挂起（调用时后端仍是旧队列 A 3 首），详情仍留在页面上。
    await browser.evalJs("window.__armQueueHold(); document.getElementById('queue').click()");
    await browser.waitFor("window.__qHoldStarted === true");

    // 旧队列 GET 未返回时点第 3 首：成功后必须先刷新成 B 4 首并高亮第 3 首。
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click()");
    await browser.waitFor("document.getElementById('song').textContent === '新歌单第三首（模拟）' && document.querySelectorAll('#results .queue-item').length === 4 && document.querySelector('#results .queue-item.current')?.dataset.index === '2'", 8000);

    // 再放行旧 A 响应：不得把已经刷新好的 B 4 首覆盖回 A 3 首。
    await browser.evalJs('window.__releaseQueueHold()');
    await sleep(350);
    const ui = await browser.evalJs(`(() => ({
      heading: document.querySelector('#results .sec-title')?.textContent || '',
      names: [...document.querySelectorAll('#results .queue-item .q-name')].map(e => e.textContent),
      current: document.querySelector('#results .queue-item.current .q-name')?.textContent || '',
      queueOn: document.getElementById('queue').classList.contains('on')
    }))()`);
    assert.match(ui.heading, /4 首/);
    assert.deepEqual(ui.names, NEW_QUEUE.map(id => SONGS[id]));
    assert.equal(ui.current, SONGS['2003']);
    assert.equal(ui.queueOn, true);
    const queue = (await h.api('/api/queue?platform=ne')).json;
    assert.equal(queue.total, 4);
    assert.equal(queue.currentIndex, 2);
    assert.deepEqual(queue.list.map(x => x.id), NEW_QUEUE);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await h.close();
  }
});

test('异步收口：成功后队列刷新挂起时离开去搜索或切换来源，旧刷新不得抢回视图', async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const h = await startIsolatedHarness({ playingItemDelayMs: 350 });
  let browser = null;
  try {
    browser = await launchEdgeCdp(`http://127.0.0.1:${h.port}/`, { touch: true });
    await pairBrowser(browser, SONGS['1001']);
    await searchAndOpenPlaylist(browser, '新歌单');
    await installQueueHold(browser);

    // 点歌后立即打开队列；队列返回时点歌请求仍在进行，activeView 已切到队列。
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"2\"]').click(); document.getElementById('queue').click();");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 3");
    // 整张成功后触发的自动刷新 GET 挂起（调用时后端已是 B）。
    await browser.evalJs('window.__armQueueHold()');
    await browser.waitFor("window.__qHoldStarted === true", 6000);

    // 切去搜索：搜索结果出来后，再放行旧刷新，不能跳回队列覆盖搜索。
    await browser.evalJs(`(() => {
      const input = document.getElementById('q');
      input.value = '新歌单';
      document.getElementById('search').click();
    })()`);
    await browser.waitFor("document.querySelectorAll('#results .card').length >= 1 && !document.getElementById('results').hidden");
    await browser.evalJs('window.__releaseQueueHold()');
    await sleep(350);
    const searchUi = await browser.evalJs(`(() => ({
      cards: document.querySelectorAll('#results .card').length,
      text: document.getElementById('results').textContent,
      queueItems: document.querySelectorAll('#results .queue-item').length,
      queueOn: document.getElementById('queue').classList.contains('on'),
      detailHidden: document.getElementById('detail').hidden
    }))()`);
    assert.equal(searchUi.cards, 1, '搜索结果应保留');
    assert.match(searchUi.text, /新歌单（模拟）/);
    assert.equal(searchUi.queueItems, 0, '旧队列刷新不得覆盖搜索结果');
    assert.equal(searchUi.queueOn, false);
    assert.equal(searchUi.detailHidden, true);

    // 等上一轮播请求收尾，再复验切换来源：旧刷新返回时也不得把 QQ 页抢回网易云队列。
    await sleep(250);
    await browser.evalJs("document.querySelector('#results .card').click()");
    await browser.waitFor("!document.getElementById('detail').hidden && document.querySelectorAll('#detail .songlist li').length >= 1");
    await browser.evalJs("document.querySelector('#detail .track-btn[data-index=\"0\"]').click(); document.getElementById('queue').click();");
    await browser.waitFor("document.querySelectorAll('#results .queue-item').length === 4");
    await browser.evalJs('window.__armQueueHold()');
    await browser.waitFor("window.__qHoldStarted === true", 6000);
    await browser.evalJs("document.querySelector('.tab[data-platform=\"qq\"]').click()");
    await browser.waitFor("document.querySelector('.tab.on')?.dataset.platform === 'qq'");
    await browser.evalJs('window.__releaseQueueHold()');
    await sleep(350);
    const tabUi = await browser.evalJs(`(() => ({
      tab: document.querySelector('.tab.on')?.dataset.platform || '',
      queueItems: document.querySelectorAll('#results .queue-item').length,
      queueOn: document.getElementById('queue').classList.contains('on'),
      resultsText: document.getElementById('results').textContent
    }))()`);
    assert.equal(tabUi.tab, 'qq', '切换来源后应留在 QQ');
    assert.equal(tabUi.queueItems, 0, '旧网易云队列刷新不得抢回视图');
    assert.equal(tabUi.queueOn, false);
    assert.equal(tabUi.resultsText.includes('新歌单第一首（模拟）'), false);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await h.close();
  }
});
