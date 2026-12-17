'use strict';

// Isolated fixture mirroring Alger's real playlist store semantics (setPlayList,
// addToNextPlay, removeFromPlayList, shuffle/restore, sequential nextPlay) so queue
// pointer behavior can be checked without touching the real user's queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRendererHandlers } = require('../alger-bridge/renderer-handlers.js');
const sanitize = require('../alger-bridge/sanitize.js');

function makeTrack(id, source, name) {
  const src = source || 'netease';
  return {
    id: String(id),
    source: src,
    name: name || `${src}-${id}`,
    artist: 'FixtureArtist',
    album: 'FixtureAlbum',
    duration: 180,
    playMusicUrl: (src === 'local' ? 'local://' : 'https://fixture.invalid/') + id
  };
}

function rngFactory(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function performShuffle(list, currentSong, rnd) {
  if (list.length <= 1) return [...list];
  const result = [];
  const remaining = [...list];
  if (currentSong && currentSong.id) {
    const currentSongIndex = remaining.findIndex((song) => song.id === currentSong.id);
    if (currentSongIndex !== -1) result.push(remaining.splice(currentSongIndex, 1)[0]);
  }
  for (let i = remaining.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
  }
  result.push(...remaining);
  return result;
}

function createQueueFixture(initialList, initialCurrent, initialIndex = 0, initialMode = 0, seed = 42) {
  let soundPlaying = false;
  let position = 4;
  const rnd = rngFactory(seed);
  const playerCore = {
    play: false,
    isPlay: false,
    playMusic: { ...initialCurrent },
    volume: 0.7,
    userPlayIntent: false,
    setIsPlay(v) { this.play = Boolean(v); this.isPlay = Boolean(v); },
    setPlayMusic(v) { if (typeof v === 'boolean') this.setIsPlay(v); },
    handlePause: async () => { this.setIsPlay(false); soundPlaying = false; },
    getVolume: () => playerCore.volume,
    increaseVolume: (step) => { playerCore.volume = Math.min(1, playerCore.volume + step); return playerCore.volume; },
    decreaseVolume: (step) => { playerCore.volume = Math.max(0, playerCore.volume - step); return playerCore.volume; },
    checkPlaybackState: () => {}
  };

  const playlistStore = {
    playList: initialList.map((t) => ({ ...t })),
    playListIndex: initialIndex,
    playMode: initialMode,
    originalPlayList: [],
    playListDrawerVisible: false,
    setPlayList(list, keepIndex = false) {
      if (list.length === 0) {
        this.playList = [];
        this.playListIndex = 0;
        this.originalPlayList = [];
        return;
      }
      if (this.playMode === 2) {
        this.originalPlayList = [...list];
        const currentSong = playerCore.playMusic;
        const shuffledList = performShuffle(list, currentSong, rnd);
        if (currentSong && currentSong.id) {
          const currentSongIndex = shuffledList.findIndex((song) => song.id === currentSong.id);
          this.playListIndex = currentSongIndex !== -1 ? 0 : keepIndex ? Math.max(0, this.playListIndex) : 0;
        } else {
          this.playListIndex = keepIndex ? Math.max(0, this.playListIndex) : 0;
        }
        this.playList = shuffledList;
      } else {
        this.originalPlayList = [];
        if (!keepIndex) {
          const foundIndex = list.findIndex((item) => item.id === playerCore.playMusic.id);
          this.playListIndex = foundIndex !== -1 ? foundIndex : 0;
        }
        this.playList = list;
      }
    },
    addToNextPlay(song) {
      const list = [...this.playList];
      const currentIndex = this.playListIndex;
      const existingIndex = list.findIndex((item) => item.id === song.id);
      if (existingIndex !== -1) {
        list.splice(existingIndex, 1);
        if (existingIndex <= currentIndex) this.playListIndex = Math.max(0, this.playListIndex - 1);
      }
      const insertIndex = this.playListIndex + 1;
      list.splice(insertIndex, 0, song);
      this.setPlayList(list, true);
    },
    removeFromPlayList(id) {
      const index = this.playList.findIndex((item) => item.id === id);
      if (index === -1) return;
      if (String(id) === String(playerCore.playMusic.id)) {
        // Mirror sequential nextPlay() before removal when the removed id equals current song id.
        const currentIndex = this.playListIndex;
        if (this.playMode === 0 && currentIndex >= this.playList.length - 1) {
          playerCore.setIsPlay(false);
          soundPlaying = false;
        } else {
          const nextIdx = (currentIndex + 1) % this.playList.length;
          this.playListIndex = nextIdx;
          playerCore.playMusic = { ...this.playList[nextIdx] };
          playerCore.setIsPlay(true);
          soundPlaying = true;
        }
      }
      const newPlayList = [...this.playList];
      newPlayList.splice(index, 1);
      this.setPlayList(newPlayList);
    },
    async togglePlayMode() {
      const wasRandom = this.playMode === 2;
      const newMode = (this.playMode + 1) % 3;
      this.playMode = newMode;
      if (newMode === 2 && !wasRandom && this.playList.length > 0) this.shufflePlayList();
      if (newMode !== 2 && wasRandom) this.restoreOriginalOrder();
    },
    shufflePlayList() {
      if (this.playList.length === 0) return;
      if (this.originalPlayList.length === 0) this.originalPlayList = [...this.playList];
      const currentSong = this.playList[this.playListIndex];
      this.playList = performShuffle([...this.playList], currentSong, rnd);
      this.playListIndex = 0;
    },
    restoreOriginalOrder() {
      if (this.originalPlayList.length === 0) return;
      const currentSong = this.playList[this.playListIndex];
      this.playList = [...this.originalPlayList];
      this.originalPlayList = [];
      if (currentSong) {
        const index = this.playList.findIndex((s) => s.id === currentSong.id);
        if (index !== -1) this.playListIndex = index;
      }
    },
    async setPlay(song) {
      playerCore.playMusic = { ...song };
      playerCore.setIsPlay(true);
      soundPlaying = true;
      return true;
    },
    async nextPlay() {
      const n = this.playList.length;
      if (!n) return;
      if (this.playMode === 0 && this.playListIndex >= n - 1) {
        playerCore.setIsPlay(false);
        soundPlaying = false;
        return;
      }
      const ni = (this.playListIndex + 1) % n;
      this.playListIndex = ni;
      playerCore.playMusic = { ...this.playList[ni] };
      playerCore.setIsPlay(true);
      soundPlaying = true;
    },
    async prevPlay() {
      const n = this.playList.length;
      if (!n) return;
      const ni = (this.playListIndex - 1 + n) % n;
      this.playListIndex = ni;
      playerCore.playMusic = { ...this.playList[ni] };
      playerCore.setIsPlay(true);
      soundPlaying = true;
    }
  };

  const mockSound = {
    playing: () => soundPlaying,
    seek: (value) => { if (typeof value === 'number') position = value; return position; },
    duration: () => 180
  };
  const mockAudioService = {
    getCurrentSound: () => mockSound,
    isLoading: () => false,
    seek: (value) => { position = value; }
  };

  const handlers = createRendererHandlers({
    getStores: () => ({
      playerCore,
      playlistStore,
      userStore: { user: null, playList: [] },
      favoriteStore: { isFavorite: () => false }
    }),
    audioService: mockAudioService,
    checkLoginStatus: () => ({ isLoggedIn: false }),
    hasPermission: () => false,
    getUserPlaylist: async () => ({ data: { playlist: [] } }),
    getMusicDetail: async () => ({ data: { songs: [] } }),
    getSearch: async () => ({ data: { result: { songs: [] } } }),
    request: {
      get: async () => ({ data: { code: 404 } }),
      post: async () => ({ data: { code: 404 } })
    },
    sanitize,
    storage: null
  });

  return { handlers, playerCore, playlistStore, getPosition: () => position };
}

function listSignature(list) {
  return list.map((t) => `${t.source || 'netease'}:${t.id}`);
}

function nextExpectation(fixture) {
  const { playerCore, playlistStore } = fixture;
  const list = playlistStore.playList;
  if (!list.length) return null;
  if (playlistStore.playMode === 0 && playlistStore.playListIndex >= list.length - 1) {
    return { stop: true, targetIndex: null, targetId: null, sameIdAsCurrent: false };
  }
  const index = (playlistStore.playListIndex + 1) % list.length;
  const target = list[index];
  return {
    stop: false,
    targetIndex: index,
    targetId: target.id,
    sameIdAsCurrent: String(target.id) === String(playerCore.playMusic.id)
  };
}

test('队列夹具：移除临时项后指针 0→1 是按当前曲目 id 校正旧指针，下一首不再重复同一 id', async () => {
  const A = makeTrack('A', 'netease');
  const NX = makeTrack('X', 'netease');
  const B = makeTrack('B', 'local');
  const LX = makeTrack('X', 'local');
  const Probe = makeTrack('P', 'netease');
  const fixture = createQueueFixture([A, NX, B], LX, 0, 0);
  const { handlers, playerCore, playlistStore } = fixture;
  const beforeIds = listSignature(playlistStore.playList);

  const staleNext = nextExpectation(fixture);
  assert.equal(playlistStore.playListIndex, 0);
  assert.equal(staleNext.targetIndex, 1);
  assert.equal(staleNext.sameIdAsCurrent, true, 'stale index 0 would next replay the same song id at index 1');

  const added = await handlers.queueAddNext({ track: Probe });
  assert.equal(added.ok, true);
  assert.deepEqual(listSignature(playlistStore.playList), ['netease:A', 'netease:P', 'netease:X', 'local:B']);
  assert.equal(playlistStore.playListIndex, 0);

  const removed = await handlers.queueRemove({ index: 1 });
  assert.equal(removed.ok, true);
  assert.deepEqual(listSignature(playlistStore.playList), beforeIds);
  assert.equal(playlistStore.playListIndex, 1);

  const pointer = playlistStore.playList[playlistStore.playListIndex];
  assert.equal(pointer.id, playerCore.playMusic.id);
  assert.equal(pointer.source, 'netease');
  assert.equal(playerCore.playMusic.source, 'local');
  assert.equal(playerCore.play, false);
  assert.equal(playerCore.playMusic.id, 'X');

  const correctedNext = nextExpectation(fixture);
  assert.equal(correctedNext.targetIndex, 2);
  assert.equal(correctedNext.sameIdAsCurrent, false);
  assert.equal(correctedNext.targetId, 'B');
});

test('队列夹具：重复曲目队列移除前项/后项时对齐当前曲目位置且保持下一首预期', async () => {
  const A = makeTrack('A', 'netease');
  const X1 = makeTrack('X', 'netease');
  const B = makeTrack('B', 'netease');
  const X2 = makeTrack('X', 'netease');
  const C = makeTrack('C', 'netease');
  const fixture = createQueueFixture([A, X1, B, X2, C], X1, 1, 0);
  const { handlers, playerCore, playlistStore } = fixture;
  const beforeSong = { ...playerCore.playMusic };

  assert.deepEqual(nextExpectation(fixture), { stop: false, targetIndex: 2, targetId: 'B', sameIdAsCurrent: false });

  // Remove a following non-current item: pointer remains on the current copy; next stays B.
  const removeAfter = await handlers.queueRemove({ index: 4 });
  assert.equal(removeAfter.ok, true);
  assert.deepEqual(listSignature(playlistStore.playList), ['netease:A', 'netease:X', 'netease:B', 'netease:X']);
  assert.equal(playlistStore.playListIndex, 1);
  assert.equal(playlistStore.playList[playlistStore.playListIndex].id, 'X');
  assert.deepEqual(nextExpectation(fixture), { stop: false, targetIndex: 2, targetId: 'B', sameIdAsCurrent: false });

  // Remove a preceding item: pointer shifts with the current copy, next expectation still B.
  const removeBefore = await handlers.queueRemove({ index: 0 });
  assert.equal(removeBefore.ok, true);
  assert.deepEqual(listSignature(playlistStore.playList), ['netease:X', 'netease:B', 'netease:X']);
  assert.equal(playlistStore.playListIndex, 0);
  assert.equal(playlistStore.playList[playlistStore.playListIndex].id, 'X');
  assert.deepEqual(nextExpectation(fixture), { stop: false, targetIndex: 1, targetId: 'B', sameIdAsCurrent: false });
  assert.equal(playerCore.playMusic.id, beforeSong.id);
  assert.equal(playerCore.play, false);
});

test('队列夹具：切模式 0→1→2→0 保持播放状态、恢复原顺序并保持当前曲目指针与下一首预期', async () => {
  const A = makeTrack('A', 'netease');
  const NX = makeTrack('X', 'netease');
  const B = makeTrack('B', 'local');
  const LX = makeTrack('X', 'local');
  const fixture = createQueueFixture([A, NX, B], LX, 1, 0);
  const { handlers, playerCore, playlistStore } = fixture;
  const beforeIds = listSignature(playlistStore.playList);
  const beforeSong = { ...playerCore.playMusic };
  const beforePosition = fixture.getPosition();

  assert.equal((await handlers.act({ action: 'mode' })).data.playMode, 1);
  assert.equal(playlistStore.playListIndex, 1);
  assert.deepEqual(listSignature(playlistStore.playList), beforeIds);

  assert.equal((await handlers.act({ action: 'mode' })).data.playMode, 2);
  assert.equal(playlistStore.playMode, 2);
  assert.equal(playlistStore.playList[0].id, 'X', 'random mode places the current song id first');
  assert.equal(playlistStore.playListIndex, 0);
  assert.equal(nextExpectation(fixture).sameIdAsCurrent, false);
  assert.deepEqual(playerCore.playMusic, beforeSong);
  assert.equal(fixture.getPosition(), beforePosition);

  assert.equal((await handlers.act({ action: 'mode' })).data.playMode, 0);
  assert.equal(playlistStore.playMode, 0);
  assert.deepEqual(listSignature(playlistStore.playList), beforeIds);
  assert.equal(playlistStore.playListIndex, 1);
  assert.deepEqual(nextExpectation(fixture), { stop: false, targetIndex: 2, targetId: 'B', sameIdAsCurrent: false });
  assert.deepEqual(playerCore.playMusic, beforeSong);
  assert.equal(playerCore.play, false);
});

test('队列夹具：同源精确匹配重复曲目时切模式校正旧指针；同 id 双副本保持 Alger 原有首个匹配语义', async () => {
  // Source-exact active song at index 1, stale pointer 0: mode action syncs pointer to 1 first.
  const A = makeTrack('A', 'netease');
  const X = makeTrack('X', 'netease');
  const B = makeTrack('B', 'netease');
  const synced = createQueueFixture([A, X, B], X, 0, 0);
  synced.playerCore.playMusic = { ...X };
  assert.equal((await synced.handlers.act({ action: 'mode' })).data.playMode, 1);
  assert.equal(synced.playlistStore.playListIndex, 1);
  assert.deepEqual(nextExpectation(synced), { stop: false, targetIndex: 2, targetId: 'B', sameIdAsCurrent: false });

  // Duplicate same-id copies at indices 1 and 3: bridge remove delegates to Alger's
  // setPlayList (first id match), so compare it with calling that store method directly.
  const makeDup = () => createQueueFixture([A, makeTrack('X', 'netease'), B, makeTrack('X', 'netease'), makeTrack('C', 'netease')], makeTrack('X', 'netease'), 3, 0);
  const viaBridge = makeDup();
  const viaStore = makeDup();
  const bridgeResult = await viaBridge.handlers.queueRemove({ index: 0 });
  assert.equal(bridgeResult.ok, true);
  viaStore.playlistStore.removeFromPlayList(viaStore.playlistStore.playList[0].id);
  assert.deepEqual(listSignature(viaBridge.playlistStore.playList), listSignature(viaStore.playlistStore.playList));
  assert.equal(viaBridge.playlistStore.playListIndex, viaStore.playlistStore.playListIndex);
  assert.equal(viaBridge.playlistStore.playListIndex, 0);
  assert.equal(viaBridge.playlistStore.playList[0].id, 'X');
});
