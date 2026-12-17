'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server/index');
const { createChromeService } = require('../server/chrome-service');
const { createFakePlatform } = require('./qq-web-fakes');

function request({ port, method = 'GET', pathName, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method,
      headers: {
        ...(payload !== null ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        } : {}),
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

async function startReopenServer({ supported = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reopen-http-'));
  const fake = createFakePlatform();
  const calls = [];
  let nextResult = source => ({ source, ok: true, reused: false, opened: true });
  const platform = {
    ...fake.platform,
    chrome: supported,
    caps: async () => ({
      os: 'win32', label: 'Chrome 网页播放器', chrome: true,
      ne: { webPlayer: true }, qq: {}
    })
  };
  if (supported) {
    platform.reopenPlayer = async source => {
      calls.push(source);
      return nextResult(source);
    };
  }
  const app = createServer({
    root: tmpDir,
    host: '127.0.0.1',
    port: 0,
    pairCode: '135790',
    platform,
    qqWeb: null,
    env: {},
    sourceWatch: false
  });
  const { port } = await app.start();
  const pair = await request({ port, method: 'POST', pathName: '/api/pair', body: { code: '135790' } });
  assert.equal(pair.status, 200);
  const token = pair.json.token;
  return {
    port,
    token,
    calls,
    setNextResult(fn) { nextResult = fn; },
    async close() {
      await app.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  };
}

test('手机重开接口：只接受已配对同源 JSON、固定来源，拒绝跨站/任意参数和未配对调用', async () => {
  const h = await startReopenServer();
  try {
    const auth = { 'x-token': h.token };
    const pairedHeaders = { ...auth, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${h.port}`, 'Sec-Fetch-Site': 'same-origin' };

    const caps = await request({ port: h.port, pathName: '/api/caps', headers: auth });
    assert.equal(caps.status, 200);
    assert.equal(caps.json.reopen.supported, true);
    assert.deepEqual(caps.json.reopen.sources, ['netease', 'qq']);

    const unpaired = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', body: { source: 'qq' } });
    assert.equal(unpaired.status, 401);
    assert.equal(h.calls.length, 0);

    const getMethod = await request({ port: h.port, pathName: '/api/reopen', headers: pairedHeaders });
    assert.equal(getMethod.status, 405);
    assert.equal(h.calls.length, 0);

    const crossOrigin = await request({
      port: h.port, method: 'POST', pathName: '/api/reopen',
      headers: { ...pairedHeaders, Origin: 'http://evil.example' }, body: { source: 'qq' }
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.code, 'cross-site-request');
    assert.equal(h.calls.length, 0);

    const crossSiteFetch = await request({
      port: h.port, method: 'POST', pathName: '/api/reopen',
      headers: { ...pairedHeaders, Origin: `http://127.0.0.1:${h.port}`, 'Sec-Fetch-Site': 'cross-site' }, body: { source: 'qq' }
    });
    assert.equal(crossSiteFetch.status, 403);
    assert.equal(h.calls.length, 0);

    const wrongSchemeOrigin = await request({
      port: h.port, method: 'POST', pathName: '/api/reopen',
      headers: { ...pairedHeaders, Origin: `https://127.0.0.1:${h.port}` }, body: { source: 'qq' }
    });
    assert.equal(wrongSchemeOrigin.status, 403, 'HTTP 服务不得接受 https 或其他协议的同 Host Origin');
    assert.equal(h.calls.length, 0);

    const fetchSiteNone = await request({
      port: h.port, method: 'POST', pathName: '/api/reopen',
      headers: { ...pairedHeaders, 'Sec-Fetch-Site': 'none' }, body: { source: 'qq' }
    });
    assert.equal(fetchSiteNone.status, 403, '重开只接受同源页面请求，不接受 Sec-Fetch-Site: none');
    assert.equal(h.calls.length, 0);

    const formContent = await request({
      port: h.port, method: 'POST', pathName: '/api/reopen',
      headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: { source: 'qq' }
    });
    assert.equal(formContent.status, 415);
    assert.equal(h.calls.length, 0);

    for (const body of [
      {},
      { source: 'netease2' },
      { source: 'qq', url: 'https://example.com/' },
      { source: 'qq', command: 'start.cmd' },
      { source: 'qq', force: true }
    ]) {
      const extra = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body });
      assert.ok([400].includes(extra.status), JSON.stringify({ body, status: extra.status, json: extra.json }));
      assert.equal(extra.json.ok, false);
    }
    assert.equal(h.calls.length, 0);

    const okQQ = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'qq' } });
    assert.equal(okQQ.status, 200);
    assert.equal(okQQ.json.ok, true);
    assert.equal(okQQ.json.source, 'qq');
    assert.equal(okQQ.json.opened, true);
    assert.deepEqual(h.calls, ['qq']);

    const okNE = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'netease' } });
    assert.equal(okNE.status, 200);
    assert.deepEqual(h.calls, ['qq', 'netease']);

    h.setNextResult(source => ({ source, ok: true, reused: true }));
    const reused = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'qq' } });
    assert.equal(reused.status, 200);
    assert.equal(reused.json.reused, true);
    assert.equal(reused.json.opened, false);

    h.setNextResult(source => ({ source, ok: false, code: 'profile-required', error: '专用配置不存在' }));
    const missingProfile = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'qq' } });
    assert.equal(missingProfile.status, 409);
    assert.equal(missingProfile.json.code, 'profile-required');

    h.setNextResult(source => ({ source, ok: false, code: 'closed', error: '服务正在退出' }));
    const closed = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'netease' } });
    assert.equal(closed.status, 503);
    assert.equal(closed.json.code, 'closed');

    h.setNextResult(source => ({ source, ok: false, code: 'reopen-failed', error: '窗口启动失败' }));
    const failed = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers: pairedHeaders, body: { source: 'qq' } });
    assert.equal(failed.status, 502);
    assert.equal(failed.json.error, '窗口启动失败');
  } finally {
    await h.close();
  }
});

test('手机重开接口：非 Chrome 播放器不提供入口并明确拒绝', async () => {
  const h = await startReopenServer({ supported: false });
  try {
    const headers = { 'x-token': h.token, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${h.port}` };
    const caps = await request({ port: h.port, pathName: '/api/caps', headers: { 'x-token': h.token } });
    assert.equal(caps.status, 200);
    assert.deepEqual(caps.json.reopen, { supported: false, sources: [] });
    const r = await request({ port: h.port, method: 'POST', pathName: '/api/reopen', headers, body: { source: 'qq' } });
    assert.equal(r.status, 501);
    assert.equal(r.json.code, 'unsupported');
  } finally {
    await h.close();
  }
});

test('Chrome 重开只打开指定已关闭来源，合并并发重复请求，已在运行时不重复开窗', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reopen-service-'));
  const opened = [];
  const closedSessions = [];
  let releaseFirst = null;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let first = true;
  const makeSession = source => ({
    isAlive: () => true,
    info: () => ({ pid: 0, targetId: `${source}-target` }),
    async evaluate() { return null; },
    async close() { closedSessions.push(source); }
  });
  const service = createChromeService({
    osPlatform: 'win32',
    host: '127.0.0.1',
    port: 0,
    pairCode: '135790',
    root: tmpDir,
    env: {},
    profileExists: () => true,
    openPlayer: async source => {
      opened.push(source);
      if (first) {
        first = false;
        await firstGate;
      }
      return makeSession(source);
    }
  });
  try {
    assert.equal(typeof service.platform.reopenPlayer, 'function');
    const invalid = await service.reopenPlayer('edge');
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'invalid-source');
    assert.deepEqual(opened, []);

    const pendingA = service.reopenPlayer('netease');
    const pendingB = service.reopenPlayer('netease');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(opened, ['netease'], '第一扇窗口尚未打开完成时，并发调用不得重复启动');
    releaseFirst();
    const [a, b] = await Promise.all([pendingA, pendingB]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.source, 'netease');
    assert.equal(b.source, 'netease');
    assert.equal(a.opened, true);
    assert.equal(b.opened, true);
    assert.deepEqual(opened, ['netease'], '并发重开同一来源只允许实际打开一次');
    assert.equal(opened.includes('qq'), false, '重开网易云不得顺带打开 QQ 窗口');

    const again = await service.reopenPlayer('netease');
    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    assert.equal(again.opened, undefined);
    assert.deepEqual(opened, ['netease'], '已运行时不重复开新窗口');

    const qq = await service.reopenPlayer('qq');
    assert.equal(qq.ok, true);
    assert.equal(qq.opened, true);
    assert.deepEqual(opened, ['netease', 'qq']);
    assert.equal(opened.includes('another'), false);
  } finally {
    releaseFirst();
    await service.close();
    assert.equal(closedSessions.includes('netease'), true);
    assert.equal(closedSessions.includes('qq'), true);
    const closed = await service.reopenPlayer('qq');
    assert.equal(closed.ok, false);
    assert.equal(closed.code, 'closed');
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('Chrome 重开失败后不留下假运行状态，可再次手动重开；缺少专用配置时拒绝', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reopen-fail-'));
  const opened = [];
  let fail = true;
  let profileExists = false;
  const session = { isAlive: () => true, info: () => ({ pid: 0 }), evaluate: async () => null, close: async () => {} };
  const service = createChromeService({
    osPlatform: 'win32',
    host: '127.0.0.1',
    port: 0,
    pairCode: '135790',
    root: tmpDir,
    env: {},
    profileExists: () => profileExists,
    openPlayer: async source => {
      opened.push(source);
      if (fail) throw Object.assign(new Error('Chrome 启动失败'), { code: 'browser-start-failed' });
      return session;
    }
  });
  try {
    const noProfile = await service.reopenPlayer('netease');
    assert.equal(noProfile.ok, false);
    assert.equal(noProfile.code, 'profile-required');
    assert.deepEqual(opened, []);

    profileExists = true;
    const failed = await service.reopenPlayer('netease');
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'browser-start-failed');
    assert.equal(failed.error, 'Chrome 启动失败');

    fail = false;
    const retried = await service.reopenPlayer('netease');
    assert.equal(retried.ok, true);
    assert.equal(retried.opened, true);
    assert.deepEqual(opened, ['netease', 'netease'], '失败不自动重试；用户再次操作时只再尝试一次');
    const reused = await service.reopenPlayer('netease');
    assert.equal(reused.reused, true);
    assert.deepEqual(opened, ['netease', 'netease']);
  } finally {
    await service.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('遥控页提供独立重开按钮：按固定来源调用重开接口，不自动播放或重试旧歌，不暴露地址/命令输入', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.match(html, /id="playerReopen"/);
  assert.match(app, /function renderPlayerReopen/);
  assert.match(app, /function reopenPlayer\(source\)/);
  assert.match(app, /\/api\/reopen/);
  assert.match(app, /JSON\.stringify\(\{ source: apiSource \}\)/);
  assert.match(app, /caps\.reopen\.supported/);
  assert.match(app, /caps\.reopen\.sources\.includes\(source\)/);
  assert.match(app, /不会自动播放或重试关闭前的歌曲/);
  const reopenBody = app.slice(app.indexOf('async function reopenPlayer'), app.indexOf('function renderQQGuide'));
  assert.equal(/\/api\/(?:play|queue|act|seek|share)/.test(reopenBody), false, '重开按钮只能调用重开接口，不得自动播歌或重试');
  assert.equal(/type=["']?url|command|innerHTML\s*=.*\$\{.*source/.test(reopenBody), false);
  const serviceSource = fs.readFileSync(path.join(root, 'server', 'chrome-service.js'), 'utf8');
  assert.match(serviceSource, /platform\.reopenPlayer\s*=\s*reopenPlayer/);
  assert.match(serviceSource, /Object\.hasOwn\(SITES, source\)/);
  assert.match(serviceSource, /if \(sessions\[source\]\?\.isAlive\(\)\) return \{ source, ok: true, reused: true \}/);
  assert.match(serviceSource, /if \(openingSources\.has\(source\)\) return openingSources\.get\(source\)/);
  assert.match(serviceSource, /nonActivating:\s*chromeProfileExists\(src,\s*\{\s*platform:\s*osPlatform\s*\}\)/);
});
