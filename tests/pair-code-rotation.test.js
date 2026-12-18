'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createServer } = require('../server/index');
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

async function startServer(root, pairCode) {
  const fake = createFakePlatform();
  const app = createServer({
    root,
    host: '127.0.0.1',
    port: 0,
    pairCode,
    platform: fake.platform,
    qqWeb: null,
    env: {},
    sourceWatch: false
  });
  const { port } = await app.start();
  return { port, close: () => app.close() };
}

test('配对码更换后旧设备令牌失效，重新输入新配对码才恢复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-pair-rotate-'));
  let s = await startServer(root, '111111');
  try {
    const pair = await request({ port: s.port, method: 'POST', pathName: '/api/pair', body: { code: '111111' } });
    assert.equal(pair.status, 200);
    assert.match(pair.json.token, /^[a-f0-9]{32}$/);
    const token = pair.json.token;
    let health = await request({ port: s.port, pathName: '/api/health', headers: { 'x-token': token } });
    assert.equal(health.status, 200);

    // 配对码没变：服务重启后旧令牌继续有效。
    await s.close();
    s = await startServer(root, '111111');
    health = await request({ port: s.port, pathName: '/api/health', headers: { 'x-token': token } });
    assert.equal(health.status, 200);

    // 配对码改了：旧令牌和旧配对码都失效，新配对码可用。
    await s.close();
    s = await startServer(root, '222222');
    health = await request({ port: s.port, pathName: '/api/health', headers: { 'x-token': token } });
    assert.equal(health.status, 401);
    const oldPair = await request({ port: s.port, method: 'POST', pathName: '/api/pair', body: { code: '111111' } });
    assert.equal(oldPair.status, 401);
    const newPair = await request({ port: s.port, method: 'POST', pathName: '/api/pair', body: { code: '222222' } });
    assert.equal(newPair.status, 200);
    health = await request({ port: s.port, pathName: '/api/health', headers: { 'x-token': newPair.json.token } });
    assert.equal(health.status, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(root, '.tokens.json'), 'utf8'));
    assert.equal(Array.isArray(saved.tokens), true);
    assert.equal(saved.tokens.includes(token), false);
    assert.ok(saved.pairCodeTag);
  } finally {
    try { await s.close(); } catch (_) {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
});
