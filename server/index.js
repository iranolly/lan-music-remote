'use strict';
// 局域网音乐遥控 - 本机服务
// 只监听局域网地址；所有 /api 请求都需要配对码。
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const PORT = Number(process.env.PORT || 8787);

const CONFIG_FILE = path.join(ROOT, 'server-config.json');
function lanIPv4() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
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
  const real = out.filter(x => !skip.test(x.name) && !/^169\.254\./.test(x.address));
  const pick = real.find(x => /^192\.168\./.test(x.address)) || real.find(x => /^10\./.test(x.address))
    || real.find(x => /^172\.(1[6-9]|2\d|3[01])\./.test(x.address)) || real[0];
  return pick ? pick.address : '127.0.0.1';
}
const BIND_HOST = process.env.BIND_HOST || lanIPv4();

// ---------- 配对码 ----------
const CODE_FILE = path.join(ROOT, '.pair-code');
function loadCode() {
  try {
    const s = fs.readFileSync(CODE_FILE, 'utf8').trim();
    if (/^\d{6}$/.test(s)) return s;
  } catch (_) {}
  const c = String(crypto.randomInt(100000, 999999));
  try { fs.writeFileSync(CODE_FILE, c, { flag: 'wx' }); return c; } catch (_) { return fs.readFileSync(CODE_FILE, 'utf8').trim(); }
}
const PAIR_CODE = loadCode();
const TOKEN_FILE = path.join(ROOT, '.tokens.json');
const tokens = new Set();
try { (JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).tokens || []).forEach(t => tokens.add(t)); } catch (_) {}
function saveTokens() { try { fs.writeFileSync(TOKEN_FILE, JSON.stringify({ tokens: [...tokens] })); } catch (_) {} }

// 配对码尝试限速：同一来源 10 分钟内最多 10 次失败。
const pairFails = new Map();
function pairBlocked(ip) {
  const now = Date.now();
  const a = (pairFails.get(ip) || []).filter(t => now - t < 600000);
  pairFails.set(ip, a);
  return a.length >= 10;
}
function pairFail(ip) {
  const a = pairFails.get(ip) || [];
  a.push(Date.now());
  pairFails.set(ip, a);
}

// ---------- 进程调用（串行队列，避免多个驱动进程并发争抢） ----------
let queue = Promise.resolve();
function serial(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}
function run(cmd, args, timeout = 60000, encoding = 'utf8') {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}
const createPlatform = require('./platform');
const PLATFORM = createPlatform({ root: ROOT, serial, run, env: process.env, osPlatform: process.platform });
const { PlaylistError, playlistNetease, playlistQQ } = require('./playlist');
// ---------- 公开歌单（官方公开接口，无需登录） ----------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
async function fetchJson(url, headers = {}, timeout = 15000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
  const txt = await res.text();
  try { return JSON.parse(txt); } catch { return null; }
}
async function searchNetease(q) {
  const u = `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1000&offset=0&total=true&limit=20`;
  const d = await fetchJson(u, { Referer: 'https://music.163.com/' });
  const list = (d && d.result && d.result.playlists) || [];
  return list.map(p => ({
    id: String(p.id), name: p.name, count: p.trackCount || 0,
    play: p.playCount || 0, creator: (p.creator && p.creator.nickname) || '', pic: p.coverImgUrl || ''
  }));
}
function qqText(v) {
  return String(v == null ? '' : v)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// QQ 官方公开歌单搜索：不需要登录/cookie，不点击客户端。
// 返回的是公开索引结果；不保证收录全部公开歌单。
async function searchQQOfficial(q) {
  const u = `https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?query=${encodeURIComponent(q)}&page_no=0&num_per_page=20&format=json&remoteplace=txt.yqq.playlist&flag_qc=0`;
  const d = await fetchJson(u, { Referer: 'https://y.qq.com/portal/search.html' }, 8000);
  const list = d && d.data && d.data.list;
  if (!Array.isArray(list)) return [];
  return list.map(p => ({
    id: String(p.dissid),
    name: qqText(p.dissname),
    count: Number(p.song_count || 0),
    play: Number(p.listennum || 0),
    creator: qqText(p.creator && p.creator.name),
    pic: p.imgurl || ''
  }));
}

// 保留原有官方分类页作为补充：只筛前 180 个，按标题包含关系匹配。
async function searchQQCategory(q) {
  const out = [];
  for (let page = 0; page < 3; page++) {
    const sin = page * 100, ein = sin + 99;
    const u = `https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=0.1&gtk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`;
    const d = await fetchJson(u, { Referer: 'https://y.qq.com/' });
    const list = (d && d.data && d.data.list) || [];
    for (const p of list) out.push({
      id: String(p.dissid),
      name: qqText(p.dissname),
      count: Number(p.song_count || 0),
      play: Number(p.listennum || 0),
      creator: qqText(p.creator && p.creator.name),
      pic: p.imgurl || ''
    });
  }
  const kw = (q || '').trim().toLowerCase();
  if (!kw) return out.slice(0, 20);
  return out.filter(p => String(p.name).toLowerCase().includes(kw)).slice(0, 20);
}

async function searchQQ(q) {
  const kw = (q || '').trim();
  if (!kw) return searchQQCategory('');
  const [official, category] = await Promise.all([
    searchQQOfficial(kw).catch(() => []),
    searchQQCategory(kw).catch(() => [])
  ]);
  // 官方公开搜索优先，分类页补充；只按歌单 id 去重，避免同名却被误合并。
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
// ---------- HTTP ----------
function json(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };

function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

let stateCache = { t: 0, data: null };
let statePending = null;
async function fullState(force) {
  if (!force && Date.now() - stateCache.t < 3000) return stateCache.data;
  if (statePending) return statePending;
  statePending = (async () => {
    try {
      const [qq, ne] = await Promise.all([PLATFORM.qqStatus(), PLATFORM.neStatus()]);
      const data = { qq, ne, at: Date.now() };
      stateCache = { t: Date.now(), data };
      return data;
    } finally { statePending = null; }
  })();
  return statePending;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'local'}`);
  const p = url.pathname;

  // 静态文件
  if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/app.js' || p === '/share-link.js' || p === '/style.css' || p === '/manifest.json')) {
    const f = p === '/' ? 'index.html' : p.slice(1);
    const full = path.join(ROOT, 'public', f);
    if (!full.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('not found'); }

  // 配对
  if (p === '/api/pair' && req.method === 'POST') {
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    if (pairBlocked(ip)) return json(res, { ok: false, error: '尝试次数过多，请稍后再试' }, 429);
    const body = await readBody(req);
    if (String(body.code || '') !== PAIR_CODE) {
      pairFail(ip);
      return json(res, { ok: false, error: '配对码不正确' }, 401);
    }
    pairFails.delete(ip);
    const tok = crypto.randomBytes(16).toString('hex');
    tokens.add(tok); saveTokens();
    return json(res, { ok: true, token: tok });
  }

  const tok = req.headers['x-token'] || url.searchParams.get('token') || '';
  if (!tokens.has(tok)) return json(res, { ok: false, error: '需要配对' }, 401);

  try {
    if (p === '/api/state') return json(res, await fullState(false));

    if (p === '/api/seek' && req.method === 'POST') {
      // 实测：QQ 的 SMTC 跳转调用返回成功，但位置不变；网易云没有时间线。不提供假成功。
      return json(res, { ok: false, error: '不支持拖动进度：QQ 客户端不执行系统媒体跳转（实测返回成功但位置不变），网易云没有可读时间线。' }, 501);
    }

    if (p === '/api/caps') {
      return json(res, { ok: true, ...(await PLATFORM.caps()) });
    }

    if (p === '/api/act' && req.method === 'POST') {
      const b = await readBody(req);
      const platform = b.platform === 'ne' ? 'ne' : 'qq';
      const action = String(b.action || '');
      const r = platform === 'qq' ? await PLATFORM.qqAct(action) : await PLATFORM.neAct(action);
      stateCache.t = 0;
      return json(res, r);
    }

    if (p === '/api/search') {
      const platform = url.searchParams.get('platform') === 'ne' ? 'ne' : 'qq';
      const q = url.searchParams.get('q') || '';
      const list = platform === 'ne' ? await searchNetease(q) : await searchQQ(q);
      return json(res, { ok: true, list, note: platform === 'qq' ? 'QQ 使用官方公开歌单搜索，并用“歌单分类”前 180 个补充、按 id 去重；公开搜索不保证收录全部公开歌单。' : '' });
    }

    if (p === '/api/playlist') {
      const platform = url.searchParams.get('platform') === 'ne' ? 'ne' : 'qq';
      const id = url.searchParams.get('id') || '';
      try {
        const pl = platform === 'ne'
          ? await playlistNetease(id, { fetchJson })
          : await playlistQQ(id, { fetchJson });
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
      const r = await PLATFORM.playPlaylist(platform, id);
      return json(res, r, r.ok ? 200 : (r.code || 501));
    }

    if (p === '/api/health') return json(res, { ok: true, version: VERSION, host: BIND_HOST, port: PORT, os: PLATFORM.id, platform: PLATFORM.label });
    res.writeHead(404); res.end('not found');
  } catch (e) {
    json(res, { ok: false, error: String(e && e.message || e) }, 500);
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`\n局域网音乐遥控已启动（${PLATFORM.label}，v${VERSION}）\n  电脑访问: http://${BIND_HOST}:${PORT}/\n  手机访问: http://${BIND_HOST}:${PORT}/  （同一 Wi-Fi）\n  配对码: ${PAIR_CODE}\n`);
});
