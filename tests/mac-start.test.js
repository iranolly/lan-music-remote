'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { browserCandidates, resolveBrowserExecutable, buildBrowserArgs } = require('../server/platform/qq-web-cdp');
const { openChromePlayer, chromeProfiles } = require('../server/chrome-players');

const root = path.resolve(__dirname, '..');

function resolveShell() {
  if (process.platform !== 'win32') {
    for (const candidate of ['/bin/sh', '/usr/bin/sh']) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const found = spawnSync('sh', ['-c', 'cygpath -w "$(command -v sh)"'], { encoding: 'utf8' });
  if (found.status !== 0) return null;
  const p = String(found.stdout || '').trim();
  return p && fs.existsSync(p) ? p : null;
}

function makeIsolatedPath(tmp) {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (process.platform === 'win32') {
    // Git Bash /usr/bin and /bin do not contain node.exe; keep utilities available for sh.
    return `${bin}:/usr/bin:/bin`;
  }
  const probeShell = resolveShell();
  for (const tool of ['dirname', 'tr']) {
    const r = spawnSync(probeShell, ['-c', `command -v ${tool}`], { encoding: 'utf8' });
    const target = String(r.stdout || '').trim();
    assert.ok(target, `missing shell utility ${tool}`);
    fs.symlinkSync(target, path.join(bin, tool));
  }
  return bin;
}

function writeFakeNode(binDir, major) {
  const file = path.join(binDir, 'node');
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" = "-p" ]; then
  printf '%s\\n' '${major}'
elif [ "$1" = "-v" ]; then
  printf 'v%s.0.0\\n' '${major}'
else
  printf 'ARGS:%s\\n' "$*"
fi
`, { mode: 0o755 });
  try { fs.chmodSync(file, 0o755); } catch {}
  return file;
}

test('macOS 启动脚本与重新登录入口保持 LF、语法有效且只依赖 Node/项目脚本', { skip: !resolveShell() && 'no POSIX sh available' }, () => {
  const sh = resolveShell();
  for (const name of ['start.sh', 'start.command', 'start-chrome-login.command']) {
    const buf = fs.readFileSync(path.join(root, name));
    assert.equal(buf.includes(13), false, `${name} 必须是 LF（不能含 CRLF）`);
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${name} 不能带 BOM`);
    const syntax = spawnSync(sh, ['-n', name], { cwd: root, encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name} 语法检查失败: ${syntax.stderr || ''}`);
  }
  const startSh = fs.readFileSync(path.join(root, 'start.sh'), 'utf8');
  assert.match(startSh, /command -v node/);
  assert.match(startSh, /\/opt\/homebrew\/bin\/node/);
  assert.match(startSh, /\/usr\/local\/bin\/node/);
  assert.match(startSh, /Node\.js 版本过低/);
  assert.match(startSh, /未找到 Node\.js/);
  assert.match(startSh, /--login/);
  assert.match(startSh, /server\/chrome-login\.js/);
  assert.match(startSh, /server\/chrome-service\.js/);
  assert.equal(/mc\.exe|powershell|osascript|sudo|chmod/.test(startSh), false);
  const startCommand = fs.readFileSync(path.join(root, 'start.command'), 'utf8');
  assert.match(startCommand, /\.\/start\.sh/);
  assert.match(startCommand, /read -r _/);
  const loginCommand = fs.readFileSync(path.join(root, 'start-chrome-login.command'), 'utf8');
  assert.match(loginCommand, /\.\/start\.sh --login/);
  assert.match(loginCommand, /read -r _/);
});

test('Finder 双击路径：缺少 Node 或版本过低时给出清楚报错，登录入口复用同一 profile 入口', { skip: !resolveShell() && 'no POSIX sh available' }, () => {
  const sh = resolveShell();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-mac-start-'));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const basePath = makeIsolatedPath(tmp);
    // 1) 没有 node：start.sh / start.command 都返回非零并给出中文提示，不进入服务代码。
    let r = spawnSync(sh, ['start.sh'], {
      cwd: root,
      env: { ...process.env, PATH: basePath, HOME: path.join(tmp, 'home'), LMR_DISABLE_NODE_FALLBACK: '1' },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未找到 Node\.js/);
    r = spawnSync(sh, ['start.command'], {
      cwd: root,
      env: { ...process.env, PATH: basePath, HOME: path.join(tmp, 'home'), LMR_DISABLE_NODE_FALLBACK: '1' },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未找到 Node\.js/);
    assert.equal(r.stdout.includes('按回车键关闭窗口'), false, '非交互运行不等待回车');
    // 2) Node 16：明确报版本过低。
    writeFakeNode(bin, 16);
    r = spawnSync(sh, ['start.sh'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${basePath}`, HOME: path.join(tmp, 'home'), LMR_DISABLE_NODE_FALLBACK: '1' },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Node\.js 版本过低/);
    // 3) Node 20：默认进入双 Chrome 服务；--login 进入重新登录入口（同一个 chrome-login.js / profile 解析）。
    writeFakeNode(bin, 20);
    r = spawnSync(sh, ['start.sh'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${basePath}`, HOME: path.join(tmp, 'home') },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^ARGS:server\/chrome-service\.js/m);
    r = spawnSync(sh, ['start.sh', '--login'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${basePath}`, HOME: path.join(tmp, 'home') },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^ARGS:server\/chrome-login\.js/m);
    r = spawnSync(sh, ['start-chrome-login.command'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${basePath}`, HOME: path.join(tmp, 'home') },
      encoding: 'utf8', timeout: 10000
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^ARGS:server\/chrome-login\.js/m);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('macOS Chrome 路径覆盖 Apple Silicon/Intel 通用应用位置并优先 Chrome，不依赖 Edge', async () => {
  const home = '/Users/music';
  const candidates = browserCandidates({ platform: 'darwin', home });
  const appChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const userChrome = '/Users/music/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const appEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  const harmoCft = '/Users/music/harmo-imac-test/chrome-cft-138/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  assert.ok(candidates.includes(appChrome));
  assert.ok(candidates.includes(userChrome));
  assert.ok(candidates.includes(harmoCft), 'macOS 候选路径包含 HarmoChrono 使用的 Chrome for Testing 138');
  assert.ok(candidates.indexOf(harmoCft) < candidates.indexOf(appChrome), '已有 Harmo Chrome for Testing 时优先沿用');
  assert.ok(candidates.indexOf(appChrome) < candidates.indexOf(appEdge));
  assert.ok(candidates.indexOf(userChrome) < candidates.indexOf(appEdge));
  assert.equal(resolveBrowserExecutable({ platform: 'darwin', env: { HOME: home }, home, exists: p => p === harmoCft }).path, harmoCft);
  assert.equal(resolveBrowserExecutable({ platform: 'darwin', env: { HOME: home }, home, exists: p => p === appChrome }).path, appChrome);
  assert.equal(resolveBrowserExecutable({ platform: 'darwin', env: { HOME: home }, home, exists: p => p === userChrome }).path, userChrome);
  assert.deepEqual(chromeProfiles({ platform: 'darwin', home }), {
    netease: '/Users/music/Library/Application Support/lan-music-remote/chrome-netease',
    qq: '/Users/music/Library/Application Support/lan-music-remote/chrome-qq'
  });
  const args = buildBrowserArgs({ profileDir: '/Users/music/Library/Application Support/lan-music-remote/chrome-qq', muteAudio: false, headed: true, nonActivating: true });
  assert.ok(args.includes('--no-startup-window'));
  assert.ok(!args.includes('about:blank'));
  assert.ok(!args.some(arg => /autoplay-policy|no-sandbox|disable-web-security|disable-features/.test(arg)));
  await assert.rejects(
    openChromePlayer('qq', { platform: 'darwin', home, env: { HOME: home }, exists: () => false }),
    /未找到 Google Chrome/
  );
});

test('macOS 重新登录与退出清理：SIGHUP/q/Ctrl+C 只关闭本项目会话；静音确认只标注网页状态', () => {
  const serviceSource = fs.readFileSync(path.join(root, 'server', 'chrome-service.js'), 'utf8');
  const loginSource = fs.readFileSync(path.join(root, 'server', 'chrome-login.js'), 'utf8');
  const cdpSource = fs.readFileSync(path.join(root, 'server', 'platform', 'qq-web-cdp.js'), 'utf8');
  assert.match(serviceSource, /process\.once\('SIGHUP', handleSignal\)/);
  assert.match(serviceSource, /process\.once\('SIGINT', handleSignal\)/);
  assert.match(serviceSource, /process\.once\('SIGTERM', handleSignal\)/);
  assert.match(serviceSource, /confirmation: 'page-state'/);
  assert.match(serviceSource, /systemAudioVerified: false/);
  assert.match(serviceSource, /silenceCheck: osPlatform === 'win32' \? 'system-output-probe' : 'page-state-only'/);
  assert.equal(/pkill|killall|taskkill|osascript|mc\.exe/.test(serviceSource), false, '退出只清理本项目 Chrome 会话，不杀其它进程或依赖 Windows 工具');
  assert.match(loginSource, /process\.once\('SIGHUP', handleSignal\)/);
  assert.match(loginSource, /openChromePlayer\(source\)/);
  assert.equal(/allowInputClick|nonActivating|pkill|killall|taskkill/.test(loginSource), false, '重新登录使用普通可见窗口并复用同一专用配置，不启用首播点击或强杀进程');
  assert.match(cdpSource, /\(platform === 'win32' \|\| platform === 'darwin'\) && options\.nonActivating === true/);
});

test('macOS 切源静音只返回网页状态确认，不把未知或播放中页面当作静音', async () => {
  const { createChromeService } = require('../server/chrome-service');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmr-mac-silence-'));
  let playing = false;
  let known = true;
  const session = {
    isAlive: () => true,
    info: () => ({ pid: 1 }),
    async close() {},
    async evaluate(expression) {
      if (String(expression).includes('("status", undefined)')) {
        return {
          known, loggedIn: true, id: '1', title: 't', artist: 'a', playing,
          playIntent: playing, restricted: false, preview: false, autoplayBlocked: false,
          playbackBlocked: false, autoplayBlocks: 0, autoplayAttempts: 0,
          position: 0, duration: 100, playMode: 0, volume: 0.5, activated: true, focused: false
        };
      }
      return null;
    }
  };
  const service = createChromeService({
    osPlatform: 'darwin', host: '127.0.0.1', port: 0, pairCode: '135790', root: tmp, env: {},
    profileExists: () => true, openPlayer: async () => session
  });
  try {
    const caps = await service.platform.caps();
    assert.equal(caps.silenceCheck, 'page-state-only');
    await service.reopenPlayer('netease');
    const paused = await service.platform.waitForSourceSilent('ne', { timeoutMs: 1200 });
    assert.equal(paused.ok, true);
    assert.equal(paused.confirmation, 'page-state');
    assert.equal(paused.systemAudioVerified, false);
    playing = true;
    const active = await service.platform.waitForSourceSilent('ne', { timeoutMs: 1200 });
    assert.equal(active.ok, false);
    assert.equal(active.systemAudioVerified, false);
    playing = false;
    known = false;
    const unknown = await service.platform.waitForSourceSilent('ne', { timeoutMs: 1200 });
    assert.equal(unknown.ok, false, '未知页面状态不能当作已静音');
    // QQ 官网初始无当前曲目时返回 known:false + code:'no-track'，属于明确安静状态，不应阻断切换音源。
    const { isPageStateQuiet } = require('../server/chrome-service');
    assert.equal(isPageStateQuiet({ known: false, playing: false, code: 'no-track', loggedIn: true }), true);
    assert.equal(isPageStateQuiet({ known: false, playing: false, code: 'login-required', loggedIn: false }), true);
    assert.equal(isPageStateQuiet({ known: false, playing: false, code: 'needs-user-gesture', loggedIn: true }), true);
    assert.equal(isPageStateQuiet({ known: false, playing: true, code: 'no-track', loggedIn: true }), false);
    assert.equal(isPageStateQuiet({ known: false, playing: false, loggedIn: true }), false);
  } finally {
    await service.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
