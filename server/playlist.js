'use strict';
// 公开歌单详情：只按服务 + 数字编号读取；隐私、缺项和无法确认的一律拒绝。
// 这里不解析用户输入链接，也不访问任意 URL；链接解析在 public/share-link.js。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MAX_TRACKS = 10000;

class PlaylistError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'PlaylistError';
    this.code = code;
    this.status = status;
  }
}

function normalizeId(value) {
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
}

async function defaultFetchJson(url, headers = {}, timeout = 15000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  try { return JSON.parse(text); } catch (_) { return null; }
}

function incomplete(message = '歌单曲目不完整') { return new PlaylistError(message, 'incomplete', 502); }

async function playlistNetease(rawId, deps = {}) {
  const id = normalizeId(rawId);
  if (!id) throw new PlaylistError('歌单编号不合法', 'invalid-id', 400);
  const fetchJson = deps.fetchJson || defaultFetchJson;

  const detail = await fetchJson(
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=1000`,
    { Referer: 'https://music.163.com/' }
  );
  const pl = detail && detail.playlist;
  if (!detail || detail.code !== 200 || !pl) throw new PlaylistError('歌单不可公开读取', 'not-public', 404);
  if (String(pl.id) !== id) throw new PlaylistError('歌单响应编号不一致', 'incomplete', 502);
  if (pl.privacy !== 0) throw new PlaylistError('歌单不是公开歌单', 'not-public', 403);

  const total = Number(pl.trackCount);
  if (typeof pl.name !== 'string' || !pl.name) throw incomplete('歌单信息不完整');
  if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(pl.trackIds) || pl.trackIds.length !== total) {
    throw incomplete('歌单曲目数量不完整');
  }
  if (total > MAX_TRACKS) throw new PlaylistError('歌单过大，无法确认完整', 'too-large', 413);

  const ids = pl.trackIds.map(t => String(t && typeof t === 'object' ? t.id : t));
  if (ids.some(x => !/^[1-9]\d{0,18}$/.test(x))) throw incomplete();

  const batches = [];
  for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
  // 大歌单的曲目详情分批并发读取，保持原歌单顺序；任一失败仍整体报不完整。
  const batchResults = await Promise.all(batches.map(async (batch) => {
    const data = await fetchJson(
      `https://music.163.com/api/song/detail?ids=${encodeURIComponent(JSON.stringify(batch))}`,
      { Referer: 'https://music.163.com/' }
    );
    if (!data || data.code !== 200 || !Array.isArray(data.songs)) throw incomplete();
    return { batch, songs: data.songs };
  }));
  const songs = [];
  for (const { batch, songs: batchSongs } of batchResults) {
    const map = new Map(batchSongs.map(s => [String(s.id), s]));
    for (const sid of batch) {
      const s = map.get(sid);
      if (!s || typeof s.name !== 'string' || !s.name) throw incomplete();
      songs.push({
        id: sid,
        name: s.name,
        artist: (s.artists || []).map(a => a.name).filter(Boolean).join(' / '),
        album: (s.album && s.album.name) || '',
        dur: Math.round((s.duration || 0) / 1000)
      });
    }
  }
  if (songs.length !== total) throw incomplete();
  return {
    id: String(pl.id), name: pl.name, count: songs.length,
    creator: (pl.creator && pl.creator.nickname) || '', songs
  };
}

async function playlistQQ(rawId, deps = {}) {
  const id = normalizeId(rawId);
  if (!id) throw new PlaylistError('歌单编号不合法', 'invalid-id', 400);
  const fetchJson = deps.fetchJson || defaultFetchJson;

  const payload = encodeURIComponent(JSON.stringify({
    comm: { ct: 24, cv: 0 },
    req_1: {
      module: 'music.srfDissInfo.aiDissInfo',
      method: 'uniform_get_Dissinfo',
      param: { disstid: Number(id), enc_host_uin: '', tag: 1, userinfo: 1, songinfo: 1, song_detail: 1 }
    }
  }));
  const data = await fetchJson(`https://u.y.qq.com/cgi-bin/musicu.fcg?data=${payload}`, { Referer: 'https://y.qq.com/' });
  const r = data && data.req_1 && data.req_1.data;
  if (!data || data.code !== 0 || !data.req_1 || data.req_1.code !== 0 || !r || !r.dirinfo) {
    throw new PlaylistError('歌单不可公开读取', 'not-public', 404);
  }
  const dir = r.dirinfo;
  if (String(dir.id) !== id) throw new PlaylistError('歌单响应编号不一致', 'incomplete', 502);
  if (dir.dir_show !== 1) throw new PlaylistError('歌单不是公开歌单', 'not-public', 403);

  const total = Number(dir.songnum);
  if (typeof dir.title !== 'string' || !dir.title || !Number.isSafeInteger(total) || total < 0
    || !Array.isArray(r.songlist) || r.songlist.length !== total) {
    throw incomplete('歌单曲目数量不完整');
  }
  if (total > MAX_TRACKS) throw new PlaylistError('歌单过大，无法确认完整', 'too-large', 413);

  const songs = r.songlist.map(s => {
    if (!s || typeof s.name !== 'string' || !s.name) throw incomplete();
    const rawMid = typeof s.mid === 'string' ? s.mid : (typeof s.songmid === 'string' ? s.songmid : '');
    return {
      name: s.name,
      artist: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
      album: (s.album && s.album.name) || '',
      dur: Number(s.interval) || 0,
      mid: /^[0-9A-Za-z]{14}$/.test(rawMid) ? rawMid : ''
    };
  });
  const result = { id: String(dir.id), name: dir.title, count: songs.length, creator: dir.host_nick || '', songs };
  // 仅供本机可见播放器构造官网队列使用；不可枚举，因此不会进入 /api/playlist 响应。
  Object.defineProperty(result, 'rawSongs', { value: r.songlist, enumerable: false });
  return result;
}

module.exports = { PlaylistError, normalizeId, playlistNetease, playlistQQ, MAX_TRACKS };
