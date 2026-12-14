'use strict';
// 平台选择：Windows / macOS 各自实现；其它系统仍可启动服务并浏览公开歌单，但不提供本机播放器控制。
module.exports = function createPlatform(opts) {
  const p = opts.osPlatform || process.platform;
  if (p === 'win32') return require('./win32')(opts);
  if (p === 'darwin') return require('./darwin')(opts);
  return require('./unsupported')({ ...opts, id: p });
};
