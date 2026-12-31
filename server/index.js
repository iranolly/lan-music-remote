'use strict';
// 局域网音乐遥控 - 本机服务
// 只监听局域网地址；所有 /api 请求都需要配对码。
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { createQQWebService } = require('./qq-web-service');
const { isValidMid } = require('./platform/qq-web');
const { buildQQPlayerQueue, normalizeSong } = require('./platform/qq-web-queue');
const { PlaylistError, playlistNetease, playlistQQ } = require('./playlist');
const { ShortLinkError, resolveShortLink } = require('./short-link');
const { findSensitiveLeak, sanitizeText } = require('./sanitize');
const { createPlaybackLog, summarizeRequest, summarizeResponse, summarizeState, diffState } = require('./playback-log');

const PKG_ROOT = path.resolve(__dirname, '..');
const VERSION = require(path.join(PKG_ROOT, 'package.json')).version;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};
const PLAYBACK_LOG_ROUTES = new Set([
  'POST /api/play', 'POST /api/act', 'POST /api/queue', 'POST /api/seek', 'POST /api/volume', 'POST /api/reopen'
]);

function lanIPv4(configFile = path.join(PKG_ROOT, 'server-config.json')) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (cfg && /^\d+\.\d+\.\d+\.\d+$/.test(cfg.host || '')) return cfg.host;
  } catch (_) {}
  const ifs = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
    }
  }
  const skip = /vEthernet|Tailscale|aTrust|Loopback|WSL|Default Switch|VPN|utun|awdl|llw|anpi|bridge/i;
  const real = out.filter((x) => !skip.test(x.name) && !/^169\.254\./.test(x.address));
  const pick =
    real.find((x) => /^192\.168\./.test(x.address)) ||
    real.find((x) => /^10\./.test(x.address)) ||
    real.find((x) => /^172\.(1[6-9]|2\d|3[01])\./.test(x.address)) ||
    real[0];
  return pick ? pick.address : '127.0.0.1';
}

function qqText(v) {
  return String(v == null ? '' : v)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

async function defaultFetchJson(url, headers = {}, timeout = 15000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
  const txt = await res.text();
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

function mapUpstreamStatus(result, fallback = 500) {
  if (result && result.code === 'not-logged-in') return 409;
  const status = Number(result && (result.status || result.code));
  if (Number.isInteger(status) && status >= 400 && status < 600 && status !== 401) {
    return status;
  }
  if (status === 401) return 502;
  return fallback;
}

function validLineTrack(source, id) {
  if (typeof id !== 'string') return false;
  return source === 'qq' ? isValidMid(id) : source === 'ne' && /^[1-9]\d{0,15}$/.test(id);
}

function parsePlaybackLines(raw, source) {
  const offset = Number(raw.match(/^\s*\[offset:([+-]?\d{1,7})\]/im)?.[1] || 0);
  const timed = new Map();
  const plain = [];
  for (const row of raw.split(/\r?\n/)) {
    let content = row.trim();
    const times = [];
    for (let tag; (tag = /^\[(\d{1,3}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/.exec(content));) {
      const [prefix, min, sec, fraction = ''] = tag;
      times.push(Number(min) * 60000 + Number(sec) * 1000 + Number(fraction.padEnd(3, '0')));
      content = content.slice(prefix.length).trimStart();
    }
    const text = sanitizeText(source === 'qq' ? qqText(content) : content).slice(0, 500);
    if (!text || /^\[[a-z]+:[^\]]*\]/i.test(text)) continue;
    if (!times.length) plain.push({ text });
    for (const time of times) {
      const ms = Math.max(0, time + offset);
      if (timed.has(ms)) timed.set(ms, timed.get(ms) + ' / ' + text);
      else timed.set(ms, text);
    }
  }
  if (timed.size) return {
    kind: 'timed',
    lines: [...timed].sort(([a], [b]) => a - b).slice(0, 1000)
      .map(([ms, text]) => ({ time: ms / 1000, text: text.slice(0, 500) }))
  };
  return { kind: plain.length ? 'plain' : 'empty', lines: plain.slice(0, 1000) };
}

function createServer(options = {}) {
  const root = options.root || PKG_ROOT;
  const publicRoot = options.publicRoot || path.join(PKG_ROOT, 'public');
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT || 8787);
  const configFile = path.join(root, 'server-config.json');
  const bindHost = options.host || process.env.BIND_HOST || lanIPv4(configFile);
  const webStateTtlMs = Number(options.webStateTtlMs ?? 800);
  const defaultStateTtlMs = Number(options.defaultStateTtlMs ?? 800);
  const fetchJson = options.fetchJson || defaultFetchJson;
  const fetchFn = options.fetch || fetch;
  const playbackLogOff = options.playbackLog === false ||
    ['off', '0', 'false'].includes(String(process.env.LMR_PLAYBACK_LOG || '').trim().toLowerCase());
  const playbackLog = playbackLogOff
    ? null
    : (options.playbackLog && typeof options.playbackLog.write === 'function'
      ? options.playbackLog
      : createPlaybackLog({ file: options.playbackLogFile || path.join(root, 'logs', 'playback.log') }));

  // ---------- 配对码 ----------
  const codeFile = path.join(root, '.pair-code');
  function loadCode() {
    if (options.pairCode && /^\d{6}$/.test(String(options.pairCode))) {
      return String(options.pairCode);
    }
    try {
      const s = fs.readFileSync(codeFile, 'utf8').trim();
      if (/^\d{6}$/.test(s)) return s;
    } catch (_) {}
    const c = String(crypto.randomInt(100000, 999999));
    try {
      fs.writeFileSync(codeFile, c, { flag: 'wx' });
      return c;
    } catch (_) {
      return fs.readFileSync(codeFile, 'utf8').trim();
    }
  }
  const PAIR_CODE = loadCode();
  // 配对码更换后，旧设备令牌全部失效，需要重新输入新配对码。
  const pairCodeTag = crypto.createHash('sha256').update(PAIR_CODE).digest('hex').slice(0, 16);
  const tokenFile = path.join(root, '.tokens.json');
  const tokens = new Set();
  let savedCodeTag = null;
  let hadTokenFile = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    hadTokenFile = true;
    if (!parsed.pairCodeTag || parsed.pairCodeTag === pairCodeTag) {
      (parsed.tokens || []).forEach((t) => tokens.add(t));
      savedCodeTag = parsed.pairCodeTag || null;
    }
  } catch (_) {}
  function saveTokens() {
    try {
      fs.writeFileSync(tokenFile, JSON.stringify({ tokens: [...tokens], pairCodeTag }));
    } catch (_) {}
  }
  if (hadTokenFile && savedCodeTag !== pairCodeTag) saveTokens();

  // 配对码尝试限速：同一来源 10 分钟内最多 10 次失败。
  const pairFails = new Map();
  function pairBlocked(ip) {
    const now = Date.now();
    const a = (pairFails.get(ip) || []).filter((t) => now - t < 600000);
    pairFails.set(ip, a);
    return a.length >= 10;
  }
  function pairFail(ip) {
    const a = pairFails.get(ip) || [];
    a.push(Date.now());
    pairFails.set(ip, a);
  }

  const PLATFORM = options.platform;
  const qqWeb = options.qqWeb !== undefined
    ? options.qqWeb
    : createQQWebService({
        env: options.env || process.env,
        enabled: options.qqWebEnabled,
        profileDir: options.qqWebProfileDir,
        adapter: options.qqWebAdapter,
        muteAudio: options.qqWebMuteAudio,
        platform: options.osPlatform || process.platform,
        adapterOptions: options.qqWebAdapterOptions,
        extraControls: options.extraControls === true || options.qqWebExtraControls === true,
        officialPromptClick: options.qqWebOfficialPromptClick === true
      });

  // 更新检查只在本机入口显式启用；测试直接 createServer 时保持关闭，避免访问外网。
  const updateCheckFn = typeof options.updateCheck === 'function' ? options.updateCheck : null;
  const updatePlatform = options.updatePlatform || (PLATFORM && PLATFORM.id) || process.platform;
  const UPDATE_CACHE_MS = 10 * 60 * 1000;
  let updateResult = null;
  let updateCheckedAt = 0;
  let updatePending = null;
  function refreshUpdate(force = false) {
    if (!updateCheckFn) {
      return Promise.resolve({ ok: false, code: 'update-disabled', error: '未启用更新检查' });
    }
    if (!force && updateResult && Date.now() - updateCheckedAt < UPDATE_CACHE_MS) {
      return Promise.resolve(updateResult);
    }
    if (updatePending) return updatePending;
    updatePending = (async () => {
      let result = null;
      try {
        result = await updateCheckFn({ currentVersion: VERSION, platform: updatePlatform });
      } catch (_) {}
      if (!result || typeof result !== 'object' || result.ok !== true) {
        result = {
          ok: false,
          code: (result && result.code) || 'update-check-failed',
          error: (result && result.error) || '暂时无法检查更新',
          checkedAt: Date.now()
        };
      }
      updateResult = result;
      updateCheckedAt = Date.now();
      return result;
    })().finally(() => { updatePending = null; });
    return updatePending;
  }

  function qqWebErrorStatus(result) {
    const code = result && result.code;
    if ([
      'profile-required', 'unsafe-profile', 'browser-not-found', 'profile-invalid',
      'profile-unavailable', 'browser-disconnected', 'browser-start-failed', 'closed', 'invalid-origin',
      'player-not-running', 'player-profile-mismatch', 'player-unauthorized', 'player-unreachable', 'player-start-failed'
    ].includes(code)) return 503;
    if ([
      'needs-user-gesture', 'login-required', 'playback-restricted', 'preview-only', 'playback-error',
      'pause-other-source-failed', 'other-source-audible', 'other-source-unresponsive', 'other-source-unavailable', 'other-source-unverified',
      'single-track-page', 'document-reloaded', 'document-changed', 'target-changed',
      'first-play-track-mismatch', 'playback-stopped',
      'mode-not-changed', 'seek-not-verified', 'seek-unavailable', 'volume-not-verified', 'volume-unavailable', 'track-changed', 'queue-unavailable', 'no-track'
    ].includes(code)) return 409;
    if (code === 'missing-mid') return 422;
    if (code === 'invalid-mid' || code === 'invalid-index' || code === 'invalid-position' || code === 'invalid-volume' || code === 'invalid-id' || code === 'queue-index-invalid') return 400;
    return 502;
  }

  function qqWebPlayErrorText(code, fallback) {
    switch (code) {
      case 'needs-user-gesture': {
        const detail = String(fallback || '').trim();
        if (detail && !/首次播放尚未激活|浏览器要求先在官网页面手动点一次播放/.test(detail)) return detail;
        return '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲';
      }
      case 'login-required': return '请先在电脑专用 QQ 音乐窗口登录；登录完成后会自动识别，手机无需重复登录';
      case 'mode-not-changed': return '官网播放模式没有切换成功，请重试';
      case 'seek-not-verified': return '官网进度条没有跳到指定位置，已恢复实际进度，请重试';
      case 'invalid-position': return '播放进度位置不正确';
      case 'queue-unavailable': return '官网队列尚未加载，请先在电脑官网播放器打开歌单';
      case 'queue-index-invalid': return '队列位置不正确，请刷新队列后重试';
      case 'account-playlists-unavailable': return '无法读取个人歌单，请确认电脑 QQ 音乐已登录后重试';
      case 'playlist-unavailable': return '无法读取这个 QQ 歌单，请确认歌单可访问或稍后重试';
      case 'playback-restricted': return '当前歌曲受版权或会员限制，无法播放';
      case 'preview-only': return '当前歌曲仅可试听，未开始原曲播放';
      case 'playback-error': return '官网播放器提示播放失败';
      case 'media-error': return '当前歌曲媒体播放出错';
      case 'ambiguous-media': return '页面存在多个媒体播放器，无法安全播放';
      case 'player-not-running': return '专用有界面 QQ 播放器未运行，请重开 QQ 音乐专用 Chrome 窗口后再试';
      case 'player-profile-mismatch': return '电脑上的专用播放器使用了另一个浏览器配置目录';
      case 'player-unauthorized': return '专用播放器本地认证失败，请重新启动电脑上的播放器';
      case 'player-unreachable': return '专用有界面 QQ 播放器未响应，请重新启动电脑上的播放器';
      case 'single-track-page': return '当前电脑播放器页面是单曲模式，请重新启动专用播放器后再试';
      case 'queue-required':
      case 'queue-empty': return '切歌需要公开歌单队列信息，请从公开歌单重新点播';
      case 'song-not-in-queue': return '目标歌曲不在本次官网队列中';
      case 'storage-unavailable':
      case 'storage-write-failed': return '官网页面没有接受队列切换，未刷新页面，请重试或重新启动播放器';
      case 'document-reloaded': return '切换歌曲时页面发生刷新，未保留原播放环境';
      case 'document-changed':
      case 'target-changed': return '页面文档或页面目标发生变化，已取消操作';
      default: return fallback || '未能确认原曲开始播放';
    }
  }

  async function waitOtherSourceSilent(source, opts = {}) {
    if (!PLATFORM || typeof PLATFORM.waitForSourceSilent !== 'function') {
      return { ok: true, skipped: true };
    }
    try {
      const result = await PLATFORM.waitForSourceSilent(source, opts);
      if (!result || result.ok !== true) {
        return {
          ok: false,
          code: 'other-source-audible',
          error: (result && result.error) || '前一音源暂停后仍有声音输出，已取消切换'
        };
      }
      return result;
    } catch (_) {
      return { ok: false, code: 'other-source-audible', error: '无法确认前一音源已停止出声，已取消切换' };
    }
  }

  async function pauseNeteaseForQQ() {
    let st;
    try {
      st = await PLATFORM.neStatus();
    } catch (_) {
      return { ok: false, code: 'other-source-unavailable', error: '无法确认网易云播放状态，已取消切换' };
    }
    if (!st) return { ok: true, paused: false };
    if (st.known === false && st.running) {
      return {
        ok: false,
        code: 'other-source-unverified',
        error: '无法确认网易云是否在播放，请先在电脑上暂停网易云再切换'
      };
    }
    if (!st.playing) {
      const confirmedQuiet = st.known === true || st.ok === true || st.running === false || st.loggedIn === false ||
        ['no-track', 'not-started', 'player-not-running', 'login-required', 'needs-user-gesture'].includes(st.code);
      if (confirmedQuiet) return { ok: true, paused: false };
      return PLATFORM.chrome ? waitOtherSourceSilent('ne') : { ok: true, paused: false };
    }
    let paused;
    try {
      paused = await PLATFORM.neAct('pause');
    } catch (_) {
      return { ok: false, code: 'pause-other-source-failed', error: '无法暂停网易云播放，已取消切换' };
    }
    if (!paused || !paused.ok) {
      return { ok: false, code: 'pause-other-source-failed', error: '无法暂停网易云播放，已取消切换' };
    }
    let after;
    try {
      after = await PLATFORM.neStatus();
    } catch (_) {
      return { ok: false, code: 'other-source-unverified', error: '无法确认网易云已暂停，已取消切换' };
    }
    if (after && after.playing) {
      return { ok: false, code: 'pause-other-source-failed', error: '网易云仍在播放，已取消切换' };
    }
    if (PLATFORM.chrome && !after?.known) {
      return { ok: false, code: 'other-source-unverified', error: '无法确认网易云已暂停，已取消切换' };
    }
    const quiet = await waitOtherSourceSilent('ne', { timeoutMs: 1200 });
    if (!quiet.ok) return quiet;
    return { ok: true, paused: true };
  }

  async function pauseQQForNetease() {
    if (!qqWeb) return { ok: true, paused: false };
    let result;
    try {
      result = await qqWeb.pauseIfPlaying();
    } catch (_) {
      return { ok: false, code: 'pause-other-source-failed', error: '无法暂停电脑 QQ 网页播放器，已取消切换' };
    }
    if (!result || !result.ok) {
      return {
        ok: false,
        code: 'pause-other-source-failed',
        error: '无法暂停电脑 QQ 网页播放器，已取消切换'
      };
    }
    // QQ 已明确不是播放状态（状态刚读回）时无需再做一遍静音探测；
    // 只有刚刚确实暂停了正在播放的 QQ 或状态不确定（wasPlaying 保守为 true）才等待静音确认。
    if (result.wasPlaying) {
      let rootPid = null;
      try {
        const diag = typeof qqWeb.diagnostics === 'function' ? qqWeb.diagnostics() : null;
        rootPid = diag && (diag.hostPid || diag.pid) ? Number(diag.hostPid || diag.pid) : null;
      } catch (_) {}
      const quiet = await waitOtherSourceSilent('qq', { rootPid, timeoutMs: 1200 });
      if (!quiet.ok) return quiet;
    }
    return { ok: true, paused: Boolean(result.wasPlaying) };
  }

  async function recoverChromeSwitch(target, previous) {
    if (!PLATFORM.chrome) return;
    const targetQuiet = target === 'qq' ? await pauseQQForNetease() : await pauseNeteaseForQQ();
    if (!targetQuiet.ok || !previous?.paused) return;
    if (target === 'qq') await PLATFORM.neAct('play');
    else await qqWeb.act('play');
  }

  // ---------- 公开歌单（官方公开接口，无需登录） ----------
  async function searchNetease(q) {
    const u = `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1000&offset=0&total=true&limit=20`;
    const d = await fetchJson(u, { Referer: 'https://music.163.com/' });
    const list = (d && d.result && d.result.playlists) || [];
    return list.map((p) => ({
      id: String(p.id),
      name: p.name,
      count: p.trackCount || 0,
      play: p.playCount || 0,
      creator: (p.creator && p.creator.nickname) || '',
      pic: p.coverImgUrl || ''
    }));
  }

  async function searchQQOfficial(q) {
    const u = `https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?query=${encodeURIComponent(q)}&page_no=0&num_per_page=20&format=json&remoteplace=txt.yqq.playlist&flag_qc=0`;
    const d = await fetchJson(u, { Referer: 'https://y.qq.com/portal/search.html' }, 8000);
    const list = d && d.data && d.data.list;
    if (!Array.isArray(list)) return [];
    return list.map((p) => ({
      id: String(p.dissid),
      name: qqText(p.dissname),
      count: Number(p.song_count || 0),
      play: Number(p.listennum || 0),
      creator: qqText(p.creator && p.creator.name),
      pic: p.imgurl || ''
    }));
  }

  async function searchQQCategory(q) {
    const pageUrls = [0, 1, 2].map((page) => {
      const sin = page * 100;
      const ein = sin + 99;
      return `https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=0.1&gtk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`;
    });
    // 三页榜单互相独立，并发读取（保持页序），避免串行等待三次网络往返。
    const pages = await Promise.all(pageUrls.map((u) => fetchJson(u, { Referer: 'https://y.qq.com/' }).catch(() => null)));
    const out = [];
    for (const d of pages) {
      const list = (d && d.data && d.data.list) || [];
      for (const p of list) {
        out.push({
          id: String(p.dissid),
          name: qqText(p.dissname),
          count: Number(p.song_count || 0),
          play: Number(p.listennum || 0),
          creator: qqText(p.creator && p.creator.name),
          pic: p.imgurl || ''
        });
      }
    }
    const kw = (q || '').trim().toLowerCase();
    if (!kw) return out.slice(0, 20);
    return out.filter((p) => String(p.name).toLowerCase().includes(kw)).slice(0, 20);
  }

  async function searchQQ(q) {
    const kw = (q || '').trim();
    if (!kw) return searchQQCategory('');
    const [official, category] = await Promise.all([
      searchQQOfficial(kw).catch(() => []),
      searchQQCategory(kw).catch(() => [])
    ]);
    const merged = [];
    const seen = new Set();
    for (const p of [...official, ...category]) {
      const id = String(p.id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      merged.push(p);
      if (merged.length >= 20) break;
    }
    return merged;
  }

  const SEARCH_PAGE_SIZE = 20;

  function qqSearchTotal(block) {
    if (!block || typeof block !== 'object') return null;
    for (const key of ['totalnum', 'totalNum', 'total', 'songCount']) {
      const raw = block[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
  }

  // 歌曲搜索按页读取：offset 为已经展示的歌曲位置，每页 20 首，返回 nextOffset 供“更多”续读。
  async function searchTracks(platform, q, rawOffset = 0) {
    const limit = SEARCH_PAGE_SIZE;
    const offsetNum = Number(rawOffset);
    const offset = Number.isFinite(offsetNum) && offsetNum > 0 ? Math.floor(offsetNum) : 0;
    if (!q) return { tracks: [], nextOffset: offset, hasMore: false };
    if (platform === 'ne') {
      const data = await fetchJson(`https://music.163.com/api/search/get/web?s=${encodeURIComponent(q)}&type=1&offset=${offset}&limit=${limit}`,
        { Referer: 'https://music.163.com/' });
      const songs = Array.isArray(data?.result?.songs) ? data.result.songs : [];
      const tracks = songs.map(song => ({
        id: String(song.id), name: song.name, artist: (song.artists || []).map(artist => artist.name).join(' / ')
      })).filter(song => /^\d+$/.test(song.id) && song.name);
      const nextOffset = offset + songs.length;
      const totalRaw = data?.result ? data.result.songCount : undefined;
      const total = totalRaw === undefined || totalRaw === null || totalRaw === '' ? NaN : Number(totalRaw);
      const hasMore = songs.length > 0 && (Number.isFinite(total) && total >= 0
        ? nextOffset < total
        : songs.length >= limit);
      return { tracks, nextOffset, hasMore };
    }
    const page = Math.floor(offset / limit);
    const query = {
      comm: { ct: 19, cv: 1859, uin: 0 },
      req_1: {
        module: 'music.search.SearchCgiService', method: 'DoSearchForQQMusicDesktop',
        param: { query: q, search_type: 0, page_num: page + 1, num_per_page: limit, grp: 1 }
      }
    };
    let songs = null;
    let total = null;
    try {
      const data = await fetchJson(`https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(JSON.stringify(query))}`,
        { Referer: 'https://y.qq.com/' });
      const block = data?.req_1?.data?.body?.song;
      if (Array.isArray(block?.list)) {
        songs = block.list;
        total = qqSearchTotal(block);
        if (total === null) {
          // QQ 桌面搜索模块的总数在 meta.sum（song 里只有 list）；0 表示未给出总数。
          const metaSum = Number(data?.req_1?.data?.meta?.sum);
          if (Number.isFinite(metaSum) && metaSum > 0) total = Math.floor(metaSum);
        }
      }
    } catch (_) {}
    if (!Array.isArray(songs) || !songs.length) {
      // Official legacy search endpoint stays available when the desktop search module returns an empty list.
      try {
        const fallback = await fetchJson(
          `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&new_json=1&aggr=1&cr=1&lossless=0&p=${page + 1}&n=${limit}&w=${encodeURIComponent(q)}`,
          { Referer: 'https://y.qq.com/' }
        );
        const block = fallback?.data?.song;
        if (Array.isArray(block?.list)) {
          songs = block.list;
          total = qqSearchTotal(block) ?? total;
        }
      } catch (_) {}
    }
    const rawSongs = Array.isArray(songs) ? songs : [];
    const tracks = rawSongs.filter(song => isValidMid(song.mid)).map(song => ({
      id: song.mid, name: qqText(song.name || song.title),
      artist: (song.singer || []).map(artist => qqText(artist.name)).join(' / ')
    }));
    const nextOffset = (page + 1) * limit;
    const hasMore = rawSongs.length > 0 && (total !== null
      ? nextOffset < total
      : rawSongs.length >= limit);
    return { tracks, nextOffset, hasMore };
  }

  async function lookupQQTrack(mid) {
    const query = {
      detail: {
        module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq',
        param: { song_mid: mid }
      }
    };
    const data = await fetchJson(`https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(JSON.stringify(query))}`,
      { Referer: 'https://y.qq.com/' });
    const track = data?.detail?.data?.track_info;
    return track?.mid === mid ? track : null;
  }

  // ---------- HTTP ----------
  function json(res, obj, code = 200, { skipLeakCheck = false } = {}) {
    if (!skipLeakCheck) {
      const leak = findSensitiveLeak(obj);
      if (leak) {
        const blocked = JSON.stringify({
          ok: false,
          code: 'sanitization-blocked',
          error: '响应包含受限敏感字段，已拦截'
        });
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(blocked);
        return;
      }
    }
    const body = JSON.stringify(obj);
    const logCtx = res && res._lmrLogCtx;
    if (playbackLog && logCtx) {
      const reqBody = (res._lmrLogReq && res._lmrLogReq._lmrBody) || {};
      playbackLog.write('request', {
        route: logCtx.route,
        method: logCtx.method,
        ms: Date.now() - logCtx.startedAt,
        req: summarizeRequest(logCtx.route, reqBody),
        status: code,
        res: summarizeResponse(obj)
      });
    }
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => {
        b += c;
        if (b.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(b || '{}');
        } catch {
          parsed = {};
        }
        req._lmrBody = parsed;
        resolve(parsed);
      });
    });
  }

  let stateCache = { t: 0, data: null };
  let statePending = null;
  let mediaOpQueue = Promise.resolve();
  let lastSourcePlaying = { qq: false, ne: false };
  function runMediaOp(fn) {
    const p = mediaOpQueue.then(fn, fn);
    mediaOpQueue = p.then(() => {}, () => {});
    return p;
  }
  function currentStateTtlMs() {
    const qqWebActive = Boolean(
      qqWeb && stateCache.data && stateCache.data.qq && stateCache.data.qq.web &&
      stateCache.data.qq.running
    );
    return qqWebActive ? webStateTtlMs : defaultStateTtlMs;
  }

  async function readSourcePair() {
    const qqPromise = qqWeb
      ? qqWeb.status().catch(() => ({
          ok: false,
          web: true,
          running: false,
          known: false,
          transport: false,
          playing: false,
          code: 'status-failed',
          error: '读取 QQ 网页播放器状态失败'
        }))
      : Promise.resolve({ ok: false, running: false, playing: false });
    const [qq, ne] = await Promise.all([qqPromise, PLATFORM.neStatus()]);
    return { qq, ne };
  }

  async function isCurrentLineTrack(source, id) {
    const other = source === 'qq' ? 'ne' : 'qq';
    const pair = await readSourcePair();
    const current = pair[source];
    return current?.ok && current.known !== false && !current.loginRequired && pair[other]?.playing !== true &&
      (source === 'qq' ? current.loggedIn === true && current.mid === id : String(current.id) === id);
  }

  const lineTrackChanged = { ok: false, code: 'track-changed', error: '播放的歌曲已变，请刷新后再试' };

  function bothSourcesPlaying(pair) {
    return Boolean(pair && pair.qq && pair.ne && pair.qq.playing === true && pair.ne.playing === true);
  }

  function neteaseUnverifiable(st) {
    return Boolean(st && st.known === false && st.running);
  }

  async function reconcileSourcesLocked() {
    let pair = await readSourcePair();
    // QQ 刚开始播放，但网易云状态无法确认：不能确认原音源已停时，
    // 先暂停 QQ，保留原音源，避免实际仍在响的网易云与新开始的 QQ 双响。
    if (pair && pair.qq && pair.qq.playing === true && neteaseUnverifiable(pair.ne)) {
      if (lastSourcePlaying.qq !== true) {
        try { await pauseQQForNetease(); } catch (_) {}
        return await readSourcePair();
      }
      return pair;
    }
    if (!bothSourcesPlaying(pair)) return pair;
    // 用户可能在官网窗口自然点播，绕过接口先暂停另一音源；状态读回发现两边同时播放时，
    // 保留“新开始/最近使用”的一边：默认保留 QQ（自然首播），若网易云是刚在 QQ 播放后
    // 外部开始的一边则保留网易云。若优先暂停失败，再尝试暂停另一边，宁可回到原音源也不双响。
    const keepQq = !(lastSourcePlaying.qq === true && lastSourcePlaying.ne !== true);
    const pauseOrder = keepQq
      ? [pauseNeteaseForQQ, pauseQQForNetease]
      : [pauseQQForNetease, pauseNeteaseForQQ];
    for (let i = 0; i < pauseOrder.length; i++) {
      let result = null;
      try { result = await pauseOrder[i](); } catch (_) { result = { ok: false }; }
      pair = await readSourcePair();
      if (!bothSourcesPlaying(pair)) return pair;
      // 已确认暂停成功后不再强制停掉另一边，避免状态短暂滞后导致两边都被停掉。
      if (result && result.ok === true && i === 0) return pair;
    }
    return pair;
  }

  function needsSourceReconcile(pair) {
    if (!pair || !pair.qq) return false;
    if (bothSourcesPlaying(pair)) return true;
    if (pair.qq.playing === true && neteaseUnverifiable(pair.ne) && lastSourcePlaying.qq !== true) return true;
    return false;
  }

  const lastLoggedState = { qq: null, ne: null };
  function logSourceStates(pair) {
    if (!playbackLog || !pair) return;
    for (const source of ['qq', 'ne']) {
      const raw = pair[source];
      if (!raw || typeof raw !== 'object') continue;
      const next = summarizeState(raw);
      const prev = lastLoggedState[source];
      if (!prev) {
        lastLoggedState[source] = next;
        playbackLog.write('state', { source, initial: true, state: next });
        continue;
      }
      const changed = diffState(prev, next);
      if (!Object.keys(changed).length) continue;
      lastLoggedState[source] = next;
      playbackLog.write('state', { source, changed, state: next });
    }
  }

  function karaokeSnapshot() {
    if (!PLATFORM || typeof PLATFORM.karaokeStatus !== 'function') return null;
    return PLATFORM.karaokeStatus();
  }

  function withKaraoke(data) {
    const karaoke = karaokeSnapshot();
    return karaoke ? { ...data, karaoke } : data;
  }

  async function fullState(force) {
    const ttl = currentStateTtlMs();
    if (!force && stateCache.data && Date.now() - stateCache.t < ttl) {
      // 缓存里的进度采样于当时；把缓存年龄带回前端，播放中的歌词时钟才能对齐真实时间线。
      const cachedAgeMs = Math.max(0, Date.now() - (stateCache.sampledAt || stateCache.t));
      return withKaraoke({ ...stateCache.data, ageMs: cachedAgeMs });
    }
    if (statePending) return statePending;
    const sampledAt = Date.now();
    statePending = (async () => {
      try {
        let pair = await readSourcePair();
        if (needsSourceReconcile(pair)) {
          pair = await runMediaOp(reconcileSourcesLocked);
        }
        const completedAt = Date.now();
        const data = { qq: pair.qq, ne: pair.ne, at: completedAt };
        stateCache = { t: completedAt, sampledAt, data };
        logSourceStates(pair);
        lastSourcePlaying = {
          qq: Boolean(data.qq && data.qq.playing === true),
          ne: Boolean(data.ne && data.ne.playing === true)
        };
        return withKaraoke({ ...data, ageMs: Math.max(0, completedAt - sampledAt) });
      } finally {
        statePending = null;
      }
    })();
    return statePending;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'local'}`);
    const p = url.pathname;
    if (PLAYBACK_LOG_ROUTES.has(`${req.method} ${p}`)) {
      res._lmrLogReq = req;
      res._lmrLogCtx = { route: p, method: req.method, startedAt: Date.now() };
    }

    // 静态文件
    if (
      req.method === 'GET' &&
      (p === '/' || p === '/index.html' || p === '/app.js' || p === '/share-link.js' || p === '/style.css' || p === '/manifest.json')
    ) {
      const f = p === '/' ? 'index.html' : p.slice(1);
      const full = path.join(publicRoot, f);
      if (!full.startsWith(publicRoot)) {
        res.writeHead(403);
        return res.end();
      }
      fs.readFile(full, (e, buf) => {
        if (e) {
          res.writeHead(404);
          return res.end('not found');
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
          'Cache-Control': 'no-cache'
        });
        res.end(buf);
      });
      return;
    }
    if (!p.startsWith('/api/')) {
      res.writeHead(404);
      return res.end('not found');
    }

    // 配对
    if (p === '/api/pair' && req.method === 'POST') {
      const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
      if (pairBlocked(ip)) return json(res, { ok: false, error: '尝试次数过多，请稍后再试' }, 429, { skipLeakCheck: true });
      const body = await readBody(req);
      if (String(body.code || '') !== PAIR_CODE) {
        pairFail(ip);
        return json(res, { ok: false, error: '配对码不正确' }, 401, { skipLeakCheck: true });
      }
      pairFails.delete(ip);
      const tok = crypto.randomBytes(16).toString('hex');
      tokens.add(tok);
      saveTokens();
      return json(res, { ok: true, token: tok }, 200, { skipLeakCheck: true });
    }

    const tok = req.headers['x-token'] || url.searchParams.get('token') || '';
    if (!tokens.has(tok)) return json(res, { ok: false, error: '需要配对' }, 401, { skipLeakCheck: true });

    try {
      if (p === '/api/state') {
        const force = url.searchParams.get('force') === '1';
        return json(res, await fullState(force));
      }

      if (p === '/api/lyrics' && req.method === 'GET' && PLATFORM.chrome) {
        const source = url.searchParams.get('platform');
        const id = url.searchParams.get('id') || '';
        if (!validLineTrack(source, id)) {
          return json(res, { ok: false, code: 'invalid-track', error: '歌曲编号不正确' }, 400);
        }
        if (!await isCurrentLineTrack(source, id)) return json(res, lineTrackChanged, 409);
        let parsed;
        try {
          if (source === 'qq') {
            const data = await fetchJson(
              `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${id}&format=json&nobase64=1`,
              { Referer: 'https://y.qq.com/' }, 8000);
            if (data?.retcode === 0 && data.code === 0 && typeof data.lyric === 'string') {
              parsed = parsePlaybackLines(data.lyric, source);
            }
          } else {
            const data = await fetchJson(`https://music.163.com/api/song/lyric?id=${id}&lv=1`,
              { Referer: 'https://music.163.com/' }, 8000);
            if (data?.code === 200) {
              if (data.nolyric || data.uncollected) parsed = { kind: 'empty', lines: [] };
              else if (typeof data.lrc?.lyric === 'string') parsed = parsePlaybackLines(data.lrc.lyric, source);
            }
          }
        } catch (_) {}
        if (!await isCurrentLineTrack(source, id)) return json(res, lineTrackChanged, 409);
        if (!parsed) return json(res, { ok: false, error: '歌词暂时取不到' }, 502);
        return json(res, { ok: true, source, id, ...parsed });
      }

      if (p === '/api/reopen') {
        if (req.method !== 'POST') {
          return json(res, { ok: false, code: 'method-not-allowed', error: '重开操作只接受 POST 请求' }, 405);
        }
        if (!(PLATFORM && PLATFORM.chrome === true && typeof PLATFORM.reopenPlayer === 'function')) {
          return json(res, { ok: false, code: 'unsupported', error: '当前播放器不支持从手机重开专用窗口' }, 501);
        }
        const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin') {
          return json(res, { ok: false, code: 'cross-site-request', error: '已拒绝跨站重开请求' }, 403);
        }
        const originHeader = req.headers.origin;
        if (originHeader !== undefined) {
          let originOk = false;
          try {
            const parsed = new URL(String(originHeader));
            // 本机服务只提供 HTTP 局域网页面；Origin 必须与请求 Host 同协议、同主机、同端口。
            originOk = parsed.protocol === 'http:' &&
              !parsed.username && !parsed.password &&
              parsed.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
          } catch {}
          if (!originOk) return json(res, { ok: false, code: 'cross-site-request', error: '已拒绝跨站重开请求' }, 403);
        }
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          return json(res, { ok: false, code: 'invalid-content-type', error: '重开请求需要 JSON 格式' }, 415);
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, { ok: false, code: 'invalid-request', error: '重开请求格式不正确' }, 400);
        }
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== 'source') {
          return json(res, { ok: false, code: 'invalid-request', error: '只允许指定要重开的音乐来源' }, 400);
        }
        const source = body.source;
        if (source !== 'netease' && source !== 'qq') {
          return json(res, { ok: false, code: 'invalid-source', error: '只允许重开网易云或 QQ 音乐专用窗口' }, 400);
        }
        const result = await PLATFORM.reopenPlayer(source);
        stateCache.t = 0;
        if (!result || result.ok !== true) {
          const code = (result && result.code) || 'reopen-failed';
          const status = code === 'closed' ? 503 : (code === 'profile-required' ? 409 : 502);
          return json(res, {
            ok: false,
            source,
            code,
            error: (result && result.error) || '专用窗口重开失败，请稍后重试'
          }, status);
        }
        return json(res, {
          ok: true,
          source,
          reused: Boolean(result.reused),
          opened: result.reused !== true
        });
      }

      if (p === '/api/caps') {
        const base = await PLATFORM.caps();
        const reopenSupported = Boolean(PLATFORM && PLATFORM.chrome === true && typeof PLATFORM.reopenPlayer === 'function');
        const reopen = { supported: reopenSupported, sources: reopenSupported ? ['netease', 'qq'] : [] };
        const karaoke = Boolean(PLATFORM && PLATFORM.chrome === true &&
          typeof PLATFORM.karaokeSet === 'function' && typeof PLATFORM.karaokeStatus === 'function');
        if (!qqWeb) return json(res, { ok: true, ...base, karaoke, reopen });
        const web = await qqWeb.caps();
        const ready = Boolean(web && web.ready && web.capabilities);
        const visible = Boolean(web && web.playerMode === 'visible');
        const qq = {
          ...(base.qq || {}),
          transport: false,
          status: Boolean(ready),
          timeline: Boolean(ready),
          seek: Boolean(ready),
          queue: Boolean(ready),
          mode: Boolean(ready),
          volume: Boolean(ready && web.capabilities.volume === true),
          trackPlay: ready,
          webPlayer: true,
          webConfigured: ready,
          requiresUserGesture: true,
          playlistPlay: ready,
          playlistOpen: ready,
          accountPlaylists: ready,
          login: (web && web.login) || 'unknown'
        };
        const notes = {
          ...(base.notes || {}),
          qqWeb: ready
            ? (visible
              ? 'QQ 音乐专用有界面播放器已连接：登录由同一个专用浏览器配置保存，后续启动自动复用；未登录时手机页和电脑入口都会给出登录引导。首次播放若被浏览器拦截，官网出现明确提示时会受控点击官方“开始播放”一次；仍未开始再按提示在电脑专用窗口手动点一次。之后手机可暂停、续播、切歌、拖进度、切模式和点队列。'
              : 'QQ 音乐官网后台控制已启用：登录由专用浏览器配置保存；歌单选曲按官方歌曲标识交给电脑专用浏览器，状态与进度以实际读回为准，未确认播放不报成功。')
            : (visible
              ? 'QQ 音乐官网控制已开启，但电脑上的专用有界面播放器尚未运行：请重开 QQ 音乐专用 Chrome 窗口。'
              : 'QQ 音乐官网后台控制已开启但配置未就绪：请检查 Google Chrome 安装并重开专用窗口。')
        };
        return json(res, { ok: true, ...base, karaoke, qq, qqWeb: web, notes, reopen });
      }

      if (p === '/api/karaoke' && req.method === 'POST') {
        if (!(PLATFORM && PLATFORM.chrome === true && typeof PLATFORM.karaokeSet === 'function')) {
          return json(res, { ok: false, code: 'unsupported', error: '当前播放器不支持伴唱切换' }, 501);
        }
        const b = await readBody(req);
        const source = b && (b.platform === 'qq' ? 'qq' : b.platform === 'ne' ? 'ne' : '');
        if (!source) return json(res, { ok: false, code: 'invalid-source', error: '只支持网易云或 QQ 音乐的伴唱切换' }, 400);
        const on = b.on === true;
        let result;
        try {
          result = await runMediaOp(() => PLATFORM.karaokeSet(source, on));
        } catch (error) {
          result = {
            ok: false, platform: source, on,
            code: (error && error.code) || 'karaoke-failed',
            error: (error && error.message) || '伴唱切换失败，请稍后重试'
          };
        }
        stateCache.t = 0;
        if (!result || result.ok !== true) {
          const code = (result && result.code) || 'karaoke-failed';
          return json(res, {
            ok: false,
            platform: source,
            on: Boolean(result && result.on),
            code,
            error: (result && result.error) || '伴唱切换失败，请稍后重试',
            karaoke: karaokeSnapshot()
          }, 409);
        }
        return json(res, { ...result, karaoke: karaokeSnapshot() });
      }

      if (p === '/api/act' && req.method === 'POST') {
        const b = await readBody(req);
        const platform = b.platform === 'ne' ? 'ne' : 'qq';
        const action = String(b.action || '');
        const playbackAction = ['toggle', 'play', 'next', 'prev'].includes(action);
        const modeAction = action === 'mode';
        const execute = async () => {
          let previous;
          if (platform === 'qq' && qqWeb) {
            if (playbackAction) {
              const gate = typeof qqWeb.controlGate === 'function'
                ? await qqWeb.controlGate()
                : await qqWeb.preflight();
              if (!gate.ok) {
                stateCache.t = 0;
                return json(res, {
                  ok: false,
                  action,
                  code: gate.code,
                  error: qqWebPlayErrorText(gate.code, gate.error)
                }, qqWebErrorStatus(gate));
              }
              if (qqWeb.hasActiveTrack() && !(PLATFORM.chrome && action === 'toggle' && gate.state?.playing)) {
                const other = await pauseNeteaseForQQ();
                if (!other.ok) {
                  stateCache.t = 0;
                  return json(res, { ok: false, code: other.code, error: other.error }, 409);
                }
                previous = other;
              }
            }
            const actContext = b.value !== undefined ? { value: b.value } : {};
            const r = await qqWeb.act(action, actContext);
            if (previous && !r?.ok) await recoverChromeSwitch('qq', previous);
            stateCache.t = 0;
            const status = r && r.ok ? 200 : r && r.status ? mapUpstreamStatus(r, 200) : 200;
            return json(res, r, status);
          }
          if (platform === 'ne' && qqWeb && playbackAction) {
            const gate = PLATFORM.nePlaybackGate ? await PLATFORM.nePlaybackGate(action) : { ok: true };
            if (!gate.ok) return json(res, gate, mapUpstreamStatus(gate, 409));
            if (!gate.pauses) {
              const other = await pauseQQForNetease();
              stateCache.t = 0;
              if (!other.ok) return json(res, other, 409);
              previous = other;
            }
          }
          if (platform === 'qq') {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 音乐专用窗口未就绪' }, 501);
          }
          const r = await PLATFORM.neAct(action);
          if (previous && !r?.ok) await recoverChromeSwitch('ne', previous);
          stateCache.t = 0;
          const status = r && r.ok ? 200 : r && r.status ? mapUpstreamStatus(r, 200) : 200;
          return json(res, r, status);
        };
        if (qqWeb && ((platform === 'qq' && (playbackAction || modeAction)) || (platform === 'ne' && playbackAction))) {
          await runMediaOp(execute);
          return;
        }
        return execute();
      }

      if (p === '/api/seek' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.trackId !== undefined) {
          const { platform: source, trackId: id, position } = b;
          if (!PLATFORM.chrome || !validLineTrack(source, id) ||
              typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
            return json(res, { ok: false, code: 'invalid-position', error: '歌词跳转位置不正确' }, 400);
          }
          return await runMediaOp(async () => {
            if (!await isCurrentLineTrack(source, id)) return json(res, lineTrackChanged, 409);
            const r = source === 'qq' ? await qqWeb.seek(position, id) : await PLATFORM.seek(source, position, id);
            stateCache.t = 0;
            return json(res, r, r?.ok ? 200 : 409);
          });
        }
        const platform = b.platform === 'qq' ? 'qq' : 'ne';
        if (platform === 'qq') {
          if (!qqWeb) {
            return json(
              res,
              { ok: false, code: 'unsupported', error: 'QQ 音乐专用窗口未就绪，无法拖动进度。' },
              501
            );
          }
          const position = b.position;
          if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
            return json(res, { ok: false, code: 'invalid-position', error: 'position 必须是非负有限数字' }, 400);
          }
          const r = await qqWeb.seek(position);
          stateCache.t = 0;
          return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
        }
        const position = b.position;
        if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
          return json(res, { ok: false, code: 'invalid-position', error: 'position 必须是非负有限数字' }, 400);
        }
        const r = await PLATFORM.seek(platform, position);
        if (r && r.ok) stateCache.t = 0;
        return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 501));
      }

      if (p === '/api/volume' && req.method === 'POST') {
        const b = await readBody(req);
        const platform = b.platform === 'ne' ? 'ne' : 'qq';
        const rawVolume = b.volume;
        const volume = typeof rawVolume === 'number' || typeof rawVolume === 'string' ? Number(rawVolume) : NaN;
        if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
          return json(res, { ok: false, action: 'volume', code: 'invalid-volume', error: '音量必须在 0 到 1 之间' }, 400);
        }
        const execute = async () => {
          let r;
          if (platform === 'qq') {
            if (!qqWeb) {
              return json(res, { ok: false, action: 'volume', code: 'unsupported', error: 'QQ 音乐专用窗口未就绪' }, 501);
            }
            r = typeof qqWeb.setVolume === 'function'
              ? await qqWeb.setVolume(volume)
              : await qqWeb.act('volume', { value: volume });
            if (r && r.ok) stateCache.t = 0;
            const status = r && r.ok ? 200 : (r && Number.isInteger(r.status) ? r.status : qqWebErrorStatus(r));
            return json(res, r, status);
          }
          if (!PLATFORM || typeof PLATFORM.setVolume !== 'function') {
            return json(res, { ok: false, action: 'volume', code: 'unsupported', error: '当前播放器不支持音量调节' }, 501);
          }
          r = await PLATFORM.setVolume(platform, volume);
          if (r && r.ok) stateCache.t = 0;
          return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 409));
        };
        if (qqWeb) {
          await runMediaOp(execute);
          return;
        }
        return execute();
      }

      if (p === '/api/queue' && req.method === 'GET') {
        if (url.searchParams.get('platform') === 'qq') {
          if (!qqWeb) {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 播放队列需要在电脑专用 QQ 音乐窗口登录后使用' }, 501);
          }
          const r = await qqWeb.queue();
          return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
        }
        const r = await PLATFORM.getQueue();
        return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 501));
      }

      if (p === '/api/queue' && req.method === 'POST') {
        const b = await readBody(req);
        const action = String(b.action || '');
        if (!['play', 'add-next', 'move', 'remove'].includes(action)) {
          return json(res, { ok: false, code: 'invalid-action', error: '队列 action 必须是 play、add-next、move 或 remove' }, 400);
        }
        if (action === 'move') {
          const from = Number(b.from);
          const to = Number(b.to);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) {
            return json(res, { ok: false, code: 'queue-index-invalid', error: '队列位置不正确' }, 400);
          }
        }
        if (b.platform === 'qq') {
          if (!qqWeb) {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 播放队列需要在电脑专用 QQ 音乐窗口登录后使用' }, 501);
          }
          if (action === 'add-next') {
            const mid = String(b.id || (b.track && b.track.id) || '').trim();
            if (!isValidMid(mid)) {
              return json(res, { ok: false, code: 'invalid-mid', error: '歌曲编号不正确' }, 400);
            }
            const track = await lookupQQTrack(mid);
            if (!track) {
              return json(res, { ok: false, code: 'track-unavailable', error: 'QQ 官网无法确认此曲目' }, 404);
            }
            let song = null;
            try { song = normalizeSong(track); } catch (_) {}
            if (!song) {
              return json(res, { ok: false, code: 'track-unavailable', error: 'QQ 官网无法确认此曲目' }, 404);
            }
            const r = await qqWeb.queueAddNext(song);
            stateCache.t = 0;
            return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
          }
          if (action === 'move') {
            const r = await qqWeb.queueMove(Number(b.from), Number(b.to));
            stateCache.t = 0;
            return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
          }
          if (action !== 'play') {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 队列暂不支持移出歌曲' }, 400);
          }
          const index = Number(b.index);
          if (!Number.isInteger(index) || index < 0) {
            return json(res, { ok: false, code: 'queue-index-invalid', error: '队列位置不正确' }, 400);
          }
          const officialPromptClick = typeof qqWeb.officialPromptClickEnabled === 'function' && qqWeb.officialPromptClickEnabled() === true;
          const gate = typeof qqWeb.selectionGate === 'function'
            ? await qqWeb.selectionGate({ officialPromptClick })
            : (typeof qqWeb.controlGate === 'function' ? await qqWeb.controlGate() : await qqWeb.preflight());
          if (!gate.ok) {
            const firstPlay = gate.code === 'needs-user-gesture';
            return json(res, {
              ok: false,
              action: 'queue-play',
              selected: false,
              playerRunning: gate.code !== 'player-not-running',
              code: gate.code,
              error: firstPlay
                ? '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲'
                : qqWebPlayErrorText(gate.code, gate.error),
              requiresRetry: firstPlay,
              ...(firstPlay ? { firstPlayPending: true } : {}),
              ...(gate.state ? { state: gate.state } : {})
            }, qqWebErrorStatus(gate));
          }
          await runMediaOp(async () => {
            const other = await pauseNeteaseForQQ();
            if (!other.ok) {
              stateCache.t = 0;
              return json(res, { ok: false, action: 'queue-play', selected: false, code: other.code, error: other.error }, 409);
            }
            const r = await qqWeb.queuePlay(index);
            if (!r?.ok) await recoverChromeSwitch('qq', other);
            stateCache.t = 0;
            return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
          });
          return;
        }
        const execute = async () => {
          let previous;
          if (action === 'play' && qqWeb) {
            const gate = PLATFORM.nePlaybackGate ? await PLATFORM.nePlaybackGate(action) : { ok: true };
            if (!gate.ok) return json(res, gate, mapUpstreamStatus(gate, 409));
            const other = await pauseQQForNetease();
            stateCache.t = 0;
            if (!other.ok) return json(res, other, 409);
            previous = other;
          }
          const r = await PLATFORM.actQueue(action, b);
          if (previous && !r?.ok) await recoverChromeSwitch('ne', previous);
          if (r && r.ok) stateCache.t = 0;
          return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 400));
        };
        if (action === 'play' && qqWeb) {
          await runMediaOp(execute);
          return;
        }
        return execute();
      }

      if (p === '/api/mine' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        if (platform === 'qq') {
          if (!qqWeb) {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 个人歌单需要在电脑专用 QQ 音乐窗口登录后使用' }, 501);
          }
          const r = await qqWeb.accountPlaylists();
          return json(res, r, r && r.ok ? 200 : qqWebErrorStatus(r));
        }
        const r = await PLATFORM.getMine('ne');
        return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 501));
      }

      if (p === '/api/search') {
        const platform = url.searchParams.get('platform') === 'ne' ? 'ne' : 'qq';
        const q = url.searchParams.get('q') || '';
        const offsetNum = Number(url.searchParams.get('offset'));
        const offset = Number.isFinite(offsetNum) && offsetNum > 0 ? Math.min(Math.floor(offsetNum), 100000) : 0;
        // offset > 0 只续读歌曲，不重复请求歌单搜索。
        const onlyTracks = offset > 0;
        const [list, trackResult] = await Promise.all([
          onlyTracks ? [] : (platform === 'ne' ? searchNetease(q) : searchQQ(q)),
          PLATFORM.chrome ? searchTracks(platform, q, offset).catch(() => null) : undefined
        ]);
        const payload = {
          ok: true,
          list,
          note:
            platform === 'qq' && !onlyTracks
              ? 'QQ 使用官方公开歌单搜索，并用“歌单分类”前 180 个补充、按 id 去重；公开搜索不保证收录全部公开歌单。'
              : ''
        };
        if (trackResult !== undefined) {
          payload.tracks = trackResult ? trackResult.tracks : null;
          payload.nextOffset = trackResult ? trackResult.nextOffset : offset;
          payload.hasMore = Boolean(trackResult && trackResult.hasMore);
        }
        return json(res, payload);
      }

      if (p === '/api/share' && req.method === 'POST') {
        const b = await readBody(req);
        try {
          const link = await resolveShortLink(b.url, { fetch: fetchFn });
          return json(res, { ok: true, platform: link.platform, id: link.id });
        } catch (e) {
          if (e instanceof ShortLinkError) {
            return json(res, { ok: false, error: e.message, code: e.code }, e.status);
          }
          throw e;
        }
      }

      if (p === '/api/playlist') {
        const platform = url.searchParams.get('platform') === 'ne' ? 'ne' : 'qq';
        const id = url.searchParams.get('id') || '';
        const account = url.searchParams.get('account') === '1' || url.searchParams.get('account') === 'true';

        if (platform === 'qq' && account) {
          if (!qqWeb) {
            return json(res, { ok: false, code: 'unsupported', error: 'QQ 个人歌单需要在电脑专用 QQ 音乐窗口登录后查看' }, 501);
          }
          const r = await qqWeb.accountPlaylist(id);
          if (!r || !r.ok) {
            return json(res, {
              ok: false,
              source: 'qq-web',
              account: true,
              code: (r && r.code) || 'playlist-unavailable',
              error: (r && r.error) || '无法读取这个 QQ 歌单'
            }, qqWebErrorStatus(r || {}));
          }
          return json(res, { ok: true, source: 'qq-web', account: true, playlist: r.playlist });
        }

        if (platform === 'ne') {
          if (!/^[1-9]\d{0,18}$/.test(String(id))) {
            return json(res, { ok: false, error: '歌单编号不合法', code: 'invalid-id' }, 400);
          }
          const accountPl = await PLATFORM.getPlaylist('ne', id, { account });
          if (accountPl && accountPl.ok) {
            const pl = accountPl.playlist || {};
            const tracks = Array.isArray(pl.songs) ? pl.songs : [];
            return json(res, {
              ok: true,
              source: 'netease-web',
              playlist: {
                id: pl.id || String(id),
                name: pl.name || '',
                cover: pl.cover || '',
                count: Number(pl.count ?? tracks.length),
                creator: pl.creator || '',
                songs: tracks.map((t) => ({
                  id: t.id,
                  trackKey: t.trackKey,
                  name: t.name,
                  artist: t.artist,
                  album: t.album,
                  dur: Number(t.dur ?? t.duration ?? 0),
                  duration: Number(t.duration ?? t.dur ?? 0),
                  cover: t.cover || '',
                  source: t.source || 'netease'
                }))
              }
            });
          }
          if (accountPl && !accountPl.fallbackToPublic) {
            return json(res, accountPl, mapUpstreamStatus(accountPl, 404));
          }
        }

        try {
          const pl = platform === 'ne' ? await playlistNetease(id, { fetchJson }) : await playlistQQ(id, { fetchJson });
          return json(res, { ok: true, playlist: pl });
        } catch (e) {
          if (e instanceof PlaylistError) {
            return json(res, { ok: false, error: e.message, code: e.code }, e.status);
          }
          throw e;
        }
      }

      if (p === '/api/play' && req.method === 'POST') {
        const b = await readBody(req);
        const platform = b.platform === 'ne' ? 'ne' : 'qq';
        const id = String(b.id || '');
        const index = b.index !== undefined ? Math.max(0, Math.trunc(Number(b.index) || 0)) : 0;
        const account = b.account === true || b.account === 1 || b.account === '1';
        const singleTrack = PLATFORM.chrome && b.kind === 'song';

        const execute = async () => {
        if (platform === 'qq' && qqWeb) {
          let pl;
          if (singleTrack) {
            if (!isValidMid(id)) return json(res, { ok: false, code: 'invalid-mid', error: 'QQ 曲目编号不正确' }, 400);
            const track = await lookupQQTrack(id);
            if (!track) return json(res, { ok: false, code: 'track-unavailable', error: 'QQ 官网无法确认此曲目' }, 404);
            pl = {
              songs: [{ mid: track.mid, name: track.name, artist: (track.singer || []).map(artist => artist.name).join(' / '), dur: track.interval }],
              rawSongs: [track]
            };
          } else if (account) {
            const accountPl = await qqWeb.accountPlaylist(id);
            if (!accountPl || !accountPl.ok) {
              const code = accountPl && accountPl.code ? accountPl.code : 'playlist-unavailable';
              return json(res, {
                ok: false,
                mode: 'play',
                platform: 'qq',
                source: 'qq-web',
                account: true,
                selected: false,
                playing: false,
                code,
                error: qqWebPlayErrorText(code, (accountPl && accountPl.error) || '无法读取这个 QQ 个人歌单')
              }, qqWebErrorStatus({ code }));
            }
            pl = accountPl.playlist;
          } else {
            try {
              pl = await playlistQQ(id, { fetchJson });
            } catch (e) {
              if (e instanceof PlaylistError) {
                return json(res, { ok: false, error: e.message, code: e.code }, e.status);
              }
              throw e;
            }
          }
          const songs = Array.isArray(pl.songs) ? pl.songs : [];
          if (songs.length === 0) {
            return json(res, { ok: false, source: 'qq-web', code: 'empty-playlist', error: '歌单没有可播放曲目', matched: 0, total: 0, unmatchedCount: 0 }, 404);
          }
          const track = songs[index];
          if (!track) {
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web', selected: false, playing: false,
              code: 'invalid-index', error: '歌曲序号超出歌单范围', index
            }, 400);
          }
          if (!isValidMid(track.mid)) {
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web', selected: false, playing: false,
              code: 'missing-mid', error: '这首歌缺少官方歌曲标识，暂时不能交给电脑播放', index
            }, 422);
          }
          const trackInfo = {
            index,
            mid: track.mid,
            name: track.name || '',
            artist: track.artist || '',
            album: track.album || '',
            dur: Number(track.dur || 0)
          };
          const officialPromptClick = typeof qqWeb.officialPromptClickEnabled === 'function' && qqWeb.officialPromptClickEnabled() === true;
          const pre = typeof qqWeb.selectionGate === 'function'
            ? await qqWeb.selectionGate({ officialPromptClick })
            : (typeof qqWeb.controlGate === 'function' ? await qqWeb.controlGate() : await qqWeb.preflight());
          if (!pre.ok) {
            const firstPlay = pre.code === 'needs-user-gesture';
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web', selected: false, playing: false,
              verified: false, transport: false,
              code: pre.code,
              error: firstPlay
                ? '首次播放尚未激活，所选歌曲未开始；请先在电脑专用 QQ 音乐窗口点一次播放，激活后回到手机重新选择歌曲'
                : qqWebPlayErrorText(pre.code, pre.error),
              requiresRetry: firstPlay,
              ...(firstPlay ? { firstPlayPending: true } : {}),
              track: trackInfo,
              ...(pre.state ? { state: pre.state } : {})
            }, qqWebErrorStatus(pre));
          }
          const other = await pauseNeteaseForQQ();
          if (!other.ok) {
            stateCache.t = 0;
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web', selected: false, playing: false,
              code: other.code, error: other.error, track: trackInfo
            }, 409);
          }
          const selectContext = {};
          if (officialPromptClick) selectContext.officialPromptClick = true;
          if (!singleTrack && /^[1-9]\d{0,15}$/.test(id)) selectContext.playlistId = id;
          if (account && !singleTrack) selectContext.queueFromAccountPlaylist = true;
          if (Array.isArray(pl.rawSongs)) {
            try {
              const built = buildQQPlayerQueue(pl.rawSongs, track.mid);
              if (built && Array.isArray(built.queue)) selectContext.queue = built.queue;
            } catch (_) {}
          }
          let selected;
          try {
            selected = await qqWeb.select(track.mid, selectContext);
          } finally {
            stateCache.t = 0;
          }
          if (!selected || !selected.ok || selected.mid !== track.mid) {
            await recoverChromeSwitch('qq', other);
            const code = selected && selected.code ? selected.code : (!selected || !selected.ok ? 'select-failed' : 'track-mismatch');
            const error = qqWebPlayErrorText(code, (selected && selected.error) || '未能定位到指定歌曲');
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web',
              selected: Boolean(selected && selected.selected), playing: false, verified: false, transport: false,
              code, error, index, mid: track.mid, track: trackInfo, state: selected
            }, qqWebErrorStatus({ code }));
          }
          if (selected.code && !(officialPromptClick && selected.code === 'needs-user-gesture' && selected.selected === true && selected.mid === track.mid)) {
            await recoverChromeSwitch('qq', other);
            const code = selected.code;
            const error = qqWebPlayErrorText(code, selected.error);
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web',
              selected: true, playing: false, verified: false, transport: false,
              code, error,
              title: selected.title || track.name,
              artist: selected.artist || track.artist,
              album: selected.album || track.album,
              mid: selected.mid || track.mid,
              index,
              position: selected.position,
              duration: selected.duration,
              status: selected.status,
              track: trackInfo,
              state: selected
            }, qqWebErrorStatus({ code }));
          }
          let played;
          try {
            const actContext = officialPromptClick
              ? {
                officialPromptClick: true,
                expectedMid: track.mid,
                originalQueue: Array.isArray(selectContext.queue) ? selectContext.queue : null,
                ...(account && !singleTrack ? { queueFromAccountPlaylist: true } : {})
              }
              : {};
            played = await qqWeb.act('play', actContext);
          } finally {
            stateCache.t = 0;
          }
          const playingOk = Boolean(played && played.ok && played.playing === true && played.verified === true);
          if (!playingOk) {
            await recoverChromeSwitch('qq', other);
            const code = played && played.code ? played.code : 'playback-not-verified';
            const error = qqWebPlayErrorText(code, (played && played.error) || '未能确认原曲开始播放');
            return json(res, {
              ok: false, mode: 'play', platform: 'qq', source: 'qq-web',
              selected: Boolean(played && played.selected !== false && played.mid === track.mid),
              playing: false, verified: false, transport: false,
              code, error,
              title: (played && played.title) || selected.title || track.name,
              artist: (played && played.artist) || selected.artist || track.artist,
              album: (played && played.album) || selected.album || track.album,
              mid: (played && played.mid) || selected.mid || track.mid,
              index,
              position: played && played.position,
              duration: (played && played.duration) || selected.duration,
              status: (played && played.status) || selected.status,
              track: trackInfo,
              state: played
            }, qqWebErrorStatus({ code }));
          }
          return json(res, {
            ok: true, mode: 'play', platform: 'qq', source: 'qq-web',
            selected: true, playing: true, verified: true,
            title: played.title || selected.title || track.name,
            artist: played.artist || selected.artist || track.artist,
            album: played.album || selected.album || track.album,
            mid: played.mid || selected.mid || track.mid,
            index,
            position: played.position,
            duration: played.duration,
            status: played.status || 'Playing',
            transport: Boolean(played.transport),
            notice: played.notice || null,
            track: trackInfo,
            state: played
          }, 200);
        }

        if (platform === 'qq') {
          return json(res, { ok: false, code: 'unsupported', error: 'QQ 音乐专用窗口未就绪' }, 501);
        }
        let previous;
        if (qqWeb) {
          const gate = PLATFORM.nePlaybackGate ? await PLATFORM.nePlaybackGate('play') : { ok: true };
          if (!gate.ok) return json(res, gate, mapUpstreamStatus(gate, 409));
          const other = await pauseQQForNetease();
          stateCache.t = 0;
          if (!other.ok) return json(res, other, 409);
          previous = other;
        }
        let r;
        try {
          r = singleTrack
            ? { ...await PLATFORM.playTrack(id), mode: 'play', source: 'netease-web' }
            : await PLATFORM.playPlaylist(platform, id, { index: b.index === undefined ? undefined : index, account });
        } catch (error) {
          if (previous) await recoverChromeSwitch('ne', previous);
          if (error instanceof PlaylistError) return json(res, { ok: false, code: error.code, error: error.message }, error.status);
          throw error;
        }
        if (previous && !r?.ok) await recoverChromeSwitch('ne', previous);
        if (r && r.ok) stateCache.t = 0;
        return json(res, r, r && r.ok ? 200 : mapUpstreamStatus(r, 501));
        };
        if (qqWeb) {
          await runMediaOp(execute);
          return;
        }
        return execute();
      }

      if (p === '/api/update') {
        return json(res, await refreshUpdate());
      }

      if (p === '/api/health') {
        return json(res, {
          ok: true,
          version: VERSION,
          host: bindHost,
          port,
          os: PLATFORM.id,
          platform: PLATFORM.label
        });
      }

      res.writeHead(404);
      res.end('not found');
    } catch (e) {
      json(res, { ok: false, error: String((e && e.message) || e) }, 500);
    }
  });

  let sourceWatchTimer = null;
  let sourceWatchBusy = false;
  let sourceWatchClosed = false;

  function startSourceWatch() {
    if (!qqWeb || sourceWatchTimer || sourceWatchClosed || options.sourceWatch === false) return;
    if (!(qqWeb.mode === 'visible' || options.sourceWatch === true)) return;
    const intervalMs = Number.isFinite(Number(options.sourceWatchIntervalMs))
      ? Math.max(250, Number(options.sourceWatchIntervalMs))
      : 800;
    sourceWatchTimer = setInterval(async () => {
      if (sourceWatchBusy || sourceWatchClosed) return;
      sourceWatchBusy = true;
      try {
        await fullState(true);
      } catch (_) {} finally {
        sourceWatchBusy = false;
      }
    }, intervalMs);
    if (sourceWatchTimer.unref) sourceWatchTimer.unref();
  }

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, bindHost, () => {
        server.removeListener('error', reject);
        startSourceWatch();
        const addr = server.address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : port;
        playbackLog?.write('server-start', {
          version: VERSION,
          os: PLATFORM && PLATFORM.id,
          port: actualPort,
          pid: process.pid
        });
        resolve({ host: bindHost, port: actualPort, pairCode: PAIR_CODE, server });
      });
    });
  }

  async function close() {
    sourceWatchClosed = true;
    if (sourceWatchTimer) {
      clearInterval(sourceWatchTimer);
      sourceWatchTimer = null;
    }
    await new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          try { server.closeAllConnections(); } catch (_) {}
        }
        finish();
      }, 1500);
      if (typeof timer.unref === 'function') timer.unref();
      server.close(finish);
      if (typeof server.closeIdleConnections === 'function') {
        try { server.closeIdleConnections(); } catch (_) {}
      }
    });
    if (qqWeb && typeof qqWeb.close === 'function') {
      try {
        const timeout = new Promise(resolve => {
          const timer = setTimeout(resolve, 3000);
          if (typeof timer.unref === 'function') timer.unref();
        });
        await Promise.race([Promise.resolve().then(() => qqWeb.close()), timeout]);
      } catch (_) {}
    }
  }

  return {
    server,
    platform: PLATFORM,
    qqWeb,
    pairCode: PAIR_CODE,
    checkUpdate: () => refreshUpdate(),
    start,
    close
  };
}

module.exports = {
  createServer,
  lanIPv4
};
