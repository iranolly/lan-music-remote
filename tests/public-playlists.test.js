'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOfficialShareLink, parseOfficialShortLink } = require('../public/share-link');
const { PlaylistError, playlistNetease, playlistQQ } = require('../server/playlist');
const { ShortLinkError, resolveShortLink } = require('../server/short-link');

function mockFetch(handler) {
  const calls = [];
  const fetchJson = async (url, headers) => {
    calls.push({ url, headers });
    return handler(url, calls.length);
  };
  return { calls, fetchJson };
}

function neDetail(overrides = {}) {
  return {
    code: 200,
    playlist: {
      id: '8303896102', name: 'Public sample', privacy: 0, trackCount: 2,
      trackIds: [{ id: 101 }, { id: 102 }], creator: { nickname: 'creator' },
      ...overrides
    }
  };
}

test('分享链接：只接受两家官方公开格式并提取服务与编号', () => {
  const cases = [
    ['https://music.163.com/playlist?id=8303896102', 'ne', '8303896102'],
    ['https://music.163.com/#/playlist?id=8303896102', 'ne', '8303896102'],
    ['https://music.163.com/m/playlist?id=8303896102', 'ne', '8303896102'],
    ['https://y.music.163.com/m/playlist?id=8303896102', 'ne', '8303896102'],
    ['https://y.qq.com/n/ryqq/playlist/7091034030', 'qq', '7091034030'],
    ['https://y.qq.com/n/ryqq_v2/playlist/7091034030', 'qq', '7091034030'],
    ['https://y.qq.com/n/yqq/playlist/7091034030', 'qq', '7091034030'],
    ['https://i.y.qq.com/n2/m/share/details/taoge.html?id=7091034030', 'qq', '7091034030'],
    ['https://y.qq.com/n/m/detail/taoge/index.html?id=7091034030', 'qq', '7091034030']
  ];
  for (const [url, platform, id] of cases) {
    assert.deepEqual(parseOfficialShareLink(url), { platform, id }, url);
  }
});

test('分享链接：任意地址、非官方格式、歧义编号一律拒绝', () => {
  const rejected = [
    '', '8303896102', 'ftp://music.163.com/playlist?id=8303896102',
    'http://music.163.com/playlist?id=8303896102',
    'https://evil.example/playlist?id=8303896102',
    'https://music.163.com@evil.example/playlist?id=8303896102',
    'https://music.163.com/playlist?id=abc',
    'https://music.163.com/playlist?id=0',
    'https://music.163.com/playlist?id=8303896102&id=8303896103',
    'https://music.163.com/discover/toplist?id=8303896102',
    'https://music.163.com/playlist?id=8303896102#x',
    'https://y.qq.com/n/ryqq/playlist/abc',
    'https://y.qq.com/n/ryqq/playlist/7091034030#x',
    'https://y.qq.com/n/ryqq/playlist/7091034030?id=1',
    'https://y.qq.com/n/ryqq/playlist/7091034030/extra',
    'https://music.163.com:444/playlist?id=8303896102'
  ];
  for (const url of rejected) assert.equal(parseOfficialShareLink(url), null, url);
});

test('官方短链：只识别明确的主机和路径，HTTP 只升级为 HTTPS', () => {
  const cases = [
    ['https://163cn.tv/4JGIGal', { platform: 'ne', url: 'https://163cn.tv/4JGIGal' }],
    ['http://163cn.tv/4JGIGal?x=1', { platform: 'ne', url: 'https://163cn.tv/4JGIGal' }],
    ['https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF',
      { platform: 'qq', url: 'https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF' }],
    ['https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF&from=singlemessage',
      { platform: 'qq', url: 'https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF' }]
  ];
  for (const [url, expected] of cases) assert.deepEqual(parseOfficialShortLink(url), expected, url);

  const rejected = [
    'https://163cn.tv/', 'https://163cn.tv/abc/def', 'https://163cn.tv/abc#x',
    'https://163cn.tv/abc:444', 'https://evil.example/abc',
    'https://c6.y.qq.com/base/fcgi-bin/x?__=abc',
    'https://c6.y.qq.com/base/fcgi-bin/u',
    'https://c6.y.qq.com/base/fcgi-bin/u?__=abc&__=def',
    'https://c6.y.qq.com.evil.example/base/fcgi-bin/u?__=abc'
  ];
  for (const url of rejected) assert.equal(parseOfficialShortLink(url), null, url);
  assert.equal(parseOfficialShortLink('8303896102'), null);
});

test('官方短链：只手动跟随官方跳转，目标必须是公开歌单路径', async () => {
  const calls = [];
  const fetchFn = async (url, opt) => {
    calls.push({ url, opt });
    if (url === 'https://163cn.tv/4JGIGal') {
      return { status: 302, headers: { get: name => name.toLowerCase() === 'location'
        ? 'https://music.163.com/m/playlist?app_version=9.4.85&id=3893496&userid=3040883&dlt=0846&creatorId=3040883' : null } };
    }
    throw new Error('unexpected fetch ' + url);
  };
  assert.deepEqual(await resolveShortLink('https://163cn.tv/4JGIGal', { fetch: fetchFn }), { platform: 'ne', id: '3893496' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.redirect, 'manual');

  const qqCalls = [];
  const qqFetch = async (url, opt) => {
    qqCalls.push({ url, opt });
    if (url === 'https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF') {
      return { status: 302, headers: { get: name => name.toLowerCase() === 'location'
        ? 'https://i.y.qq.com/n2/m/share/details/taoge.html?ADTAG=pc_v17&channelId=10036163&id=9415338764&openinqqmusic=1' : null } };
    }
    throw new Error('unexpected fetch ' + url);
  };
  assert.deepEqual(await resolveShortLink('https://c6.y.qq.com/base/fcgi-bin/u?__=Klaxbc6Bz4vF', { fetch: qqFetch }), { platform: 'qq', id: '9415338764' });
  assert.equal(qqCalls.length, 1);
});

test('官方短链：非官方跳转、非歌单目标、HTTP 跳转和非法短链都拒绝', async () => {
  const base = 'https://163cn.tv/4JGIGal';
  async function reject(location, status = 302) {
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return { status, headers: { get: name => name.toLowerCase() === 'location' ? location : null } };
    };
    await assert.rejects(() => resolveShortLink(base, { fetch: fetchFn }), e => e instanceof ShortLinkError);
    assert.equal(calls, 1, location || String(status));
  }
  await reject('https://evil.example/playlist?id=1');
  await reject('https://music.163.com/song?id=1');
  await reject('http://music.163.com/playlist?id=1');
  await reject('https://y.qq.com/n/ryqq/playlist/1');
  await reject(null);
  await reject('https://music.163.com/playlist?id=1', 200);

  let calls = 0;
  await assert.rejects(() => resolveShortLink('https://evil.example/abc', { fetch: async () => { calls++; } }), e => e instanceof ShortLinkError && e.status === 400);
  assert.equal(calls, 0);
});

test('网易云：公开详情取完整曲目并保持顺序', async () => {
  const { calls, fetchJson } = mockFetch(url => {
    if (url.includes('/api/v6/playlist/detail')) return neDetail();
    return { code: 200, songs: [
      { id: 102, name: 'Second', artists: [{ name: 'B' }], album: { name: 'AB' }, duration: 2000 },
      { id: 101, name: 'First', artists: [{ name: 'A' }], album: { name: 'AA' }, duration: 1000 }
    ] };
  });
  const p = await playlistNetease('8303896102', { fetchJson });
  assert.equal(p.count, 2);
  assert.deepEqual(p.songs.map(s => s.name), ['First', 'Second']);
  assert.equal(p.songs[0].artist, 'A');
  assert.equal(p.songs[0].dur, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url.startsWith('https://music.163.com/')));
});

test('网易云：privacy 非 0 或无法确认公开时拒绝，不追加替代查询', async () => {
  for (const pl of [
    neDetail({ privacy: 1 }).playlist,
    neDetail({ privacy: undefined }).playlist,
    neDetail({ privacy: null }).playlist
  ]) {
    const { calls, fetchJson } = mockFetch(() => ({ code: 200, playlist: pl }));
    await assert.rejects(() => playlistNetease('8303896102', { fetchJson }), e => {
      assert.ok(e instanceof PlaylistError);
      assert.equal(e.status, 403);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('网易云：缺 trackIds、缺曲目、编号不一致都拒绝，不把内嵌前十首当完整', async () => {
  const cases = [
    neDetail({ trackCount: 2, trackIds: undefined }),
    neDetail({ trackCount: 2, trackIds: [{ id: 101 }] }),
    neDetail({ name: '', trackCount: 2, trackIds: [{ id: 101 }, { id: 102 }] }),
    neDetail({ id: '999', trackCount: 2, trackIds: [{ id: 101 }, { id: 102 }] })
  ];
  for (const d of cases) {
    const { fetchJson } = mockFetch(() => d);
    await assert.rejects(() => playlistNetease('8303896102', { fetchJson }), e => e instanceof PlaylistError && e.status === 502);
  }

  const { fetchJson } = mockFetch(url => {
    if (url.includes('/api/v6/playlist/detail')) return neDetail();
    return { code: 200, songs: [{ id: 101, name: 'Only one' }] };
  });
  await assert.rejects(() => playlistNetease('8303896102', { fetchJson }), e => e instanceof PlaylistError && e.code === 'incomplete');
});

test('网易云：上游不可公开/无歌单时拒绝，不访问输入里的其它地址', async () => {
  const { calls, fetchJson } = mockFetch(() => ({ code: 404, message: 'not found' }));
  await assert.rejects(() => playlistNetease('8303896102', { fetchJson }), e => e instanceof PlaylistError && e.status === 404);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith('https://music.163.com/'));
});

test('QQ：公开详情取完整曲目；隐藏 dir_show 2 拒绝且无备用查询', async () => {
  const full = {
    code: 0,
    req_1: { code: 0, data: {
      dirinfo: { id: 7091034030, title: 'Public sample', host_nick: 'creator', songnum: 2, dir_show: 1 },
      songlist: [
        { name: 'First', singer: [{ name: 'A' }], album: { name: 'AA' }, interval: 100, mid: '002cZQWJ4cEjkr' },
        { name: 'Second', singer: [{ name: 'B' }], album: { name: 'AB' }, interval: 200, mid: 'bad!' }
      ]
    } }
  };
  const h = mockFetch(() => full);
  const p = await playlistQQ('7091034030', { fetchJson: h.fetchJson });
  assert.equal(p.count, 2);
  assert.deepEqual(p.songs.map(s => s.name), ['First', 'Second']);
  assert.deepEqual(p.songs.map(s => s.mid), ['002cZQWJ4cEjkr', '']);
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].url.startsWith('https://u.y.qq.com/'));

  const hidden = JSON.parse(JSON.stringify(full));
  hidden.req_1.data.dirinfo.dir_show = 2;
  const h2 = mockFetch(() => hidden);
  await assert.rejects(() => playlistQQ('7091034030', { fetchJson: h2.fetchJson }), e => e instanceof PlaylistError && e.status === 403);
  assert.equal(h2.calls.length, 1);
});

test('QQ：缺曲目/缺 metadata/编号不一致拒绝，不误报完整', async () => {
  const base = {
    code: 0,
    req_1: { code: 0, data: {
      dirinfo: { id: 7091034030, title: 'Public sample', songnum: 2, dir_show: 1 },
      songlist: [{ name: 'Only one', singer: [] }]
    } }
  };
  const cases = [
    base,
    { code: 0, req_1: { code: 0, data: { dirinfo: { id: 7091034030, title: '', songnum: 1, dir_show: 1 }, songlist: [{ name: 'A' }] } } },
    { code: 0, req_1: { code: 0, data: { dirinfo: { id: 999, title: 'Wrong', songnum: 1, dir_show: 1 }, songlist: [{ name: 'A' }] } } },
    { code: 0, req_1: { code: 0, data: { dirinfo: { id: 7091034030, title: 'No show', songnum: 1 }, songlist: [{ name: 'A' }] } } }
  ];
  for (const data of cases) {
    const { calls, fetchJson } = mockFetch(() => data);
    await assert.rejects(() => playlistQQ('7091034030', { fetchJson }), e => e instanceof PlaylistError);
    assert.equal(calls.length, 1);
  }
});

test('非法编号：不发网络请求', async () => {
  const ne = mockFetch(() => { throw new Error('must not fetch'); });
  const qq = mockFetch(() => { throw new Error('must not fetch'); });
  for (const id of ['', '0', '../x', 'abc', 'https://music.163.com/playlist?id=1']) {
    await assert.rejects(() => playlistNetease(id, { fetchJson: ne.fetchJson }), e => e instanceof PlaylistError && e.status === 400);
    await assert.rejects(() => playlistQQ(id, { fetchJson: qq.fetchJson }), e => e instanceof PlaylistError && e.status === 400);
  }
  assert.equal(ne.calls.length + qq.calls.length, 0);
});
