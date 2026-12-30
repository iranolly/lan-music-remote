'use strict';

// 隔离验证：/api/search 歌曲分页（网易云 offset/limit、QQ page_num/num_per_page 及旧接口回退），
// 续读时不再重复请求歌单搜索；只访问假 fetchJson，不联网。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('../server/index');

const PAIR_CODE = '135790';

function requestApp(port, requestPath, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: requestPath, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function startApp(t, fetchJson) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-search-page-'));
  const app = createServer({
    root, host: '127.0.0.1', port: 0, pairCode: PAIR_CODE,
    platform: { id: 'win32', label: '测试平台', chrome: true, caps: async () => ({ ok: true }) },
    qqWeb: null, env: {}, sourceWatch: false, playbackLog: false, fetchJson
  });
  t.after(async () => {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });
  const { port } = await app.start();
  const pair = await requestApp(port, '/api/pair', { method: 'POST', body: { code: PAIR_CODE } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  return {
    get: query => requestApp(port, query, { headers: { 'x-token': token } })
  };
}

test('网易云歌曲搜索分页：offset/limit 续读，续读不再请求歌单搜索，按 songCount 判断是否还有更多', async (t) => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.pathname === '/api/search/get/web' && u.searchParams.get('type') === '1000') {
      return { code: 200, result: { playlists: [{ id: 9001, name: '歌单', trackCount: 1, playCount: 1, creator: { nickname: 'c' }, coverImgUrl: '' }] } };
    }
    if (u.pathname === '/api/search/get/web' && u.searchParams.get('type') === '1') {
      const offset = Number(u.searchParams.get('offset'));
      const limit = Number(u.searchParams.get('limit'));
      const total = 25;
      const count = Math.max(0, Math.min(limit, total - offset));
      return {
        code: 200,
        result: {
          songCount: total,
          songs: Array.from({ length: count }, (_, i) => ({
            id: offset + i + 1, name: `歌${offset + i + 1}`, artists: [{ name: '歌手' }]
          }))
        }
      };
    }
    throw new Error('unexpected fetchJson: ' + url);
  };
  const app = await startApp(t, fetchJson);

  const first = await app.get('/api/search?platform=ne&q=' + encodeURIComponent('测试'));
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.list.length, 1);
  assert.equal(first.json.tracks.length, 20);
  assert.equal(first.json.tracks[0].id, '1');
  assert.equal(first.json.nextOffset, 20);
  assert.equal(first.json.hasMore, true);
  const trackUrls = () => calls.filter(u => new URL(u).searchParams.get('type') === '1');
  assert.equal(calls.filter(u => new URL(u).searchParams.get('type') === '1000').length, 1);
  assert.match(trackUrls()[0], /offset=0&limit=20/);

  const second = await app.get('/api/search?platform=ne&q=' + encodeURIComponent('测试') + '&offset=20');
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.list, [], '续读只返回歌曲，不重复请求歌单');
  assert.equal(second.json.tracks.length, 5);
  assert.equal(second.json.tracks[0].id, '21');
  assert.equal(second.json.nextOffset, 25);
  assert.equal(second.json.hasMore, false);
  assert.equal(calls.filter(u => new URL(u).searchParams.get('type') === '1000').length, 1, '歌单搜索只请求一次');
  assert.match(trackUrls().at(-1), /offset=20&limit=20/);

  // 上游没有 songCount 时：满 20 首视为可能还有更多，不足 20 首则结束。
  const unknownCalls = [];
  const unknownApp = await startApp(t, async (url) => {
    unknownCalls.push(String(url));
    const u = new URL(url);
    if (u.searchParams.get('type') === '1') {
      const offset = Number(u.searchParams.get('offset'));
      return {
        code: 200,
        result: {
          songs: Array.from({ length: offset === 0 ? 20 : 3 }, (_, i) => ({ id: offset + i + 1, name: '歌', artists: [] }))
        }
      };
    }
    return { code: 200, result: { playlists: [] } };
  });
  const page1 = await unknownApp.get('/api/search?platform=ne&q=' + encodeURIComponent('无总数'));
  assert.equal(page1.json.hasMore, true);
  assert.equal(page1.json.nextOffset, 20);
  const page2 = await unknownApp.get('/api/search?platform=ne&q=' + encodeURIComponent('无总数') + '&offset=20');
  assert.equal(page2.json.tracks.length, 3);
  assert.equal(page2.json.hasMore, false);
  assert.equal(page2.json.nextOffset, 23);
});

test('QQ 歌曲搜索分页：page_num/num_per_page 续读，按总数判断，旧接口回退也按页请求', async (t) => {
  const calls = [];
  const playlistCalls = [];
  const trackPayloads = [];
  const midOf = (page, i) => String(page * 100 + i).padStart(14, '0');
  const fetchJson = async (url) => {
    calls.push(String(url));
    if (url.includes('client_music_search_songlist')) {
      playlistCalls.push(url);
      return {
        data: { list: [{ dissid: '7091034030', dissname: '电子派对', song_count: 5, listennum: 1, creator: { name: '测试创建者' }, imgurl: '' }] }
      };
    }
    if (url.includes('fcg_get_diss_by_tag.fcg')) return { data: { list: [] } };
    if (url.includes('musicu.fcg')) {
      const payload = JSON.parse(new URL(url).searchParams.get('data') || '{}');
      const param = payload.req_1.param;
      trackPayloads.push(param);
      if (param.query === '旧接口') {
        return { code: 0, req_1: { code: 0, data: { body: { song: { list: [], totalnum: 0 } } } } };
      }
      const total = 42;
      const page = Number(param.page_num);
      const count = Math.max(0, Math.min(Number(param.num_per_page), total - (page - 1) * 20));
      return {
        code: 0,
        req_1: {
          code: 0,
          data: {
            body: {
              song: {
                list: Array.from({ length: count }, (_, i) => ({
                  mid: midOf(page, i), name: `QQ歌${page}-${i}`, singer: [{ name: '歌手' }]
                }))
              }
            },
            // 真实 QQ 桌面搜索模块把总数放在 meta.sum，song 里只有 list。
            meta: { sum: total }
          }
        }
      };
    }
    if (url.includes('client_search_cp')) {
      const u = new URL(url);
      const p = Number(u.searchParams.get('p'));
      return {
        data: {
          song: {
            totalnum: 22,
            list: Array.from({ length: p === 2 ? 2 : 0 }, (_, i) => ({
              mid: String(9000 + i).padStart(14, '0'), name: `旧接口歌${i}`, singer: [{ name: '歌手' }]
            }))
          }
        }
      };
    }
    throw new Error('unexpected fetchJson: ' + url);
  };
  const app = await startApp(t, fetchJson);

  const first = await app.get('/api/search?platform=qq&q=' + encodeURIComponent('测试'));
  assert.equal(first.status, 200);
  assert.equal(first.json.list.length, 1);
  assert.equal(first.json.tracks.length, 20);
  assert.equal(first.json.tracks[0].id, midOf(1, 0));
  assert.equal(first.json.nextOffset, 20);
  assert.equal(first.json.hasMore, true);
  assert.equal(trackPayloads.at(-1).page_num, 1);
  assert.equal(trackPayloads.at(-1).num_per_page, 20);
  assert.equal(playlistCalls.length, 1);

  const second = await app.get('/api/search?platform=qq&q=' + encodeURIComponent('测试') + '&offset=20');
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.list, []);
  assert.equal(second.json.tracks.length, 20);
  assert.equal(second.json.tracks[0].id, midOf(2, 0));
  assert.equal(second.json.nextOffset, 40);
  assert.equal(second.json.hasMore, true);
  assert.equal(trackPayloads.at(-1).page_num, 2);
  assert.equal(playlistCalls.length, 1, '续读不重复请求 QQ 歌单搜索');

  const third = await app.get('/api/search?platform=qq&q=' + encodeURIComponent('测试') + '&offset=40');
  assert.equal(third.status, 200);
  assert.equal(third.json.tracks.length, 2);
  assert.equal(third.json.nextOffset, 60);
  assert.equal(third.json.hasMore, false);
  assert.equal(trackPayloads.at(-1).page_num, 3);

  // 桌面搜索模块返回空时回退旧接口，仍按 p/n 请求对应页。
  const legacy = await app.get('/api/search?platform=qq&q=' + encodeURIComponent('旧接口') + '&offset=20');
  assert.equal(legacy.status, 200);
  assert.equal(legacy.json.tracks.length, 2);
  assert.equal(legacy.json.tracks[0].id, String(9000).padStart(14, '0'));
  assert.equal(legacy.json.hasMore, false);
  assert.equal(legacy.json.nextOffset, 40);
  const fallbackUrl = calls.filter(u => u.includes('client_search_cp')).at(-1);
  assert.match(fallbackUrl, /[?&]p=2(&|$)/);
  assert.match(fallbackUrl, /[?&]n=20(&|$)/);
});
