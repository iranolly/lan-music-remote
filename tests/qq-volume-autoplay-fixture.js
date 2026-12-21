'use strict';
// 本地模拟官网播放器页面（无头浏览器测试用）：自动播放提示残留时，document 上的一次性
// 点击监听会模拟官网顺序播放；音量条点击处理器绑定在节点上，用于验证音量写入不触发冒泡点击。
// 全部为测试模拟，不代表真实 QQ 官网账号、真实音频输出或 Windows 音频会话结论。
const WARPATH = '002cZQWJ4cEjkr';

function volumeNoAutoplayHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>QQ音乐本地模拟播放器</title>
<style>
  .player_progress { display:block; width:300px; height:8px; background:#ddd; position:relative; }
  .player_progress__play { display:block; height:8px; background:#1ed760; }
  .player_voice { width:100px; }
  .player_voice .player_progress { width:100px; height:4px; }
  .player_voice .player_progress__play { height:4px; }
  .yqq-dialog-wrap { position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,.4); display:flex; align-items:center; justify-content:center; }
  .mod_popup { background:#fff; padding:12px; }
</style></head>
<body>
<div class="mod_player_login"><a class="player_login__link" href="/n/ryqq_v2/profile">头像</a></div>
<div class="mod_song_info"><div class="song_info__info">
  <div class="song_info__name"><a id="songLink" href="/n/ryqq_v2/songDetail/${WARPATH}">Warpath</a></div>
  <div class="song_info__singer">歌手：MIKS</div>
  <div class="song_info__album">专辑：Warpath</div>
</div></div>
<div class="player_progress" id="seekBar"><div class="player_progress__inner"><div class="player_progress__play" id="progressPlay" style="width:0%; margin-left:0%"></div></div></div>
<div class="player__ft">
  <a class="btn_big_prev">上一首</a>
  <a class="btn_big_play">播放</a>
  <a class="btn_big_next">下一首</a>
  <a class="btn_big_style_list" title="列表循环">列表循环</a>
  <span class="player_music__time" id="clock">00:00 / 02:30</span>
  <div class="player_progress player_voice">
    <div class="player_progress__inner"><div class="player_progress__play" id="volumePlay" style="width:50%"></div></div>
  </div>
</div>
<div class="yqq-dialog-wrap" id="autoplayPrompt"><div class="mod_popup">由于您的浏览器设置，音乐无法自动播放，请手动点击播放。</div></div>
<script>
(function () {
  var state = { position: 12.4, duration: 150, playing: false, lastTick: performance.now() };
  window.__docClicks = 0;
  window.__playStarts = 0;
  window.__volumeCalls = 0;
  var playBtn = document.querySelector('.btn_big_play');
  var seekPlay = document.getElementById('progressPlay');
  var volumePlay = document.getElementById('volumePlay');
  var clock = document.getElementById('clock');
  var bar = document.querySelector('.player_voice .player_progress__inner');
  function mmss(v) {
    var n = Math.max(0, Math.floor(Number(v) || 0));
    return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
  }
  function updateProgress() {
    var pct = state.duration > 0 ? Math.max(0, Math.min(100, state.position / state.duration * 100)) : 0;
    seekPlay.style.width = pct.toFixed(2) + '%';
    seekPlay.style.marginLeft = '0%';
    clock.textContent = mmss(state.position) + ' / ' + mmss(state.duration);
  }
  function updateButton() {
    playBtn.className = state.playing ? 'btn_big_play btn_big_play--pause' : 'btn_big_play';
    playBtn.textContent = state.playing ? '暂停' : '播放';
  }
  function advance() {
    var nowMs = performance.now();
    if (state.playing) {
      state.position = Math.min(state.duration, state.position + (nowMs - state.lastTick) / 1000);
      if (state.position >= state.duration) state.playing = false;
    }
    state.lastTick = nowMs;
    updateProgress();
  }
  function startPlayback() {
    window.__playStarts++;
    state.playing = true;
    state.lastTick = performance.now();
    updateButton();
    updateProgress();
  }
  function stopPlayback() {
    advance();
    state.playing = false;
    updateButton();
    updateProgress();
  }
  playBtn.addEventListener('click', function () {
    if (state.playing) stopPlayback();
    else startPlayback();
  });
  function setVolumeFromX(clientX) {
    var rect = bar.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    volumePlay.style.width = (frac * 100).toFixed(2) + '%';
  }
  bar.__reactProps$fixture = {
    onClick: function (event) {
      window.__volumeCalls++;
      setVolumeFromX(event.clientX);
    }
  };
  document.addEventListener('click', function (event) {
    window.__docClicks++;
    var target = event.target;
    if (target && target.closest && target.closest('.player_voice') && !state.playing) {
      startPlayback();
    }
  }, { once: true });
  window.__startPlaybackWhilePromptPersists = function () {
    state.playing = true;
    state.lastTick = performance.now();
    updateButton();
    updateProgress();
  };
  window.__fixtureState = function () {
    return {
      position: state.position,
      playing: state.playing,
      docClicks: window.__docClicks,
      playStarts: window.__playStarts,
      volumeCalls: window.__volumeCalls,
      dialogVisible: Boolean(document.getElementById('autoplayPrompt').getClientRects().length),
      playText: playBtn.textContent
    };
  };
  var origQuerySelector = document.querySelector.bind(document);
  document.querySelector = function (selector) {
    advance();
    return origQuerySelector(selector);
  };
  updateButton();
  updateProgress();
})();
</script>
</body></html>`;
}

module.exports = { volumeNoAutoplayHtml };
