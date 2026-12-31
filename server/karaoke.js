'use strict';
// 原唱/伴唱切换：在专用 Chrome 窗口中加载本地扩展，由扩展采集当前标签页声音，
// 在 offscreen 中用 Web Audio 实时合成伴唱（a2 参数）。不注入页面、不读取账号信息。
const fs = require('node:fs');
const path = require('node:path');

const SOURCES = Object.freeze({ ne: 'music.163.com', qq: 'y.qq.com' });
const DEFAULT_EXTENSION_DIR = path.join(__dirname, '..', 'extension', 'ktv');
const ERROR_TEXT = Object.freeze({
  'player-not-running': '专用播放器窗口未运行，请先打开播放器',
  'tab-not-found': '没有找到对应的专用播放器标签页',
  'extension-unavailable': '当前浏览器不支持伴唱处理扩展',
  'extension-failed': '伴唱处理扩展未能加载',
  'start-failed': '伴唱没能开启，请重试',
  'restart-failed': '伴唱没能开启，请重试',
  'stop-failed': '恢复原唱失败，请重试'
});

function codedError(code, message, cause) {
  const error = new Error(message || ERROR_TEXT[code] || code);
  error.code = code;
  error.expose = true;
  if (cause) error.cause = cause;
  return error;
}

function createKaraoke(options = {}) {
  const getSession = typeof options.getSession === 'function' ? options.getSession : () => null;
  const extensionDir = options.extensionDir || DEFAULT_EXTENSION_DIR;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const wait = typeof options.wait === 'function'
    ? options.wait
    : ms => new Promise(resolve => setTimeout(resolve, ms));
  const swPollMs = options.swPollMs !== undefined ? Math.max(20, Number(options.swPollMs) || 20) : 120;
  const swTimeoutMs = options.swTimeoutMs !== undefined ? Math.max(50, Number(options.swTimeoutMs) || 50) : 4000;
  // 页面整页重新加载后，旧 tabCapture 音频流仍显示 live 却不再传声音；稍等页面落定后自动重新采集。
  const reloadDelayMs = options.reloadDelayMs !== undefined ? Math.max(0, Number(options.reloadDelayMs) || 0) : 500;
  const afterCapture = typeof options.afterCapture === 'function' ? options.afterCapture : null;
  const recoverPlayback = typeof options.recoverPlayback === 'function' ? options.recoverPlayback : null;

  const state = {
    ne: { on: false, error: null },
    qq: { on: false, error: null }
  };
  // 每个来源记住扩展加载在哪个浏览器会话上；窗口重开后必须重新加载。
  const extBySource = { ne: null, qq: null };
  const knownSession = { ne: null, qq: null };
  const watchers = { ne: null, qq: null };
  let supported = false;
  try {
    supported = fs.statSync(path.join(extensionDir, 'manifest.json')).isFile();
  } catch (_) {
    supported = false;
  }
  let chain = Promise.resolve();

  function runExclusive(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  }

  function sessionAlive(session) {
    if (!session) return false;
    if (typeof session.isAlive === 'function') return session.isAlive() === true;
    return true;
  }

  function clearWatcherTimer(source) {
    const entry = watchers[source];
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function unwatch(source) {
    clearWatcherTimer(source);
    const entry = watchers[source];
    if (!entry) return;
    watchers[source] = null;
    try {
      if (typeof entry.off === 'function') entry.off();
    } catch (_) {}
  }

  function failureInfo(error, fallbackCode) {
    const rawCode = error && error.code ? String(error.code) : '';
    const code = rawCode && ERROR_TEXT[rawCode] ? rawCode : fallbackCode;
    const message = (error && error.expose && error.message) || ERROR_TEXT[code] || ERROR_TEXT[fallbackCode];
    return { code, message };
  }

  // 开始采集后：若页面当时正在出声，由平台层通过官网控件短暂暂停再续播，让 Chrome 把已有声音重新送到采集流。
  // 如果这一步失败，撤掉采集（恢复直通原声）；若暂停已经发生，平台层再尝试续播一次。
  async function completeStart(source, session) {
    let captureOn = false;
    try {
      await enable(source, session);
      captureOn = true;
      if (afterCapture) await afterCapture(source);
      state[source] = { on: true, error: null };
    } catch (error) {
      if (captureOn) {
        try { await disable(source, session); } catch (_) {}
      }
      if (error && error.pausedByUs && recoverPlayback) {
        let resumed = false;
        try { resumed = (await recoverPlayback(source)) === true; } catch (_) { resumed = false; }
        if (resumed) {
          error = Object.assign(new Error('伴唱没能开启，已恢复原播放'), { code: 'restart-failed', expose: true });
        }
      }
      throw error;
    }
  }

  function watch(source, session) {
    if (!session || typeof session.onPageNavigation !== 'function') return;
    if (watchers[source] && watchers[source].session === session) return;
    unwatch(source);
    const entry = { session, timer: null, off: null };
    entry.off = session.onPageNavigation(() => {
      if (watchers[source] !== entry || !state[source].on) return;
      clearWatcherTimer(source);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (watchers[source] !== entry || !state[source].on) return;
        void runExclusive(async () => {
          refresh();
          if (watchers[source] !== entry || !state[source].on || getSession(source) !== session) return;
          try {
            await completeStart(source, session);
          } catch (error) {
            const info = failureInfo(error, 'start-failed');
            state[source] = { on: false, error: info.message };
          }
        });
      }, reloadDelayMs);
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    });
    watchers[source] = entry;
  }

  function refresh() {
    for (const source of Object.keys(SOURCES)) {
      const session = getSession(source);
      const current = sessionAlive(session) ? session : null;
      if (current !== knownSession[source]) {
        // 窗口关闭或换成了新的浏览器会话：旧采集随旧窗口失效，状态归零。
        state[source] = { on: false, error: null };
        extBySource[source] = null;
        knownSession[source] = current;
        unwatch(source);
      }
    }
  }

  function status() {
    refresh();
    return {
      supported,
      ne: { on: state.ne.on, error: state.ne.error },
      qq: { on: state.qq.on, error: state.qq.error }
    };
  }

  function reset(source) {
    if (Object.hasOwn(SOURCES, source)) {
      unwatch(source);
      state[source] = { on: false, error: null };
      extBySource[source] = null;
      knownSession[source] = sessionAlive(getSession(source)) ? getSession(source) : null;
    }
  }

  function resetAll() {
    for (const source of Object.keys(SOURCES)) reset(source);
  }

  async function waitForServiceWorker(session, extId, timeoutMs) {
    const deadline = now() + timeoutMs;
    while (true) {
      let targets = [];
      try {
        targets = await session.listTargets([{ type: 'service_worker' }]);
      } catch (_) {
        targets = [];
      }
      const prefix = `chrome-extension://${extId}/`;
      const found = (Array.isArray(targets) ? targets : [])
        .find(t => t && t.targetId && String(t.url || '').startsWith(prefix));
      if (found) return found;
      if (now() >= deadline) return null;
      await wait(swPollMs);
    }
  }

  async function wakeServiceWorker(session, extId) {
    // 扩展 service worker 空闲约 30 秒后会被 Chrome 终止；triggerAction 不能可靠唤醒它。
    // 浏览器支持时先经页面会话的 ServiceWorker.startWorker 直接启动，否则退回轮询等待。
    if (typeof session.startServiceWorker !== 'function') return false;
    try {
      await session.startServiceWorker(extId);
      return true;
    } catch (_) {
      return false;
    }
  }

  function offscreenUrl(extId) {
    return `chrome-extension://${extId}/offscreen.html`;
  }

  // 直接停止持有采集流的 offscreen 文档：伴唱期间它始终存活，不随 service worker 休眠而消失。
  // 返回 'stopped' 已停止并尽量关闭文档；'none' 文档不存在（采集流已随之结束）；'failed' 无法确认或停止失败。
  async function stopViaOffscreen(session, extId) {
    const wanted = offscreenUrl(extId);
    const findTarget = async () => {
      let list;
      try {
        list = await session.listTargets();
      } catch (_) {
        return undefined;
      }
      if (!Array.isArray(list)) return undefined;
      return list.find(t => t && t.targetId && String(t.url || '').split(/[?#]/)[0] === wanted) || null;
    };
    const target = await findTarget();
    if (target === undefined) return 'failed';
    if (!target) return 'none';
    let result = null;
    try {
      result = await session.evaluateInTarget(target.targetId, 'self.lmrStopCapture()', { awaitPromise: true, timeout: 4000 });
    } catch (_) {
      result = null;
    }
    if (result && result.ok === true) {
      if (typeof session.closeTarget === 'function') {
        try { await session.closeTarget(target.targetId); } catch (_) {}
      }
      return 'stopped';
    }
    // 目标可能在调用瞬间被关闭或刷新：文档已不在，采集流也随之结束。
    const again = await findTarget();
    if (again === null) return 'stopped';
    return 'failed';
  }

  async function resolveTab(session, source) {
    const tabs = await session.listTargets([{ type: 'tab' }]);
    // 扩展 offscreen 文档也会出现在 tab 列表里；只考虑网页标签页。
    const list = (Array.isArray(tabs) ? tabs : [])
      .filter(t => t && t.targetId && !/^(chrome|chrome-extension|devtools|edge):/i.test(String(t.url || '')));
    const host = SOURCES[source];
    const byHost = list.find(t => {
      try {
        return t && t.targetId && new URL(t.url).host === host;
      } catch (_) {
        return false;
      }
    });
    if (byHost) return byHost;
    // 专用窗口正常只有一个标签页；页面还停在 about:blank 时按唯一标签页兜底。
    if (list.length === 1 && list[0] && list[0].targetId) return list[0];
    return null;
  }

  async function ensureExtension(session, source) {
    const cached = extBySource[source];
    if (cached && cached.session === session && cached.id) return cached.id;
    if (typeof session.loadExtension !== 'function' || typeof session.triggerAction !== 'function' ||
      typeof session.evaluateInTarget !== 'function' || typeof session.listTargets !== 'function') {
      throw codedError('extension-unavailable');
    }
    let id = '';
    try {
      id = await session.loadExtension(extensionDir);
    } catch (_) {
      throw codedError('extension-failed');
    }
    if (!id) throw codedError('extension-failed');
    extBySource[source] = { session, id };
    return id;
  }

  async function enable(source, session) {
    const extId = await ensureExtension(session, source);
    if (typeof session.enablePageEvents === 'function') {
      try { await session.enablePageEvents(); } catch (_) {}
    }
    let tab;
    try {
      tab = await resolveTab(session, source);
    } catch (_) {
      throw codedError('start-failed');
    }
    if (!tab) throw codedError('tab-not-found');
    try {
      await session.triggerAction(extId, tab.targetId);
    } catch (_) {
      throw codedError('start-failed');
    }
    // triggerAction 只负责授予 activeTab；service worker 空闲休眠后由页面会话的 startWorker 启动。
    await wakeServiceWorker(session, extId);
    const sw = await waitForServiceWorker(session, extId, swTimeoutMs);
    if (!sw) throw codedError('start-failed');
    let result;
    try {
      result = await session.evaluateInTarget(
        sw.targetId,
        `self.startForHost(${JSON.stringify(SOURCES[source])})`,
        { awaitPromise: true, timeout: 12000 }
      );
    } catch (_) {
      throw codedError('start-failed');
    }
    if (!result || result.ok !== true) {
      if (result && result.error === 'tab-not-found') throw codedError('tab-not-found');
      throw codedError('start-failed');
    }
    watch(source, session);
  }

  async function disable(source, session) {
    const ext = extBySource[source];
    if (!ext || ext.session !== session || !ext.id) return;
    const extId = ext.id;
    // 优先直接停止并关闭 offscreen 文档（采集流的实际持有者），不依赖可能已休眠的 service worker。
    const direct = await stopViaOffscreen(session, extId);
    if (direct === 'stopped' || direct === 'none') return;
    // 兜底：offscreen 文档仍在但直接停止失败时，唤醒 service worker 走原 stopCapture 再试。
    await wakeServiceWorker(session, extId);
    const sw = await waitForServiceWorker(session, extId, Math.min(swTimeoutMs, 2000));
    if (!sw) throw codedError('stop-failed');
    let result;
    try {
      result = await session.evaluateInTarget(sw.targetId, 'self.stopCapture()', { awaitPromise: true, timeout: 6000 });
    } catch (_) {
      throw codedError('stop-failed');
    }
    if (!result || result.ok !== true) throw codedError('stop-failed');
  }

  function set(source, on) {
    if (!Object.hasOwn(SOURCES, source)) {
      return Promise.resolve({ ok: false, code: 'invalid-source', error: '不支持的音乐来源' });
    }
    if (!supported) {
      return Promise.resolve({ ok: false, code: 'unsupported', error: '当前版本不支持伴唱切换' });
    }
    const want = on === true;
    return runExclusive(async () => {
      refresh();
      if (want && state[source].on) {
        return { ok: true, platform: source, on: true, karaoke: status() };
      }
      if (!want) clearWatcherTimer(source);
      if (!want && !state[source].on) {
        return { ok: true, platform: source, on: false, karaoke: status() };
      }
      const session = getSession(source);
      if (!sessionAlive(session)) {
        state[source] = { on: false, error: null };
        return {
          ok: false, platform: source, on: false, code: 'player-not-running',
          error: ERROR_TEXT['player-not-running'], karaoke: status()
        };
      }
      try {
        if (want) {
          await completeStart(source, session);
        } else {
          await disable(source, session);
          state[source] = { on: false, error: null };
        }
        return { ok: true, platform: source, on: want, karaoke: status() };
      } catch (error) {
        const info = failureInfo(error, want ? 'start-failed' : 'stop-failed');
        // 开启失败：保持原唱；关闭失败：处理链路可能仍在，如实保持开启并带上错误。
        state[source] = { on: want ? false : true, error: info.message };
        return { ok: false, platform: source, on: state[source].on, code: info.code, error: info.message, karaoke: status() };
      }
    });
  }

  return { supported, status, set, reset, resetAll };
}

module.exports = { createKaraoke, ERROR_TEXT, SOURCES };
