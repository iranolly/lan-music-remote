'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { normalizeId } = require('../playlist');
const { sanitizeCoverUrl } = require('../sanitize');

function normalizeMineCover(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let resolved;
  try {
    const parsed = new URL(trimmed, 'https://music.163.com/');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    resolved = parsed.href;
  } catch {
    return '';
  }
  return sanitizeCoverUrl(resolved);
}

function normalizeMineLists(lists) {
  if (!lists || typeof lists !== 'object') return lists;
  const normalize = items => (Array.isArray(items)
    ? items.map(item => (item && typeof item === 'object' ? { ...item, cover: normalizeMineCover(item.cover) } : item))
    : items);
  return { ...lists, created: normalize(lists.created), subscribed: normalize(lists.subscribed) };
}

// Run in the official top-level document. Return only music and playback fields.
function pageOperation(operation, input) {
  if (location.origin !== 'https://music.163.com') return null;
  const bar = document.querySelector('.m-playbar');
  if (!bar) return null;
  if (!window.__lmrAutoplay) {
    const observation = window.__lmrAutoplay = { blocked: 0, attempted: 0 };
    const playMedia = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      observation.attempted++;
      const result = Reflect.apply(playMedia, this, args);
      result?.catch(error => { if (error?.name === 'NotAllowedError') observation.blocked++; });
      return result;
    };
  }
  const frame = document.querySelector('#g_iframe');
  // 播放队列面板展开后，列表行也带 data-action="play"；播放栏控件只从队列面板之外找。
  const control = action => {
    if (typeof bar.querySelectorAll === 'function') {
      const outside = [...bar.querySelectorAll(`[data-action="${action}"]`)]
        .find(el => !(el.closest && el.closest('#g_playlist')));
      if (outside) return outside;
    }
    const fallback = bar.querySelector(`[data-action="${action}"]`);
    return fallback && !(fallback.closest && fallback.closest('#g_playlist')) ? fallback : null;
  };
  const text = el => String(el?.textContent || '').trim().slice(0, 200);
  const idOf = el => el?.getAttribute('href')?.match(/\/song\?id=(\d+)/)?.[1] || '';
  const time = value => value.split(':').reduce((total, part) => total * 60 + Number(part), 0) || 0;
  // 官网歌单详情接口现在只返回当前页曲目（登录后常见 20 首），其余曲目只有 trackIds。
  // 这里按官方接口补齐全部曲目元数据，供歌单详情和整队替换共用；不读取任何账号凭据。
  async function loadFullPlaylist(rawId) {
    const key = String(rawId || '');
    const cache = globalThis.__lmrFullPlaylistCache || (globalThis.__lmrFullPlaylistCache = new Map());
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 12000) return hit.promise;
    const promise = (async () => {
      try {
        const response = await fetch('/api/v6/playlist/detail?id=' + encodeURIComponent(rawId) + '&n=1000', {
          credentials: 'same-origin', signal: AbortSignal.timeout(8000)
        });
        const result = await response.json();
        const list = result?.playlist;
        if (result?.code !== 200 || String(list?.id) !== String(rawId) || !Array.isArray(list?.trackIds) ||
            !Number.isInteger(list.trackCount) || list.trackIds.length !== list.trackCount) return null;
        const ids = list.trackIds.map(song => String(song && typeof song === 'object' ? song.id : song));
        if (ids.length > 10000 || ids.some(id => !/^[1-9]\d{0,15}$/.test(id))) return null;
        const songs = new Map();
        const pagePrivileges = new Map((result.privileges || []).map(item => [String(item.id), item]));
        for (const song of (list.tracks || [])) {
          if (!song || song.id == null) continue;
          if (!song.privilege && pagePrivileges.has(String(song.id))) song.privilege = pagePrivileges.get(String(song.id));
          songs.set(String(song.id), song);
        }
        const missing = ids.filter(id => !songs.get(id)?.name);
        const batches = [];
        for (let i = 0; i < missing.length; i += 100) batches.push(missing.slice(i, i + 100));
        if (batches.length) {
          // 大歌单缺少的曲目分多批并发补齐，避免几十批串行请求拖到十几秒。
          let nextBatch = 0;
          let failed = false;
          const worker = async () => {
            while (!failed) {
              const batchIndex = nextBatch++;
              if (batchIndex >= batches.length) return;
              const batch = batches[batchIndex];
              const detailResponse = await fetch('/api/v3/song/detail?c=' + encodeURIComponent(JSON.stringify(batch.map(id => ({ id })))), {
                credentials: 'same-origin', signal: AbortSignal.timeout(8000)
              });
              const detail = await detailResponse.json();
              if (detail?.code !== 200 || !Array.isArray(detail.songs)) { failed = true; return; }
              const privileges = new Map((detail.privileges || []).map(item => [String(item.id), item]));
              for (const song of detail.songs) {
                if (!song || song.id == null || typeof song.name !== 'string' || !song.name) continue;
                if (privileges.has(String(song.id))) song.privilege = privileges.get(String(song.id));
                songs.set(String(song.id), song);
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, batches.length) }, () => worker().catch(() => { failed = true; })));
          if (failed) return null;
        }
        if (ids.some(id => !songs.get(id)?.name)) return null;
        return { list, ids, songs };
      } catch { return null; }
    })();
    cache.set(key, { at: Date.now(), promise });
    const result = await promise;
    if (!result) cache.delete(key);
    while (cache.size > 4) cache.delete(cache.keys().next().value);
    return result;
  }
  const volumeBar = bar.querySelector('.m-vol .vbg');
  const volumeFill = volumeBar?.querySelector('.curr');
  const activeTrack = bar.querySelector('.words a[href*="/song?id="]');
  const play = control('pause') || control('play') || bar.querySelector('.btns .ply, .btns .pas');
  const mode = control('mode');
  const top = document.querySelector('.m-tophead');
  const loggedIn = top?.querySelector('[data-action="logout"], a[href*="/user/home"], .head img') ? true
    : /登录/.test(text(top)) ? false : null;
  const position = text(bar.querySelector('.time')).split('/').map(part => time(part.trim()));
  const dialogs = [...document.querySelectorAll('.z-show, .m-layer')].filter(el => el.getClientRects().length);
  const tips = [...document.querySelectorAll('.m-playbar .tip, .m-tip')].filter(el => el.getClientRects().length);
  const restricted = [...dialogs, ...tips].some(el => /版权|暂无音源|无法播放|VIP专享|会员专享|无音源/.test(text(el)));
  const autoplayBlocked = dialogs.some(el => /无法自动播放|请手动播放|请点击播放/.test(text(el)));
  const preview = dialogs.some(el => /试听/.test(text(el))) ||
    /试听/.test(text(bar.querySelector('.words')));
  const activated = Boolean(navigator.userActivation?.hasBeenActive);
  const playIntent = Boolean(play && (play.classList.contains('pas') || play.dataset.action === 'pause'));
  // A rejected programmatic play can still flip the playbar button to the pause icon.
  // Without a real user gesture that optimistic state must not be reported as playing.
  const playbackBlocked = window.__lmrAutoplay.blocked > 0 && !activated;
  const playing = playIntent && !playbackBlocked;

  if (operation === 'status') {
    const fill = volumeFill?.style.height || '';
    const volume = volumeBar?.clientHeight && fill
      ? Math.max(0, Math.min(1, parseFloat(fill) / (fill.endsWith('%') ? 100 : volumeBar.clientHeight))) : null;
    const clockPosition = position[0] || 0;
    let positionSeconds = clockPosition;
    try {
      // 进度条文字只显示整秒；能读到实际媒体时间时优先用它，歌词时间轴才能精确到秒以内。
      const mediaEls = typeof document.querySelectorAll === 'function' ? [...document.querySelectorAll('audio,video')] : [];
      if (mediaEls.length === 1) {
        const mediaTime = Number(mediaEls[0].currentTime);
        if (Number.isFinite(mediaTime) && mediaTime >= 0 && Math.abs(mediaTime - clockPosition) <= 2.5) {
          positionSeconds = mediaTime;
        }
      }
    } catch {}
    return {
      known: Boolean(play), loggedIn, id: idOf(activeTrack), title: text(activeTrack),
      artist: text(bar.querySelector('.words .by')), playing, playIntent, restricted, preview, autoplayBlocked, playbackBlocked,
      autoplayBlocks: window.__lmrAutoplay.blocked, autoplayAttempts: window.__lmrAutoplay.attempted,
      position: positionSeconds, duration: position[1] || 0,
      playMode: mode?.classList.contains('icn-loop') ? 0
        : mode?.classList.contains('icn-shuffle') ? 2
        : mode?.classList.contains('icn-one') ? 1 : null,
      volume, activated,
      focused: document.hasFocus()
    };
  }

  if (operation === 'act') {
    if (input === 'pause' && !playing || input === 'play' && playing) return true;
    const button = input === 'play' || input === 'pause' ? play : control(input);
    if (!button) return false;
    button.click();
    return true;
  }

  if (operation === 'browse') {
    if (!frame) return false;
    if (location.hash !== '#/' + input) location.hash = '#/' + input;
    return true;
  }

  if (operation === 'play-item') {
    try {
      if (frame.contentWindow.location.origin !== location.origin ||
          frame.contentWindow.location.pathname !== '/' + input.kind ||
          new URLSearchParams(frame.contentWindow.location.search).get('id') !== input.id) return false;
      if (!frame.contentDocument || frame.contentDocument.readyState !== 'complete') return false;
      const button = frame.contentDocument.querySelector(
        `[data-res-action="play"][data-res-id="${input.id}"][data-res-type="${input.kind === 'song' ? '18' : '13'}"]`
      );
      if (!button) return false;
      button.click();
      return true;
    } catch { return false; }
  }

  if (operation === 'play-button') {
    // 只定位所选目标自己的官方“播放”按钮，返回页面内坐标供 CDP 定向输入；
    // 这里不改页面状态，不点击旧当前曲或通用播放键。
    try {
      if (location.origin !== 'https://music.163.com') return { ok: false, code: 'wrong-origin' };
      if (document.visibilityState && document.visibilityState !== 'visible') return { ok: false, code: 'page-hidden' };
      const win = frame?.contentWindow;
      const doc = frame?.contentDocument;
      if (!frame || !win || !doc) return { ok: false, code: 'frame-missing' };
      if (win.location.origin !== location.origin) return { ok: false, code: 'wrong-frame-origin' };
      if (win.location.pathname !== '/' + input.kind ||
          new URLSearchParams(win.location.search).get('id') !== input.id) return { ok: false, code: 'frame-not-ready' };
      if (doc.readyState !== 'complete') return { ok: false, code: 'frame-not-ready' };
      const button = doc.querySelector(
        `[data-res-action="play"][data-res-id="${input.id}"][data-res-type="${input.kind === 'song' ? '18' : '13'}"]`
      );
      if (!button) return { ok: false, code: 'button-missing' };
      const label = String(button.getAttribute('title') || '') + ' ' + text(button);
      if (!/播放/.test(label) || /暂停/.test(label)) return { ok: false, code: 'button-not-play' };
      const rect = button.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
      if (!(rect.width > 0 && rect.height > 0 && frameRect.width > 0 && frameRect.height > 0)) {
        return { ok: false, code: 'button-offscreen' };
      }
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (!(cx > 0 && cy > 0 && cx < vw && cy < vh)) return { ok: false, code: 'button-offscreen' };
      const style = win.getComputedStyle(button);
      if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') {
        return { ok: false, code: 'button-obscured' };
      }
      const hit = doc.elementFromPoint(cx, cy);
      const hitButton = hit && hit.closest ? hit.closest('[data-res-action="play"]') : null;
      if (!(hit && (hit === button || button.contains(hit)) && (!hitButton || hitButton === button))) {
        return { ok: false, code: 'button-obscured' };
      }
      const x = frameRect.left + (frame.clientLeft || 0) + cx;
      const y = frameRect.top + (frame.clientTop || 0) + cy;
      const topVw = window.innerWidth || document.documentElement?.clientWidth || 0;
      const topVh = window.innerHeight || document.documentElement?.clientHeight || 0;
      if (!(x > 0 && y > 0 && x < topVw && y < topVh)) return { ok: false, code: 'button-offscreen' };
      const topHit = document.elementFromPoint(x, y);
      if (!(topHit === frame || (topHit && frame.contains && frame.contains(topHit)))) {
        return { ok: false, code: 'button-obscured' };
      }
      return {
        ok: true, x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100,
        buttonId: String(button.dataset.resId || ''), buttonType: String(button.dataset.resType || ''),
        buttonText: text(button), framePath: win.location.pathname,
        frameId: new URLSearchParams(win.location.search).get('id') || '',
        barActiveId: idOf(activeTrack)
      };
    } catch { return { ok: false, code: 'button-probe-failed' }; }
  }

  if (operation === 'play-button-click') {
    // 首播只点击所选目标自己的官方“播放”按钮；由 CDP 携带用户手势执行这次页面内点击，
    // 因此后台或被其他专用窗口遮挡时也能完成激活，不使用系统鼠标、不置前窗口。
    try {
      if (location.origin !== 'https://music.163.com') return { ok: false, code: 'wrong-origin' };
      const win = frame?.contentWindow;
      const doc = frame?.contentDocument;
      if (!frame || !win || !doc) return { ok: false, code: 'frame-missing' };
      if (win.location.origin !== location.origin) return { ok: false, code: 'wrong-frame-origin' };
      if (win.location.pathname !== '/' + input.kind ||
          new URLSearchParams(win.location.search).get('id') !== input.id) return { ok: false, code: 'frame-not-ready' };
      if (doc.readyState !== 'complete') return { ok: false, code: 'frame-not-ready' };
      const button = doc.querySelector(
        `[data-res-action="play"][data-res-id="${input.id}"][data-res-type="${input.kind === 'song' ? '18' : '13'}"]`
      );
      if (!button) return { ok: false, code: 'button-missing' };
      const label = String(button.getAttribute('title') || '') + ' ' + text(button);
      if (!/播放/.test(label) || /暂停/.test(label)) return { ok: false, code: 'button-not-play' };
      const rect = button.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return { ok: false, code: 'button-offscreen' };
      const style = win.getComputedStyle(button);
      if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') {
        return { ok: false, code: 'button-obscured' };
      }
      if (typeof button.click !== 'function') return { ok: false, code: 'button-not-clickable' };
      button.click();
      return {
        ok: true, clicked: 1, buttonId: String(button.dataset?.resId || input.id),
        buttonType: String(button.dataset?.resType || ''), buttonText: text(button),
        framePath: win.location.pathname, frameId: new URLSearchParams(win.location.search).get('id') || '',
        barActiveId: idOf(activeTrack), hidden: document.visibilityState !== 'visible'
      };
    } catch { return { ok: false, code: 'button-click-failed' }; }
  }

  if (operation === 'seek' || operation === 'volume') {
    if (operation === 'seek' && input?.id &&
      (idOf(activeTrack) !== input.id || preview || restricted || loggedIn === false || playing !== input.playing)) return false;
    const box = operation === 'seek' ? bar.querySelector('.m-pbar .barbg') : volumeBar;
    const rect = box?.getBoundingClientRect();
    if (!rect?.width || !rect?.height) return false;
    // These events stay inside the official document. They never target the OS.
    let x;
    let landing = true;
    if (operation === 'seek' && input?.id) {
      const duration = position[1];
      const width = box.offsetWidth;
      if (!(input.target < duration) || !width) return false;
      // 官网用 offsetWidth 和逐级 offsetLeft（含边框、内层滚动）换算点击，
      // MouseEvent 只保留整数坐标，时间栏也会截去不足一秒的部分。
      let left = 0;
      for (let el = box; el; el = el.offsetParent) {
        left += el.offsetLeft + (parseInt(getComputedStyle(el).borderLeftWidth, 10) || 0);
        if (el !== document.body && el !== document.documentElement) left -= el.scrollLeft;
      }
      const pixel = Math.ceil(input.target / duration * width);
      x = left + pixel - window.scrollX;
      // 实际时长在 [duration, duration + 1) 内。由这一次点击确定最大可读秒数。
      landing = { lastSecond: Math.ceil(pixel / width * (duration + 1)) - 1 };
    } else x = operation === 'seek' ? rect.x + rect.width * input : rect.x + rect.width / 2;
    const y = operation === 'volume' ? rect.bottom - rect.height * input : rect.y + rect.height / 2;
    for (const type of ['mousedown', 'mouseup', 'click']) {
      box.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: type === 'mousedown' ? 1 : 0
      }));
    }
    return landing;
  }

  if (operation === 'queue' || operation === 'queue-play') {
    if (!document.getElementById('g_playlist')) control('panel')?.click();
    const rows = [...document.querySelectorAll('#g_playlist li[data-action="play"][data-id]')];
    if (operation === 'queue-play') {
      const row = rows.find(candidate => candidate.dataset.id === input);
      if (!row) return false;
      row.click();
      return true;
    }
    return {
      total: rows.length, currentIndex: rows.findIndex(row => row.classList.contains('z-sel')),
      list: rows.map(row => ({
        id: row.dataset.id, name: text(row.querySelector('.col-2')), artist: text(row.querySelector('.col-4')),
        duration: time(text(row.querySelector('.col-5')))
      }))
    };
  }

  if (operation === 'mine') {
    // 个人歌单每次直接从官网账号接口读取，不依赖可能过期的页面侧栏 DOM；
    // 新建/收藏/取消收藏歌单后重新打开或回到页面即可同步。
    return (async () => {
      try {
        let uid = Number(window.GUser && window.GUser.userId) || 0;
        if (!Number.isSafeInteger(uid) || uid <= 0) {
          const accountResponse = await fetch('/api/nuser/account/get', {
            credentials: 'same-origin', signal: AbortSignal.timeout(8000)
          });
          const account = await accountResponse.json();
          uid = Number(account?.account?.id || account?.profile?.userId) || 0;
        }
        if (!Number.isSafeInteger(uid) || uid <= 0) return null;
        const raw = [];
        let offset = 0;
        let more = true;
        for (let page = 0; page < 100 && more; page++) {
          const response = await fetch('/api/user/playlist?uid=' + encodeURIComponent(String(uid)) +
            '&limit=100&offset=' + offset + '&includeVideo=true', {
            credentials: 'same-origin', signal: AbortSignal.timeout(8000)
          });
          const data = await response.json();
          if (data?.code !== 200 || !Array.isArray(data.playlist)) return null;
          raw.push(...data.playlist);
          offset += data.playlist.length;
          more = Boolean(data.more) && data.playlist.length > 0;
        }
        if (more) return null;
        const created = [];
        const subscribed = [];
        const seen = new Set();
        for (const item of raw) {
          const id = String(item && item.id || '');
          const name = typeof item?.name === 'string' ? item.name.trim() : '';
          if (!/^\d+$/.test(id) || !name || seen.has(id)) continue;
          seen.add(id);
          const cover = typeof item.coverImgUrl === 'string' ? item.coverImgUrl
            : (typeof item.picUrl === 'string' ? item.picUrl : '');
          (item.subscribed === true ? subscribed : created).push({
            id, name: name.slice(0, 200), count: Number(item.trackCount) || 0, cover, account: true
          });
        }
        return { created, subscribed };
      } catch { return null; }
    })();
  }

  if (operation === 'playlist') {
    return loadFullPlaylist(input).then(data => {
      if (!data) return null;
      const { list, ids, songs } = data;
      return { id: String(list.id), name: String(list.name || '').slice(0, 200), count: list.trackCount,
        songs: ids.map(id => {
          const song = songs.get(id);
          return {
            id, name: song.name, artist: (song.ar || song.artists || []).map(artist => artist.name).join(' / '),
            album: (song.al || song.album || {}).name || '', dur: Math.round((song.dt || song.duration || 0) / 1000)
          };
        }) };
    });
  }

  if (operation === 'queue-replace') {
    return (async () => {
      const data = await loadFullPlaylist(input);
      if (!data) return { ok: false, code: 'playlist-unavailable' };
      const queueClass = window.nm && window.nm.w && window.nm.w.sD4o;
      const queueStore = queueClass && typeof queueClass.fI8S === 'function' ? queueClass.fI8S() : null;
      const player = (window.top && window.top.player) || window.player;
      if (!queueStore || typeof queueStore.bGB6u !== 'function' || !player || typeof player.addTo !== 'function') {
        return { ok: false, code: 'queue-unavailable' };
      }
      const tracks = [];
      for (const id of data.ids) {
        const song = data.songs.get(id);
        if (!song || !song.name) return { ok: false, code: 'playlist-unavailable' };
        const album = song.al || song.album || {};
        const artists = (song.ar || song.artists || []).map(artist => ({ id: artist.id, name: artist.name }));
        const duration = Number(song.dt || song.duration || 0) || 0;
        tracks.push({
          album: { id: album.id, name: album.name || '', picUrl: album.picUrl || album.pic || '', tns: album.tns || [] },
          alias: song.alia || song.alias || [],
          artists,
          commentThreadId: 'R_SO_4_' + id,
          copyrightId: song.cp || 0,
          duration,
          id: song.id,
          mvid: song.mv || song.mvid || 0,
          name: song.name,
          position: song.no || 0,
          status: song.st || 0,
          pstatus: song.pst || 0,
          fee: song.fee || 0,
          version: song.v || 0,
          songType: song.t || 0,
          score: song.pop || 0,
          ftype: song.ftype,
          transNames: song.tns,
          privilege: song.privilege,
          title: String(song.name).replace(/"/g, '&quot;'),
          source: { title: '歌单', link: '/playlist?id=' + input + '&_hash=songlist-' + id, fid: 13, fdata: input }
        });
      }
      try { player.addTo(tracks, true, false); } catch { return { ok: false, code: 'queue-unavailable' }; }
      const queue = queueStore.bGB6u();
      const matched = Array.isArray(queue) && queue.length === tracks.length &&
        queue.every((item, index) => item && String(item.id) === String(tracks[index].id));
      return matched ? { ok: true, total: tracks.length } : { ok: false, code: 'queue-unavailable' };
    })();
  }

  if (operation === 'favorite-add') {
    const entry = document.querySelector(`.m-favgd li[data-id="${input}"]:not(.dis)`);
    if (!entry) return false;
    entry.click();
    return true;
  }

  if (operation === 'favorite-remove') {
    try {
      const content = frame.contentDocument;
      const row = content.querySelector(`.n-minelst li.z-selected[data-matcher="playlist-${input.list}"]`);
      if (!row) return false;
      const remove = content.querySelector(`[data-res-action="delete"][data-res-id="${input.song}"]`);
      if (!remove) return false;
      remove.click();
      return true;
    } catch { return false; }
  }

  if (operation === 'queue-add-next' || operation === 'queue-move') {
    const queueClass = window.nm && window.nm.w && window.nm.w.sD4o;
    const queueStore = queueClass && typeof queueClass.fI8S === 'function' ? queueClass.fI8S() : null;
    const eventBus = window.nej && window.nej.v;
    if (!queueClass || !queueStore || typeof queueStore.bGB6u !== 'function' || typeof queueStore.px8e !== 'function' ||
        typeof queueStore.bar8O !== 'function' || !queueStore.oe2w || typeof queueStore.fz6S === 'undefined' ||
        !eventBus || typeof eventBus.z2e !== 'function') {
      return { ok: false, code: 'queue-unavailable' };
    }
    const list = queueStore.bGB6u();
    if (!Array.isArray(list)) return { ok: false, code: 'queue-unavailable' };
    const persist = (index) => {
      queueStore.fz6S = index;
      if (queueStore.oe2w) queueStore.oe2w.index = index;
      queueStore.bar8O();
      const nmx = window.nm && window.nm.x;
      if (nmx && typeof nmx.GD0K === 'function') nmx.GD0K(queueStore.oe2w);
    };
    const placeNextInRandom = (nextTrack, currentTrack) => {
      if (!queueStore.oe2w || queueStore.oe2w.mode !== 5 || !Array.isArray(queueStore.AY0O) || !nextTrack) return;
      const order = queueStore.AY0O.slice();
      const existing = order.indexOf(nextTrack);
      if (existing >= 0) order.splice(existing, 1);
      const at = currentTrack ? order.indexOf(currentTrack) : -1;
      if (at >= 0) order.splice(at + 1, 0, nextTrack);
      else order.unshift(nextTrack);
      queueStore.AY0O = order;
    };
    if (operation === 'queue-move') {
      const from = Number(input && input.from);
      const to = Number(input && input.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= list.length || to >= list.length) {
        return { ok: false, code: 'queue-index-invalid' };
      }
      if (from === to) {
        return { ok: true, action: 'queue-move', from, to, noop: true, currentIndex: list.indexOf(queueStore.px8e()), total: list.length };
      }
      const current = queueStore.px8e();
      const moved = list.splice(from, 1)[0];
      list.splice(to, 0, moved);
      let currentIndex = current ? list.indexOf(current) : -1;
      if (currentIndex < 0) currentIndex = Math.max(0, Math.min(Number(queueStore.fz6S) || 0, list.length - 1));
      persist(currentIndex);
      eventBus.z2e(queueClass, 'queuechange', { cmd: 'move' });
      return { ok: true, action: 'queue-move', from, to, currentIndex, total: list.length };
    }
    const rawId = String(input && input.id || '');
    if (!/^[1-9]\d{0,15}$/.test(rawId)) return { ok: false, code: 'invalid-id' };
    const currentBefore = queueStore.px8e();
    const existingIndex = list.findIndex(item => item && String(item.id) === rawId);
    if (existingIndex >= 0 && currentBefore && String(currentBefore.id) === rawId) {
      return { ok: true, action: 'queue-add-next', already: true, currentIndex: list.indexOf(currentBefore), total: list.length };
    }
    if (existingIndex >= 0) {
      const existing = list.splice(existingIndex, 1)[0];
      const currentIndexAfter = currentBefore ? list.indexOf(currentBefore) : -1;
      const insertAt = currentIndexAfter >= 0 ? currentIndexAfter + 1 : 0;
      list.splice(insertAt, 0, existing);
      let nextCurrent = currentBefore ? list.indexOf(currentBefore) : -1;
      if (nextCurrent < 0) nextCurrent = 0;
      placeNextInRandom(existing, currentBefore);
      persist(nextCurrent);
      eventBus.z2e(queueClass, 'queuechange', { cmd: 'addto' });
      return { ok: true, action: 'queue-add-next', index: insertAt, currentIndex: nextCurrent, total: list.length, already: false };
    }
    return (async () => {
      let response;
      try {
        response = await fetch('/api/song/detail?ids=' + encodeURIComponent(JSON.stringify([rawId])), { credentials: 'same-origin' });
      } catch { return { ok: false, code: 'track-unavailable' }; }
      if (!response || !response.ok) return { ok: false, code: 'track-unavailable' };
      let data = null;
      try { data = await response.json(); } catch {}
      const raw = data && data.code === 200 && Array.isArray(data.songs)
        ? data.songs.find(song => String(song.id) === rawId) : null;
      if (!raw || typeof raw.name !== 'string' || !raw.name) return { ok: false, code: 'track-unavailable' };
      const artists = (raw.artists || raw.ar || []).map(artist => ({ id: artist.id, name: artist.name }));
      const album = raw.album || raw.al || {};
      const song = {
        id: raw.id, name: raw.name, artists,
        album: { id: album.id, name: album.name || '', picUrl: album.picUrl || album.pic || '' },
        duration: Number(raw.duration || raw.dt || 0) || 0,
        mvid: raw.mv || raw.mvid || 0
      };
      const current = queueStore.px8e();
      const duplicate = list.findIndex(item => item && String(item.id) === String(song.id));
      if (duplicate >= 0) {
        if (current && String(current.id) === String(song.id)) {
          return { ok: true, action: 'queue-add-next', already: true, currentIndex: list.indexOf(current), total: list.length };
        }
        const existing = list.splice(duplicate, 1)[0];
        const afterIndex = current ? list.indexOf(current) : -1;
        const insertAt = afterIndex >= 0 ? afterIndex + 1 : 0;
        list.splice(insertAt, 0, existing);
        let nextCurrent = current ? list.indexOf(current) : -1;
        if (nextCurrent < 0) nextCurrent = 0;
        placeNextInRandom(existing, current);
        persist(nextCurrent);
        eventBus.z2e(queueClass, 'queuechange', { cmd: 'addto' });
        return { ok: true, action: 'queue-add-next', index: insertAt, currentIndex: nextCurrent, total: list.length, already: false };
      }
      const currentIndexAfter = current ? list.indexOf(current) : -1;
      const insertAt = currentIndexAfter >= 0 ? currentIndexAfter + 1 : 0;
      list.splice(insertAt, 0, song);
      let nextCurrent = current ? list.indexOf(current) : -1;
      if (nextCurrent < 0) nextCurrent = 0;
      placeNextInRandom(song, current);
      persist(nextCurrent);
      eventBus.z2e(queueClass, 'queuechange', { cmd: 'addto' });
      return { ok: true, action: 'queue-add-next', index: insertAt, currentIndex: nextCurrent, total: list.length, already: false };
    })();
  }
  return null;
}

function fail(code, error, status = 409, state = {}) {
  return { ...state, ok: false, code, error, status };
}

function createNeteaseWeb(getSession, { pollMs = 150, verifyMs = 6000, allowFirstPlayClick = false, volumeSettleMs = 900 } = {}) {
  let likedTracks = null;
  async function page(operation, input) {
    const session = getSession();
    if (!session?.isAlive()) return null;
    return session.evaluate(
      `(${pageOperation.toString()})(${JSON.stringify(operation)}, ${JSON.stringify(input)})`,
      { awaitPromise: operation === 'playlist' || operation === 'mine' || operation === 'queue-add-next' || operation === 'queue-replace' }
    );
  }

  async function status() {
    try {
      const raw = await page('status');
      if (raw?.known) {
        const loginRequired = raw.loggedIn === false;
        const needsGesture = !loginRequired && !raw.playing && Boolean(raw.autoplayBlocked || raw.playbackBlocked);
        return {
          ...raw, running: true, web: true, client: 'netease-web', ok: !loginRequired,
          favorite: likedTracks && raw.id ? likedTracks.has(raw.id) : null,
          loginRequired, transport: !loginRequired && Boolean(raw.id),
          seekable: raw.duration > 0 && !raw.preview, firstPlayRequired: needsGesture,
          code: loginRequired ? 'login-required' : needsGesture ? 'needs-user-gesture' : null,
          error: loginRequired ? '请在电脑专用 Chrome 的网易云音乐窗口扫码登录'
            : needsGesture ? (allowFirstPlayClick ? '等待你在手机点选歌曲或按播放，电脑会自动激活首次播放' : 'Chrome 拦截了自动播放，请在电脑网易云音乐窗口点一次播放，再回手机重试') : null,
          status: raw.playing ? 'Playing' : (needsGesture ? 'Blocked' : (raw.id ? 'Paused' : 'Stopped'))
        };
      }
    } catch {}
    return fail('player-not-running', '请打开电脑上的网易云音乐专用 Chrome 窗口', 503, {
      running: Boolean(getSession()?.isAlive()), known: false, playing: false, web: true
    });
  }

  async function waitFor(read, matches, timeout = verifyMs) {
    const end = Date.now() + timeout;
    let value;
    do {
      value = await read();
      if (matches(value)) return value;
      await delay(pollMs);
    } while (Date.now() < end);
    return null;
  }

  function playbackGate(state) {
    if (!state.ok) return state;
    return state.loggedIn === true ? { ok: true }
      : fail('login-state-pending', '网易云音乐正在确认登录状态，请稍后重试', 503, state);
  }

  async function verifyPlayback(expectedId, before, blocks, changed = false, timeout = verifyMs) {
    let previous;
    const observed = await waitFor(status, state => {
      if (state.restricted || state.preview || state.loginRequired || state.autoplayBlocked || state.code === 'needs-user-gesture') return true;
      const match = state.playing && state.id && (!expectedId || state.id === expectedId) &&
        (!changed || before.id !== state.id);
      const advanced = match && previous?.id === state.id && state.position > previous.position;
      previous = match ? state : null;
      return advanced;
    }, timeout);
    if (observed?.loginRequired) return observed;
    if (observed?.restricted) return fail('playback-restricted', '网易云音乐提示当前曲目受限', 409, observed);
    if (observed?.preview) return fail('preview-only', '网易云音乐提示当前曲目仅可试听', 409, observed);
    const after = observed || await status();
    if (after.code === 'needs-user-gesture' || after.autoplayBlocked || after.playbackBlocked ||
        (!observed && (after.autoplayBlocks > before.autoplayBlocks ||
          (getSession()?.info?.().autoplayBlocks ?? 0) > (blocks ?? 0)))) {
      return fail('needs-user-gesture', 'Chrome 拦截了自动播放，请在电脑网易云音乐窗口点一次播放，再回手机重试', 409,
        { ...after, playing: false, playIntent: false, transport: false, status: 'Blocked' });
    }
    return observed ? { ...observed, verified: true, selected: true }
      : fail('playback-not-verified', '未能确认网易云原曲持续播放', 409, after || before);
  }

  const VOLUME_TOLERANCE = 0.01;

  async function adjustVolume(before, target, action = 'volume') {
    if (Number.isFinite(before.volume) && Math.abs(before.volume - target) <= VOLUME_TOLERANCE) {
      return { ...before, ok: true, verified: true, action, volume: before.volume, unchanged: true };
    }
    let coord = target;
    let previousVolume = before.volume;
    let last = before;
    const points = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!await page('volume', coord)) return fail('volume-not-verified', '网易云音乐未确认音量已改变', 409, last);
      let current = last;
      const settleEnd = Date.now() + volumeSettleMs;
      do {
        await delay(120);
        current = await status();
        if (current.volume !== null && (previousVolume === null || Math.abs(current.volume - previousVolume) > 0.0005)) break;
      } while (Date.now() < settleEnd);
      last = current;
      if (current.volume === null) return fail('volume-not-verified', '网易云音乐未确认音量已改变', 409, current);
      points.push({ c: coord, v: current.volume });
      if (Math.abs(current.volume - target) <= VOLUME_TOLERANCE) {
        return { ...current, ok: true, verified: true, action, volume: current.volume };
      }
      previousVolume = current.volume;
      let next;
      if (points.length >= 2) {
        const a = points[points.length - 2];
        const b = points[points.length - 1];
        const dc = b.c - a.c;
        const dv = b.v - a.v;
        if (Math.abs(dc) > 0.0001 && Math.abs(dv) > 0.01) next = b.c + (target - b.v) / (dv / dc);
      }
      if (!Number.isFinite(next)) next = coord + (target - current.volume);
      next = Math.max(0, Math.min(1, next));
      if (Math.abs(next - coord) < 0.004) next = Math.max(0, Math.min(1, coord + (target > current.volume ? 0.02 : -0.02)));
      coord = next;
    }
    if (Number.isFinite(last.volume) && Math.abs(last.volume - target) <= 0.02) {
      return { ...last, ok: true, verified: true, action, volume: last.volume };
    }
    return fail('volume-not-verified', '网易云音乐未确认音量已改变', 409, last);
  }

  async function setVolume(rawTarget) {
    const target = Number(rawTarget);
    if (!Number.isFinite(target) || target < 0 || target > 1) {
      return fail('invalid-volume', '音量必须在 0 到 1 之间', 400);
    }
    const before = await status();
    if (!before.known || !before.ok) return before;
    return adjustVolume(before, target, 'volume');
  }

  async function act(action) {
    const before = await status();
    const requested = action === 'toggle' ? (before.playing ? 'pause' : 'play') : action;
    if (!before.known) return before;
    if (requested === 'pause') {
      if (!before.playing) return { ...before, ok: true };
      await page('act', 'pause');
      const paused = await waitFor(status, state => state.known && !state.playing);
      return paused ? { ...paused, ok: true } : fail('pause-not-verified', '未能确认网易云音乐已暂停');
    }
    const gate = ['play', 'next', 'prev'].includes(requested) ? playbackGate(before) : before;
    if (!gate.ok) return gate;
    if (requested === 'volumeUp' || requested === 'volumeDown') {
      const baseVolume = Number.isFinite(before.volume) ? before.volume : 1;
      const volume = Math.max(0, Math.min(1, baseVolume + (requested === 'volumeUp' ? 0.1 : -0.1)));
      return adjustVolume(before, volume, requested);
    }
    if (requested === 'mode') {
      await page('act', 'mode');
      const changed = await waitFor(status, state => state.playMode !== null && state.playMode !== before.playMode, 1500);
      return changed || fail('mode-not-changed', '网易云音乐未确认播放模式已改变');
    }
    if (requested === 'favorite') return browse(() => favorite(before));
    if (!['play', 'next', 'prev'].includes(requested)) return fail('unsupported', '网易云网页未提供可确认的此项操作', 501);
    if (requested === 'play' && allowFirstPlayClick && before.id &&
        (before.code === 'needs-user-gesture' || before.activated !== true) &&
        !before.restricted && !before.preview) {
      // 重启后新文档尚未获得用户激活，官网可能停在首播提示或普通暂停；手机按播放时
      // 走与点选该当前曲相同的受控首播路径，不靠不带手势的播放栏按钮点击硬试。
      return playItem('song', before.id);
    }
    const blocks = getSession()?.info().autoplayBlocks;
    if (!await page('act', requested)) return fail('control-unavailable', '网易云音乐播放控件不可用');
    // 上一首/下一首在未激活的新文档里可能只换曲不出声；缩短等待后交给受控首播恢复。
    const verifyTimeout = (requested === 'next' || requested === 'prev') && before.activated !== true
      ? Math.min(verifyMs, 1200) : verifyMs;
    const verified = await verifyPlayback(requested === 'play' ? before.id : '', before, blocks, requested !== 'play', verifyTimeout);
    return recoverFirstPlay(verified);
  }

  // 伴唱采集重启声音输出时使用：只对当前暂停曲目点一次官网播放栏的“播放”并确认进度续走。
  // 不走首播/未激活时的 playItem 回退（那会把当前曲从头重新播放）。
  async function resumeInPlace() {
    const before = await status();
    if (!before.known) return before;
    if (!before.ok) return before;
    if (before.playing) return { ...before, ok: true, already: true };
    if (before.restricted) return fail('playback-restricted', '网易云音乐提示当前曲目受限', 409, before);
    if (before.preview) return fail('preview-only', '网易云音乐提示当前曲目仅可试听', 409, before);
    const session = getSession();
    const blocks = session?.info?.().autoplayBlocks;
    const clickPlay = () => {
      const expression = `(${pageOperation.toString()})(${JSON.stringify('act')}, ${JSON.stringify('play')})`;
      if (before.activated === true || !session || typeof session.activateOfficialPrompt !== 'function') {
        return page('act', 'play');
      }
      // 未获得用户激活的页面直接点播放栏控件可能被 Chrome 拦截，用一次带用户手势的页面内点击原地续播。
      return session.activateOfficialPrompt(expression, { awaitPromise: false, timeout: 5000 });
    };
    let clicked;
    try {
      clicked = await clickPlay();
    } catch (error) {
      const code = error && error.code;
      if (code === 'page-closed' || code === 'browser-disconnected') {
        return fail('player-not-running', '电脑上的网易云专用窗口已断开，请重开窗口后重试', 503, before);
      }
      return fail('control-unavailable', '网易云音乐播放控件不可用', 409, before);
    }
    if (clicked === false || clicked === null) return fail('control-unavailable', '网易云音乐播放控件不可用', 409, before);
    return verifyPlayback(before.id || '', before, blocks, false, verifyMs);
  }

  async function confirmProgress(current) {
    const first = Number(current.position) || 0;
    const advanced = await waitFor(status, state =>
      state.ok && state.playing && (!current.id || state.id === current.id) && state.position > first,
      Math.min(verifyMs, 1500));
    return advanced ? { ...advanced, verified: true, selected: true } : null;
  }

  async function recoverFirstPlay(verified) {
    if (!allowFirstPlayClick || !verified || verified.ok) return verified;
    if (verified.code !== 'needs-user-gesture' && verified.code !== 'playback-not-verified') return verified;
    if (verified.loginRequired) return verified;
    if (!verified.id) {
      return verified.code === 'needs-user-gesture'
        ? fail('needs-user-gesture', '未能确认当前曲目，无法自动激活首播；请重试或确认电脑网易云音乐窗口', 409, verified)
        : verified;
    }
    const current = await status();
    if (!current?.ok) {
      if (current?.loginRequired) return fail('login-required', current.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, current);
      return fail('player-not-running', (current && current.error) || '电脑上的网易云专用窗口已断开，请重开窗口后重试', 503, current || verified);
    }
    if (current.loginRequired) return fail('login-required', current.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, current);
    if (current.restricted) return fail('playback-restricted', '网易云音乐提示当前曲目受限', 409, current);
    if (current.preview) return fail('preview-only', '网易云音乐提示当前曲目仅可试听', 409, current);
    if (current.playing) {
      const confirmed = await confirmProgress(current);
      if (confirmed) return confirmed;
      return fail('playback-not-verified', '官网显示正在播放但未能确认进度，请稍后重试', 409, current);
    }
    if (current.id !== verified.id) {
      return fail('track-changed', '电脑网易云曲目已经变化，未执行首播激活，请重试', 409, current);
    }
    if (current.activated === true) {
      return fail('playback-not-verified', '官网已获得用户激活但仍未开始播放，请在手机重试或确认电脑窗口', 409, current);
    }
    // 队列点播、上一首/下一首和播放栏按钮不走目标曲详情页的受控首播路径：
    // 未激活的新文档里可能被 Chrome 拦截或只换曲不出声。手机发起的切换同样
    // 只对该目标曲自己的官方“播放”按钮做一次受控点击，不让用户回电脑点或反复重试。
    return playItem('song', current.id);
  }

  function firstPlayClickReason(code) {
    switch (code) {
      case 'frame-missing': return '没有找到官网歌曲页';
      case 'frame-not-ready': return '官网歌曲页还没就绪';
      case 'wrong-origin':
      case 'wrong-frame-origin': return '官网页面地址异常';
      case 'button-missing': return '官网没有找到这首歌的播放按钮';
      case 'button-not-play': return '官网播放按钮当前显示为暂停状态';
      case 'button-obscured': return '官网播放按钮当前被遮挡';
      case 'button-offscreen': return '官网播放按钮当前不在可见区域';
      default: return '官网播放按钮未能点击';
    }
  }

  async function clickFirstPlay(kind, id, before, blocks, blocked) {
    if (!allowFirstPlayClick || !blocked || blocked.code !== 'needs-user-gesture' || blocked.loginRequired) {
      return blocked;
    }
    if (blocked.activated === true) {
      return fail('playback-not-verified', '官网已获得用户激活但仍未开始播放，请在手机重试或确认电脑窗口', 409, blocked);
    }
    const session = getSession();
    if (!session || !session.isAlive()) {
      return fail('player-not-running', '电脑上的网易云专用窗口已断开，请重开窗口后重试', 503, blocked);
    }
    if (typeof session.activateOfficialPrompt !== 'function') {
      return fail('needs-user-gesture', '当前浏览器会话不支持自动首播点击，请在电脑网易云音乐窗口点一次播放', 409, blocked);
    }
    const current = await status();
    if (!current.ok) return current.loginRequired ? fail('login-required', current.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, current) : current;
    if (current.loginRequired) return fail('login-required', current.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, current);
    if (current.restricted) return fail('playback-restricted', '网易云音乐提示当前曲目受限', 409, current);
    if (current.preview) return fail('preview-only', '网易云音乐提示当前曲目仅可试听', 409, current);
    if (current.playing) {
      const confirmed = await confirmProgress(current);
      if (confirmed) return { ...confirmed, officialPlayClick: true, clickCount: 1 };
      return fail('playback-not-verified', '官网显示正在播放但未能确认进度，请稍后重试', 409, current);
    }
    if (current.activated === true) {
      return fail('playback-not-verified', '官网已获得用户激活但仍未开始播放，请在手机重试或确认电脑窗口', 409, { ...current, ...blocked });
    }
    let targetState = current;
    if (kind === 'song' && current.id !== id) {
      const settled = await waitFor(status, state =>
        !state.ok || state.id === id || state.playing || state.activated === true,
      Math.min(verifyMs, 1200));
      if (settled && settled.ok && settled.playing) {
        const confirmed = await confirmProgress(settled);
        if (confirmed) return { ...confirmed, officialPlayClick: true, clickCount: 1 };
      }
      if (!settled || !settled.ok || (settled.id !== id && !settled.playing && settled.activated !== true)) {
        return fail('needs-user-gesture', '电脑网易云还没切到所选歌曲，未执行首播点击；请确认电脑窗口页面后重试', 409, {
          ...(settled && settled.ok ? settled : current), playing: false, playIntent: false, transport: false, status: 'Blocked',
          officialPlayClick: false, clickCount: 0
        });
      }
      targetState = settled;
    }
    if (targetState.activated === true && !targetState.playing) {
      return fail('playback-not-verified', '官网已获得用户激活但仍未开始播放，请在手机重试或确认电脑窗口', 409, targetState);
    }
    const clickMeta = { officialPlayClick: true, clickCount: 1 };
    let clicked = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        clicked = await session.activateOfficialPrompt(
          `(${pageOperation.toString()})(${JSON.stringify('play-button-click')}, ${JSON.stringify({ kind, id })})`,
          { awaitPromise: false, timeout: 5000 }
        );
      } catch (error) {
        const code = error && error.code;
        if (code === 'input-click-disabled') {
          return fail('needs-user-gesture', '当前浏览器会话不允许执行首播点击，请在电脑网易云音乐窗口点一次播放', 409, {
            ...targetState, ...clickMeta, officialPlayClick: false, clickCount: 0
          });
        }
        if (code === 'browser-disconnected' || code === 'page-closed') {
          return fail('browser-disconnected', '电脑上的网易云专用窗口已断开，请重开窗口后重试', 503, {
            ...targetState, ...clickMeta, officialPlayClick: false, clickCount: 0
          });
        }
        return fail('needs-user-gesture', '自动点击官网播放按钮超时或失败，请在电脑网易云音乐窗口点一次播放', 409, {
          ...targetState, playing: false, playIntent: false, transport: false, status: 'Blocked',
          ...clickMeta, officialPlayClick: false, clickCount: 0
        });
      }
      // 只有真正点下去（ok:true && clicked:1）才算一次点击；官网按钮尚未就绪等
      // 未点击结果允许短暂等待后重试一次，不会造成重复点击。
      if (clicked && clicked.ok === true && clicked.clicked === 1) break;
      if (attempt === 0) await delay(250);
    }
    if (!clicked || clicked.ok !== true || clicked.clicked !== 1) {
      const reason = !clicked ? '官网页面未响应' : firstPlayClickReason(clicked.code);
      return fail('needs-user-gesture', `未能自动点击官网播放按钮（${reason}），未开始播放；请确认电脑网易云音乐窗口后重试`, 409, {
        ...targetState, playing: false, playIntent: false, transport: false, status: 'Blocked',
        ...clickMeta, officialPlayClick: false, clickCount: 0
      });
    }
    const expectedId = kind === 'song' ? id : '';
    const deadline = Date.now() + verifyMs;
    let previous = null;
    let last = current;
    while (Date.now() < deadline) {
      await delay(150);
      const state = await status();
      last = state;
      if (!state || !state.ok) {
        if (state && state.loginRequired) {
          return fail('login-required', state.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, { ...state, ...clickMeta });
        }
        return fail('player-not-running', (state && state.error) || '电脑上的网易云专用窗口已断开，请重开窗口后重试', 503, { ...(state || {}), ...clickMeta });
      }
      if (state.loginRequired) {
        return fail('login-required', state.error || '请在电脑专用 Chrome 的网易云音乐窗口扫码登录', 409, { ...state, ...clickMeta });
      }
      if (state.restricted) return fail('playback-restricted', '网易云音乐提示当前曲目受限', 409, { ...state, ...clickMeta });
      if (state.preview) return fail('preview-only', '网易云音乐提示当前曲目仅可试听', 409, { ...state, ...clickMeta });
      if (expectedId && state.id && state.id !== expectedId) {
        try { await page('act', 'pause'); } catch {}
        return fail('first-play-track-mismatch', '官网自动播放了与所选目标不一致的曲目，已立即停止', 409, {
          ...state, playing: false, playIntent: false, transport: false, ...clickMeta
        });
      }
      const match = state.playing && state.id && (!expectedId || state.id === expectedId);
      if (match) {
        if (previous && previous.id === state.id && state.position > previous.position) {
          return { ...state, verified: true, selected: true, ...clickMeta };
        }
        previous = state;
      } else {
        previous = null;
      }
    }
    if (last && (last.code === 'needs-user-gesture' || last.autoplayBlocked || last.playbackBlocked)) {
      return fail('needs-user-gesture', '自动点击官网播放按钮后仍未开始播放，请在电脑网易云音乐窗口点一次播放', 409, {
        ...last, playing: false, playIntent: false, transport: false, status: 'Blocked', ...clickMeta
      });
    }
    return fail('playback-not-verified', '自动点击官网播放按钮后未能确认原曲持续播放', 409, {
      ...(last || before), playing: false, transport: false, ...clickMeta
    });
  }

  async function playItem(kind, rawId) {
    const id = normalizeId(rawId);
    if (!id) return fail('invalid-id', '网易云音乐编号不正确', 400);
    const before = await status();
    const gate = playbackGate(before);
    if (!gate.ok) return gate;
    if (!await page('browse', `${kind}?id=${id}`)) return fail('page-not-ready', '网易云音乐内容页不可用');
    const blocks = getSession()?.info().autoplayBlocks;
    const attemptsBefore = before.autoplayAttempts ?? 0;
    const blockedBefore = before.code === 'needs-user-gesture' || before.autoplayBlocked === true;
    let clicked = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const ready = await waitFor(async () => Boolean(await page('play-item', { kind, id })), Boolean, attempt === 0 ? 7000 : 1200);
      if (!ready) { await delay(350); continue; }
      clicked = true;
      await delay(220);
      // The detail page can render its play button before its click handler is ready.
      // Treat a click as effective only once the playbar/observer shows a NEW reaction;
      // a page that was already blocked before this click must not look like a reaction.
      const reacted = await waitFor(status, state =>
        state.playing ||
        (state.id === id && before.id !== id) ||
        (state.autoplayAttempts ?? 0) > attemptsBefore ||
        (!blockedBefore && (state.code === 'needs-user-gesture' || state.autoplayBlocked)), 1000);
      if (reacted) break;
      await delay(300);
    }
    if (!clicked) return fail('playback-restricted', '网易云官网未提供该内容的播放入口');
    const verified = await verifyPlayback(kind === 'song' ? id : '', before, blocks);
    return clickFirstPlay(kind, id, before, blocks, verified);
  }

  async function queue() {
    const state = await status();
    if (!state.ok) return state;
    const result = await page('queue');
    return result ? { ok: true, ...result } : fail('queue-unavailable', '网易云播放队列不可用');
  }

  async function replaceQueue(rawId) {
    const id = normalizeId(rawId);
    if (!id) return fail('invalid-id', '网易云歌单编号不正确', 400);
    const state = await status();
    if (!state.ok) return state;
    const result = await page('queue-replace', id);
    if (!result || result.ok !== true) {
      const code = (result && result.code) || 'queue-unavailable';
      const error = code === 'playlist-unavailable' ? '无法从网易云官网确认完整歌单'
        : code === 'queue-unavailable' ? '网易云播放队列不可用，请确认电脑网易云音乐窗口已登录'
        : '未能把整张歌单放进网易云播放队列';
      return fail(code, error, 409, state);
    }
    return { ...state, ok: true, queueReplaced: true, total: Number(result.total) };
  }

  async function queuePlay(index) {
    const before = await status();
    const gate = playbackGate(before);
    if (!gate.ok) return gate;
    const result = await queue();
    const track = result.list?.[index];
    if (!track) return fail('queue-index-invalid', '队列位置不正确，请刷新后重试', 400);
    const blocks = getSession()?.info().autoplayBlocks;
    if (!await page('queue-play', track.id)) return fail('queue-unavailable', '网易云队列已经改变，请刷新后重试');
    return recoverFirstPlay(await verifyPlayback(track.id, before, blocks));
  }

  function queueMutationError(result, fallback) {
    const code = (result && result.code) || 'queue-unavailable';
    const messages = {
      'invalid-id': '歌曲编号不正确',
      'track-unavailable': '网易云官网无法确认这首歌，暂时不能添加',
      'queue-index-invalid': '队列位置不正确，请刷新后重试',
      'queue-unavailable': '网易云播放队列尚未就绪，请稍后重试'
    };
    const statusCode = code === 'invalid-id' || code === 'queue-index-invalid' ? 400 : (code === 'track-unavailable' ? 404 : 409);
    return fail(code, messages[code] || fallback, statusCode);
  }

  async function queueAddNext(rawId) {
    const id = normalizeId(rawId);
    if (!id) return fail('invalid-id', '歌曲编号不正确', 400);
    const state = await status();
    if (!state.ok) return state;
    const result = await page('queue-add-next', { id });
    if (!result || result.ok !== true) return queueMutationError(result, '未能添加到下一首');
    return {
      ...state, ok: true, action: 'queue-add-next', already: Boolean(result.already),
      index: Number(result.index), currentIndex: Number(result.currentIndex), total: Number(result.total)
    };
  }

  async function queueMove(from, to) {
    const f = Number(from);
    const t = Number(to);
    if (!Number.isInteger(f) || !Number.isInteger(t) || f < 0 || t < 0) {
      return fail('queue-index-invalid', '队列位置不正确，请刷新后重试', 400);
    }
    const state = await status();
    if (!state.ok) return state;
    const result = await page('queue-move', { from: f, to: t });
    if (!result || result.ok !== true) return queueMutationError(result, '调整播放顺序失败');
    return {
      ...state, ok: true, action: 'queue-move', from: f, to: t,
      currentIndex: Number(result.currentIndex), total: Number(result.total)
    };
  }

  async function seek(platform, position, expectedId) {
    const readStarted = Date.now();
    const before = await status();
    if (!before.ok) return before;
    if (expectedId && before.id !== expectedId) return fail('track-changed', '播放的歌曲已变，请刷新后再试');
    if (!before.seekable) return fail('seek-unavailable', before.preview ? '试听片段无法拖动' : '当前歌曲无法拖动进度');
    const target = expectedId ? Math.ceil(position) : Math.max(0, Math.min(before.duration, position));
    if (expectedId && before.position === target) return { ...before, alreadyAtTarget: true };
    const sentAt = Date.now();
    const landing = await page('seek', expectedId ? { target, id: expectedId, playing: before.playing } : target / before.duration);
    if (!landing) {
      return fail('seek-unavailable', '网易云当前进度无法跳转，请刷新后再试');
    }
    const changed = await waitFor(status, state => {
      if (!state.ok || state.id !== before.id) return false;
      if (!expectedId) return Math.abs(state.position - target) <= 2;
      if (state.playing !== before.playing || state.position < target) return false;
      const now = Date.now();
      const played = before.playing ? Math.ceil((now - sentAt) / 1000) : 0;
      if (state.position > (landing.lastSecond ?? target) + played) return false;
      // 仅靠整秒读数无法区分紧邻位置的自然推进，要求看到超出自然播放范围的变化。
      const natural = before.playing ? Math.ceil((now - readStarted) / 1000) : 0;
      return state.position < before.position || state.position > before.position + natural;
    }, 1500);
    return changed || fail('seek-not-verified', '网易云音乐未确认进度已跳转');
  }

  async function mine() {
    const state = await waitFor(status, result => !result.running || result.loggedIn !== null);
    if (!state) return fail('login-state-pending', '网易云音乐正在确认登录状态，请稍后重试', 503);
    if (!state.ok) return state;
    const lists = await page('mine');
    return lists ? { ok: true, ...normalizeMineLists(lists) } : fail('account-playlists-unavailable', '网易云官网没有返回个人歌单，请确认登录状态');
  }

  async function playlist(rawId) {
    const id = normalizeId(rawId);
    if (!id) return fail('invalid-id', '网易云歌单编号不正确', 400);
    const state = await status();
    if (!state.ok) return state;
    const detail = await page('playlist', id);
    return detail && detail.songs.every(song => song.name)
      ? { ok: true, playlist: detail } : fail('playlist-unavailable', '无法从网易云官网确认完整歌单');
  }

  async function favorite(before) {
    if (!before.id) return fail('no-track', '请先选择网易云歌曲');
    const lists = await mine();
    const liked = lists.created?.find(item => item.name === '我喜欢的音乐');
    if (!liked) return fail('favorite-unavailable', '网易云官网未返回「我喜欢的音乐」歌单');
    const current = await page('playlist', liked.id);
    if (!current) return fail('favorite-unavailable', '无法读取网易云喜欢状态');
    const wasLiked = current.songs.some(song => song.id === before.id);
    likedTracks = new Set(current.songs.map(song => song.id));
    if ((await status()).id !== before.id) return fail('track-mismatch', '当前曲目已经改变，请重试');
    if (wasLiked) {
      await page('browse', `my/m/music/playlist?id=${liked.id}`);
      if (!await waitFor(() => page('favorite-remove', { list: liked.id, song: before.id }), Boolean)) {
        return fail('favorite-unavailable', '网易云官网没有提供当前歌曲的取消喜欢控件');
      }
    } else if (!await page('act', 'like') || !await waitFor(() => page('favorite-add', liked.id), Boolean)) {
      return fail('favorite-unavailable', '网易云官网没有提供当前歌曲的喜欢控件');
    }
    const changed = await waitFor(() => page('playlist', liked.id), result =>
      result && result.songs.some(song => song.id === before.id) !== wasLiked, 2500);
    if (!changed) return fail('favorite-not-verified', '网易云官网未确认喜欢状态已改变');
    likedTracks = new Set(changed.songs.map(song => song.id));
    return { ...await status(), isFavorite: !wasLiked };
  }

  let browsing = Promise.resolve();
  function browse(fn) {
    const result = browsing.then(fn, fn);
    browsing = result.catch(() => {});
    return result;
  }

  return {
    status, act, resumeInPlace, setVolume, seek, queue, queuePlay, queueAddNext, queueMove, playbackGate,
    replaceQueue: id => browse(() => replaceQueue(id)),
    playItem: (kind, id, options) => browse(() => playItem(kind, id, options)),
    mine: () => browse(mine),
    playlist: id => browse(() => playlist(id))
  };
}

module.exports = { createNeteaseWeb, pageOperation };
