'use strict';
// 测试辅助：启动真实无头 Edge 并以 CDP WebSocket 操作 390×844 手机视口页面。
// 仅测试使用，不进入发布包；页面行为验证以无头浏览器为准，不代表真机/真实 QQ 音频。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  // macOS：真实 Mac 上通常没有 Microsoft Edge，使用已安装的 Google Chrome 做同一 CDP 页面测试。
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
  path.join(os.homedir(), 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge')
];

function findEdgeBinary() {
  const override = process.env.QQ_WEB_TEST_BROWSER;
  if (override && fs.existsSync(override)) return override;
  for (const p of EDGE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(e.message || 'CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const fn of handlers) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    const arr = this.listeners.get(method) || [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function launchEdgeCdp(url, options = {}) {
  const edgeBin = findEdgeBinary();
  if (!edgeBin) return null;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-qqweb-edge-e2e-'));
  const proc = spawn(
    edgeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for Edge DevTools port')), 10000);
    proc.stderr.on('data', (chunk) => {
      const m = chunk.toString().match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Edge exited early with code ${code}`));
    });
  });

  const cdp = new CdpSession(browserWsUrl);
  await cdp.connect();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const consoleErrors = [];
  const pageErrors = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p && p.type === 'error') consoleErrors.push(JSON.stringify(p.args || p));
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(JSON.stringify(p.exceptionDetails || p));
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const setViewport = async (width, height, mobile = false) => {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile: Boolean(mobile) },
      sessionId
    );
  };
  await setViewport(390, 844, true);
  if (options.touch) {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }, sessionId);
  }

  const loadPromise = new Promise((resolve) => {
    const list = cdp.listeners.get('Page.loadEventFired') || [];
    list.push(() => resolve());
    cdp.listeners.set('Page.loadEventFired', list);
  });
  await cdp.send('Page.navigate', { url }, sessionId);
  await loadPromise;

  const evalJs = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res && res.exceptionDetails) {
      throw new Error(`Page eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res && res.result ? res.result.value : undefined;
  };

  const waitFor = async (predicateExpr, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await evalJs(`Boolean((() => { return ${predicateExpr}; })())`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for condition: ${predicateExpr}`);
  };

  const close = async () => {
    cdp.close();
    if (!proc.killed) proc.kill();
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  return {
    evalJs,
    waitFor,
    setViewport,
    consoleErrors,
    pageErrors,
    close,
    send: (method, params = {}) => cdp.send(method, params, sessionId),
    on: (method, fn) => cdp.on(method, fn)
  };
}

module.exports = { findEdgeBinary, launchEdgeCdp };
