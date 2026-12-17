'use strict';

const { FORBIDDEN_RESPONSE_KEYS } = require('./constants');

const PATH_SCHEME_RE = /(?:local|file):\/\/+[^\s"'<>]+/gi;
const WIN_DRIVE_PATH_RE = /(?<![a-zA-Z0-9+.-])[a-zA-Z]:[\\/][^\s"'<>]*/g;
const WIN_DRIVE_DETECT_RE = /(?<![a-zA-Z0-9+.-])[a-zA-Z]:[\\/]/;
const POSIX_SENSITIVE_PATH_RE = /\/(?:Users|home|Volumes|private|var|tmp|mnt)\/[^\s"'<>]+/g;

function extractBasename(rawPath) {
  const cleaned = String(rawPath || '').replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1] || '';
  return last && !/^[a-zA-Z]:$/.test(last) ? last : '';
}

function sanitizeText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  text = text.replace(PATH_SCHEME_RE, (m) => extractBasename(m) || '');
  text = text.replace(WIN_DRIVE_PATH_RE, (m) => extractBasename(m) || '');
  text = text.replace(POSIX_SENSITIVE_PATH_RE, (m) => extractBasename(m) || '');
  return text.trim();
}

function sanitizeCoverUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  if (/(?:local|file):\/\/|(?:token|cookie)=/i.test(trimmed) || WIN_DRIVE_DETECT_RE.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function clampNonNegativeNumber(val, fallback = 0) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num * 1000) / 1000;
}

function clampUnitNumber(val, fallback = 1) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, Math.round(num * 1000) / 1000));
}

function normalizePlayMode(mode) {
  const n = Number(mode);
  if (!Number.isInteger(n) || n < 0 || n > 3) return 0;
  return n;
}

function extractArtists(raw) {
  const list = Array.isArray(raw.ar)
    ? raw.ar
    : Array.isArray(raw.artists)
      ? raw.artists
      : Array.isArray(raw.song && raw.song.artists)
        ? raw.song.artists
        : null;
  if (list) {
    return list
      .map((a) => (a && typeof a === 'object' ? sanitizeText(a.name) : sanitizeText(a)))
      .filter(Boolean)
      .join(' / ');
  }
  return sanitizeText(raw.artist || '');
}

function extractAlbum(raw) {
  if (raw.al && typeof raw.al === 'object' && raw.al.name) {
    return sanitizeText(raw.al.name);
  }
  if (raw.album && typeof raw.album === 'object' && raw.album.name) {
    return sanitizeText(raw.album.name);
  }
  if (typeof raw.album === 'string') {
    return sanitizeText(raw.album);
  }
  if (raw.song && raw.song.album && raw.song.album.name) {
    return sanitizeText(raw.song.album.name);
  }
  return '';
}

function extractDurationSec(raw) {
  if (typeof raw.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec >= 0) {
    return Math.round(raw.durationSec * 100) / 100;
  }
  if (typeof raw.dt === 'number' && Number.isFinite(raw.dt) && raw.dt > 0) {
    return Math.round(raw.dt / 1000);
  }
  if (typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0) {
    return raw.duration > 1000 ? Math.round(raw.duration / 1000) : Math.round(raw.duration);
  }
  if (typeof raw.dur === 'number' && Number.isFinite(raw.dur) && raw.dur > 0) {
    return raw.dur > 1000 ? Math.round(raw.dur / 1000) : Math.round(raw.dur);
  }
  if (raw.song && typeof raw.song.duration === 'number' && Number.isFinite(raw.song.duration) && raw.song.duration > 0) {
    return Math.round(raw.song.duration / 1000);
  }
  return 0;
}

function detectTrackSource(raw) {
  const idStr = raw.id != null ? String(raw.id) : '';
  const urlStr = typeof raw.playMusicUrl === 'string' ? raw.playMusicUrl : '';
  if (raw.source === 'local' || urlStr.startsWith('local://') || idStr.startsWith('local_')) {
    return 'local';
  }
  return sanitizeText(raw.source || 'netease') || 'netease';
}

function sanitizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id != null ? sanitizeText(String(raw.id)) : '';
  const name = sanitizeText(raw.name || raw.title || '');
  if (!id && !name) return null;

  const source = detectTrackSource(raw);
  const trackKey = `${source}:${id || name}`;
  const artist = extractArtists(raw);
  const album = extractAlbum(raw);
  const duration = extractDurationSec(raw);
  const cover = sanitizeCoverUrl(
    raw.cover || raw.picUrl || (raw.al && raw.al.picUrl) || (raw.album && raw.album.picUrl) || ''
  );

  return {
    trackKey,
    id,
    name,
    artist,
    album,
    duration,
    cover,
    source
  };
}

function sanitizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const currentSong = s.currentSong ? sanitizeTrack(s.currentSong) : null;
  const duration = clampNonNegativeNumber(
    s.duration,
    currentSong ? currentSong.duration : 0
  );
  const rawPos = clampNonNegativeNumber(s.position, 0);
  const position = duration > 0 ? Math.min(rawPos, duration) : rawPos;
  return {
    ok: true,
    currentSong,
    playing: Boolean(s.playing),
    position,
    duration,
    playMode: normalizePlayMode(s.playMode),
    volume: clampUnitNumber(s.volume, 1),
    queueLength: Math.max(0, Math.trunc(Number(s.queueLength || 0))),
    queueIndex: Math.max(0, Math.trunc(Number(s.queueIndex || 0))),
    favorite: Boolean(s.favorite)
  };
}

function sanitizeHealth(raw) {
  const h = raw && typeof raw === 'object' ? raw : {};
  const allowedModes = new Set(['qr', 'cookie', 'token', 'uid']);
  const authMode = allowedModes.has(h.authMode) ? h.authMode : null;
  const loggedIn = Boolean(h.loggedIn);
  return {
    ok: true,
    bridgeVersion: sanitizeText(h.bridgeVersion || ''),
    algerVersion: sanitizeText(h.algerVersion || ''),
    windowReady: Boolean(h.windowReady),
    loggedIn,
    authMode: loggedIn ? authMode : null,
    nickname: loggedIn && h.nickname ? sanitizeText(h.nickname) : null
  };
}

function sanitizePlaylistSummary(raw, currentUserId) {
  if (!raw || typeof raw !== 'object' || raw.id == null) return null;
  const creatorId = raw.creator && raw.creator.userId != null ? Number(raw.creator.userId) : null;
  const uid = currentUserId != null ? Number(currentUserId) : null;
  const subscribed = uid != null && creatorId != null ? creatorId !== uid : Boolean(raw.subscribed);
  const isLiked = Boolean(raw.isLiked || raw.specialType === 5);
  return {
    id: String(raw.id),
    name: sanitizeText(raw.name || ''),
    count: Math.max(0, Math.trunc(Number(raw.trackCount ?? raw.count ?? 0))),
    cover: sanitizeCoverUrl(raw.coverImgUrl || raw.picUrl || raw.cover || ''),
    subscribed,
    isLiked
  };
}

function sanitizeUserPlaylists(playlists, currentUserId) {
  const list = Array.isArray(playlists) ? playlists : [];
  const created = [];
  const subscribed = [];
  let likedPlaylistId = null;

  for (const item of list) {
    const clean = sanitizePlaylistSummary(item, currentUserId);
    if (!clean) continue;
    if (clean.subscribed) {
      subscribed.push(clean);
    } else {
      if (clean.isLiked && !likedPlaylistId) {
        likedPlaylistId = clean.id;
      }
      created.push(clean);
    }
  }

  // Keep "我喜欢的音乐" pinned first in created playlists
  created.sort((a, b) => (a.isLiked === b.isLiked ? 0 : a.isLiked ? -1 : 1));

  return {
    ok: true,
    likedPlaylistId,
    created,
    subscribed
  };
}

function sanitizePlaylistDetail(playlist, tracks) {
  const pl = playlist && typeof playlist === 'object' ? playlist : {};
  const cleanTracks = (Array.isArray(tracks) ? tracks : []).map(sanitizeTrack).filter(Boolean);
  return {
    ok: true,
    playlist: {
      id: pl.id != null ? String(pl.id) : '',
      name: sanitizeText(pl.name || ''),
      cover: sanitizeCoverUrl(pl.coverImgUrl || pl.picUrl || pl.cover || ''),
      count: Math.max(cleanTracks.length, Math.trunc(Number(pl.trackCount ?? cleanTracks.length))),
      creator: sanitizeText((pl.creator && pl.creator.nickname) || pl.creator || '')
    },
    tracks: cleanTracks
  };
}

function sanitizeQueue(raw) {
  const q = raw && typeof raw === 'object' ? raw : {};
  const list = (Array.isArray(q.list) ? q.list : []).map(sanitizeTrack).filter(Boolean);
  const total = Math.max(list.length, Math.trunc(Number(q.total ?? list.length)));
  const index = Math.max(0, Math.trunc(Number(q.index ?? 0)));
  return {
    ok: true,
    index,
    playMode: normalizePlayMode(q.playMode),
    total,
    list
  };
}

function findSensitiveLeak(value, pathPrefix = '') {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (/(?:local|file):\/\//i.test(value) || WIN_DRIVE_DETECT_RE.test(value)) {
      return `sensitive-path at ${pathPrefix || 'root'}`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSensitiveLeak(value[i], `${pathPrefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_RESPONSE_KEYS.includes(k)) {
        return `forbidden-key:${k} at ${pathPrefix ? `${pathPrefix}.${k}` : k}`;
      }
      const hit = findSensitiveLeak(v, pathPrefix ? `${pathPrefix}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

module.exports = {
  sanitizeText,
  sanitizeCoverUrl,
  sanitizeTrack,
  sanitizeState,
  sanitizeHealth,
  sanitizePlaylistSummary,
  sanitizeUserPlaylists,
  sanitizePlaylistDetail,
  sanitizeQueue,
  normalizePlayMode,
  findSensitiveLeak
};
