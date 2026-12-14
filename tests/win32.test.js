'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createWin32 = require('../server/platform/win32');

const NO_SESSION = { ok: false, error: 'no matching SMTC session', status: 'None', title: '', artist: '' };
const NE_SESSION = {
  ok: true, actionOk: null, status: 'Playing', title: 'Unusual', artist: 'Mads Langer',
  position: 0, duration: 0, seekable: false
};

function harness(handler) {
  const calls = [];
  const state = { windows: [], audio: [] };
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    if (/powershell\.exe$/i.test(cmd)) {
      const action = args[args.length - 2];
      const filter = args[args.length - 1];
      const out = handler(action, filter, state);
      return { stdout: JSON.stringify(out), stderr: '' };
    }
    if (args[0] === 'windows') return { stdout: JSON.stringify(state.windows), stderr: '' };
    if (args[0] === 'audio') return { stdout: JSON.stringify(state.audio), stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { platform: createWin32({ root: 'D:/fake', serial: fn => fn(), run }), calls, state };
}

function smtcFilters(calls) {
  return calls.filter(c => /powershell\.exe$/i.test(c.cmd)).map(c => c.args[c.args.length - 1]);
}

test('Windows：网易云只匹配精确会话 cloudmusic.exe，并保留无时间线状态', async () => {
  const h = harness((action, filter) => {
    assert.equal(filter, 'cloudmusic.exe');
    return { ...NE_SESSION };
  });
  const s = await h.platform.neStatus();
  assert.equal(s.ok, true);
  assert.equal(s.transport, true);
  assert.equal(s.title, 'Unusual');
  assert.equal(s.artist, 'Mads Langer');
  assert.equal(s.seekable, false);
  assert.equal(s.duration, 0);
  assert.deepEqual(smtcFilters(h.calls), ['cloudmusic.exe']);
});

test('Windows：QQ/浏览器同时存在时，网易云空会话不会串到 QQ 或浏览器', async () => {
  const h = harness((action, filter) => {
    if (filter === 'Tencent.QQMusic') return { ok: true, status: 'Paused', title: 'QQ Track', artist: 'QQ Artist', position: 1, duration: 2, seekable: true };
    if (filter === 'MSEdge') return { ok: true, status: 'Playing', title: 'Browser Track', artist: 'Browser Artist', position: 1, duration: 2, seekable: true };
    return NO_SESSION;
  });
  const ne = await h.platform.neStatus();
  assert.equal(ne.transport, false);
  assert.equal(ne.running, false);

  const qq = await h.platform.qqStatus();
  assert.equal(qq.title, 'QQ Track');
  assert.equal(qq.transport, true);

  const a = await h.platform.neAct('pause');
  assert.equal(a.ok, false);
  assert.deepEqual(smtcFilters(h.calls), ['cloudmusic.exe', 'Tencent.QQMusic', 'cloudmusic.exe']);
  assert.ok(!smtcFilters(h.calls).some(f => /MSEdge|\*/.test(f)));
});

test('Windows：会话消失后动作失败，不向其它会话发控制', async () => {
  let live = true;
  const h = harness(() => live ? { ...NE_SESSION } : NO_SESSION);
  const before = await h.platform.neStatus();
  assert.equal(before.transport, true);
  live = false;
  const r = await h.platform.neAct('pause');
  assert.equal(r.ok, false);
  assert.deepEqual(smtcFilters(h.calls), ['cloudmusic.exe', 'cloudmusic.exe']);
});

test('Windows：命令返回 ok=true 但 actionOk=false 时包装为失败', async () => {
  const h = harness(() => ({ ...NE_SESSION, ok: true, actionOk: false, status: 'Playing' }));
  const r = await h.platform.neAct('pause');
  assert.equal(r.ok, false);
  assert.equal(r.actionOk, false);
  assert.deepEqual(smtcFilters(h.calls), ['cloudmusic.exe']);
});

test('Windows：无 SMTC 时回退窗口标题/音频，但 transport 保持关闭', async () => {
  const h = harness(() => NO_SESSION);
  h.state.windows = [{ proc: 'cloudmusic', pid: 42, rect: [0, 0, 800, 600], title: 'Window Track - Window Artist' }];
  h.state.audio = [{ pid: 42, state: 1, peak: 0.5 }];
  const s = await h.platform.neStatus();
  assert.equal(s.ok, true);
  assert.equal(s.running, true);
  assert.equal(s.transport, false);
  assert.equal(s.title, 'Window Track');
  assert.equal(s.artist, 'Window Artist');
  assert.equal(s.playing, true);
});

test('Windows：无会话且无窗口时报告未运行，不伪造控制', async () => {
  const h = harness(() => NO_SESSION);
  const s = await h.platform.neStatus();
  assert.equal(s.ok, false);
  assert.equal(s.running, false);
  assert.equal(s.transport, false);
  const r = await h.platform.neAct('toggle');
  assert.equal(r.ok, false);
});
