'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createWin32 = require('../server/platform/win32');

function harness() {
  const calls = [];
  const state = { audio: [], pids: [] };
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    return { stdout: JSON.stringify(args[0] === 'pids' ? state.pids : state.audio) };
  };
  return { platform: createWin32({ root: 'D:/fake', serial: fn => fn(), run }), calls, state };
}

test('Windows：暂停后等待目标进程树实际输出静音，忽略其它进程的音频会话', async () => {
  const h = harness();
  h.state.pids = [10, 11, 12];
  h.state.audio = [
    { pid: 999, state: 1, peak: 0.5 },
    { pid: 12, state: 1, peak: 0 }
  ];
  const r = await h.platform.waitForSourceSilent('qq', {
    rootPid: 10, minSettleMs: 0, intervalMs: 10, timeoutMs: 200
  });
  assert.equal(r.ok, true);
  assert.equal(r.silent, true);
  assert.equal(r.rootPid, 10);
  assert.equal(r.peak, 0);
  assert.ok(h.calls.some((c) => c.args[0] === 'pids' && c.args[1] === '10'));
  assert.equal(h.calls.filter((c) => c.args[0] === 'audio').length >= 2, true);
});

test('Windows：暂停后目标进程仍有可听输出时报告 audio-not-silent，不放行切换', async () => {
  const h = harness();
  h.state.pids = [10, 11, 12];
  h.state.audio = [{ pid: 12, state: 1, peak: 0.153 }];
  const r = await h.platform.waitForSourceSilent('qq', {
    rootPid: 10, minSettleMs: 0, intervalMs: 10, timeoutMs: 40
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'audio-not-silent');
  assert.equal(r.peak, 0.153);
  assert.match(r.error, /仍有声音输出/);
});

test('Windows：无法定位 QQ 进程时拒绝声称已静音', async () => {
  const h = harness();
  const r = await h.platform.waitForSourceSilent('qq', {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'audio-unverified');
  assert.equal(h.calls.length, 0);
});

test('Windows：网易云使用专用 Chrome 进程作为静音验证根进程', async () => {
  const h = harness();
  h.state.pids = [10, 11, 12];
  h.state.audio = [{ pid: 12, state: 1, peak: 0 }, { pid: 999, state: 1, peak: 0.4 }];
  const r = await h.platform.waitForSourceSilent('ne', { rootPid: 10, minSettleMs: 0, intervalMs: 10, timeoutMs: 120 });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'ne');
  assert.equal(r.rootPid, 10);
  assert.ok(h.calls.some((c) => c.args[0] === 'pids' && c.args[1] === '10'));
});
