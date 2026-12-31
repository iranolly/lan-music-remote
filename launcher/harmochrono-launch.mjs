#!/usr/local/bin/node
/**
 * Launcher for local HarmoChrono WebGPU (CFT 138 + bundled FP32 block64 model).
 * Starts Chrome for Testing with the unpacked extension, waits until the extension
 * is loaded, then opens the HarmoChrono panel page. If the profile is already
 * running, opens the page in the existing browser session via Chrome's singleton.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const ROOT = path.join(os.homedir(), "harmo-imac-test");
const APP = path.join(ROOT, "harmochrono-webgpu");
const CHROME_APP = path.join(ROOT, "chrome-cft-138/chrome-mac-x64/Google Chrome for Testing.app");
const BIN = path.join(CHROME_APP, "Contents/MacOS/Google Chrome for Testing");
const PROFILE = path.join(ROOT, "harmochrono-profile");
const LOG_DIR = path.join(ROOT, "logs");
const EXT_ID = createHash("sha256").update(APP).digest("hex").slice(0, 32).replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
const URL = `chrome-extension://${EXT_ID}/sidepanel/sidepanel.html?launcher=1&mode=music_sep`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(BIN)) {
  console.error("找不到 Chrome for Testing 138: " + BIN);
  process.exit(1);
}
fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

function browserMainPids() {
  try {
    const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    return ps.split("\n").filter((line) =>
      line.includes("Google Chrome for Testing") &&
      line.includes(`--user-data-dir=${PROFILE}`)
    ).map((line) => Number(line.trim().split(/\s+/)[0])).filter(Boolean);
  } catch { return []; }
}

// Already running with this profile: Chrome's singleton forwards this URL to a new tab.
if (browserMainPids().length > 0) {
  spawnSync(BIN, [`--user-data-dir=${PROFILE}`, URL], { stdio: "ignore", detached: true });
  process.exit(0);
}

// Clean stale debugging endpoint from an unclean shutdown.
try { fs.rmSync(path.join(PROFILE, "DevToolsActivePort"), { force: true }); } catch {}

const debugPortEnv = process.env.HC_DEBUG_PORT ? Number(process.env.HC_DEBUG_PORT) : 0;
const args = [
  `--user-data-dir=${PROFILE}`,
  `--load-extension=${APP}`,
  `--disable-extensions-except=${APP}`,
  "--enable-unsafe-webgpu",
  "--ignore-gpu-blocklist",
  "--enable-features=WebGPU",
  "--no-first-run",
  "--no-default-browser-check",
  "--window-size=1280,900",
  `--remote-debugging-port=${debugPortEnv}`,
  "about:blank",
];
const logPath = path.join(LOG_DIR, "harmochrono-webgpu.log");
const logFd = fs.openSync(logPath, "a");
const child = spawn(BIN, args, { detached: true, stdio: ["ignore", logFd, logFd] });
child.unref();

async function readPort() {
  if (debugPortEnv) return debugPortEnv;
  const file = path.join(PROFILE, "DevToolsActivePort");
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    try {
      const txt = fs.readFileSync(file, "utf8").trim().split("\n");
      const port = Number(txt[0]);
      if (port > 0) return port;
    } catch {}
    await sleep(150);
  }
  throw new Error("Chrome 未写出 DevToolsActivePort（启动失败）");
}

async function waitJson(url, until, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      const data = await res.json();
      if (!until || until(data)) return data;
    } catch (e) { lastErr = e; }
    await sleep(200);
  }
  throw new Error(`等待 ${label} 超时: ${lastErr || ""}`);
}

try {
  const port = await readPort();
  const version = await waitJson(`http://127.0.0.1:${port}/json/version`, null, 10000, "DevTools");
  // Wait until the extension service worker is loaded before navigating to its URL.
  await waitJson(
    `http://127.0.0.1:${port}/json/list`,
    (list) => Array.isArray(list) && list.some((t) => (t.url || "").startsWith(`chrome-extension://${EXT_ID}/`)),
    20000,
    "扩展加载"
  );
  // Open the HarmoChrono panel in a tab using the browser-level CDP endpoint.
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const created = await send("Target.createTarget", { url: URL });
  const targetId = created.result?.targetId;
  if (targetId) await send("Target.activateTarget", { targetId });
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  for (const t of list) {
    if (t.type === "page" && t.url === "about:blank" && t.id !== targetId) {
      await send("Target.closeTarget", { targetId: t.id });
    }
  }
  ws.close();
  process.exit(0);
} catch (e) {
  console.error(String(e?.stack || e));
  process.exit(1);
}
