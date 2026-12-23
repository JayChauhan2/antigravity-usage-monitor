/** @fileoverview 本地会话文件、摘要索引、标题与 Swarm 清单来源。 */

import {
  ANNOTATION_DIRS,
  BRAIN_DIR,
  BRAIN_DIRS,
  CONVERSATIONS_DIR,
  CONVERSATION_DIRS,
} from '../core/environment.mjs';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { computeSqliteWalSig, hasBuiltinNodeSqlite } from '../storage/sqlite/client.mjs';
import { createLocalConversationFileSnapshot } from '../sources/conversation-file-snapshot.mjs';
import { extractShortPromptTitle } from '../../shared/prompt-clean.mjs';
import { join } from 'node:path';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { readAnnotationTitleForCascade, readLocalSummaryIndex } from '../storage/sqlite/native-summary.mjs';
import { resolveTranscriptPathInLogsDir } from '../sources/transcript-fallback.mjs';

const CONV_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(db|pb|db-wal)$/i;
const TRANSCRIPT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const brainDirListingMemo = new Map();
export const convDirListingMemo = new Map();
export const annDirListingMemo = new Map();
export const knownExistingTranscriptPaths = new Set();
export const localConversationFileSnapshot = createLocalConversationFileSnapshot();
const localSummaryIndexes = new WeakMap();
const DIR_LISTING_SETTLE_MS = 2500;

export function clearLocalDirListingMemos() {
  brainDirListingMemo.clear();
  convDirListingMemo.clear();
  annDirListingMemo.clear();
}

function readSettledDirEntries(dir, memo, nowScanMs, parseEntry, buildExtra = null) {
  const dirSt = statSync(dir, { throwIfNoEntry: false });
  if (!dirSt || (typeof dirSt.isDirectory === 'function' && !dirSt.isDirectory())) {
    memo.delete(dir);
    return null;
  }
  const mtimeMs = Number(dirSt.mtimeMs || 0);
  const ctimeMs = Number(dirSt.ctimeMs || 0);
  const size = Number(dirSt.size || 0);
  const isSettled = mtimeMs > 0 && nowScanMs - mtimeMs > DIR_LISTING_SETTLE_MS;
  let cached = isSettled ? memo.get(dir) : null;
  if (!cached || cached.mtimeMs !== mtimeMs || cached.ctimeMs !== ctimeMs || cached.size !== size) {
    memo.delete(dir);
    const items = [];
    for (const rawName of readdirSync(dir)) {
      const parsed = parseEntry(String(rawName || ''));
      if (parsed) items.push(parsed);
    }
    cached = { mtimeMs, ctimeMs, size, items, ...(buildExtra ? buildExtra(items) : null) };
    if (isSettled) memo.set(dir, cached);
  }
  return cached;
}

/**
 * 联合扫描本地多端（Desktop / CLI / IDE）的 `conversations` 与 `brain/<id>/.system_generated/logs/transcript.jsonl`，
 * 按小写 `cascadeId` 归并关联磁盘文件路径，并汇报目录可读性与扫描完整性。
 *
 * @returns {{ map: Map<string, string[]>, complete: boolean, readableDirs: Set<string>, readableConversationDirs: Set<string>, brainCascadeIdsByDir: Map<string, Set<string> | null> }}
 */
export function scanLocalConversationFiles() {
  const map = new Map();
  const readableDirs = new Set();
  const readableConversationDirs = new Set();
  let complete = true;
  const nowScanMs = Date.now();
  const convDirs =
    Array.isArray(CONVERSATION_DIRS) && CONVERSATION_DIRS.length > 0
      ? CONVERSATION_DIRS
      : [CONVERSATIONS_DIR];
  for (const dir of convDirs) {
    if (!dir) continue;
    try {
      const cachedConv = readSettledDirEntries(dir, convDirListingMemo, nowScanMs, (name) => {
        const m = name.match(CONV_FILE_RE);
        return m ? [m[1].toLowerCase(), join(dir, name)] : null;
      });
      if (!cachedConv) continue;
      const { items } = cachedConv;
      readableDirs.add(dir);
      readableConversationDirs.add(dir);
      for (let i = 0; i < items.length; i++) {
        const [cascadeId, fullPath] = items[i];
        let list = map.get(cascadeId);
        if (!list) {
          list = [];
          map.set(cascadeId, list);
        }
        list.push(fullPath);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        complete = false;
      }
    }
  }

  const brainDirs =
    Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  const brainCascadeIdsByDir = new Map();
  for (const dir of brainDirs) {
    if (!dir) continue;
    try {
      const cachedListing = readSettledDirEntries(
        dir,
        brainDirListingMemo,
        nowScanMs,
        (rawName) => {
          const name = rawName.trim();
          const cascadeId = name.toLowerCase();
          return TRANSCRIPT_UUID_RE.test(cascadeId) ? { name, cascadeId } : null;
        },
        (items) => ({ cascadeIds: new Set(items.map((x) => x.cascadeId)) })
      );
      if (!cachedListing) {
        brainCascadeIdsByDir.set(dir, null);
        continue;
      }
      brainCascadeIdsByDir.set(dir, cachedListing.cascadeIds);
      readableDirs.add(dir);
      for (const { name, cascadeId } of cachedListing.items) {
        const transcriptPath = join(dir, name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!knownExistingTranscriptPaths.has(transcriptPath)) {
          if (!existsSync(transcriptPath)) continue;
          if (cachedListing.mtimeMs > 0) {
            knownExistingTranscriptPaths.add(transcriptPath);
          }
        }
        if (!map.has(cascadeId)) map.set(cascadeId, []);
        map.get(cascadeId).push(transcriptPath);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        complete = false;
      }
    }
  }

  const annotationDirs = Array.isArray(ANNOTATION_DIRS) ? ANNOTATION_DIRS : [];
  if (annotationDirs.length > 0 && map.size > 0) {
    for (const annDir of annotationDirs) {
      if (!annDir) continue;
      try {
        const cachedAnn = readSettledDirEntries(annDir, annDirListingMemo, nowScanMs, (name) =>
          name.toLowerCase().endsWith('.pbtxt')
            ? [name.slice(0, -6).toLowerCase(), join(annDir, name)]
            : null
        );
        if (!cachedAnn) continue;
        const { items } = cachedAnn;
        for (let i = 0; i < items.length; i++) {
          const [cascadeId, fullPath] = items[i];
          const fileList = map.get(cascadeId);
          if (fileList) fileList.push(fullPath);
        }
      } catch {
        // 忽略注释目录读取异常
      }
    }
  }
  return { map, complete, readableDirs, readableConversationDirs, brainCascadeIdsByDir };
}

export function discoverLocalConversationFiles() {
  return scanLocalConversationFiles().map;
}

export function readConversationMtime(files = [], statSyncFn = statSync) {
  let mtimeMs = 0;
  for (const nameOrPath of files) {
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(nameOrPath)
        ? nameOrPath
        : join(CONVERSATIONS_DIR, nameOrPath);
      const st = statSyncFn(fullPath, { throwIfNoEntry: false });
      if (/\.db-wal$/i.test(fullPath) && Number(st?.size || 0) <= 0) continue;
      mtimeMs = Math.max(mtimeMs, Number(st?.mtimeMs || 0));
    } catch {
      // 轨迹文件可能在目录枚举后被宿主删除。
    }
  }
  return mtimeMs;
}

export const MAX_TRANSCRIPT_MEMO_ENTRIES = 64;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const stepTitleProbeMemo = new Map();
export const MAX_STEP_TITLE_PROBE_MEMO = 2048;
export const swarmManifestMemo = new Map();
export const swarmBoardMemo = new Map();
export let lastKnownLocalLiveCascadeIds = null;

const MAX_SWARM_BOARD_READ_BYTES = 512 * 1024;
const MAX_SWARM_BOARD_ENTRIES = 240;
const SWARM_MENTION_RE = /(?:^|[\s([{"'`:：，。])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;

function findSwarmFilePath(normId, fileName, brainCascadeIdsByDir) {
  const dirs = Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    // 根目录不可读时仍尝试直接读取，只有确认缺失时才跳过。
    const knownIds = brainCascadeIdsByDir?.get(dir);
    if (knownIds === null || (knownIds && !knownIds.has(normId))) continue;
    const candidate = join(dir, normId, '.system_generated', 'swarm', fileName);
    if (!existsSync(candidate)) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

function findSwarmMembersPath(normId, brainCascadeIdsByDir) {
  return findSwarmFilePath(normId, 'members.json', brainCascadeIdsByDir);
}

function parseSwarmBoardTimeMs(rawTime) {
  const clean = String(rawTime || '').trim();
  if (!clean) return 0;
  const isoLike = clean.includes('T') ? clean : clean.replace(' ', 'T');
  const ms = Date.parse(isoLike);
  return Number.isFinite(ms) ? ms : 0;
}

function extractSwarmBoardMentions(text, senderHandle) {
  const raw = String(text || '');
  if (!raw || !raw.includes('@')) return [];
  const seen = new Set();
  const out = [];
  SWARM_MENTION_RE.lastIndex = 0;
  let match;
  while ((match = SWARM_MENTION_RE.exec(raw)) !== null) {
    const handle = String(match[1] || '').trim().toLowerCase();
    if (!handle || handle === senderHandle || handle === 'all' || seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
    if (out.length >= 4) break;
  }
  return out;
}

function formatSwarmBoardSnippet(rawText) {
  const clean = String(rawText || '')
    .replace(/^(?:\s*@[a-z0-9][a-z0-9_-]{0,23}\s*)+/i, '')
    .replace(/[`#*_>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 180 ? `${clean.slice(0, 179)}…` : clean;
}

/**
 * 按会话 ID 读取本地 `brain/<cascadeId>/.system_generated/swarm/board.jsonl` 蜂群留言板摘要
 * （有界尾部读取 + `mtimeMs + size` 缓存），供调用明细分支导轨还原工蜂间的 `#seq` / `@mention` 关系。
 *
 * @param {string} cascadeId
 * @param {Map<string, Set<string> | null>} [brainCascadeIdsByDir]
 * @returns {{ sig: string, entries: Array<{ seq: number, agent: string, targets: string[], timeMs: number, kind: string, channel: string, snippet: string }> } | null}
 */
export function readSwarmBoardForCascade(cascadeId, brainCascadeIdsByDir) {
  if (!cascadeId) return null;
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return null;
  const boardPath = findSwarmFilePath(normId, 'board.jsonl', brainCascadeIdsByDir);
  if (!boardPath) {
    swarmBoardMemo.delete(normId);
    return null;
  }
  try {
    const st = statSync(boardPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    if (size <= 0) {
      swarmBoardMemo.delete(normId);
      return null;
    }
    const cached = swarmBoardMemo.get(normId);
    if (
      cached &&
      cached.path === boardPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size
    ) {
      return cached.board;
    }
    let raw = '';
    if (size <= MAX_SWARM_BOARD_READ_BYTES) {
      raw = readFileSync(boardPath, 'utf8');
    } else {
      const fd = openSync(boardPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(MAX_SWARM_BOARD_READ_BYTES);
        const bytesRead = readSync(fd, buf, 0, MAX_SWARM_BOARD_READ_BYTES, size - MAX_SWARM_BOARD_READ_BYTES);
        const slice = buf.subarray(0, bytesRead).toString('utf8');
        const nl = slice.indexOf('\n');
        raw = nl >= 0 ? slice.slice(nl + 1) : '';
      } finally {
        closeSync(fd);
      }
    }
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const tailLines = lines.length > MAX_SWARM_BOARD_ENTRIES
      ? lines.slice(lines.length - MAX_SWARM_BOARD_ENTRIES)
      : lines;
    const entries = [];
    for (const line of tailLines) {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const agent = String(item.agent || '').replace(/^@+/, '').trim().toLowerCase();
      if (!agent) continue;
      const seq = Number(item.seq || 0);
      const text = String(item.text || '');
      const kind = String(item.kind || '').trim().toLowerCase();
      const rawTargets = extractSwarmBoardMentions(text, agent);
      const targets = kind === 'brief' && rawTargets.length > 1 ? rawTargets.slice(0, 1) : rawTargets;
      entries.push({
        seq: Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0,
        agent,
        targets,
        timeMs: parseSwarmBoardTimeMs(item.time),
        kind,
        channel: String(item.channel || '').replace(/^#+/, '').trim().toLowerCase(),
        snippet: formatSwarmBoardSnippet(text),
      });
    }
    const board = entries.length > 0 ? { sig: `${mtimeMs}:${size}`, entries } : null;
    if (swarmBoardMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !swarmBoardMemo.has(normId)) {
      const oldestKey = swarmBoardMemo.keys().next().value;
      if (oldestKey !== undefined) swarmBoardMemo.delete(oldestKey);
    }
    swarmBoardMemo.set(normId, { path: boardPath, mtimeMs, size, board });
    return board;
  } catch {
    return null;
  }
}

/**
 * 按会话 ID 精确读取本地 `brain/<cascadeId>/.system_generated/swarm/members.json` 蜂群花名册（O(1) 定点读取 + `mtimeMs + size` 缓存）。
 *
 * @param {string} cascadeId
 * @param {Map<string, Set<string> | null>} [brainCascadeIdsByDir]
 * @returns {{
 *   title: string,
 *   coordinator: object|null,
 *   membersByCid: Map<string, object>,
 *   membersByName: Map<string, object>,
 *   workerRefs: Array<object>
 * } | null}
 */
export function readSwarmManifestForCascade(cascadeId, brainCascadeIdsByDir) {
  if (!cascadeId) return null;
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return null;
  const membersPath = findSwarmMembersPath(normId, brainCascadeIdsByDir);
  if (!membersPath) {
    swarmManifestMemo.delete(normId);
    return null;
  }
  try {
    const st = statSync(membersPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    const cached = swarmManifestMemo.get(normId);
    if (
      cached &&
      cached.path === membersPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      size > 0
    ) {
      return cached.manifest;
    }
    const raw = readFileSync(membersPath, 'utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return null;

    const title = String(parsed.title || '').trim();
    const rawMembers = parsed.members && typeof parsed.members === 'object' ? parsed.members : {};
    const membersByCid = new Map();
    const membersByName = new Map();
    const workerRefs = [];
    let coordinator = null;

    for (const [rawKey, m] of Object.entries(rawMembers)) {
      if (!m || typeof m !== 'object') continue;
      const memberName = String(m.name || rawKey || '').replace(/^@+/, '').trim();
      const cid = String(m.conversation_id || m.conversationId || '').trim().toLowerCase();
      if (!cid || !UUID_RE.test(cid)) continue;
      const role = String(m.role || '').trim().toLowerCase();
      const wakeMode = String(m.wake_mode || m.wakeMode || '').trim().toLowerCase();
      const killed = Boolean(m.killed);
      const workspaceMode = String(m.workspace_mode || m.workspaceMode || 'inherit').trim();
      const model = String(m.applied_model || m.model || m.desired_model || '').trim();
      const entry = {
        memberName,
        conversationId: cid,
        role,
        wakeMode,
        killed,
        workspaceMode,
        model,
      };
      membersByCid.set(cid, entry);
      if (memberName) {
        membersByName.set(memberName.toLowerCase(), entry);
      }
      if (role === 'coordinator' || cid === normId) {
        coordinator = entry;
      } else {
        workerRefs.push({
          cascadeId: cid,
          role: memberName ? `Swarm Worker (${memberName})` : 'Swarm Worker',
          typeName: 'worker',
          memberName,
          createdTimeMs: 0,
          spawnOrder: null,
        });
      }
    }

    const manifest = { title, coordinator, membersByCid, membersByName, workerRefs };
    if (swarmManifestMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !swarmManifestMemo.has(normId)) {
      const oldestKey = swarmManifestMemo.keys().next().value;
      if (oldestKey !== undefined) swarmManifestMemo.delete(oldestKey);
    }
    swarmManifestMemo.set(normId, { path: membersPath, mtimeMs, size, manifest });
    return manifest;
  } catch {
    return null;
  }
}

export function findTranscriptPath(cascadeId) {
  if (!cascadeId) return '';
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return '';
  const dirs = Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = resolveTranscriptPathInLogsDir(
      join(dir, normId, '.system_generated', 'logs')
    );
    if (!candidate) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

export function inferConversationAppSource(diskFiles = [], extMatch = null) {
  if (extMatch?.appSource && extMatch.appSource !== 'standalone') {
    return extMatch.appSource;
  }
  for (const filePath of Array.isArray(diskFiles) ? diskFiles : []) {
    const s = String(filePath || '');
    if (/[\\/]antigravity-cli(?:[\\/]|$)/i.test(s)) return 'cli';
    if (/[\\/]antigravity-ide(?:[\\/]|$)/i.test(s)) return 'ide';
  }
  return '';
}

export function extractOfflineUserTitle(rawContent) {
  return extractShortPromptTitle(rawContent, 48, { firstLineOnly: true });
}

const MAX_TITLE_PROBE_CACHE = 2000;
const titleProbeCache = new Map();

export function isMeaningfulTitle(rawTitle, cidLower = '') {
  const clean = String(rawTitle || '').trim();
  if (!clean) return false;
  const low = clean.toLowerCase();
  if (cidLower && (low === cidLower || low === cidLower.slice(0, 8))) return false;
  if (UUID_RE.test(clean)) return false;
  return true;
}

export function pickFirstMeaningfulTitle(cidLower, candidates = []) {
  for (const cand of candidates) {
    if (isMeaningfulTitle(cand, cidLower)) {
      return String(cand).trim();
    }
  }
  return '';
}

export function extractFirstStepTurnTitle(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st) continue;
    const raw = st.turnPromptClean || st.turnPrompt || '';
    if (!raw) continue;
    const title = extractOfflineUserTitle(raw);
    if (title) return title;
  }
  return '';
}

function readLocalTranscriptHeadTitle(cidLower) {
  if (!cidLower || !UUID_RE.test(cidLower)) return '';
  const transcriptPath = findTranscriptPath(cidLower);
  if (!transcriptPath || !existsSync(transcriptPath)) return '';
  try {
    const fd = openSync(transcriptPath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.allocUnsafe(32768);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead > 0) chunk = buf.toString('utf8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
    if (!chunk) return '';
    for (const rawLine of chunk.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const upperType = String(parsed?.type || '').toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (parsed?.userInput && typeof parsed.userInput === 'object')
      ) {
        const title = extractOfflineUserTitle(
          typeof parsed.content === 'string'
            ? parsed.content
            : parsed.userInput?.userResponse || ''
        );
        if (title) return title;
      }
    }
  } catch {
    // 忽略单文件头部读取异常
  }
  return '';
}

export function probeLocalFallbackTitle(cidLower, mtimeSig = 0) {
  if (!cidLower) return '';
  const sig = Number(mtimeSig) || 0;
  const cached = titleProbeCache.get(cidLower);
  if (cached && cached.sig === sig) {
    return cached.title;
  }
  const annTitle = readAnnotationTitleForCascade(cidLower);
  const resolved = isMeaningfulTitle(annTitle, cidLower)
    ? String(annTitle).trim()
    : readLocalTranscriptHeadTitle(cidLower);
  const finalTitle = isMeaningfulTitle(resolved, cidLower) ? String(resolved).trim() : '';
  if (titleProbeCache.size >= MAX_TITLE_PROBE_CACHE && !titleProbeCache.has(cidLower)) {
    const oldestKey = titleProbeCache.keys().next().value;
    if (oldestKey !== undefined) titleProbeCache.delete(oldestKey);
  }
  titleProbeCache.set(cidLower, { sig, title: finalTitle });
  return finalTitle;
}

export function hasLocalSqliteDb(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.db$/i.test(String(f || '')));
}

export function hasLocalPbFile(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.pb$/i.test(String(f || '')));
}

/**
 * 计算本地 `.pb` 与 `transcript.jsonl` 辅助轨迹文件的复合签名（`mtimeMs + size`）。
 * 仅在会话不存在有效 SQLite 主库、或同时存在 `.pb` / 处于 `offlineTranscriptFallback` 模式时按需调用，
 * 确保主 `.db` 因 `database is locked` 沦为空壳而实际数据写入 `.pb` + `transcript.jsonl` 时仍能实时感知变更。
 *
 * @param {string[]} [diskFiles=[]]
 * @param {typeof statSync} [statSyncFn]
 * @returns {{ mtimeMs: number, sig: string }}
 */
export function computeFallbackDiskInfo(diskFiles = [], statSyncFn = statSync) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) {
    return { mtimeMs: 0, sig: '' };
  }
  let mtimeMs = 0;
  const parts = [];
  for (const rawPath of diskFiles) {
    const p = String(rawPath || '').trim();
    const isPb = /\.pb$/i.test(p);
    const isTranscript = /\.jsonl$/i.test(p);
    if (!isPb && !isTranscript) continue;
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
      const st = statSyncFn(fullPath, { throwIfNoEntry: false });
      if (!st) continue;
      const m = Number(st.mtimeMs || 0);
      const sz = Number(st.size || 0);
      if (m > mtimeMs) mtimeMs = m;
      parts.push(`${isPb ? 'p' : 't'}:${Math.floor(m)}:${sz}`);
    } catch {
      // 忽略单文件瞬时 stat 异常
    }
  }
  if (parts.length > 1) parts.sort();
  return { mtimeMs, sig: parts.join(',') };
}

export function resolveBestSqliteDbInfo(diskFiles = [], {
  skipMissingWalFromListing = false,
  statSyncFn = statSync,
} = {}) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) return null;
  let walPathsLower = null;
  if (skipMissingWalFromListing) {
    for (const rawPath of diskFiles) {
      const s = String(rawPath || '').trim();
      if (/\.db-wal$/i.test(s)) {
        if (!walPathsLower) walPathsLower = new Set();
        const fullWal = /[\\/]|^[a-zA-Z]:/.test(s) ? s : join(CONVERSATIONS_DIR, s);
        walPathsLower.add(fullWal.toLowerCase());
      }
    }
  }
  let best = null;
  for (const rawPath of diskFiles) {
    const p = String(rawPath || '').trim();
    if (!/\.db$/i.test(p)) continue;
    const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
    const skipWalCheck =
      skipMissingWalFromListing &&
      (!walPathsLower || !walPathsLower.has(`${fullPath.toLowerCase()}-wal`));
    const walInfo = computeSqliteWalSig(fullPath, { skipWalCheck, statSyncFn });
    if (!walInfo.exists) continue;
    if (!best || walInfo.mtimeMs > best.mtimeMs) {
      best = {
        dbPath: fullPath,
        mtimeMs: walInfo.mtimeMs,
        sig: walInfo.sig,
      };
    }
  }
  return best;
}

export function findBestSqliteDbPath(diskFiles = []) {
  return resolveBestSqliteDbInfo(diskFiles)?.dbPath || '';
}

export function inferAppSourceFromSummary(sourceEnum = '', diskFiles = [], fallback = '') {
  const fromDisk = inferConversationAppSource(diskFiles, null);
  if (fromDisk) return fromDisk;
  const src = String(sourceEnum || '').toUpperCase();
  if (src.includes('CLI')) return 'cli';
  if (src.includes('VSCODE') || src.includes('JETBOX') || src.includes('VISUAL_STUDIO')) {
    return 'ide';
  }
  return fallback || 'standalone';
}

function indexScanSummaries(summariesObj, sideQuestionParents) {
  const mergedSideQuestionParents = { ...(sideQuestionParents || {}) };
  const canonicalIds = new Map();
  const summariesByLower = new Map();
  for (const [rawId, summary] of Object.entries(summariesObj || {})) {
    const lower = String(rawId || '').trim().toLowerCase();
    if (!lower) continue;
    canonicalIds.set(lower, rawId);
    summariesByLower.set(lower, summary);

    const sqIds = summary?.annotations?.sideQuestionCascadeIds;
    const sqTitles = summary?.annotations?.sideQuestionTitles;
    if (Array.isArray(sqIds)) {
      for (const sqId of sqIds) {
        const sqLower = String(sqId || '').trim().toLowerCase();
        if (!sqLower) continue;
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: lower,
          title: String(sqTitles?.[sqLower] || mergedSideQuestionParents[sqLower]?.title || ''),
        };
      }
    }
    if (sqTitles && typeof sqTitles === 'object') {
      for (const [sqKey, sqTitle] of Object.entries(sqTitles)) {
        const sqLower = String(sqKey || '').trim().toLowerCase();
        if (!sqLower) continue;
        const prevSq = mergedSideQuestionParents[sqLower];
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: prevSq?.parentConversationId || lower,
          title: String(sqTitle || prevSq?.title || ''),
        };
      }
    }
    const isSummarySideQ =
      Boolean(summary?.isSideQuestion) ||
      Number(summary?.trajectoryType) === 22 ||
      summary?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION';
    const forkParent = String(summary?.forkParentConversationId || '').trim().toLowerCase();
    if (isSummarySideQ && forkParent) {
      const prevSq = mergedSideQuestionParents[lower];
      mergedSideQuestionParents[lower] = {
        parentConversationId: prevSq?.parentConversationId || forkParent,
        title: String(prevSq?.title || summary?.annotations?.title || ''),
      };
    }
  }
  return { canonicalIds, summariesByLower, mergedSideQuestionParents, sideQuestionParents };
}


const MISSING_HUB_PROBE_BACKOFF_MS = [0, 4_000, 10_000, 20_000, 30_000];
const MISSING_HUB_CLOUD_OR_ERROR_COOLDOWN_MS = 30_000;
const MAX_MISSING_HUB_PROBE_MEMO = 64;
const missingHubSummaryProbeMemo = new Map();

function trimMissingHubProbeMemo() {
  while (missingHubSummaryProbeMemo.size >= MAX_MISSING_HUB_PROBE_MEMO) {
    const oldestKey = missingHubSummaryProbeMemo.keys().next().value;
    if (oldestKey === undefined) break;
    missingHubSummaryProbeMemo.delete(oldestKey);
  }
}

/**
 * 判断本机缺失摘要的窗口会话 ID 当前是否应向 Hub 补查 `GetAllCascadeTrajectories`：
 * - 已落盘到本地摘要库或非合法 UUID 时直接跳过；
 * - 首次未命中立即放行下一次探测，避免刚打开新标签页尚未发消息时被长冷却误伤；
 * - 连续未命中（如云端对话或已删除/已归档会话）按阶梯退避至 30s，避免 2s 轮询反复触发全量 Hub 摘要 RPC；
 * - 强制刷新 (`forceRefresh`) 始终穿透冷却。
 *
 * @param {boolean} isRemote
 * @param {{ available?: boolean, byId?: Map<string, object> }|null|undefined} localSummaries
 * @param {string} requestedConvId
 * @param {boolean} [forceRefresh=false]
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function resolveMissingLocalHubSummaryId(
  isRemote,
  localSummaries,
  requestedConvId,
  forceRefresh = false,
  nowMs = Date.now()
) {
  if (isRemote || !localSummaries?.available) return '';
  const id = String(requestedConvId || '').trim().toLowerCase();
  if (!id || !UUID_RE.test(id)) return '';
  if (localSummaries.byId?.has(id)) {
    missingHubSummaryProbeMemo.delete(id);
    return '';
  }
  if (!forceRefresh) {
    const rec = missingHubSummaryProbeMemo.get(id);
    if (rec && nowMs < rec.nextAllowedAtMs) return '';
  }
  return id;
}

/**
 * 记录一次本机缺失会话的 Hub 补查结果并更新下次允许探测时间。
 *
 * @param {string} missingId
 * @param {Record<string, object>|null|undefined} hubSummariesObj
 * @param {{ rpcFailed?: boolean, nowMs?: number }} [opts]
 */
export function recordMissingLocalHubSummaryProbe(
  missingId,
  hubSummariesObj,
  { rpcFailed = false, nowMs = Date.now() } = {}
) {
  const id = String(missingId || '').trim().toLowerCase();
  if (!id || !UUID_RE.test(id)) return;
  const matchedKey =
    !rpcFailed && hubSummariesObj && typeof hubSummariesObj === 'object'
      ? Object.keys(hubSummariesObj).find((k) => String(k || '').trim().toLowerCase() === id)
      : '';
  const hubSum = matchedKey ? hubSummariesObj[matchedKey] : null;
  if (hubSum && typeof hubSum === 'object' && hubSum.cloud !== true) {
    missingHubSummaryProbeMemo.delete(id);
    return;
  }
  const prev = missingHubSummaryProbeMemo.get(id);
  if (prev) missingHubSummaryProbeMemo.delete(id);
  else trimMissingHubProbeMemo();
  const isCloudOrError = Boolean(rpcFailed || (hubSum && hubSum.cloud === true));
  const misses = (prev?.misses || 0) + 1;
  const backoffIdx = Math.min(misses - 1, MISSING_HUB_PROBE_BACKOFF_MS.length - 1);
  const cooldownMs = isCloudOrError
    ? MISSING_HUB_CLOUD_OR_ERROR_COOLDOWN_MS
    : MISSING_HUB_PROBE_BACKOFF_MS[backoffIdx];
  missingHubSummaryProbeMemo.set(id, {
    misses,
    nextAllowedAtMs: nowMs + cooldownMs,
  });
}

/**
 * 将独立本机 Hub（如 VS Code 官方扩展拉起的 `agy --hub`）内存中的实时摘要叠加到本地摘要库快照上：
 * - 当 Hub 内存摘要为空对象 `{}` 时直接原样返回 `localSummariesObj`，保持 `localSummaryIndexes` 零拷贝 WeakMap 命中；
 * - 存在实时运行态、更高步数或更新修改时间时优先采纳 Hub 实时字段，同时保留本地摘要库中的标题、工作区和父子关系元信息。
 *
 * @param {Record<string, object>|null|undefined} localSummariesObj
 * @param {Record<string, object>|null|undefined} hubSummariesObj
 * @param {string} [missingId] Desktop 路由先于摘要落盘时，只补入当前窗口缺失的本机会话 ID（忽略云端会话）。
 * @returns {Record<string, object>}
 */
export function mergeLocalAndHubSummaries(localSummariesObj, hubSummariesObj, missingId = '') {
  const baseObj = localSummariesObj && typeof localSummariesObj === 'object' ? localSummariesObj : {};
  const targetLower = String(missingId || '').trim().toLowerCase();
  if (targetLower) {
    if (!hubSummariesObj || typeof hubSummariesObj !== 'object') return baseObj;
    const key = Object.keys(hubSummariesObj).find(
      (id) => String(id || '').trim().toLowerCase() === targetLower
    );
    const hubSum = key ? hubSummariesObj[key] : null;
    if (!hubSum || typeof hubSum !== 'object' || hubSum.cloud === true) {
      return baseObj;
    }
    return { ...baseObj, [key]: hubSum };
  }
  const hubEntries =
    hubSummariesObj && typeof hubSummariesObj === 'object' ? Object.entries(hubSummariesObj) : [];
  if (hubEntries.length === 0) {
    return baseObj;
  }
  const merged = { ...baseObj };
  const keyByLower = new Map();
  for (const rawKey of Object.keys(merged)) {
    const lower = String(rawKey || '').trim().toLowerCase();
    if (lower) keyByLower.set(lower, rawKey);
  }
  for (const [hubRawId, hubSum] of hubEntries) {
    const lower = String(hubRawId || '').trim().toLowerCase();
    if (!lower || !hubSum || typeof hubSum !== 'object') continue;
    const existingKey = keyByLower.get(lower);
    const localSum = existingKey ? merged[existingKey] : null;
    if (!localSum || typeof localSum !== 'object') {
      merged[hubRawId] = hubSum;
      keyByLower.set(lower, hubRawId);
      continue;
    }
    const hubRunning = hubSum.status === 'CASCADE_RUN_STATUS_RUNNING' && !hubSum.killed;
    const localRunning = localSum.status === 'CASCADE_RUN_STATUS_RUNNING' && !localSum.killed;
    const hubSteps = Number(hubSum.stepCount || 0);
    const localSteps = Number(localSum.stepCount || 0);
    const hubModMs = parseIsoMs(hubSum.lastModifiedTime || hubSum.createdTime);
    const localModMs = parseIsoMs(localSum.lastModifiedTime || localSum.createdTime);
    const preferHub =
      (hubRunning && !localRunning) ||
      hubSteps > localSteps ||
      hubModMs > localModMs;
    if (!preferHub) continue;
    merged[existingKey] = {
      ...localSum,
      ...hubSum,
      ...(localSum.annotations && !hubSum.annotations ? { annotations: localSum.annotations } : {}),
      ...(Array.isArray(localSum.workspaces) &&
      localSum.workspaces.length > 0 &&
      (!Array.isArray(hubSum.workspaces) || hubSum.workspaces.length === 0)
        ? { workspaces: localSum.workspaces }
        : {}),
      ...(localSum.source && !hubSum.source ? { source: localSum.source } : {}),
      ...(localSum.summary && !hubSum.summary ? { summary: localSum.summary } : {}),
    };
  }
  return merged;
}

export function prepareScannerSourceSnapshot({
  diskScan,
  isRemote,
  forceRefresh,
  summariesFromLocalDb,
  localSummaryIndex,
  summariesObj,
  sideQuestionParents,
  listEntries,
  getEntry,
  setEntry,
  cacheWriteState,
  summariesAvailable,
  endpoint,
  requestedConvId = '',
}) {
  const diskConvMap = diskScan.map;

  // 构建大小写不敏感索引，将同一会话的不同大小写键合并至唯一规范键（优先保留 summariesObj 中的原始键以兼容 RPC）
  // SQLite 摘要快照在来源更新时整体替换，同一快照可复用规范 ID 和旁路提问索引。
  const stableLocalSummary = !isRemote && summariesFromLocalDb && localSummaryIndex &&
    summariesObj && typeof summariesObj === 'object';
  let summaryIndex = stableLocalSummary ? localSummaryIndexes.get(summariesObj) : null;
  if (!summaryIndex || summaryIndex.sideQuestionParents !== sideQuestionParents) {
    summaryIndex = indexScanSummaries(summariesObj, sideQuestionParents);
    if (stableLocalSummary) localSummaryIndexes.set(summariesObj, summaryIndex);
  }
  const { canonicalIds, summariesByLower, mergedSideQuestionParents } = summaryIndex;
  const canonicalIdByLower = stableLocalSummary ? new Map(canonicalIds) : canonicalIds;

  for (const [rawCacheKey] of listEntries({ shared: true })) {
    const lower = String(rawCacheKey || '').trim().toLowerCase();
    if (!lower) continue;
    const existingCanon = canonicalIdByLower.get(lower);
    if (!existingCanon) {
      // 标准 UUID 统一收敛为小写键，避免大小写分裂产生双份条目
      const normalizedKey = UUID_RE.test(rawCacheKey) ? lower : rawCacheKey;
      if (normalizedKey !== rawCacheKey) {
        const prevVal = getEntry(rawCacheKey);
        if (prevVal) {
          setEntry(normalizedKey, prevVal);
          cacheWriteState.cacheDirty = true;
        }
      }
      canonicalIdByLower.set(lower, normalizedKey);
    } else if (existingCanon !== rawCacheKey) {
      const targetEntry = getEntry(existingCanon);
      const dupEntry = getEntry(rawCacheKey);
      const winner =
        !targetEntry || (dupEntry?.steps?.length || 0) > (targetEntry?.steps?.length || 0)
          ? dupEntry
          : targetEntry;
      if (winner) {
        setEntry(existingCanon, winner);
        cacheWriteState.cacheDirty = true;
      }
    }
  }

  for (const diskLowerId of diskConvMap.keys()) {
    if (!canonicalIdByLower.has(diskLowerId)) {
      canonicalIdByLower.set(diskLowerId, diskLowerId);
    }
  }

  // 从未归档的本地缓存会话收集 subagentRefs，确保跨账号切换时活跃历史会话与派生子代理均不丢失
  for (const [, entry] of listEntries({ shared: true })) {
    if (!isRemote && entry?.archived) continue;
    for (const ref of entry?.subagentRefs || []) {
      const refCid = String(ref?.cascadeId || '').trim().toLowerCase();
      if (refCid && !canonicalIdByLower.has(refCid)) {
        canonicalIdByLower.set(refCid, refCid);
      }
    }
  }

  const cleanReqId = String(requestedConvId || '').trim();
  const reqLower = cleanReqId.toLowerCase();
  let probedRequestedCidLower = '';
  if (isRemote && cleanReqId && UUID_RE.test(cleanReqId) && !canonicalIdByLower.has(reqLower)) {
    canonicalIdByLower.set(reqLower, cleanReqId);
    probedRequestedCidLower = reqLower;
  }

  const localSummaryByLower = isRemote ? new Map() : localSummaryIndex ?? readLocalSummaryIndex();
  const sqliteAvailable = isRemote ? false : hasBuiltinNodeSqlite();
  const observedLiveIds = new Set();
  for (const k of summariesByLower.keys()) observedLiveIds.add(k);
  for (const k of localSummaryByLower.keys()) observedLiveIds.add(k);
  for (const k of diskConvMap.keys()) observedLiveIds.add(k);
  for (const [rawKey, entry] of listEntries({ shared: true })) {
    const lower = String(rawKey || '').toLowerCase();
    if (!observedLiveIds.has(lower)) continue;
    for (const ref of entry?.subagentRefs || []) {
      const refCid = String(ref?.cascadeId || '').trim().toLowerCase();
      if (refCid) {
        const refEntry = getEntry(canonicalIdByLower.get(refCid) || refCid);
        if (!refEntry?.archived) {
          observedLiveIds.add(refCid);
        }
      }
    }
  }
  const hasAuthoritativeSourceSnapshot = isRemote
    ? summariesByLower.size > 0
    : summariesByLower.size > 0 || localSummaryByLower.size > 0 || diskConvMap.size > 0;
  const hasReadableLocalStore = !isRemote && diskScan.readableDirs.size > 0;
  const hasConfirmedLocalAuthority = Boolean(
    !isRemote &&
      diskScan.complete &&
      (hasReadableLocalStore
        ? summariesAvailable || hasAuthoritativeSourceSnapshot
        : hasAuthoritativeSourceSnapshot)
  );
  const hiddenArchivedIds = new Set();
  if (hasAuthoritativeSourceSnapshot) {
    if (isRemote && endpoint) {
      endpoint.lastKnownLiveCascadeIds = observedLiveIds;
    } else if (!isRemote) {
      lastKnownLocalLiveCascadeIds = observedLiveIds;
    }
  }
  return { diskConvMap, canonicalIdByLower, summariesByLower, mergedSideQuestionParents, localSummaryByLower, sqliteAvailable, observedLiveIds, hasConfirmedLocalAuthority, hiddenArchivedIds, hasAuthoritativeSourceSnapshot, probedRequestedCidLower };
}

export function clearScannerLiveCascadeIds() {
  lastKnownLocalLiveCascadeIds = null;
  missingHubSummaryProbeMemo.clear();
  swarmBoardMemo.clear();
}
