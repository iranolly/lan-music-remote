'use strict';
// 手机端界面逻辑：与电脑端同一个网页，安卓壳里也用这一套。
const $ = id => document.getElementById(id);
const store = {
  get token() { return localStorage.getItem('token') || ''; },
  set token(v) { localStorage.setItem('token', v); },
  get platform() { return localStorage.getItem('platform') || 'ne'; },
  set platform(v) { localStorage.setItem('platform', v); }
};

let platform = store.platform;
let timer = null;
let busy = false;
let stateBusy = false;
let toastTimer = null;
let transportOn = false;
let caps = null;

function headers(extra) {
  return Object.assign({ 'Content-Type': 'application/json' }, { 'x-token': store.token }, extra || {});
}

async function api(path, opt) {
  const res = await fetch(path, Object.assign({ headers: headers() }, opt || {}));
  if (res.status === 401) { showPair(); throw new Error('需要配对'); }
  return res.json();
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

function showPair() {
  $('pair').hidden = false;
  setConn(false);
}
function hidePair() { $('pair').hidden = true; }

function setConn(ok) {
  const c = $('conn');
  c.className = 'dot' + (ok ? ' on' : '');
  c.setAttribute('aria-label', ok ? '已连接' : '未连接');
}

async function pair() {
  const code = ($('code').value || '').trim();
  if (!/^\d{6}$/.test(code)) { $('pairErr').textContent = '6 位数字'; return; }
  try {
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const j = await r.json();
    if (!j.ok) { $('pairErr').textContent = '配对码不正确'; return; }
    store.token = j.token;
    $('pairErr').textContent = '';
    $('code').value = '';
    hidePair();
    await loadCaps();
    tick(true);
  } catch (e) {
    $('pairErr').textContent = '连接失败';
  }
}

async function loadCaps() {
  if (!store.token) return;
  try {
    const r = await api('/api/caps');
    if (r && r.ok) caps = r;
  } catch (e) { /* 配对失败时由 tick 处理 */ }
}

function updateTransport() {
  ['prev', 'toggle', 'next'].forEach(id => { $(id).disabled = !transportOn; });
}

function setPlatform(p) {
  platform = p; store.platform = p;
  [...document.querySelectorAll('.tab')].forEach(b => b.classList.toggle('on', b.dataset.platform === p));
  $('results').innerHTML = '';
  $('detail').hidden = true;
  transportOn = false;
  updateTransport();
  tick(true);
}

function mmss(v) {
  v = Math.max(0, Math.floor(Number(v) || 0));
  return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0');
}

function renderProgress(d) {
  const seek = $('seek');
  if (d && d.ok && d.duration > 0) {
    $('pos').textContent = mmss(d.position);
    $('dur').textContent = mmss(d.duration);
    seek.max = String(Math.max(1, Math.round(d.duration)));
    seek.value = String(Math.min(d.duration, d.position || 0));
    seek.disabled = true;
    seek.setAttribute('aria-label', '播放进度，只读');
    seek.title = '只读';
  } else {
    $('pos').textContent = '--:--';
    $('dur').textContent = '--:--';
    seek.value = '0';
    seek.disabled = true;
    seek.setAttribute('aria-label', '播放进度不可用');
    seek.title = '';
  }
}

function renderState(s) {
  const d = platform === 'qq' ? s.qq : s.ne;
  const song = $('song'), artist = $('artist'), badge = $('badge');
  transportOn = !!(d && d.transport);
  renderProgress(d);
  updateTransport();
  if (!d || !d.ok) {
    setConn(false);
    song.textContent = platform === 'qq' ? 'QQ 音乐未运行' : '网易云未运行';
    artist.textContent = '';
    badge.textContent = '离线';
    badge.className = 'badge';
    $('toggle').textContent = '▶';
    return;
  }
  if (d.known === false) {
    setConn(true);
    song.textContent = d.title || '—';
    artist.textContent = d.artist || '';
    badge.textContent = '—';
    badge.className = 'badge';
    $('toggle').textContent = '▶';
    return;
  }
  setConn(true);
  song.textContent = d.title || '—';
  artist.textContent = d.artist || '';
  badge.textContent = d.playing ? '播放中' : '已暂停';
  badge.className = 'badge' + (d.playing ? ' playing' : '');
  $('toggle').textContent = d.playing ? '⏸' : '▶';
}

async function tick(force) {
  if (stateBusy) return;
  if (busy && !force) return;
  stateBusy = true;
  try {
    const s = await api('/api/state');
    renderState(s);
    hidePair();
  } catch (e) {
    setConn(false);
    transportOn = false;
    updateTransport();
  } finally { stateBusy = false; }
}

async function act(action) {
  if (busy) return;
  busy = true;
  try {
    const r = await api('/api/act', { method: 'POST', body: JSON.stringify({ platform, action }) });
    if (!r.ok) {
      if (action === 'mode') toast('播放模式不可用');
      else if (platform === 'ne') toast('网易云控制不可用');
      else toast('操作失败');
    }
    await new Promise(x => setTimeout(x, 350));
    await tick(true);
  } finally { busy = false; }
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function looksLikeShareInput(q) {
  return /^https?:\/\//i.test(q) || /^(?:www\.)?(?:music\.163\.com|y\.music\.163\.com|y\.qq\.com|i\.y\.qq\.com)\//i.test(q);
}

async function openSharedLink(link) {
  $('q').value = '';
  setPlatform(link.platform);
  await openPlaylist(link.id);
}

async function search() {
  const q = ($('q').value || '').trim();
  if (!q) return;
  const share = window.ShareLink && window.ShareLink.parseOfficialShareLink(q);
  if (share) { await openSharedLink(share); return; }
  if (looksLikeShareInput(q)) { $('detail').hidden = true; $('results').innerHTML = ''; toast('只支持官方歌单链接'); return; }
  $('detail').hidden = true;
  $('results').innerHTML = '';
  try {
    const r = await api('/api/search?platform=' + platform + '&q=' + encodeURIComponent(q));
    if (!r.ok) { toast('搜索失败'); return; }
    if (!r.list.length) { toast('没有找到'); return; }
    $('results').innerHTML = r.list.map(p => `
      <button class="card" data-id="${p.id}">
        ${p.pic ? `<img src="${p.pic}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<img alt="">'}
        <div class="meta">
          <div class="name">${esc(p.name)}</div>
          <div class="sub">${p.count ? p.count + ' 首 · ' : ''}${esc(p.creator || '')}${p.play ? ' · ' + fmt(p.play) + ' 次播放' : ''}</div>
        </div>
      </button>`).join('');
    [...document.querySelectorAll('.card')].forEach(el => el.onclick = () => openPlaylist(el.dataset.id));
  } catch (e) { toast('搜索失败'); }
}

function fmt(n) {
  if (!n) return '';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

function platformCaps() {
  return (caps && caps[platform]) || {};
}

function playAllButton(id) {
  const c = platformCaps();
  const canPlay = !!c.playlistPlay;
  const canOpen = !!c.playlistOpen;
  if (canPlay || canOpen) {
    const label = canPlay ? '把整张歌单交给电脑' : '在电脑上打开歌单';
    const icon = canPlay ? '▶' : '↗';
    return `<button class="playall" data-play="${esc(id)}" aria-label="${label}">${icon}</button>`;
  }
  return `<button class="playall" aria-disabled="true" aria-label="播放整张歌单（不支持）">▶</button>`;
}

async function playAll(id) {
  try {
    const r = await api('/api/play', { method: 'POST', body: JSON.stringify({ platform, id }) });
    if (!r.ok) { toast('客户端不支持'); return; }
    toast(r.mode === 'play' ? '已发送到电脑' : '已在电脑打开');
  } catch (e) { toast('发送失败'); }
}

async function openPlaylist(id) {
  if (!caps) await loadCaps();
  $('detail').hidden = false;
  $('detail').innerHTML = '';
  try {
    const r = await api('/api/playlist?platform=' + platform + '&id=' + encodeURIComponent(id));
    if (!r.ok) { toast(r.error || '读取失败'); return; }
    const p = r.playlist;
    $('detail').innerHTML = `
      <h2>${esc(p.name)}</h2>
      <div class="sub">${p.count} 首 · ${esc(p.creator || '')}</div>
      ${playAllButton(p.id)}
      <ul class="songlist">${p.songs.map((s, i) => `
        <li><span class="idx">${String(i + 1).padStart(2, '0')}</span>
        <span class="t">${esc(s.name)}<div class="a">${esc(s.artist)}${s.dur ? ' · ' + Math.floor(s.dur / 60) + ':' + String(s.dur % 60).padStart(2, '0') : ''}</div></span></li>`).join('')}
      </ul>`;
    const pa = $('detail').querySelector('.playall');
    if (pa) pa.onclick = () => playAll(p.id);
    $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { toast('读取失败'); }
}

$('tabs').addEventListener('click', e => {
  const b = e.target.closest('.tab'); if (!b) return;
  setPlatform(b.dataset.platform);
});
$('prev').onclick = () => act('prev');
$('next').onclick = () => act('next');
$('toggle').onclick = () => act('toggle');
$('mode').onclick = () => toast('播放模式不可用');
$('mine').onclick = () => toast('账号歌单不可用');
$('queue').onclick = () => toast('播放队列不可用');
$('search').onclick = search;
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
$('pairBtn').onclick = pair;
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') pair(); });
$('reload').onclick = () => place();

async function place() {
  const u = new URL(location.href);
  const t = u.searchParams.get('token');
  if (t) { store.token = t; u.searchParams.delete('token'); }
  const p = u.searchParams.get('p');
  if (p === 'qq' || p === 'ne') { platform = p; store.platform = p; u.searchParams.delete('p'); }
  if (t || p) history.replaceState(null, '', u.pathname + (u.search ? '?' + u.searchParams.toString() : ''));
  if (!store.token) { showPair(); return; }
  hidePair();
  await loadCaps();
  setPlatform(platform);
}

place();
timer = setInterval(() => { if (store.token) tick(false); }, 4000);
