'use strict';
// 仅在服务端经 CDP 显式触发后运行：把专用标签页的声音送到 offscreen 做伴唱处理。
// 不读取页面内容或账号信息，也不在任何标签页里注入脚本。

async function ensureOffscreen() {
  try {
    if (await chrome.offscreen.hasDocument()) return;
  } catch (_) {}
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: '处理本专用窗口标签页音频，用于原唱/伴唱切换'
  });
}

async function findTabForHost(host) {
  const tabs = await chrome.tabs.query({});
  return tabs.find(tab => {
    if (!tab || typeof tab.id !== 'number') return false;
    try {
      return new URL(tab.url || tab.pendingUrl || '').host === host;
    } catch (_) {
      return false;
    }
  }) || null;
}

async function releaseActiveCapture() {
  let hadDocument = false;
  try { hadDocument = await chrome.offscreen.hasDocument(); } catch (_) { hadDocument = false; }
  if (!hadDocument) return;
  try { await chrome.runtime.sendMessage({ type: 'stop' }); } catch (_) {}
  try { await chrome.offscreen.closeDocument(); } catch (_) {}
}

async function requestStreamId(tabId) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      if (streamId) return streamId;
    } catch (error) {
      lastError = error;
      // 旧采集流刚释放时 Chrome 可能短暂仍报 active stream；稍等重试即可。
      if (!/active stream/i.test(String((error && error.message) || error || ''))) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  throw lastError || new Error('no-stream-id');
}

self.startForHost = async (host) => {
  const tab = await findTabForHost(String(host || ''));
  if (!tab) return { ok: false, error: 'tab-not-found' };
  // 页面重载后旧 tabCapture 流虽然仍为 live 但不再传声音；先彻底释放旧流再重新取流。
  await releaseActiveCapture();
  const streamId = await requestStreamId(tab.id);
  if (!streamId) return { ok: false, error: 'no-stream-id' };
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({ type: 'start', streamId });
  return result && result.ok ? { ok: true, tabId: tab.id } : { ok: false, error: (result && result.error) || 'start-failed' };
};

self.stopCapture = async () => {
  let stopped = false;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'stop' });
    stopped = Boolean(result && result.ok);
  } catch (_) {
    // offscreen 文档不在时无需再停一次；关闭文档同样会释放采集。
  }
  try { await chrome.offscreen.closeDocument(); } catch (_) {}
  return { ok: true, stopped };
};
