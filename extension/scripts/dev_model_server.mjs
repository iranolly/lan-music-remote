#!/usr/bin/env node
/**
 * HarmoChrono Studio — Local Dev Model Server (Unpacked Testing Helper).
 *
 * Serves locally exported `.bench_models/*.onnx` files exclusively on 127.0.0.1
 * with precomputed SHA-256 digests so all catalog models can be synced into
 * IndexedDB in 1 click from the Side Panel Model Drawer.
 *
 * Usage:
 *   node scripts/dev_model_server.mjs [--port=18420]
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { MODEL_CATALOG } from "../models/model_registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const BENCH_DIR = path.join(EXT_ROOT, ".bench_models");

const portArg = process.argv.slice(2).find((a) => a.startsWith("--port="));
const PORT = Number(portArg ? portArg.split("=")[1] : process.env.PORT || 18420);

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function buildManifest() {
  const models = [];
  if (!fs.existsSync(BENCH_DIR)) return { generatedAt: new Date().toISOString(), models };

  for (const entry of MODEL_CATALOG) {
    const variants = {};
    for (const prec of ["fp32", "fp16"]) {
      const name = entry.precision?.[prec];
      if (!name) continue;
      // Several unrelated models export identically named block graphs.
      const scoped = `${entry.id}--${name}`;
      const fileName = fs.existsSync(path.join(BENCH_DIR, scoped)) ? scoped : name;
      const fullPath = path.join(BENCH_DIR, fileName);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const digest = sha256File(fullPath);
        if (fileName === name && digest !== entry.sha256?.[prec]) continue;
        const stat = fs.statSync(fullPath);
        variants[prec] = {
          fileName,
          url: `/models/${encodeURIComponent(fileName)}`,
          sizeBytes: stat.size,
          sha256: digest,
        };
      }
    }
    if (Object.keys(variants).length > 0) {
      models.push({
        id: entry.id,
        name: entry.name,
        mode: entry.mode,
        kind: entry.kind,
        variants,
      });
    }
  }
  return { generatedAt: new Date().toISOString(), models };
}

console.log(`[DevModelServer] Indexing ${BENCH_DIR} + computing SHA-256...`);
const manifest = buildManifest();
const allowedFiles = new Set();
for (const m of manifest.models) {
  for (const v of Object.values(m.variants)) allowedFiles.add(v.fileName);
}

const server = http.createServer((req, res) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/manifest.json") {
    const body = JSON.stringify(manifest, null, 2);
    res.writeHead(200, {
      ...cors,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  if (urlPath.startsWith("/models/")) {
    const fileName = decodeURIComponent(urlPath.slice("/models/".length));
    if (path.basename(fileName) !== fileName || !allowedFiles.has(fileName)) {
      res.writeHead(404, cors);
      res.end("Model file not found");
      return;
    }
    const fullPath = path.join(BENCH_DIR, fileName);
    const stat = fs.statSync(fullPath);
    res.writeHead(200, {
      ...cors,
      "Content-Type": "application/octet-stream",
      "Content-Length": stat.size,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  res.writeHead(404, cors);
  res.end("Use /manifest.json or /models/<filename>");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[DevModelServer] Listening on http://127.0.0.1:${PORT}`);
  console.log(`[DevModelServer] Ready models (${manifest.models.length}):`);
  for (const m of manifest.models) {
    const precs = Object.entries(m.variants)
      .map(([p, v]) => `${p.toUpperCase()} ${(v.sizeBytes / 1048576).toFixed(1)}MB sha:${v.sha256.slice(0, 8)}`)
      .join(" | ");
    console.log(`  - ${m.id}: ${precs}`);
  }
  console.log(`[DevModelServer] Open HarmoChrono Studio Side Panel -> Settings -> Sync All`);
});
