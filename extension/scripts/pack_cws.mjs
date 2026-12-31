#!/usr/bin/env node
/**
 * HarmoChrono Studio — Chrome Web Store Package Builder & Policy Validator.
 *
 * Builds `dist/harmochrono-studio-v<version>.zip` containing ONLY production
 * extension assets (bundled ORT JS/WASM, zero external CDN URLs, zero .onnx weights,
 * zero tests/dev scripts/node_modules).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(EXT_ROOT, "dist");

const INCLUDE_FILES = ["manifest.json", "PRIVACY.md", "ONNXRUNTIME-LICENSE.txt"];
const INCLUDE_DIRS = [
  "_locales",
  "background",
  "offscreen",
  "audio",
  "workers",
  "models",
  "sidepanel",
  "assets",
  "vendor/ort",
];

const REQUIRED_ORT_FILES = [
  "vendor/ort/ort.webgpu.bundle.min.mjs",
  "vendor/ort/ort-wasm-simd-threaded.jsep.mjs",
  "vendor/ort/ort-wasm-simd-threaded.jsep.wasm",
];

const CDN_PATTERNS = [
  /cdn\.jsdelivr\.net/i,
  /unpkg\.com/i,
  /cdnjs\.cloudflare\.com/i,
  /esm\.sh/i,
  /skypack\.dev/i,
  /fonts\.googleapis\.com/i,
  /fonts\.gstatic\.com/i,
  /ajax\.googleapis\.com/i,
  /<script[^>]+src=["']https?:\/\//i,
  /<link[^>]+href=["']https?:\/\//i,
];

function walkDir(relDir, out) {
  const absDir = path.join(EXT_ROOT, relDir);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Required directory missing: ${relDir}`);
  }
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const rel = path.posix.join(relDir.replace(/\\/g, "/"), ent.name);
    if (ent.isDirectory()) {
      walkDir(rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
}

function main() {
  const manifestPath = path.join(EXT_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  }
  const version = manifest.version;
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "package.json"), "utf8"));
  if (!version || version !== pkg.version) throw new Error("Extension and package versions must match");

  const files = [];
  for (const f of INCLUDE_FILES) {
    const abs = path.join(EXT_ROOT, f);
    if (!fs.existsSync(abs)) throw new Error(`Missing required file: ${f}`);
    files.push(f);
  }
  for (const d of INCLUDE_DIRS) {
    walkDir(d, files);
  }

  const fileSet = new Set(files);

  // 1. Assert zero .onnx, .bench_models, .map, or media dumps bundled
  for (const rel of files) {
    const lower = rel.toLowerCase();
    if (
      lower.endsWith(".onnx") ||
      lower.includes(".bench_models") ||
      lower.endsWith(".map") ||
      lower.endsWith(".wav") ||
      lower.endsWith(".mp3")
    ) {
      throw new Error(`Policy violation: forbidden artifact in package list: ${rel}`);
    }
  }

  // 2. Verify manifest referenced assets exist in package
  const manifestRefs = [
    manifest.background?.service_worker,
    manifest.side_panel?.default_path,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
  ].filter(Boolean);
  for (const ref of manifestRefs) {
    if (!fileSet.has(ref)) {
      throw new Error(`Manifest references missing packaged file: ${ref}`);
    }
  }

  // 3. Verify bundled local ORT files exist
  for (const ortFile of REQUIRED_ORT_FILES) {
    if (!fileSet.has(ortFile)) {
      throw new Error(`Missing bundled ORT runtime file: ${ortFile} (run npm run sync-ort)`);
    }
  }

  // 4. Scan all packaged source files for forbidden external CDN URLs or .bench_models paths
  const scanExts = new Set([".html", ".js", ".mjs", ".css", ".json"]);
  let rawBytes = 0;
  for (const rel of files) {
    const abs = path.join(EXT_ROOT, rel);
    rawBytes += fs.statSync(abs).size;
    const ext = path.extname(rel).toLowerCase();
    if (!scanExts.has(ext) || rel.startsWith("vendor/")) continue;
    const txt = fs.readFileSync(abs, "utf8");
    for (const pat of CDN_PATTERNS) {
      if (pat.test(txt)) {
        throw new Error(`Policy violation: external CDN/remote code pattern (${pat}) found in ${rel}`);
      }
    }
    if (/\.bench_models/i.test(txt)) {
      throw new Error(`Policy violation: .bench_models reference found in packaged file ${rel}`);
    }
  }

  // 5. Syntax-check every packaged non-vendor JS/MJS file
  for (const rel of files) {
    if ((rel.endsWith(".js") || rel.endsWith(".mjs")) && !rel.startsWith("vendor/")) {
      execFileSync(process.execPath, ["--check", path.join(EXT_ROOT, rel)], { stdio: "pipe" });
    }
  }

  // 6. Build clean Chrome Web Store ZIP-9
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const zipName = `harmochrono-studio-v${version}.zip`;
  const zipPath = path.join(DIST_DIR, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  execFileSync("zip", ["-9", "-q", zipPath, ...files], { cwd: EXT_ROOT, stdio: "inherit" });

  // 7. Verify archive contents independently via python zipfile
  const verifyPy = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    names = zf.namelist()
    bad = [n for n in names if n.lower().endswith('.onnx') or '.bench_models' in n or 'node_modules' in n or n.startswith('tests/')]
    if bad:
        raise SystemExit(f"Forbidden entries in ZIP: {bad}")
    if zf.testzip() is not None:
        raise SystemExit("Corrupt CRC in ZIP")
    print(json.dumps({"count": len(names), "uncompressed": sum(i.file_size for i in zf.infolist())}))
`;
  const verified = JSON.parse(execFileSync("python3", ["-c", verifyPy, zipPath], { encoding: "utf8" }).trim());
  const zipBytes = fs.statSync(zipPath).size;
  const zipMb = zipBytes / (1024 * 1024);
  const rawMb = rawBytes / (1024 * 1024);

  if (zipMb > 15.0) {
    throw new Error(`CWS package exceeds 15 MB budget: ${zipMb.toFixed(2)} MB`);
  }

  console.log("=== HarmoChrono Studio CWS Package Built & Verified ===");
  console.log(`  Output:        ${zipPath}`);
  console.log(`  Version:       ${version} (Manifest V3)`);
  console.log(`  Files:         ${verified.count} packaged files`);
  console.log(`  Uncompressed:  ${rawMb.toFixed(2)} MB (${rawBytes.toLocaleString()} bytes)`);
  console.log(`  ZIP-9 Size:    ${zipMb.toFixed(2)} MB (${zipBytes.toLocaleString()} bytes)`);
  console.log(`  Checks:        PASS (0 CDN URLs, 0 .onnx weights, 0 .bench_models, valid CRC, all JS syntax OK)`);
}

main();
