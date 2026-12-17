'use strict';
// 其它系统：服务、配对、公开歌单可用；本机播放器控制明确不可用，不冒充官方客户端。
module.exports = function createUnsupported({ id }) {
  const label = id === 'linux' ? 'Linux' : id;
  function status() {
    return {
      ok: false,
      running: false,
      known: false,
      bridged: false,
      title: '',
      artist: '',
      playing: false,
      transport: false,
      sm: false,
      error: '当前系统没有实现播放器控制'
    };
  }
  async function act() {
    return { ok: false, status: 501, code: 'unsupported', error: '当前系统没有实现播放器控制' };
  }
  async function playPlaylist() {
    return { ok: false, status: 501, code: 501, error: '当前系统没有实现整单播放' };
  }
  async function caps() {
    return {
      os: id,
      osLabel: label,
      alger: {
        connected: false,
        bridged: false,
        windowReady: false,
        loggedIn: false,
        transport: false,
        status: false,
        timeline: false,
        seek: false,
        mode: false,
        queue: false,
        accountPlaylists: false,
        playlistPlay: false,
        importPlaylist: false
      },
      qq: {
        transport: false,
        status: false,
        timeline: false,
        seek: false,
        queue: false,
        accountPlaylists: false,
        publicSearch: true,
        publicLink: true,
        playlistPlay: false,
        playlistOpen: false,
        mode: false,
        playViaAlger: false,
        importToNetease: false
      },
      ne: {
        bridged: false,
        transport: false,
        status: false,
        timeline: false,
        seek: false,
        queue: false,
        accountPlaylists: false,
        playlistPlay: false,
        playlistOpen: false,
        mode: false,
        importPlaylist: false
      },
      notes: { platform: '当前系统没有实现本机播放器控制；公开歌单仍可浏览。' }
    };
  }
  return { id, label, qqStatus: status, qqAct: act, neStatus: status, neAct: act, playPlaylist, caps };
};
