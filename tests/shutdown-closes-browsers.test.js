'use strict';

// 退出服务时必须先关闭专用浏览器会话，即使还有未完成的 HTTP 连接也不能卡住或留下旧窗口继续播放。
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createChromeService } = require('../server/chrome-service');

test('服务关闭：有悬挂 HTTP 连接时仍及时关闭专用浏览器会话', { timeout: 15000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-sessions-'));
  let closeCalls = 0;
  let alive = true;
  const session = {
    isAlive: () => alive,
    info: () => ({ pid: 999999 }),
    navigate: async () => {},
    evaluate: async () => null,
    close: async () => { closeCalls++; alive = false; return { ok: true }; }
  };
  const service = createChromeService({
    osPlatform: 'darwin', host: '127.0.0.1', port: 0, pairCode: '135246', root: tmp, env: {},
    profileExists: () => true,
    openPlayer: async () => session,
    updateCheck: async () => ({ ok: true, updateAvailable: false })
  });
  const started = await service.start();
  const socket = net.connect({ host: '127.0.0.1', port: started.port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  // 故意发送不完整请求，保持一个活动 HTTP 连接；旧实现会在 server.close 上等待很久，且跳过浏览器关闭。
  socket.write('GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  const opened = await service.reopenPlayer('netease');
  assert.equal(opened.ok, true);
  try {
    const t0 = Date.now();
    let timeout = null;
    await Promise.race([
      service.close(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('service.close timeout')), 8000);
        timeout.unref?.();
      })
    ]).finally(() => clearTimeout(timeout));
    const elapsed = Date.now() - t0;
    assert.equal(closeCalls, 1, '专用浏览器会话必须被关闭');
    assert.ok(elapsed < 7000, `退出不应被悬挂连接拖住：${elapsed}ms`);
  } finally {
    socket.destroy();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
