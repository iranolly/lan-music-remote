'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server/index');
const {
  createFakeQQWebAdapter,
  createFakePlatform,
  createMockQQFetchJson,
  QQ_TRACKS
} = require('./qq-web-fakes');

const WARPATH = '002cZQWJ4cEjkr';
const SHANGSHANGQIAN = '004WLnRG0YP1dW';

function apiRequest({ port, host = '127.0.0.1', method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: host,
        port,
        path: pathName,
        method,
        headers: {
          ...(payload !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function startHarness(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-int-'));
  const adapter = options.adapter || (options.withAdapter === false ? null : createFakeQQWebAdapter(options.adapterOptions));
  const fakePlatform = createFakePlatform(options.platformOptions);
  if (typeof options.configurePlatform === 'function') options.configurePlatform(fakePlatform);
  const upstream = createMockQQFetchJson(options.tracks || QQ_TRACKS);
  const env = options.env || {
    QQ_WEB_ENABLED: '1',
    QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-web-profile'
  };
  const appServer = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '135790',
    platform: fakePlatform.platform,
    fetchJson: upstream.fetchJson,
    env,
    qqWebAdapter: adapter || undefined,
    ...(options.serverOptions || {}),
    ...(options.qqWebAdapterOptions || {})
  });
  const { port } = await appServer.start();
  const pair = await apiRequest({
    port,
    method: 'POST',
    pathName: '/api/pair',
    body: { code: '135790' }
  });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  const api = (pathName, opt = {}) => apiRequest({
    port,
    pathName,
    method: opt.method || 'GET',
    body: opt.body === undefined ? null : opt.body,
    headers: { 'x-token': token }
  });
  return {
    server: appServer,
    adapter,
    platform: fakePlatform.platform,
    platformCalls: fakePlatform.calls,
    upstream,
    port,
    token,
    api,
    tmpDir,
    async close() {
      try {
        await appServer.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  };
}

function findLastCall(calls, method) {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].method === method) return calls[i];
  }
  return null;
}

function countCalls(calls, method, predicate) {
  return calls.filter((c) => c.method === method && (!predicate || predicate(c))).length;
}

test('QQ 网页集成：专用窗口不可用时拒绝播放，旧客户端与导入路由已移除', async () => {
  const h = await startHarness({ withAdapter: false, env: {} });
  try {
    const state = await h.api('/api/state');
    assert.equal(state.status, 200);
    assert.equal(state.json.qq.running, false);

    const play = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(play.status, 501);
    assert.equal(play.json.code, 'unsupported');
    assert.equal(countCalls(h.platformCalls, 'playPlaylist'), 0);

    for (const path of ['/api/client', '/api/import', '/api/playlist/import']) {
      const result = await h.api(path, { method: 'POST', body: {} });
      assert.equal(result.status, 404);
    }
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：显式开启但未配置专用浏览器目录时明确报错，不回落旧路径', async () => {
  const h = await startHarness({
    withAdapter: false,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_PROFILE_DIR: '' }
  });
  try {
    const caps = await h.api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.qq.webPlayer, true);
    assert.equal(caps.json.qq.trackPlay, false);
    assert.equal(caps.json.qqWeb.enabled, true);
    assert.equal(caps.json.qqWeb.defaultEnabled, false);
    assert.equal(caps.json.qqWeb.ready, false);
    assert.equal(caps.json.qqWeb.code, 'profile-required');
    assert.equal(caps.json.qqWeb.capabilities.fallbackToNetease, false);
    assert.equal(JSON.stringify(caps.json).includes('C:\\'), false);

    const state = await h.api('/api/state?force=1');
    assert.equal(state.status, 200);
    assert.equal(state.json.qq.web, true);
    assert.equal(state.json.qq.ok, false);
    assert.equal(state.json.qq.code, 'profile-required');

    const play = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(play.status, 503);
    assert.equal(play.json.ok, false);
    assert.equal(play.json.code, 'profile-required');
    assert.equal(play.json.selected, false);
    assert.equal(play.json.playing, false);
    assert.equal(countCalls(h.platformCalls, 'playPlaylist'), 0);
    assert.equal(countCalls(h.platformCalls, 'neAct'), 0);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：能力声明、官方 MID 歌单、播放/进度/暂停恢复/切歌与旧路径隔离', async () => {
  const h = await startHarness({ adapterOptions: { autoAdvance: true } });
  try {
    const caps = await h.api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.qq.webPlayer, true);
    assert.equal(caps.json.qq.trackPlay, true);
    assert.equal(caps.json.qq.playlistPlay, true);
    assert.equal(caps.json.qq.seek, true);
    assert.equal(caps.json.qq.queue, true);
    assert.equal(caps.json.qq.mode, true);
    assert.equal(caps.json.qqWeb.enabled, true);
    assert.equal(caps.json.qqWeb.defaultEnabled, false);
    assert.equal(caps.json.qqWeb.ready, true);
    assert.equal(caps.json.qqWeb.capabilities.fallbackToNetease, false);
    assert.equal(caps.json.qqWeb.capabilities.seek, true);
    assert.equal(caps.json.qqWeb.capabilities.mode, true);
    assert.equal(caps.json.qqWeb.capabilities.queue, true);
    assert.equal(caps.json.qqWeb.capabilities.accountPlaylists, true);
    assert.equal(JSON.stringify(caps.json).includes('C:\\'), false);

    const idle = await h.api('/api/state?force=1');
    assert.equal(idle.status, 200);
    assert.equal(idle.json.qq.web, true);
    assert.equal(idle.json.qq.ok, true);
    assert.equal(idle.json.qq.known, false);
    assert.equal(idle.json.qq.code, 'no-track');
    assert.equal(idle.json.qq.playing, false);
    assert.equal(idle.json.qq.transport, false);
    assert.equal(countCalls(h.adapter.calls, 'select'), 0);

    const pl = await h.api('/api/playlist?platform=qq&id=7091034030');
    assert.equal(pl.status, 200);
    assert.deepEqual(pl.json.playlist.songs.map((s) => s.mid), [WARPATH, SHANGSHANGQIAN, '']);

    // 网易云先处于播放中；选 QQ 歌曲前必须先暂停并复核。
    h.platform.setNePlaying(true);
    h.platform.setNePauseFail(false);
    h.adapter.setAutoAdvance(true);
    const beforePlayCalls = h.platformCalls.length;
    const beforeAdapterCalls = h.adapter.calls.length;
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(played.status, 200);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.source, 'qq-web');
    assert.equal(played.json.mode, 'play');
    assert.equal(played.json.selected, true);
    assert.equal(played.json.playing, true);
    assert.equal(played.json.verified, true);
    assert.equal(played.json.title, 'Warpath');
    assert.equal(played.json.artist, 'MIKS');
    assert.equal(played.json.mid, WARPATH);
    assert.equal(played.json.track.mid, WARPATH);
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(countCalls(h.platformCalls, 'playPlaylist'), 0);

    const playPlatformCalls = h.platformCalls.slice(beforePlayCalls);
    assert.deepEqual(
      playPlatformCalls.map((c) => c.method).filter((m) => m === 'neStatus' || m === 'neAct'),
      ['neStatus', 'neAct', 'neStatus']
    );
    assert.equal(playPlatformCalls.find((c) => c.method === 'neAct').action, 'pause');
    const playAdapterCalls = h.adapter.calls.slice(beforeAdapterCalls).filter((c) => ['select', 'act'].includes(c.method));
    assert.deepEqual(playAdapterCalls.map((c) => c.method === 'select' ? `select:${c.mid}` : `act:${c.action}`), [
      `select:${WARPATH}`,
      'act:play'
    ]);
    const queueSelectCall = playAdapterCalls.find((c) => c.method === 'select');
    assert.equal(queueSelectCall.hasQueue, true, '公开歌单应把官网队列上下文交给可见播放器');
    assert.equal(queueSelectCall.queueLength, 2);

    const state1 = await h.api('/api/state?force=1');
    assert.equal(state1.status, 200);
    assert.equal(state1.json.qq.web, true);
    assert.equal(state1.json.qq.playing, true);
    assert.equal(state1.json.qq.title, 'Warpath');
    assert.equal(state1.json.qq.transport, true);
    assert.equal(state1.json.ne.playing, false);
    const pos1 = state1.json.qq.position;
    const state2 = await h.api('/api/state?force=1');
    const pos2 = state2.json.qq.position;
    assert.ok(pos2 > pos1, `模拟进度应连续推进：${pos1} -> ${pos2}`);

    const paused = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'pause' } });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.ok, true);
    assert.equal(paused.json.playing, false);
    assert.equal(paused.json.status, 'Paused');
    assert.equal(paused.json.transport, true);

    const resumed = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'toggle' } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.ok, true);
    assert.equal(resumed.json.playing, true);
    assert.equal(h.platform.isNePlaying(), false);

    const next = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'next' } });
    assert.equal(next.status, 200);
    assert.equal(next.json.ok, true);
    assert.equal(next.json.switched, true);
    assert.equal(next.json.mid, SHANGSHANGQIAN);
    assert.equal(next.json.title, '上上签');
    assert.equal(next.json.artist, '幸儿ECHASL');
    assert.equal(next.json.playing, true);

    const prev = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'prev' } });
    assert.equal(prev.status, 200);
    assert.equal(prev.json.ok, true);
    assert.equal(prev.json.title, 'Warpath');
    assert.equal(prev.json.mid, WARPATH);

    const latest = await h.api('/api/state?force=1');
    assert.equal(latest.json.qq.playing, true);
    assert.equal(latest.json.ne.playing, false);
  } finally {
    await h.close();
  }
  assert.equal(h.adapter.isClosed(), true);
  assert.ok(countCalls(h.adapter.calls, 'close') >= 1);
});

test('QQ 网页集成：自动播放拦截、登录、缺失 MID、选择失败与恢复都如实返回', async () => {
  const h = await startHarness();
  try {
    // 1) 自动播放拦截：已选中但未播放，不能报成功。
    h.adapter.setSelectFailure(SHANGSHANGQIAN, {
      code: 'needs-user-gesture',
      error: '浏览器要求先在官网页面手动点一次播放'
    });
    h.platform.setNePlaying(true);
    const blocked = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.source, 'qq-web');
    assert.equal(blocked.json.selected, true);
    assert.equal(blocked.json.playing, false);
    assert.equal(blocked.json.verified, false);
    assert.equal(blocked.json.transport, false);
    assert.equal(blocked.json.code, 'needs-user-gesture');
    assert.match(blocked.json.error, /点一次播放/);
    assert.equal(blocked.json.title, '上上签');
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(countCalls(h.adapter.calls, 'act', (c) => c.action === 'play'), 0);
    const blockedState = await h.api('/api/state?force=1');
    assert.equal(blockedState.json.qq.web, true);
    assert.equal(blockedState.json.qq.code, 'needs-user-gesture');
    assert.equal(blockedState.json.qq.playing, false);
    assert.equal(blockedState.json.qq.transport, false);
    assert.equal(blockedState.json.qq.title, '上上签');
    assert.equal(blockedState.json.ne.playing, false);

    // 2) 选择返回 ok=true 但带登录提示，也不能调用播放或谎报成功。
    h.adapter.setSelectFailure(WARPATH, {
      code: 'login-required',
      error: '需要在专用浏览器中登录 QQ 音乐'
    });
    const login = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(login.status, 409);
    assert.equal(login.json.ok, false);
    assert.equal(login.json.selected, true);
    assert.equal(login.json.playing, false);
    assert.equal(login.json.code, 'login-required');
    assert.match(login.json.error, /登录/);
    assert.equal(countCalls(h.adapter.calls, 'act', (c) => c.action === 'play'), 0);

    // 3) 缺少官方 MID：在暂停网易云和操作浏览器之前拒绝。
    h.adapter.clearSelectFailures();
    h.adapter.clearBlocked();
    h.platform.setNePlaying(true);
    const selectsBefore = countCalls(h.adapter.calls, 'select');
    const neActsBefore = countCalls(h.platformCalls, 'neAct');
    const missing = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 2 }
    });
    assert.equal(missing.status, 422);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.code, 'missing-mid');
    assert.equal(missing.json.selected, false);
    assert.equal(missing.json.playing, false);
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectsBefore);
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActsBefore);

    // 4) 浏览器启动失败：明确失败；随后恢复选择并播放成功。
    h.adapter.setSelectFailure(WARPATH, {
      ok: false,
      running: false,
      code: 'browser-start-failed',
      error: '专用浏览器启动失败'
    });
    const failed = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.selected, false);
    assert.equal(failed.json.code, 'browser-start-failed');
    assert.match(failed.json.error, /启动失败/);
    const failedState = await h.api('/api/state?force=1');
    assert.equal(failedState.json.qq.web, true);
    assert.equal(failedState.json.qq.ok, false);
    assert.equal(failedState.json.qq.code, 'browser-start-failed');
    assert.equal(failedState.json.qq.playing, false);

    h.adapter.clearSelectFailures();
    h.platform.setNePlaying(true);
    const recovered = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.json.ok, true);
    assert.equal(recovered.json.playing, true);
    assert.equal(recovered.json.title, 'Warpath');

    // 5) 状态读回断线时明确失败，不显示播放中。
    h.adapter.setDisconnected(true);
    const offline = await h.api('/api/state?force=1');
    assert.equal(offline.json.qq.web, true);
    assert.equal(offline.json.qq.ok, false);
    assert.equal(offline.json.qq.code, 'browser-disconnected');
    assert.equal(offline.json.qq.playing, false);

    // 恢复连接后按实际读回恢复状态，不伪造额外播放器。
    h.adapter.setDisconnected(false);
    const backOnline = await h.api('/api/state?force=1');
    assert.equal(backOnline.json.qq.web, true);
    assert.equal(backOnline.json.qq.ok, true);
    assert.equal(backOnline.json.qq.playing, true);
    assert.equal(backOnline.json.qq.title, 'Warpath');
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：配置未就绪时先拒绝，不暂停网易云也不调用浏览器', async () => {
  const h = await startHarness({ adapterOptions: { profileConfigured: false } });
  try {
    h.platform.setNePlaying(true);
    const play = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(play.status, 503);
    assert.equal(play.json.ok, false);
    assert.equal(play.json.code, 'profile-required');
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(countCalls(h.adapter.calls, 'select'), 0);
    assert.equal(countCalls(h.platformCalls, 'neAct'), 0);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：双音源切换互斥、暂停失败保留一致状态、队列/网易云切入均先暂停对方', async () => {
  const h = await startHarness();
  try {
    // 记录调用顺序，验证关键暂停动作先于另一音源动作。
    const events = [];
    const adapter = h.adapter;
    const platform = h.platform;
    const origSelect = adapter.select;
    const origAct = adapter.act;
    const origNeAct = platform.neAct;
    const origNeStatus = platform.neStatus;
    const origActQueue = platform.actQueue;
    const origPlayPlaylist = platform.playPlaylist;
    adapter.select = async (mid) => { events.push(`qqSelect:${mid}`); return origSelect(mid); };
    adapter.act = async (action) => { events.push(`qqAct:${action}`); return origAct(action); };
    platform.neAct = async (action) => { events.push(`neAct:${action}`); return origNeAct(action); };
    platform.neStatus = async () => { events.push('neStatus'); return origNeStatus(); };
    platform.actQueue = async (action, payload) => { events.push(`neQueue:${action}`); return origActQueue(action, payload); };
    platform.playPlaylist = async (...args) => { events.push(`nePlayPlaylist:${args[0]}`); return origPlayPlaylist(...args); };

    // 起点：网易云在播放，点 QQ 歌曲 -> 先暂停网易云，再选 QQ 并确认播放。
    platform.setNePlaying(true);
    const first = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(first.status, 200);
    assert.equal(first.json.playing, true);
    assert.equal(platform.isNePlaying(), false);
    const pauseNeIndex = events.indexOf('neAct:pause');
    const qqSelectIndex = events.indexOf(`qqSelect:${WARPATH}`);
    assert.ok(pauseNeIndex >= 0 && qqSelectIndex > pauseNeIndex);

    // 从 QQ 切到网易云 toggle：先暂停 QQ，再执行网易云动作。
    events.length = 0;
    const toNe = await h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'toggle' } });
    assert.equal(toNe.status, 200);
    assert.equal(toNe.json.ok, true);
    assert.equal(platform.isNePlaying(), true);
    const pauseQqIndex = events.indexOf('qqAct:pause');
    const neToggleIndex = events.indexOf('neAct:toggle');
    assert.ok(pauseQqIndex >= 0 && neToggleIndex > pauseQqIndex);
    const afterSwitch = await h.api('/api/state?force=1');
    assert.equal(afterSwitch.json.qq.playing, false);
    assert.equal(afterSwitch.json.ne.playing, true);

    // 从网易云切回 QQ，再暂停 QQ 自身；此时模拟网易云暂停失败。
    events.length = 0;
    const second = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(second.status, 200);
    assert.equal(platform.isNePlaying(), false);
    events.length = 0;
    platform.setNePlaying(true);
    platform.setNePauseFail(true);
    const selectsBefore = countCalls(adapter.calls, 'select');
    const blockedByNe = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 1 } });
    assert.equal(blockedByNe.status, 409);
    assert.equal(blockedByNe.json.ok, false);
    assert.equal(blockedByNe.json.code, 'pause-other-source-failed');
    assert.equal(blockedByNe.json.selected, false);
    assert.equal(countCalls(adapter.calls, 'select'), selectsBefore);
    assert.equal(platform.isNePlaying(), true);
    // 之前 QQ 仍在播放；请求被拒后没有 start 新歌，但两边都不应被误报为成功切换。
    assert.equal(events.includes('qqSelect:004WLnRG0YP1dW'), false);

    // 恢复：先暂停 QQ，模拟网易云网页状态不可确认。
    await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'pause' } });
    platform.setNePauseFail(false);
    platform.setNeUnverifiable(true);
    const selectsBefore2 = countCalls(adapter.calls, 'select');
    const unresponsive = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(unresponsive.status, 409);
    assert.equal(unresponsive.json.code, 'other-source-unverified');
    assert.equal(countCalls(adapter.calls, 'select'), selectsBefore2);
    platform.setNeUnverifiable(false);
    platform.setNePlaying(false);

    // 正常播放 QQ 后，网易云动作前若无法暂停 QQ，则取消网易云动作。
    const playingAgain = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(playingAgain.status, 200);
    adapter.setPauseFail(true);
    events.length = 0;
    const neBlocked = await h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'toggle' } });
    assert.equal(neBlocked.status, 409);
    assert.equal(neBlocked.json.code, 'pause-other-source-failed');
    assert.equal(platform.isNePlaying(), false);
    assert.equal(events.includes('neAct:toggle'), false);
    const stateAfterFailure = await h.api('/api/state?force=1');
    assert.equal(stateAfterFailure.json.qq.playing, true);
    assert.equal(stateAfterFailure.json.ne.playing, false);
    adapter.setPauseFail(false);

    // 队列 play 也先暂停 QQ；add-next 不应暂停 QQ。
    events.length = 0;
    const queuePlay = await h.api('/api/queue', {
      method: 'POST',
      body: { action: 'play', index: 0, track: { id: 101, name: 'Track One' } }
    });
    assert.equal(queuePlay.status, 200);
    assert.equal(queuePlay.json.ok, true);
    assert.equal(platform.isNePlaying(), true);
    const queueQqPauseIndex = events.indexOf('qqAct:pause');
    const queueNePlayIndex = events.indexOf('neQueue:play');
    assert.ok(queueQqPauseIndex >= 0 && queueNePlayIndex > queueQqPauseIndex);

    const playQqAgain = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(playQqAgain.status, 200);
    adapter.calls.length = 0;
    events.length = 0;
    const addNext = await h.api('/api/queue', {
      method: 'POST',
      body: { action: 'add-next', track: { id: 202, name: 'Track Two' } }
    });
    assert.equal(addNext.status, 200);
    assert.equal(addNext.json.ok, true);
    assert.equal(countCalls(adapter.calls, 'act', (c) => c.action === 'pause'), 0);
    const addNextState = await h.api('/api/state?force=1');
    assert.equal(addNextState.json.qq.playing, true);

    // 网易云歌单播放也先暂停 QQ。
    // 先让网易云处于暂停状态，再调用 /api/play?platform=ne。
    events.length = 0;
    const nePlaylist = await h.api('/api/play', { method: 'POST', body: { platform: 'ne', id: '8801' } });
    assert.equal(nePlaylist.status, 200);
    assert.equal(nePlaylist.json.ok, true);
    assert.equal(platform.isNePlaying(), true);
    const playlistQqPauseIndex = events.indexOf('qqAct:pause');
    const playlistNeIndex = events.indexOf('nePlayPlaylist:ne');
    assert.ok(playlistQqPauseIndex >= 0 && playlistNeIndex > playlistQqPauseIndex);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：官网自然首播或外部恢复时自动消除双响，暂停失败回退保留原音源', async () => {
  const h = await startHarness({
    adapterOptions: { visible: true },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' }
  });
  try {
    // 1) 网易云在播放，QQ 未播放；模拟用户在官网窗口直接选歌并自然点播（不经过手机接口）。
    h.platform.setNePlaying(true);
    const baseline = await h.api('/api/state?force=1');
    assert.equal(baseline.json.qq.playing, false);
    assert.equal(baseline.json.ne.playing, true);
    const nePausesBefore = countCalls(h.platformCalls, 'neAct', (c) => c.action === 'pause');
    h.adapter.setUserActivated(true);
    const directSelect = await h.adapter.select(WARPATH);
    assert.equal(directSelect.selected, true);
    const directPlay = await h.adapter.act('play');
    assert.equal(directPlay.playing, true);
    assert.equal(directPlay.verified, true);
    assert.equal(h.platform.isNePlaying(), true, '模拟外部自然首播时两边实际同时在播');
    const afterNatural = await h.api('/api/state?force=1');
    assert.equal(afterNatural.json.qq.playing, true);
    assert.equal(afterNatural.json.qq.firstPlayRequired, false);
    assert.equal(afterNatural.json.ne.playing, false);
    assert.equal(h.platform.isNePlaying(), false, '检测到官网自然首播后应先暂停网易云，不能双响');
    assert.equal(afterNatural.json.qq.playing && afterNatural.json.ne.playing, false);
    assert.equal(countCalls(h.platformCalls, 'neAct', (c) => c.action === 'pause'), nePausesBefore + 1);

    // 2) 反向：QQ 正在播放时，网易云被外部开始播放；应保留网易云并暂停 QQ。
    h.platform.setNePlaying(true);
    const qqPausesBefore = countCalls(h.adapter.calls, 'act', (c) => c.action === 'pause');
    const afterNeStarted = await h.api('/api/state?force=1');
    assert.equal(afterNeStarted.json.ne.playing, true);
    assert.equal(afterNeStarted.json.qq.playing, false);
    assert.equal(h.platform.isNePlaying(), true, '保留刚被外部开始的网易云');
    assert.equal(countCalls(h.adapter.calls, 'act', (c) => c.action === 'pause'), qqPausesBefore + 1);
    assert.equal(afterNeStarted.json.qq.playing && afterNeStarted.json.ne.playing, false);

    // 3) 优先暂停网易云失败时，回退暂停 QQ，保留原网易云，仍然不能双响。
    h.platform.setNePlaying(true);
    const naturalAgain = await h.adapter.act('play');
    assert.equal(naturalAgain.playing, true);
    assert.equal(h.platform.isNePlaying(), true, '测试准备：再次同时播放');
    h.platform.setNePauseFail(true);
    const afterFallback = await h.api('/api/state?force=1');
    assert.equal(afterFallback.json.qq.playing, false);
    assert.equal(afterFallback.json.ne.playing, true);
    assert.equal(h.platform.isNePlaying(), true, '无法暂停网易云时回归原音源，不保留新开始的 QQ');
    assert.equal(afterFallback.json.qq.playing && afterFallback.json.ne.playing, false);
    h.platform.setNePauseFail(false);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：官网自然首播时若网易云状态无法确认，先暂停 QQ 保留原音源', async () => {
  const h = await startHarness({
    adapterOptions: { visible: true },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' }
  });
  try {
    h.platform.setNePlaying(true);
    h.platform.setNeUnverifiable(true);
    const baseline = await h.api('/api/state?force=1');
    assert.equal(baseline.json.ne.known, false);
    assert.equal(baseline.json.qq.playing, false);
    h.adapter.setUserActivated(true);
    await h.adapter.select(WARPATH);
    const directPlay = await h.adapter.act('play');
    assert.equal(directPlay.playing, true);
    const after = await h.api('/api/state?force=1');
    assert.equal(after.json.qq.playing, false, '无法确认网易云已停时，不保留新开始的 QQ');
    assert.notEqual(after.json.qq.code, 'login-required');
    assert.equal(h.platform.isNePlaying(), true, '原网易云状态不被破坏');
    assert.equal(after.json.qq.playing && h.platform.isNePlaying(), false);
    h.platform.setNeUnverifiable(false);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：有界面后台监视器在手机未轮询时也消除官网自然首播双响', async () => {
  const h = await startHarness({
    adapterOptions: { visible: true },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { sourceWatchIntervalMs: 40 }
  });
  try {
    h.platform.setNePlaying(true);
    const baseline = await h.api('/api/state?force=1');
    assert.equal(baseline.json.qq.playing, false);
    assert.equal(baseline.json.ne.playing, true);
    const nePausesBefore = countCalls(h.platformCalls, 'neAct', (c) => c.action === 'pause');
    h.adapter.setUserActivated(true);
    await h.adapter.select(WARPATH);
    const directPlay = await h.adapter.act('play');
    assert.equal(directPlay.playing, true);
    assert.equal(h.platform.isNePlaying(), true);
    // 不再调用 /api/state；等待后台监视器自行读回并暂停网易云。
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && h.platform.isNePlaying()) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(h.platform.isNePlaying(), false, '后台监视器应在未轮询手机页面时也暂停网易云，避免双响');
    assert.equal(countCalls(h.platformCalls, 'neAct', (c) => c.action === 'pause'), nePausesBefore + 1);
    const state = await h.api('/api/state?force=1');
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：快捷并发请求串行处理、最终状态一致且关闭只执行一次', async () => {
  const h = await startHarness();
  try {
    h.platform.setNePlaying(false);
    h.adapter.setSelectDelay(25);
    const [r1, r2] = await Promise.all([
      h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } }),
      h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 1 } })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.json.ok, true);
    assert.equal(r2.json.ok, true);
    const selected = h.adapter.calls.filter((c) => c.method === 'select').map((c) => c.mid);
    assert.deepEqual(selected, [WARPATH, SHANGSHANGQIAN]);
    const state = await h.api('/api/state?force=1');
    assert.equal(state.json.qq.title, '上上签');
    assert.equal(state.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(state.json.qq.playing, true);
    assert.equal(state.json.ne.playing, false);
  } finally {
    await h.close();
  }
  const closeCount = countCalls(h.adapter.calls, 'close');
  assert.equal(closeCount, 1);
  await h.server.close();
  assert.equal(countCalls(h.adapter.calls, 'close'), 1);
});

test('QQ 网页集成：并发的 QQ 播放与网易云播控不会同时播放两边', async () => {
  const h = await startHarness();
  try {
    h.platform.setNePlaying(true);
    h.adapter.setSelectDelay(25);
    const [qqPlay, neToggle] = await Promise.all([
      h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } }),
      h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'toggle' } })
    ]);
    assert.equal(qqPlay.status, 200);
    assert.equal(qqPlay.json.ok, true);
    assert.equal(neToggle.status, 200);
    assert.equal(neToggle.json.ok, true);
    const state = await h.api('/api/state?force=1');
    assert.equal(state.json.qq.playing && state.json.ne.playing, false);
    assert.equal(state.json.qq.playing || state.json.ne.playing, true);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：有界面模式未启动时明确提示，不暂停网易云、不回落旧路径', async () => {
  const calls = [];
  const offlineAdapter = {
    async caps() {
      return {
        adapter: 'qq-web',
        visible: true,
        playerRunning: false,
        profileConfigured: true,
        profileSafe: true,
        available: true,
        code: 'player-not-running',
        error: '请先在电脑上启动专用有界面 QQ 播放器',
        capabilities: { fallbackToNetease: false }
      };
    },
    async select(mid) { calls.push(['select', mid]); return { ok: false, code: 'player-not-running', error: '未启动' }; },
    async status() { calls.push(['status']); return { ok: false, code: 'player-not-running', error: '未启动' }; },
    async act(action) { calls.push(['act', action]); return { ok: false, code: 'player-not-running', error: '未启动' }; },
    async close() { calls.push(['close']); return { ok: true }; },
    diagnostics() { return { connected: false, playerRunning: false }; }
  };
  const h = await startHarness({
    adapter: offlineAdapter,
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' }
  });
  try {
    const caps = await h.api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.qq.webPlayer, true);
    assert.equal(caps.json.qq.trackPlay, false);
    assert.equal(caps.json.qqWeb.ready, false);
    assert.equal(caps.json.qqWeb.code, 'player-not-running');
    assert.equal(caps.json.qqWeb.playerMode, 'visible');
    assert.equal(caps.json.qqWeb.entryRequired, true);
    assert.match(caps.json.notes.qqWeb, /有界面播放器/);
    const state = await h.api('/api/state?force=1');
    assert.equal(state.status, 200);
    assert.equal(state.json.qq.web, true);
    assert.equal(state.json.qq.ok, false);
    assert.equal(state.json.qq.code, 'player-not-running');
    assert.match(state.json.qq.error, /启动专用有界面/);
    h.platform.setNePlaying(true);
    const play = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(play.status, 503);
    assert.equal(play.json.ok, false);
    assert.equal(play.json.code, 'player-not-running');
    assert.equal(play.json.source, 'qq-web');
    assert.equal(h.platform.isNePlaying(), true, '未启动播放器时不得先暂停网易云');
    assert.equal(countCalls(h.platformCalls, 'neAct'), 0);
    assert.equal(calls.filter((c) => c[0] === 'select').length, 0);
    assert.equal(countCalls(h.platformCalls, 'playPlaylist'), 0);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：登录引导、过期重登、个人歌单/队列/进度/模式接口与未登录不暂停网易云', async () => {
  const h = await startHarness({
    adapterOptions: { visible: true, loggedIn: false, userActivated: false },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' }
  });
  try {
    const caps = await h.api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.qq.webPlayer, true);
    assert.equal(caps.json.qq.seek, true);
    assert.equal(caps.json.qq.mode, true);
    assert.equal(caps.json.qq.queue, true);
    assert.equal(caps.json.qq.accountPlaylists, true);
    assert.equal(caps.json.qqWeb.login, 'logged-out');
    assert.equal(caps.json.qqWeb.defaultEnabled, false);

    // 未登录：明确状态与登录提示，不把页面当作正在播放。
    const loggedOut = await h.api('/api/state?force=1');
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.json.qq.web, true);
    assert.equal(loggedOut.json.qq.ok, false);
    assert.equal(loggedOut.json.qq.loggedIn, false);
    assert.equal(loggedOut.json.qq.loginRequired, true);
    assert.equal(loggedOut.json.qq.code, 'login-required');
    assert.equal(loggedOut.json.qq.playing, false);
    assert.match(loggedOut.json.qq.error, /登录/);

    // 未登录时所有 QQ 操作明确要求登录；网易云在播时不得先被暂停，也不得选择歌曲。
    h.platform.setNePlaying(true);
    const beforeNe = countCalls(h.platformCalls, 'neAct');
    const beforeSelect = countCalls(h.adapter.calls, 'select');
    const playDenied = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(playDenied.status, 409);
    assert.equal(playDenied.json.code, 'login-required');
    assert.equal(playDenied.json.selected, false);
    assert.equal(playDenied.json.playing, false);
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(countCalls(h.platformCalls, 'neAct'), beforeNe);
    assert.equal(countCalls(h.adapter.calls, 'select'), beforeSelect);

    const toggleDenied = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'toggle' } });
    assert.equal(toggleDenied.status, 409);
    assert.equal(toggleDenied.json.code, 'login-required');
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(countCalls(h.platformCalls, 'neAct'), beforeNe);

    const mineDenied = await h.api('/api/mine?platform=qq');
    assert.equal(mineDenied.status, 409);
    assert.equal(mineDenied.json.code, 'login-required');
    assert.equal(mineDenied.json.created.length, 0);
    const accountPlDenied = await h.api('/api/playlist?platform=qq&account=1&id=9821809044');
    assert.equal(accountPlDenied.status, 409);
    assert.equal(accountPlDenied.json.code, 'login-required');
    const queueDenied = await h.api('/api/queue?platform=qq');
    assert.equal(queueDenied.status, 409);
    assert.equal(queueDenied.json.code, 'login-required');
    const seekDenied = await h.api('/api/seek', { method: 'POST', body: { platform: 'qq', position: 10 } });
    assert.equal(seekDenied.status, 409);
    assert.equal(seekDenied.json.code, 'login-required');
    const modeDenied = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'mode' } });
    assert.equal(modeDenied.json.ok, false);
    assert.equal(modeDenied.json.code, 'login-required');

    // 模拟用户在官网自然登录：自动识别并显示首次播放单独提示，不再要求重复登录。
    h.adapter.setLoggedIn(true);
    const afterLogin = await h.api('/api/state?force=1');
    assert.equal(afterLogin.status, 200);
    assert.equal(afterLogin.json.qq.loggedIn, true);
    assert.equal(afterLogin.json.qq.loginRequired, false);
    assert.equal(afterLogin.json.qq.firstPlayRequired, true);
    assert.equal(afterLogin.json.qq.code, 'no-track');
    assert.equal(afterLogin.json.qq.playMode, 0);
    assert.equal((await h.api('/api/caps')).json.qqWeb.login, 'logged-in');

    // 登录后无需先播放即可切换官网模式；读回不一致报错。
    const mode1 = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'mode' } });
    assert.equal(mode1.status, 200);
    assert.equal(mode1.json.ok, true);
    assert.equal(mode1.json.playMode, 1);
    assert.equal(mode1.json.playModeText, '单曲循环');
    assert.equal(h.adapter.calls.some((c) => c.method === 'act' && c.action === 'mode'), true);
    h.adapter.setModeFail(true);
    const modeFail = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'mode' } });
    assert.equal(modeFail.json.ok, false);
    assert.equal(modeFail.json.code, 'mode-not-changed');
    h.adapter.setModeFail(false);
    const mode2 = await h.api('/api/act', { method: 'POST', body: { platform: 'qq', action: 'mode' } });
    assert.equal(mode2.json.ok, true);
    assert.equal(mode2.json.playMode, 2);

    // 个人歌单列表/详情：返回账号歌单普通字段，内部原始队列字段不可枚举、不泄露。
    const mine = await h.api('/api/mine?platform=qq');
    assert.equal(mine.status, 200);
    assert.equal(mine.json.ok, true);
    assert.equal(mine.json.loggedIn, true);
    assert.equal(mine.json.created.length, 2);
    assert.equal(mine.json.subscribed.length, 1);
    assert.equal(mine.json.created.every((x) => x.account === true), true);
    assert.equal(JSON.stringify(mine.json).includes('Cookie'), false);

    const accountPl = await h.api('/api/playlist?platform=qq&account=1&id=9821809044');
    assert.equal(accountPl.status, 200, accountPl.text);
    assert.equal(accountPl.json.ok, true);
    assert.equal(accountPl.json.account, true);
    assert.equal(accountPl.json.playlist.count, 2);
    assert.deepEqual(accountPl.json.playlist.songs.map((s) => s.mid), [WARPATH, SHANGSHANGQIAN]);
    assert.equal(Object.prototype.propertyIsEnumerable.call(accountPl.json.playlist, 'rawSongs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(accountPl.json.playlist, 'rawSongs'), false);
    assert.equal(JSON.stringify(accountPl.json).includes('rawSongs'), false);
    const badAccountId = await h.api('/api/playlist?platform=qq&account=1&id=../../x');
    assert.equal(badAccountId.status, 400);
    assert.equal(badAccountId.json.code, 'invalid-id');

    // QQ 队列只来自 QQ 页，绝不混入网易云队列（当前网易云在播，仍不影响 QQ 队列接口）。
    const qqQueue = await h.api('/api/queue?platform=qq');
    assert.equal(qqQueue.status, 200);
    assert.equal(qqQueue.json.ok, true);
    assert.equal(qqQueue.json.source, 'qq-web');
    assert.equal(qqQueue.json.total, 2);
    assert.equal(qqQueue.json.list.every((x) => /^[0-9A-Za-z]{14}$/.test(x.mid)), true);
    assert.equal(JSON.stringify(qqQueue.json).includes('Netease Track'), false);

    // 模拟电脑官网窗口已由用户自然点过首次播放；之后手机可完整播控。
    h.adapter.setUserActivated(true);
    // 个人歌单整单播放：先暂停网易云，选歌并确认播放成功；播放成功只在核实后。
    h.platform.setNePlaying(true);
    const accountReadsBeforePlay = h.adapter.calls.filter((c) => c.method === 'accountPlaylist' && c.id === '9821809044').length;
    const accountPlay = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '9821809044', index: 0, account: true } });
    assert.equal(accountPlay.status, 200, JSON.stringify(accountPlay.json));
    assert.equal(accountPlay.json.ok, true);
    assert.equal(accountPlay.json.playing, true);
    assert.equal(accountPlay.json.verified, true);
    assert.equal(accountPlay.json.mid, WARPATH);
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(h.adapter.calls.some((c) => c.method === 'accountPlaylist' && c.id === '9821809044'), true);
    assert.equal(h.adapter.calls.filter((c) => c.method === 'accountPlaylist' && c.id === '9821809044').length, accountReadsBeforePlay, '播放刚读过的歌单应复用短缓存，不重复拉整单');
    const playedState = await h.api('/api/state?force=1');
    assert.equal(playedState.json.qq.playing, true);
    assert.equal(playedState.json.qq.loggedIn, true);
    assert.equal(playedState.json.qq.seekable, true);
    assert.equal(playedState.json.qq.transport, true);
    assert.ok(playedState.json.qq.duration > 0);

    // 进度拖动：有效位置读回一致；24 秒读回；失败明确报错且不报成功。
    const seek = await h.api('/api/seek', { method: 'POST', body: { platform: 'qq', position: 30 } });
    assert.equal(seek.status, 200);
    assert.equal(seek.json.ok, true);
    assert.equal(seek.json.verified, true);
    assert.equal(Math.round(seek.json.position), 30);
    assert.equal(h.adapter.calls.some((c) => c.method === 'seek' && c.position === 30), true);
    const seekBad = await h.api('/api/seek', { method: 'POST', body: { platform: 'qq', position: -3 } });
    assert.equal(seekBad.status, 400);
    assert.equal(seekBad.json.code, 'invalid-position');
    h.adapter.setSeekFail(true);
    const seekFail = await h.api('/api/seek', { method: 'POST', body: { platform: 'qq', position: 40 } });
    assert.equal(seekFail.status, 409);
    assert.equal(seekFail.json.ok, false);
    assert.equal(seekFail.json.code, 'seek-not-verified');
    h.adapter.setSeekFail(false);
    h.adapter.setAutoAdvance(true);
    const moving = await h.api('/api/state?force=1');
    assert.equal(moving.json.qq.playing, true);
    assert.ok(moving.json.qq.duration >= 150);

    // QQ 队列点播：先暂停网易云，通过 QQ 队列切换并确认播放；移除/加下一首不支持且不碰网易云队列。
    h.platform.setNePlaying(true);
    const queuePlay = await h.api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'play', index: 1 } });
    assert.equal(queuePlay.status, 200, JSON.stringify(queuePlay.json));
    assert.equal(queuePlay.json.ok, true);
    assert.equal(queuePlay.json.verified, true);
    assert.equal(queuePlay.json.selected, true);
    assert.equal(queuePlay.json.mid, SHANGSHANGQIAN);
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(h.adapter.calls.some((c) => c.method === 'queuePlay' && c.index === 1), true);
    const queueAfter = await h.api('/api/queue?platform=qq');
    assert.equal(queueAfter.json.currentIndex, 1);
    assert.equal(queueAfter.json.list[1].current, true);
    const removeDenied = await h.api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'remove', index: 0 } });
    assert.equal(removeDenied.status, 400);
    assert.equal(removeDenied.json.code, 'unsupported');
    const badQueueIndex = await h.api('/api/queue', { method: 'POST', body: { platform: 'qq', action: 'play', index: 99 } });
    assert.equal(badQueueIndex.status, 400);
    assert.equal(badQueueIndex.json.ok, false);
    assert.equal(badQueueIndex.json.code, 'queue-index-invalid');

    // 登录失效：再次明确要求登录、清空活动曲目，未登录不暂停网易云。
    h.adapter.expireLogin();
    const expired = await h.api('/api/state?force=1');
    assert.equal(expired.json.qq.loggedIn, false);
    assert.equal(expired.json.qq.loginRequired, true);
    assert.equal(expired.json.qq.code, 'login-required');
    assert.equal(expired.json.qq.playing, false);
    h.platform.setNePlaying(true);
    const beforeNeExpired = countCalls(h.platformCalls, 'neAct');
    const expiredPlay = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(expiredPlay.status, 409);
    assert.equal(expiredPlay.json.code, 'login-required');
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(countCalls(h.platformCalls, 'neAct'), beforeNeExpired);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：已有旧曲且未完成首次激活时，手机点新曲不改队列/不暂停网易云，激活后重选才播放目标', async () => {
  const h = await startHarness({
    adapterOptions: { visible: true, userActivated: false, currentMid: SHANGSHANGQIAN },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' }
  });
  try {
    h.platform.setNePlaying(true);
    const initial = await h.api('/api/state?force=1');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(initial.json.qq.title, '上上签');
    assert.equal(initial.json.qq.playing, false);
    assert.equal(initial.json.qq.firstPlayRequired, true);
    assert.equal(initial.json.qq.userActivated, false);
    assert.equal(initial.json.ne.playing, true);

    const selectBefore = countCalls(h.adapter.calls, 'select');
    const neActBefore = countCalls(h.platformCalls, 'neAct');
    const blocked = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.code, 'needs-user-gesture');
    assert.equal(blocked.json.selected, false);
    assert.equal(blocked.json.playing, false);
    assert.equal(blocked.json.verified, false);
    assert.equal(blocked.json.requiresRetry, true);
    assert.match(blocked.json.error, /首次播放尚未激活/);
    assert.match(blocked.json.error, /所选歌曲未开始/);
    assert.equal(blocked.json.track.mid, WARPATH);
    assert.equal(blocked.json.state.mid, SHANGSHANGQIAN);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectBefore, '激活前不得写入官网队列假装选中新曲');
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActBefore, '未激活的 QQ 点歌不得先暂停网易云');
    assert.equal(h.platform.isNePlaying(), true);
    const afterBlocked = await h.api('/api/state?force=1');
    assert.equal(afterBlocked.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(afterBlocked.json.qq.title, '上上签');
    assert.equal(afterBlocked.json.qq.playing, false);
    assert.equal(afterBlocked.json.ne.playing, true);

    const queueBlocked = await h.api('/api/queue', {
      method: 'POST',
      body: { platform: 'qq', action: 'play', index: 1 }
    });
    assert.equal(queueBlocked.status, 409, queueBlocked.text);
    assert.equal(queueBlocked.json.ok, false);
    assert.equal(queueBlocked.json.action, 'queue-play');
    assert.equal(queueBlocked.json.selected, false);
    assert.equal(queueBlocked.json.code, 'needs-user-gesture');
    assert.equal(queueBlocked.json.requiresRetry, true);
    assert.equal(countCalls(h.adapter.calls, 'queuePlay'), 0);
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActBefore);
    assert.equal(h.platform.isNePlaying(), true);

    // 重复请求不积压待播意图；登录失效/恢复后也不会自动补播旧请求或暂停网易云。
    const repeated = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(repeated.status, 409);
    assert.equal(repeated.json.code, 'needs-user-gesture');
    assert.equal(repeated.json.selected, false);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectBefore);
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActBefore);
    h.adapter.setLoggedIn(false);
    const expired = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.ok, false);
    assert.equal(expired.json.code, 'login-required');
    assert.equal(expired.json.selected, false);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectBefore);
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActBefore);
    assert.equal(h.platform.isNePlaying(), true);
    h.adapter.setLoggedIn(true);
    const stillBlocked = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(stillBlocked.status, 409);
    assert.equal(stillBlocked.json.code, 'needs-user-gesture');
    assert.equal(stillBlocked.json.selected, false);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectBefore);
    assert.equal(countCalls(h.platformCalls, 'neAct'), neActBefore);

    // 模拟官网自然首播完成激活：再点目标必须真正播放目标并返回成功，同时才暂停网易云。
    h.adapter.setUserActivated(true);
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 0 }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.selected, true);
    assert.equal(played.json.playing, true);
    assert.equal(played.json.verified, true);
    assert.equal(played.json.mid, WARPATH);
    assert.equal(played.json.title, 'Warpath');
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(countCalls(h.adapter.calls, 'select'), selectBefore + 1);
    const afterPlay = await h.api('/api/state?force=1');
    assert.equal(afterPlay.json.qq.mid, WARPATH);
    assert.equal(afterPlay.json.qq.title, 'Warpath');
    assert.equal(afterPlay.json.qq.playing, true);
    assert.equal(afterPlay.json.ne.playing, false);
  } finally {
    await h.close();
  }
});


test('QQ 网页集成：暂停另一音源后实际输出未静音时拒绝开始目标音源', async () => {
  const h = await startHarness();
  try {
    const waitCalls = [];
    h.platform.waitForSourceSilent = async (source, opts) => {
      waitCalls.push({ source, rootPid: opts && opts.rootPid });
      return { ok: false, code: 'audio-not-silent', error: source === 'ne' ? '网易云暂停后仍有声音输出，已取消切换' : 'QQ 音乐暂停后仍有声音输出，已取消切换' };
    };
    h.platform.setNePlaying(true);
    const beforeSelects = countCalls(h.adapter.calls, 'select');
    const blocked = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.code, 'other-source-audible');
    assert.equal(blocked.json.playing, false);
    assert.equal(countCalls(h.adapter.calls, 'select'), beforeSelects);
    assert.equal(waitCalls.length, 1);
    assert.equal(waitCalls[0].source, 'ne');

    // 正常播放 QQ 后，切入网易云前 QQ 实际输出未静音 -> 拒绝网易云动作并保持 QQ 暂停，不双响。
    h.platform.waitForSourceSilent = async () => ({ ok: true, silent: true, skipped: true });
    const playQq = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 1 } });
    assert.equal(playQq.status, 200);
    assert.equal(h.platform.isNePlaying(), false);
    h.platform.waitForSourceSilent = async (source, opts) => {
      waitCalls.push({ source, rootPid: opts && opts.rootPid });
      return { ok: false, code: 'audio-not-silent', error: 'QQ 音乐暂停后仍有声音输出，已取消切换' };
    };
    const blockedNe = await h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'play' } });
    assert.equal(blockedNe.status, 409);
    assert.equal(blockedNe.json.code, 'other-source-audible');
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(waitCalls[waitCalls.length - 1].source, 'qq');
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：确认前一音源输出静音后才执行目标音源动作', async () => {
  const h = await startHarness();
  try {
    const events = [];
    h.platform.waitForSourceSilent = async (source) => {
      events.push(`quiet:${source}`);
      return { ok: true, silent: true, waitedMs: 280 };
    };
    const origNeAct = h.platform.neAct;
    h.platform.neAct = async (action) => { events.push(`neAct:${action}`); return origNeAct(action); };
    h.platform.setNePlaying(true);
    const toQq = await h.api('/api/play', { method: 'POST', body: { platform: 'qq', id: '7091034030', index: 0 } });
    assert.equal(toQq.status, 200);
    assert.ok(events.indexOf('quiet:ne') >= 0);
    const qqSelect = h.adapter.calls.findIndex((c) => c.method === 'select');
    assert.ok(qqSelect >= 0);

    events.length = 0;
    const toNe = await h.api('/api/act', { method: 'POST', body: { platform: 'ne', action: 'play' } });
    assert.equal(toNe.status, 200);
    const waitIndex = events.indexOf('quiet:qq');
    const neIndex = events.indexOf('neAct:play');
    assert.ok(waitIndex >= 0 && neIndex > waitIndex);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成（Chrome 授权点击）：旧曲与网易云播放中手机点一次，先暂停对方再点官方提示并播放目标', async () => {
  const h = await startHarness({
    adapterOptions: {
      visible: true, userActivated: false, currentMid: WARPATH,
      queueMids: [WARPATH, SHANGSHANGQIAN], officialPromptClick: true
    },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { qqWebOfficialPromptClick: true }
  });
  try {
    h.platform.setNePlaying(true);
    const initial = await h.api('/api/state?force=1');
    assert.equal(initial.json.qq.mid, WARPATH);
    assert.equal(initial.json.qq.firstPlayRequired, true);
    assert.equal(initial.json.ne.playing, true);

    const events = [];
    const origNeAct = h.platform.neAct;
    h.platform.neAct = async (...args) => { events.push(`neAct:${args[0]}`); return origNeAct(...args); };
    const origSelect = h.adapter.select;
    h.adapter.select = async (...args) => { events.push('qqSelect'); return origSelect(...args); };
    const origAct = h.adapter.act;
    h.adapter.act = async (...args) => { events.push(`qqAct:${args[0]}`); return origAct(...args); };

    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.selected, true);
    assert.equal(played.json.playing, true);
    assert.equal(played.json.verified, true);
    assert.equal(played.json.mid, SHANGSHANGQIAN);
    assert.equal(played.json.title, '上上签');
    assert.equal(played.json.state.queueRestored, true);
    assert.equal(h.platform.isNePlaying(), false);
    assert.equal(h.adapter.officialClickAttempts(), 1, '一次手机点歌只点击一次官方开始播放');
    assert.ok(events.indexOf('neAct:pause') >= 0);
    assert.ok(events.indexOf('qqSelect') > events.indexOf('neAct:pause'), '先暂停另一音源再选曲');
    assert.ok(events.indexOf('qqAct:play') > events.indexOf('qqSelect'), '选曲后才点击官方提示播放');
    const selectCall = findLastCall(h.adapter.calls, 'select');
    assert.equal(selectCall.officialPromptClick, true);
    const actCall = findLastCall(h.adapter.calls, 'act');
    assert.equal(actCall.action, 'play');
    assert.equal(actCall.officialPromptClick, true);
    assert.equal(actCall.expectedMid, SHANGSHANGQIAN);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.adapter.officialClickAttempts(), 1, '成功后不得重复点击');

    const after = await h.api('/api/state?force=1');
    assert.equal(after.json.qq.playing, true);
    assert.equal(after.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(after.json.ne.playing, false);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成（Chrome 授权点击）：空队列冷启动手机点一次直接播放目标，不依赖旧曲', async () => {
  const h = await startHarness({
    adapterOptions: {
      visible: true, userActivated: false, currentMid: null, queueMids: [], officialPromptClick: true
    },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { qqWebOfficialPromptClick: true }
  });
  try {
    h.platform.setNePlaying(true);
    const events = [];
    const origNeAct = h.platform.neAct;
    h.platform.neAct = async (...args) => { events.push(`neAct:${args[0]}`); return origNeAct(...args); };
    const origAct = h.adapter.act;
    h.adapter.act = async (...args) => { events.push(`qqAct:${args[0]}`); return origAct(...args); };
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.mid, SHANGSHANGQIAN);
    assert.equal(played.json.title, '上上签');
    assert.equal(played.json.playing, true);
    assert.equal(played.json.verified, true);
    assert.equal(h.adapter.officialClickAttempts(), 1);
    assert.equal(h.platform.isNePlaying(), false);
    assert.ok(events.indexOf('qqAct:play') > events.indexOf('neAct:pause'));
  } finally {
    await h.close();
  }
});

test('QQ 网页集成（Chrome 授权点击）：另一音源暂停失败时不点击官方提示也不假报成功', async () => {
  const h = await startHarness({
    adapterOptions: {
      visible: true, userActivated: false, currentMid: WARPATH,
      queueMids: [WARPATH, SHANGSHANGQIAN], officialPromptClick: true
    },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { qqWebOfficialPromptClick: true }
  });
  try {
    h.platform.setNePlaying(true);
    h.platform.setNePauseFail(true);
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(played.status, 409, played.text);
    assert.equal(played.json.ok, false);
    assert.equal(played.json.code, 'pause-other-source-failed');
    assert.equal(played.json.selected, false);
    assert.equal(h.platform.isNePlaying(), true);
    assert.equal(h.adapter.officialClickAttempts(), 0);
    assert.equal(countCalls(h.adapter.calls, 'select'), 0);
    const state = await h.api('/api/state?force=1');
    assert.equal(state.json.qq.mid, WARPATH);
    assert.equal(state.json.qq.playing, false);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成（Chrome 授权点击）：失败恢复旧曲不残留请求，断线/登录失效不补播，重新点选才成功', async () => {
  const h = await startHarness({
    adapterOptions: {
      visible: true, userActivated: false, currentMid: WARPATH,
      queueMids: [WARPATH, SHANGSHANGQIAN], officialPromptClick: true
    },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { qqWebOfficialPromptClick: true }
  });
  try {
    h.platform.setNePlaying(false);
    h.adapter.setOfficialClickFail(true);
    const failed = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(failed.status, 409, failed.text);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.code, 'needs-user-gesture');
    assert.equal(failed.json.selected, false);
    assert.equal(failed.json.playing, false);
    assert.equal(failed.json.verified, false);
    assert.equal(h.adapter.officialClickAttempts(), 1);
    assert.equal(h.adapter.calls.filter((c) => c.method === 'select').length, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.adapter.officialClickAttempts(), 1, '失败后不得后台自动重试');
    const afterFail = await h.api('/api/state?force=1');
    assert.equal(afterFail.json.qq.mid, WARPATH);
    assert.equal(afterFail.json.qq.playing, false);
    assert.equal(afterFail.json.qq.userActivated, false);

    const selectCount = h.adapter.calls.filter((c) => c.method === 'select').length;
    h.adapter.expireLogin();
    const expiredState = await h.api('/api/state?force=1');
    assert.equal(expiredState.json.qq.loginRequired, true);
    const expiredPlay = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(expiredPlay.status, 409, expiredPlay.text);
    assert.equal(expiredPlay.json.code, 'login-required');
    assert.equal(expiredPlay.json.selected, false);
    assert.equal(h.adapter.calls.filter((c) => c.method === 'select').length, selectCount, '登录失效时不选曲也不点击');
    assert.equal(h.adapter.officialClickAttempts(), 1);

    h.adapter.restoreLogin();
    h.adapter.setDisconnected(true);
    const offline = await h.api('/api/state?force=1');
    assert.equal(offline.json.qq.code, 'browser-disconnected');
    const offlinePlay = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(offlinePlay.json.ok, false);
    assert.equal(offlinePlay.json.selected, false);
    assert.equal(h.adapter.officialClickAttempts(), 1);
    h.adapter.setDisconnected(false);

    h.adapter.setOfficialClickFail(false);
    const retried = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(retried.status, 200, retried.text);
    assert.equal(retried.json.ok, true);
    assert.equal(retried.json.mid, SHANGSHANGQIAN);
    assert.equal(retried.json.playing, true);
    assert.equal(h.adapter.officialClickAttempts(), 2, '新的一次手机点选才允许再次点击');
    const afterRetry = await h.api('/api/state?force=1');
    assert.equal(afterRetry.json.qq.mid, SHANGSHANGQIAN);
    assert.equal(afterRetry.json.qq.playing, true);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：点歌单第 2 首用整张歌单替换队列并从该首开始', async () => {
  const h = await startHarness({ adapterOptions: { autoAdvance: true } });
  try {
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030', index: 1 }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.title, '上上签');
    assert.equal(played.json.mid, SHANGSHANGQIAN);
    assert.equal(played.json.index, 1);
    const selectCall = h.adapter.calls.find((c) => c.method === 'select');
    assert.ok(selectCall);
    assert.equal(selectCall.mid, SHANGSHANGQIAN);
    assert.equal(selectCall.hasQueue, true);
    assert.equal(selectCall.queueLength, 2);
    const queue = await h.api('/api/queue?platform=qq');
    assert.equal(queue.status, 200);
    assert.equal(queue.json.currentIndex, 1);
    assert.deepEqual(queue.json.list.map((t) => t.mid), [WARPATH, SHANGSHANGQIAN]);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成：播放整张省略 index 仍从歌单第 1 首（index 0）开始且不回落旧路径', async () => {
  const h = await startHarness({ adapterOptions: { autoAdvance: true } });
  try {
    const played = await h.api('/api/play', {
      method: 'POST',
      body: { platform: 'qq', id: '7091034030' }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true);
    assert.equal(played.json.source, 'qq-web');
    assert.equal(played.json.mode, 'play');
    assert.equal(played.json.title, 'Warpath');
    assert.equal(played.json.mid, WARPATH);
    assert.equal(played.json.index, 0);
    const selectCall = h.adapter.calls.find((c) => c.method === 'select');
    assert.ok(selectCall);
    assert.equal(selectCall.mid, WARPATH);
    assert.equal(countCalls(h.platformCalls, 'playPlaylist'), 0);
  } finally {
    await h.close();
  }
});

test('QQ 网页集成（Chrome 授权点击）：队列点播首播不被手机网关提前拦下，交给适配器受控激活', async () => {
  const h = await startHarness({
    adapterOptions: {
      visible: true,
      userActivated: false,
      currentMid: WARPATH,
      queueMids: [WARPATH, SHANGSHANGQIAN],
      officialPromptClick: true
    },
    env: { QQ_WEB_ENABLED: '1', QQ_WEB_MODE: 'visible', QQ_WEB_PROFILE_DIR: 'C:\\safe\\qq-visible-profile' },
    serverOptions: { qqWebOfficialPromptClick: true }
  });
  try {
    let queuePlayCalls = 0;
    h.adapter.queuePlay = async (index) => {
      queuePlayCalls++;
      return {
        ok: true,
        action: 'queue-play',
        selected: true,
        selectedMid: SHANGSHANGQIAN,
        queueIndex: Number(index),
        mid: SHANGSHANGQIAN,
        title: '上上签',
        artist: '幸儿ECHASL',
        album: '上上签',
        playing: true,
        status: 'Playing',
        verified: true,
        position: 1.5,
        duration: 246,
        userActivated: true,
        officialPromptClick: true,
        queueRestored: true
      };
    };
    const played = await h.api('/api/queue', {
      method: 'POST',
      body: { platform: 'qq', action: 'play', index: 1 }
    });
    assert.equal(played.status, 200, played.text);
    assert.equal(played.json.ok, true, played.text);
    assert.equal(played.json.action, 'queue-play');
    assert.equal(played.json.selected, true);
    assert.equal(played.json.verified, true);
    assert.equal(played.json.mid, SHANGSHANGQIAN);
    assert.equal(played.json.officialPromptClick, true);
    assert.equal(queuePlayCalls, 1, '官方受控点击开启时队列点播应由适配器执行而不是被手机网关提前拒绝');
  } finally {
    await h.close();
  }
});


test('QQ 网页集成：个人歌单读取慢时不阻塞播放器状态与能力读取', async () => {
  const h = await startHarness();
  try {
    const orig = h.adapter.accountPlaylists;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.adapter.accountPlaylists = async (...args) => {
      await gate;
      return orig(...args);
    };
    const minePromise = h.api('/api/mine?platform=qq');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const startedAt = Date.now();
    const [stateRes, capsRes] = await Promise.all([
      h.api('/api/state?force=1'),
      h.api('/api/caps')
    ]);
    const elapsed = Date.now() - startedAt;
    assert.equal(stateRes.status, 200);
    assert.equal(capsRes.status, 200);
    assert.ok(elapsed < 500, '状态/能力读取不应被慢歌单请求挡住，实际 ' + elapsed + 'ms');
    release();
    const mine = await minePromise;
    assert.equal(mine.status, 200);
    assert.equal(mine.json.ok, true);
  } finally {
    await h.close();
  }
});
