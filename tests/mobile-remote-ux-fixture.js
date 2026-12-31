'use strict';
// 隔离的假后端：仅服务 public/ 前端并用可延迟/可失败的假状态驱动行为回归与截图。
// 不连接真实账号、真实服务、真实播放器或 8787。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PUBLIC_FILES = new Set(['/', '/index.html', '/app.js', '/style.css', '/share-link.js', '/manifest.json']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};
const TOKEN = 'a'.repeat(32);
const PAIR_CODE = '246810';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function buildTrack(source, index, opts = {}) {
  const n = String(index + 1).padStart(2, '0');
  if (source === 'qq') {
    return {
      id: opts.mid || `qq-track-${n}`,
      mid: opts.mid || `002cZQWJ4cE${String(index).padStart(4, '0')}`,
      name: opts.name || `模拟曲目 ${n}：把窗打开让风进来`,
      artist: opts.artist || `虚构歌手 ${String.fromCharCode(65 + (index % 6))}`,
      dur: opts.dur || 150 + (index % 5) * 17
    };
  }
  return {
    id: opts.id || `ne-track-${n}`,
    name: opts.name || `模拟曲目 ${n}：把窗打开让风进来`,
    artist: opts.artist || `虚构歌手 ${String.fromCharCode(65 + (index % 6))}`,
    dur: opts.dur || 150 + (index % 5) * 17
  };
}

function createModel() {
  const neQueue = [
    buildTrack('ne', 0, { id: 'ne-track-01', name: '海风信号（模拟曲目）', artist: '虚构组合' }),
    buildTrack('ne', 1, { id: 'ne-track-02', name: '雨停以后（模拟曲目）', artist: '纸船' }),
    buildTrack('ne', 2, { id: 'ne-track-03', name: '旧磁带（模拟曲目）', artist: '虚构电台' })
  ];
  const qqQueue = Array.from({ length: 36 }, (_, i) => buildTrack('qq', i, i === 0
    ? { name: '夜航（模拟曲目）', artist: '虚构电台', mid: '002cZQWJ4cEjkr' }
    : (i === 1 ? { name: '沿着海岸线走到信号消失的地方（QQ 歌单特别加长版，附完整前奏与尾声）', artist: '虚构组合与远方的朋友们' } : {})));
  const nePlaylistSongs = Array.from({ length: 8 }, (_, i) => buildTrack('ne', i, i === 0
    ? { id: 'ne-track-01', name: '海风信号（模拟曲目）', artist: '虚构组合' }
    : (i === 1 ? { id: 'ne-track-02', name: '雨停以后（模拟曲目）', artist: '纸船' } : {})));
  const qqPlaylistSongs = Array.from({ length: 6 }, (_, i) => buildTrack('qq', i, i === 0
    ? { name: '夜航（模拟曲目）', artist: '虚构电台', mid: '002cZQWJ4cEjkr' }
    : (i === 1 ? { name: '雨停以后（模拟曲目）', artist: '纸船', mid: '002cZQWJ4cE0001' } : {})));
  const neCatalog = [
    buildTrack('ne', 0, { id: 'ne-track-01', name: '海风信号（模拟曲目）', artist: '虚构组合' }),
    buildTrack('ne', 1, { id: 'ne-track-02', name: '雨停以后（模拟曲目）', artist: '纸船' }),
    buildTrack('ne', 2, { id: 'ne-track-long', name: 'Supercalifragilisticexpialidocious_Unbroken_English_Title_Without_Any_Spaces_To_Test_Overflow', artist: '虚构组合' })
  ];
  const qqCatalog = [
    buildTrack('qq', 0, { name: '夜航（模拟曲目）', artist: '虚构电台', mid: '002cZQWJ4cEjkr' }),
    buildTrack('qq', 1, { name: '雨停以后（模拟曲目）', artist: '纸船', mid: '002cZQWJ4cE0001' })
  ];
  return {
    ne: {
      ok: true, running: true, windowReady: true, loggedIn: true,
      known: true, title: neQueue[0].name, artist: neQueue[0].artist, id: neQueue[0].id,
      playing: true, status: 'Playing', position: 12, duration: neQueue[0].dur, seekable: true,
      playMode: 0, volume: 0.6, favorite: false, transport: true,
      queueIndex: 0, queueCount: neQueue.length, queueLength: neQueue.length
    },
    qq: {
      ok: true, web: true, client: 'qq-web', running: true, loggedIn: true, loginRequired: false,
      firstPlayRequired: false, known: false, title: '', artist: '', album: '', mid: '',
      playing: false, status: 'Unknown', position: 0, duration: 0, seekable: false,
      playMode: 0, volume: 0.7, transport: false, code: 'no-track', error: '尚未选择 QQ 音乐歌曲', notice: null
    },
    playlists: {
      ne: { id: 'pl-ne-1', name: '网易云虚构歌单（模拟）', creator: '虚构创建者', songs: nePlaylistSongs },
      qq: { id: 'pl-qq-1', name: 'QQ 虚构歌单（模拟）', creator: '虚构创建者', songs: qqPlaylistSongs }
    },
    queues: { ne: neQueue, qq: qqQueue },
    catalog: { ne: neCatalog, qq: qqCatalog },
    karaoke: { supported: true, ne: { on: false, error: null }, qq: { on: false, error: null } }
  };
}

function defaultCaps() {
  return {
    ok: true, chrome: false, os: 'win32',
    ne: {
      webPlayer: false, loggedIn: true, transport: true, status: true, timeline: true,
      seek: true, mode: true, queue: true, volume: true, favorite: true,
      accountPlaylists: true, playlistPlay: true, playlistOpen: true
    },
    qq: {
      webPlayer: true, transport: false, status: true, timeline: true, seek: true, queue: true,
      mode: true, trackPlay: true, playlistPlay: true, playlistOpen: true, accountPlaylists: true,
      volume: true, favorite: true, loggedIn: null
    },
    karaoke: false,
    reopen: { supported: false, sources: [] }
  };
}

function createFixture() {
  const model = createModel();
  const calls = [];
  let searchHandler = null;
  let playHandler = null;
  let queuePlayHandler = null;
  let queueGetDelayMs = 0;
  let actHandler = null;
  let volumeHandler = null;
  let capsOverride = null;
  let karaokeHandler = null;
  let updateHandler = null;
  let mineHandler = null;
  let healthVersion = '1.3.1';
  let healthFail = false;
  const state = { handler: null, delayMs: 0, networkFail: false };

  function caps() {
    return capsOverride ? capsOverride() : defaultCaps();
  }

  function applyTrack(source, track, opts = {}) {
    const other = source === 'qq' ? model.ne : model.qq;
    if (other.known !== false) {
      other.playing = false;
      if (other.status === 'Playing') other.status = 'Paused';
    } else {
      other.playing = false;
    }
    const d = model[source];
    const dur = Number(track.dur || track.duration || 180);
    Object.assign(d, {
      ok: true, running: true, loggedIn: true, known: true,
      title: track.name || track.title || '未命名（模拟）',
      artist: track.artist || '',
      playing: true, status: 'Playing', position: Number(opts.position || 0), duration: dur,
      seekable: true, transport: true, code: null, error: null, notice: null
    });
    if (source === 'qq') {
      d.web = true;
      d.mid = track.mid || track.id || '';
      d.firstPlayRequired = false;
      d.loginRequired = false;
      d.loggedIn = true;
    } else {
      d.id = track.id || track.mid || '';
    }
  }

  function queueIndex(source) {
    const list = model.queues[source];
    const d = model[source];
    if (typeof d.queueIndex === 'number' && d.queueIndex >= 0 && d.queueIndex < list.length) return d.queueIndex;
    const key = source === 'qq' ? d.mid : d.id;
    const idx = list.findIndex(t => (source === 'qq' ? t.mid === key : t.id === key));
    return idx >= 0 ? idx : 0;
  }

  function currentQueueList(source) {
    return model.queues[source].map((t, i) => ({
      id: t.id, mid: t.mid || '', name: t.name, artist: t.artist, duration: t.dur || t.duration || 0,
      current: i === queueIndex(source)
    }));
  }

  function defaultSearch(q, platform) {
    const tracks = model.catalog[platform].map(t => ({ id: t.id || t.mid, name: t.name, artist: t.artist }));
    const pl = model.playlists[platform];
    return {
      delayMs: 0,
      ok: true,
      list: [{ id: pl.id, name: pl.name, count: pl.songs.length, creator: pl.creator, play: 1200, pic: '' }],
      tracks
    };
  }

  function findPlayTrack(body) {
    const source = body.platform === 'qq' ? 'qq' : 'ne';
    if (body.kind === 'song') {
      const id = String(body.id || '');
      const found = model.catalog[source].find(t => String(t.id || t.mid) === id);
      if (found) return { source, track: found, index: 0 };
      return { source, track: { id, name: '搜索结果模拟曲目', artist: '虚构歌手', dur: 180, mid: id }, index: 0 };
    }
    const pl = model.playlists[source];
    const index = Number.isInteger(Number(body.index)) ? Number(body.index) : 0;
    const song = pl.songs[Math.max(0, Math.min(pl.songs.length - 1, index))] || pl.songs[0];
    return { source, track: song, index };
  }

  function json(res, obj, status = 200) {
    const text = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  }

  function readBody(req) {
    return new Promise(resolve => {
      let b = '';
      req.on('data', c => { b += c; });
      req.on('end', () => {
        try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;
    if (req.method === 'GET' && PUBLIC_FILES.has(p)) {
      const file = p === '/' ? 'index.html' : p.slice(1);
      const full = path.join(PUBLIC_DIR, file);
      fs.readFile(full, (err, buf) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
      return;
    }
    if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (!p.startsWith('/api/')) { res.writeHead(404); res.end('not found'); return; }
    const body = req.method === 'POST' ? await readBody(req) : {};
    calls.push({ seq: calls.length + 1, t: Date.now(), method: req.method, path: p, query: url.search, body });
    if (p === '/api/pair' && req.method === 'POST') {
      if (String(body.code || '') !== PAIR_CODE) return json(res, { ok: false, error: '配对码不正确' }, 401);
      return json(res, { ok: true, token: TOKEN });
    }
    const tok = req.headers['x-token'] || url.searchParams.get('token') || '';
    if (tok !== TOKEN) return json(res, { ok: false, error: '需要配对' }, 401);

    try {
      if (p === '/api/lyrics' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        const id = url.searchParams.get('id') || '';
        const d = model[platform];
        const currentId = platform === 'qq' ? d.mid : d.id;
        if (!id || id !== currentId) return json(res, { ok: false, code: 'track-changed', error: '歌曲已切换' }, 409);
        const texts = [
          '风从窗缝里进来', '灯光落在旧木桌', '远处的海面慢慢亮起', '有人把名字写在纸条上',
          '雨声停了又继续', '街角的钟走过半圈', '你说今晚不要急着回去', '我把外套搭在椅背',
          '云层后面还有一点光', '夜车沿着海岸线开远', '站牌下的影子被拉长', '最后一班船还没靠岸',
          '潮水把脚印带走', '只留下盐的味道', '天快亮的时候风小了一些', '这段路我们慢慢走完'
        ];
        return json(res, {
          ok: true, source: platform, id,
          kind: 'timed',
          lines: texts.map((text, i) => ({ time: i * 5 + 1, text }))
        });
      }
      if (p === '/api/caps') return json(res, caps());
      if (p === '/api/update') {
        const response = updateHandler
          ? await updateHandler()
          : { ok: false, code: 'update-disabled', error: '未启用更新检查' };
        return json(res, response);
      }
      if (p === '/api/health') {
        if (healthFail) return json(res, { ok: false, error: 'health failed' }, 500);
        return json(res, { ok: true, version: healthVersion, host: '127.0.0.1', os: 'test', platform: 'test' });
      }
      if (p === '/api/state') {
        if (state.networkFail) {
          state.networkFail = false;
          req.socket.destroy();
          return;
        }
        const snap = clone({ ne: model.ne, qq: model.qq, at: Date.now(), ageMs: Math.max(0, Number(model.ageMs) || 0), karaoke: model.karaoke });
        const call = calls[calls.length - 1];
        if (state.handler) await state.handler(snap, call);
        if (state.delayMs) await sleep(state.delayMs);
        if (res.destroyed || req.destroyed) return;
        return json(res, snap);
      }
      if (p === '/api/search') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        const q = url.searchParams.get('q') || '';
        const offsetRaw = Number(url.searchParams.get('offset'));
        const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
        const cfg = searchHandler ? await searchHandler(q, platform, offset) : defaultSearch(q, platform);
        if (cfg.delayMs) await sleep(cfg.delayMs);
        if (cfg.fail) return json(res, { ok: false, error: '搜索失败' }, 200);
        // 模拟服务端按 offset 每次多返回 20 首歌曲；offset > 0 时不再返回歌单。
        const allTracks = Array.isArray(cfg.tracks) ? cfg.tracks : [];
        const tracks = allTracks.slice(offset, offset + 20);
        const hasMore = cfg.hasMore !== undefined ? Boolean(cfg.hasMore) : offset + 20 < allTracks.length;
        const nextOffsetRaw = Number(cfg.nextOffset);
        const nextOffset = Number.isFinite(nextOffsetRaw) && nextOffsetRaw > offset ? nextOffsetRaw : offset + 20;
        const list = offset === 0 ? (Array.isArray(cfg.list) ? cfg.list : []) : [];
        return json(res, { ok: true, list, tracks, hasMore, nextOffset, note: '' });
      }
      if (p === '/api/play' && req.method === 'POST') {
        const mode = playHandler ? await playHandler(body) : {};
        if (mode && mode.delayMs) await sleep(mode.delayMs);
        if (mode && mode.fail) {
          if (mode.mutateState) mode.mutateState(model, body);
          return json(res, { ok: false, error: mode.message || '模拟点播失败：电脑没有确认开始播放' }, 200);
        }
        const { source, track, index } = findPlayTrack(body);
        applyTrack(source, track, { index });
        if (body.kind !== 'song') {
          const pl = model.playlists[source];
          model.queues[source] = pl.songs.map(t => clone(t));
          if (source === 'qq') {
            const qi = model.queues.qq.findIndex(t => t.mid === track.mid);
            model.qq.queueIndex = qi >= 0 ? qi : 0;
          } else {
            const ni = Number.isInteger(Number(body.index)) && Number(body.index) >= 0 ? Number(body.index) : 0;
            model.ne.queueIndex = Math.min(ni, Math.max(0, model.queues.ne.length - 1));
          }
        } else if (source === 'ne') {
          model.ne.queueIndex = Number.isInteger(Number(body.index)) && body.id !== undefined ? 0 : model.ne.queueIndex;
        }
        return json(res, {
          ok: true, mode: 'play', platform: source,
          source: source === 'qq' ? 'qq-web' : 'netease-web',
          playing: true, verified: true, selected: true,
          title: track.name, artist: track.artist, duration: track.dur || track.duration || 180,
          index: index || 0, mid: track.mid || '', notice: mode.notice || null
        });
      }
      if (p === '/api/playlist' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        const id = url.searchParams.get('id') || '';
        const pl = model.playlists[platform];
        if (id && id !== pl.id) return json(res, { ok: false, error: '歌单不存在' }, 404);
        return json(res, {
          ok: true,
          playlist: { id: pl.id, name: pl.name, count: pl.songs.length, creator: pl.creator, songs: clone(pl.songs) }
        });
      }
      if (p === '/api/queue' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        if (queueGetDelayMs > 0) await sleep(queueGetDelayMs);
        const list = currentQueueList(platform);
        const ci = queueIndex(platform);
        return json(res, {
          ok: true, action: 'queue', source: platform === 'qq' ? 'qq-web' : 'netease',
          total: list.length, count: list.length, index: ci, currentIndex: ci, mid: platform === 'qq' ? model.qq.mid : '',
          list
        });
      }
      if (p === '/api/queue' && req.method === 'POST') {
        const platform = body.platform === 'qq' ? 'qq' : 'ne';
        if (body.action === 'play') {
          const mode = queuePlayHandler ? await queuePlayHandler(body) : {};
          if (mode && mode.delayMs) await sleep(mode.delayMs);
          const index = Number(body.index);
          const list = model.queues[platform];
          if (!Number.isInteger(index) || index < 0 || index >= list.length) {
            return json(res, { ok: false, code: 'queue-index-invalid', error: '队列位置不正确' }, 400);
          }
          if (mode && mode.fail) return json(res, { ok: false, error: mode.message || '模拟切歌失败：电脑没有确认播放' }, 200);
          const track = list[index];
          applyTrack(platform, track, { index });
          model[platform].queueIndex = index;
          return json(res, {
            ok: true, action: 'queue-play', verified: true, selected: true, playing: true,
            mid: track.mid || '', index, title: track.name, artist: track.artist, duration: track.dur || track.duration || 0
          });
        }
        if (body.action === 'remove') {
          const index = Number(body.index);
          const list = model.queues[platform];
          if (Number.isInteger(index) && index >= 0 && index < list.length) list.splice(index, 1);
          return json(res, { ok: true, action: 'remove' });
        }
        if (body.action === 'add-next') {
          const list = model.queues[platform];
          const id = String(body.id || (body.track && (body.track.id || body.track.mid)) || '');
          const found = (model.catalog[platform] || []).find(t => String(t.id || t.mid) === id);
          const base = found || (body.track && body.track.name ? body.track : buildTrack(platform, list.length, { id: id || undefined, mid: id || undefined }));
          const track = platform === 'qq'
            ? { ...base, mid: base.mid || id, id: base.id || base.mid || id }
            : { ...base, id: base.id || id };
          const at = Math.min(list.length, queueIndex(platform) + 1);
          list.splice(at, 0, track);
          return json(res, { ok: true, action: 'add-next', index: at, total: list.length });
        }
        if (body.action === 'move') {
          const from = Number(body.from);
          const to = Number(body.to);
          const list = model.queues[platform];
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= list.length || to >= list.length) {
            return json(res, { ok: false, code: 'queue-index-invalid', error: '队列位置不正确' }, 400);
          }
          if (from !== to) {
            const d = model[platform];
            const oldIndex = queueIndex(platform);
            const currentTrack = list[oldIndex];
            const [item] = list.splice(from, 1);
            list.splice(to, 0, item);
            const newIndex = currentTrack ? list.indexOf(currentTrack) : oldIndex;
            d.queueIndex = newIndex >= 0 ? newIndex : oldIndex;
          }
          return json(res, { ok: true, action: 'move', from, to, currentIndex: queueIndex(platform), total: list.length });
        }
        return json(res, { ok: false, error: '不支持的队列操作' }, 400);
      }
      if (p === '/api/mine' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') === 'qq' ? 'qq' : 'ne';
        if (mineHandler) {
          const custom = await mineHandler(platform, url);
          if (custom) return json(res, custom);
        }
        const pl = model.playlists[platform];
        return json(res, { ok: true, created: [{ id: pl.id, name: pl.name, count: pl.songs.length, creator: pl.creator }], subscribed: [], likedPlaylistId: '' });
      }
      if (p === '/api/karaoke' && req.method === 'POST') {
        const source = body.platform === 'qq' ? 'qq' : body.platform === 'ne' ? 'ne' : '';
        if (!source) return json(res, { ok: false, code: 'invalid-source', error: '只支持网易云或 QQ 音乐的伴唱切换' }, 400);
        const on = body.on === true;
        const mode = karaokeHandler ? await karaokeHandler({ ...body, platform: source, on }, source) : {};
        if (mode && mode.delayMs) await sleep(mode.delayMs);
        if (mode && mode.fail) {
          return json(res, {
            ok: false, platform: source, on: model.karaoke[source].on, code: mode.code || 'karaoke-failed',
            error: mode.message || '伴唱切换失败，请重试', karaoke: clone(model.karaoke)
          }, mode.status || 409);
        }
        model.karaoke[source] = { on, error: null };
        return json(res, { ok: true, platform: source, on, karaoke: clone(model.karaoke) });
      }
      if (p === '/api/act' && req.method === 'POST') {
        const source = body.platform === 'qq' ? 'qq' : 'ne';
        const action = String(body.action || '');
        const cfg = actHandler ? await actHandler(source, action) : {};
        if (cfg && cfg.delayMs) await sleep(cfg.delayMs);
        if (cfg && cfg.fail) return json(res, { ok: false, error: cfg.message || '模拟操作失败' }, 200);
        const d = model[source];
        if (action === 'toggle') {
          d.playing = !d.playing;
          if (d.playing && d.known !== false) { d.status = 'Playing'; d.transport = true; }
          else if (d.known !== false) d.status = 'Paused';
        } else if (action === 'play') {
          d.playing = true; if (d.known !== false) { d.status = 'Playing'; d.transport = true; }
        } else if (action === 'pause') {
          d.playing = false; if (d.known !== false) d.status = 'Paused';
        } else if (action === 'next' || action === 'prev') {
          const list = model.queues[source];
          let idx = queueIndex(source);
          idx = (idx + (action === 'next' ? 1 : -1) + list.length) % list.length;
          const track = list[idx];
          applyTrack(source, track, { index: idx });
          model[source].queueIndex = idx;
        } else if (action === 'mode') {
          d.playMode = ((Number(d.playMode) || 0) + 1) % 4;
          return json(res, { ok: true, action, playMode: d.playMode });
        } else if (action === 'favorite') {
          d.favorite = !d.favorite;
          return json(res, { ok: true, action, isFavorite: d.favorite });
        } else if (action === 'volumeUp' || action === 'volumeDown') {
          const step = action === 'volumeUp' ? 0.1 : -0.1;
          d.volume = Math.round(Math.max(0, Math.min(1, (Number(d.volume) || 0) + step)) * 100) / 100;
          return json(res, { ok: true, action, volume: d.volume });
        } else {
          return json(res, { ok: false, error: '不支持的操作' }, 400);
        }
        return json(res, { ok: true, action, playing: d.playing });
      }
      if (p === '/api/seek' && req.method === 'POST') {
        const source = body.platform === 'qq' ? 'qq' : 'ne';
        const pos = Number(body.position);
        if (!Number.isFinite(pos) || pos < 0) return json(res, { ok: false, error: '播放进度位置不正确' }, 400);
        model[source].position = Math.max(0, Math.min(Number(model[source].duration) || pos, pos));
        return json(res, { ok: true, position: model[source].position });
      }
      if (p === '/api/volume' && req.method === 'POST') {
        const source = body.platform === 'qq' ? 'qq' : 'ne';
        const value = Number(body.volume);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          return json(res, { ok: false, action: 'volume', code: 'invalid-volume', error: '音量必须在 0 到 1 之间' }, 400);
        }
        const mode = volumeHandler ? await volumeHandler({ ...body, platform: source }, source) : {};
        if (mode && mode.delayMs) await sleep(mode.delayMs);
        if (mode && mode.fail) {
          return json(res, {
            ok: false, action: 'volume', code: mode.code || 'volume-not-verified',
            error: mode.message || '模拟音量调节失败'
          }, mode.status || 409);
        }
        const actual = mode && mode.actual !== undefined ? Number(mode.actual) : value;
        model[source].volume = Math.max(0, Math.min(1, actual));
        return json(res, { ok: true, action: 'volume', volume: model[source].volume });
      }
      return json(res, { ok: false, error: 'not found' }, 404);
    } catch (e) {
      return json(res, { ok: false, error: 'fixture error' }, 500);
    }
  });

  const api = {
    model,
    calls,
    state,
    setCaps(fn) { capsOverride = fn; },
    setKaraokeHandler(fn) { karaokeHandler = fn; },
    setUpdateHandler(fn) { updateHandler = fn; },
    setMineHandler(fn) { mineHandler = fn; },
    setVersion(v) { healthVersion = String(v); },
    setHealthFail(v) { healthFail = Boolean(v); },
    setStateHandler(fn) { state.handler = fn; },
    setStateDelay(ms) { state.delayMs = ms; },
    setSearchHandler(fn) { searchHandler = fn; },
    setPlayHandler(fn) { playHandler = fn; },
    setQueuePlayHandler(fn) { queuePlayHandler = fn; },
    setQueueDelay(ms) { queueGetDelayMs = Math.max(0, Number(ms) || 0); },
    setActHandler(fn) { actHandler = fn; },
    setVolumeHandler(fn) { volumeHandler = fn; },
    setState(source, patch) { Object.assign(model[source], patch); },
    resetModel() {
      const fresh = createModel();
      model.ne = fresh.ne;
      model.qq = fresh.qq;
      model.playlists = fresh.playlists;
      model.queues = fresh.queues;
      model.catalog = fresh.catalog;
      model.karaoke = fresh.karaoke;
      model.ageMs = 0;
    },
    applyTrack,
    token: TOKEN,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      api.port = server.address().port;
      api.url = `http://127.0.0.1:${api.port}/`;
      return api;
    },
    async close() {
      await new Promise(resolve => {
        try { server.close(() => resolve()); } catch (_) { resolve(); }
      });
    }
  };
  return api;
}

module.exports = { createFixture, TOKEN, PAIR_CODE, buildTrack };
