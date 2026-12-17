'use strict';
// 官方公开短链解析：只请求明确确认的短链主机，不把用户输入当任意 URL。
// 手动处理跳转，每一跳都校验 HTTPS、官方主机和最终公开歌单路径。
const { parseOfficialShortLink, parseOfficialShareLink } = require('../public/share-link');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MAX_REDIRECTS = 3;
const ALLOWED_HOSTS = {
  ne: new Set(['163cn.tv', 'music.163.com', 'y.music.163.com']),
  qq: new Set(['c6.y.qq.com', 'i.y.qq.com', 'y.qq.com'])
};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

class ShortLinkError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ShortLinkError';
    this.code = code;
    this.status = status;
  }
}

async function defaultFetch(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
}

async function resolveShortLink(raw, deps = {}) {
  const short = parseOfficialShortLink(raw);
  if (!short) throw new ShortLinkError('短链格式不合法', 'invalid-short', 400);
  const fetchFn = deps.fetch || defaultFetch;
  let current = short.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchFn(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': UA }
      });
    } catch (_) {
      throw new ShortLinkError('短链无法解析', 'short-unreachable', 502);
    }
    if (!REDIRECTS.has(res.status)) throw new ShortLinkError('短链没有指向公开歌单', 'short-not-playlist', 422);
    const location = res.headers.get('location');
    if (!location) throw new ShortLinkError('短链跳转缺少目标', 'short-no-location', 502);
    let next;
    try { next = new URL(location, current); } catch (_) {
      throw new ShortLinkError('短链跳转地址不合法', 'short-bad-location', 502);
    }
    if (next.protocol !== 'https:' || next.username || next.password || next.port) {
      throw new ShortLinkError('短链跳转不是安全的官方地址', 'short-bad-target', 502);
    }
    if (!ALLOWED_HOSTS[short.platform].has(next.hostname.toLowerCase())) {
      throw new ShortLinkError('短链跳转离开官方主机', 'short-bad-host', 502);
    }
    const target = parseOfficialShareLink(next.href);
    if (target) {
      if (target.platform !== short.platform) throw new ShortLinkError('短链目标平台不一致', 'short-platform-mismatch', 502);
      return target;
    }
    const nextShort = parseOfficialShortLink(next.href);
    if (!nextShort || nextShort.platform !== short.platform) {
      throw new ShortLinkError('短链没有指向公开歌单', 'short-not-playlist', 422);
    }
    if (hop === MAX_REDIRECTS) break;
    current = nextShort.url;
  }
  throw new ShortLinkError('短链没有指向公开歌单', 'short-not-playlist', 422);
}

module.exports = { ShortLinkError, resolveShortLink, MAX_REDIRECTS };
