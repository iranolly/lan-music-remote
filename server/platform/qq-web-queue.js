'use strict';
// QQ 官网播放器（y.qq.com/n/ryqq_v2/player）使用的队列数据整理。
// 输入只来自公开歌单接口返回的歌曲字段；整理后的队列仅用于官网页面自身的队列切换，
// 不读取任何登录凭据，也不生成媒体地址。字段映射对齐官网公开播放器前端行为，
// 受限/付费/无权限歌曲仍由官网与媒体服务端判断，不在这里绕过。

const MID_RE = /^[0-9A-Za-z]{14}$/;
const ACTION_FIELDS = [
  'play_lq', 'play_hq', 'play_sq', 'down_lq', 'down_hq', 'down_sq', 'soso', 'fav',
  'share', 'bgm', 'ring', 'sing', 'radio', 'try', 'give', 'poster', 'play_5_1',
  'down_5_1', 'bullet', 'cache_lq', 'cache_hq', 'cache_sq', 'cache_dts', 'track_pay'
];

function makePlayTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function normalizePay(rawPay) {
  const p = rawPay && typeof rawPay === 'object' ? rawPay : {};
  return {
    payalbum: p.payalbum || p.price_album || 0,
    payalbumprice: p.payalbumprice || p.price_album || 0,
    paydownload: p.paydownload || p.pay_down || 0,
    payinfo: p.payinfo || 0,
    payplay: p.payplay || p.pay_play || 0,
    paytrackmouth: p.paytrackmouth || p.pay_month || 0,
    paytrackprice: p.paytrackprice || p.price_track || 0,
    timefree: p.timefree || p.time_free || 0
  };
}

function normalizeAction(rawAction, raw, type) {
  const action = rawAction && typeof rawAction === 'object' ? { ...rawAction } : {};
  let sw = raw.action ? (raw.action.switch || raw.action.switches) : raw.switch;
  if (Number(type) !== 1 || (typeof sw !== 'undefined' && Number(sw) !== 0)) {
    // 与官网前端一致：仅特定类型/缺省时回退为 403。
  } else {
    sw = 403;
  }
  if (!sw) sw = 403;
  const bits = String(sw.toString(2)).split('');
  bits.pop();
  bits.reverse();
  for (let i = 0; i < ACTION_FIELDS.length; i++) {
    action[ACTION_FIELDS[i]] = parseInt(bits[i], 10) || 0;
  }
  action.play = 0;
  if (action.play_lq || action.play_hq || action.play_sq || action.play_5_1) action.play = 1;
  return action;
}

function normalizeSong(rawInput) {
  if (!rawInput || typeof rawInput !== 'object') return null;
  const c = rawInput.songInfo && typeof rawInput.songInfo === 'object' ? rawInput.songInfo : rawInput;
  const mid = String(c.mid || c.songmid || '').trim();
  if (!MID_RE.test(mid)) return null;
  const type = c.type !== undefined && c.type !== null
    ? c.type
    : (c.songtype !== undefined && c.songtype !== null ? c.songtype : 0);
  const rawAlbum = c.album && typeof c.album === 'object' ? c.album : {};
  const album = {
    ...rawAlbum,
    id: rawAlbum.id !== undefined ? rawAlbum.id : c.albumid,
    mid: rawAlbum.mid || rawAlbum.pmid || c.albummid || '',
    name: rawAlbum.name || rawAlbum.title || c.albumname || '',
    title: rawAlbum.title || rawAlbum.name || c.albumname || ''
  };
  if (c.albumdesc && !album.subtitle) album.subtitle = c.albumdesc;
  const singers = Array.isArray(c.singer) ? c.singer.map((s) => {
    const x = s && typeof s === 'object' ? { ...s } : {};
    if (!x.name && x.title) x.name = x.title;
    return x;
  }) : [];
  const pay = normalizePay(c.pay);
  const action = normalizeAction(c.action, c, type);
  const file = c.file && typeof c.file === 'object' ? { ...c.file } : undefined;
  const name = c.name || c.title || c.songname || '';
  const title = c.title || c.songname || name;
  const interval = Number(c.interval) || 0;
  const song = {
    album,
    id: c.songid || c.id,
    isonly: c.isonly,
    mid,
    mv: c.mv,
    name,
    ov: c.ov,
    pay,
    sa: c.sa,
    singer: singers,
    subtitle: c.subtitle,
    title,
    title_hilight: c.title_hilight,
    type,
    volume: c.volume,
    vid: c.vid || (c.mv && c.mv.vid),
    interval,
    playTime: makePlayTime(interval),
    alertid: c.alertid || (c.action && c.action.alert) || 0,
    file,
    disabled: false,
    action
  };
  if (c.tryPlay) song.tryPlay = true;
  if (c.ctx) song.ctx = c.ctx;
  if (Array.isArray(c.vs)) song.vs = c.vs.slice();
  if (action.icons) {
    const iconBits = String(action.icons).split('');
    iconBits.reverse();
    song.copyright = parseInt(iconBits[0], 10);
    song.isVip = Boolean(parseInt(iconBits[18], 10));
  }
  if (action.try && file && Number(file.size_try) > 0) song.tryPlay = true;
  if (!action.play && !pay.payplay && !pay.paydownload) {
    if (song.tryPlay) song.tryIcon = true;
    else song.disabled = true;
  }
  return song;
}

function rawSongMid(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const c = raw.songInfo && typeof raw.songInfo === 'object' ? raw.songInfo : raw;
  const mid = String(c.mid || c.songmid || '').trim();
  return MID_RE.test(mid) ? mid : '';
}

function buildQQPlayerQueue(rawSongs, targetMid, options = {}) {
  const wanted = String(targetMid || '').trim();
  if (!MID_RE.test(wanted)) return null;
  const all = Array.isArray(rawSongs) ? rawSongs : [];
  // 默认把整张歌单都写进官网队列；调用方仍可显式传 maxSongs 截取目标曲附近的窗口。
  const maxSongs = Number.isFinite(Number(options.maxSongs))
    ? Math.max(1, Math.trunc(Number(options.maxSongs)))
    : all.length;
  const targetRawIndex = all.findIndex((raw) => rawSongMid(raw) === wanted);
  if (targetRawIndex < 0) return null;
  let list = all;
  let offset = 0;
  if (all.length > maxSongs) {
    const half = Math.floor(maxSongs / 2);
    let start = Math.max(0, targetRawIndex - half);
    start = Math.min(start, all.length - maxSongs);
    list = all.slice(start, start + maxSongs);
    offset = start;
  }
  const queue = [];
  for (const raw of list) {
    const song = normalizeSong(raw);
    if (song) queue.push(song);
  }
  const targetIndex = queue.findIndex((song) => song.mid === wanted);
  if (targetIndex < 0) return null;
  return { queue, index: targetIndex, offset, total: all.length };
}

module.exports = {
  MID_RE,
  normalizeSong,
  buildQQPlayerQueue,
  makePlayTime
};
