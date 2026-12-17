'use strict';

// 网易云“我的歌单”封面回归：官方列表项提取 + 复用既有 URL 规范化；
// 以及隔离服务 + 无头 Edge 页面上的解码与占位稳定性（不连接真实账号/生产 8787）。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server/index');
const { createNeteaseWeb } = require('../server/platform/netease-web');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

// 64x64 纯色 PNG，测试封面真实解码用；不是真实网易云图片。
const COVER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR42u3PQQkAAAgEsEtiOsMaywi+hcEKLNXzWgQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQErsACuPqhLW5Ue3kAAAAASUVORK5CYII=',
  'base64'
);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function mineItem({ id, name, count, src = null, dataSrc = null, img = true, group = '创建的歌单' }) {
  const link = {
    getAttribute: selector => selector === 'href' ? `/my/playlist?id=${id}` : null,
    dataset: {},
    textContent: name
  };
  const imgEl = img
    ? { getAttribute: attr => attr === 'src' ? src : attr === 'data-src' ? dataSrc : null }
    : null;
  return {
    dataset: {},
    querySelector: selector => ({
      'a[href*="playlist?id="], a[data-id]': link,
      '.name': { textContent: name },
      '.s-fc4': { textContent: `${count}首` },
      'img': imgEl
    })[selector] || null,
    closest: selector => selector === '.n-minelst'
      ? { querySelector: () => ({ textContent: group }) }
      : null
  };
}

function minePageSandbox(items) {
  const content = {
    querySelectorAll: selector => selector === '.n-minelst li' ? items : [],
    querySelector: selector => selector === '.n-minelst' ? {} : selector === '.n-minelst li' ? items[0] || null : null
  };
  const frame = { contentDocument: content };
  const bar = { querySelector: () => null, querySelectorAll: () => [] };
  const document = {
    querySelector: selector => selector === '.m-playbar' ? bar : selector === '#g_iframe' ? frame : null,
    querySelectorAll: () => [],
    visibilityState: 'visible'
  };
  return {
    document,
    window: {},
    location: { origin: 'https://music.163.com' },
    HTMLMediaElement: class {},
    navigator: { userActivation: { hasBeenActive: false } },
    URLSearchParams,
    AbortSignal: { timeout: () => undefined },
    fetch: () => Promise.resolve({ json: () => ({}) })
  };
}

test('网易云“我的歌单”从官方列表项提取 src/data-src 封面并复用既有 URL 规范化', async () => {
  const items = [
    mineItem({ id: '101', name: '普通封面', count: 12, src: 'http://p1.music.126.net/a==/1.jpg?param=50y50' }),
    mineItem({ id: '102', name: '延迟加载封面', count: 3, dataSrc: '//p2.music.126.net/b==/2.jpg?param=50y50' }),
    mineItem({
      id: '103', name: '收藏延迟封面', count: 5, group: '收藏的歌单',
      src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', dataSrc: 'https://p3.music.126.net/c==/3.jpg?param=50y50'
    }),
    mineItem({ id: '104', name: '无封面', count: 1, img: false }),
    mineItem({ id: '105', name: '本地文件地址', count: 2, src: 'file:///C:/Users/alice/cover.jpg' }),
    mineItem({ id: '106', name: '带令牌地址', count: 4, src: 'https://p1.music.126.net/x.jpg?token=123' })
  ];
  const sandbox = minePageSandbox(items);
  const session = {
    isAlive: () => true,
    evaluate: expression => {
      if (expression.endsWith('("status", undefined)')) return { known: true, loggedIn: true };
      if (expression.endsWith('("mine", undefined)')) return vm.runInNewContext(expression, sandbox);
      throw new Error('unexpected page operation');
    }
  };

  const result = await createNeteaseWeb(() => session, { pollMs: 1, verifyMs: 50 }).mine();
  assert.equal(result.ok, true);
  assert.equal(result.created.length, 5);
  assert.equal(result.subscribed.length, 1);
  const byId = Object.fromEntries([...result.created, ...result.subscribed].map(item => [item.id, item]));
  assert.equal(byId['101'].cover, 'http://p1.music.126.net/a==/1.jpg?param=50y50');
  assert.equal(byId['102'].cover, 'https://p2.music.126.net/b==/2.jpg?param=50y50');
  assert.equal(byId['103'].cover, 'https://p3.music.126.net/c==/3.jpg?param=50y50');
  assert.equal(byId['104'].cover, '');
  assert.equal(byId['105'].cover, '');
  assert.equal(byId['106'].cover, '');
  assert.equal(byId['101'].account, true);
  assert.equal(byId['103'].account, true);
});

test('网易云“我的歌单”封面在隔离浏览器中真实解码，无图或加载失败保留稳定占位', async (t) => {
  if (!findEdgeBinary()) {
    t.skip('Microsoft Edge not found on this host');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-ne-cover-'));
  const imageRequests = [];
  const imageServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    imageRequests.push(pathName);
    if (pathName === '/cover.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': COVER_PNG.length,
        'Cache-Control': 'no-store'
      });
      res.end(COVER_PNG);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('missing');
  });

  let app = null;
  let browser = null;
  try {
    await new Promise((resolve, reject) => {
      imageServer.once('error', reject);
      imageServer.listen(0, '127.0.0.1', resolve);
    });
    const imageBase = `http://127.0.0.1:${imageServer.address().port}`;
    const platform = {
      id: 'win32',
      label: '隔离网易云封面验证',
      chrome: true,
      isBridged: () => false,
      caps: async () => ({
        os: 'win32',
        chrome: true,
        ne: { webPlayer: true, playlistPlay: true, playlistOpen: true, trackPlay: true, accountPlaylists: true },
        qq: {}
      }),
      neStatus: async () => ({
        ok: true, known: true, running: true, web: true, playing: false, loggedIn: true,
        title: '', artist: '', position: 0, duration: 0
      }),
      qqStatus: async () => ({ ok: false, known: false, playing: false, running: false }),
      getMine: async () => ({
        ok: true,
        created: [
          { id: '1001', name: '有效封面歌单', count: 12, cover: `${imageBase}/cover.png`, account: true },
          { id: '1002', name: '无封面歌单', count: 3, cover: '', account: true },
          { id: '1003', name: '加载失败歌单', count: 5, cover: `${imageBase}/missing.png`, account: true }
        ],
        subscribed: []
      }),
      getPlaylist: async () => ({ ok: false, fallbackToPublic: true }),
      neAct: async () => ({ ok: true }),
      seek: async () => ({ ok: false }),
      getQueue: async () => ({ ok: false }),
      actQueue: async () => ({ ok: false }),
      waitForSourceSilent: async () => ({ ok: true })
    };
    app = createServer({
      root: tmpDir,
      host: '127.0.0.1',
      port: 0,
      pairCode: '135791',
      platform,
      qqWeb: null,
      env: {},
      sourceWatch: false
    });
    const { port } = await app.start();
    const pairRes = await fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '135791' })
    });
    const pair = await pairRes.json();
    assert.equal(pair.ok, true);

    browser = await launchEdgeCdp(`http://127.0.0.1:${port}/?token=${pair.token}&p=ne`, { touch: true });
    await browser.waitFor(
      "document.getElementById('pair').hidden === true && document.querySelector('.tab[data-platform=\"ne\"]').classList.contains('on')",
      8000
    );
    await browser.evalJs("document.getElementById('mine').click(); true");
    await browser.waitFor(
      "document.querySelectorAll('#results .card').length === 3 && document.getElementById('results').getAttribute('aria-busy') === 'false'",
      8000
    );
    const waitUntil = async (predicate, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await sleep(30);
      }
      throw new Error('timed out waiting for image requests');
    };
    await waitUntil(() => imageRequests.includes('/cover.png') && imageRequests.includes('/missing.png'));
    await browser.waitFor(`(() => {
      const imgs = [...document.querySelectorAll('#results .card img')];
      return imgs.length === 3 &&
        imgs.every(img => img.getAttribute('src') ? img.complete : true) &&
        document.querySelector('#results .card[data-id="1001"] img')?.naturalWidth > 0;
    })()`, 8000);

    const cards = await browser.evalJs(`(() => {
      return [...document.querySelectorAll('#results .card')].map(card => {
        const img = card.querySelector('img');
        const ir = img.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        const cs = getComputedStyle(img);
        return {
          id: card.dataset.id,
          name: card.querySelector('.name').textContent,
          src: img.getAttribute('src'),
          alt: img.getAttribute('alt'),
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          imgRect: { w: ir.width, h: ir.height },
          cardRect: { w: cr.width, h: cr.height },
          bg: cs.backgroundColor,
          radius: cs.borderRadius,
          objectFit: cs.objectFit,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
        };
      });
    })()`);
    const byId = Object.fromEntries(cards.map(card => [card.id, card]));
    const valid = byId['1001'];
    const missing = byId['1002'];
    const failed = byId['1003'];

    assert.equal(valid.src, `${imageBase}/cover.png`);
    assert.equal(valid.complete, true);
    assert.ok(valid.naturalWidth > 0 && valid.naturalHeight > 0, `valid cover should decode: ${JSON.stringify(valid)}`);
    assert.deepEqual(valid.imgRect, { w: 56, h: 56 });

    assert.equal(missing.src, null);
    assert.equal(missing.naturalWidth, 0);
    assert.equal(missing.alt, '');
    assert.deepEqual(missing.imgRect, { w: 56, h: 56 });

    assert.equal(failed.src, `${imageBase}/missing.png`);
    assert.equal(failed.complete, true);
    assert.equal(failed.naturalWidth, 0);
    assert.equal(failed.alt, '');
    assert.deepEqual(failed.imgRect, { w: 56, h: 56 });

    for (const card of [valid, missing, failed]) {
      assert.equal(card.bg, 'rgb(42, 45, 51)');
      assert.equal(card.radius, '10px');
      assert.equal(card.objectFit, 'cover');
      assert.ok(card.cardRect.h >= 80, `card height should stay stable: ${JSON.stringify(card)}`);
      assert.equal(card.overflow, false);
    }
    assert.equal(missing.cardRect.h, valid.cardRect.h);
    assert.equal(failed.cardRect.h, valid.cardRect.h);
    assert.ok(imageRequests.includes('/cover.png'));
    assert.ok(imageRequests.includes('/missing.png'));
  } finally {
    if (browser) await browser.close();
    if (app) await app.close();
    await new Promise(resolve => imageServer.close(() => resolve()));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
