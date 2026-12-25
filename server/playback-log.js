'use strict';
// 本机播放诊断日志：只记录白名单字段的播放请求结果与播放器状态变化，用于排查偶发未起播。
// 不记录配对码、令牌、请求头、Cookie 或账号凭据；文件只保存在本机项目目录的 logs/ 下。
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_BACKUPS = 2;
const MAX_TEXT = 200;

const REQUEST_KEYS = {
  '/api/play': ['platform', 'kind', 'id', 'index', 'account'],
  '/api/act': ['platform', 'action', 'value'],
  '/api/queue': ['platform', 'action', 'index', 'from', 'to', 'id'],
  '/api/seek': ['platform', 'trackId', 'id', 'position'],
  '/api/volume': ['platform', 'volume'],
  '/api/reopen': ['source']
};

const RESPONSE_KEYS = [
  'ok', 'code', 'error', 'status', 'mode', 'source', 'platform', 'action',
  'selected', 'playing', 'verified', 'transport', 'queueReplaced', 'queueRestored',
  'officialPlayClick', 'officialPromptClick', 'clickCount', 'firstPlayPending', 'requiresRetry',
  'notice', 'already', 'index', 'mid', 'id', 'position', 'duration', 'playMode', 'total', 'count',
  'userActivated'
];

// 播放器状态里能解释“为什么没自动播”的字段；position/duration 只作为当时快照附带，不参与变化判定。
const STATE_KEYS = [
  'ok', 'web', 'running', 'known', 'playing', 'playIntent', 'code', 'error', 'status',
  'id', 'mid', 'title', 'artist', 'loginRequired', 'loggedIn', 'userActivated', 'activated',
  'autoplayBlocked', 'playbackBlocked', 'autoplayBlocks', 'autoplayAttempts',
  'restricted', 'preview', 'firstPlayRequired', 'transport', 'seekable', 'mediaCount',
  'visibility', 'focused'
];
const STATE_DIFF_SKIP = new Set(['position', 'duration']);

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

function formatLocalTime(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)} ` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function cleanValue(value, max = MAX_TEXT) {
  if (typeof value === 'string') {
    const trimmed = value.replace(/[\r\n]+/g, ' ').trim();
    return trimmed.length > max ? trimmed.slice(0, max) + '…' : trimmed;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

function pickFields(source, keys, max) {
  const out = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return out;
  for (const key of keys) {
    const value = cleanValue(source[key], max);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function summarizeRequest(route, body) {
  const keys = REQUEST_KEYS[route];
  if (!keys) return {};
  return pickFields(body, keys, 120);
}

function summarizeResponse(result) {
  const out = pickFields(result, RESPONSE_KEYS, 300);
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (result.track && typeof result.track === 'object' && !Array.isArray(result.track)) {
      out.track = pickFields(result.track, ['index', 'mid', 'id', 'name', 'artist'], MAX_TEXT);
    }
    if (result.state && typeof result.state === 'object' && !Array.isArray(result.state)) {
      out.state = pickFields(result.state, STATE_KEYS.concat(['position', 'duration']), MAX_TEXT);
    }
  }
  return out;
}

function summarizeState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const out = pickFields(state, STATE_KEYS, MAX_TEXT);
  if (Number.isFinite(Number(state.position))) out.position = Number(state.position);
  if (Number.isFinite(Number(state.duration))) out.duration = Number(state.duration);
  return out;
}

function diffState(previous, next) {
  const changed = {};
  const before = previous && typeof previous === 'object' ? previous : {};
  const after = next && typeof next === 'object' ? next : {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (STATE_DIFF_SKIP.has(key)) continue;
    const a = before[key];
    const b = after[key];
    if (JSON.stringify(a) !== JSON.stringify(b)) changed[key] = [a === undefined ? null : a, b === undefined ? null : b];
  }
  return changed;
}

function createPlaybackLog(options = {}) {
  const file = options.file ? path.resolve(String(options.file)) : '';
  if (!file) return { file: '', write: () => false };
  const maxBytes = Number(options.maxBytes) > 256 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  const backups = Number.isInteger(Number(options.backups)) && Number(options.backups) >= 0
    ? Number(options.backups) : DEFAULT_BACKUPS;
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  function rotate() {
    for (let i = backups; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      const to = `${file}.${i}`;
      if (i === backups) {
        try { fs.rmSync(to, { force: true }); } catch {}
      }
      try { fs.renameSync(from, to); } catch (error) { if (error && error.code !== 'ENOENT') throw error; }
    }
  }

  function write(event, fields = {}) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let size = 0;
      try { size = fs.statSync(file).size; } catch {}
      if (size >= maxBytes) rotate();
      const line = `${formatLocalTime(now())} ${event} ${JSON.stringify(fields)}\n`;
      fs.appendFileSync(file, line, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }

  return { file, write };
}

module.exports = {
  createPlaybackLog,
  summarizeRequest,
  summarizeResponse,
  summarizeState,
  diffState,
  formatLocalTime,
  DEFAULT_MAX_BYTES
};
