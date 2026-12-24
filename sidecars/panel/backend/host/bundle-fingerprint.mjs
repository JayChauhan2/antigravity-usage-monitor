/**
 * @fileoverview 只读流式宿主 Bundle 指纹与内嵌 Feature Flags 探测器 (`bundle-fingerprint.mjs`)。
 *
 * 设计约束（遵循 `sidecar-memory-audit`）：
 * 1. 严禁修改宿主安装目录任何文件，仅做只读 `statSync` 与分块扫描；
 * 2. 以 `(path, mtimeMs, size)` 做有界缓存（上限 12 项），常规后台巡检零磁盘读、零堆内存增长；
 * 3. 对 `language_server.exe`（60~120 MB）与 IDE `main.js` 采用 256 KiB 滑动窗口 `readSync` 分块扫描，
 *    直接从 PKZIP Local File Header 读取内嵌 `main.js` / `index.html` 的 `CRC32` 与字节大小，无需解压，
 *    并提取内嵌 JSONC 特性开关表（如 `project-4k-mode-copy`、`agy-featured-plugins`）的键名与摘要指纹。
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getAntigravityAppStoragePaths } from '../core/paths.mjs';

const HBF_CHUNK_BYTES = 256 * 1024;
const HBF_OVERLAP_BYTES = 1024;
const HBF_YIELD_EVERY_CHUNKS = 16;
const HBF_DIRECT_READ_MAX_BYTES = 512 * 1024;
const HBF_JSONC_MAX_SLICE_BYTES = 256 * 1024;
const HBF_APP_STORAGE_MAX_BYTES = 2 * 1024 * 1024;
const HBF_MARKETPLACE_MAX_BYTES = 2 * 1024 * 1024;
const HBF_BUILTIN_TEXT_MAX_BYTES = 256 * 1024;
const HBF_MAX_FLAG_FULL_VALUE_CHARS = 32 * 1024;
const HBF_MEMO_MAX_ENTRIES = 28;

const HBF_TARGET_ZIP_ENTRIES = new Set([
  'main.js',
  'index.html',
  'page_agent_bundle.js',
  'page_facade_bundle.js',
]);

const HBF_JSONC_ANCHORS = [
  '"project-4k-mode-copy"',
  '"agy-onboarding-personas"',
  '"agy-featured-plugins"',
];

const HBF_SENSITIVE_STORAGE_KEY_RE =
  /(?:token|secret|password|credential|oauth|auth|cookie|session|api[_-]?key|email|account)/i;
const HBF_UUID_SUFFIX_KEY_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const hbfFileMemo = new Map();
let hbfChunkFsPromise = null;

function hbfNormalizePathKey(rawPath, platform = process.platform) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  return platform === 'win32'
    ? clean.replace(/\//g, '\\').toLowerCase()
    : clean.replace(/\/+$/, '') || '/';
}

function hbfGetMemo(key, sig) {
  const hit = hbfFileMemo.get(key);
  if (!hit || hit.sig !== sig) return null;
  hbfFileMemo.delete(key);
  hbfFileMemo.set(key, hit);
  return hit.value;
}

function hbfSetMemo(key, sig, value) {
  if (hbfFileMemo.has(key)) hbfFileMemo.delete(key);
  while (hbfFileMemo.size >= HBF_MEMO_MAX_ENTRIES) {
    const oldest = hbfFileMemo.keys().next().value;
    if (oldest === undefined) break;
    hbfFileMemo.delete(oldest);
  }
  hbfFileMemo.set(key, { sig, value });
}

export function clearHostBundleFingerprintMemo() {
  hbfFileMemo.clear();
}

async function hbfLoadChunkFsOps(customFsOps = null) {
  if (
    customFsOps &&
    typeof customFsOps.openSync === 'function' &&
    typeof customFsOps.readSync === 'function' &&
    typeof customFsOps.closeSync === 'function'
  ) {
    return customFsOps;
  }
  if (!hbfChunkFsPromise) {
    hbfChunkFsPromise = import('node:fs')
      .then((mod) => {
        const fsMod = mod?.default || mod;
        if (
          typeof fsMod?.openSync === 'function' &&
          typeof fsMod?.readSync === 'function' &&
          typeof fsMod?.closeSync === 'function'
        ) {
          return {
            openSync: fsMod.openSync,
            readSync: fsMod.readSync,
            closeSync: fsMod.closeSync,
          };
        }
        return null;
      })
      .catch(() => null);
  }
  return hbfChunkFsPromise;
}

export function stripHostEmbeddedJsonc(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function hbfCanonicalDigest(val) {
  const json = JSON.stringify(val);
  const hash12 = createHash('sha256').update(String(json ?? '')).digest('hex').slice(0, 12);
  if (typeof val === 'boolean') {
    return `bool:${val ? 'true' : 'false'}`;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return `num:${val}`;
  }
  if (val === null) {
    return 'null';
  }
  if (typeof val === 'string') {
    const singleLine = val.replace(/\s+/g, ' ').trim();
    if (singleLine.length <= 64 && singleLine === val) {
      return `str:${val}`;
    }
    return `str(${val.length})#${hash12}:${singleLine.slice(0, 44)}`;
  }
  if (Array.isArray(val)) {
    return `arr[${val.length}]#${hash12}`;
  }
  if (val && typeof val === 'object') {
    const keys = Object.keys(val);
    const previewKeys = keys.slice(0, 3).join(',');
    return `obj{${keys.length}}#${hash12}${previewKeys ? `:${previewKeys.slice(0, 42)}` : ''}`;
  }
  return hash12;
}

function hbfExtractFlagsFromJsonSlice(rawSlice, flagsOut, flagValuesOut = null) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = 0; i < rawSlice.length; i += 1) {
    const ch = rawSlice[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end <= 0) return;
  try {
    const parsed = JSON.parse(stripHostEmbeddedJsonc(rawSlice.slice(0, end)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const baseSection =
      parsed.base && typeof parsed.base === 'object' && !Array.isArray(parsed.base)
        ? parsed.base
        : parsed;
    for (const [flagKey, flagVal] of Object.entries(baseSection)) {
      const cleanKey = String(flagKey || '').trim();
      if (!cleanKey || cleanKey.length > 140) continue;
      flagsOut[cleanKey] = hbfCanonicalDigest(flagVal);
      if (flagValuesOut) {
        const fullStr =
          typeof flagVal === 'string' ? flagVal : (JSON.stringify(flagVal) ?? 'null');
        if (fullStr.length <= HBF_MAX_FLAG_FULL_VALUE_CHARS) {
          flagValuesOut[cleanKey] = fullStr;
        }
      }
    }
  } catch {
    // 忽略损坏或非配置 JSON 片段
  }
}

function hbfScanBufferForZipAndFlags(buf, { readSliceAt = null, totalSize = buf.length, baseOffset = 0, zipEntriesMap, anchorOffsets, jsonBaseOffsets }) {
  const pk0 = 0x50;
  const pk1 = 0x4b;
  const pk2 = 0x03;
  const pk3 = 0x04;
  const limit = buf.length - 30;
  for (let pos = 0; pos <= limit; pos += 1) {
    if (
      buf[pos] === pk0 &&
      buf[pos + 1] === pk1 &&
      buf[pos + 2] === pk2 &&
      buf[pos + 3] === pk3
    ) {
      const method = buf.readUInt16LE(pos + 8);
      const crc = buf.readUInt32LE(pos + 14) >>> 0;
      const compSize = buf.readUInt32LE(pos + 18) >>> 0;
      const uncompSize = buf.readUInt32LE(pos + 22) >>> 0;
      const nameLen = buf.readUInt16LE(pos + 26);
      if (
        nameLen > 0 &&
        nameLen <= 160 &&
        (method === 0 || method === 8) &&
        pos + 30 + nameLen <= buf.length
      ) {
        const entryName = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
        if (HBF_TARGET_ZIP_ENTRIES.has(entryName)) {
          const prev = zipEntriesMap.get(entryName);
          if (!prev || uncompSize >= prev.uncompSize) {
            zipEntriesMap.set(entryName, {
              name: `ls:${entryName}`,
              crc32: crc.toString(16).padStart(8, '0'),
              compSize,
              uncompSize,
              method,
            });
          }
        }
      }
    }
  }

  const baseNeedleLf = Buffer.from('{\n  "base":');
  const baseNeedleCrLf = Buffer.from('{\r\n  "base":');
  const baseNeedleCompact = Buffer.from('{"base":');
  for (const needle of [baseNeedleLf, baseNeedleCrLf, baseNeedleCompact]) {
    let idx = 0;
    while ((idx = buf.indexOf(needle, idx)) !== -1) {
      const abs = baseOffset + idx;
      if (jsonBaseOffsets.length < 64 && !jsonBaseOffsets.includes(abs)) {
        jsonBaseOffsets.push(abs);
      }
      idx += needle.length;
    }
  }

  for (const anchor of HBF_JSONC_ANCHORS) {
    const anchorBuf = Buffer.from(anchor, 'utf8');
    let idx = 0;
    while ((idx = buf.indexOf(anchorBuf, idx)) !== -1) {
      const abs = baseOffset + idx;
      if (anchorOffsets.length < 32 && !anchorOffsets.includes(abs)) {
        anchorOffsets.push(abs);
      }
      idx += anchorBuf.length;
    }
  }

  return { totalSize, readSliceAt };
}

export function inspectLsBinaryBuffer(buf) {
  const zipEntriesMap = new Map();
  const anchorOffsets = [];
  const jsonBaseOffsets = [];
  hbfScanBufferForZipAndFlags(buf, {
    totalSize: buf.length,
    baseOffset: 0,
    zipEntriesMap,
    anchorOffsets,
    jsonBaseOffsets,
  });

  const embeddedFlags = {};
  const embeddedFlagValues = {};
  const parsedStarts = new Set();
  jsonBaseOffsets.sort((a, b) => a - b);
  for (const anchorPos of anchorOffsets) {
    let start = -1;
    for (let i = jsonBaseOffsets.length - 1; i >= 0; i -= 1) {
      if (jsonBaseOffsets[i] <= anchorPos && anchorPos - jsonBaseOffsets[i] <= HBF_JSONC_MAX_SLICE_BYTES) {
        start = jsonBaseOffsets[i];
        break;
      }
    }
    if (start < 0 || parsedStarts.has(start)) continue;
    parsedStarts.add(start);
    const slice = buf
      .subarray(start, Math.min(buf.length, start + HBF_JSONC_MAX_SLICE_BYTES))
      .toString('utf8');
    hbfExtractFlagsFromJsonSlice(slice, embeddedFlags, embeddedFlagValues);
  }

  return {
    assets: Array.from(zipEntriesMap.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    embeddedFlags,
    embeddedFlagValues,
  };
}

function hbfYieldEventLoop() {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

async function hbfInspectLsBinaryFile(filePath, sizeBytes, { readFn = readFileSync, fsOps = null } = {}) {
  if (sizeBytes <= HBF_DIRECT_READ_MAX_BYTES) {
    const raw = readFn(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
    return inspectLsBinaryBuffer(buf);
  }
  const chunkFs = await hbfLoadChunkFsOps(fsOps);
  if (!chunkFs) {
    return { assets: [], embeddedFlags: {}, embeddedFlagValues: {} };
  }

  const zipEntriesMap = new Map();
  const anchorOffsets = [];
  const jsonBaseOffsets = [];
  const windowBuf = Buffer.allocUnsafe(HBF_CHUNK_BYTES + HBF_OVERLAP_BYTES);
  const fd = chunkFs.openSync(filePath, 'r');
  try {
    let offset = 0;
    let carryBytes = 0;
    let chunkCount = 0;
    while (offset < sizeBytes) {
      const toRead = Math.min(HBF_CHUNK_BYTES, sizeBytes - offset);
      const bytesRead = chunkFs.readSync(fd, windowBuf, carryBytes, toRead, offset);
      if (bytesRead <= 0) break;
      const validLen = carryBytes + bytesRead;
      const baseOffset = offset - carryBytes;
      hbfScanBufferForZipAndFlags(windowBuf.subarray(0, validLen), {
        totalSize: sizeBytes,
        baseOffset,
        zipEntriesMap,
        anchorOffsets,
        jsonBaseOffsets,
      });
      offset += bytesRead;
      carryBytes = Math.min(HBF_OVERLAP_BYTES, validLen);
      if (carryBytes > 0 && offset < sizeBytes) {
        windowBuf.copy(windowBuf, 0, validLen - carryBytes, validLen);
      }
      chunkCount += 1;
      if (chunkCount % HBF_YIELD_EVERY_CHUNKS === 0 && offset < sizeBytes) {
        await hbfYieldEventLoop();
      }
    }

    const embeddedFlags = {};
    const embeddedFlagValues = {};
    const parsedStarts = new Set();
    jsonBaseOffsets.sort((a, b) => a - b);
    for (const anchorPos of anchorOffsets) {
      let start = -1;
      for (let i = jsonBaseOffsets.length - 1; i >= 0; i -= 1) {
        if (
          jsonBaseOffsets[i] <= anchorPos &&
          anchorPos - jsonBaseOffsets[i] <= HBF_JSONC_MAX_SLICE_BYTES
        ) {
          start = jsonBaseOffsets[i];
          break;
        }
      }
      if (start < 0 || parsedStarts.has(start)) continue;
      parsedStarts.add(start);
      const sliceLen = Math.min(HBF_JSONC_MAX_SLICE_BYTES, sizeBytes - start);
      if (sliceLen <= 2) continue;
      const sliceBuf = Buffer.allocUnsafe(sliceLen);
      const got = chunkFs.readSync(fd, sliceBuf, 0, sliceLen, start);
      if (got > 2) {
        hbfExtractFlagsFromJsonSlice(
          sliceBuf.subarray(0, got).toString('utf8'),
          embeddedFlags,
          embeddedFlagValues
        );
      }
    }

    return {
      assets: Array.from(zipEntriesMap.values()).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      ),
      embeddedFlags,
      embeddedFlagValues,
    };
  } finally {
    chunkFs.closeSync(fd);
  }
}

async function hbfInspectIdeMainJsFile(filePath, sizeBytes, { readFn = readFileSync, fsOps = null } = {}) {
  const hasher = createHash('sha256');
  if (sizeBytes <= HBF_DIRECT_READ_MAX_BYTES) {
    const raw = readFn(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
    hasher.update(buf);
    return {
      name: 'ide:jetskiAgent/main.js',
      sha256: hasher.digest('hex').slice(0, 16),
      size: buf.length,
    };
  }
  const chunkFs = await hbfLoadChunkFsOps(fsOps);
  if (!chunkFs) {
    return {
      name: 'ide:jetskiAgent/main.js',
      sha256: `stat-${sizeBytes}`,
      size: sizeBytes,
    };
  }
  const chunkBuf = Buffer.allocUnsafe(HBF_CHUNK_BYTES);
  const fd = chunkFs.openSync(filePath, 'r');
  try {
    let offset = 0;
    let chunkCount = 0;
    while (offset < sizeBytes) {
      const toRead = Math.min(HBF_CHUNK_BYTES, sizeBytes - offset);
      const bytesRead = chunkFs.readSync(fd, chunkBuf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      hasher.update(chunkBuf.subarray(0, bytesRead));
      offset += bytesRead;
      chunkCount += 1;
      if (chunkCount % HBF_YIELD_EVERY_CHUNKS === 0 && offset < sizeBytes) {
        await hbfYieldEventLoop();
      }
    }
    return {
      name: 'ide:jetskiAgent/main.js',
      sha256: hasher.digest('hex').slice(0, 16),
      size: sizeBytes,
    };
  } finally {
    chunkFs.closeSync(fd);
  }
}

function hbfInspectAppStorageStructuralKeys(filePath, sizeBytes, { readFn = readFileSync } = {}) {
  if (sizeBytes <= 0 || sizeBytes > HBF_APP_STORAGE_MAX_BYTES) return [];
  try {
    const raw = readFn(filePath, 'utf8');
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const safeKeys = [];
    for (const rawKey of Object.keys(parsed)) {
      const key = String(rawKey || '').trim();
      if (!key || key.length > 120) continue;
      if (HBF_SENSITIVE_STORAGE_KEY_RE.test(key)) continue;
      if (HBF_UUID_SUFFIX_KEY_RE.test(key)) continue;
      safeKeys.push(key);
      if (safeKeys.length >= 80) break;
    }
    safeKeys.sort();
    return safeKeys;
  } catch {
    return [];
  }
}

function hbfInspectBuiltinSilentDrops(
  builtinDir,
  {
    platform = process.platform,
    existsFn = existsSync,
    statFn = statSync,
    readFn = readFileSync,
    bypassMemo = false,
  } = {}
) {
  if (!builtinDir) return null;
  const checksumPath = join(builtinDir, '.checksum');
  const manifestPath = join(builtinDir, '.manifest');
  try {
    const csSt = existsFn(checksumPath) ? statFn(checksumPath, { throwIfNoEntry: false }) : null;
    const mfSt = existsFn(manifestPath) ? statFn(manifestPath, { throwIfNoEntry: false }) : null;
    if (!csSt && !mfSt) return null;
    const csSize = Math.floor(Number(csSt?.size || 0));
    const csMtime = Math.floor(Number(csSt?.mtimeMs || 0));
    const mfSize = Math.floor(Number(mfSt?.size || 0));
    const mfMtime = Math.floor(Number(mfSt?.mtimeMs || 0));
    if (mfSize > HBF_BUILTIN_TEXT_MAX_BYTES || csSize > HBF_BUILTIN_TEXT_MAX_BYTES) return null;

    const memoKey = `builtin:${hbfNormalizePathKey(builtinDir, platform)}`;
    const sig = `${csMtime}|${csSize}|${mfMtime}|${mfSize}`;
    const cached = bypassMemo ? null : hbfGetMemo(memoKey, sig);
    if (cached) return cached;

    let builtinHash = '';
    let contribHash = '';
    if (csSize > 0) {
      const csText = String(readFn(checksumPath, 'utf8') || '');
      for (const line of csText.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k === 'builtin' && v) builtinHash = v.slice(0, 12);
        else if (k === 'contrib' && v) contribHash = v.slice(0, 12);
      }
    }

    const relFiles =
      mfSize > 0
        ? String(readFn(manifestPath, 'utf8') || '')
            .split(/\r?\n/)
            .map((l) => l.trim().replace(/\\/g, '/'))
            .filter(Boolean)
        : [];

    const groups = new Map();
    for (const rel of relFiles) {
      if (rel === 'keep.txt' || rel === 'contrib/keep.txt') continue;
      let groupId = '';
      let entryRel = '';
      if (rel.startsWith('skills/')) {
        const seg = rel.split('/')[1] || '';
        if (seg) {
          groupId = `skill:${seg}`;
          entryRel = `skills/${seg}/SKILL.md`;
        }
      } else if (rel.startsWith('contrib/skills/')) {
        const seg = rel.split('/')[2] || '';
        if (seg) {
          groupId = `contrib:${seg}`;
          entryRel = `contrib/skills/${seg}/SKILL.md`;
        }
      } else if (rel.startsWith('plugins/')) {
        const seg = rel.split('/')[1] || '';
        if (seg) {
          groupId = `plugin:${seg}`;
          entryRel = `plugins/${seg}/plugin.json`;
        }
      }
      if (!groupId) continue;
      const cur = groups.get(groupId) || { count: 0, entryRel };
      cur.count += 1;
      groups.set(groupId, cur);
    }

    const items = {};
    for (const [groupId, info] of Array.from(groups.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      let hash8 = '';
      if (info.entryRel) {
        try {
          const entryFull = join(builtinDir, ...info.entryRel.split('/'));
          if (existsFn(entryFull)) {
            const eSt = statFn(entryFull, { throwIfNoEntry: false });
            if (eSt && eSt.size > 0 && eSt.size <= HBF_BUILTIN_TEXT_MAX_BYTES) {
              const raw = readFn(entryFull);
              hash8 = createHash('sha256')
                .update(Buffer.isBuffer(raw) ? raw : String(raw || ''))
                .digest('hex')
                .slice(0, 8);
            }
          }
        } catch {
          // 忽略单文件瞬态读取异常
        }
      }
      items[groupId] = hash8 ? `${info.count} files · #${hash8}` : `${info.count} files`;
    }

    const result = {
      fileCount: relFiles.length,
      itemCount: Object.keys(items).length,
      builtinHash,
      contribHash,
      items,
    };
    hbfSetMemo(memoKey, sig, result);
    return result;
  } catch {
    return null;
  }
}

function hbfInspectMarketplaceSilentCache(
  marketplaceDir,
  {
    platform = process.platform,
    existsFn = existsSync,
    statFn = statSync,
    readFn = readFileSync,
    readdirFn = readdirSync,
    bypassMemo = false,
  } = {}
) {
  if (!marketplaceDir) return null;
  try {
    const entries = readdirFn(marketplaceDir, { withFileTypes: true });
    const plugins = {};
    let officialCount = 0;
    let partnersCount = 0;
    let otherCount = 0;
    let catalogCount = 0;

    for (const dirent of entries.slice(0, 10)) {
      const subName = typeof dirent === 'string' ? dirent : dirent?.name;
      if (!subName) continue;
      if (typeof dirent === 'object' && typeof dirent.isDirectory === 'function' && !dirent.isDirectory()) {
        continue;
      }
      const jsonPath = join(marketplaceDir, subName, 'marketplace.json');
      if (!existsFn(jsonPath)) continue;
      const st = statFn(jsonPath, { throwIfNoEntry: false });
      const size = Math.floor(Number(st?.size || 0));
      const mtimeMs = Math.floor(Number(st?.mtimeMs || 0));
      if (size <= 0 || size > HBF_MARKETPLACE_MAX_BYTES) continue;

      const memoKey = `mkt:${hbfNormalizePathKey(jsonPath, platform)}`;
      const sig = `${mtimeMs}|${size}`;
      let parsedEntries = bypassMemo ? null : hbfGetMemo(memoKey, sig);
      if (!parsedEntries) {
        const raw = readFn(jsonPath, 'utf8');
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
        parsedEntries = [];
        for (const item of list.slice(0, 400)) {
          if (!item || typeof item !== 'object') continue;
          const slug = String(item.name || item.id || '').trim();
          if (!slug || slug.length > 140) continue;
          const title = String(item.displayName || slug).trim();
          const ver = String(item.version || '').trim();
          parsedEntries.push({
            slug,
            summary: ver ? `${title}@${ver}` : title,
          });
        }
        hbfSetMemo(memoKey, sig, parsedEntries);
      }

      catalogCount += 1;
      const prefix =
        subName === 'antigravity-plugins-official'
          ? 'official'
          : subName === 'antigravity-plugins-partners'
            ? 'partners'
            : subName;
      for (const it of parsedEntries) {
        plugins[`${prefix}/${it.slug}`] = it.summary;
      }
      if (prefix === 'official') officialCount += parsedEntries.length;
      else if (prefix === 'partners') partnersCount += parsedEntries.length;
      else otherCount += parsedEntries.length;
    }

    if (catalogCount === 0) return null;
    return {
      officialCount,
      partnersCount,
      otherCount,
      totalCount: officialCount + partnersCount + otherCount,
      plugins,
    };
  } catch {
    return null;
  }
}

function hbfInspectUpdaterPendingDrop(
  pendingDirs,
  { existsFn = existsSync, statFn = statSync, readFn = readFileSync, readdirFn = readdirSync } = {}
) {
  const installerExtRe = /\.(?:exe|msi|dmg|pkg|zip|appimage|deb|rpm|tar\.gz)$/i;
  for (const dir of Array.isArray(pendingDirs) ? pendingDirs : []) {
    if (!dir) continue;
    try {
      const files = readdirFn(dir);
      if (!Array.isArray(files) || files.length === 0) continue;

      let infoFileName = '';
      let sha512Short = '';
      const infoPath = join(dir, 'update-info.json');
      if (existsFn(infoPath)) {
        try {
          const infoSt = statFn(infoPath, { throwIfNoEntry: false });
          if (infoSt && infoSt.size > 0 && infoSt.size <= 32 * 1024) {
            const raw = readFn(infoPath, 'utf8');
            const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || ''));
            infoFileName = String(parsed?.fileName || parsed?.path || '').trim();
            sha512Short = String(parsed?.sha512 || '').trim().slice(0, 12);
          }
        } catch {
          // 忽略损坏的 update-info.json
        }
      }

      let targetName = '';
      let targetSt = null;
      if (infoFileName && existsFn(join(dir, infoFileName))) {
        targetName = infoFileName;
        targetSt = statFn(join(dir, infoFileName), { throwIfNoEntry: false });
      } else {
        for (const f of files) {
          const name = typeof f === 'string' ? f : f?.name;
          if (!name || !installerExtRe.test(name)) continue;
          const st = statFn(join(dir, name), { throwIfNoEntry: false });
          if (st && st.size > 0 && (!targetSt || st.size > targetSt.size)) {
            targetName = name;
            targetSt = st;
          }
        }
      }

      if (targetName && targetSt && Number(targetSt.size) > 0) {
        return {
          fileName: targetName,
          size: Math.floor(Number(targetSt.size)),
          mtimeMs: Math.floor(Number(targetSt.mtimeMs || 0)),
          sha512Short,
        };
      }
    } catch {
      // 忽略单个待更新目录读取异常
    }
  }
  return null;
}

export function discoverAntigravityHostBundleCandidates({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
} = {}) {
  const lsCandidates = [];
  const ideJsCandidates = [];
  const updaterPendingCandidates = [];
  const explicitLs = String(env?.ANTIGRAVITY_LS_BIN_PATH || '').trim();
  const explicitIdeJs = String(env?.ANTIGRAVITY_IDE_MAIN_JS_PATH || '').trim();
  const explicitBuiltinDir = String(env?.ANTIGRAVITY_BUILTIN_DIR || '').trim();
  const explicitMarketplaceDir = String(env?.ANTIGRAVITY_MARKETPLACE_CACHE_DIR || '').trim();
  const explicitUpdaterPendingDir = String(env?.ANTIGRAVITY_UPDATER_PENDING_DIR || '').trim();
  if (explicitLs) lsCandidates.push(explicitLs);
  if (explicitIdeJs) ideJsCandidates.push(explicitIdeJs);
  if (explicitUpdaterPendingDir) updaterPendingCandidates.push(explicitUpdaterPendingDir);

  if (platform === 'win32') {
    const localAppData = String(env?.LOCALAPPDATA || '').trim() || join(homeDir, 'AppData', 'Local');
    lsCandidates.push(
      join(localAppData, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe'),
      join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe')
    );
    ideJsCandidates.push(
      join(
        localAppData,
        'Programs',
        'Antigravity IDE',
        'resources',
        'app',
        'out',
        'jetskiAgent',
        'main.js'
      )
    );
    updaterPendingCandidates.push(
      join(localAppData, 'antigravity-updater', 'pending'),
      join(localAppData, 'antigravity-ide-updater', 'pending')
    );
  } else if (platform === 'darwin') {
    lsCandidates.push(
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
      join(homeDir, 'Applications', 'Antigravity.app', 'Contents/Resources/bin/language_server')
    );
    ideJsCandidates.push(
      '/Applications/Antigravity IDE.app/Contents/Resources/app/out/jetskiAgent/main.js',
      join(
        homeDir,
        'Applications',
        'Antigravity IDE.app',
        'Contents',
        'Resources',
        'app',
        'out',
        'jetskiAgent',
        'main.js'
      )
    );
    updaterPendingCandidates.push(
      join(homeDir, 'Library', 'Caches', 'antigravity-updater', 'pending'),
      join(homeDir, 'Library', 'Application Support', 'Caches', 'antigravity-updater', 'pending')
    );
  } else {
    const xdgCache = String(env?.XDG_CACHE_HOME || '').trim() || join(homeDir, '.cache');
    lsCandidates.push(
      '/opt/Antigravity/resources/bin/language_server',
      '/usr/share/antigravity/resources/bin/language_server'
    );
    ideJsCandidates.push(
      '/opt/Antigravity IDE/resources/app/out/jetskiAgent/main.js',
      '/usr/share/antigravity-ide/resources/app/out/jetskiAgent/main.js'
    );
    updaterPendingCandidates.push(join(xdgCache, 'antigravity-updater', 'pending'));
  }

  const dedupeExisting = (list) => {
    const seen = new Set();
    const out = [];
    for (const candidate of list) {
      if (!candidate) continue;
      const key = hbfNormalizePathKey(candidate, platform);
      if (!key || seen.has(key)) continue;
      try {
        if (!existsFn(candidate)) continue;
      } catch {
        continue;
      }
      seen.add(key);
      out.push(candidate);
    }
    return out;
  };

  const appStorageCandidates = dedupeExisting(
    getAntigravityAppStoragePaths({ env, platform, homeDir })
  );

  const builtinCandidates = dedupeExisting([
    explicitBuiltinDir,
    join(homeDir, '.gemini', 'antigravity', 'builtin'),
  ]);
  const marketplaceCandidates = dedupeExisting([
    explicitMarketplaceDir,
    join(homeDir, '.gemini', 'antigravity', 'cache', 'marketplaces'),
  ]);

  return {
    lsBinaries: dedupeExisting(lsCandidates),
    ideJsFiles: dedupeExisting(ideJsCandidates),
    appStorageFiles: appStorageCandidates,
    builtinDirs: builtinCandidates,
    marketplaceDirs: marketplaceCandidates,
    updaterPendingDirs: dedupeExisting(updaterPendingCandidates),
  };
}

/**
 * 提取本机 Antigravity Desktop / IDE 宿主 Bundle 指纹、内嵌 Feature Flags 与 `app_storage.json` 结构键。
 *
 * @param {object} [options]
 */
export async function inspectHostBundleFingerprint({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
  statFn = statSync,
  readFn = readFileSync,
  readdirFn = readdirSync,
  fsOps = null,
  bypassMemo = false,
} = {}) {
  const discovered = discoverAntigravityHostBundleCandidates({
    env,
    platform,
    homeDir,
    existsFn,
  });

  const bundles = {};
  const embeddedFlags = {};
  const embeddedFlagValues = {};
  const appStorageKeys = new Set();

  for (const lsPath of discovered.lsBinaries) {
    try {
      const st = statFn(lsPath, { throwIfNoEntry: false });
      const size = Math.floor(Number(st?.size || 0));
      const mtimeMs = Math.floor(Number(st?.mtimeMs || 0));
      if (size <= 0) continue;
      const memoKey = `ls:${hbfNormalizePathKey(lsPath, platform)}`;
      const sig = `${mtimeMs}|${size}`;
      let parsed = bypassMemo ? null : hbfGetMemo(memoKey, sig);
      if (!parsed) {
        parsed = await hbfInspectLsBinaryFile(lsPath, size, { readFn, fsOps });
        hbfSetMemo(memoKey, sig, parsed);
      }
      bundles['desktop:language_server'] = {
        kind: 'desktop_ls',
        size,
        mtimeMs,
        assets: parsed.assets,
      };
      for (const asset of parsed.assets) {
        bundles[asset.name] = {
          kind: 'embedded_zip_asset',
          crc32: asset.crc32,
          uncompSize: asset.uncompSize,
          compSize: asset.compSize,
        };
      }
      for (const [flagKey, digest] of Object.entries(parsed.embeddedFlags || {})) {
        embeddedFlags[flagKey] = digest;
      }
      for (const [flagKey, fullVal] of Object.entries(parsed.embeddedFlagValues || {})) {
        embeddedFlagValues[flagKey] = fullVal;
      }
      break;
    } catch {
      // 忽略单路径无权限或正在被宿主安装器替换时的瞬态读取错误
    }
  }

  for (const ideJsPath of discovered.ideJsFiles) {
    try {
      const st = statFn(ideJsPath, { throwIfNoEntry: false });
      const size = Math.floor(Number(st?.size || 0));
      const mtimeMs = Math.floor(Number(st?.mtimeMs || 0));
      if (size <= 0) continue;
      const memoKey = `ide:${hbfNormalizePathKey(ideJsPath, platform)}`;
      const sig = `${mtimeMs}|${size}`;
      let parsed = bypassMemo ? null : hbfGetMemo(memoKey, sig);
      if (!parsed) {
        parsed = await hbfInspectIdeMainJsFile(ideJsPath, size, { readFn, fsOps });
        hbfSetMemo(memoKey, sig, parsed);
      }
      bundles[parsed.name] = {
        kind: 'ide_js',
        sha256: parsed.sha256,
        size: parsed.size,
        mtimeMs,
      };
      break;
    } catch {
      // 忽略单文件瞬态错误
    }
  }

  for (const storagePath of discovered.appStorageFiles) {
    try {
      const st = statFn(storagePath, { throwIfNoEntry: false });
      const size = Math.floor(Number(st?.size || 0));
      const mtimeMs = Math.floor(Number(st?.mtimeMs || 0));
      if (size <= 0) continue;
      const memoKey = `storage:${hbfNormalizePathKey(storagePath, platform)}`;
      const sig = `${mtimeMs}|${size}`;
      let keys = bypassMemo ? null : hbfGetMemo(memoKey, sig);
      if (!keys) {
        keys = hbfInspectAppStorageStructuralKeys(storagePath, size, { readFn });
        hbfSetMemo(memoKey, sig, keys);
      }
      for (const k of keys) appStorageKeys.add(k);
    } catch {
      // 忽略 app_storage 解析瞬态错误
    }
  }

  const silentBuiltin = discovered.builtinDirs[0]
    ? hbfInspectBuiltinSilentDrops(discovered.builtinDirs[0], {
        platform,
        existsFn,
        statFn,
        readFn,
        bypassMemo,
      })
    : null;
  const silentMarketplace = discovered.marketplaceDirs[0]
    ? hbfInspectMarketplaceSilentCache(discovered.marketplaceDirs[0], {
        platform,
        existsFn,
        statFn,
        readFn,
        readdirFn,
        bypassMemo,
      })
    : null;
  const pendingUpdate = hbfInspectUpdaterPendingDrop(discovered.updaterPendingDirs, {
    existsFn,
    statFn,
    readFn,
    readdirFn,
  });

  return {
    bundles,
    embeddedFlags,
    embeddedFlagValues,
    appStorageKeys: Array.from(appStorageKeys).sort(),
    silentDrops: {
      builtin: silentBuiltin,
      marketplace: silentMarketplace,
      pendingUpdate,
    },
  };
}
