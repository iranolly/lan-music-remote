'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { DISCOVERY_FILENAME } = require('./constants');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function getDefaultDiscoveryPaths(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const candidates = [];

  if (options.filePath) {
    candidates.push(options.filePath);
    return candidates;
  }

  if (options.userDataDir) {
    candidates.push(path.join(options.userDataDir, DISCOVERY_FILENAME));
    return candidates;
  }

  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'AlgerMusicPlayer', DISCOVERY_FILENAME));
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(os.homedir(), 'Library', 'Application Support', 'AlgerMusicPlayer', DISCOVERY_FILENAME)
    );
  } else {
    const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    candidates.push(path.join(configHome, 'AlgerMusicPlayer', DISCOVERY_FILENAME));
  }

  return candidates;
}

function validateDiscoveryData(data) {
  if (!data || typeof data !== 'object') return null;
  const pid = Number(data.pid);
  const port = Number(data.port);
  const secret = typeof data.secret === 'string' ? data.secret.trim() : '';
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!/^[a-fA-F0-9]{32,128}$/.test(secret)) return null;

  return {
    pid,
    port,
    secret,
    version: typeof data.version === 'string' ? data.version : '',
    startedAt: typeof data.startedAt === 'string' ? data.startedAt : ''
  };
}

function readBridgeDiscovery(options = {}) {
  const pidAliveCheck = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;
  const paths = getDefaultDiscoveryPaths(options);

  for (const filePath of paths) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (_) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      continue;
    }

    const valid = validateDiscoveryData(parsed);
    if (!valid) continue;

    if (!pidAliveCheck(valid.pid)) {
      if (options.removeStale) {
        try {
          fs.unlinkSync(filePath);
        } catch (_) {}
      }
      continue;
    }

    return {
      ...valid,
      filePath
    };
  }

  return null;
}

function writeBridgeDiscovery(filePath, info) {
  const valid = validateDiscoveryData(info);
  if (!valid) {
    throw new Error('Invalid bridge discovery payload');
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(valid, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

function removeBridgeDiscovery(filePath, expectedPid = process.pid) {
  if (!filePath) return false;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (expectedPid != null && Number(parsed.pid) !== Number(expectedPid)) {
      return false;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
  }

  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  isPidAlive,
  getDefaultDiscoveryPaths,
  validateDiscoveryData,
  readBridgeDiscovery,
  writeBridgeDiscovery,
  removeBridgeDiscovery
};
