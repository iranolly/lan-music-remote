'use strict';
// Windows 播放器控制：QQ 音乐走系统媒体会话（SMTC），网易云优先 SMTC、否则只读窗口/音频。
// 本文件不包含鼠标点击、键盘注入、焦点切换或界面按钮调用。
const path = require('path');

module.exports = function createWin32({ root, serial, run }) {
  const DRIVER = path.join(root, 'pc-driver', 'mc.exe');
  const SMTC = path.join(root, 'pc-driver', 'smtc.ps1');
  const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const NE_PROC = 'cloudmusic';
  // SMTC session IDs are exact; do not use wildcards that could match a browser/other app.
  const SMTC_IDS = Object.freeze({ qq: 'Tencent.QQMusic', ne: 'cloudmusic.exe' });

  function mc(args, timeout = 60000) {
    return serial(() => run(DRIVER, args, timeout));
  }
  function ps(script, args = [], timeout = 20000) {
    return serial(() => run(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], timeout));
  }
  async function mcJson(args, timeout) {
    const r = await mc(args, timeout);
    const line = r.stdout.split(/\r?\n/).find(l => l.trim().startsWith('{') || l.trim().startsWith('['));
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }

  async function smtcStatus(filter) {
    const r = await ps(SMTC, ['status', filter], 20000);
    const line = (r.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
    try {
      const o = JSON.parse(line);
      return {
        ok: !!o.ok, title: o.title || '', artist: o.artist || '', status: o.status || 'Unknown',
        playing: o.status === 'Playing', position: Number(o.position || 0),
        duration: Number(o.duration || 0), seekable: !!o.seekable,
        transport: !!o.ok, sm: !!o.ok
      };
    } catch {
      return { ok: false, title: '', artist: '', status: 'Unknown', playing: false, position: 0, duration: 0, seekable: false, transport: false, sm: false, error: 'smtc' };
    }
  }
  async function smtcAct(filter, action) {
    const map = { toggle: 'toggle', play: 'play', pause: 'pause', next: 'next', prev: 'prev' };
    if (action === 'mode') return { ok: false, error: '客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已禁用）' };
    const a = map[action];
    if (!a) return { ok: false, error: 'unsupported' };
    const r = await ps(SMTC, [a, filter], 20000);
    const line = (r.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
    try {
      const o = JSON.parse(line);
      // smtc.ps1 reports ok=true even when the action itself failed; do not surface a false success.
      if (o && o.ok && o.actionOk === false) return { ...o, ok: false, error: o.error || 'SMTC action failed' };
      return o;
    } catch { return { ok: false, error: 'smtc' }; }
  }

  async function qqStatus() { return smtcStatus(SMTC_IDS.qq); }
  async function qqAct(action) {
    if (action === 'mode') return { ok: false, error: 'QQ 音乐客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已按无点击要求禁用）' };
    return smtcAct(SMTC_IDS.qq, action);
  }

  async function neWindow() {
    const list = await mcJson(['windows', '--all'], 20000);
    if (!Array.isArray(list)) return null;
    const wins = list.filter(w => w.proc === NE_PROC && w.rect[2] > 300 && w.rect[3] > 200);
    if (!wins.length) return null;
    wins.sort((a, b) => (b.rect[2] * b.rect[3]) - (a.rect[2] * a.rect[3]));
    return wins[0];
  }
  async function neAudio(pid) {
    const arr = await mcJson(['audio'], 20000);
    if (!Array.isArray(arr) || !pid) return { active: false, peak: 0 };
    const s = arr.find(x => x.pid === pid);
    return { active: !!s && s.state === 1, peak: s ? s.peak : 0 };
  }
  function splitTitle(title) {
    if (!title) return { title: '', artist: '' };
    const t = title.replace(/\s+-\s+/, ' - ');
    const i = t.lastIndexOf(' - ');
    if (i > 0) return { title: t.slice(0, i), artist: t.slice(i + 3) };
    return { title: t, artist: '' };
  }
  async function neStatus() {
    // 网易云在设置里开启 SMTC 且真正注册了会话时，优先走系统媒体会话。
    const sm = await smtcStatus(SMTC_IDS.ne);
    if (sm.ok) return { ...sm, running: true, transport: true };
    const w = await neWindow();
    if (!w) return { ok: false, running: false, title: '', artist: '', playing: false, transport: false, sm: false, error: '客户端未运行' };
    const { title, artist } = splitTitle(w.title);
    const a = await neAudio(w.pid);
    return { ok: true, running: true, title, artist, playing: a.active && a.peak > 0.01, peak: a.peak, transport: false, sm: false };
  }
  async function neAct(action) {
    if (action === 'mode') return { ok: false, error: '网易云客户端没有可用的播放模式接口（无公开命令，界面切换需要点击，已禁用）' };
    return smtcAct(SMTC_IDS.ne, action);
  }

  async function playPlaylist() {
    return {
      ok: false,
      code: 501,
      error: 'Windows 上两家都没有可用的整单播放入口：QQ 无公开桌面深链；网易云的 orpheus 协议命令会让客户端弹出窗口并抢前台，按无点击/不抢焦点要求禁用。'
    };
  }

  function caps() {
    return {
      os: 'win32',
      osLabel: 'Windows',
      qq: { transport: true, status: true, timeline: true, seek: false, queue: false, accountPlaylists: 'unverified', playlistPlay: false, playlistOpen: false, mode: false },
      ne: { transport: 'conditional', status: true, timeline: 'conditional', seek: false, queue: false, accountPlaylists: 'unverified', playlistPlay: false, playlistOpen: false, mode: false },
      notes: {
        seek: 'QQ 的 TryChangePlaybackPositionAsync 返回 true 但位置不变；网易云无 SMTC 时间线。',
        queue: '两家都不通过 SMTC 暴露队列，也没有公开的队列读写接口。',
        accountPlaylists: 'QQ 当前未登录，账号歌单未验证；网易云读取账号歌单需要会话数据或官方单独授权，均已禁用。',
        playlistPlay: 'Windows 未实现：网易云 orpheus 命令会 showWindow，窗口压制需要操作窗口/焦点，已排除。',
        mode: '两家都没有无点击的模式切换接口。',
        smtc: '网易云只在真实检测到 cloudmusic 媒体会话时启用播放控制。'
      }
    };
  }

  return { id: 'win32', label: 'Windows', qqStatus, qqAct, neStatus, neAct, playPlaylist, caps };
};
