/** @fileoverview 原数据目录、LS 端点和配额摘要状态；保留原解析与初始化顺序。 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { compileScanRootPattern, normalizeExtraScanRoots } from '../../shared/scan-root-patterns.mjs';
import { HERE, resolveBridgeLeaseFilePath, resolveSharedGeminiBaseDir, resolveSharedSidecarDataDir } from './paths.mjs';

function resolveGeminiBaseDir(env = process.env, homeDir = homedir()) {
  return resolveSharedGeminiBaseDir(env, homeDir);
}

function dedupeDirCandidates(list, platform = process.platform) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key =
      platform === 'win32'
        ? clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
        : clean.replace(/\/+$/, '') || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

const DYNAMIC_SCAN_PATTERN_META_RE = /[*?[\]{}~%$]|\b(?:re|regex):/i;
const DYNAMIC_SCAN_DIR_SETTLE_MS = 2500;
const DYNAMIC_SCAN_MAX_ROOTS_PER_RULE = 256;
const DYNAMIC_SCAN_MAX_TOTAL_ROOTS = 512;
const DYNAMIC_SCAN_MAX_DIRS_VISITED_PER_RULE = 512;
const DYNAMIC_SCAN_SKIP_GLOBSTAR_NAMES = new Set(['.git', 'node_modules']);

function envScanRootsListFromEnv(env = process.env, platform = process.platform) {
  const raw = String(env?.USAGE_MONITOR_EXTRA_SCAN_DIRS || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      return normalizeExtraScanRoots(parsed);
    } catch {
      return [];
    }
  }
  const sep = platform === 'win32' ? ';' : ':';
  return normalizeExtraScanRoots(raw.split(sep));
}

function resolveProductDataRoots(env = process.env, homeDir = homedir(), platform = process.platform) {
  const geminiBase = resolveGeminiBaseDir(env, homeDir);
  const explicitAppDir = String(
    env?.USAGE_MONITOR_APP_DATA_DIR || env?.ANTIGRAVITY_APP_DATA_DIR || ''
  ).trim();
  const customRoot =
    explicitAppDir && !DYNAMIC_SCAN_PATTERN_META_RE.test(explicitAppDir)
      ? /[\\/]|^[a-zA-Z]:/.test(explicitAppDir)
        ? explicitAppDir
        : join(geminiBase, explicitAppDir)
      : '';
  return dedupeDirCandidates(
    [
      customRoot,
      join(geminiBase, 'antigravity'),
      join(geminiBase, 'antigravity-cli'),
      join(geminiBase, 'antigravity-ide'),
      join(geminiBase, 'antigravity-idea'),
    ],
    platform
  );
}

/**
 * 解析内置的外部宿主（如 Orca `agy-sessions/*`）多会话动态扫描模式。
 * 仅描述目录模板，零磁盘 I/O；未安装对应宿主时后续仅执行单次 `statSync` 短路。
 */
export function resolveBuiltInDynamicScanPatterns({
  env = process.env,
  homeDir = homedir(),
  geminiBase = '',
  platform = process.platform,
  includeHostExternalRoots = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() !== 'test.invalid',
} = {}) {
  const out = [];
  const effectiveGemini = String(geminiBase || '').trim() || resolveGeminiBaseDir(env, homeDir);
  const explicitAppDir = String(
    env?.USAGE_MONITOR_APP_DATA_DIR || env?.ANTIGRAVITY_APP_DATA_DIR || ''
  ).trim();
  if (explicitAppDir && DYNAMIC_SCAN_PATTERN_META_RE.test(explicitAppDir)) {
    out.push(explicitAppDir);
  }
  for (const envRule of envScanRootsListFromEnv(env, platform)) {
    out.push(envRule);
  }
  const orcaUserData = String(env?.ORCA_USER_DATA_PATH || '').trim();
  if (orcaUserData) {
    out.push(join(orcaUserData, 'agy-sessions', '*'));
  }
  if (!includeHostExternalRoots) {
    return normalizeExtraScanRoots(out);
  }
  const cleanHome = String(homeDir || '').trim();
  if (effectiveGemini) {
    out.push(join(effectiveGemini, 'sessions', '*'));
  }
  if (cleanHome) {
    out.push(join(cleanHome, '.orca', 'agy-sessions', '*'));
  }
  if (platform === 'win32') {
    const appData =
      String(env?.APPDATA || '').trim() ||
      (cleanHome ? join(cleanHome, 'AppData', 'Roaming') : '');
    if (appData) {
      out.push(join(appData, 'orca', 'agy-sessions', '*'));
    }
  } else if (platform === 'darwin') {
    if (cleanHome) {
      out.push(join(cleanHome, 'Library', 'Application Support', 'orca', 'agy-sessions', '*'));
    }
  } else {
    const xdgConfig =
      String(env?.XDG_CONFIG_HOME || '').trim() || (cleanHome ? join(cleanHome, '.config') : '');
    if (xdgConfig) {
      out.push(join(xdgConfig, 'orca', 'agy-sessions', '*'));
    }
    const defaultConfig = cleanHome ? join(cleanHome, '.config') : '';
    if (defaultConfig && defaultConfig !== xdgConfig) {
      out.push(join(defaultConfig, 'orca', 'agy-sessions', '*'));
    }
  }
  return normalizeExtraScanRoots(out);
}

function readSettledChildDirs(dirPath, dirMemo, nowMs, statSyncFn, readdirSyncFn) {
  let dirSt = null;
  try {
    dirSt = statSyncFn(dirPath, { throwIfNoEntry: false });
  } catch {
    dirMemo?.delete(dirPath);
    return null;
  }
  if (!dirSt || (typeof dirSt.isDirectory === 'function' && !dirSt.isDirectory())) {
    dirMemo?.delete(dirPath);
    return null;
  }
  const mtimeMs = Number(dirSt.mtimeMs || 0);
  const ctimeMs = Number(dirSt.ctimeMs || 0);
  const size = Number(dirSt.size || 0);
  const isSettled = mtimeMs > 0 && nowMs - mtimeMs > DYNAMIC_SCAN_DIR_SETTLE_MS;
  const cached = isSettled ? dirMemo?.get(dirPath) : null;
  if (
    cached &&
    cached.mtimeMs === mtimeMs &&
    cached.ctimeMs === ctimeMs &&
    cached.size === size
  ) {
    return cached.entries;
  }
  dirMemo?.delete(dirPath);
  let rawEntries = [];
  try {
    rawEntries = readdirSyncFn(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const entries = [];
  for (const raw of rawEntries || []) {
    if (typeof raw === 'string') {
      const name = raw.trim();
      if (!name) continue;
      const full = join(dirPath, name);
      try {
        const st = statSyncFn(full, { throwIfNoEntry: false });
        if (st && (typeof st.isDirectory !== 'function' || st.isDirectory())) {
          entries.push({ name, fullPath: full });
        }
      } catch {
        // 忽略单个无法访问的子目录
      }
      continue;
    }
    const name = String(raw?.name || '').trim();
    if (!name) continue;
    const isDir = typeof raw.isDirectory === 'function' && raw.isDirectory();
    const isSymlink = typeof raw.isSymbolicLink === 'function' && raw.isSymbolicLink();
    if (!isDir && !isSymlink) continue;
    const full = join(dirPath, name);
    if (isSymlink) {
      try {
        const st = statSyncFn(full, { throwIfNoEntry: false });
        if (!st || (typeof st.isDirectory === 'function' && !st.isDirectory())) continue;
      } catch {
        continue;
      }
    }
    entries.push({ name, fullPath: full });
  }
  if (isSettled && dirMemo) {
    if (!dirMemo.has(dirPath) && dirMemo.size >= 256) {
      dirMemo.delete(dirMemo.keys().next().value);
    }
    dirMemo.set(dirPath, { mtimeMs, ctimeMs, size, entries });
  }
  return entries;
}

/**
 * 按编译后的变量/通配/正则模式动态展开实际存在的目录根列表（带父目录沉降缓存和严格安全上限）。
 */
export function expandScanRootPatterns(
  patterns = [],
  {
    env = process.env,
    homeDir = homedir(),
    geminiDir = '',
    platform = process.platform,
    nowMs = Date.now(),
    dirMemo = null,
    statSyncFn = statSync,
    readdirSyncFn = readdirSync,
    maxRootsPerRule = DYNAMIC_SCAN_MAX_ROOTS_PER_RULE,
    maxTotalRoots = DYNAMIC_SCAN_MAX_TOTAL_ROOTS,
  } = {}
) {
  const cleanPatterns = normalizeExtraScanRoots(patterns);
  const effectiveGemini = String(geminiDir || '').trim() || resolveGeminiBaseDir(env, homeDir);
  const allMatches = [];
  const allSeen = new Set();
  const ruleMatchCounts = [];
  const normKey = (p) =>
    platform === 'win32'
      ? String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      : String(p || '').replace(/\/+$/, '') || '/';

  const isExistingDir = (dirPath) => {
    try {
      const st = statSyncFn(dirPath, { throwIfNoEntry: false });
      return Boolean(st && (typeof st.isDirectory !== 'function' || st.isDirectory()));
    } catch {
      return false;
    }
  };

  for (const rawRule of cleanPatterns) {
    const plan = compileScanRootPattern(rawRule, {
      env,
      homeDir,
      geminiDir: effectiveGemini,
      platform,
    });
    if (!plan.ok || plan.unresolved || !plan.baseDir) {
      ruleMatchCounts.push(0);
      continue;
    }

    const ruleMatches = [];
    const ruleSeen = new Set();
    let visitedDirs = 0;

    const pushMatch = (dirPath) => {
      if (ruleMatches.length >= maxRootsPerRule) return false;
      const key = normKey(dirPath);
      if (ruleSeen.has(key)) return true;
      ruleSeen.add(key);
      ruleMatches.push(dirPath);
      return true;
    };

    if (plan.fullPathRegex) {
      if (isExistingDir(plan.baseDir)) {
        const testFull = (candidate) => {
          const slashPath = String(candidate || '').replace(/\\/g, '/');
          return plan.fullPathRegex.test(slashPath) || plan.rawRegex?.test(candidate);
        };
        if (testFull(plan.baseDir)) pushMatch(plan.baseDir);
        const queue = [{ dir: plan.baseDir, depth: 0 }];
        const visitedSet = new Set([normKey(plan.baseDir)]);
        while (queue.length > 0 && visitedDirs < DYNAMIC_SCAN_MAX_DIRS_VISITED_PER_RULE && ruleMatches.length < maxRootsPerRule) {
          const { dir, depth } = queue.shift();
          if (depth >= (plan.maxDepth || 1)) continue;
          visitedDirs += 1;
          const children = readSettledChildDirs(dir, dirMemo, nowMs, statSyncFn, readdirSyncFn);
          if (!children) continue;
          for (const child of children) {
            if (DYNAMIC_SCAN_SKIP_GLOBSTAR_NAMES.has(child.name)) continue;
            const ck = normKey(child.fullPath);
            if (visitedSet.has(ck)) continue;
            visitedSet.add(ck);
            if (testFull(child.fullPath)) {
              if (!pushMatch(child.fullPath)) break;
            }
            if (depth + 1 < (plan.maxDepth || 1)) {
              queue.push({ dir: child.fullPath, depth: depth + 1 });
            }
          }
        }
      }
    } else if (plan.matchers.length === 0) {
      if (isExistingDir(plan.baseDir)) {
        pushMatch(plan.baseDir);
      }
    } else if (isExistingDir(plan.baseDir)) {
      const matchers = plan.matchers;
      const walk = (currentDir, mIdx, globstarDepthLeft) => {
        if (ruleMatches.length >= maxRootsPerRule || visitedDirs >= DYNAMIC_SCAN_MAX_DIRS_VISITED_PER_RULE) {
          return;
        }
        if (mIdx >= matchers.length) {
          pushMatch(currentDir);
          return;
        }
        const m = matchers[mIdx];
        if (m.type === 'literal') {
          const nextDir = join(currentDir, m.value);
          if (isExistingDir(nextDir)) {
            walk(nextDir, mIdx + 1, globstarDepthLeft);
          }
          return;
        }
        if (m.type === 'globstar') {
          // 零层匹配
          walk(currentDir, mIdx + 1, globstarDepthLeft);
          if (globstarDepthLeft <= 0) return;
          visitedDirs += 1;
          const children = readSettledChildDirs(currentDir, dirMemo, nowMs, statSyncFn, readdirSyncFn);
          if (!children) return;
          for (const child of children) {
            if (DYNAMIC_SCAN_SKIP_GLOBSTAR_NAMES.has(child.name)) continue;
            walk(child.fullPath, mIdx, globstarDepthLeft - 1);
            if (ruleMatches.length >= maxRootsPerRule) break;
          }
          return;
        }
        visitedDirs += 1;
        const children = readSettledChildDirs(currentDir, dirMemo, nowMs, statSyncFn, readdirSyncFn);
        if (!children) return;
        for (const child of children) {
          if (m.regex && m.regex.test(child.name)) {
            walk(child.fullPath, mIdx + 1, globstarDepthLeft);
            if (ruleMatches.length >= maxRootsPerRule) break;
          }
        }
      };
      walk(plan.baseDir, 0, 3);
    }

    ruleMatchCounts.push(ruleMatches.length);
    for (const dirPath of ruleMatches) {
      if (allMatches.length >= maxTotalRoots) break;
      const key = normKey(dirPath);
      if (allSeen.has(key)) continue;
      allSeen.add(key);
      allMatches.push(dirPath);
    }
  }

  return { roots: allMatches, ruleMatchCounts };
}

/**
 * 插件持久化数据目录（默认由 Antigravity 宿主注入 `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data`）。
 * 兼容桌面端、Antigravity IDE 与无头 `agy` CLI（`~/.gemini/antigravity-cli`）：
 * 优先使用已存在的持久化目录，并在缺失 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`（如 MCP `bridge-daemon`）时
 * 优先对齐共享租约中记录的活跃 Sidecar 数据目录（`sidecarDataDir`），彻底避免 2.36.0 下双进程配置分叉。
 */
export function resolveDefaultDataDir(
  env = process.env,
  {
    existsSyncFn = existsSync,
    readFileSyncFn = readFileSync,
    homeDir = homedir(),
    leaseFilePath = '',
    platform = process.platform,
  } = {}
) {
  const explicitDataDir = String(env?.USAGE_MONITOR_DATA_DIR || '').trim();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  if (env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return String(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR).trim();
  }
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') {
    return join(HERE, '.data');
  }
  const sharedSidecarDir = resolveSharedSidecarDataDir({
    env,
    leaseFilePath,
    existsSyncFn,
    readFileSyncFn,
    homeDir,
    platform,
  });
  if (sharedSidecarDir) {
    return sharedSidecarDir;
  }
  const geminiBase = resolveGeminiBaseDir(env, homeDir);
  const antigravityRoot = join(geminiBase, 'antigravity');
  const ideRoot = join(geminiBase, 'antigravity-ide');
  const cliRoot = join(geminiBase, 'antigravity-cli');
  const panelDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const legacyDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'data');
  const idePanelDataDir = join(ideRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const cliPanelDataDir = join(cliRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const pluginEnvDataDir =
    env?.USAGE_MONITOR_PLUGIN_DATA && !String(env.USAGE_MONITOR_PLUGIN_DATA).includes('${')
      ? String(env.USAGE_MONITOR_PLUGIN_DATA).trim()
      : '';
  if (existsSyncFn(panelDataDir)) return panelDataDir;
  if (existsSyncFn(legacyDataDir)) return legacyDataDir;
  if (pluginEnvDataDir && existsSyncFn(pluginEnvDataDir)) return pluginEnvDataDir;
  if (existsSyncFn(idePanelDataDir)) return idePanelDataDir;
  if (existsSyncFn(cliPanelDataDir)) return cliPanelDataDir;
  if (existsSyncFn(antigravityRoot)) return panelDataDir;
  if (pluginEnvDataDir) return pluginEnvDataDir;
  if (existsSyncFn(ideRoot)) return idePanelDataDir;
  if (existsSyncFn(cliRoot)) return cliPanelDataDir;
  return join(HERE, '.data');
}

export const DATA_DIR = resolveDefaultDataDir();
export const SHARED_BRIDGE_LEASE_FILE = resolveBridgeLeaseFilePath({ dataDir: DATA_DIR });
export const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
export const CACHE_FILE = join(DATA_DIR, 'trajectory_usage_cache.json');
export const TRAJECTORY_DB_FILE = join(DATA_DIR, 'trajectory_store.sqlite');
export const REMOTE_CATALOG_CACHE_FILE = join(DATA_DIR, 'remote_pricing_cache.json');
export const FX_RATES_CACHE_FILE = join(DATA_DIR, 'fx_rates_cache.json');
export const CLI_STATUS_SNAPSHOT_FILE = join(DATA_DIR, 'cli-status-snapshot.json');
export const CLI_QUOTA_FALLBACK_CACHE_FILE = join(DATA_DIR, 'cli_quota_fallback_cache.json');
export const QUOTA_RESERVATION_STATE_FILE = join(DATA_DIR, 'quota_reservation_state.json');
export const SAFETY_MONITOR_STATE_FILE = join(DATA_DIR, 'safety_monitor_state.json');
export const ACCOUNT_QUOTA_HISTORY_FILE = join(DATA_DIR, 'account_quota_history.json');
export const EXTERNAL_CHANNEL_BINDINGS_FILE = join(DATA_DIR, 'external_channel_bindings.json');
export const DEEP_STATS_COVERAGE_MEMO_FILE = join(DATA_DIR, 'deep_stats_coverage_memo.json');

/**
 * 本地对话记录目录、脑图日志目录、守护发现目录与跨端深层统计缓存路径候选列表（联合覆盖 Desktop / CLI / IDE）。
 */
export const PRODUCT_DATA_ROOTS = resolveProductDataRoots();
export const CONVERSATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'conversations'));
export const BRAIN_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'brain'));
export const ANNOTATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'annotations'));
export const DAEMON_DIRS = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'daemon'),
  ...PRODUCT_DATA_ROOTS.map((root) => join(root, 'daemon')),
]);
export const CONVERSATIONS_DIR = CONVERSATION_DIRS[0];
export const BRAIN_DIR = BRAIN_DIRS[0];
export const DEEP_STATS_CACHE_CANDIDATES = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-ide', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-idea', 'brain', '.deep_stats_cache.json'),
  ...BRAIN_DIRS.map((dir) => join(dir, '.deep_stats_cache.json')),
]);

const dynamicScanDirListingMemo = new Map();
let configuredExtraScanRoots = [];
let configuredExtraScanRootsSig = '[]';
let lastDynamicRootsStatus = {
  builtInCount: 0,
  customCount: 0,
  ruleMatchCounts: [],
};

export function setConfiguredExtraScanRoots(roots) {
  const normalized = normalizeExtraScanRoots(roots);
  const nextSig = JSON.stringify(normalized);
  if (nextSig !== configuredExtraScanRootsSig) {
    configuredExtraScanRoots = normalized;
    configuredExtraScanRootsSig = nextSig;
    dynamicScanDirListingMemo.clear();
  }
  return configuredExtraScanRoots;
}

export function getConfiguredExtraScanRoots() {
  return configuredExtraScanRoots;
}

export function clearDynamicDataRootsMemo() {
  dynamicScanDirListingMemo.clear();
}

/**
 * 综合静态标准目录、内置 Orca 多会话目录和用户自定义 `extraScanRoots`，动态解析当前有效产品根目录列表。
 */
export function resolveActiveProductDataRoots({
  env = process.env,
  homeDir = homedir(),
  geminiBase = '',
  platform = process.platform,
  extraScanRoots = configuredExtraScanRoots,
  includeHostExternalRoots = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() !== 'test.invalid',
  nowMs = Date.now(),
  dirMemo = dynamicScanDirListingMemo,
  statSyncFn = statSync,
  readdirSyncFn = readdirSync,
} = {}) {
  const effectiveGemini = String(geminiBase || '').trim() || resolveGeminiBaseDir(env, homeDir);
  const isDefaultRuntime =
    env === process.env &&
    platform === process.platform &&
    !geminiBase &&
    statSyncFn === statSync &&
    readdirSyncFn === readdirSync;
  const staticRoots = isDefaultRuntime
    ? PRODUCT_DATA_ROOTS
    : resolveProductDataRoots(env, homeDir, platform);

  const builtInPatterns = resolveBuiltInDynamicScanPatterns({
    env,
    homeDir,
    geminiBase: effectiveGemini,
    platform,
    includeHostExternalRoots,
  });
  const builtInExpanded = expandScanRootPatterns(builtInPatterns, {
    env,
    homeDir,
    geminiDir: effectiveGemini,
    platform,
    nowMs,
    dirMemo,
    statSyncFn,
    readdirSyncFn,
  });
  const customExpanded = expandScanRootPatterns(extraScanRoots, {
    env,
    homeDir,
    geminiDir: effectiveGemini,
    platform,
    nowMs,
    dirMemo,
    statSyncFn,
    readdirSyncFn,
  });
  const roots = dedupeDirCandidates(
    [...staticRoots, ...builtInExpanded.roots, ...customExpanded.roots],
    platform
  );
  return {
    roots,
    staticRoots,
    builtInDynamicRoots: builtInExpanded.roots,
    customRoots: customExpanded.roots,
    ruleMatchCounts: customExpanded.ruleMatchCounts,
  };
}

export function getActiveProductDataRoots() {
  const resolved = resolveActiveProductDataRoots();
  lastDynamicRootsStatus = {
    builtInCount: resolved.builtInDynamicRoots.length,
    customCount: resolved.customRoots.length,
    ruleMatchCounts: resolved.ruleMatchCounts,
  };
  return resolved.roots;
}

export function getDynamicDataRootsStatus() {
  if (lastDynamicRootsStatus.ruleMatchCounts.length !== configuredExtraScanRoots.length) {
    getActiveProductDataRoots();
  }
  return {
    builtInCount: lastDynamicRootsStatus.builtInCount,
    customCount: lastDynamicRootsStatus.customCount,
    ruleMatchCounts: [...lastDynamicRootsStatus.ruleMatchCounts],
  };
}

export function getActiveConversationDirs() {
  return getActiveProductDataRoots().map((root) => join(root, 'conversations'));
}

export function getActiveBrainDirs() {
  return getActiveProductDataRoots().map((root) => join(root, 'brain'));
}

export function getActiveAnnotationDirs() {
  return getActiveProductDataRoots().map((root) => join(root, 'annotations'));
}

export function getActiveDaemonDirs() {
  return dedupeDirCandidates([
    ...DAEMON_DIRS,
    ...getActiveProductDataRoots().map((root) => join(root, 'daemon')),
  ]);
}

export function getActiveDeepStatsCacheCandidates() {
  return dedupeDirCandidates([
    ...DEEP_STATS_CACHE_CANDIDATES,
    ...getActiveBrainDirs().map((dir) => join(dir, '.deep_stats_cache.json')),
  ]);
}

/**
 * Antigravity 本地 Language Server Connect RPC 端点与鉴权 Token（支持环境变量静态注入与进程/守护文件动态发现）。
 */
const rawLsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const LS_PROTOCOL = /^https:\/\//i.test(rawLsAddr) ? 'https' : 'http';
export const LS_ADDR = rawLsAddr.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
export const LS_BASE_URL = LS_ADDR ? `${LS_PROTOCOL}://${LS_ADDR}` : '';
export const CSRF_TOKEN =
  process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;

export const lsRuntimeEndpoint = {
  addr: LS_ADDR,
  baseUrl: LS_BASE_URL,
  csrfToken: CSRF_TOKEN || '',
  isDynamic: false,
};

/**
 * 动态更新运行时 Language Server / Hub RPC 连接端点与 CSRF 令牌。
 *
 * @param {string} nextAddr
 * @param {string} nextCsrfToken
 * @param {{ isDynamic?: boolean }} [opts]
 */
export function setLsRuntimeEndpoint(nextAddr, nextCsrfToken, { isDynamic = true } = {}) {
  const raw = String(nextAddr || '').trim();
  const proto = /^https:\/\//i.test(raw) ? 'https' : 'http';
  const cleanAddr = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  lsRuntimeEndpoint.addr = cleanAddr;
  lsRuntimeEndpoint.baseUrl = cleanAddr ? `${proto}://${cleanAddr}` : '';
  lsRuntimeEndpoint.csrfToken = String(nextCsrfToken || '').trim();
  lsRuntimeEndpoint.isDynamic = Boolean(cleanAddr && isDynamic);
}

/** 官方配额摘要 10 秒短期缓存与失败退避冷却记录。 */
export const quotaSummaryCache = {
  ts: 0,
  lastAttemptTs: 0,
  accountName: '',
  accountGeneration: 0,
  data: null,
  error: null,
};

let cachedHostProcVersion = null;

/**
 * 判断当前进程是否运行在 WSL / WSL2 Linux 子系统内。
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   procVersion?: string | null,
 *   readProcVersion?: (() => string) | null,
 * }} [options]
 * @returns {boolean}
 */
export function isWslEnvironment({
  platform = process.platform,
  env = process.env,
  procVersion = null,
  readProcVersion = null,
} = {}) {
  if (platform !== 'linux') return false;
  if (String(env?.WSL_DISTRO_NAME || '').trim() || String(env?.WSL_INTEROP || '').trim()) {
    return true;
  }
  if (typeof procVersion === 'string') {
    return /microsoft|wsl/i.test(procVersion);
  }
  if (typeof readProcVersion === 'function') {
    try {
      return /microsoft|wsl/i.test(String(readProcVersion() || ''));
    } catch {
      return false;
    }
  }
  if (process.platform !== 'linux' || env !== process.env) return false;
  if (cachedHostProcVersion === null) {
    try {
      cachedHostProcVersion = existsSync('/proc/version')
        ? String(readFileSync('/proc/version', 'utf8') || '')
        : '';
    } catch {
      cachedHostProcVersion = '';
    }
  }
  return /microsoft|wsl/i.test(cachedHostProcVersion);
}

const REMOTE_SERVER_PATH_RE =
  /(?:^|[\\/])\.?(?:antigravity(?:[-_]ide)?|vscode)-server(?:[\\/]|$)/i;

/**
 * 识别当前 Sidecar 是否运行于无本机桌面 GUI 的远端环境（WSL2 / Remote SSH / `antigravity-server`）。
 * 严格避免误判常规本地 Linux 桌面会话（含本机桌面终端或集成终端启动的桌面客户端）。
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   procVersion?: string | null,
 *   readProcVersion?: (() => string) | null,
 *   execPath?: string | null,
 * }} [options]
 * @returns {{
 *   isWslRemote: boolean,
 *   isRemoteSsh: boolean,
 *   isRemoteHost: boolean,
 *   remoteKind: 'wsl' | 'ssh' | '',
 * }}
 */
export function detectRemoteHostEnvironment({
  env = process.env,
  platform = process.platform,
  procVersion = null,
  readProcVersion = null,
  execPath = null,
} = {}) {
  const isWslRemote = isWslEnvironment({ platform, env, procVersion, readProcVersion });
  const hasSshSessionEnv = Boolean(
    String(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY || '').trim()
  );
  const hasExplicitRemoteFlag = /^(?:1|true)$/i.test(String(env?.ANTIGRAVITY_REMOTE || '').trim());
  const effectiveExecPath =
    typeof execPath === 'string'
      ? execPath
      : env === process.env && typeof process !== 'undefined'
        ? String(process.execPath || '')
        : '';
  const hasRemoteServerPath = [
    effectiveExecPath,
    env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
    env?.ANTIGRAVITY_AGENTAPI_EXE,
    env?.USAGE_MONITOR_HOST_EXE,
    env?.CHROME_DEVTOOLS_MCP_JS,
    env?.VSCODE_AGENT_FOLDER,
  ].some((rawPath) => REMOTE_SERVER_PATH_RE.test(String(rawPath || '').trim()));
  const hasHeadlessVsCodeRemoteIpc = Boolean(
    platform === 'linux' &&
      !String(env?.DISPLAY || '').trim() &&
      !String(env?.WAYLAND_DISPLAY || '').trim() &&
      String(env?.VSCODE_IPC_HOOK_CLI || '').trim()
  );

  const isRemoteSsh = Boolean(
    hasSshSessionEnv || hasExplicitRemoteFlag || hasRemoteServerPath || hasHeadlessVsCodeRemoteIpc
  );
  const isRemoteHost = Boolean(isWslRemote || isRemoteSsh);
  const remoteKind = isWslRemote ? 'wsl' : isRemoteSsh ? 'ssh' : '';

  return {
    isWslRemote,
    isRemoteSsh,
    isRemoteHost,
    remoteKind,
  };
}
