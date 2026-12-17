'use strict';

function normalizeStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_()[\]{}（）【】·.,'"!?]+/g, '');
}

function scoreSearchCandidate(cand, target) {
  if (!cand || !cand.name) return -1;
  let score = 0;
  const candName = normalizeStr(cand.name);
  const targetName = normalizeStr(target.name);
  if (candName === targetName) score += 100;
  else if (candName.includes(targetName) || targetName.includes(candName)) score += 60;
  else score += 10;

  const targetArtist = normalizeStr(target.artist || '');
  if (targetArtist) {
    const candArtists = (cand.ar || cand.artists || []).map((a) => normalizeStr(a && a.name)).filter(Boolean);
    if (candArtists.some((a) => a === targetArtist)) score += 50;
    else if (candArtists.some((a) => targetArtist.includes(a) || a.includes(targetArtist))) score += 30;
  }

  const targetDur = Number(target.dur || target.duration || 0);
  if (targetDur > 0 && cand.dt) {
    const diff = Math.abs(Math.round(cand.dt / 1000) - targetDur);
    if (diff <= 3) score += 20;
    else if (diff <= 10) score += 10;
    else if (diff > 30) score -= 10;
  }

  return score;
}

function formatSongResult(item) {
  if (!item || typeof item !== 'object') return null;
  const artists = item.ar || item.artists || [];
  const picUrl = (item.al && item.al.picUrl) || item.picUrl || '';
  return {
    ...item,
    picUrl,
    source: item.source || 'netease',
    song: item.song || {
      artists,
      name: item.name,
      id: item.id
    }
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function createRendererHandlers(deps) {
  const {
    getStores,
    audioService,
    request,
    checkLoginStatus,
    hasPermission,
    getUserPlaylist,
    getMusicDetail,
    getSearch,
    sanitize,
    storage = typeof localStorage !== 'undefined' ? localStorage : null
  } = deps;

  function requireRealAuth() {
    const { userStore } = getStores();
    const loginInfo = checkLoginStatus ? checkLoginStatus() : { isLoggedIn: false };
    const permitted = hasPermission ? hasPermission(true) : false;
    if (!loginInfo.isLoggedIn || !loginInfo.hasToken || !permitted || !userStore || !userStore.user || !userStore.user.userId) {
      return {
        ok: false,
        status: 401,
        code: 'not-logged-in',
        error: '请先在电脑端 Alger 登录网易云账号'
      };
    }
    return { ok: true, userStore, loginInfo };
  }

  function isCurrentlyPlaying(playerCore, sound) {
    const loading = typeof audioService.isLoading === 'function' ? audioService.isLoading() : false;
    if (sound) {
      return Boolean(sound.playing()) || (Boolean(playerCore.play) && Boolean(loading));
    }
    return Boolean(playerCore.play);
  }

  function buildTrackFromInput(track) {
    const artists = Array.isArray(track.ar)
      ? track.ar
      : track.artist
        ? [{ name: String(track.artist) }]
        : [];
    const albumName =
      (track.al && track.al.name) ||
      (track.album && typeof track.album === 'object' ? track.album.name : track.album) ||
      '';
    const cover = track.picUrl || track.cover || (track.al && track.al.picUrl) || '';
    const dt =
      typeof track.dt === 'number'
        ? track.dt
        : typeof track.duration === 'number'
          ? track.duration > 1000
            ? track.duration
            : track.duration * 1000
          : 0;
    const id = track.id != null ? track.id : `bridge_${Date.now()}`;
    const songObj = {
      id,
      name: String(track.name || ''),
      picUrl: cover,
      ar: artists,
      al: { name: albumName, picUrl: cover },
      dt,
      source: track.source || 'netease',
      song: {
        id,
        name: String(track.name || ''),
        artists,
        album: { name: albumName }
      }
    };
    if (typeof track.playMusicUrl === 'string' && track.playMusicUrl) {
      songObj.playMusicUrl = track.playMusicUrl;
    }
    if (track.lyric) {
      songObj.lyric = track.lyric;
    }
    if (track.backgroundColor) songObj.backgroundColor = track.backgroundColor;
    if (track.primaryColor) songObj.primaryColor = track.primaryColor;
    return songObj;
  }

  function findQueueIndex(list, { index, id, trackKey }) {
    if (index !== undefined && index !== null) {
      return Number.isInteger(index) && index >= 0 && index < list.length ? index : -1;
    }
    if (id !== undefined && id !== null) {
      const targetStr = String(id);
      return list.findIndex((item) => item && String(item.id) === targetStr);
    }
    if (typeof trackKey === 'string' && trackKey) {
      return list.findIndex((item) => {
        const clean = sanitize.sanitizeTrack(item);
        return clean && clean.trackKey === trackKey;
      });
    }
    return -1;
  }

  function syncPlayingIndex(playlistStore, playerCore) {
    const active = playerCore.playMusic;
    if (active?.id == null) return;
    const list = playlistStore.playList;
    const isActive = (track) => track && String(track.id) === String(active.id)
      && (track.source || 'netease') === (active.source || 'netease');
    if (isActive(list[playlistStore.playListIndex])) return;
    const index = list.findIndex(isActive);
    if (index !== -1) playlistStore.playListIndex = index;
  }

  async function fetchFullPlaylist(id) {
    const res = await request.get('/playlist/detail', { params: { id } });
    const data = res && res.data;
    if (!data || data.code !== 200 || !data.playlist) {
      return {
        ok: false,
        status: 404,
        code: 'playlist-not-found',
        error: 'Playlist not found or inaccessible'
      };
    }

    const pl = data.playlist;
    const initialTracks = Array.isArray(pl.tracks) ? pl.tracks : [];
    const trackMap = new Map(initialTracks.map((t) => [String(t.id), t]));
    const allIds = Array.isArray(pl.trackIds)
      ? pl.trackIds.map((t) => (t && typeof t === 'object' ? t.id : t)).filter((x) => x != null)
      : initialTracks.map((t) => t.id);

    const missingIds = allIds.filter((tid) => !trackMap.has(String(tid)));
    for (let i = 0; i < missingIds.length; i += 500) {
      const batch = missingIds.slice(i, i + 500);
      if (batch.length === 0) continue;
      const detailRes = await getMusicDetail(batch);
      const songs = detailRes && detailRes.data && detailRes.data.songs;
      if (Array.isArray(songs)) {
        for (const s of songs) {
          trackMap.set(String(s.id), s);
        }
      }
    }

    const ordered = allIds.length > 0
      ? allIds.map((tid) => trackMap.get(String(tid))).filter(Boolean)
      : initialTracks;

    const formatted = ordered.map(formatSongResult).filter(Boolean);
    return { ok: true, playlist: pl, tracks: formatted };
  }

  const handlers = {
    async health() {
      const { userStore } = getStores();
      const loginInfo = checkLoginStatus ? checkLoginStatus() : { isLoggedIn: false, loginType: null, user: null };
      const userObj = (userStore && userStore.user) || loginInfo.user || null;
      return {
        ok: true,
        data: {
          loggedIn: Boolean(loginInfo.isLoggedIn && userObj),
          authMode: loginInfo.loginType || (userStore && userStore.loginType) || null,
          nickname: userObj && userObj.nickname ? String(userObj.nickname) : null
        }
      };
    },

    async state() {
      const { playerCore, playlistStore, favoriteStore } = getStores();
      const sound = audioService.getCurrentSound();
      const rawPos = sound ? sound.seek() : 0;
      const rawDur = sound ? sound.duration() : 0;
      const position = typeof rawPos === 'number' && Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : 0;
      const duration = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
      const playing = isCurrentlyPlaying(playerCore, sound);
      const volume =
        typeof playerCore.getVolume === 'function' ? playerCore.getVolume() : Number(playerCore.volume ?? 1);
      const currentSong =
        playerCore.playMusic && (playerCore.playMusic.id != null || playerCore.playMusic.name)
          ? sanitize.sanitizeTrack({
              ...playerCore.playMusic,
              durationSec: duration > 0 ? duration : undefined
            })
          : null;
      let favorite = false;
      if (
        playerCore.playMusic &&
        playerCore.playMusic.id != null &&
        favoriteStore &&
        typeof favoriteStore.isFavorite === 'function'
      ) {
        const rawId = playerCore.playMusic.id;
        const targetId = typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : rawId;
        favorite = Boolean(favoriteStore.isFavorite(targetId));
      }

      return {
        ok: true,
        data: {
          currentSong,
          playing,
          position,
          duration,
          playMode: playlistStore.playMode,
          volume,
          queueLength: Array.isArray(playlistStore.playList) ? playlistStore.playList.length : 0,
          queueIndex: Number(playlistStore.playListIndex || 0),
          favorite
        }
      };
    },

    async act({ action }) {
      const { playerCore, playlistStore, favoriteStore } = getStores();
      const sound = audioService.getCurrentSound();
      const playingNow = isCurrentlyPlaying(playerCore, sound);

      if (action === 'play' || (action === 'toggle' && !playingNow)) {
        if (sound && sound.playing()) {
          if (!playerCore.play && typeof playerCore.setIsPlay === 'function') {
            playerCore.setIsPlay(true);
          }
          return {
            ok: true,
            data: { ok: true, action, playing: true, changed: false }
          };
        }

        if (playerCore.playMusic && playerCore.playMusic.id != null) {
          if (sound) {
            if (typeof playerCore.setPlayMusic === 'function') {
              await playerCore.setPlayMusic(true);
            }
            playerCore.userPlayIntent = true;
            sound.play();
            if (typeof playerCore.checkPlaybackState === 'function') {
              playerCore.checkPlaybackState(playerCore.playMusic);
            }
          } else {
            await playlistStore.setPlay({ ...playerCore.playMusic, isFirstPlay: true });
          }
          return {
            ok: true,
            data: { ok: true, action, playing: true, changed: true }
          };
        }

        const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
        if (list.length > 0) {
          const idx = Math.max(0, Math.min(list.length - 1, Number(playlistStore.playListIndex || 0)));
          await playlistStore.setPlay({ ...list[idx], isFirstPlay: true });
          return {
            ok: true,
            data: { ok: true, action, playing: true, changed: true }
          };
        }

        return {
          ok: false,
          status: 400,
          code: 'no-track',
          error: 'No track available to play'
        };
      }

      if (action === 'pause' || (action === 'toggle' && playingNow)) {
        if (!playingNow) {
          return {
            ok: true,
            data: { ok: true, action, playing: false, changed: false }
          };
        }
        await playerCore.handlePause();
        return {
          ok: true,
          data: { ok: true, action, playing: false, changed: true }
        };
      }

      if (action === 'next') {
        const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
        if (list.length === 0) {
          return { ok: false, status: 400, code: 'no-track', error: 'Queue is empty' };
        }
        await playlistStore.nextPlay();
        return {
          ok: true,
          data: {
            ok: true,
            action: 'next',
            queueIndex: Number(playlistStore.playListIndex || 0),
            currentSong:
              playerCore.playMusic && playerCore.playMusic.id
                ? sanitize.sanitizeTrack(playerCore.playMusic)
                : null
          }
        };
      }

      if (action === 'prev') {
        const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
        if (list.length === 0) {
          return { ok: false, status: 400, code: 'no-track', error: 'Queue is empty' };
        }
        await playlistStore.prevPlay();
        return {
          ok: true,
          data: {
            ok: true,
            action: 'prev',
            queueIndex: Number(playlistStore.playListIndex || 0),
            currentSong:
              playerCore.playMusic && playerCore.playMusic.id
                ? sanitize.sanitizeTrack(playerCore.playMusic)
                : null
          }
        };
      }

      if (action === 'mode') {
        // Alger 的洗牌和顺序恢复以队列索引为基准，先对齐实际播放曲目。
        syncPlayingIndex(playlistStore, playerCore);
        await playlistStore.togglePlayMode();
        syncPlayingIndex(playlistStore, playerCore);
        return {
          ok: true,
          data: {
            ok: true,
            action: 'mode',
            playMode: Number(playlistStore.playMode || 0)
          }
        };
      }

      if (action === 'volumeUp') {
        const volume = playerCore.increaseVolume(0.1);
        return { ok: true, data: { ok: true, action: 'volumeUp', volume } };
      }

      if (action === 'volumeDown') {
        const volume = playerCore.decreaseVolume(0.1);
        return { ok: true, data: { ok: true, action: 'volumeDown', volume } };
      }

      if (action === 'favorite') {
        if (!playerCore.playMusic || playerCore.playMusic.id == null) {
          return { ok: false, status: 400, code: 'no-track', error: 'No active track' };
        }
        const rawId = playerCore.playMusic.id;
        const targetId = typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : rawId;
        const wasFav = favoriteStore.isFavorite(targetId);
        if (wasFav) {
          await favoriteStore.removeFromFavorite(targetId);
        } else {
          await favoriteStore.addToFavorite(targetId);
        }
        return {
          ok: true,
          data: { ok: true, action: 'favorite', isFavorite: !wasFav }
        };
      }

      return { ok: false, status: 400, code: 'invalid-action', error: `Unsupported action: ${action}` };
    },

    async seek({ position }) {
      const { playerCore } = getStores();
      const sound = audioService.getCurrentSound();
      if (!sound) {
        return { ok: false, status: 409, code: 'no-audio', error: 'No active audio loaded' };
      }
      const rawDuration = Number(sound.duration() || 0);
      const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
      if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || (duration > 0 && position > duration)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid-position',
          error: 'Seek position out of valid range'
        };
      }
      audioService.seek(position);
      if (storage && playerCore.playMusic && playerCore.playMusic.id != null) {
        try {
          storage.setItem(
            'playProgress',
            JSON.stringify({ songId: playerCore.playMusic.id, progress: position })
          );
        } catch (_) {}
      }
      const after = sound.seek();
      const actualPosition = typeof after === 'number' && Number.isFinite(after) ? after : position;
      return {
        ok: true,
        data: {
          ok: true,
          position: Math.round(actualPosition * 1000) / 1000,
          duration: Math.round(duration * 1000) / 1000
        }
      };
    },

    async queue({ offset = 0, limit = null }) {
      const { playlistStore } = getStores();
      const fullList = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
      const start = Math.max(0, Math.trunc(Number(offset) || 0));
      const sliced = limit != null ? fullList.slice(start, start + limit) : fullList.slice(start);
      return {
        ok: true,
        data: sanitize.sanitizeQueue({
          index: Number(playlistStore.playListIndex || 0),
          playMode: Number(playlistStore.playMode || 0),
          total: fullList.length,
          list: sliced
        })
      };
    },

    async queuePlay(target) {
      const { playerCore, playlistStore } = getStores();
      const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
      const idx = findQueueIndex(list, target || {});
      if (idx === -1) {
        return { ok: false, status: 400, code: 'invalid-target', error: 'Queue item not found' };
      }
      playlistStore.playListIndex = idx;
      await playlistStore.setPlay({ ...list[idx], isFirstPlay: true });
      const active = playerCore.playMusic && playerCore.playMusic.id ? playerCore.playMusic : list[idx];
      return {
        ok: true,
        data: {
          ok: true,
          index: Number(playlistStore.playListIndex),
          currentSong: sanitize.sanitizeTrack(active)
        }
      };
    },

    async queueAddNext({ track }) {
      const { playlistStore } = getStores();
      const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
      let songObj = null;
      if (track && track.id != null) {
        songObj = list.find((item) => item && String(item.id) === String(track.id)) || null;
      }
      if (!songObj) {
        songObj = buildTrackFromInput(track || {});
      }
      playlistStore.addToNextPlay(songObj);
      return {
        ok: true,
        data: {
          ok: true,
          queueLength: playlistStore.playList.length,
          index: Number(playlistStore.playListIndex || 0)
        }
      };
    },

    async queueRemove(target) {
      const { playlistStore } = getStores();
      const list = Array.isArray(playlistStore.playList) ? playlistStore.playList : [];
      const idx = findQueueIndex(list, target || {});
      if (idx === -1) {
        return { ok: false, status: 400, code: 'invalid-target', error: 'Queue item not found' };
      }
      const targetSong = list[idx];
      playlistStore.removeFromPlayList(targetSong.id);
      return {
        ok: true,
        data: {
          ok: true,
          queueLength: playlistStore.playList.length,
          index: Number(playlistStore.playListIndex || 0)
        }
      };
    },

    async userPlaylists() {
      const auth = requireRealAuth();
      if (!auth.ok) return auth;
      const { userStore } = auth;
      const res = await getUserPlaylist(userStore.user.userId, 1000, 0);
      const playlists = (res && res.data && res.data.playlist) || [];
      userStore.playList = playlists;
      return {
        ok: true,
        data: {
          userId: userStore.user.userId,
          playlists
        }
      };
    },

    async playlistDetail({ id }) {
      const fetched = await fetchFullPlaylist(id);
      if (!fetched.ok) return fetched;
      return {
        ok: true,
        data: {
          playlist: fetched.playlist,
          tracks: fetched.tracks
        }
      };
    },

    async playlistPlay({ id, index = 0 }) {
      const { playlistStore } = getStores();
      const fetched = await fetchFullPlaylist(id);
      if (!fetched.ok) return fetched;
      if (fetched.tracks.length === 0) {
        return { ok: false, status: 404, code: 'empty-playlist', error: 'Playlist has no playable tracks' };
      }
      const startIdx = Math.max(0, Math.min(fetched.tracks.length - 1, Math.trunc(Number(index) || 0)));
      playlistStore.setPlayList(fetched.tracks);
      await playlistStore.setPlay({ ...fetched.tracks[startIdx], isFirstPlay: true });
      return {
        ok: true,
        data: {
          ok: true,
          id: String(id),
          total: fetched.tracks.length,
          index: startIdx,
          currentSong: sanitize.sanitizeTrack(fetched.tracks[startIdx])
        }
      };
    },

    async tracksPlay({ tracks, index = 0 }) {
      const { playlistStore } = getStores();
      const inputTracks = Array.isArray(tracks) ? tracks : [];
      if (inputTracks.length === 0) {
        return { ok: false, status: 400, code: 'invalid-tracks', error: 'tracks array is required' };
      }

      const matchResults = await mapWithConcurrency(inputTracks, 4, async (t) => {
        const keywords = `${t && t.name ? t.name : ''} ${t && t.artist ? t.artist : ''}`.trim();
        if (!keywords) return null;
        try {
          const res = await getSearch({ keywords, type: 1, limit: 5, offset: 0 });
          const songs = res && res.data && res.data.result && res.data.result.songs;
          if (!Array.isArray(songs) || songs.length === 0) return null;
          let best = songs[0];
          let bestScore = scoreSearchCandidate(best, t);
          for (let i = 1; i < songs.length; i++) {
            const s = scoreSearchCandidate(songs[i], t);
            if (s > bestScore) {
              bestScore = s;
              best = songs[i];
            }
          }
          return formatSongResult(best);
        } catch (_) {
          return null;
        }
      });

      const matchedTracks = [];
      let mappedStartIdx = 0;
      const requestedIdx = Math.max(0, Math.min(inputTracks.length - 1, Math.trunc(Number(index) || 0)));
      for (let i = 0; i < matchResults.length; i++) {
        if (matchResults[i]) {
          if (i === requestedIdx) {
            mappedStartIdx = matchedTracks.length;
          }
          matchedTracks.push(matchResults[i]);
        }
      }

      const total = inputTracks.length;
      const matched = matchedTracks.length;
      const unmatchedCount = total - matched;

      if (matched === 0) {
        return {
          ok: false,
          status: 404,
          code: 'no-matched-tracks',
          error: 'No tracks matched in Alger',
          matched: 0,
          total,
          unmatchedCount
        };
      }

      playlistStore.setPlayList(matchedTracks);
      const played = await playlistStore.setPlay({ ...matchedTracks[mappedStartIdx], isFirstPlay: true });
      if (!played) {
        return {
          ok: false,
          status: 502,
          code: 'track-playback-failed',
          error: '已匹配曲目，但电脑端 Alger 未能开始播放'
        };
      }
      return {
        ok: true,
        data: {
          ok: true,
          matched,
          total,
          unmatchedCount,
          index: mappedStartIdx,
          currentSong: sanitize.sanitizeTrack(matchedTracks[mappedStartIdx])
        }
      };
    },

    async playlistImport({ tracks, playlistName, importStarPlaylist = false }) {
      const auth = requireRealAuth();
      if (!auth.ok) return auth;

      const localItems = (Array.isArray(tracks) ? tracks : [])
        .map((t) => ({
          name: String((t && t.name) || '').trim(),
          artist: String((t && t.artist) || '').trim(),
          album: String((t && t.album) || '').trim()
        }))
        .filter((t) => t.name);

      if (localItems.length === 0) {
        return { ok: false, status: 400, code: 'invalid-tracks', error: 'No valid tracks to import' };
      }

      const params = {
        local: JSON.stringify(localItems)
      };
      if (importStarPlaylist) {
        params.importStarPlaylist = true;
      } else {
        params.playlistName = String(playlistName || '').trim();
      }

      const res = await request.post('/playlist/import/name/task/create', params);
      const data = res && res.data;
      if (data && data.code === 200 && data.data && data.data.taskId != null) {
        return {
          ok: true,
          data: {
            ok: true,
            taskId: String(data.data.taskId),
            status: 'pending'
          }
        };
      }

      return {
        ok: false,
        status: 502,
        code: 'import-failed',
        error: (data && data.message) || 'Import task creation failed'
      };
    },

    async playlistImportStatus({ taskId }) {
      const auth = requireRealAuth();
      if (!auth.ok) return auth;

      const res = await request({
        url: '/playlist/import/task/status',
        method: 'get',
        params: { id: taskId }
      });
      const data = res && res.data;
      const tasks = data && data.data && data.data.tasks;
      if (!data || data.code !== 200 || !Array.isArray(tasks) || tasks.length === 0) {
        return {
          ok: false,
          status: 404,
          code: 'import-task-not-found',
          error: 'Import task not found'
        };
      }
      const taskData = tasks[0];
      const statusMap = {
        PENDING: 'pending',
        PROCESSING: 'processing',
        COMPLETE: 'success',
        FAILED: 'failed'
      };
      return {
        ok: true,
        data: {
          ok: true,
          taskId: String(taskId),
          status: statusMap[taskData.status] || 'pending',
          successCount: Number(taskData.succCount || 0),
          failReason: taskData.msg ? String(taskData.msg) : ''
        }
      };
    }
  };

  return handlers;
}

module.exports = {
  createRendererHandlers,
  formatSongResult,
  scoreSearchCandidate
};
