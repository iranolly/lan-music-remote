'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createDarwin = require('../server/platform/darwin');

function norm(p) { return String(p).replace(/\\/g, '/'); }

function fake(opts = {}) {
  const calls = [];
  const apps = {
    '/Applications/QQMusic.app': {
      CFBundleIdentifier: 'com.tencent.QQMusicMac',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['qqmusic'] }]
    },
    '/Applications/NeteaseMusic.app': {
      CFBundleIdentifier: 'com.netease.163music',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['orpheus'] }]
    },
    ...(opts.apps || {})
  };
  const files = new Set();
  for (const a of Object.keys(apps)) files.add(norm(a) + '/Contents/Info.plist');
  const exists = p => files.has(norm(p)) || Object.keys(apps).some(a => norm(p) === norm(a));
  const runningLines = opts.running === undefined ? [
    '  123 /Applications/QQMusic.app/Contents/MacOS/QQMusic',
    '  456 /Applications/NeteaseMusic.app/Contents/MacOS/NeteaseMusic'
  ].join('\n') : opts.running;
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === '/bin/ps') return { err: null, stdout: runningLines, stderr: '' };
    if (cmd === '/usr/bin/plutil') {
      const plist = norm(args[args.length - 1]);
      const app = Object.keys(apps).find(a => norm(a) + '/Contents/Info.plist' === plist);
      return { err: app ? null : new Error('missing'), stdout: app ? JSON.stringify(apps[app]) : '', stderr: '' };
    }
    if (cmd === '/usr/bin/open') return { err: opts.openErr || null, stdout: '', stderr: '' };
    return { err: null, stdout: '', stderr: '' };
  };
  const driver = createDarwin({
    root: '/tmp/lan-music', serial: fn => fn(), run, env: { HOME: '/Users/test' }, exists
  });
  return { driver, calls, apps, exists };
}

function openCall(calls) { return calls.filter(c => c[0] === '/usr/bin/open').pop(); }
function decodeNetease(url) {
  return JSON.parse(Buffer.from(String(url).slice('orpheus://'.length), 'base64').toString('utf8'));
}

test('macOS：运行中的两款客户端只报告已连接，不猜歌曲/播放状态', async () => {
  const { driver } = fake();
  const qq = await driver.qqStatus();
  const ne = await driver.neStatus();
  assert.equal(qq.ok, true);
  assert.equal(qq.running, true);
  assert.equal(qq.known, false);
  assert.equal(qq.playing, false);
  assert.equal(qq.transport, false);
  assert.equal(ne.ok, true);
  assert.equal(ne.known, false);
  assert.equal(ne.transport, false);
});

test('macOS：客户端未运行时返回未运行，不伪造状态', async () => {
  const { driver } = fake({ running: '' });
  const s = await driver.qqStatus();
  assert.equal(s.ok, false);
  assert.equal(s.running, false);
  assert.equal(s.known, false);
});

test('macOS：中文 App 名（QQ音乐.app / 网易云音乐.app）也能识别运行', async () => {
  const apps = {
    '/Applications/QQ音乐.app': {
      CFBundleIdentifier: 'com.tencent.QQMusicMac',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['qqmusic'] }]
    },
    '/Applications/网易云音乐.app': {
      CFBundleIdentifier: 'com.netease.163music',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['orpheus'] }]
    }
  };
  const running = [
    '  123 /Applications/QQ音乐.app/Contents/MacOS/QQMusic',
    '  456 /Applications/网易云音乐.app/Contents/MacOS/NeteaseMusic'
  ].join('\n');
  const { driver } = fake({ apps, running });
  const qq = await driver.qqStatus();
  const ne = await driver.neStatus();
  assert.equal(qq.running, true);
  assert.equal(ne.running, true);
  assert.match(qq.title, /^$/);
});

test('macOS：caps 按 Info.plist 的 URL Scheme 动态启用歌单入口', async () => {
  const { driver } = fake();
  const c = await driver.caps();
  assert.equal(c.os, 'darwin');
  assert.equal(c.ne.playlistPlay, true);
  assert.equal(c.ne.playlistOpen, true);
  assert.equal(c.qq.playlistOpen, true);
  assert.equal(c.qq.playlistPlay, false);
  assert.deepEqual(c.ne.schemes, ['orpheus']);
  assert.deepEqual(c.qq.schemes, ['qqmusic']);
});

test('macOS：网易云用 orpheus://base64 的 playlist/play，open 使用 -g 不激活前台', async () => {
  const { driver, calls } = fake();
  const r = await driver.playPlaylist('ne', '7787859000');
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'play');
  const c = openCall(calls);
  assert.ok(c, 'open should be called');
  assert.equal(c[1], '-g');
  assert.equal(c[2], '-b');
  assert.equal(c[3], 'com.netease.163music');
  const payload = decodeNetease(c[4]);
  assert.deepEqual(payload, { type: 'playlist', id: 7787859000, cmd: 'play' });
});

test('macOS：QQ 用公开歌单 Scheme 打开，不伪造播放', async () => {
  const { driver, calls } = fake();
  const r = await driver.playPlaylist('qq', '7011264342');
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'open');
  const c = openCall(calls);
  assert.equal(c[1], '-g');
  assert.equal(c[2], '-b');
  assert.equal(c[3], 'com.tencent.QQMusicMac');
  assert.ok(c[4].startsWith('qqmusic://qq.com/ui/gedan?p='));
  const p = JSON.parse(decodeURIComponent(c[4].split('?p=')[1]));
  assert.deepEqual(p, { id: '7011264342' });
});

test('macOS：没有注册 Scheme 时不发 open，明确不可用', async () => {
  const apps = {
    '/Applications/QQMusic.app': {
      CFBundleIdentifier: 'com.tencent.QQMusicMac',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['other'] }]
    },
    '/Applications/NeteaseMusic.app': {
      CFBundleIdentifier: 'com.netease.163music',
      CFBundleURLTypes: []
    }
  };
  const { driver, calls } = fake({ apps, running: '' });
  const c = await driver.caps();
  assert.equal(c.qq.playlistOpen, false);
  assert.equal(c.ne.playlistPlay, false);
  const r = await driver.playPlaylist('ne', '1');
  assert.equal(r.ok, false);
  assert.equal(r.code, 501);
  assert.equal(openCall(calls), undefined);
});

test('macOS：非法歌单编号不进入 URL', async () => {
  const { driver, calls } = fake();
  for (const id of ['', '1 2', '../x', '１２３', 'a'.repeat(21)]) {
    const r = await driver.playPlaylist('ne', id);
    assert.equal(r.ok, false);
    assert.equal(r.code, 400);
  }
  assert.equal(openCall(calls), undefined);
});

test('macOS：普通播放控制明确不可用，不调用 osascript/open', async () => {
  const { driver, calls } = fake();
  const r = await driver.neAct('toggle');
  assert.equal(r.ok, false);
  assert.match(r.error, /没有公开/);
  assert.equal(calls.some(c => c[0] === '/usr/bin/osascript'), false);
  assert.equal(openCall(calls), undefined);
});
