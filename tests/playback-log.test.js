'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server/index');
const { createPlaybackLog } = require('../server/playback-log');

function apiRequest({ port, method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathName, method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseLog(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => {
    const match = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} [+-]\d{2}:\d{2} (\S+) (\{.*\})$/.exec(line);
    assert.ok(match, `日志行格式不正确: ${line}`);
    return { event: match[1], data: JSON.parse(match[2]) };
  });
}

async function startHarness(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-playback-log-'));
  const pairCode = '246810';
  let state = {
    ok: true, web: true, known: true, id: '1001', title: '测试歌曲', artist: '测试歌手',
    playing: false, code: 'needs-user-gesture', position: 0, duration: 120,
    autoplayBlocked: true, activated: false
  };
  const platform = {
    id: 'win32', label: '测试平台', chrome: true,
    caps: async () => ({ chrome: true, ne: { webPlayer: true }, qq: {} }),
    neStatus: async () => ({ ...state }),
    neAct: async (action) => {
      if (action === 'play') {
        state = { ...state, playing: true, code: null, autoplayBlocked: false, activated: true, position: 1.25 };
        return {
          ok: true, playing: true, verified: true, officialPlayClick: true, clickCount: 1,
          state: { ...state }
        };
      }
      return { ok: true, playing: state.playing };
    },
    nePlaybackGate: async () => ({ ok: true }),
    playTrack: async id => ({
      ok: false, code: 'playback-restricted', error: '当前曲目受版权限制', id
    }),
    waitForSourceSilent: async () => ({ ok: true }),
    getQueue: async () => ({ ok: true, list: [] }),
    actQueue: async () => ({ ok: true }),
    getMine: async () => ({ ok: true, created: [], subscribed: [] }),
    seek: async () => ({ ok: true }),
    setVolume: async () => ({ ok: true })
  };
  const app = createServer({
    root,
    host: '127.0.0.1',
    port: 0,
    pairCode,
    platform,
    qqWeb: null,
    sourceWatch: false,
    updateCheck: false,
    ...options
  });
  const { port } = await app.start();
  const pair = await apiRequest({ port, method: 'POST', pathName: '/api/pair', body: { code: pairCode } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  const api = (pathName, opt = {}) => apiRequest({
    port, pathName, method: opt.method || 'GET', body: opt.body,
    headers: { 'x-token': token, ...(opt.headers || {}) }
  });
  return {
    root, app, port, token, pairCode, api,
    logFile: path.join(root, 'logs', 'playback.log'),
    setState(next) { state = { ...state, ...next }; },
    async close() {
      await app.close();
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  };
}

test('播放日志记录请求结果与状态变化，不写入令牌、配对码和额外请求字段', async () => {
  const h = await startHarness();
  try {
    const initial = await h.api('/api/state');
    assert.equal(initial.status, 200);
    assert.equal(fs.existsSync(h.logFile), true, '启动后应创建 playback.log');

    const acted = await h.api('/api/act', {
      method: 'POST',
      body: { platform: 'ne', action: 'play', secret: 'do-not-log-me' },
      headers: { Cookie: 'session=top-secret-cookie' }
    });
    assert.equal(acted.status, 200);
    assert.equal(acted.json.ok, true);

    const afterAct = await h.api('/api/state');
    assert.equal(afterAct.status, 200);
    const afterStateCount = parseLog(h.logFile).filter(entry => entry.event === 'state').length;
    await h.api('/api/state');
    await h.api('/api/state');
    assert.equal(parseLog(h.logFile).filter(entry => entry.event === 'state').length, afterStateCount,
      '状态未变化时轮询不应重复写日志');

    const played = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', kind: 'song', id: '555' } });
    assert.equal(played.json.ok, false);
    assert.equal(played.json.code, 'playback-restricted');

    const raw = fs.readFileSync(h.logFile, 'utf8');
    assert.ok(!raw.includes(h.token), '日志不能包含设备令牌');
    assert.ok(!raw.includes(h.pairCode), '日志不能包含配对码');
    assert.ok(!raw.includes('do-not-log-me'), '日志不能包含未列入白名单的请求字段');
    assert.ok(!raw.includes('top-secret-cookie'), '日志不能包含 Cookie');

    const entries = parseLog(h.logFile);
    assert.equal(entries[0].event, 'server-start');
    assert.equal(entries[0].data.os, 'win32');
    assert.equal(entries[0].data.version, require('../package.json').version);

    const actEntry = entries.find(entry => entry.event === 'request' && entry.data.route === '/api/act');
    assert.ok(actEntry, '应记录 /api/act 请求');
    assert.equal(actEntry.data.req.platform, 'ne');
    assert.equal(actEntry.data.req.action, 'play');
    assert.equal(actEntry.data.req.secret, undefined);
    assert.equal(actEntry.data.status, 200);
    assert.equal(actEntry.data.res.ok, true);
    assert.equal(actEntry.data.res.verified, true);
    assert.equal(actEntry.data.res.officialPlayClick, true);
    assert.equal(actEntry.data.res.clickCount, 1);

    const playEntry = entries.find(entry => entry.event === 'request' && entry.data.route === '/api/play');
    assert.ok(playEntry, '应记录 /api/play 失败请求');
    assert.equal(playEntry.data.req.id, '555');
    assert.equal(playEntry.data.res.ok, false);
    assert.equal(playEntry.data.res.code, 'playback-restricted');

    const initialNe = entries.find(entry => entry.event === 'state' && entry.data.source === 'ne' && entry.data.initial === true);
    assert.ok(initialNe, '应记录首次状态');
    assert.equal(initialNe.data.state.code, 'needs-user-gesture');
    const changedNe = entries.find(entry =>
      entry.event === 'state' && entry.data.source === 'ne' && !entry.data.initial &&
      entry.data.changed && entry.data.changed.playing);
    assert.ok(changedNe, '应记录播放状态变化');
    assert.deepEqual(changedNe.data.changed.playing, [false, true]);
    assert.equal(changedNe.data.state.verified, undefined);
    assert.equal(changedNe.data.state.playing, true);
    assert.equal(changedNe.data.state.activated, true);
    assert.equal(changedNe.data.state.position, 1.25);
  } finally {
    await h.close();
  }
});

test('播放日志超过大小后轮换并只保留指定份数', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-playback-rotate-'));
  try {
    const file = path.join(root, 'logs', 'playback.log');
    const log = createPlaybackLog({ file, maxBytes: 300, backups: 2, now: () => new Date(2026, 11, 25, 21, 41, 0) });
    for (let i = 0; i < 12; i++) {
      assert.equal(log.write('request', { i, pad: 'x'.repeat(40) }), true);
    }
    assert.ok(fs.existsSync(file));
    assert.ok(fs.existsSync(file + '.1'));
    assert.ok(fs.existsSync(file + '.2'));
    assert.equal(fs.existsSync(file + '.3'), false);
    const latest = parseLog(file).at(-1);
    assert.equal(latest.event, 'request');
    assert.equal(latest.data.i, 11);
    for (const name of [file, file + '.1', file + '.2']) {
      assert.ok(fs.statSync(name).size < 600, `${name} 轮换后文件大小应受控`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('设置 playbackLog: false 时不创建播放日志', async () => {
  const h = await startHarness({ playbackLog: false });
  try {
    await h.api('/api/state');
    await h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'play' } });
    assert.equal(fs.existsSync(h.logFile), false);
  } finally {
    await h.close();
  }
});
