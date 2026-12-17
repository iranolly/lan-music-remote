'use strict';

const FORBIDDEN_RESPONSE_KEYS = Object.freeze([
  'playMusicUrl',
  'filePath',
  'token',
  'cookie',
  'lyric',
  'lrc',
  'tlyric',
  'yrc'
]);

const PATH_SCHEME_RE = /(?:local|file):\/\/+[^\s"'<>]+/gi;
const WIN_DRIVE_PATH_RE = /(?<![a-zA-Z0-9+.-])[a-zA-Z]:[\\/][^\s"'<>]*/g;
const WIN_DRIVE_DETECT_RE = /(?<![a-zA-Z0-9+.-])[a-zA-Z]:[\\/]/;
const POSIX_SENSITIVE_PATH_RE = /\/(?:Users|home|Volumes|private|var|tmp|mnt)\/[^\s"'<>]+/g;

function extractBasename(rawPath) {
  const cleaned = String(rawPath || '').replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1] || '';
  return last && !/^[a-zA-Z]:$/.test(last) ? last : '';
}

function sanitizeText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  text = text.replace(PATH_SCHEME_RE, (m) => extractBasename(m) || '');
  text = text.replace(WIN_DRIVE_PATH_RE, (m) => extractBasename(m) || '');
  text = text.replace(POSIX_SENSITIVE_PATH_RE, (m) => extractBasename(m) || '');
  return text.trim();
}

function sanitizeCoverUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  if (/(?:local|file):\/\/|(?:token|cookie)=/i.test(trimmed) || WIN_DRIVE_DETECT_RE.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function findSensitiveLeak(value, pathPrefix = '') {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (/(?:local|file):\/\//i.test(value) || WIN_DRIVE_DETECT_RE.test(value)) {
      return `sensitive-path at ${pathPrefix || 'root'}`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSensitiveLeak(value[i], `${pathPrefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_RESPONSE_KEYS.includes(k)) {
        return `forbidden-key:${k} at ${pathPrefix ? `${pathPrefix}.${k}` : k}`;
      }
      const hit = findSensitiveLeak(v, pathPrefix ? `${pathPrefix}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

module.exports = { sanitizeText, sanitizeCoverUrl, findSensitiveLeak };
