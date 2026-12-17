'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;

function computeIntegrity(buf) {
  const fullHash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(fullHash);
  } else {
    for (let offset = 0; offset < buf.length; offset += INTEGRITY_BLOCK_SIZE) {
      const slice = buf.subarray(offset, Math.min(buf.length, offset + INTEGRITY_BLOCK_SIZE));
      blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: fullHash,
    blockSize: INTEGRITY_BLOCK_SIZE,
    blocks
  };
}

function readAsarArchive(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const hdr = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, hdr, 0, 16, 0);
    if (bytesRead < 16) {
      throw new Error(`Invalid ASAR header in ${asarPath}`);
    }
    const headerSize = hdr.readUInt32LE(4);
    const jsonLen = hdr.readUInt32LE(12);
    const dataOffset = 8 + headerSize;
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const metadata = JSON.parse(jsonBuf.toString('utf8'));
    return { asarPath, dataOffset, metadata };
  } finally {
    fs.closeSync(fd);
  }
}

function getEntry(metadata, relPath) {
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

function readAsarFile(archive, relPath) {
  const entry = getEntry(archive.metadata, relPath);
  if (!entry || entry.files) {
    throw new Error(`File not found in ASAR: ${relPath}`);
  }
  if (entry.unpacked) {
    throw new Error(`Cannot read unpacked ASAR entry directly: ${relPath}`);
  }
  const fd = fs.openSync(archive.asarPath, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    fs.readSync(fd, buf, 0, entry.size, archive.dataOffset + Number(entry.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function listAsarFiles(archive, dirPath = '') {
  const root = dirPath ? getEntry(archive.metadata, dirPath) : archive.metadata;
  if (!root || !root.files) return [];
  const out = [];
  function walk(node, prefix) {
    for (const [name, child] of Object.entries(node.files)) {
      const next = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, next);
      } else {
        out.push(next);
      }
    }
  }
  walk(root, dirPath ? String(dirPath).replace(/^\/+|\/+$/g, '') : '');
  return out;
}

function setNestedEntry(rootMeta, relPath, entryObj) {
  const parts = String(relPath).replace(/^\/+/, '').split('/').filter(Boolean);
  let cur = rootMeta;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur.files) cur.files = {};
    if (!cur.files[part]) {
      cur.files[part] = { files: {} };
    }
    cur = cur.files[part];
  }
  if (!cur.files) cur.files = {};
  cur.files[parts[parts.length - 1]] = entryObj;
}

function cloneTreeStructure(node) {
  if (node.files) {
    const files = {};
    for (const [k, v] of Object.entries(node.files)) {
      files[k] = cloneTreeStructure(v);
    }
    return { files };
  }
  return { ...node };
}

function writePatchedAsar(archive, replacements, outputPath) {
  const newMeta = cloneTreeStructure(archive.metadata);
  const replacementMap = new Map();
  for (const [relPath, content] of Object.entries(replacements)) {
    const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    replacementMap.set(norm, buf);
    setNestedEntry(newMeta, norm, {
      size: buf.length,
      offset: '0',
      integrity: computeIntegrity(buf)
    });
  }

  // Collect packed files in deterministic traversal order and assign new offsets
  const writePlan = [];
  let cursor = 0;
  function planNode(node, prefix) {
    if (node.files) {
      for (const [name, child] of Object.entries(node.files)) {
        planNode(child, prefix ? `${prefix}/${name}` : name);
      }
      return;
    }
    if (node.unpacked || node.link !== undefined) {
      return;
    }
    if (replacementMap.has(prefix)) {
      const buf = replacementMap.get(prefix);
      node.offset = String(cursor);
      node.size = buf.length;
      writePlan.push({ type: 'buffer', buf });
      cursor += buf.length;
    } else {
      const oldOffset = Number(node.offset);
      const size = Number(node.size);
      node.offset = String(cursor);
      writePlan.push({ type: 'copy', oldOffset, size });
      cursor += size;
    }
  }
  planNode(newMeta, '');

  const jsonBuf = Buffer.from(JSON.stringify(newMeta), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const headerSize = 8 + jsonBuf.length + pad;
  const headerBuf = Buffer.alloc(8 + headerSize, 0);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerSize, 4);
  headerBuf.writeUInt32LE(headerSize - 4, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpOutput = `${outputPath}.${process.pid}.tmp`;
  const inFd = fs.openSync(archive.asarPath, 'r');
  const outFd = fs.openSync(tmpOutput, 'w');
  const copyChunk = Buffer.allocUnsafe(1024 * 1024);

  try {
    fs.writeSync(outFd, headerBuf, 0, headerBuf.length);
    for (const item of writePlan) {
      if (item.type === 'buffer') {
        fs.writeSync(outFd, item.buf, 0, item.buf.length);
      } else {
        let remaining = item.size;
        let srcPos = archive.dataOffset + item.oldOffset;
        while (remaining > 0) {
          const toRead = Math.min(remaining, copyChunk.length);
          const n = fs.readSync(inFd, copyChunk, 0, toRead, srcPos);
          if (n <= 0) {
            throw new Error(`Unexpected EOF reading ${archive.asarPath} at ${srcPos}`);
          }
          fs.writeSync(outFd, copyChunk, 0, n);
          srcPos += n;
          remaining -= n;
        }
      }
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }

  fs.renameSync(tmpOutput, outputPath);
  return {
    outputPath,
    headerSize,
    payloadBytes: cursor,
    totalFiles: writePlan.length
  };
}

module.exports = {
  computeIntegrity,
  readAsarArchive,
  readAsarFile,
  listAsarFiles,
  writePatchedAsar
};
