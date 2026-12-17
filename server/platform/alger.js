'use strict';

const http = require('http');
const {
  BRIDGE_HOST,
  DEFAULT_RPC_TIMEOUT_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  BRIDGE_UNRESPONSIVE_COOLDOWN_MS,
  LONG_RPC_TIMEOUT_MS,
  SUPPORTED_ACTIONS,
  FORBIDDEN_RESPONSE_KEYS
} = require('../../alger-bridge/constants');
const { readBridgeDiscovery } = require('../../alger-bridge/discovery');
const {
  sanitizeText,
  sanitizeCoverUrl,
  sanitizeTrack,
  sanitizeState,
  sanitizeHealth,
  sanitizePlaylistSummary,
  sanitizePlaylistDetail,
  sanitizeQueue,
  findSensitiveLeak
} = require('../../alger-bridge/sanitize');

const PLAYLIST_ID_RE = /^[1-9]\d{0,18}$/;
const TASK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SENSITIVE_PATH_RE = /(?:local|file):\/\/+[^\s"'<>]+|(?<![a-zA-Z0-9+.-])[a-zA-Z]:[\\/][^\s"'<>]*/gi;

function containsSecretValue(value, secret) {
  if (!secret) return false;
  if (typeof value === 'string') return value.includes(secret);
  if (Array.isArray(value)) return value.some((item) => containsSecretValue(item, secret));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes(secret) || containsSecretValue(v, secret)) return true;
    }
  }
  return false;
}

function scrubErrorText(msg, secret) {
  let text = sanitizeText(msg || '');
  text = text.replace(SENSITIVE_PATH_RE, '');
  if (secret) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text.trim() || 'Bridge request failed';
}

function resanitizeTrack(track) {
  if (!track || typeof track !== 'object') return null;
  return sanitizeTrack({
    ...track,
    durationSec: typeof track.duration === 'number' ? track.duration : undefined
  });
}

function resanitizeGroupedPlaylists(data) {
  const d = data && typeof data === 'object' ? data : {};
  const mapList = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .map((item) => sanitizePlaylistSummary(item))
      .filter(Boolean);
  const created = mapList(d.created);
  const subscribed = mapList(d.subscribed);
  const liked = created.find((p) => p.isLiked);
  return {
    ok: true,
    likedPlaylistId: d.likedPlaylistId != null ? String(d.likedPlaylistId) : liked ? liked.id : null,
    created,
    subscribed
  };
}

function sanitizeTrackInput(track) {
  const t = track && typeof track === 'object' ? track : {};
  const out = {};
  if (t.id != null) out.id = String(t.id);
  if (t.name != null) out.name = sanitizeText(t.name);
  if (t.artist != null) out.artist = sanitizeText(t.artist);
  if (t.album != null) out.album = sanitizeText(t.album);
  if (typeof t.duration === 'number' && Number.isFinite(t.duration) && t.duration >= 0) {
    out.duration = t.duration;
  } else if (typeof t.dur === 'number' && Number.isFinite(t.dur) && t.dur >= 0) {
    out.dur = t.dur;
  }
  if (t.cover != null) out.cover = sanitizeCoverUrl(t.cover);
  if (t.source != null) out.source = sanitizeText(t.source);
  return out;
}

function checkResponseSafety(payload, secret) {
  if (containsSecretValue(payload, secret)) {
    return 'secret-leak';
  }
  const leak = findSensitiveLeak(payload);
  if (leak) {
    return leak;
  }
  return null;
}

function createAlgerClient(options = {}) {
  const timeoutMs = Number(options.timeoutMs || DEFAULT_RPC_TIMEOUT_MS);
  const longTimeoutMs = Number(options.longTimeoutMs || LONG_RPC_TIMEOUT_MS);
  const healthTimeoutMs = Number(options.healthTimeoutMs || Math.min(timeoutMs, HEALTH_PROBE_TIMEOUT_MS));
  const unresponsiveCooldownMs = Number(
    options.unresponsiveCooldownMs !== undefined
      ? options.unresponsiveCooldownMs
      : BRIDGE_UNRESPONSIVE_COOLDOWN_MS
  );
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const httpRequest = typeof options.httpRequest === 'function' ? options.httpRequest : http.request;
  let unresponsiveBreaker = null;

  function discoveryKey(disc) {
    return `${disc.pid}:${disc.port}:${disc.startedAt || ''}`;
  }

  function unresponsiveResult() {
    return {
      ok: false,
      bridged: false,
      connected: false,
      bridgeUnresponsive: true,
      status: 504,
      code: 'bridge-unresponsive',
      error: 'Alger 桥接无响应，请在电脑上正常退出并重新打开 Alger'
    };
  }

  function discover() {
    if (typeof options.readDiscovery === 'function') {
      return options.readDiscovery();
    }
    return readBridgeDiscovery({
      filePath: options.discoveryPath,
      userDataDir: options.userDataDir,
      env: options.env,
      platform: options.platform,
      isPidAlive: options.isPidAlive,
      removeStale: options.removeStale !== false
    });
  }

  function sendOnce(disc, method, pathName, body, reqTimeoutMs) {
    return new Promise((resolve) => {
      const payload = body !== undefined && body !== null ? JSON.stringify(body) : null;
      const headers = {
        'x-bridge-secret': disc.secret,
        Accept: 'application/json'
      };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let req;
      try {
        // Use direct 127.0.0.1 TCP connection without agent proxy resolution so HTTP_PROXY/HTTPS_PROXY are ignored.
        req = httpRequest(
          {
            hostname: BRIDGE_HOST,
            port: disc.port,
            path: pathName,
            method,
            headers,
            agent: false,
            timeout: reqTimeoutMs
          },
          (res) => {
            const chunks = [];
            let totalBytes = 0;
            res.on('data', (chunk) => {
              totalBytes += chunk.length;
              if (totalBytes > 4 * 1024 * 1024) {
                req.destroy(new Error('Bridge response too large'));
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              const rawText = Buffer.concat(chunks).toString('utf8');
              let parsed = null;
              try {
                parsed = JSON.parse(rawText);
              } catch (_) {
                finish({
                  ok: false,
                  bridged: true,
                  connected: true,
                  status: 502,
                  code: 'invalid-bridge-response',
                  error: 'Alger 桥接返回了无效 JSON'
                });
                return;
              }

              const leak = checkResponseSafety(parsed, disc.secret);
              if (leak) {
                finish({
                  ok: false,
                  bridged: true,
                  connected: true,
                  status: 500,
                  code: 'sanitization-blocked',
                  error: 'Bridge response blocked by privacy filter'
                });
                return;
              }

              if (res.statusCode === 401 && parsed && parsed.code === 'unauthorized') {
                finish({
                  ok: false,
                  bridged: false,
                  connected: false,
                  status: 503,
                  code: 'bridge-unauthorized',
                  error: 'Alger 桥接秘钥校验失败'
                });
                return;
              }

              if (res.statusCode >= 400 || (parsed && parsed.ok === false)) {
                const errOut = {
                  ok: false,
                  bridged: true,
                  connected: true,
                  status: res.statusCode || 500,
                  code: (parsed && parsed.code) || 'bridge-error',
                  error: scrubErrorText(parsed && parsed.error, disc.secret)
                };
                if (parsed && typeof parsed.matched === 'number') errOut.matched = parsed.matched;
                if (parsed && typeof parsed.total === 'number') errOut.total = parsed.total;
                if (parsed && typeof parsed.unmatchedCount === 'number') {
                  errOut.unmatchedCount = parsed.unmatchedCount;
                }
                finish(errOut);
                return;
              }

              finish({
                ok: true,
                bridged: true,
                connected: true,
                status: res.statusCode || 200,
                data: parsed
              });
            });
          }
        );
      } catch (err) {
        finish({
          ok: false,
          bridged: false,
          connected: false,
          status: 503,
          code: 'bridge-unreachable',
          error: scrubErrorText(err && err.message, disc.secret)
        });
        return;
      }

      req.on('timeout', () => {
        req.destroy();
        finish({
          ok: false,
          bridged: false,
          connected: false,
          status: 504,
          code: 'bridge-timeout',
          error: 'Alger 桥接请求超时'
        });
      });

      req.on('error', (err) => {
        const code = err && err.code === 'ETIMEDOUT' ? 'bridge-timeout' : 'bridge-unreachable';
        finish({
          ok: false,
          bridged: false,
          connected: false,
          status: code === 'bridge-timeout' ? 504 : 503,
          code,
          error: code === 'bridge-timeout' ? 'Alger 桥接请求超时' : '无法连接到 Alger 桥接服务'
        });
      });

      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }

  async function requestBridge(method, pathName, body, reqTimeoutMs = timeoutMs) {
    const disc = discover();
    if (!disc) {
      unresponsiveBreaker = null;
      return {
        ok: false,
        bridged: false,
        connected: false,
        status: 503,
        code: 'bridge-offline',
        error: '未检测到运行中的 Alger 桥接服务'
      };
    }

    const key = discoveryKey(disc);
    if (unresponsiveBreaker && unresponsiveBreaker.key !== key) {
      unresponsiveBreaker = null;
    }
    if (unresponsiveBreaker && unresponsiveBreaker.key === key) {
      const remaining = unresponsiveBreaker.until - nowFn();
      if (remaining > 0) {
        return { ...unresponsiveResult(), retryAfterMs: Math.max(0, Math.ceil(remaining)) };
      }
    }

    let result = await sendOnce(disc, method, pathName, body, reqTimeoutMs);
    if (result.code === 'bridge-unauthorized') {
      const refreshed = discover();
      if (
        refreshed &&
        (refreshed.port !== disc.port || refreshed.secret !== disc.secret || refreshed.pid !== disc.pid)
      ) {
        result = await sendOnce(refreshed, method, pathName, body, reqTimeoutMs);
      }
    }
    if (result.code === 'bridge-timeout') {
      unresponsiveBreaker = {
        key,
        until: nowFn() + unresponsiveCooldownMs
      };
      return { ...result, ...unresponsiveResult() };
    }
    if (result.ok || result.bridged || result.code !== 'bridge-unreachable') {
      unresponsiveBreaker = null;
    }
    return result;
  }

  async function getHealth() {
    const r = await requestBridge('GET', '/bridge/health', null, healthTimeoutMs);
    if (!r.ok) {
      return {
        ok: false,
        connected: Boolean(r.connected),
        bridged: Boolean(r.bridged),
        bridgeUnresponsive: Boolean(r.bridgeUnresponsive),
        windowReady: false,
        loggedIn: false,
        authMode: null,
        nickname: null,
        bridgeVersion: '',
        algerVersion: '',
        status: r.status || 503,
        code: r.code || 'bridge-offline',
        error: r.error
      };
    }
    const clean = sanitizeHealth(r.data);
    return {
      ...clean,
      connected: true,
      bridged: true
    };
  }

  async function getState() {
    const r = await requestBridge('GET', '/bridge/state', null, timeoutMs);
    if (!r.ok) {
      return {
        ok: false,
        connected: Boolean(r.connected),
        bridged: Boolean(r.bridged),
        bridgeUnresponsive: Boolean(r.bridgeUnresponsive),
        windowReady: r.code !== 'window-unavailable',
        status: r.status || 503,
        code: r.code || 'bridge-offline',
        error: r.error
      };
    }
    const raw = r.data || {};
    const clean = sanitizeState({
      ...raw,
      currentSong: raw.currentSong ? resanitizeTrack(raw.currentSong) : null
    });
    return {
      ...clean,
      favorite: Boolean(raw.favorite),
      connected: true,
      bridged: true,
      windowReady: true
    };
  }

  async function act(action) {
    if (typeof action !== 'string' || !SUPPORTED_ACTIONS.includes(action)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid-action',
        error: `不支持的操作: ${String(action)}`
      };
    }
    const r = await requestBridge('POST', '/bridge/act', { action }, timeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    const out = {
      ok: true,
      bridged: true,
      action: sanitizeText(d.action || action)
    };
    if (typeof d.playing === 'boolean') out.playing = d.playing;
    if (typeof d.changed === 'boolean') out.changed = d.changed;
    if (typeof d.playMode === 'number') out.playMode = d.playMode;
    if (typeof d.volume === 'number') out.volume = d.volume;
    if (typeof d.isFavorite === 'boolean') out.isFavorite = d.isFavorite;
    if (typeof d.queueIndex === 'number') out.queueIndex = d.queueIndex;
    if (d.currentSong) out.currentSong = resanitizeTrack(d.currentSong);
    return out;
  }

  async function seek(position) {
    if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
      return {
        ok: false,
        status: 400,
        code: 'invalid-position',
        error: 'position 必须是非负有限数字'
      };
    }
    const r = await requestBridge('POST', '/bridge/seek', { position }, timeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      position: typeof d.position === 'number' ? d.position : position,
      duration: typeof d.duration === 'number' ? d.duration : 0
    };
  }

  async function getQueue(opts = {}) {
    const params = new URLSearchParams();
    if (opts.offset !== undefined && opts.offset !== null) {
      params.set('offset', String(Math.max(0, Math.trunc(Number(opts.offset) || 0))));
    }
    if (opts.limit !== undefined && opts.limit !== null) {
      params.set('limit', String(Math.max(1, Math.min(1000, Math.trunc(Number(opts.limit) || 200)))));
    }
    const qs = params.toString();
    const r = await requestBridge('GET', `/bridge/queue${qs ? `?${qs}` : ''}`, null, timeoutMs);
    if (!r.ok) return r;
    const raw = r.data || {};
    const clean = sanitizeQueue({
      ...raw,
      list: Array.isArray(raw.list) ? raw.list.map(resanitizeTrack).filter(Boolean) : []
    });
    return {
      ...clean,
      bridged: true
    };
  }

  async function queuePlay(target = {}) {
    const body = {};
    if (target.index !== undefined && target.index !== null) body.index = Number(target.index);
    if (target.id !== undefined && target.id !== null) body.id = target.id;
    if (typeof target.trackKey === 'string' && target.trackKey) body.trackKey = target.trackKey;
    if (Object.keys(body).length === 0) {
      return { ok: false, status: 400, code: 'invalid-target', error: '缺少目标曲目 index、id 或 trackKey' };
    }
    const r = await requestBridge('POST', '/bridge/queue/play', body, timeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      index: Number(d.index || 0),
      currentSong: d.currentSong ? resanitizeTrack(d.currentSong) : null
    };
  }

  async function queueAddNext(trackInput) {
    const track = sanitizeTrackInput(trackInput);
    if (track.id == null && !track.name) {
      return { ok: false, status: 400, code: 'invalid-track', error: '缺少曲目 id 或名称' };
    }
    const r = await requestBridge('POST', '/bridge/queue/add-next', { track }, timeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      queueLength: Number(d.queueLength || 0),
      index: Number(d.index || 0)
    };
  }

  async function queueRemove(target = {}) {
    const body = {};
    if (target.index !== undefined && target.index !== null) body.index = Number(target.index);
    if (target.id !== undefined && target.id !== null) body.id = target.id;
    if (typeof target.trackKey === 'string' && target.trackKey) body.trackKey = target.trackKey;
    if (Object.keys(body).length === 0) {
      return { ok: false, status: 400, code: 'invalid-target', error: '缺少目标曲目 index、id 或 trackKey' };
    }
    const r = await requestBridge('POST', '/bridge/queue/remove', body, timeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      queueLength: Number(d.queueLength || 0),
      index: Number(d.index || 0)
    };
  }

  async function getUserPlaylists() {
    const r = await requestBridge('GET', '/bridge/user/playlists', null, timeoutMs);
    if (!r.ok) return r;
    return {
      ...resanitizeGroupedPlaylists(r.data),
      bridged: true
    };
  }

  async function getPlaylist(id) {
    const idStr = String(id || '').trim();
    if (!PLAYLIST_ID_RE.test(idStr)) {
      return { ok: false, status: 400, code: 'invalid-id', error: '歌单编号不合法' };
    }
    const r = await requestBridge('GET', `/bridge/playlist/${encodeURIComponent(idStr)}`, null, longTimeoutMs);
    if (!r.ok) return r;
    const d = r.data || {};
    const tracks = Array.isArray(d.tracks) ? d.tracks.map(resanitizeTrack).filter(Boolean) : [];
    const detail = sanitizePlaylistDetail(d.playlist, tracks.map((t) => ({ ...t, durationSec: t.duration })));
    return {
      ok: true,
      bridged: true,
      playlist: detail.playlist,
      tracks: detail.tracks
    };
  }

  async function playPlaylist(id, index = 0) {
    const idStr = String(id || '').trim();
    if (!PLAYLIST_ID_RE.test(idStr)) {
      return { ok: false, status: 400, code: 'invalid-id', error: '歌单编号不合法' };
    }
    const safeIdx = Math.max(0, Math.trunc(Number(index) || 0));
    const r = await requestBridge(
      'POST',
      '/bridge/playlist/play',
      { id: idStr, index: safeIdx },
      longTimeoutMs
    );
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      mode: 'play',
      id: String(d.id || idStr),
      total: Number(d.total || 0),
      index: Number(d.index || 0),
      currentSong: d.currentSong ? resanitizeTrack(d.currentSong) : null
    };
  }

  async function playTracks(tracks, index = 0) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { ok: false, status: 400, code: 'invalid-tracks', error: '曲目列表不能为空' };
    }
    const cleanTracks = tracks
      .map((t) => ({
        name: sanitizeText(t && t.name),
        artist: sanitizeText(t && t.artist),
        album: sanitizeText(t && t.album),
        dur: Number((t && (t.dur ?? t.duration)) || 0)
      }))
      .filter((t) => t.name);
    if (cleanTracks.length === 0) {
      return { ok: false, status: 400, code: 'invalid-tracks', error: '曲目列表缺少有效歌名' };
    }
    const safeIdx = Math.max(0, Math.trunc(Number(index) || 0));
    const r = await requestBridge(
      'POST',
      '/bridge/tracks/play',
      { tracks: cleanTracks, index: safeIdx },
      longTimeoutMs
    );
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      mode: 'play',
      matched: Number(d.matched || 0),
      total: Number(d.total || cleanTracks.length),
      unmatchedCount: Number(d.unmatchedCount || 0),
      index: Number(d.index || 0),
      currentSong: d.currentSong ? resanitizeTrack(d.currentSong) : null
    };
  }

  async function importPlaylist({ tracks, playlistName, importStarPlaylist = false } = {}) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { ok: false, status: 400, code: 'invalid-tracks', error: '曲目列表不能为空' };
    }
    const cleanTracks = tracks
      .map((t) => ({
        name: sanitizeText(t && t.name),
        artist: sanitizeText(t && t.artist),
        album: sanitizeText(t && t.album)
      }))
      .filter((t) => t.name);
    if (cleanTracks.length === 0) {
      return { ok: false, status: 400, code: 'invalid-tracks', error: '没有可导入的有效曲目' };
    }
    const cleanName = sanitizeText(playlistName || '');
    const star = Boolean(importStarPlaylist);
    if (!star && !cleanName) {
      return { ok: false, status: 400, code: 'invalid-playlist-name', error: '缺少歌单名称' };
    }
    const r = await requestBridge(
      'POST',
      '/bridge/playlist/import',
      { tracks: cleanTracks, playlistName: cleanName, importStarPlaylist: star },
      longTimeoutMs
    );
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      taskId: sanitizeText(d.taskId || ''),
      status: sanitizeText(d.status || 'pending')
    };
  }

  async function getImportStatus(taskId) {
    const idStr = String(taskId || '').trim();
    if (!TASK_ID_RE.test(idStr)) {
      return { ok: false, status: 400, code: 'invalid-task-id', error: '导入任务 ID 不合法' };
    }
    const r = await requestBridge(
      'GET',
      `/bridge/playlist/import?taskId=${encodeURIComponent(idStr)}`,
      null,
      timeoutMs
    );
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      bridged: true,
      taskId: sanitizeText(d.taskId || idStr),
      status: sanitizeText(d.status || 'pending'),
      successCount: Number(d.successCount || 0),
      failReason: sanitizeText(d.failReason || '')
    };
  }

  return {
    discover,
    getHealth,
    getState,
    act,
    seek,
    getQueue,
    queuePlay,
    queueAddNext,
    queueRemove,
    getUserPlaylists,
    getPlaylist,
    playPlaylist,
    playTracks,
    importPlaylist,
    getImportStatus
  };
}

module.exports = {
  createAlgerClient,
  FORBIDDEN_RESPONSE_KEYS,
  containsSecretValue,
  checkResponseSafety
};
