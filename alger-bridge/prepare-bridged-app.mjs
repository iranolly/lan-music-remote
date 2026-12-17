#!/usr/bin/env node
'use strict';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const { readAsarArchive, readAsarFile, listAsarFiles, writePatchedAsar } = require('./asar.js');

const DEFAULT_ALGER_DIR = 'D:\\Program Files\\AlgerMusicPlayer';
const DEFAULT_INPUT_ASAR = path.join(DEFAULT_ALGER_DIR, 'resources', 'app.asar');
export const DEFAULT_FIXED_RUNTIME_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  'lan-music-remote',
  'alger-bridged-runtime'
);

export function getRecommendedRuntimeDir() {
  return DEFAULT_FIXED_RUNTIME_DIR;
}

export function resolveRendererSymbols(archive) {
  const assetFiles = listAsarFiles(archive, 'out/renderer/assets').filter((f) => f.endsWith('.js'));
  let targetFile = null;
  let content = null;

  for (const file of assetFiles) {
    const text = readAsarFile(archive, file).toString('utf8');
    if (text.includes('new AudioService') && text.includes('"playerCore"') && text.includes('"user"')) {
      targetFile = file;
      content = text;
      break;
    }
  }

  if (!targetFile || !content) {
    throw new Error('Could not locate main renderer bundle containing AudioService and Pinia stores');
  }

  const exportMatch = content.match(/export\s*\{([\s\S]*?)\};?\s*$/);
  if (!exportMatch) {
    throw new Error(`Could not locate trailing export block in ${targetFile}`);
  }

  const exportMap = new Map();
  for (const part of exportMatch[1].split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([^\s]+)\s+as\s+([^\s]+)$/);
    if (m) {
      exportMap.set(m[1], m[2]);
    } else {
      exportMap.set(trimmed, trimmed);
    }
  }

  const findExport = (candidates) => {
    for (const c of candidates) {
      if (c instanceof RegExp) {
        for (const [k, v] of exportMap.entries()) {
          if (c.test(k)) return v;
        }
      } else if (exportMap.has(c)) {
        return exportMap.get(c);
      }
    }
    return null;
  };

  const symbols = {
    chunkPath: './' + targetFile.replace(/^out\/renderer\//, ''),
    audioService: findExport(['audioService']),
    request: findExport(['request', /^request\$\d+$/]),
    pinia: findExport(['pinia']),
    checkLoginStatus: findExport(['checkLoginStatus']),
    hasPermission: findExport(['hasPermission']),
    getUserPlaylist: findExport(['getUserPlaylist']),
    getMusicDetail: findExport(['getMusicDetail']),
    getSearch: findExport(['getSearch']),
    usePlayerStore: findExport(['usePlayerStore']),
    usePlayerCoreStore: findExport(['usePlayerCoreStore']),
    useUserStore: findExport(['useUserStore'])
  };

  for (const [name, alias] of Object.entries(symbols)) {
    if (!alias) {
      throw new Error(`Missing required export "${name}" in ${targetFile}`);
    }
  }

  return symbols;
}

export function patchMainIndex(mainJs) {
  let out = String(mainJs);
  if (!out.includes('__lanRemoteStdioGuard')) {
    const guardLine =
      'require("./alger-bridge/main-server.js").installProcessStdioGuard(process); // __lanRemoteStdioGuard\n';
    const directive = out.match(/^(["'])use strict\1;?[ \t]*\r?\n/);
    if (directive) {
      out = out.slice(0, directive[0].length) + guardLine + out.slice(directive[0].length);
    } else {
      out = guardLine + out;
    }
  }
  const marker = 'initializeLanRemoteBridge';
  if (out.includes(marker)) {
    return out;
  }
  const anchor = 'initializeRemoteControl(mainWindow);';
  if (!out.includes(anchor)) {
    throw new Error('Could not find initializeRemoteControl(mainWindow); anchor in out/main/index.js');
  }
  const injection =
    `${anchor}\n` +
    `  require("./alger-bridge/main-server.js").initializeLanRemoteBridge({\n` +
    `    getMainWindow: () => mainWindow,\n` +
    `    algerVersion: electron.app.getVersion()\n` +
    `  });`;
  return out.replace(anchor, injection);
}

export function patchPreloadIndex(preloadJs) {
  if (preloadJs.includes('exposeInMainWorld("algerBridge"')) {
    return preloadJs;
  }
  const anchor = 'if (process.contextIsolated)';
  if (!preloadJs.includes(anchor)) {
    throw new Error('Could not find contextIsolated anchor in out/preload/index.js');
  }

  const bridgeDef =
    `const algerBridge = {\n` +
    `  notifyReady: () => electron.ipcRenderer.send("alger-bridge:ready"),\n` +
    `  sendResponse: (payload) => electron.ipcRenderer.send("alger-bridge:response", payload),\n` +
    `  onRequest: (handler) => {\n` +
    `    const wrappedListener = (_event, payload) => handler(payload);\n` +
    `    electron.ipcRenderer.on("alger-bridge:request", wrappedListener);\n` +
    `    return () => electron.ipcRenderer.removeListener("alger-bridge:request", wrappedListener);\n` +
    `  }\n` +
    `};\n`;

  let patched = preloadJs.replace(anchor, `${bridgeDef}${anchor}`);
  patched = patched.replace(
    'electron.contextBridge.exposeInMainWorld("ipcRenderer", ipc);',
    'electron.contextBridge.exposeInMainWorld("ipcRenderer", ipc);\n    electron.contextBridge.exposeInMainWorld("algerBridge", algerBridge);'
  );
  patched = patched.replace(
    'window.ipcRenderer = ipc;',
    'window.ipcRenderer = ipc;\n  window.algerBridge = algerBridge;'
  );
  return patched;
}

export function patchRendererHtml(html) {
  const tag = '<script type="module" src="./alger-bridge-renderer.js"></script>';
  if (html.includes('alger-bridge-renderer.js')) {
    return html;
  }
  if (!html.includes('</body>')) {
    throw new Error('Could not find </body> in out/renderer/index.html');
  }
  return html.replace('</body>', `  ${tag}\n  </body>`);
}

function wrapCommonJsSource(source, depsLiteral = '{}') {
  return `(function(deps) {\n  const module = { exports: {} };\n  const exports = module.exports;\n  const require = (id) => deps[id];\n${source}\n  return module.exports;\n})(${depsLiteral})`;
}

export function generateRendererBridgeScript(symbols) {
  const constantsSrc = fs.readFileSync(path.join(__dirname, 'constants.js'), 'utf8');
  const sanitizeSrc = fs.readFileSync(path.join(__dirname, 'sanitize.js'), 'utf8');
  const handlersSrc = fs.readFileSync(path.join(__dirname, 'renderer-handlers.js'), 'utf8');

  return `// Auto-generated by alger-bridge/prepare-bridged-app.mjs
import {
  ${symbols.audioService} as audioService,
  ${symbols.request} as request,
  ${symbols.pinia} as pinia,
  ${symbols.checkLoginStatus} as checkLoginStatus,
  ${symbols.hasPermission} as hasPermission,
  ${symbols.getUserPlaylist} as getUserPlaylist,
  ${symbols.getMusicDetail} as getMusicDetail,
  ${symbols.getSearch} as getSearch,
  ${symbols.usePlayerStore} as usePlayerStore,
  ${symbols.usePlayerCoreStore} as usePlayerCoreStore,
  ${symbols.useUserStore} as useUserStore
} from ${JSON.stringify(symbols.chunkPath)};

const __constants = ${wrapCommonJsSource(constantsSrc)};
const __sanitize = ${wrapCommonJsSource(sanitizeSrc, '{ "./constants": __constants }')};
const __handlersMod = ${wrapCommonJsSource(handlersSrc)};

function initAlgerRendererBridge() {
  if (typeof window === "undefined") return;
  if (window.location.hash.includes("lyric")) return;
  if (!window.algerBridge) {
    console.warn("[alger-bridge] preload algerBridge API not present");
    return;
  }

  let attempts = 0;
  const maxAttempts = 200;

  const tryMount = () => {
    const appEl = document.getElementById("app");
    const vueApp = appEl && appEl.__vue_app__;
    const activePinia = (vueApp && vueApp.config && vueApp.config.globalProperties && vueApp.config.globalProperties.$pinia) || pinia;

    if (!vueApp || !activePinia || !activePinia._s) {
      if (attempts++ < maxAttempts) {
        setTimeout(tryMount, 50);
      } else {
        console.error("[alger-bridge] timed out waiting for Vue/Pinia mount");
      }
      return;
    }

    const getStores = () => {
      const playerStore = activePinia._s.get("player") || usePlayerStore(activePinia);
      const playerCore = activePinia._s.get("playerCore") || usePlayerCoreStore(activePinia);
      const playlistStore = activePinia._s.get("playlist");
      const userStore = activePinia._s.get("user") || useUserStore(activePinia);
      const favoriteStore = activePinia._s.get("favorite");
      return {
        playerStore,
        playerCore,
        playlistStore: playlistStore || playerStore,
        userStore,
        favoriteStore: favoriteStore || playerStore
      };
    };

    const stores = getStores();
    if (!stores.playerCore || !stores.playlistStore || !stores.userStore) {
      if (attempts++ < maxAttempts) {
        setTimeout(tryMount, 50);
      }
      return;
    }

    const handlers = __handlersMod.createRendererHandlers({
      getStores,
      audioService,
      request,
      checkLoginStatus,
      hasPermission,
      getUserPlaylist,
      getMusicDetail,
      getSearch,
      sanitize: __sanitize
    });

    window.algerBridge.onRequest(async (msg) => {
      if (!msg || !msg.requestId) return;
      const { requestId, action, payload } = msg;
      try {
        const fn = handlers[action];
        if (typeof fn !== "function") {
          window.algerBridge.sendResponse({
            requestId,
            ok: false,
            status: 400,
            code: "unknown-action",
            error: "Unknown bridge action: " + String(action)
          });
          return;
        }
        const result = await fn(payload || {});
        const plain = JSON.parse(JSON.stringify({ requestId, ...result }));
        window.algerBridge.sendResponse(plain);
      } catch (error) {
        window.algerBridge.sendResponse({
          requestId,
          ok: false,
          status: 500,
          code: "renderer-exception",
          error: error && error.message ? error.message : String(error)
        });
      }
    });

    window.algerBridge.notifyReady();
  };

  tryMount();
}

initAlgerRendererBridge();
`;
}

export function buildBridgedAsar({ inputAsar = DEFAULT_INPUT_ASAR, outputAsar }) {
  if (!outputAsar) {
    throw new Error('outputAsar is required');
  }
  const archive = readAsarArchive(inputAsar);
  const symbols = resolveRendererSymbols(archive);

  const mainJs = readAsarFile(archive, 'out/main/index.js').toString('utf8');
  const preloadJs = readAsarFile(archive, 'out/preload/index.js').toString('utf8');
  const rendererHtml = readAsarFile(archive, 'out/renderer/index.html').toString('utf8');

  const replacements = {
    'out/main/index.js': patchMainIndex(mainJs),
    'out/preload/index.js': patchPreloadIndex(preloadJs),
    'out/renderer/index.html': patchRendererHtml(rendererHtml),
    'out/renderer/alger-bridge-renderer.js': generateRendererBridgeScript(symbols),
    'out/main/alger-bridge/constants.js': fs.readFileSync(path.join(__dirname, 'constants.js')),
    'out/main/alger-bridge/sanitize.js': fs.readFileSync(path.join(__dirname, 'sanitize.js')),
    'out/main/alger-bridge/discovery.js': fs.readFileSync(path.join(__dirname, 'discovery.js')),
    'out/main/alger-bridge/main-server.js': fs.readFileSync(path.join(__dirname, 'main-server.js'))
  };

  const result = writePatchedAsar(archive, replacements, outputAsar);
  return { ...result, symbols };
}

/**
 * Prepare a fixed, reusable isolated Alger runtime directory with patched `resources/app.asar`.
 *
 * IMPORTANT (Windows Firewall):
 * Always reuse a fixed path (defaults to `DEFAULT_FIXED_RUNTIME_DIR`).
 * NEVER copy `AlgerMusicPlayer.exe` into randomized temporary directories (e.g. `mkdtempSync` / UUID paths),
 * because Windows Firewall treats each new executable path as a new app and triggers repeated security prompts.
 */
export function prepareIsolatedRuntime({
  algerDir = DEFAULT_ALGER_DIR,
  runtimeDir = DEFAULT_FIXED_RUNTIME_DIR,
  inputAsar
} = {}) {
  if (!runtimeDir || typeof runtimeDir !== 'string' || !runtimeDir.trim()) {
    throw new Error('runtimeDir must be a non-empty fixed directory path');
  }
  const fixedRuntimeDir = path.resolve(runtimeDir);
  const srcAsar = inputAsar || path.join(algerDir, 'resources', 'app.asar');
  fs.mkdirSync(fixedRuntimeDir, { recursive: true });

  for (const entry of fs.readdirSync(algerDir, { withFileTypes: true })) {
    const srcPath = path.join(algerDir, entry.name);
    const dstPath = path.join(fixedRuntimeDir, entry.name);
    if (entry.name === 'resources') {
      fs.mkdirSync(dstPath, { recursive: true });
      for (const resEntry of fs.readdirSync(srcPath, { withFileTypes: true })) {
        if (resEntry.name === 'app.asar') continue;
        const rSrc = path.join(srcPath, resEntry.name);
        const rDst = path.join(dstPath, resEntry.name);
        if (resEntry.isDirectory()) {
          fs.cpSync(rSrc, rDst, { recursive: true });
        } else {
          fs.copyFileSync(rSrc, rDst);
        }
      }
    } else if (entry.isDirectory()) {
      fs.cpSync(srcPath, dstPath, { recursive: true });
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }

  const outputAsar = path.join(fixedRuntimeDir, 'resources', 'app.asar');
  const buildResult = buildBridgedAsar({ inputAsar: srcAsar, outputAsar });
  return { runtimeDir: fixedRuntimeDir, ...buildResult };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--input' && argv[i + 1]) args.input = argv[++i];
    else if (a === '--output' && argv[i + 1]) args.output = argv[++i];
    else if (a === '--runtime-dir' && argv[i + 1]) args.runtimeDir = argv[++i];
    else if (a === '--fixed-runtime') args.fixedRuntime = true;
    else if (a === '--alger-dir' && argv[i + 1]) args.algerDir = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.output && !args.runtimeDir && !args.fixedRuntime)) {
    console.log(
      'Usage:\n' +
      '  node alger-bridge/prepare-bridged-app.mjs --output <path/to/app.asar> [--input <official/app.asar>]\n' +
      '  node alger-bridge/prepare-bridged-app.mjs --fixed-runtime [--alger-dir <AlgerDir>] [--input <official/app.asar>]\n' +
      '  node alger-bridge/prepare-bridged-app.mjs --runtime-dir <fixed-reusable-dir> [--alger-dir <AlgerDir>] [--input <official/app.asar>]\n\n' +
      `Recommended fixed runtime path:\n  ${DEFAULT_FIXED_RUNTIME_DIR}\n\n` +
      'IMPORTANT: Always reuse a fixed --runtime-dir. Do NOT copy AlgerMusicPlayer.exe to random temp\n' +
      'directories (mkdtemp/UUID), which causes repeated Windows Firewall prompts.'
    );
    process.exit(args.help ? 0 : 1);
  }

  if (args.runtimeDir || args.fixedRuntime) {
    const res = prepareIsolatedRuntime({
      algerDir: args.algerDir || DEFAULT_ALGER_DIR,
      runtimeDir: args.runtimeDir ? path.resolve(args.runtimeDir) : DEFAULT_FIXED_RUNTIME_DIR,
      inputAsar: args.input ? path.resolve(args.input) : undefined
    });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  } else {
    const res = buildBridgedAsar({
      inputAsar: args.input ? path.resolve(args.input) : DEFAULT_INPUT_ASAR,
      outputAsar: path.resolve(args.output)
    });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  }
}
