'use strict';
// macOS 播放器控制。
// 已确认的公开入口只有官方客户端自己注册的 URL Scheme；没有 AppleScript 字典、
// 没有公开命令行播放接口。这里只做两件事：
//   1. 只读检测官方客户端是否运行、Info.plist 里注册了哪些 URL Scheme；
//   2. 在检测到对应 Scheme 时，用 `open -g` 把公开歌单交给官方客户端（-g 不激活到前台）。
// 不点击、不注入键鼠、不读账号/会话，也不把系统“音乐”、浏览器或自建队列当成客户端。
const fs = require('fs');
const os = require('os');
const path = require('path');

const QQ_BUNDLE = 'com.tencent.QQMusicMac';
const NE_BUNDLE = 'com.netease.163music';
const PS = '/bin/ps';
const PLUTIL = '/usr/bin/plutil';
const OPEN = '/usr/bin/open';

function schemesOf(info) {
  const t = info && info.CFBundleURLTypes;
  if (!Array.isArray(t)) return [];
  const out = [];
  for (const x of t) {
    for (const s of (x && x.CFBundleURLSchemes) || []) if (typeof s === 'string') out.push(s);
  }
  return [...new Set(out)];
}

module.exports = function createDarwin(opts) {
  const { serial, run } = opts;
  const env = opts.env || process.env;
  const exists = opts.exists || fs.existsSync;
  const home = env.HOME || os.homedir();

  function runCmd(cmd, args, timeout = 10000) {
    return serial(() => run(cmd, args, timeout));
  }
  function appCandidates(kind) {
    const names = kind === 'qq' ? ['QQMusic.app', 'QQ音乐.app'] : ['NeteaseMusic.app', '网易云音乐.app'];
    const roots = ['/Applications', path.join(home, 'Applications')];
    const list = [];
    if (kind === 'qq' && env.QQMUSIC_APP) list.push(env.QQMUSIC_APP);
    if (kind === 'ne' && env.NETEASE_APP) list.push(env.NETEASE_APP);
    for (const r of roots) for (const n of names) list.push(path.join(r, n));
    return [...new Set(list)];
  }
  function bundleFromExec(p) {
    if (!p) return '';
    const i = p.indexOf('.app/Contents/MacOS/');
    return i >= 0 ? p.slice(0, i + 4) : '';
  }
  async function readInfo(appPath) {
    if (!appPath) return null;
    const plist = path.join(appPath, 'Contents', 'Info.plist');
    if (!exists(plist)) return null;
    const r = await runCmd(PLUTIL, ['-convert', 'json', '-o', '-', plist], 10000);
    if (r.err) return null;
    try { return JSON.parse(r.stdout || '{}'); } catch { return null; }
  }
  async function running() {
    const r = await runCmd(PS, ['-axo', 'pid=,comm='], 8000);
    const out = { qq: null, ne: null };
    for (const line of (r.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const comm = m[2].trim();
      if (!out.qq && /\/(?:QQMusic|QQ音乐)\.app\/Contents\/MacOS\/QQMusic$/.test(comm)) out.qq = { pid, path: comm };
      if (!out.ne && /\/(?:NeteaseMusic|网易云音乐)\.app\/Contents\/MacOS\/NeteaseMusic$/.test(comm)) out.ne = { pid, path: comm };
    }
    return out;
  }
  async function detectOne(kind, proc) {
    const paths = [];
    const b = proc && bundleFromExec(proc.path);
    if (b) paths.push(b);
    for (const p of appCandidates(kind)) paths.push(p);
    let appPath = '';
    for (const p of paths) {
      if (p && exists(p)) { appPath = p; break; }
    }
    const info = await readInfo(appPath);
    const bundleId = (info && info.CFBundleIdentifier) || (kind === 'qq' ? QQ_BUNDLE : NE_BUNDLE);
    return {
      running: !!proc, pid: proc ? proc.pid : 0, path: appPath,
      bundleId, installed: !!appPath, schemes: schemesOf(info),
      infoFound: !!info
    };
  }
  let cache = null;
  let cacheAt = 0;
  async function detect(force) {
    if (!force && cache && Date.now() - cacheAt < 5000) return cache;
    const proc = await running();
    const [qq, ne] = await Promise.all([detectOne('qq', proc.qq), detectOne('ne', proc.ne)]);
    cache = { qq, ne, at: Date.now() };
    cacheAt = Date.now();
    return cache;
  }

  function unknownStatus(kind) {
    const name = kind === 'qq' ? 'QQ 音乐' : '网易云音乐';
    return {
      ok: false, running: false, known: false, title: '', artist: '', playing: false,
      status: 'Unknown', transport: false, sm: false, error: name + '未运行'
    };
  }
  async function status(kind) {
    const d = await detect(false);
    const a = d[kind];
    if (!a.running) return unknownStatus(kind);
    // macOS 没有可由第三方读取的公开 Now Playing 接口；不猜歌名/播放状态，也不把窗口标题当播放状态。
    return {
      ok: true, running: true, known: false, title: '', artist: '', playing: false,
      status: 'Unknown', transport: false, sm: false
    };
  }
  async function qqStatus() { return status('qq'); }
  async function neStatus() { return status('ne'); }

  async function act(kind, action) {
    if (action === 'mode') {
      return { ok: false, error: 'macOS 客户端没有公开的播放模式命令；界面菜单需要点击，已禁用。' };
    }
    return {
      ok: false,
      error: 'macOS 客户端没有公开的 AppleScript/命令行播放控制；系统“正在播放”接口在新版 macOS 对第三方不可用（公开资料），本机无 Mac 未验证。'
    };
  }
  async function qqAct(action) { return act('qq', action); }
  async function neAct(action) { return act('ne', action); }

  function validId(id) { return /^\d{1,20}$/.test(String(id || '')); }
  function playlistUrl(kind, id) {
    if (kind === 'ne') {
      // 网易云官方 macOS 客户端使用 orpheus:// + base64(JSON)；payload 的 playlist/play 分支在客户端前端确认存在。
      const payload = Buffer.from(JSON.stringify({ type: 'playlist', id: Number(id), cmd: 'play' })).toString('base64');
      return 'orpheus://' + payload;
    }
    // QQ 音乐公开 URL Scheme：打开指定歌单；是否自动播放由客户端决定。
    return 'qqmusic://qq.com/ui/gedan?p=' + encodeURIComponent(JSON.stringify({ id: String(id) }));
  }
  async function playPlaylist(kind, id) {
    if (!validId(id)) return { ok: false, code: 400, error: '歌单编号不正确' };
    const d = await detect(true);
    const a = d[kind];
    if (!a.installed) return { ok: false, code: 404, error: '没有找到官方客户端' };
    const need = kind === 'ne' ? 'orpheus' : 'qqmusic';
    if (!a.schemes.includes(need)) {
      return { ok: false, code: 501, error: '当前客户端没有注册可用的官方跳转协议' };
    }
    const url = playlistUrl(kind, id);
    // -g: 不把客户端激活到前台；-b: 按 bundle id 打开，避免同名应用。
    const r = await runCmd(OPEN, ['-g', '-b', a.bundleId, url], 10000);
    if (r.err) return { ok: false, code: 502, error: '交给客户端失败' };
    return {
      ok: true, opened: true, mode: kind === 'ne' ? 'play' : 'open',
      note: kind === 'ne' ? '已把歌单交给网易云客户端播放；播放状态无法从公开接口读回。' : '已在电脑上打开 QQ 音乐歌单；是否播放由客户端决定。'
    };
  }

  async function getCaps() {
    const d = await detect(false);
    const qqScheme = d.qq.schemes.includes('qqmusic');
    const neScheme = d.ne.schemes.includes('orpheus');
    return {
      os: 'darwin',
      osLabel: 'macOS',
      alger: {
        connected: false, bridged: false, windowReady: false, loggedIn: false,
        transport: false, status: false, timeline: false, seek: false, mode: false,
        queue: false, accountPlaylists: false, playlistPlay: false, importPlaylist: false
      },
      qq: {
        transport: false, status: 'running-only', timeline: false, seek: false, queue: false,
        accountPlaylists: 'unverified', publicSearch: true, publicLink: true,
        playlistPlay: false, playlistOpen: qqScheme, mode: false,
        playViaAlger: false, importToNetease: false,
        installed: d.qq.installed, running: d.qq.running, schemes: d.qq.schemes
      },
      ne: {
        bridged: false,
        transport: false, status: 'running-only', timeline: false, seek: false, queue: false,
        accountPlaylists: 'unverified', playlistPlay: neScheme, playlistOpen: neScheme, mode: false,
        importPlaylist: false,
        installed: d.ne.installed, running: d.ne.running, schemes: d.ne.schemes
      },
      macos: {
        qqBundleId: d.qq.bundleId, neBundleId: d.ne.bundleId,
        qqApp: d.qq.path, neApp: d.ne.path,
        qqRunning: d.qq.running, neRunning: d.ne.running,
        checkedAt: d.at
      },
      notes: {
        status: 'macOS 无公开 Now Playing 读取接口；只报告客户端是否运行，不猜歌名/播放状态。',
        transport: '没有公开 AppleScript/命令行控制；系统媒体键和辅助功能点击均已排除。',
        playlistPlay: '网易云：官方 orpheus:// + base64 的 playlist/play 命令；已按客户端前端实现接入，但无 Mac 未实测。',
        playlistOpen: 'QQ：公开 qqmusic:// 歌单 Scheme；只在 Info.plist 确认注册时启用。'
      }
    };
  }

  return { id: 'darwin', label: 'macOS', qqStatus, qqAct, neStatus, neAct, playPlaylist, caps: getCaps };
};
