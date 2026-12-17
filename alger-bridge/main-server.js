'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const {
  BRIDGE_VERSION,
  BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  MAX_PORT_ATTEMPTS,
  DISCOVERY_FILENAME,
  DEFAULT_RPC_TIMEOUT_MS,
  LONG_RPC_TIMEOUT_MS,
  BRIDGE_IPC_CHANNELS,
  SUPPORTED_ACTIONS
} = require('./constants');
const {
  sanitizeHealth,
  sanitizeState,
  sanitizeQueue,
  sanitizeTrack,
  sanitizeUserPlaylists,
  sanitizePlaylistDetail,
  findSensitiveLeak
} = require('./sanitize');
const { writeBridgeDiscovery, removeBridgeDiscovery } = require('./discovery');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STDIO_IGNORED_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'EBADF']);

function installProcessStdioGuard(targetProcess = process) {
  if (!targetProcess || typeof targetProcess !== 'object') return;
  for (const key of ['stdout', 'stderr']) {
    const stream = targetProcess[key];
    if (!stream || typeof stream.write !== 'function') continue;
    if (stream.__lanRemoteStdioGuard) continue;
    const originalWrite = stream.write;
    try {
      stream.write = function guardedWrite(...args) {
        try {
          return originalWrite.apply(this, args);
        } catch (err) {
          if (err && STDIO_IGNORED_CODES.has(err.code)) return true;
          throw err;
        }
      };
      if (typeof stream.on === 'function') {
        stream.on('error', () => {});
      }
      Object.defineProperty(stream, '__lanRemoteStdioGuard', {
        value: true,
        enumerable: false,
        configurable: true
      });
    } catch (_) {}
  }
}

function verifySecret(headerValue, expectedSecret) {
  if (typeof headerValue !== 'string' || !expectedSecret) return false;
  const actual = Buffer.from(headerValue, 'utf8');
  const expected = Buffer.from(expectedSecret, 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const leak = findSensitiveLeak(payload);
  if (leak) {
    const safeError = {
      ok: false,
      code: 'sanitization-blocked',
      error: `Response blocked by privacy filter (${leak})`
    };
    const body = JSON.stringify(safeError);
    res.writeHead(500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(body);
    return;
  }

  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        err.code = 'payload-too-large';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          err.code = 'invalid-json';
          reject(err);
          return;
        }
        resolve(parsed);
      } catch (_) {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        err.code = 'invalid-json';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function listenWithFallback(server, preferredPort, host = BRIDGE_HOST, maxAttempts = MAX_PORT_ATTEMPTS) {
  const startPort = Number.isInteger(preferredPort) && preferredPort >= 0 ? preferredPort : DEFAULT_BRIDGE_PORT;
  if (startPort === 0) {
    return listenOnce(server, 0, host);
  }

  for (let i = 0; i < maxAttempts; i++) {
    const candidate = startPort + i;
    if (candidate > 65535) break;
    try {
      return await listenOnce(server, candidate, host);
    } catch (err) {
      if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        continue;
      }
      throw err;
    }
  }

  return listenOnce(server, 0, host);
}

function isValidPlaylistId(id) {
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id);
}

function isValidTaskId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

function createBridgeServer(options = {}) {
  const secret = options.secret || crypto.randomBytes(24).toString('hex');
  const preferredPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.ALGER_BRIDGE_PORT || DEFAULT_BRIDGE_PORT);
  const algerVersion = options.algerVersion || '';
  const isWindowReady = typeof options.isWindowReady === 'function' ? options.isWindowReady : () => true;
  const callRenderer = options.callRenderer;

  if (typeof callRenderer !== 'function') {
    throw new Error('createBridgeServer requires callRenderer function');
  }

  function sanitizeRendererResponse(action, data) {
    switch (action) {
      case 'health':
        return sanitizeHealth({
          ...data,
          bridgeVersion: BRIDGE_VERSION,
          algerVersion: algerVersion || (data && data.algerVersion) || '',
          windowReady: true
        });
      case 'state':
        return sanitizeState(data);
      case 'queue':
        return sanitizeQueue(data);
      case 'userPlaylists':
        if (data && data.ok === false) return data;
        return sanitizeUserPlaylists(data && data.playlists, data && data.userId);
      case 'playlistDetail':
        if (data && data.ok === false) return data;
        return sanitizePlaylistDetail(data && data.playlist, data && data.tracks);
      default: {
        if (data && typeof data === 'object' && data.currentSong) {
          return {
            ...data,
            currentSong: sanitizeTrack(data.currentSong)
          };
        }
        return data;
      }
    }
  }

  async function invokeBridge(res, action, payload, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (!isWindowReady()) {
      sendJson(res, 503, {
        ok: false,
        code: 'window-unavailable',
        error: 'Alger main window is not ready or has been destroyed'
      });
      return;
    }

    let rpcResult;
    try {
      rpcResult = await callRenderer(action, payload, timeoutMs);
    } catch (err) {
      const code = err && err.code ? err.code : 'bridge-rpc-error';
      const status =
        code === 'window-unavailable' ? 503 : code === 'rpc-timeout' ? 504 : 500;
      sendJson(res, status, {
        ok: false,
        code,
        error: (err && err.message) || 'Bridge RPC failed'
      });
      return;
    }

    if (!rpcResult || rpcResult.ok === false) {
      const status = (rpcResult && rpcResult.status) || 500;
      const errBody = {
        ok: false,
        code: (rpcResult && rpcResult.code) || 'renderer-error',
        error: (rpcResult && rpcResult.error) || 'Renderer action failed'
      };
      if (rpcResult && typeof rpcResult.matched === 'number') errBody.matched = rpcResult.matched;
      if (rpcResult && typeof rpcResult.total === 'number') errBody.total = rpcResult.total;
      if (rpcResult && typeof rpcResult.unmatchedCount === 'number') {
        errBody.unmatchedCount = rpcResult.unmatchedCount;
      }
      sendJson(res, status, errBody);
      return;
    }

    const sanitized = sanitizeRendererResponse(action, rpcResult.data);
    sendJson(res, (rpcResult && rpcResult.status) || 200, sanitized);
  }

  const server = http.createServer(async (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const reqUrl = new URL(req.url || '/', `http://${BRIDGE_HOST}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (!verifySecret(req.headers['x-bridge-secret'], secret)) {
      sendJson(res, 401, {
        ok: false,
        code: 'unauthorized',
        error: 'Invalid or missing x-bridge-secret'
      });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/bridge/health') {
        if (!isWindowReady()) {
          sendJson(
            res,
            200,
            sanitizeHealth({
              bridgeVersion: BRIDGE_VERSION,
              algerVersion,
              windowReady: false,
              loggedIn: false,
              authMode: null,
              nickname: null
            })
          );
          return;
        }
        await invokeBridge(res, 'health', {}, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'GET' && pathname === '/bridge/state') {
        await invokeBridge(res, 'state', {}, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/act') {
        const body = await readJsonBody(req);
        const action = body.action;
        if (typeof action !== 'string' || !SUPPORTED_ACTIONS.includes(action)) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-action',
            error: `Unsupported action: ${String(action)}`
          });
          return;
        }
        await invokeBridge(res, 'act', { action }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/seek') {
        const body = await readJsonBody(req);
        const position = body.position;
        if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-position',
            error: 'position must be a finite non-negative number'
          });
          return;
        }
        await invokeBridge(res, 'seek', { position }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'GET' && pathname === '/bridge/queue') {
        const offset = Math.max(0, Math.trunc(Number(reqUrl.searchParams.get('offset') || 0)));
        const rawLimit = reqUrl.searchParams.get('limit');
        const limit = rawLimit != null ? Math.max(1, Math.min(1000, Math.trunc(Number(rawLimit) || 200))) : null;
        await invokeBridge(res, 'queue', { offset, limit }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/queue/play') {
        const body = await readJsonBody(req);
        const hasIndex = body.index !== undefined && body.index !== null;
        const hasId = body.id !== undefined && body.id !== null;
        const hasKey = typeof body.trackKey === 'string' && body.trackKey.length > 0;
        if (!hasIndex && !hasId && !hasKey) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-target',
            error: 'index, id, or trackKey is required'
          });
          return;
        }
        await invokeBridge(
          res,
          'queuePlay',
          {
            index: hasIndex ? Number(body.index) : undefined,
            id: hasId ? body.id : undefined,
            trackKey: hasKey ? body.trackKey : undefined
          },
          DEFAULT_RPC_TIMEOUT_MS
        );
        return;
      }

      if (method === 'POST' && pathname === '/bridge/queue/add-next') {
        const body = await readJsonBody(req);
        const trackInput = body.track && typeof body.track === 'object' ? body.track : body.song && typeof body.song === 'object' ? body.song : body;
        if (!trackInput || (trackInput.id == null && !trackInput.name)) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-track',
            error: 'track id or name is required'
          });
          return;
        }
        await invokeBridge(res, 'queueAddNext', { track: trackInput }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/queue/remove') {
        const body = await readJsonBody(req);
        const hasIndex = body.index !== undefined && body.index !== null;
        const hasId = body.id !== undefined && body.id !== null;
        const hasKey = typeof body.trackKey === 'string' && body.trackKey.length > 0;
        if (!hasIndex && !hasId && !hasKey) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-target',
            error: 'index, id, or trackKey is required'
          });
          return;
        }
        await invokeBridge(
          res,
          'queueRemove',
          {
            index: hasIndex ? Number(body.index) : undefined,
            id: hasId ? body.id : undefined,
            trackKey: hasKey ? body.trackKey : undefined
          },
          DEFAULT_RPC_TIMEOUT_MS
        );
        return;
      }

      if (method === 'GET' && pathname === '/bridge/user/playlists') {
        await invokeBridge(res, 'userPlaylists', {}, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'GET' && pathname.startsWith('/bridge/playlist/import/')) {
        const taskId = pathname.slice('/bridge/playlist/import/'.length);
        if (!isValidTaskId(taskId)) {
          sendJson(res, 400, { ok: false, code: 'invalid-task-id', error: 'Invalid import task ID' });
          return;
        }
        await invokeBridge(res, 'playlistImportStatus', { taskId }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'GET' && pathname === '/bridge/playlist/import') {
        const taskId = reqUrl.searchParams.get('taskId') || '';
        if (!isValidTaskId(taskId)) {
          sendJson(res, 400, { ok: false, code: 'invalid-task-id', error: 'Invalid import task ID' });
          return;
        }
        await invokeBridge(res, 'playlistImportStatus', { taskId }, DEFAULT_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'GET' && pathname.startsWith('/bridge/playlist/')) {
        const id = pathname.slice('/bridge/playlist/'.length);
        if (!isValidPlaylistId(id)) {
          sendJson(res, 400, { ok: false, code: 'invalid-id', error: 'Invalid playlist ID' });
          return;
        }
        await invokeBridge(res, 'playlistDetail', { id }, LONG_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/playlist/play') {
        const body = await readJsonBody(req);
        const id = body.id != null ? String(body.id) : '';
        if (!isValidPlaylistId(id)) {
          sendJson(res, 400, { ok: false, code: 'invalid-id', error: 'Invalid playlist ID' });
          return;
        }
        const index = body.index !== undefined ? Math.max(0, Math.trunc(Number(body.index) || 0)) : 0;
        await invokeBridge(res, 'playlistPlay', { id, index }, LONG_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/tracks/play') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.tracks) || body.tracks.length === 0) {
          sendJson(res, 400, { ok: false, code: 'invalid-tracks', error: 'tracks array is required' });
          return;
        }
        const index = body.index !== undefined ? Math.max(0, Math.trunc(Number(body.index) || 0)) : 0;
        await invokeBridge(res, 'tracksPlay', { tracks: body.tracks, index }, LONG_RPC_TIMEOUT_MS);
        return;
      }

      if (method === 'POST' && pathname === '/bridge/playlist/import') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.tracks) || body.tracks.length === 0) {
          sendJson(res, 400, { ok: false, code: 'invalid-tracks', error: 'tracks array is required' });
          return;
        }
        const playlistName = typeof body.playlistName === 'string' ? body.playlistName.trim() : '';
        const importStarPlaylist = Boolean(body.importStarPlaylist);
        if (!importStarPlaylist && !playlistName) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid-playlist-name',
            error: 'playlistName or importStarPlaylist=true is required'
          });
          return;
        }
        await invokeBridge(
          res,
          'playlistImport',
          {
            tracks: body.tracks,
            playlistName,
            importStarPlaylist
          },
          LONG_RPC_TIMEOUT_MS
        );
        return;
      }

      sendJson(res, 404, { ok: false, code: 'not-found', error: 'Bridge endpoint not found' });
    } catch (err) {
      sendJson(res, (err && err.statusCode) || 500, {
        ok: false,
        code: (err && err.code) || 'internal-error',
        error: (err && err.message) || 'Internal bridge error'
      });
    }
  });

  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;

  let boundPort = null;
  const discoveryPath = options.discoveryPath || null;

  async function start() {
    boundPort = await listenWithFallback(server, preferredPort, BRIDGE_HOST);
    if (discoveryPath) {
      writeBridgeDiscovery(discoveryPath, {
        pid: process.pid,
        port: boundPort,
        secret,
        version: BRIDGE_VERSION,
        startedAt: new Date().toISOString()
      });
    }
    return { port: boundPort, secret, discoveryPath };
  }

  function close() {
    if (discoveryPath) {
      removeBridgeDiscovery(discoveryPath, process.pid);
    }
    return new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  return {
    server,
    secret,
    getPort: () => boundPort,
    start,
    close
  };
}

function initializeLanRemoteBridge(options = {}) {
  const electron = options.electron || require('electron');
  const { app, ipcMain } = electron;
  const getMainWindow = typeof options.getMainWindow === 'function' ? options.getMainWindow : () => null;
  const algerVersion = options.algerVersion || (app && typeof app.getVersion === 'function' ? app.getVersion() : '');
  const userDataDir = options.userDataDir || app.getPath('userData');
  const discoveryPath = path.join(userDataDir, DISCOVERY_FILENAME);

  let rendererReady = false;
  const pendingRequests = new Map();

  function rejectAllPending(code, message) {
    for (const [reqId, entry] of pendingRequests.entries()) {
      clearTimeout(entry.timer);
      pendingRequests.delete(reqId);
      const err = new Error(message);
      err.code = code;
      entry.reject(err);
    }
  }

  function isWindowReady() {
    const win = getMainWindow();
    return Boolean(
      win &&
        !win.isDestroyed() &&
        win.webContents &&
        !win.webContents.isDestroyed() &&
        rendererReady
    );
  }

  let boundWin = null;
  function attachWindowLifecycle(win) {
    if (!win || win === boundWin || win.isDestroyed()) return;
    boundWin = win;
    win.webContents.on('did-start-navigation', (details) => {
      if (details && details.isMainFrame && !details.isSameDocument) {
        rendererReady = false;
        rejectAllPending('window-unavailable', 'Alger main window navigated');
      }
    });
    win.webContents.on('render-process-gone', () => {
      rendererReady = false;
      rejectAllPending('window-unavailable', 'Alger renderer process exited');
    });
    win.once('closed', () => {
      rendererReady = false;
      rejectAllPending('window-unavailable', 'Alger main window closed');
    });
  }

  ipcMain.on(BRIDGE_IPC_CHANNELS.READY, (event) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && event.sender === win.webContents) {
      attachWindowLifecycle(win);
      rendererReady = true;
    }
  });

  ipcMain.on(BRIDGE_IPC_CHANNELS.RESPONSE, (_event, payload) => {
    if (!payload || !payload.requestId) return;
    const entry = pendingRequests.get(payload.requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingRequests.delete(payload.requestId);
    entry.resolve(payload);
  });

  function callRenderer(action, payload, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed() || !rendererReady) {
      const err = new Error('Alger main window is not ready or has been destroyed');
      err.code = 'window-unavailable';
      return Promise.reject(err);
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        const err = new Error(`Bridge RPC timeout (${action})`);
        err.code = 'rpc-timeout';
        reject(err);
      }, timeoutMs);

      pendingRequests.set(requestId, { resolve, reject, timer });
      try {
        win.webContents.send(BRIDGE_IPC_CHANNELS.REQUEST, {
          requestId,
          action,
          payload
        });
      } catch (sendErr) {
        clearTimeout(timer);
        pendingRequests.delete(requestId);
        const err = new Error((sendErr && sendErr.message) || 'Failed to send IPC to renderer');
        err.code = 'window-unavailable';
        reject(err);
      }
    });
  }

  const bridge = createBridgeServer({
    algerVersion,
    discoveryPath,
    isWindowReady,
    callRenderer
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    rendererReady = false;
    rejectAllPending('window-unavailable', 'Alger bridge shutting down');
    removeBridgeDiscovery(discoveryPath, process.pid);
    try {
      if (bridge.server.listening) {
        bridge.server.close();
      }
    } catch (_) {}
  };

  app.on('will-quit', cleanup);
  app.on('quit', cleanup);
  process.on('exit', cleanup);

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      cleanup();
    });
  }

  bridge.start().catch((err) => {
    console.error('[alger-bridge] failed to start loopback server:', err && err.message ? err.message : err);
  });

  return bridge;
}

module.exports = {
  installProcessStdioGuard,
  verifySecret,
  createBridgeServer,
  initializeLanRemoteBridge,
  listenWithFallback
};
