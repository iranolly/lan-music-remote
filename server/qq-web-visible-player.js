#!/usr/bin/env node
'use strict';
// 用户本地显式启动的 QQ 音乐专用有界面播放器入口。
// 只使用项目专用浏览器配置目录启动一个可见窗口；登录和首次播放都由用户在官网页面自然操作。
const { createVisiblePlayerHost } = require('./platform/qq-web-visible');
const { resolveBrowserExecutable, validateDedicatedProfile } = require('./platform/qq-web-cdp');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (item === '--profile' || item === '-p') out.profile = argv[++i];
    else if (item === '--browser') out.browser = argv[++i];
    else if (item === '--discovery') out.discovery = argv[++i];
    else if (item === '--mute-audio') out.muteAudio = true;
    else if (item === '--help' || item === '-h') out.help = true;
    else throw new Error(`未知参数 ${item}`);
  }
  return out;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log([
      '用法：node server/qq-web-visible-player.js --profile <项目专用浏览器配置目录>',
      '可选：--browser <Edge/Chrome 路径> --discovery <本地发现文件> --mute-audio',
      '',
      '启动后会打开一个专用有界面浏览器窗口；未登录时请在窗口内的 QQ 音乐官网点击“登录”并扫码，完成后自动识别。',
      '登录由同一个专用浏览器配置保存，之后启动直接沿用，失效时才需重新登录。',
      '首次播放若被浏览器拦截，请在电脑专用窗口点一次播放；保持窗口和终端运行，手机端即可暂停/续播、切歌、拖进度、切模式和点队列。'
    ].join('\n'));
    return;
  }
  const profileDir = String(args.profile || process.env.QQ_WEB_PROFILE_DIR || process.env.QQ_WEB_PROFILE || '').trim();
  const profile = validateDedicatedProfile(profileDir, { platform: process.platform, env: process.env });
  if (!profile.ok) {
    console.error(profile.code === 'profile-required'
      ? '需要提供项目专用浏览器配置目录（--profile 或 QQ_WEB_PROFILE_DIR）。'
      : profile.error);
    process.exitCode = 1;
    return;
  }
  const browser = resolveBrowserExecutable({
    executablePath: args.browser || process.env.QQ_WEB_BROWSER,
    platform: process.platform,
    env: process.env
  });
  if (!browser.path) {
    console.error('未找到可用的 Edge 或 Chrome 浏览器，请安装浏览器或用 --browser 指定。');
    process.exitCode = 1;
    return;
  }
  const host = await createVisiblePlayerHost({
    profileDir: profile.path,
    executablePath: browser.path,
    discoveryPath: args.discovery || process.env.QQ_WEB_PLAYER_DISCOVERY || undefined,
    muteAudio: args.muteAudio === true
  });
  if (!host.ok) {
    if (host.code === 'already-running') {
      console.log('这个专用配置的 QQ 播放器已经在运行，请直接使用已打开的浏览器窗口。');
      return;
    }
    console.error(host.error || '专用有界面播放器启动失败');
    process.exitCode = 1;
    return;
  }
  console.log('QQ 音乐专用有界面播放器已启动。');
  console.log('登录说明：登录状态见上方提示；未登录时请在专用 Edge 窗口点击官网“登录”并扫码，完成后自动识别。登录由同一个专用浏览器配置保存，之后启动直接沿用，失效时才需重登。');
  console.log('首次播放：若官网提示无法自动播放，请在电脑专用窗口手动点一次播放；完成后手机可直接暂停/续播、切歌、拖动进度、切换播放模式和点队列。');
  console.log('请保持这个窗口和终端运行；关闭浏览器窗口或按 Ctrl+C 可退出；专用配置目录不会被删除。');
  const shutdown = async () => {
    try { await host.close(); } catch {}
  };
  process.on('SIGINT', () => { shutdown().then(() => process.exit(0)); });
  process.on('SIGTERM', () => { shutdown().then(() => process.exit(0)); });
  await host.exited;
}

main().catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exitCode = 1;
});
