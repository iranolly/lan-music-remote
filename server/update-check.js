'use strict';

// 检查 GitHub Releases 上的最新版本。只读取公开的发布信息，不发送设备或用户数据。
const DEFAULT_REPO = 'iranolly/lan-music-remote';
const DEFAULT_API_BASE = 'https://api.github.com';
const UPDATE_TIMEOUT_MS = 6000;
const MAX_RESPONSE_CHARS = 512 * 1024;
const USER_AGENT = 'lan-music-remote-update-check';

function normalizeVersion(value) {
  const s = String(value == null ? '' : value).trim().replace(/^v/i, '');
  return /^\d+(?:\.\d+){1,3}$/.test(s) ? s : '';
}

function compareVersions(a, b) {
  const va = normalizeVersion(a);
  const vb = normalizeVersion(b);
  if (!va || !vb) return null;
  const pa = va.split('.').map(Number);
  const pb = vb.split('.').map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function parseDigest(digest) {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(String(digest || '').trim());
  return m ? m[1].toLowerCase() : '';
}

function parseRelease(release, { currentVersion, platform = process.platform } = {}) {
  const current = normalizeVersion(currentVersion);
  if (!current) return { ok: false, code: 'invalid-current-version', error: '当前版本号格式不正确' };
  const tag = String((release && release.tag_name) || '').trim();
  const latest = normalizeVersion(tag);
  if (!latest) return { ok: false, code: 'invalid-release', error: '更新信息里的版本号格式不正确' };
  const releaseUrl = release && typeof release.html_url === 'string' && /^https:\/\//i.test(release.html_url)
    ? release.html_url
    : '';
  const result = {
    ok: true,
    checkedAt: Date.now(),
    currentVersion: current,
    latestVersion: latest,
    tagName: tag,
    updateAvailable: compareVersions(latest, current) > 0,
    releaseUrl,
    action: 'none',
    message: '',
    assetName: '',
    downloadUrl: '',
    sha256: '',
    size: 0
  };
  if (!result.updateAvailable) return result;

  if (platform === 'win32') {
    const name = `lan-music-remote-${latest}-windows.zip`;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find(a => a && a.name === name);
    const url = asset && typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
    if (/^https:\/\//i.test(url)) {
      const size = Number(asset.size);
      return {
        ...result,
        action: 'download',
        message: `发现新版本 v${latest}：下载 ${url}`,
        assetName: name,
        downloadUrl: url,
        sha256: parseDigest(asset.digest),
        size: Number.isFinite(size) && size > 0 ? size : 0
      };
    }
    return {
      ...result,
      action: 'release-page',
      message: releaseUrl
        ? `发现新版本 v${latest}：请到 ${releaseUrl} 查看下载方式`
        : `发现新版本 v${latest}：请到 GitHub Releases 查看下载方式`
    };
  }

  if (platform === 'darwin') {
    return {
      ...result,
      action: 'git-pull',
      message: `发现新版本 v${latest}：请在项目目录运行 git pull 更新源码`
    };
  }

  return {
    ...result,
    action: 'release-page',
    message: releaseUrl
      ? `发现新版本 v${latest}：请到 ${releaseUrl} 查看更新方式`
      : `发现新版本 v${latest}：请查看 GitHub Releases`
  };
}

async function requestJson(url, { timeoutMs = UPDATE_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res || !res.ok) {
    const status = res && res.status;
    const err = new Error(`更新服务返回 HTTP ${status || 0}`);
    err.code = status === 403 || status === 429 ? 'rate-limited' : 'http-error';
    throw err;
  }
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) {
    throw Object.assign(new Error('更新信息过大'), { code: 'response-too-large' });
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw Object.assign(new Error('更新信息格式不正确'), { code: 'invalid-json' });
  }
}

async function checkForUpdate(options = {}) {
  const currentVersion = normalizeVersion(options.currentVersion);
  const platform = options.platform || process.platform;
  const repo = String(options.repo || process.env.LMR_UPDATE_REPO || DEFAULT_REPO).trim();
  const apiBase = String(options.apiBase || process.env.LMR_UPDATE_API_BASE || DEFAULT_API_BASE).trim().replace(/\/+$/, '');
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : UPDATE_TIMEOUT_MS;
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : fetch;

  if (!currentVersion) {
    return { ok: false, code: 'invalid-current-version', error: '当前版本号格式不正确' };
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { ok: false, code: 'invalid-repo', error: '更新源配置不正确' };
  }
  if (!/^https?:\/\//i.test(apiBase)) {
    return { ok: false, code: 'invalid-api-base', error: '更新地址配置不正确' };
  }

  try {
    const release = await requestJson(`${apiBase}/repos/${repo}/releases/latest`, { timeoutMs, fetchImpl });
    return parseRelease(release, { currentVersion, platform });
  } catch (err) {
    const name = err && err.name;
    const code = err && err.code === 'rate-limited'
      ? 'rate-limited'
      : (name === 'TimeoutError' || name === 'AbortError'
        ? 'timeout'
        : ((err && err.code) || 'network'));
    return { ok: false, checkedAt: Date.now(), code, error: '暂时无法检查更新' };
  }
}

module.exports = {
  DEFAULT_REPO,
  DEFAULT_API_BASE,
  normalizeVersion,
  compareVersions,
  parseDigest,
  parseRelease,
  checkForUpdate
};
