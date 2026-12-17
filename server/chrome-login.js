'use strict';

const { SITES, openChromePlayer } = require('./chrome-players');

async function main() {
  const source = process.argv[2];
  if (process.argv.length > 3 || (source && !Object.hasOwn(SITES, source))) {
    throw new Error('用法：node server/chrome-login.js [netease|qq]');
  }
  const sessions = [];
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await Promise.allSettled(sessions.map(session => session.close()));
  };
  const handleSignal = () => {
    void shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  // macOS 关闭终端/标签页的 SIGHUP 也走正常清理，只关闭本次登录入口打开的专用窗口。
  process.once('SIGHUP', handleSignal);

  const sources = source ? [source] : Object.keys(SITES);
  await Promise.all(sources.map(async source => {
    const site = SITES[source];
    try {
      // 重新登录不启用首播点击或非激活启动选项，仍复用同一专用配置目录，
      // 但以普通可见窗口打开，方便在官网扫码；不会修改或清除已有登录数据。
      const session = await openChromePlayer(source);
      if (stopping) {
        try { await session.close(); } catch {}
        return;
      }
      sessions.push(session);
      console.log(`${site.name}专用 Chrome 窗口已打开（${new URL(site.url).hostname}）。请在官网点击登录并用手机扫码。`);
    } catch (error) {
      console.error(`${site.name}窗口无法打开：${error.message}`);
      process.exitCode = 1;
    }
  }));
  if (sessions.length) {
    console.log('登录窗口保持打开；完成后按 Ctrl+C 或关闭终端窗口，会关闭本次登录入口打开的专用 Chrome 窗口。');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
