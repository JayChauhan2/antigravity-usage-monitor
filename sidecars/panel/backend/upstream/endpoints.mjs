/**
 * @fileoverview 多窗口 / SSH 远端端点注册表与按端点隔离的运行时状态存储。
 *
 * 职责：
 * 1. 管理 `'local'`（委托既有本机全局状态，100% 向后兼容）与每个 SSH/远端窗口的独立端点上下文；
 * 2. 为每个远端端点维护隔离的轨迹缓存、配额缓存、模型目录缓存、扫描冷却表与实时活动缓存；
 * 3. 对具备稳定主机标识的 SSH 端点按 `<prefix>-<sha256_12>.json` 原子持久化至 `DATA_DIR/remote_caches/`，
 *    临时端口端点仅驻留内存，防止磁盘残留垃圾文件；
 * 4. 维护同一远端主机的多窗口 CDP `targets` 映射、Tier-1 失败熔断器与 `inFlightCount` 防误回收保护。
 */


import { join } from 'node:path';
import { DATA_DIR, DEEP_STATS_COVERAGE_MEMO_FILE, lsRuntimeEndpoint, quotaSummaryCache } from '../core/environment.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { createHash } from 'node:crypto';
import { createTrajectoryCacheStore } from '../storage/cache/store.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import {
  closeTrajectoryCacheConnection,
  flushTrajectoryCacheNow,
  getCachedTrajectory,
  getCachedTrajectoryEntryByLower,
  getHydratedTrajectory,
  getHydratedTrajectoryEntryByLower,
  getLocalTrajectoryCacheStore,
  hasPendingTrajectoryCacheSave,
  listCachedTrajectoryEntries,
  persistTrajectoryCacheIfNeeded,
  removeCachedTrajectory,
  setCachedTrajectory,
} from '../storage/cache/local-store.mjs';
import { externalDeepStatsMemo } from '../sources/external-stats.mjs';
import { existsSync, rmSync } from 'node:fs';
import { localSummaryMemo } from '../storage/sqlite/native-summary.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';

const ENDPOINT_ID_REMOTE_RE = /^remote:[a-zA-Z0-9._:@-]{1,120}$/;

const ENDPOINT_STALE_TTL_MS = 60_000;

const ENDPOINT_TIER2_COOLDOWN_MS = 60_000;

const ENDPOINT_REMOTE_CACHE_DIR = join(DATA_DIR, 'remote_caches');

const remoteEndpointRegistry = new Map();

let nextEndpointInstanceId = 0;

let registeredWindowRpcInvoker = null;

/**
 * 校验并归一化 `endpointId`；空值默认回退 `'local'`，非法格式返回 `null`。
 *
 * @param {unknown} rawId
 * @returns {string|null}
 */
export function normalizeEndpointId(rawId) {
  if (rawId === undefined || rawId === null || rawId === '') {
    return LOCAL_ENDPOINT_ID;
  }
  const text = String(rawId).trim();
  if (!text || text === LOCAL_ENDPOINT_ID) {
    return LOCAL_ENDPOINT_ID;
  }
  if (!ENDPOINT_ID_REMOTE_RE.test(text)) {
    return null;
  }
  return text;
}

/**
 * 根据稳定主机名或回环 origin 构造确定性的远端 `endpointId` 与磁盘持久化标识。
 *
 * @param {{ origin?: string, hostLabel?: string, stableHostKey?: string }} info
 * @returns {{ id: string, label: string, stableHostKey: string, hasStableHostKey: boolean }}
 */
export function buildRemoteEndpointIdentity({ origin = '', hostLabel = '', stableHostKey = '' } = {}) {
  const cleanStable = String(stableHostKey || '').trim();
  const cleanLabel = String(hostLabel || cleanStable || '').trim();
  const cleanOrigin = String(origin || '').trim();

  let parsedHostPort = '';
  if (cleanOrigin) {
    try {
      const parsed = new URL(cleanOrigin);
      parsedHostPort = parsed.host;
    } catch {
      // 忽略非法 URL
    }
  }

  if (cleanStable) {
    const safePrefix = cleanStable
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'ssh';
    const hash = createHash('sha256').update(cleanStable.toLowerCase()).digest('hex').slice(0, 12);
    return {
      id: `remote:ssh-${safePrefix}-${hash}`,
      label: cleanLabel || cleanStable,
      stableHostKey: cleanStable.toLowerCase(),
      hasStableHostKey: true,
    };
  }

  const originBasis = (parsedHostPort || cleanOrigin || 'unknown').toLowerCase();
  const safeOrigin = originBasis
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'unknown';
  const hash = createHash('sha256').update(originBasis).digest('hex').slice(0, 8);
  return {
    id: `remote:${safeOrigin}-${hash}`,
    label: cleanLabel || parsedHostPort || 'SSH',
    stableHostKey: '',
    hasStableHostKey: false,
  };
}

function buildRemoteCacheFilePaths(stableHostKey) {
  if (!stableHostKey) return { cacheFilePath: '', sqliteFilePath: '' };
  const safePrefix = stableHostKey
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'ssh';
  const hash = createHash('sha256').update(stableHostKey.toLowerCase()).digest('hex').slice(0, 12);
  // 前缀加上 `ssh-` 可彻底规避 Windows 保留文件名（CON/NUL/PRN/AUX/COM1 等）
  return {
    cacheFilePath: join(ENDPOINT_REMOTE_CACHE_DIR, `ssh-${safePrefix}-${hash}.json`),
    sqliteFilePath: join(ENDPOINT_REMOTE_CACHE_DIR, `ssh-${safePrefix}-${hash}.sqlite`),
  };
}

function createRemoteQuotaCache() {
  return {
    ts: 0,
    lastAttemptTs: 0,
    accountName: '',
    accountGeneration: 0,
    data: null,
    error: null,
  };
}

function createRemoteEndpointStore(cacheFilePath, sqliteFilePath = '') {
  return createTrajectoryCacheStore({
    cacheFilePath,
    sqliteFilePath,
    loadJsonFn: loadJson,
    shouldBypassThrottleFn: (allowThrottleInTest) =>
      lsRuntimeEndpoint.addr === 'test.invalid' && !allowThrottleInTest,
    reuseWriteConnection:
      !process?.env?.NODE_TEST_CONTEXT &&
      process?.env?.USAGE_MONITOR_SESSION_SCAN_WORKER !== '1',
  });
}

const LOOPBACK_HTTP_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i;

/**
 * 判断端点是否为真正隔离在远端机器（SSH / WSL 等）的端点：
 * 本机 VS Code 官方扩展启动的独立 Hub (`isLocalVsCode: true`) 虽有独立 RPC 端口与配额缓存，
 * 但与本机 Antigravity 共用本机磁盘、摘要库与永久账本，不属于远端主机。
 *
 * @param {object|null|undefined} endpoint
 * @returns {boolean}
 */
export function isTrueRemoteEndpoint(endpoint) {
  return Boolean(endpoint && endpoint.isRemote && !endpoint.isLocalVsCode);
}

/**
 * 注册或更新一个 SSH / 远端窗口端点（幂等；同一远端主机多窗口共享端点并分离保活 UI 目标与可发起同源 RPC 的回环目标）。
 *
 * @param {{
 *   id?: string,
 *   origin?: string,
 *   baseUrl?: string,
 *   csrfToken?: string,
 *   wsUrl?: string,
 *   canInvokeRpc?: boolean,
 *   rpcWsUrls?: string[],
 *   clearRpcTargets?: boolean,
 *   tier1Verified?: boolean,
 *   tier1Only?: boolean,
 *   isLocalVsCode?: boolean,
 *   isDesktopSsh?: boolean,
 *   clearConnection?: boolean,
 *   onDisposeKey?: string,
 *   onDispose?: (() => void)|null,
 *   label?: string,
 *   stableHostKey?: string,
 * }} info
 */
export function registerRemoteEndpoint(info = {}) {
  const identity = info.id && ENDPOINT_ID_REMOTE_RE.test(info.id)
    ? {
        id: info.id,
        label: String(info.label || info.stableHostKey || 'SSH').trim() || 'SSH',
        stableHostKey: String(info.stableHostKey || '').trim().toLowerCase(),
        hasStableHostKey: Boolean(String(info.stableHostKey || '').trim()),
      }
    : buildRemoteEndpointIdentity({
        origin: info.origin || info.baseUrl,
        hostLabel: info.label,
        stableHostKey: info.stableHostKey,
      });

  const nowMs = Date.now();
  const cleanOrigin = String(info.origin || '').trim().replace(/\/+$/, '');
  const cleanBaseUrl = String(info.baseUrl || cleanOrigin).trim().replace(/\/+$/, '');
  const cleanCsrf = String(info.csrfToken || '').trim();
  const cleanWsUrl = String(info.wsUrl || '').trim();
  const inferredCanRpc =
    typeof info.canInvokeRpc === 'boolean'
      ? info.canInvokeRpc
      : LOOPBACK_HTTP_ORIGIN_RE.test(cleanOrigin || cleanBaseUrl);

  let entry = remoteEndpointRegistry.get(identity.id);
  if (!entry) {
    const { cacheFilePath, sqliteFilePath } = identity.hasStableHostKey
      ? buildRemoteCacheFilePaths(identity.stableHostKey)
      : { cacheFilePath: '', sqliteFilePath: '' };
    entry = {
      id: identity.id,
      instanceId: ++nextEndpointInstanceId,
      isRemote: true,
      isLocalVsCode: info.isLocalVsCode === true,
      label: identity.label,
      stableHostKey: identity.stableHostKey,
      hasStableHostKey: identity.hasStableHostKey,
      origin: cleanOrigin,
      baseUrl: cleanBaseUrl,
      csrfToken: cleanCsrf,
      tier1Verified: Boolean(info.tier1Verified),
      tier1Only: info.tier1Only === true,
      targets: new Map(),
      disposeCallbacks: new Map(),
      lastSeenMs: nowMs,
      preferTier2UntilMs: 0,
      inFlightCount: 0,
      store: info.isLocalVsCode === true ? null : createRemoteEndpointStore(cacheFilePath, sqliteFilePath),
      quotaSummaryCache: createRemoteQuotaCache(),
      contextModelCatalog: null,
      failedFetchCooldownMap: new Map(),
      liveActivityMemo: new Map(),
      lastKnownLiveCascadeIds: null,
    };
    remoteEndpointRegistry.set(identity.id, entry);
  } else {
    entry.lastSeenMs = nowMs;
    if (identity.label) entry.label = identity.label;
    if (info.clearConnection === true && !cleanOrigin && !cleanBaseUrl) {
      entry.origin = '';
      entry.baseUrl = '';
      entry.csrfToken = '';
      entry.preferTier2UntilMs = 0;
    } else {
      if (cleanOrigin) entry.origin = cleanOrigin;

      const existingTarget = cleanWsUrl ? entry.targets.get(cleanWsUrl) : null;
      const isAlreadyKnownPair = Array.from(entry.targets.values()).some(
        (t) =>
          (!cleanBaseUrl || t.baseUrl === cleanBaseUrl) &&
          (!cleanCsrf || t.csrfToken === cleanCsrf)
      );
      const baseUrlChanged = Boolean(cleanBaseUrl && entry.baseUrl && entry.baseUrl !== cleanBaseUrl);

      if (cleanBaseUrl) {
        if (baseUrlChanged && !isAlreadyKnownPair) {
          entry.preferTier2UntilMs = 0;
          if (!cleanCsrf) {
            // 远端隧道换端口重连且 2.33.0+ 未暴露 csrfToken 时清除旧端口残留令牌
            entry.csrfToken = '';
          }
          if (typeof info.tier1Verified !== 'boolean') {
            entry.tier1Verified = false;
          }
        }
        entry.baseUrl = cleanBaseUrl;
      }
      if (cleanCsrf) {
        if (entry.csrfToken !== cleanCsrf && !isAlreadyKnownPair) {
          entry.preferTier2UntilMs = 0;
        }
        entry.csrfToken = cleanCsrf;
      } else if (entry.isLocalVsCode || (existingTarget && baseUrlChanged && !isAlreadyKnownPair)) {
        entry.csrfToken = '';
      }
    }
    if (typeof info.tier1Verified === 'boolean') {
      entry.tier1Verified = info.tier1Verified;
    }
    if (typeof info.tier1Only === 'boolean') {
      entry.tier1Only = info.tier1Only;
    }
  }

  if (typeof info.onDispose === 'function') {
    const disposeKey = String(info.onDisposeKey || 'default');
    entry.disposeCallbacks.set(disposeKey, info.onDispose);
  }

  if (info.clearRpcTargets === true) {
    for (const [k, rec] of entry.targets.entries()) {
      if (rec?.canInvokeRpc === true && k !== cleanWsUrl) {
        entry.targets.delete(k);
      }
    }
  }

  if (cleanWsUrl) {
    // A still-open window may switch from a host key to origin isolation. TTL
    // pruning cannot detach it while its WebSocket remains in the active set.
    if (info.isDesktopSsh) {
      for (const other of remoteEndpointRegistry.values()) {
        if (other !== entry) other.targets.delete(cleanWsUrl);
      }
    }
    entry.targets.set(cleanWsUrl, {
      wsUrl: cleanWsUrl,
      origin: cleanOrigin || entry.origin,
      baseUrl: cleanBaseUrl || entry.baseUrl,
      csrfToken: cleanCsrf,
      canInvokeRpc: inferredCanRpc,
      lastSeenMs: nowMs,
    });
  }

  if (Array.isArray(info.rpcWsUrls)) {
    for (const rawRpcWs of info.rpcWsUrls) {
      const rpcWs = String(rawRpcWs || '').trim();
      if (!rpcWs) continue;
      entry.targets.set(rpcWs, {
        wsUrl: rpcWs,
        origin: cleanOrigin || entry.origin,
        baseUrl: cleanBaseUrl || entry.baseUrl,
        csrfToken: cleanCsrf || entry.csrfToken,
        canInvokeRpc: true,
        lastSeenMs: nowMs,
      });
    }
  }

  return entry;
}

/**
 * 获取已注册的远端端点对象；`'local'` 或未注册时返回 `null`。
 *
 * @param {string} endpointId
 */
export function getRegisteredRemoteEndpoint(endpointId) {
  const norm = normalizeEndpointId(endpointId);
  if (!norm || norm === LOCAL_ENDPOINT_ID) return null;
  return remoteEndpointRegistry.get(norm) || null;
}

/**
 * 解析并校验请求目标端点：
 * - `'local'` 返回 `{ ok: true, isRemote: false, id: 'local', endpoint: null }`；
 * - 已注册远端返回 `{ ok: true, isRemote: true, id, endpoint }`；
 * - 非法格式返回 `{ ok: false, status: 400, error: 'Invalid endpointId' }`；
 * - 合法但暂未注册的远端返回 `{ ok: false, status: 503, retryable: true, error: 'Remote endpoint initializing' }`。
 *
 * @param {unknown} rawEndpointId
 */
export function resolveEndpointContext(rawEndpointId) {
  const norm = normalizeEndpointId(rawEndpointId);
  if (norm === null) {
    return { ok: false, status: 400, retryable: false, error: 'Invalid endpointId' };
  }
  if (norm === LOCAL_ENDPOINT_ID) {
    return {
      ok: true,
      isRemote: false,
      isTrueRemote: false,
      isLocalVsCode: false,
      id: LOCAL_ENDPOINT_ID,
      label: '',
      endpoint: null,
    };
  }
  const entry = remoteEndpointRegistry.get(norm);
  if (!entry) {
    return {
      ok: false,
      status: 503,
      retryable: true,
      error: 'Remote endpoint initializing',
    };
  }
  return {
    ok: true,
    isRemote: true,
    isTrueRemote: isTrueRemoteEndpoint(entry),
    isLocalVsCode: entry.isLocalVsCode === true,
    id: entry.id,
    label: entry.isLocalVsCode ? '' : (entry.label || 'SSH'),
    endpoint: entry,
  };
}

/**
 * 返回目标端点对应的统一轨迹缓存读写适配器（`'local'` 委托给 `config.mjs` 原生缓存）。
 *
 * @param {object|string|null} [endpointOrId=null]
 */
export function getEndpointCacheStore(endpointOrId = null) {
  const ep =
    typeof endpointOrId === 'string'
      ? getRegisteredRemoteEndpoint(endpointOrId)
      : endpointOrId && typeof endpointOrId === 'object' && endpointOrId.isRemote
        ? endpointOrId
        : null;
  if (ep && isTrueRemoteEndpoint(ep) && ep.store) {
    return {
      isRemote: true,
      endpointId: ep.id,
      ...ep.store,
    };
  }
  const localStore = getLocalTrajectoryCacheStore();
  return {
    isRemote: false,
    endpointId: LOCAL_ENDPOINT_ID,
    isSqliteBacked: Boolean(localStore?.isSqliteBacked),
    getCachedTrajectory,
    getCachedTrajectoryEntryByLower,
    getHydratedTrajectory,
    getHydratedTrajectoryEntryByLower,
    listCachedTrajectoryEntries,
    setCachedTrajectory,
    removeCachedTrajectory,
    hasPendingTrajectoryCacheSave,
    persistTrajectoryCacheIfNeeded,
    flushTrajectoryCacheNow,
    closeSqliteConnection: closeTrajectoryCacheConnection,
    getDirtySessionCount: () => localStore.getDirtySessionCount(),
    getHotSessionCount: () => localStore.getHotSessionCount(),
    isConversationCold: (cid) => localStore.isConversationCold(cid),
    clearCache: clearRuntimeCaches,
  };
}

/**
 * 返回目标端点对应的配额缓存容器。
 *
 * @param {object|string|null} [endpointOrId=null]
 */
export function getEndpointQuotaCache(endpointOrId = null) {
  const ep =
    typeof endpointOrId === 'string'
      ? getRegisteredRemoteEndpoint(endpointOrId)
      : endpointOrId && typeof endpointOrId === 'object' && endpointOrId.isRemote
        ? endpointOrId
        : null;
  return ep?.quotaSummaryCache || quotaSummaryCache;
}

/**
 * 清空目标远端端点的内存与持久化缓存（包含配额、模型目录、扫描冷却表与实时活动缓存）。
 *
 * @param {string} endpointId
 * @param {{ liveCascadeIds?: Iterable<string> | null }} [options]
 * @returns {boolean}
 */
export function clearRemoteEndpointCaches(endpointId, options = {}) {
  const ep = getRegisteredRemoteEndpoint(endpointId);
  if (!ep) return false;
  const liveCascadeIds =
    options && Object.prototype.hasOwnProperty.call(options, 'liveCascadeIds')
      ? options.liveCascadeIds
      : ep.lastKnownLiveCascadeIds;
  const ok = ep.store ? ep.store.clearCache({ liveCascadeIds }) : true;
  if (!ok) return false;
  ep.failedFetchCooldownMap.clear();
  ep.liveActivityMemo.clear();
  ep.lastKnownLiveCascadeIds = null;
  ep.contextModelCatalog = null;
  ep.quotaSummaryCache.ts = 0;
  ep.quotaSummaryCache.lastAttemptTs = 0;
  ep.quotaSummaryCache.accountName = '';
  ep.quotaSummaryCache.accountGeneration += 1;
  ep.quotaSummaryCache.data = null;
  ep.quotaSummaryCache.error = null;
  return true;
}

/**
 * 为远端端点挑选存活的 CDP `wsUrl` 列表（按最近活跃时间倒序，便于多窗口故障转移）。
 *
 * @param {object|null} endpoint
 * @returns {string[]}
 */
export function getRemoteEndpointTargetWsUrls(endpoint) {
  if (!endpoint?.targets || !(endpoint.targets instanceof Map)) return [];
  return Array.from(endpoint.targets.values())
    .filter((t) => Boolean(t?.wsUrl) && t.canInvokeRpc !== false)
    .sort((a, b) => (b.lastSeenMs || 0) - (a.lastSeenMs || 0))
    .map((t) => t.wsUrl);
}

/**
 * 当 Tier-1 回环直连失败（如 401/403/TLS/连接错误）时启用 60 秒熔断，优先改走 Tier-2 窗口同源通道。
 */
export function markRemoteEndpointPreferTier2(endpoint, cooldownMs = ENDPOINT_TIER2_COOLDOWN_MS) {
  if (endpoint && typeof endpoint === 'object') {
    endpoint.preferTier2UntilMs = Date.now() + Math.max(1000, Number(cooldownMs) || ENDPOINT_TIER2_COOLDOWN_MS);
  }
}

export function shouldRemoteEndpointPreferTier2(endpoint) {
  return Boolean(endpoint && Number(endpoint.preferTier2UntilMs || 0) > Date.now());
}

/**
 * 标记端点正在执行请求，避免并发 pruning 期间提前销毁。
 */
export function trackEndpointRequestStart(endpoint) {
  if (endpoint && typeof endpoint === 'object') {
    endpoint.inFlightCount = Math.max(0, Number(endpoint.inFlightCount || 0)) + 1;
  }
}

export function trackEndpointRequestEnd(endpoint) {
  if (endpoint && typeof endpoint === 'object') {
    endpoint.inFlightCount = Math.max(0, Number(endpoint.inFlightCount || 0) - 1);
  }
}

/**
 * 清理已关闭且超过宽限期（默认 60 秒）且无在途请求的远端端点；清理前刷盘并取消定时器。
 *
 * @param {Set<string>} activeRemoteWsUrls
 * @param {number} [ttlMs=60000]
 */
function runEndpointDisposeHooks(ep) {
  if (!ep?.disposeCallbacks) return;
  const fns =
    ep.disposeCallbacks instanceof Map
      ? Array.from(ep.disposeCallbacks.values())
      : ep.disposeCallbacks instanceof Set
        ? Array.from(ep.disposeCallbacks)
        : [];
  ep.disposeCallbacks.clear?.();
  for (const fn of fns) {
    try {
      fn();
    } catch {
      // 忽略单个清理回调异常
    }
  }
}

export function pruneStaleRemoteEndpoints(activeRemoteWsUrls, ttlMs = ENDPOINT_STALE_TTL_MS) {
  const nowMs = Date.now();
  const activeSet = activeRemoteWsUrls instanceof Set ? activeRemoteWsUrls : new Set();

  for (const [id, ep] of remoteEndpointRegistry.entries()) {
    for (const [wsUrl, tInfo] of ep.targets.entries()) {
      if (!activeSet.has(wsUrl) && nowMs - (tInfo.lastSeenMs || 0) >= ttlMs) {
        ep.targets.delete(wsUrl);
      }
    }
    const stillActive = Array.from(ep.targets.keys()).some((wsUrl) => activeSet.has(wsUrl));
    if (stillActive) {
      ep.lastSeenMs = nowMs;
      continue;
    }
    if (ep.inFlightCount > 0) continue;
    if (nowMs - (ep.lastSeenMs || 0) >= ttlMs) {
      if (ep.store?.hasPendingTrajectoryCacheSave?.()) {
        ep.store.flushTrajectoryCacheNow();
      }
      ep.store?.cancelFlushTimer?.();
      ep.store?.closeSqliteConnection?.();
      runEndpointDisposeHooks(ep);
      remoteEndpointRegistry.delete(id);
    }
  }
}

export function listRegisteredRemoteEndpoints() {
  return Array.from(remoteEndpointRegistry.values());
}

export function clearRemoteEndpointRegistry() {
  for (const ep of remoteEndpointRegistry.values()) {
    ep.store?.cancelFlushTimer?.();
    ep.store?.closeSqliteConnection?.();
    runEndpointDisposeHooks(ep);
  }
  remoteEndpointRegistry.clear();
}

/**
 * 注册 Tier-2 窗口同源 RPC 执行器（由 `bridge/controller.mjs` 绑定 CDP `evaluateOnTarget`）。
 *
 * @param {((endpoint: object, method: string, body: object, timeoutMs: number) => Promise<object>)|null} invoker
 */
export function setRemoteWindowRpcInvoker(invoker) {
  registeredWindowRpcInvoker = typeof invoker === 'function' ? invoker : null;
}

export function getRemoteWindowRpcInvoker() {
  return registeredWindowRpcInvoker;
}

export function flushAllEndpointCachesNow() {
  stopLocalCloudSummariesStream();
  try {
    if (hasPendingTrajectoryCacheSave()) {
      flushTrajectoryCacheNow();
    }
  } catch {
    // 忽略关闭阶段本机刷盘异常
  } finally {
    try {
      closeTrajectoryCacheConnection();
    } catch {
      // 忽略关闭阶段连接释放异常
    }
  }
  for (const ep of remoteEndpointRegistry.values()) {
    try {
      if (ep.store?.hasPendingTrajectoryCacheSave?.()) {
        ep.store.flushTrajectoryCacheNow();
      }
    } catch {
      // 忽略关闭阶段远端端点刷盘异常
    } finally {
      try {
        ep.store?.cancelFlushTimer?.();
        ep.store?.closeSqliteConnection?.();
      } catch {
        // 忽略关闭阶段远端端点释放异常
      }
    }
  }
}

if (typeof process !== 'undefined' && typeof process?.once === 'function') {
  process.once('exit', () => {
    flushAllEndpointCachesNow();
  });
}

/**
 * 清空内存态轨迹缓存、外部深层统计 Memo 与配额摘要短期缓存，并将磁盘缓存重置为空对象。
 * 空缓存落盘成功后再清理内存，写入失败时可继续使用内存数据并重试。
 *
 * @returns {boolean} 是否成功写回空白缓存文件
 */
export function clearRuntimeCaches(options = {}) {
  if (!getLocalTrajectoryCacheStore().clearCache(options)) return false;
  externalDeepStatsMemo.sig = '';
  externalDeepStatsMemo.loaded = false;
  externalDeepStatsMemo.pruned = false;
  externalDeepStatsMemo.coveredPairs = null;
  externalDeepStatsMemo.convos.clear();
  try {
    const normMemo = String(DEEP_STATS_COVERAGE_MEMO_FILE || '').replace(/\\/g, '/');
    if (
      normMemo &&
      !normMemo.startsWith('/test/') &&
      !normMemo.startsWith('/test-home/') &&
      existsSync(DEEP_STATS_COVERAGE_MEMO_FILE)
    ) {
      rmSync(DEEP_STATS_COVERAGE_MEMO_FILE, { force: true });
    }
  } catch {
    // 忽略清理覆盖跳过缓存异常
  }
  if (!options?.preserveFreshSummaryMemo) {
    resetLocalCloudSummariesState();
    localSummaryMemo.sig = '';
    localSummaryMemo.byId.clear();
    localSummaryMemo.available = false;
    localSummaryMemo.summariesObj = {};
    localSummaryMemo.sideQuestionParents = {};
    localSummaryMemo.refreshedAtMs = 0;
    localSummaryMemo.byRootsKey.clear();
    localSummaryMemo.byDbPath.clear();
  }
  quotaSummaryCache.ts = 0;
  quotaSummaryCache.lastAttemptTs = 0;
  quotaSummaryCache.accountName = '';
  quotaSummaryCache.accountGeneration += 1;
  quotaSummaryCache.data = null;
  quotaSummaryCache.error = null;
  return true;
}

export function buildEndpointErrorResponse(epCtx) {
  return {
    status: Number(epCtx?.status || 400),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      error: epCtx?.error || 'Invalid endpointId',
      ...(epCtx?.retryable ? { retryable: true } : {}),
    }),
  };
}

export function resolveActionEndpoint(data, opts) {
  const rawId =
    opts && opts.endpointId !== undefined
      ? opts.endpointId
      : isPlainObject(data) && data.endpointId !== undefined
        ? data.endpointId
        : undefined;
  return resolveEndpointContext(rawId);
}

export function stripEndpointField(data) {
  if (!isPlainObject(data) || !Object.prototype.hasOwnProperty.call(data, 'endpointId')) {
    return data;
  }
  const { endpointId: _ignored, ...rest } = data;
  return rest;
}

// ---------------------------------------------------------------------------
// Native Cloud Conversation Summaries Stream (`JetboxSubscribeToSummaries`)
// ---------------------------------------------------------------------------

const CLOUD_SUMMARIES_BACKEND_CLOUD = 2;
const CLOUD_SUMMARIES_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const CLOUD_SUMMARIES_INITIAL_WAIT_MS = 450;
const CLOUD_SUMMARIES_FORCE_WAIT_MS = 1200;
const CLOUD_SUMMARIES_AUTH_BACKOFF_MS = 60_000;
const CLOUD_SUMMARIES_BACKOFF_MS = Object.freeze([2000, 5000, 15_000, 30_000, 60_000]);
const CLOUD_SUMMARIES_EMPTY_OBJ = Object.freeze({});

let cloudSummariesCustomOpener = null;

const cloudSummariesState = {
  baseUrl: '',
  csrfToken: '',
  accountKey: '',
  summariesByLower: new Map(),
  summariesObj: CLOUD_SUMMARIES_EMPTY_OBJ,
  revision: 0,
  hasInitialSnapshot: false,
  connected: false,
  unsupportedBaseUrl: '',
  consecutiveErrors: 0,
  nextRetryAtMs: 0,
  lastFrameAtMs: 0,
  abortController: null,
  reconnectTimer: null,
  streamRunId: 0,
  initialWaitResolvers: [],
};

export function encodeConnectStreamFrame(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj ?? {}), 'utf8');
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = 0;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

export function drainConnectStreamFrames(inputBuffer, maxFrameBytes = CLOUD_SUMMARIES_MAX_FRAME_BYTES) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || []);
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 5) {
    const flags = buf[offset];
    const msgLen = buf.readUInt32BE(offset + 1);
    if (msgLen > maxFrameBytes) {
      throw new Error(`Connect stream frame exceeds limit (${msgLen} bytes)`);
    }
    if ((flags & 1) !== 0) {
      throw new Error('Compressed Connect stream frame is unsupported');
    }
    if (buf.length - offset < 5 + msgLen) {
      break;
    }
    const rawSlice = buf.subarray(offset + 5, offset + 5 + msgLen);
    offset += 5 + msgLen;
    let message = {};
    if (rawSlice.length > 0) {
      const text = rawSlice.toString('utf8').trim();
      if (text) message = JSON.parse(text);
    }
    frames.push({ flags, endStream: (flags & 2) !== 0, message });
  }
  const remainder = offset === 0 ? buf : offset >= buf.length ? Buffer.alloc(0) : buf.subarray(offset);
  return { frames, remainder };
}

export function applyCloudSummariesFrame(state, message) {
  if (!state || !(state.summariesByLower instanceof Map) || !message || typeof message !== 'object') {
    return false;
  }
  const updates =
    message.updates && typeof message.updates === 'object'
      ? message.updates
      : message.trajectorySummaries && typeof message.trajectorySummaries === 'object'
        ? message.trajectorySummaries
        : null;
  const deletes = Array.isArray(message.deletes) ? message.deletes : null;
  let mutated = false;
  if (updates) {
    for (const [rawId, rawSummary] of Object.entries(updates)) {
      const lower = String(rawId || '').trim().toLowerCase();
      if (!lower || !rawSummary || typeof rawSummary !== 'object') continue;
      const summary = rawSummary.cloud === true ? rawSummary : { ...rawSummary, cloud: true };
      state.summariesByLower.set(lower, { rawId, summary });
      mutated = true;
    }
  }
  if (deletes) {
    for (const delId of deletes) {
      const lower = String(delId || '').trim().toLowerCase();
      if (lower && state.summariesByLower.delete(lower)) {
        mutated = true;
      }
    }
  }
  if (mutated) {
    if (state.summariesByLower.size === 0) {
      state.summariesObj = CLOUD_SUMMARIES_EMPTY_OBJ;
    } else {
      const nextObj = {};
      for (const { rawId, summary } of state.summariesByLower.values()) {
        nextObj[rawId] = summary;
      }
      state.summariesObj = nextObj;
    }
    state.revision = Number(state.revision || 0) + 1;
  }
  state.lastFrameAtMs = Date.now();
  return mutated;
}

function resolveCloudSummariesInitialWaiters() {
  if (cloudSummariesState.initialWaitResolvers.length === 0) return;
  for (const fn of cloudSummariesState.initialWaitResolvers.splice(0)) {
    try { fn(); } catch { /* ignore */ }
  }
}

function clearCloudSummariesReconnectTimer() {
  if (cloudSummariesState.reconnectTimer) {
    clearTimeout(cloudSummariesState.reconnectTimer);
    cloudSummariesState.reconnectTimer = null;
  }
}

function createCloudStreamAbortController() {
  if (typeof AbortController === 'function') return new AbortController();
  const listeners = [];
  const signal = {
    aborted: false,
    addEventListener(type, fn) {
      if (type === 'abort' && typeof fn === 'function') listeners.push(fn);
    },
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      for (const fn of listeners.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
    },
  };
}

export function stopLocalCloudSummariesStream() {
  cloudSummariesState.streamRunId += 1;
  clearCloudSummariesReconnectTimer();
  const ac = cloudSummariesState.abortController;
  cloudSummariesState.abortController = null;
  cloudSummariesState.connected = false;
  if (ac) { try { ac.abort(); } catch { /* ignore */ } }
  resolveCloudSummariesInitialWaiters();
}

export function resetLocalCloudSummariesState() {
  stopLocalCloudSummariesStream();
  Object.assign(cloudSummariesState, {
    baseUrl: '', csrfToken: '', accountKey: '',
    summariesObj: CLOUD_SUMMARIES_EMPTY_OBJ, revision: 0,
    hasInitialSnapshot: false, unsupportedBaseUrl: '',
    consecutiveErrors: 0, nextRetryAtMs: 0, lastFrameAtMs: 0,
  });
  cloudSummariesState.summariesByLower.clear();
}

export function setCloudSummariesStreamOpener(opener) {
  cloudSummariesCustomOpener = typeof opener === 'function' ? opener : null;
}

export function peekLocalCloudSummariesSnapshot() {
  return cloudSummariesState.summariesObj;
}

export function hasLocalCloudSummariesAuthority() {
  return Boolean(cloudSummariesState.hasInitialSnapshot && cloudSummariesState.connected);
}

function scheduleCloudSummariesReconnect(baseUrl, csrfToken, delayMs) {
  clearCloudSummariesReconnectTimer();
  const safeDelay = Math.max(500, Number(delayMs) || CLOUD_SUMMARIES_BACKOFF_MS[0]);
  cloudSummariesState.nextRetryAtMs = Date.now() + safeDelay;
  const timer = setTimeout(() => {
    cloudSummariesState.reconnectTimer = null;
    if (
      cloudSummariesState.baseUrl === baseUrl &&
      cloudSummariesState.csrfToken === csrfToken &&
      !cloudSummariesState.abortController &&
      cloudSummariesState.unsupportedBaseUrl !== baseUrl
    ) {
      startLocalCloudSummariesStream(baseUrl, csrfToken);
    }
  }, safeDelay);
  timer?.unref?.();
  cloudSummariesState.reconnectTimer = timer;
}

function openUnrefConnectStream(baseUrl, csrfToken, bodyFrame, signal) {
  const urlStr = `${baseUrl}/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries`;
  const headers = {
    'Content-Type': 'application/connect+json',
    'Connect-Protocol-Version': '1',
    ...(csrfToken ? { 'X-Codeium-Csrf-Token': csrfToken } : {}),
  };
  const getBuiltin = typeof process?.getBuiltinModule === 'function' ? process.getBuiltinModule : null;
  if (!getBuiltin) {
    return fetch(urlStr, { method: 'POST', headers, body: bodyFrame, signal });
  }
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const mod = getBuiltin(isHttps ? 'node:https' : 'node:http');
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = mod.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(parsed.port || (isHttps ? 443 : 80)),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        ...(isHttps ? { rejectUnauthorized: false } : {}),
        headers: { ...headers, 'Content-Length': bodyFrame.length },
      },
      (res) => {
        res.socket?.unref?.();
        const status = Number(res.statusCode || 0);
        const ok = status >= 200 && status < 300;
        const chunks = [];
        let readWaiter = null;
        let ended = false;
        let streamErr = null;
        const wake = (val, isErr = false) => {
          if (!readWaiter) return;
          const w = readWaiter;
          readWaiter = null;
          if (isErr) w.reject(val);
          else w.resolve(val);
        };
        res.on('data', (chunk) => {
          if (ok && readWaiter) wake({ done: false, value: chunk });
          else chunks.push(chunk);
        });
        res.on('end', () => {
          ended = true;
          wake({ done: true, value: undefined });
        });
        res.on('error', (err) => {
          streamErr = err;
          ended = true;
          wake(err, true);
        });
        if (!settled) {
          settled = true;
          resolve({
            ok,
            status,
            text: () =>
              ended
                ? Promise.resolve(Buffer.concat(chunks).toString('utf8'))
                : new Promise((r) => res.once('end', () => r(Buffer.concat(chunks).toString('utf8')))),
            body: {
              getReader: () => ({
                read: () => {
                  if (chunks.length > 0) return Promise.resolve({ done: false, value: chunks.shift() });
                  if (streamErr) return Promise.reject(streamErr);
                  if (ended) return Promise.resolve({ done: true, value: undefined });
                  return new Promise((resP, rejP) => {
                    readWaiter = { resolve: resP, reject: rejP };
                  });
                },
                releaseLock: () => {},
              }),
            },
          });
        }
      }
    );
    req.on('socket', (sock) => sock?.unref?.());
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    if (signal) {
      if (signal.aborted) req.destroy();
      else signal.addEventListener('abort', () => req.destroy(), { once: true });
    }
    req.write(bodyFrame);
    req.end();
  });
}

function startLocalCloudSummariesStream(baseUrl, csrfToken) {
  if (!baseUrl || cloudSummariesState.unsupportedBaseUrl === baseUrl || cloudSummariesState.abortController) return;
  clearCloudSummariesReconnectTimer();
  const runId = ++cloudSummariesState.streamRunId;
  const ac = createCloudStreamAbortController();
  cloudSummariesState.abortController = ac;
  cloudSummariesState.baseUrl = baseUrl;
  cloudSummariesState.csrfToken = csrfToken;

  const openStream = cloudSummariesCustomOpener || openUnrefConnectStream;
  (async () => {
    let endStreamErrCode = '';
    let isUnsupported = false;
    let isAuthBlocked = false;
    try {
      const bodyFrame = encodeConnectStreamFrame({ backend: CLOUD_SUMMARIES_BACKEND_CLOUD });
      const res = await openStream(baseUrl, csrfToken, bodyFrame, ac.signal);
      if (runId !== cloudSummariesState.streamRunId) return;
      if (!res || !res.ok) {
        const status = Number(res?.status || 0);
        const errBody = await res?.text?.().catch(() => '') || '';
        if (status === 404 || status === 501 || /unimplemented|unknown method/i.test(errBody)) isUnsupported = true;
        else if (status === 401 || status === 403) isAuthBlocked = true;
        throw new Error(`JetboxSubscribeToSummaries failed (${status})`);
      }
      cloudSummariesState.connected = true;
      cloudSummariesState.consecutiveErrors = 0;
      cloudSummariesState.nextRetryAtMs = 0;
      const reader = typeof res.body?.getReader === 'function' ? res.body.getReader() : null;
      if (!reader) throw new Error('JetboxSubscribeToSummaries response body is not readable');
      let buf = Buffer.alloc(0);
      try {
        while (runId === cloudSummariesState.streamRunId) {
          const { done, value } = await reader.read();
          if (done || runId !== cloudSummariesState.streamRunId) break;
          if (!value || value.length === 0) continue;
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          const drained = drainConnectStreamFrames(buf);
          buf = drained.remainder;
          for (const frame of drained.frames) {
            if (frame.endStream) {
              endStreamErrCode = String(frame.message?.error?.code || '').trim().toLowerCase();
              if (endStreamErrCode === 'unimplemented') isUnsupported = true;
              else if (endStreamErrCode === 'unauthenticated' || endStreamErrCode === 'permission_denied') isAuthBlocked = true;
              break;
            }
            applyCloudSummariesFrame(cloudSummariesState, frame.message);
            if (!cloudSummariesState.hasInitialSnapshot) {
              cloudSummariesState.hasInitialSnapshot = true;
              resolveCloudSummariesInitialWaiters();
            }
          }
          if (endStreamErrCode) break;
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    } catch {
      // handled in finally via backoff / circuit breaker
    } finally {
      if (runId !== cloudSummariesState.streamRunId) return;
      cloudSummariesState.abortController = null;
      cloudSummariesState.connected = false;
      resolveCloudSummariesInitialWaiters();
      if (isUnsupported) {
        cloudSummariesState.unsupportedBaseUrl = baseUrl;
        cloudSummariesState.hasInitialSnapshot = true;
        return;
      }
      if (isAuthBlocked) {
        scheduleCloudSummariesReconnect(baseUrl, csrfToken, CLOUD_SUMMARIES_AUTH_BACKOFF_MS);
        return;
      }
      cloudSummariesState.consecutiveErrors += 1;
      const backoffIdx = Math.min(cloudSummariesState.consecutiveErrors - 1, CLOUD_SUMMARIES_BACKOFF_MS.length - 1);
      scheduleCloudSummariesReconnect(baseUrl, csrfToken, CLOUD_SUMMARIES_BACKOFF_MS[backoffIdx]);
    }
  })();
}

export async function getLocalCloudSummariesSnapshot({
  forceRefresh = false,
  accountName = '',
  signedOut = false,
  waitInitialMs = null,
} = {}) {
  const baseUrl = String(lsRuntimeEndpoint?.baseUrl || '').trim().replace(/\/+$/, '');
  const csrfToken = String(lsRuntimeEndpoint?.csrfToken || '').trim();
  const isTestBlocked =
    String(lsRuntimeEndpoint?.addr || '').trim() === 'test.invalid' && !cloudSummariesCustomOpener;
  if (signedOut || !baseUrl || isTestBlocked) {
    if (signedOut && cloudSummariesState.summariesByLower.size > 0) {
      resetLocalCloudSummariesState();
    }
    return CLOUD_SUMMARIES_EMPTY_OBJ;
  }

  const normAccount = String(accountName || '').trim().toLowerCase();
  const endpointChanged =
    Boolean(cloudSummariesState.baseUrl) &&
    (cloudSummariesState.baseUrl !== baseUrl || cloudSummariesState.csrfToken !== csrfToken);
  const accountChanged =
    Boolean(normAccount && cloudSummariesState.accountKey && cloudSummariesState.accountKey !== normAccount);

  if (endpointChanged || accountChanged) {
    stopLocalCloudSummariesStream();
    if (accountChanged) {
      cloudSummariesState.summariesByLower.clear();
      cloudSummariesState.summariesObj = CLOUD_SUMMARIES_EMPTY_OBJ;
      cloudSummariesState.hasInitialSnapshot = false;
    }
    if (endpointChanged) {
      cloudSummariesState.unsupportedBaseUrl = '';
      cloudSummariesState.consecutiveErrors = 0;
      cloudSummariesState.nextRetryAtMs = 0;
    }
  }
  if (normAccount) {
    cloudSummariesState.accountKey = normAccount;
  }

  if (cloudSummariesState.unsupportedBaseUrl === baseUrl) {
    return cloudSummariesState.summariesObj;
  }

  const nowMs = Date.now();
  const inBackoff = !forceRefresh && cloudSummariesState.nextRetryAtMs > nowMs;
  if (!cloudSummariesState.abortController && !inBackoff) {
    if (forceRefresh) {
      cloudSummariesState.consecutiveErrors = 0;
      cloudSummariesState.nextRetryAtMs = 0;
    }
    startLocalCloudSummariesStream(baseUrl, csrfToken);
  }

  const shouldWait =
    !cloudSummariesState.hasInitialSnapshot && Boolean(cloudSummariesState.abortController);
  if (shouldWait) {
    const budgetMs =
      typeof waitInitialMs === 'number' && Number.isFinite(waitInitialMs)
        ? Math.max(0, waitInitialMs)
        : forceRefresh
          ? CLOUD_SUMMARIES_FORCE_WAIT_MS
          : CLOUD_SUMMARIES_INITIAL_WAIT_MS;
    if (budgetMs > 0) {
      await new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        cloudSummariesState.initialWaitResolvers.push(finish);
        timer = setTimeout(finish, budgetMs);
        timer?.unref?.();
      });
    }
  }

  return cloudSummariesState.summariesObj;
}
