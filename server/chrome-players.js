'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { browserCandidates, createBrowserSession, validateDedicatedProfile } = require('./platform/qq-web-cdp');
const { setTimeout: delay } = require('node:timers/promises');
const { OFFICIAL_ORIGIN, PLAYER_PATH, startupAudioHoldExpression } = require('./platform/qq-web');

const SITES = {
  netease: { name: '网易云音乐', url: 'https://music.163.com/' },
  qq: { name: 'QQ 音乐', url: OFFICIAL_ORIGIN + PLAYER_PATH }
};

function chromeProfiles({ platform = process.platform, env = process.env, home } = {}) {
  const h = home || env.HOME || env.USERPROFILE || os.homedir();
  const root = platform === 'win32'
    ? path.win32.join(env.LOCALAPPDATA || path.win32.join(h, 'AppData', 'Local'), 'lan-music-remote')
    : path.posix.join(h, 'Library', 'Application Support', 'lan-music-remote');
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return Object.fromEntries(Object.keys(SITES).map(source => [source, paths.join(root, `chrome-${source}`)]));
}

async function holdQQStartupAudio(session, origin) {
  // Chrome 记住站点交互后，QQ 官网启动会自动续播旧曲。打开专用窗口时持续观察页面：
  // 一旦官网开始播放，立即用官网自身的暂停控件/媒体暂停压回暂停，确保手机点播前没有旧曲出声。
  const started = Date.now();
  const deadline = started + 12000;
  let readyAt = 0;
  let lastPauseAt = 0;
  let pauseCount = 0;
  while (Date.now() < deadline && session.isAlive()) {
    let probe = null;
    try {
      probe = await session.evaluate(startupAudioHoldExpression(origin));
    } catch {}
    const now = Date.now();
    if (probe && probe.__wrongPage === true) {
      if (probe.pageReady) {
        if (!readyAt) readyAt = now;
        if (now - readyAt >= 180) return { ok: true, paused: false, pauseCount, skipped: 'wrong-page' };
      }
      await delay(25);
      continue;
    }
    if (probe && probe.paused === true) {
      pauseCount++;
      lastPauseAt = now;
      await delay(240);
      continue;
    }
    if (probe && probe.pageReady === true) {
      if (!readyAt) readyAt = now;
      if (pauseCount > 0) {
        if (now - lastPauseAt >= 1200 &&
          (probe.promptVisible === true || now - lastPauseAt >= 2200)) {
          return { ok: true, paused: true, pauseCount, promptVisible: probe.promptVisible === true, waitedMs: now - started };
        }
      } else if (now - readyAt >= 4200) {
        // 官网在记住站点交互后可能晚于页面就绪才自动续播旧曲；保留观察器覆盖这段延迟，
        // 确认整段窗口都安静后才释放，避免手机请求前漏出旧曲。
        return { ok: true, paused: false, pauseCount: 0, promptVisible: probe.promptVisible === true, waitedMs: now - started };
      }
    }
    await delay(18);
  }
  return { ok: false, paused: false, pauseCount, timeout: true, waitedMs: Date.now() - started };
}

function chromeProfileExists(source, options = {}) {
  const platform = options.platform || process.platform;
  const profileDir = chromeProfiles({ ...options, platform })[source];
  if (!profileDir) return false;
  try {
    return fs.statSync(profileDir).isDirectory();
  } catch {
    return false;
  }
}

async function openChromePlayer(source, options = {}) {
  const site = SITES[source];
  if (!site || !Object.hasOwn(SITES, source)) throw new Error('不支持的音乐来源');
  const platform = options.platform || process.platform;
  if (!['win32', 'darwin'].includes(platform)) throw new Error('专用 Chrome 播放器支持 Windows 和 macOS');
  const executableCandidates = browserCandidates({ ...options, platform }).filter(candidate =>
    /[/\\](chrome\.exe|Google Chrome|Google Chrome for Testing)$/i.test(candidate) &&
    (options.exists || fs.existsSync)(candidate));
  if (!executableCandidates.length) {
    throw new Error(platform === 'darwin'
      ? '未找到 Google Chrome 或 Chrome for Testing，请确认已安装到“应用程序”文件夹'
      : '未找到 Google Chrome 或 Chrome for Testing，请确认电脑已安装 Chrome');
  }
  const profileDir = chromeProfiles({ ...options, platform })[source];
  for (const directory of [path.dirname(profileDir), profileDir]) {
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error('专用 Chrome 配置目录指向了其他位置，请恢复为项目目录');
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const realProfile = fs.realpathSync(profileDir);
  // macOS 的 /var、/tmp 等系统路径本身是符号链接；用真实父目录解析预期路径，避免把正常的系统路径误判为配置被重定向。
  const expectedProfile = platform === 'win32'
    ? profileDir
    : path.posix.join(fs.realpathSync(path.dirname(profileDir)), path.posix.basename(profileDir));
  const sameProfile = platform === 'win32'
    ? realProfile.toLowerCase() === expectedProfile.toLowerCase() : realProfile === expectedProfile;
  if (!sameProfile || !validateDedicatedProfile(realProfile, { ...options, platform }).ok) {
    throw new Error('专用 Chrome 配置目录指向了其他位置，请恢复为项目目录');
  }
  const createSession = options.createSession || createBrowserSession;
  const retryDelayMs = options.retryDelayMs !== undefined ? Math.max(0, Number(options.retryDelayMs) || 0) : 500;
  const fallbackCodes = new Set(['browser-start-failed', 'page-not-ready', 'browser-disconnected', 'browser-timeout']);
  const candidateKind = candidate => (/Google Chrome for Testing$/i.test(candidate)
    ? 'chrome-for-testing'
    : /msedge\.exe$/i.test(candidate) ? 'edge' : 'chrome');
  const candidatesToTry = [];
  const seenKinds = new Set();
  for (const candidate of executableCandidates) {
    const kind = candidateKind(candidate);
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    candidatesToTry.push(candidate);
  }
  let session = null;
  let lastStartError = null;
  for (let i = 0; i < candidatesToTry.length && !session; i++) {
    const executablePath = candidatesToTry[i];
    const hasNextCandidate = i < candidatesToTry.length - 1;
    const startSession = () => createSession({
      executablePath, profileDir, platform, headed: true, muteAudio: false, observeAutoplay: true,
      allowInputClick: options.allowInputClick === true,
      nonActivating: options.nonActivating === true
    });
    try {
      session = await startSession();
    } catch (error) {
      if (!error || error.code !== 'browser-start-failed') {
        if (hasNextCandidate && error && fallbackCodes.has(error.code)) {
          lastStartError = error;
          continue;
        }
        throw error;
      }
      // 首次启动偶发握手超时或浏览器还没就绪时重试一次；配置真的被占用会再次失败并如实提示。
      await delay(retryDelayMs);
      try {
        session = await startSession();
      } catch (retryError) {
        if (hasNextCandidate && retryError && fallbackCodes.has(retryError.code)) {
          lastStartError = retryError;
          continue;
        }
        throw retryError;
      }
    }
  }
  if (!session) throw lastStartError || new Error('专用浏览器启动失败');
  let mediaHold = null;
  let failed = false;
  try {
    if (source === 'qq' && typeof session.holdStartupMedia === 'function') {
      mediaHold = await session.holdStartupMedia();
    }
    await session.navigate(site.url);
    const origin = new URL(site.url).origin;
    if (source === 'qq') await holdQQStartupAudio(session, origin);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && session.isAlive()) {
      const ready = await session.evaluate(
        `location.origin === ${JSON.stringify(origin)} && document.readyState !== 'loading' && Boolean(document.title)`
      ).catch(() => false);
      if (ready === true) return session;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('官方网页没有在可见窗口加载完成');
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (mediaHold && typeof session.releaseStartupMedia === 'function') {
      try { await session.releaseStartupMedia(mediaHold); } catch {}
    }
    if (failed) await session.close();
  }
}

module.exports = { SITES, chromeProfiles, chromeProfileExists, openChromePlayer };
