#!/usr/bin/env node
'use strict';

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { buildBridgedAsar } from './prepare-bridged-app.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

const { readAsarArchive, readAsarFile, listAsarFiles } = require('./asar.js');

export const DEFAULT_ALGER_DIR = 'D:\\Program Files\\AlgerMusicPlayer';
export const BACKUP_FILENAME = 'app.asar.official.bak';
export const BRIDGE_MAIN_SERVER_ENTRY = 'out/main/alger-bridge/main-server.js';
export const REQUIRED_BRIDGE_ENTRIES = Object.freeze([
  'out/main/alger-bridge/main-server.js',
  'out/main/alger-bridge/constants.js',
  'out/main/alger-bridge/sanitize.js',
  'out/main/alger-bridge/discovery.js',
  'out/renderer/alger-bridge-renderer.js'
]);

const INTEGRITY_CHECK_ENTRIES = Object.freeze([
  'out/main/index.js',
  'out/preload/index.js',
  'out/renderer/index.html',
  ...REQUIRED_BRIDGE_ENTRIES
]);

export class PatchToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PatchToolError';
    this.code = code;
  }
}

function wrapFsError(err, targetPath) {
  if (err instanceof PatchToolError) return err;
  const code = err && err.code;
  if (code === 'EACCES' || code === 'EPERM') {
    return new PatchToolError(
      'PERMISSION_DENIED',
      `没有权限写入 ${targetPath}。如果 AlgerMusicPlayer 安装在 Program Files 下，请右键“以管理员身份运行”此工具。`
    );
  }
  if (code === 'EBUSY') {
    return new PatchToolError(
      'FILE_BUSY',
      `文件正被占用（${targetPath}），请确认 AlgerMusicPlayer 已完全退出后重试。`
    );
  }
  return err;
}

export function computeFileDigest(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      size += n;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { size, sha256: hash.digest('hex') };
}

function getTreeEntry(metadata, relPath) {
  const parts = String(relPath).replace(/^\/+/, '').split('/').filter(Boolean);
  let cur = metadata;
  for (const part of parts) {
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, part)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

function validateAsarMetadataTree(node, dataOffset, fileSize) {
  if (!node || typeof node !== 'object' || !node.files || typeof node.files !== 'object') {
    throw new Error('ASAR metadata missing root files map');
  }
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const [name, child] of Object.entries(cur.files)) {
      if (!child || typeof child !== 'object') {
        throw new Error(`Invalid ASAR entry for ${name}`);
      }
      if (child.files) {
        stack.push(child);
        continue;
      }
      if (child.unpacked || child.link !== undefined) {
        continue;
      }
      const entrySize = Number(child.size);
      const entryOffset = Number(child.offset);
      if (!Number.isInteger(entrySize) || entrySize < 0 || !Number.isInteger(entryOffset) || entryOffset < 0) {
        throw new Error(`Invalid ASAR offset/size for ${name}`);
      }
      if (dataOffset + entryOffset + entrySize > fileSize) {
        throw new Error(`ASAR entry ${name} exceeds archive file size`);
      }
    }
  }
}

export function validateAsarFile(asarPath) {
  let stat;
  try {
    stat = fs.statSync(asarPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { valid: false, exists: false, error: `文件不存在：${asarPath}` };
    }
    return { valid: false, exists: false, error: err.message };
  }

  if (!stat.isFile()) {
    return { valid: false, exists: false, error: `不是有效文件：${asarPath}` };
  }
  if (stat.size < 16) {
    return { valid: false, exists: true, size: stat.size, error: `ASAR 文件过小或已损坏：${asarPath}` };
  }

  let headerSize;
  let jsonLen;
  const fd = fs.openSync(asarPath, 'r');
  try {
    const hdr = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, hdr, 0, 16, 0);
    if (bytesRead < 16) {
      return { valid: false, exists: true, size: stat.size, error: `无法读取 ASAR 文件头：${asarPath}` };
    }
    const magic = hdr.readUInt32LE(0);
    headerSize = hdr.readUInt32LE(4);
    const payloadSize = hdr.readUInt32LE(8);
    jsonLen = hdr.readUInt32LE(12);
    if (
      magic !== 4 ||
      headerSize < 8 ||
      payloadSize !== headerSize - 4 ||
      jsonLen <= 0 ||
      jsonLen > headerSize - 8 ||
      8 + headerSize > stat.size ||
      16 + jsonLen > stat.size
    ) {
      return { valid: false, exists: true, size: stat.size, error: `ASAR 文件头校验失败：${asarPath}` };
    }
  } finally {
    fs.closeSync(fd);
  }

  try {
    const archive = readAsarArchive(asarPath);
    validateAsarMetadataTree(archive.metadata, archive.dataOffset, stat.size);

    for (const relPath of INTEGRITY_CHECK_ENTRIES) {
      const entry = getTreeEntry(archive.metadata, relPath);
      if (entry && !entry.files && !entry.unpacked && entry.integrity && entry.integrity.hash) {
        const content = readAsarFile(archive, relPath);
        const actualHash = crypto.createHash('sha256').update(content).digest('hex');
        if (actualHash !== entry.integrity.hash) {
          throw new Error(`ASAR integrity mismatch on ${relPath}`);
        }
      }
    }

    const fileList = listAsarFiles(archive);
    const fileSet = new Set(fileList);
    const hasMainServer = fileSet.has(BRIDGE_MAIN_SERVER_ENTRY);
    const hasAllBridgeEntries = REQUIRED_BRIDGE_ENTRIES.every((entry) => fileSet.has(entry));
    const mainInjected =
      fileSet.has('out/main/index.js') &&
      readAsarFile(archive, 'out/main/index.js').toString('utf8').includes('initializeLanRemoteBridge');
    const preloadInjected =
      fileSet.has('out/preload/index.js') &&
      readAsarFile(archive, 'out/preload/index.js').toString('utf8').includes('algerBridge');
    const htmlInjected =
      fileSet.has('out/renderer/index.html') &&
      readAsarFile(archive, 'out/renderer/index.html').toString('utf8').includes('alger-bridge-renderer.js');

    return {
      valid: true,
      exists: true,
      size: stat.size,
      totalFiles: fileList.length,
      patched: hasMainServer,
      bridgeComplete: hasAllBridgeEntries && mainInjected && preloadInjected && htmlInjected,
      error: null
    };
  } catch (err) {
    return {
      valid: false,
      exists: true,
      size: stat.size,
      patched: false,
      bridgeComplete: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

export async function isAlgerProcessRunning(options = {}) {
  if (typeof options.isAlgerRunning === 'function') {
    return Boolean(await options.isAlgerRunning());
  }
  const platform = options.platform || process.platform;
  if (platform !== 'win32') {
    return false;
  }
  const execFn = options.execFileSyncFn || execFileSync;
  const stdout = execFn(
    'tasklist',
    ['/FI', 'IMAGENAME eq AlgerMusicPlayer.exe', '/FO', 'CSV', '/NH'],
    { encoding: 'utf8', windowsHide: true }
  );
  const lines = String(stdout || '').split(/\r?\n/);
  return lines.some((line) => /^(?:"algermusicplayer\.exe",|algermusicplayer\.exe\s+\d+)/i.test(line.trim()));
}

function atomicCopyAndVerify(srcPath, destPath) {
  const dir = path.dirname(destPath);
  const tmpPath = path.join(dir, `${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const srcDigest = computeFileDigest(srcPath);
    fs.copyFileSync(srcPath, tmpPath);
    const tmpDigest = computeFileDigest(tmpPath);
    if (srcDigest.size !== tmpDigest.size || srcDigest.sha256 !== tmpDigest.sha256) {
      throw new PatchToolError('COPY_VERIFY_FAILED', `复制校验失败：${srcPath} -> ${destPath} 大小或哈希不一致。`);
    }
    fs.renameSync(tmpPath, destPath);
    const finalDigest = computeFileDigest(destPath);
    if (srcDigest.size !== finalDigest.size || srcDigest.sha256 !== finalDigest.sha256) {
      throw new PatchToolError('COPY_VERIFY_FAILED', `落盘校验失败：${destPath} 大小或哈希不一致。`);
    }
    return finalDigest;
  } catch (err) {
    throw wrapFsError(err, destPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (_) {}
    }
  }
}

function resolvePaths(algerDirInput) {
  const algerDir = path.resolve(algerDirInput || DEFAULT_ALGER_DIR);
  const resourcesDir = path.join(algerDir, 'resources');
  const appAsarPath = path.join(resourcesDir, 'app.asar');
  const backupAsarPath = path.join(resourcesDir, BACKUP_FILENAME);
  return { algerDir, resourcesDir, appAsarPath, backupAsarPath };
}

export async function getPatchStatus(options = {}) {
  const { algerDir, resourcesDir, appAsarPath, backupAsarPath } = resolvePaths(options.algerDir);
  const processRunning = await isAlgerProcessRunning(options);
  const dirExists = fs.existsSync(algerDir) && fs.statSync(algerDir).isDirectory();
  const resourcesExists = dirExists && fs.existsSync(resourcesDir) && fs.statSync(resourcesDir).isDirectory();

  const appValidation = resourcesExists ? validateAsarFile(appAsarPath) : { valid: false, exists: false, patched: false, bridgeComplete: false, error: null };
  const backupValidation = resourcesExists ? validateAsarFile(backupAsarPath) : { valid: false, exists: false, patched: false, bridgeComplete: false, error: null };

  const appDigest = appValidation.exists ? computeFileDigest(appAsarPath) : null;
  const backupDigest = backupValidation.exists ? computeFileDigest(backupAsarPath) : null;

  return {
    ok: true,
    algerDir,
    dirExists,
    resourcesExists,
    processRunning,
    appAsarPath,
    appAsarExists: Boolean(appValidation.exists),
    appAsarValid: Boolean(appValidation.valid),
    appAsarSize: appDigest ? appDigest.size : null,
    appAsarSha256: appDigest ? appDigest.sha256 : null,
    patched: Boolean(appValidation.valid && appValidation.patched),
    bridgeComplete: Boolean(appValidation.valid && appValidation.bridgeComplete),
    appAsarError: appValidation.valid ? null : appValidation.error || null,
    backupAsarPath,
    backupExists: Boolean(backupValidation.exists),
    backupValid: Boolean(backupValidation.valid),
    backupSize: backupDigest ? backupDigest.size : null,
    backupSha256: backupDigest ? backupDigest.sha256 : null,
    backupError: backupValidation.valid ? null : backupValidation.error || null,
    matchesOfficialBackup: Boolean(
      appDigest &&
      backupDigest &&
      appDigest.size === backupDigest.size &&
      appDigest.sha256 === backupDigest.sha256
    )
  };
}

export async function applyPatch(options = {}) {
  const { algerDir, resourcesDir, appAsarPath, backupAsarPath } = resolvePaths(options.algerDir);

  if (await isAlgerProcessRunning(options)) {
    throw new PatchToolError(
      'PROCESS_RUNNING',
      '检测到 AlgerMusicPlayer 正在运行，请先退出后再应用补丁（本工具不会强制关闭进程）。'
    );
  }

  if (!fs.existsSync(algerDir) || !fs.statSync(algerDir).isDirectory()) {
    throw new PatchToolError('ALGER_DIR_NOT_FOUND', `未找到 AlgerMusicPlayer 安装目录：${algerDir}`);
  }
  if (!fs.existsSync(resourcesDir) || !fs.statSync(resourcesDir).isDirectory()) {
    throw new PatchToolError('RESOURCES_DIR_NOT_FOUND', `未找到 resources 目录：${resourcesDir}`);
  }

  let backupCreated = false;
  let backupDigest = null;
  const backupExists = fs.existsSync(backupAsarPath);

  if (!backupExists) {
    if (!fs.existsSync(appAsarPath)) {
      throw new PatchToolError('APP_ASAR_NOT_FOUND', `未找到 app.asar：${appAsarPath}`);
    }
    const appCheck = validateAsarFile(appAsarPath);
    if (!appCheck.valid) {
      throw new PatchToolError('INVALID_ASAR', `当前 app.asar 不是有效的 ASAR 文件，已拒绝修改：${appCheck.error}`);
    }
    if (appCheck.patched) {
      throw new PatchToolError(
        'ALREADY_PATCHED_NO_BACKUP',
        `检测到当前 app.asar 已打过桥接补丁（存在 ${BRIDGE_MAIN_SERVER_ENTRY}），但缺少官方备份 ${BACKUP_FILENAME}。为避免覆盖备份已拒绝操作，请先还原官方 app.asar 后再重试。`
      );
    }

    backupDigest = atomicCopyAndVerify(appAsarPath, backupAsarPath);
    backupCreated = true;
  } else {
    const backupCheck = validateAsarFile(backupAsarPath);
    if (!backupCheck.valid) {
      throw new PatchToolError(
        'INVALID_BACKUP_ASAR',
        `官方备份文件 ${backupAsarPath} 已损坏或不是有效 ASAR，已拒绝修改原文件：${backupCheck.error}`
      );
    }
    backupDigest = computeFileDigest(backupAsarPath);
  }

  const tmpBridgedPath = path.join(resourcesDir, `app.asar.bridged.${process.pid}.${Date.now()}.tmp`);
  try {
    const buildResult = buildBridgedAsar({
      inputAsar: backupAsarPath,
      outputAsar: tmpBridgedPath
    });

    const bridgedCheck = validateAsarFile(tmpBridgedPath);
    if (!bridgedCheck.valid || !bridgedCheck.patched || !bridgedCheck.bridgeComplete) {
      throw new PatchToolError(
        'BRIDGED_ASAR_INVALID',
        `生成的桥接 app.asar 校验未通过，未替换原文件：${bridgedCheck.error || '缺少桥接文件或注入锚点'}`
      );
    }

    try {
      fs.renameSync(tmpBridgedPath, appAsarPath);
    } catch (err) {
      throw wrapFsError(err, appAsarPath);
    }

    const appDigest = computeFileDigest(appAsarPath);
    return {
      ok: true,
      action: 'apply',
      algerDir,
      appAsarPath,
      backupAsarPath,
      backupCreated,
      backupSize: backupDigest.size,
      backupSha256: backupDigest.sha256,
      appAsarSize: appDigest.size,
      appAsarSha256: appDigest.sha256,
      totalFiles: buildResult.totalFiles,
      patched: true,
      bridgeComplete: true
    };
  } catch (err) {
    if (backupCreated && fs.existsSync(backupAsarPath)) {
      try {
        fs.unlinkSync(backupAsarPath);
      } catch (_) {}
    }
    throw wrapFsError(err, appAsarPath);
  } finally {
    if (fs.existsSync(tmpBridgedPath)) {
      try {
        fs.unlinkSync(tmpBridgedPath);
      } catch (_) {}
    }
  }
}

export async function restorePatch(options = {}) {
  const { algerDir, resourcesDir, appAsarPath, backupAsarPath } = resolvePaths(options.algerDir);
  const deleteBackup = Boolean(options.deleteBackup);

  if (await isAlgerProcessRunning(options)) {
    throw new PatchToolError(
      'PROCESS_RUNNING',
      '检测到 AlgerMusicPlayer 正在运行，请先退出后再恢复官方文件（本工具不会强制关闭进程）。'
    );
  }

  if (!fs.existsSync(algerDir) || !fs.statSync(algerDir).isDirectory()) {
    throw new PatchToolError('ALGER_DIR_NOT_FOUND', `未找到 AlgerMusicPlayer 安装目录：${algerDir}`);
  }
  if (!fs.existsSync(resourcesDir) || !fs.statSync(resourcesDir).isDirectory()) {
    throw new PatchToolError('RESOURCES_DIR_NOT_FOUND', `未找到 resources 目录：${resourcesDir}`);
  }
  if (!fs.existsSync(backupAsarPath)) {
    throw new PatchToolError(
      'BACKUP_NOT_FOUND',
      `未找到官方备份文件：${backupAsarPath}，无法恢复。`
    );
  }

  const backupCheck = validateAsarFile(backupAsarPath);
  if (!backupCheck.valid) {
    throw new PatchToolError(
      'INVALID_BACKUP_ASAR',
      `官方备份文件 ${backupAsarPath} 无效或已损坏，已拒绝覆盖当前 app.asar：${backupCheck.error}`
    );
  }

  const restoredDigest = atomicCopyAndVerify(backupAsarPath, appAsarPath);
  if (deleteBackup) {
    try {
      fs.unlinkSync(backupAsarPath);
    } catch (err) {
      throw wrapFsError(err, backupAsarPath);
    }
  }

  return {
    ok: true,
    action: 'restore',
    algerDir,
    appAsarPath,
    backupAsarPath,
    backupDeleted: deleteBackup,
    restoredSize: restoredDigest.size,
    restoredSha256: restoredDigest.sha256
  };
}

function parseCliArgs(argv) {
  const args = {
    mode: null,
    algerDir: DEFAULT_ALGER_DIR,
    json: false,
    deleteBackup: false,
    help: false
  };
  const modes = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') {
      modes.push('apply');
    } else if (a === '--restore') {
      modes.push('restore');
    } else if (a === '--status') {
      modes.push('status');
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--delete-backup') {
      args.deleteBackup = true;
    } else if (a === '--alger-dir') {
      if (!argv[i + 1]) {
        throw new PatchToolError('INVALID_ARGS', '--alger-dir 缺少目录参数');
      }
      args.algerDir = argv[++i];
    } else if (a === '--help' || a === '-h') {
      args.help = true;
    } else {
      throw new PatchToolError('INVALID_ARGS', `未知参数：${a}`);
    }
  }
  if (modes.length > 1) {
    throw new PatchToolError('INVALID_ARGS', '--apply、--restore、--status 不能同时使用');
  }
  args.mode = modes[0] || null;
  return args;
}

function printUsage() {
  console.log(
    'AlgerMusicPlayer 桥接补丁安装与回滚工具\n\n' +
    '用法：\n' +
    '  node alger-bridge/install-patch.mjs --apply [--alger-dir "D:\\Program Files\\AlgerMusicPlayer"] [--json]\n' +
    '  node alger-bridge/install-patch.mjs --restore [--alger-dir "D:\\Program Files\\AlgerMusicPlayer"] [--delete-backup] [--json]\n' +
    '  node alger-bridge/install-patch.mjs --status [--alger-dir "D:\\Program Files\\AlgerMusicPlayer"] [--json]\n'
  );
}

function formatHumanStatus(status) {
  const lines = [
    `安装目录：${status.algerDir}（${status.dirExists ? '存在' : '不存在'}）`,
    `进程状态：${status.processRunning ? 'AlgerMusicPlayer.exe 正在运行' : '未运行'}`,
    `当前 app.asar：${status.appAsarExists ? (status.appAsarValid ? '存在且格式合法' : `存在但无效（${status.appAsarError}）`) : '不存在'}`,
    `桥接状态：${status.patched ? (status.bridgeComplete ? '已打桥接补丁（完整）' : '已打桥接补丁（部分文件缺失）') : '未打桥接补丁'}`,
    `官方备份（${BACKUP_FILENAME}）：${status.backupExists ? (status.backupValid ? '存在且格式合法' : `存在但无效（${status.backupError}）`) : '不存在'}`
  ];
  if (status.appAsarSha256) {
    lines.push(`当前 app.asar SHA-256：${status.appAsarSha256}（${status.appAsarSize} 字节）`);
  }
  if (status.backupSha256) {
    lines.push(`官方备份 SHA-256：${status.backupSha256}（${status.backupSize} 字节）`);
  }
  return lines.join('\n');
}

export async function runCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    console.error(err.message);
    printUsage();
    return 1;
  }

  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.mode) {
    printUsage();
    return 1;
  }

  try {
    if (args.mode === 'status') {
      const status = await getPatchStatus({ algerDir: args.algerDir });
      if (args.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(formatHumanStatus(status));
      }
      return 0;
    }

    if (args.mode === 'apply') {
      const res = await applyPatch({ algerDir: args.algerDir });
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log('已成功应用 AlgerMusicPlayer 局域网遥控桥接补丁！');
        console.log(`安装目录：${res.algerDir}`);
        console.log(
          res.backupCreated
            ? `已创建并校验官方备份：${res.backupAsarPath}（SHA-256: ${res.backupSha256}）`
            : `已复用现有官方备份：${res.backupAsarPath}（SHA-256: ${res.backupSha256}）`
        );
        console.log(`已更新桥接包：${res.appAsarPath}（${res.totalFiles} 个文件，SHA-256: ${res.appAsarSha256}）`);
        console.log('现在可以启动 AlgerMusicPlayer，再运行 start.cmd 开始遥控。');
      }
      return 0;
    }

    if (args.mode === 'restore') {
      const res = await restorePatch({
        algerDir: args.algerDir,
        deleteBackup: args.deleteBackup
      });
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log('已成功将 AlgerMusicPlayer 恢复为官方原版 app.asar！');
        console.log(`恢复文件：${res.appAsarPath}（${res.restoredSize} 字节，SHA-256: ${res.restoredSha256}）`);
        console.log(
          res.backupDeleted
            ? '已按 --delete-backup 参数清理官方备份文件。'
            : `已保留官方备份文件以便随时切换：${res.backupAsarPath}`
        );
      }
      return 0;
    }
  } catch (err) {
    const code = err instanceof PatchToolError ? err.code : 'UNKNOWN_ERROR';
    const message = err && err.message ? err.message : String(err);
    if (args.json) {
      console.error(JSON.stringify({ ok: false, code, error: message }, null, 2));
    } else {
      console.error(`操作失败：${message}`);
    }
    return 1;
  }

  return 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  runCli().then((code) => {
    process.exit(code);
  });
}
