'use strict';
// 只解析两家官方公开分享链接，输出服务和数字编号；短链只识别、不在浏览器请求。
// 浏览器与 Node 测试共用同一份实现。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ShareLink = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const QQ_HOSTS = new Set(['y.qq.com', 'i.y.qq.com']);
  const NE_HOSTS = new Set(['music.163.com', 'y.music.163.com']);

  function id(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
  }

  function oneId(params) {
    const values = params.getAll('id');
    return values.length === 1 ? id(values[0]) : null;
  }

  function neId(u) {
    const path = u.pathname.replace(/\/+$/, '') || '/';
    if (path === '/playlist' || path === '/m/playlist') {
      if (u.hash) return null;
      return oneId(u.searchParams);
    }
    if (path === '/' && u.hash) {
      const raw = u.hash.slice(1);
      const cut = raw.indexOf('?');
      const hashPath = (cut < 0 ? raw : raw.slice(0, cut)).replace(/\/+$/, '');
      if (hashPath !== '/playlist') return null;
      return oneId(new URLSearchParams(cut < 0 ? '' : raw.slice(cut + 1)));
    }
    return null;
  }

  function qqId(u) {
    if (u.hash) return null;
    const path = u.pathname.replace(/\/+$/, '') || '/';
    let m = /^\/n\/(?:ryqq|ryqq_v2|yqq)\/playlist\/([1-9]\d{0,15})$/.exec(path);
    if (m) {
      const pathId = id(m[1]);
      const queryId = u.searchParams.has('id') ? oneId(u.searchParams) : null;
      return pathId && (!queryId || queryId === pathId) ? pathId : null;
    }
    if (path === '/n2/m/share/details/taoge.html' || path === '/n/m/detail/taoge' || path === '/n/m/detail/taoge/index.html') {
      return oneId(u.searchParams);
    }
    return null;
  }

  const SHORT_CODE = /^[A-Za-z0-9_-]{1,64}$/;
  function shortCode(value) { return typeof value === 'string' && SHORT_CODE.test(value) ? value : null; }

  // 官方短链只接受明确的主机/路径，并归一化为 HTTPS；实际跳转由服务端逐步校验。
  function parseOfficialShortLink(input) {
    if (typeof input !== 'string') return null;
    const text = input.trim();
    if (!/^https?:\/\//i.test(text)) return null;
    let u;
    try { u = new URL(text); } catch (_) { return null; }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port || u.hash) return null;
    const host = u.hostname.toLowerCase();
    if (host === '163cn.tv') {
      const m = /^\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
      const code = m && shortCode(m[1]);
      return code ? { platform: 'ne', url: `https://163cn.tv/${code}` } : null;
    }
    if (host === 'c6.y.qq.com') {
      if (u.pathname !== '/base/fcgi-bin/u') return null;
      const values = u.searchParams.getAll('__');
      const code = values.length === 1 ? shortCode(values[0]) : null;
      return code ? { platform: 'qq', url: `https://c6.y.qq.com/base/fcgi-bin/u?__=${encodeURIComponent(code)}` } : null;
    }
    return null;
  }

  function parseOfficialShareLink(input) {
    if (typeof input !== 'string') return null;
    const text = input.trim();
    if (!/^https:\/\//i.test(text)) return null;
    let u;
    try { u = new URL(text); } catch (_) { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    const host = u.hostname.toLowerCase();
    if (NE_HOSTS.has(host)) {
      const playlistId = neId(u);
      return playlistId ? { platform: 'ne', id: playlistId } : null;
    }
    if (QQ_HOSTS.has(host)) {
      const playlistId = qqId(u);
      return playlistId ? { platform: 'qq', id: playlistId } : null;
    }
    return null;
  }

  return { parseOfficialShareLink, parseOfficialShortLink };
});
