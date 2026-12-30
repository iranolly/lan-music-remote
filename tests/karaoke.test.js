'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createKaraoke } = require('../server/karaoke');
const { createServer } = require('../server/index');
const { createChromeService } = require('../server/chrome-service');

const EXT_DIR = path.join(__dirname, '..', 'extension', 'ktv');

function makeSession(opts = {}) {
  const calls = [];
  let extId = '';
  let triggered = false;
  const session = {
    alive: opts.alive !== false,
    calls,
    isAlive() { return session.alive; },
    async close() { session.alive = false; },
    async loadExtension(extensionPath) {
      calls.push({ op: 'loadExtension', extensionPath });
      if (opts.loadExtension) return opts.loadExtension(extensionPath, calls);
      extId = opts.extId || 'ext-karaoke-1';
      return extId;
    },
    async listTargets(filter) {
      calls.push({ op: 'listTargets', filter });
      const type = filter && filter[0] && filter[0].type;
      if (type === 'tab') {
        if (opts.tabs) return opts.tabs;
        return opts.noTabs ? [] : [{ targetId: opts.tabTargetId || 'TAB1', type: 'tab', url: opts.tabUrl || 'https://music.163.com/#/discover' }];
      }
      if (type === 'service_worker') {
        if (!triggered || opts.noSw) return [];
        return [{ targetId: 'SW1', type: 'service_worker', url: `chrome-extension://${extId}/sw.js` }];
      }
      return [];
    },
    async triggerAction(extensionId, targetId) {
      calls.push({ op: 'triggerAction', extensionId, targetId });
      if (opts.triggerAction) return opts.triggerAction(extensionId, targetId, calls);
      triggered = true;
      return { ok: true };
    },
    async evaluateInTarget(targetId, expression, evalOptions) {
      calls.push({ op: 'evaluateInTarget', targetId, expression, evalOptions });
      if (opts.evaluateInTarget) return opts.evaluateInTarget(targetId, expression, evalOptions, calls);
      if (expression === 'self.stopCapture()') return { ok: true, stopped: true };
      return { ok: true };
    }
  };
  return session;
}

test('伴唱管理器：按来源加载扩展、启动采集、保持幂等并可关闭恢复原唱', async () => {
  const ne = makeSession();
  const qq = makeSession({ tabUrl: 'https://y.qq.com/n/ryqq/player', tabTargetId: 'TAB-QQ', extId: 'ext-qq' });
  const sessions = { ne, qq };
  const mgr = createKaraoke({
    getSession: source => sessions[source],
    extensionDir: EXT_DIR,
    wait: async () => {},
    swTimeoutMs: 500,
    swPollMs: 10
  });

  assert.equal(mgr.supported, true);
  assert.deepEqual(mgr.status(), {
    supported: true,
    ne: { on: false, error: null },
    qq: { on: false, error: null }
  });

  const started = await mgr.set('ne', true);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.on, true);
  assert.equal(started.karaoke.ne.on, true);
  assert.equal(ne.calls.filter(c => c.op === 'loadExtension').length, 1);
  const load = ne.calls.find(c => c.op === 'loadExtension');
  assert.equal(load.extensionPath, EXT_DIR);
  assert.deepEqual(ne.calls.filter(c => c.op === 'triggerAction'), [
    { op: 'triggerAction', extensionId: 'ext-karaoke-1', targetId: 'TAB1' }
  ]);
  const evaluate = ne.calls.find(c => c.op === 'evaluateInTarget');
  assert.equal(evaluate.targetId, 'SW1');
  assert.equal(evaluate.expression, 'self.startForHost("music.163.com")');
  assert.equal(evaluate.evalOptions.awaitPromise, true);

  const beforeRepeat = ne.calls.length;
  const again = await mgr.set('ne', true);
  assert.equal(again.ok, true);
  assert.equal(again.on, true);
  assert.equal(ne.calls.length, beforeRepeat, '已开启时重复开启不应再次加载扩展或重新采集');

  const qqStarted = await mgr.set('qq', true);
  assert.equal(qqStarted.ok, true, JSON.stringify(qqStarted));
  assert.equal(qqStarted.karaoke.ne.on, true);
  assert.equal(qqStarted.karaoke.qq.on, true);
  const qqEval = qq.calls.find(c => c.op === 'evaluateInTarget');
  assert.equal(qqEval.expression, 'self.startForHost("y.qq.com")');
  assert.deepEqual(qq.calls.filter(c => c.op === 'triggerAction'), [
    { op: 'triggerAction', extensionId: 'ext-qq', targetId: 'TAB-QQ' }
  ]);

  const stopped = await mgr.set('ne', false);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.on, false);
  assert.equal(stopped.karaoke.ne.on, false);
  assert.equal(stopped.karaoke.qq.on, true, '关闭网易云伴唱不应影响 QQ');
  const stopCall = ne.calls.filter(c => c.op === 'evaluateInTarget').at(-1);
  assert.equal(stopCall.expression, 'self.stopCapture()');
  assert.equal(stopCall.evalOptions.awaitPromise, true);
  assert.equal(ne.calls.filter(c => c.op === 'triggerAction').length, 2, '关闭前应再次触发扩展以唤醒可能休眠的 service worker');

  const stoppedAgain = await mgr.set('ne', false);
  assert.equal(stoppedAgain.ok, true);
  assert.equal(ne.calls.filter(c => c.op === 'evaluateInTarget').length, 2, '已关闭时重复关闭不应再次调用扩展');

  mgr.reset('qq');
  assert.equal(mgr.status().qq.on, false);
  const restartedQq = await mgr.set('qq', true);
  assert.equal(restartedQq.ok, true);
  assert.equal(qq.calls.filter(c => c.op === 'loadExtension').length, 2, 'reset 后应重新加载扩展');

  // 窗口重开后扩展需要重新加载到新会话。
  const qq2 = makeSession({ tabUrl: 'https://y.qq.com/n/ryqq/player', tabTargetId: 'TAB-QQ2', extId: 'ext-qq-2' });
  sessions.qq = qq2;
  assert.equal(mgr.status().qq.on, false, '会话替换后旧伴唱状态不应保留');
  const freshQq = await mgr.set('qq', true);
  assert.equal(freshQq.ok, true, JSON.stringify(freshQq));
  assert.equal(qq2.calls.filter(c => c.op === 'loadExtension').length, 1);
  assert.equal(qq2.calls.filter(c => c.op === 'triggerAction')[0].targetId, 'TAB-QQ2');
});

test('伴唱管理器：失败如实返回且不假成功，关闭失败保留开启状态待重试', async () => {
  const extensionDir = EXT_DIR;
  const failingLoad = makeSession({
    loadExtension() { throw new Error('extensions not supported'); }
  });
  const sessions = { ne: failingLoad, qq: makeSession({ tabUrl: 'https://y.qq.com/n/ryqq/player' }) };
  const mgr = createKaraoke({ getSession: s => sessions[s], extensionDir, wait: async () => {}, swTimeoutMs: 100, swPollMs: 10 });

  const loadFailed = await mgr.set('ne', true);
  assert.equal(loadFailed.ok, false);
  assert.equal(loadFailed.code, 'extension-failed');
  assert.equal(loadFailed.on, false);
  assert.match(loadFailed.error, /伴唱处理扩展未能加载/);
  assert.equal(mgr.status().ne.on, false);
  assert.equal(mgr.status().ne.error, loadFailed.error);

  // 触发后扩展仍未出现（service worker 未启动）：按启动失败处理。
  const noSw = makeSession({ noSw: true });
  sessions.qq = noSw;
  let clock = 0;
  const mgrTimeout = createKaraoke({
    getSession: s => sessions[s], extensionDir,
    now: () => (clock += 40), wait: async () => {}, swTimeoutMs: 100, swPollMs: 20
  });
  const noSwResult = await mgrTimeout.set('qq', true);
  assert.equal(noSwResult.ok, false);
  assert.equal(noSwResult.code, 'start-failed');
  assert.equal(noSwResult.on, false);

  // startForHost 返回 tab-not-found 时透传错误。
  const noTab = makeSession({
    tabUrl: 'https://y.qq.com/n/ryqq/player',
    evaluateInTarget: async () => ({ ok: false, error: 'tab-not-found' })
  });
  sessions.qq = noTab;
  const mgrTab = createKaraoke({ getSession: s => sessions[s], extensionDir, wait: async () => {}, swTimeoutMs: 100, swPollMs: 10 });
  const tabMissing = await mgrTab.set('qq', true);
  assert.equal(tabMissing.ok, false);
  assert.equal(tabMissing.code, 'tab-not-found');
  assert.equal(tabMissing.on, false);

  // 窗口未运行。
  const dead = makeSession({ alive: false });
  sessions.ne = dead;
  const mgrDead = createKaraoke({ getSession: s => sessions[s], extensionDir, wait: async () => {}, swTimeoutMs: 100, swPollMs: 10 });
  const notRunning = await mgrDead.set('ne', true);
  assert.equal(notRunning.ok, false);
  assert.equal(notRunning.code, 'player-not-running');
  assert.equal(notRunning.on, false);
  assert.equal(dead.calls.length, 0, '窗口未运行时不应尝试加载扩展');

  // 停止失败：保持 on:true，不谎称恢复原唱。
  let stopOk = false;
  const stopFailSession = makeSession({
    evaluateInTarget: async (target, expression) => expression === 'self.stopCapture()' ? (stopOk ? { ok: true } : { ok: false, error: 'failed' }) : { ok: true }
  });
  sessions.qq = stopFailSession;
  const mgrStop = createKaraoke({ getSession: s => sessions[s], extensionDir, wait: async () => {}, swTimeoutMs: 100, swPollMs: 10 });
  assert.equal((await mgrStop.set('qq', true)).ok, true);
  const stopFail = await mgrStop.set('qq', false);
  assert.equal(stopFail.ok, false);
  assert.equal(stopFail.code, 'stop-failed');
  assert.equal(stopFail.on, true, '恢复原唱失败时实际处理仍在，应如实保持开启');
  assert.match(stopFail.error, /恢复原唱失败/);
  assert.equal(mgrStop.status().qq.on, true);
  stopOk = true;
  const stopRecovered = await mgrStop.set('qq', false);
  assert.equal(stopRecovered.ok, true, JSON.stringify(stopRecovered));
  assert.equal(stopRecovered.on, false);

  // 没找到匹配标签页。
  const wrongTabs = makeSession({ noTabs: true });
  sessions.qq = wrongTabs;
  const mgrTabs = createKaraoke({ getSession: s => sessions[s], extensionDir, wait: async () => {}, swTimeoutMs: 100, swPollMs: 10 });
  const tabsMissing = await mgrTabs.set('qq', true);
  assert.equal(tabsMissing.ok, false);
  assert.equal(tabsMissing.code, 'tab-not-found');
  assert.equal(tabsMissing.on, false);
  assert.equal((await mgrTabs.set('bogus', true)).code, 'invalid-source');

  // 扩展目录不存在时明确不支持。
  const missing = createKaraoke({ getSession: s => sessions[s], extensionDir: path.join(os.tmpdir(), 'no-such-lmr-extension-dir') });
  assert.equal(missing.supported, false);
  const unsupported = await missing.set('ne', true);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'unsupported');
});

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function request({ port, method = 'GET', pathName, body, token }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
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
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function startServerHarness(platformExtra = {}, { withKaraoke = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-karaoke-api-'));
  const pairCode = '246810';
  const ne = { ok: true, known: true, id: '1001', title: '测试歌曲', artist: '测试歌手', playing: false, position: 0, duration: 100 };
  const karaoke = {
    supported: true,
    ne: { on: false, error: null },
    qq: { on: false, error: null }
  };
  const karaokeCalls = [];
  const platform = {
    id: 'win32', label: '测试平台', chrome: true,
    caps: async () => ({ chrome: true, ne: { webPlayer: true }, qq: {} }),
    neStatus: async () => ({ ...ne }),
    waitForSourceSilent: async () => ({ ok: true }),
    ...(withKaraoke ? {
      karaokeStatus: () => JSON.parse(JSON.stringify(karaoke)),
      karaokeSet: async (source, on) => {
        karaokeCalls.push({ source, on });
        if (platformExtra.failKaraoke) {
          return { ok: false, platform: source, on: karaoke[source].on, code: 'start-failed', error: platformExtra.failMessage || '伴唱没能开启，请重试' };
        }
        karaoke[source] = { on: Boolean(on), error: null };
        return { ok: true, platform: source, on: Boolean(on), karaoke: JSON.parse(JSON.stringify(karaoke)) };
      }
    } : {})
  };
  const app = createServer({
    root, host: '127.0.0.1', port: 0, pairCode,
    platform, qqWeb: null, sourceWatch: false, updateCheck: false
  });
  const { port } = await app.start();
  const pair = await request({ port, method: 'POST', pathName: '/api/pair', body: { code: pairCode } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  const api = (pathName, opt = {}) => request({ port, pathName, method: opt.method || 'GET', body: opt.body, token });
  return {
    app, port, token, ne, karaoke, karaokeCalls, api,
    async close() {
      await app.close();
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  };
}

test('服务端伴唱接口：能力声明、状态读回、失败不假成功', async () => {
  const h = await startServerHarness();
  try {
    const caps = await h.api('/api/caps');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.karaoke, true);

    const initial = await h.api('/api/state');
    assert.equal(initial.json.karaoke.ne.on, false);
    assert.equal(initial.json.karaoke.qq.on, false);

    const invalid = await h.api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: true } });
    assert.equal(invalid.status, 200, '应接受合法来源');
    assert.equal(invalid.json.ok, true);
    assert.equal(invalid.json.on, true);
    assert.equal(h.karaoke.ne.on, true);
    assert.deepEqual(h.karaokeCalls, [{ source: 'ne', on: true }]);

    const badSource = await h.api('/api/karaoke', { method: 'POST', body: { platform: 'kugou', on: true } });
    assert.equal(badSource.status, 400);
    assert.equal(badSource.json.code, 'invalid-source');
    assert.equal(h.karaokeCalls.length, 1, '非法来源不应调用播放器');
    assert.equal(badSource.json.karaoke, undefined);

    const stateAfter = await h.api('/api/state');
    assert.equal(stateAfter.json.karaoke.ne.on, true, '切换后状态应读回真实开启状态');
    assert.equal(stateAfter.json.karaoke.qq.on, false);

    // 关闭：即使重复/失败也要如实返回。
    const off = await h.api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: false } });
    assert.equal(off.json.ok, true);
    assert.equal(off.json.on, false);
    assert.equal(off.json.karaoke.ne.on, false);
    assert.deepEqual(h.karaokeCalls.at(-1), { source: 'ne', on: false });

    // 非 POST 不进入切换逻辑。
    const getTry = await h.api('/api/karaoke');
    assert.equal(getTry.status, 404);
  } finally {
    await h.close();
  }
});

test('服务端伴唱接口：失败返回 409 与原因，不支持时返回 501，能力声明为 false', async () => {
  const failed = await startServerHarness({ failKaraoke: true, failMessage: '伴唱处理扩展未能加载' });
  try {
    const r = await failed.api('/api/karaoke', { method: 'POST', body: { platform: 'qq', on: true } });
    assert.equal(r.status, 409);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'start-failed');
    assert.equal(r.json.error, '伴唱处理扩展未能加载');
    assert.equal(r.json.on, false);
    assert.equal(r.json.karaoke.qq.on, false);
    assert.equal(failed.karaoke.qq.on, false);
  } finally {
    await failed.close();
  }

  const unsupported = await startServerHarness({}, { withKaraoke: false });
  try {
    const caps = await unsupported.api('/api/caps');
    assert.equal(caps.json.karaoke, false);
    const r = await unsupported.api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: true } });
    assert.equal(r.status, 501);
    assert.equal(r.json.code, 'unsupported');
  } finally {
    await unsupported.close();
  }
});

test('专用 Chrome 服务接线：打开窗口后能力声明、伴唱接口与状态缓存都经真实管理器', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-karaoke-service-'));
  const session = makeSession();
  let opened = 0;
  const service = createChromeService({
    root,
    host: '127.0.0.1',
    port: 0,
    pairCode: '246810',
    updateCheck: false,
    profileExists: () => true,
    openPlayer: async source => {
      if (source !== 'netease') throw new Error('unexpected source ' + source);
      opened += 1;
      return session;
    }
  });
  try {
    const started = await service.start();
    const port = started.port;
    const pair = await request({ port, method: 'POST', pathName: '/api/pair', body: { code: '246810' } });
    assert.equal(pair.status, 200);
    const token = pair.json.token;
    const api = (pathName, opt = {}) => request({ port, pathName, method: opt.method || 'GET', body: opt.body, token });

    const reopen = await api('/api/reopen', { method: 'POST', body: { source: 'netease' } });
    assert.equal(reopen.status, 200, reopen.text);
    assert.equal(reopen.json.ok, true);
    assert.equal(opened, 1);

    const caps = await api('/api/caps');
    assert.equal(caps.json.karaoke, true, 'Chrome 播放器应声明支持伴唱切换');

    const off = await api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: false } });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.json.ok, true);

    const on = await api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: true } });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.json.ok, true, JSON.stringify(on.json));
    assert.equal(on.json.karaoke.ne.on, true);
    assert.equal(session.calls.filter(c => c.op === 'loadExtension').length, 1);
    assert.ok(session.calls.some(c => c.op === 'evaluateInTarget' && c.expression === 'self.startForHost("music.163.com")'));

    const state = await api('/api/state');
    assert.equal(state.json.karaoke.ne.on, true);
    assert.equal(state.json.karaoke.qq.on, false);

    const stop = await api('/api/karaoke', { method: 'POST', body: { platform: 'ne', on: false } });
    assert.equal(stop.json.ok, true, JSON.stringify(stop.json));
    assert.equal(stop.json.karaoke.ne.on, false);
    assert.ok(session.calls.some(c => c.op === 'evaluateInTarget' && c.expression === 'self.stopCapture()'));
  } finally {
    await service.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('伴唱管理器：检测页面重载后自动重新采集，并在恢复播放后重新开启成功', async () => {
  const calls = [];
  let navListener = null;
  const session = makeSession();
  session.onPageNavigation = fn => { navListener = fn; return () => { navListener = null; }; };
  const sessions = { ne: session, qq: makeSession() };
  let afterCalls = 0;
  let afterError = null;
  const mgr = createKaraoke({
    getSession: s => sessions[s],
    extensionDir: EXT_DIR,
    wait: async () => {},
    swTimeoutMs: 100,
    swPollMs: 10,
    reloadDelayMs: 15,
    afterCapture: async () => {
      afterCalls += 1;
      if (afterError) throw afterError;
    }
  });
  assert.equal((await mgr.set('ne', true)).ok, true);
  assert.equal(afterCalls, 1);
  assert.equal(typeof navListener, 'function', '开启伴唱后应订阅页面导航事件');
  const startCount = () => session.calls.filter(c => c.op === 'evaluateInTarget' && c.expression === 'self.startForHost("music.163.com")').length;
  assert.equal(startCount(), 1);

  // 整页重载：自动重新触发扩展并重新取流，不重复加载扩展。
  navListener({ url: 'https://music.163.com/' });
  await sleep(70);
  assert.equal(startCount(), 2, '页面重载后应自动重新启动采集');
  assert.equal(session.calls.filter(c => c.op === 'loadExtension').length, 1, '同一会话重载不应重复加载扩展');
  assert.equal(session.calls.filter(c => c.op === 'triggerAction').length, 2, '重载后应重新触发 activeTab 授权');
  assert.equal(afterCalls, 2, '重载恢复采集后也应重启正在播放的声音');
  assert.equal(mgr.status().ne.on, true);

  // 重载后重启声音失败：撤掉采集，避免声音卡在静音管线上；保留开启状态为关闭并给出错误。
  let recovered = 0;
  const failSession = makeSession();
  failSession.onPageNavigation = fn => { navListener = fn; return () => { navListener = null; }; };
  sessions.ne = failSession;
  const mgr2 = createKaraoke({
    getSession: s => sessions[s],
    extensionDir: EXT_DIR,
    wait: async () => {},
    swTimeoutMs: 100,
    swPollMs: 10,
    reloadDelayMs: 10,
    afterCapture: async () => { afterCalls += 1; if (afterCalls >= 4) throw Object.assign(new Error('伴唱没能开启，播放已暂停，请点播放后再试'), { code: 'restart-failed', expose: true, pausedByUs: true }); },
    recoverPlayback: async source => { recovered += 1; calls.push(source); return true; }
  });
  assert.equal((await mgr2.set('ne', true)).ok, true);
  const beforeNavStarts = failSession.calls.filter(c => c.op === 'evaluateInTarget' && c.expression.startsWith('self.startForHost')).length;
  assert.equal(beforeNavStarts, 1);
  navListener({ url: 'https://music.163.com/' });
  await sleep(80);
  const afterNavStarts = failSession.calls.filter(c => c.op === 'evaluateInTarget' && c.expression.startsWith('self.startForHost')).length;
  assert.equal(afterNavStarts, 2, '重载后应先重新采集');
  assert.ok(failSession.calls.some(c => c.op === 'evaluateInTarget' && c.expression === 'self.stopCapture()'), '续播失败后应撤掉采集恢复直通原声');
  assert.equal(recovered, 1, '续播失败后应尝试恢复原播放');
  assert.deepEqual(calls, ['ne']);
  const status = mgr2.status().ne;
  assert.equal(status.on, false);
  assert.equal(status.error, '伴唱没能开启，已恢复原播放', '恢复原播放成功时应提示已恢复而不是让用户手动点播放');

  // 重载后重启失败且恢复续播也失败：保留真实暂停错误信息。
  afterCalls = 0; recovered = 0; calls.length = 0;
  sessions.ne = failSession;
  const mgr3 = createKaraoke({
    getSession: s => sessions[s],
    extensionDir: EXT_DIR,
    wait: async () => {},
    swTimeoutMs: 100,
    swPollMs: 10,
    reloadDelayMs: 5,
    afterCapture: async () => {
      afterCalls += 1;
      if (afterCalls >= 2) throw Object.assign(new Error('伴唱没能开启，播放已暂停，请点播放后再试'), { code: 'restart-failed', expose: true, pausedByUs: true });
    },
    recoverPlayback: async () => { recovered += 1; return false; }
  });
  assert.equal((await mgr3.set('ne', true)).ok, true);
  navListener({ url: 'https://music.163.com/' });
  await sleep(60);
  assert.equal(recovered, 1);
  assert.equal(mgr3.status().ne.on, false);
  assert.equal(mgr3.status().ne.error, '伴唱没能开启，播放已暂停，请点播放后再试');
  assert.ok(failSession.calls.filter(c => c.op === 'evaluateInTarget' && c.expression === 'self.stopCapture()').length >= 1);
});

test('伴唱管理器：开启时声音重启失败会撤掉采集并恢复原播放，不留下静音管线', async () => {
  const session = makeSession();
  const sessions = { ne: session, qq: makeSession() };
  let after = 0;
  let recover = 0;
  let fail = true;
  const mgr = createKaraoke({
    getSession: s => sessions[s],
    extensionDir: EXT_DIR,
    wait: async () => {},
    swTimeoutMs: 100,
    swPollMs: 10,
    afterCapture: async () => {
      after += 1;
      if (fail) throw Object.assign(new Error('伴唱没能开启，播放已暂停，请点播放后再试'), { code: 'restart-failed', expose: true, pausedByUs: true });
    },
    recoverPlayback: async () => { recover += 1; return true; }
  });
  const failed = await mgr.set('ne', true);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'restart-failed');
  assert.equal(failed.on, false);
  assert.equal(failed.error, '伴唱没能开启，已恢复原播放');
  assert.equal(after, 1);
  assert.equal(recover, 1);
  assert.ok(session.calls.some(c => c.op === 'evaluateInTarget' && c.expression === 'self.stopCapture()'), '失败后必须停止采集，恢复原声直通');
  assert.equal(mgr.status().ne.on, false);
  assert.equal(mgr.status().ne.error, '伴唱没能开启，已恢复原播放');

  fail = false;
  const retried = await mgr.set('ne', true);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.on, true);
  assert.equal(mgr.status().ne.error, null);
});
