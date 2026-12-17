'use strict';
// Windows 默认输出音频探针按专用 Chrome 进程树核实静音。
const path = require('path');

module.exports = function createWin32({ root, serial, run }) {
  const DRIVER = path.join(root, 'pc-driver', 'mc.exe');

  function mc(args, timeout = 60000) {
    return serial(() => run(DRIVER, args, timeout));
  }
  async function mcJson(args, timeout) {
    const r = await mc(args, timeout);
    const line = (r.stdout || '').split(/\r?\n/).find((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function treePids(rootPid) {
    const root = Number(rootPid);
    if (!Number.isInteger(root) || root <= 0) return null;
    const arr = await mcJson(['pids', String(root)], 10000);
    if (!Array.isArray(arr)) return null;
    return [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  }

  // 暂停另一音源后，页面状态可能先变为暂停，默认输出端点仍会短暂输出音频缓冲。
  // 只有等到目标进程树的实际输出电平连续为静音后才允许开始新音源，避免切换时双响。
  async function waitForSourceSilent(source, options = {}) {
    const timeoutMs = Math.max(60, Math.min(3000, Number(options.timeoutMs) || 1200));
    const minSettleMs = Math.max(0, Math.min(timeoutMs, Number(options.minSettleMs) >= 0 ? Number(options.minSettleMs) : 260));
    const intervalMs = Math.max(10, Math.min(200, Number(options.intervalMs) || 25));
    const threshold = Number.isFinite(Number(options.threshold)) ? Math.max(0, Number(options.threshold)) : 0.01;
    if (source !== 'qq' && source !== 'ne') {
      return { ok: true, silent: true, skipped: true, reason: 'unknown-source', waitedMs: 0 };
    }
    const rootPid = Number(options.rootPid);
    if (!Number.isInteger(rootPid) || rootPid <= 0) {
      const name = source === 'qq' ? 'QQ 音乐' : '网易云音乐';
      return { ok: false, silent: false, code: 'audio-unverified', error: '无法定位' + name + '播放窗口进程，已取消切换' };
    }

    const started = Date.now();
    const pids = await treePids(rootPid);
    if (!pids) {
      return { ok: false, silent: false, code: 'audio-unverified', error: '无法读取前一音源的进程列表，已取消切换' };
    }
    const target = new Set(pids.length ? pids : [rootPid]);
    let peak = 0;
    let polls = 0;
    let silentStreak = 0;
    let sawAudioSession = false;
    for (;;) {
      const arr = await mcJson(['audio'], 10000);
      if (!Array.isArray(arr)) {
        return { ok: false, silent: false, code: 'audio-unverified', error: '无法读取默认输出设备的声音状态，已取消切换' };
      }
      const rows = arr.filter((x) => x && target.has(Number(x.pid)) && Number(x.state) === 1);
      if (rows.length > 0) sawAudioSession = true;
      peak = rows.reduce((m, x) => Math.max(m, Number(x.peak) || 0), 0);
      polls++;
      if (peak <= threshold) silentStreak++;
      else silentStreak = 0;
      const elapsed = Date.now() - started;
      if (elapsed >= minSettleMs && silentStreak >= 2) {
        return {
          ok: true,
          silent: true,
          source,
          rootPid,
          peak: Number(peak.toFixed(3)),
          waitedMs: elapsed,
          polls,
          sawAudioSession
        };
      }
      if (elapsed >= timeoutMs) break;
      await sleepMs(intervalMs);
    }
    return {
      ok: false,
      silent: false,
      code: 'audio-not-silent',
      error: source === 'qq'
        ? 'QQ 音乐暂停后仍有声音输出，已取消切换，请稍后重试'
        : '网易云暂停后仍有声音输出，已取消切换，请稍后重试',
      source,
      rootPid,
      peak: Number(peak.toFixed(3)),
      waitedMs: Date.now() - started,
      polls
    };
  }

  return { waitForSourceSilent };
};
