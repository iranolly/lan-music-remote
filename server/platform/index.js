'use strict';
// 平台选择：Windows / macOS 各自实现；其它系统仍可启动服务并浏览公开歌单，但不提供本机播放器控制。
const { createAlgerClient } = require('./alger');

function withDefaultMethods(driver) {
  return {
    ...driver,
    isBridged: driver.isBridged || (() => false),
    getNeSource: driver.getNeSource || (() => 'official'),
    setNeSource: driver.setNeSource || (() => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持切换音源客户端' })),
    seek: driver.seek || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持拖动进度' })),
    getQueue: driver.getQueue || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持读取队列' })),
    actQueue: driver.actQueue || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持操作队列' })),
    getMine: driver.getMine || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持读取账号歌单' })),
    getPlaylist: driver.getPlaylist || (async () => ({ ok: false, fallbackToPublic: true })),
    importPlaylist: driver.importPlaylist || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持导入歌单' })),
    getImportStatus: driver.getImportStatus || (async () => ({ ok: false, status: 501, code: 'unsupported', error: '当前平台不支持查询导入状态' }))
  };
}

module.exports = function createPlatform(opts = {}) {
  const p = opts.osPlatform || process.platform;
  if (p === 'win32') {
    const alger =
      opts.alger === false
        ? null
        : opts.alger ||
          createAlgerClient({
            env: opts.env || process.env,
            platform: p,
            ...(opts.algerOptions || {})
          });
    return withDefaultMethods(require('./win32')({ ...opts, alger }));
  }
  if (p === 'darwin') return withDefaultMethods(require('./darwin')(opts));
  return withDefaultMethods(require('./unsupported')({ ...opts, id: p }));
};
