'use strict';
// 真实 Chrome 回归：开启伴唱后等待 MV3 service worker 空闲终止（约 30 秒），再切回原唱必须成功，
// 并核对 offscreen 文档已关闭、标签页仍在播放、tabCapture 不再处于 active；随后再次开启/关闭也应正常。
// 默认跳过（需要本机 Chrome 与访问网易云/QQ 音乐页面，约 100 秒）：
//   LMR_REAL_CHROME_IDLE=1 node --test tests/karaoke-idle-real.test.js
// 使用临时 Chrome 配置目录（不触碰项目专用配置），测试后删除。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBrowserSession, browserCandidates } = require('../server/platform/qq-web-cdp');
const { createKaraoke } = require('../server/karaoke');

const enabled = process.env.LMR_REAL_CHROME_IDLE === '1';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const IDLE_WAIT_MS = 40000;
const CASES = [
  { source: 'ne', url: 'https://music.163.com/' },
  { source: 'qq', url: 'https://y.qq.com/' }
];

function findChrome() {
  const list = browserCandidates({ platform: process.platform });
  return list.find(p => /chrome/i.test(path.basename(p)) && fs.existsSync(p)) || '';
}

async function waitFor(fn, timeoutMs = 5000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

test('真实 Chrome：伴唱开启超过 service worker 空闲时间后仍能切回原唱（网易云与 QQ）', {
  skip: enabled ? false : '设置 LMR_REAL_CHROME_IDLE=1 才运行真实 Chrome 休眠回归（需要本机 Chrome 和网络，约 100 秒）',
  timeout: 200000
}, async (t) => {
  const chromePath = findChrome();
  assert.ok(chromePath, '未找到 Google Chrome');

  for (const item of CASES) {
    await t.test(item.source, async () => {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `lmr-karaoke-idle-${item.source}-`));
      let session = null;
      try {
        session = await createBrowserSession({
          executablePath: chromePath,
          profileDir,
          platform: process.platform,
          headed: true,
          muteAudio: false,
          observeAutoplay: true,
          allowInputClick: true,
          nonActivating: true,
          startupTimeoutMs: 20000
        });
        await session.navigate(item.url);
        const ready = await waitFor(async () => {
          try { return (await session.evaluate('document.readyState')) === 'complete'; } catch (_) { return false; }
        }, 30000, 500);
        assert.equal(ready, true, '页面未加载完成');
        await sleep(1200);

        // 页面内带用户手势启动 1kHz 测试音（不登录、不播放歌曲）。
        const tone = await session.activateOfficialPrompt(`(async () => {
          const ctx = new AudioContext();
          await ctx.resume();
          const osc = ctx.createOscillator();
          osc.frequency.value = 1000;
          const gain = ctx.createGain();
          gain.gain.value = 0.2;
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start();
          window.__ktvTone = { ctx, osc };
          return { state: ctx.state };
        })()`, { awaitPromise: true });
        assert.equal(tone && tone.state, 'running', '测试音未能启动');

        const mgr = createKaraoke({ getSession: src => (src === item.source ? session : null) });
        assert.equal(mgr.supported, true);
        const started = await mgr.set(item.source, true);
        assert.equal(started.ok, true, JSON.stringify(started));

        const offscreenTarget = async () => {
          const list = await session.listTargets();
          return list.find(t => /^chrome-extension:\/\/[^/]+\/offscreen\.html$/.test(String(t.url || '').split(/[?#]/)[0])) || null;
        };
        const firstOff = await offscreenTarget();
        assert.ok(firstOff, '开启后应存在 offscreen 文档');
        const extId = new URL(firstOff.url).host;
        const swTargets = async () => (await session.listTargets([{ type: 'service_worker' }]))
          .filter(t => String(t.url || '').startsWith(`chrome-extension://${extId}/`));
        assert.ok(await waitFor(async () => (await swTargets())[0] || null, 3000), '开启时 service worker 应存在');

        // 等待超过 MV3 service worker 约 30 秒的空闲终止时间。
        await sleep(IDLE_WAIT_MS);
        assert.equal((await swTargets()).length, 0, '等待后 service worker 应已休眠（否则未覆盖休眠场景）');
        assert.ok(await offscreenTarget(), 'service worker 休眠后 offscreen 文档应仍持有采集');

        const stopStart = Date.now();
        const stopped = await mgr.set(item.source, false);
        const stopMs = Date.now() - stopStart;
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
        assert.equal(stopped.on, false);
        assert.equal(mgr.status()[item.source].on, false);
        assert.ok(stopMs < 1500, `休眠后关闭应直接停止，不应等待超时（实际 ${stopMs}ms）`);
        assert.equal(await offscreenTarget(), null, '停止后 offscreen 文档应关闭');
        const toneAfter = await session.evaluate('window.__ktvTone && window.__ktvTone.ctx.state').catch(() => null);
        assert.equal(toneAfter, 'running', '切回原唱后标签页应继续正常播放');

        // 再次开启（service worker 仍休眠）与关闭都应正常。
        const restarted = await mgr.set(item.source, true);
        assert.equal(restarted.ok, true, JSON.stringify(restarted));
        assert.ok(await offscreenTarget(), '再次开启后应重新创建 offscreen 文档');
        const stoppedAgain = await mgr.set(item.source, false);
        assert.equal(stoppedAgain.ok, true, JSON.stringify(stoppedAgain));

        // 唤醒 service worker，核对 tabCapture 已无进行中的采集。
        await session.startServiceWorker(extId);
        const sw = await waitFor(async () => (await swTargets())[0] || null, 3000);
        assert.ok(sw, '应能唤醒 service worker');
        const captured = await session.evaluateInTarget(sw.targetId, 'chrome.tabCapture.getCapturedTabs()', { awaitPromise: true });
        const activeTabs = (Array.isArray(captured) ? captured : []).filter(t => t && t.status === 'active');
        assert.equal(activeTabs.length, 0, `停止后不应仍有 active 采集：${JSON.stringify(captured)}`);
      } finally {
        if (session) await session.close().catch(() => {});
        try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
      }
    });
  }
});
