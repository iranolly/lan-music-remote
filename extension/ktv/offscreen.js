'use strict';
// 原唱/伴唱切换：tabCapture 采集标签页声音后，用 Web Audio 实时合成伴唱。
// 采用已选定的 a2 参数：HP(L-R, 80Hz) + 1.0 * LP((L+R)/2, 80Hz)，双声道输出相加后的单声道人声消除信号。
// Q = 0.7071（Butterworth）；补偿增益 1.203（+1.61 dB，与试听样本归一化一致）。
const KTV = Object.freeze({
  lowCutHz: 80,
  bassGain: 1.0,
  filterQ: 0.7071,
  makeupGain: 1.203
});

let active = null;

function stopActive() {
  if (!active) return;
  const { stream, ctx } = active;
  active = null;
  try { if (stream) for (const track of stream.getTracks()) track.stop(); } catch (_) {}
  try { if (ctx && ctx.state !== 'closed') ctx.close(); } catch (_) {}
}

function buildAccompaniment(ctx, input) {
  const split = ctx.createChannelSplitter(2);
  input.connect(split);

  // 侧信号 L - R：保留除人声外的立体声成分，80Hz 高通去掉低频以免叠加发浑。
  const sideL = ctx.createGain();
  const sideR = ctx.createGain();
  sideL.gain.value = 1;
  sideR.gain.value = -1;
  const side = ctx.createGain();
  split.connect(sideL, 0);
  split.connect(sideR, 1);
  sideL.connect(side);
  sideR.connect(side);
  const highpass = ctx.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = KTV.lowCutHz;
  highpass.Q.value = KTV.filterQ;
  side.connect(highpass);

  // 中信号 (L + R) / 2：只留 80Hz 以下的低频（贝斯/底鼓），避免低频被消掉。
  const midL = ctx.createGain();
  const midR = ctx.createGain();
  midL.gain.value = 0.5;
  midR.gain.value = 0.5;
  const mid = ctx.createGain();
  split.connect(midL, 0);
  split.connect(midR, 1);
  midL.connect(mid);
  midR.connect(mid);
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = KTV.lowCutHz;
  lowpass.Q.value = KTV.filterQ;
  const bass = ctx.createGain();
  bass.gain.value = KTV.bassGain;
  mid.connect(lowpass);
  lowpass.connect(bass);

  const mix = ctx.createGain();
  const makeup = ctx.createGain();
  makeup.gain.value = KTV.makeupGain;
  highpass.connect(mix);
  bass.connect(mix);
  mix.connect(makeup);
  makeup.connect(ctx.destination);
  return { side, mid, highpass, lowpass, bass, mix, makeup };
}

async function startCapture(streamId) {
  stopActive();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
  });
  const ctx = new AudioContext();
  try {
    await ctx.resume();
    const source = ctx.createMediaStreamSource(stream);
    const input = ctx.createGain();
    input.gain.value = 1;
    source.connect(input);
    const nodes = buildAccompaniment(ctx, input);
    active = { stream, ctx, input, ...nodes };
    return { ok: true, state: ctx.state, sampleRate: ctx.sampleRate, config: KTV };
  } catch (error) {
    try { for (const track of stream.getTracks()) track.stop(); } catch (_) {}
    try { await ctx.close(); } catch (_) {}
    throw error;
  }
}

// 供服务端在本页仍存活时直接停止采集：伴唱期间本页一直持有采集流，
// 停止不应依赖空闲约 30 秒后可能已被 Chrome 终止的 service worker。
self.lmrStopCapture = () => {
  stopActive();
  return { ok: true };
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'start') {
    startCapture(msg.streamId)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, error: String((error && error.message) || error || 'start-failed') }));
    return true;
  }
  if (msg.type === 'stop') {
    stopActive();
    sendResponse({ ok: true });
  }
});
