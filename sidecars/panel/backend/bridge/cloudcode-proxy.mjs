/**
 * @fileoverview 本地透明 CloudCode 反代与 `SetCloudCodeURL` 调度器 (`cloudcode-proxy.mjs`)。
 *
 * 用于在不修改宿主二进制、无需 `--dev_mode` 或自签证书的前提下，通过 Language Server 原生
 * `SetCloudCodeURL` RPC 将 `/v1internal:fetchAvailableModels` 流量经由 `127.0.0.1` 随机端口
 * 透明转发至官方 CloudCode 上游，并在响应中按模型改写 `CASCADE_USE_EXPERIMENT_CHECKPOINTER`
 * 实验配置（覆盖非 `self` 子代理与蜂群 worker），其余请求零缓冲流式透传。
 */

import {
  CC_PROXY_DEFAULT_TUNNEL_TIMEOUT_MS,
  CC_PROXY_SYS_PROXY_CACHE_MS,
  isCcProxyLoopbackHost,
  loadCcProxyNodeModules,
  normalizeCcProxyCandidateUrl,
  openCcProxyTunnelSocket,
} from '../upstream/proxy-transport.mjs';
import { resolveEffectivePluginProxyUrl } from '../proxy/system-proxy.mjs';
import {
  countDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../settings/schema.mjs';
import { loadSettings } from '../settings/store.mjs';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { getAntigravityDesktopLogDirs } from '../core/paths.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { callLsRpc } from '../upstream/rpc.mjs';
import { DATA_DIR, lsRuntimeEndpoint } from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import {
  buildObservedCloudCodeTrafficSnapshot,
  canonicalizeCcProxyRules,
  cloneBoundedUpstreamModelsCatalog,
  decompressCcProxyBody,
  extractPassivePolicySnapshotPatch,
  extractSanitizedGenerateRequestSummary,
  extractUpstreamCheckpointDefaults,
  rewriteFetchAvailableModelsPayload,
  rewriteListExperimentsPayload,
  sanitizeCcProxyRules,
} from './cloudcode-rewrites.mjs';

export {
  cloneBoundedUpstreamModelsCatalog,
  extractSanitizedGenerateRequestSummary,
  extractUpstreamCheckpointDefaults,
  rewriteFetchAvailableModelsPayload,
  rewriteListExperimentsPayload,
};

export const DEFAULT_UPSTREAM_CLOUDCODE_URL = 'https://daily-cloudcode-pa.googleapis.com';

const CC_PROXY_UPSTREAM_URL_RE = /https:\/\/[a-z0-9.-]*cloudcode-pa\.googleapis\.com/gi;
const CC_PROXY_MAX_LOG_READ_BYTES = 512 * 1024;
const CC_PROXY_RETRY_COOLDOWN_MS = 15_000;
const CC_PROXY_AGENT_FREE_SOCKET_TIMEOUT_MS = 25_000;
const CC_PROXY_HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
];

const CC_PROXY_MAX_ENDPOINT_STATS = 32;
const CC_PROXY_MAX_OBSERVED_PROMPTS = 8;
const CC_PROXY_MAX_REQ_TAP_BYTES = 2 * 1024 * 1024;
const CC_PROXY_MAX_RES_TAP_BYTES = 256 * 1024;

const CC_PROXY_TELEMETRY_ENDPOINT_RE =
  /^\/v1internal:(recordClientEvent|recordCodeAssistMetrics|recordTrajectoryAnalytics|uploadPerformanceProfile)(?:\?|$)/;
const CC_PROXY_GENERATE_ENDPOINT_RE =
  /^\/v1internal:(streamGenerateContent|generateContent)(?:\?|$)/;
const CC_PROXY_PASSIVE_CONFIG_RE =
  /^\/v1internal:(loadCodeAssist|listModelConfigs|fetchCodeCustomizationState|battleModeOverrides)(?:\?|$)/;
const CC_PROXY_V1_METHOD_RE = /^\/v1internal:([A-Za-z0-9_]+)(?:\?|$)/;

export function isValidUpstreamCloudCodeUrl(rawUrl, { allowHttp = false } = {}) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
      return false;
    }
    if (!allowHttp && isCcProxyLoopbackHost(parsed.hostname)) {
      return false;
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function readLogFileTailUtf8(filePath, sizeBytes, fsTailOps = null) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= CC_PROXY_MAX_LOG_READ_BYTES || !fsTailOps) {
    return readFileSync(filePath, 'utf8');
  }
  const { openSync, readSync, closeSync } = fsTailOps;
  const start = Math.max(0, sizeBytes - CC_PROXY_MAX_LOG_READ_BYTES);
  const length = sizeBytes - start;
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function getCcProxyLogCandidateDirs(env, platform, homeDir) {
  return getAntigravityDesktopLogDirs({
    env: env || {},
    platform,
    homeDir,
    includeLocalAppData: true,
    includeLegacyGemini: true,
  });
}

/**
 * 探测宿主真实上游 CloudCode URL（严格排除本地回环地址，防止自环）。
 *
 * @param {object} [opts]
 * @returns {string}
 */
export function detectUpstreamCloudCodeUrl({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsTailOps = null,
} = {}) {
  const envUrl = String(env?.ANTIGRAVITY_CLOUDCODE_URL || env?.CLOUDCODE_URL || '').trim();
  if (isValidUpstreamCloudCodeUrl(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }

  for (const dir of getCcProxyLogCandidateDirs(env, platform, homeDir)) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir)
        .filter((name) => /\.log$/i.test(String(name || '')))
        .map((name) => {
          const fullPath = join(dir, String(name));
          const st = statSync(fullPath);
          return { fullPath, mtimeMs: Number(st?.mtimeMs || 0), size: Number(st?.size || 0) };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of entries.slice(0, 5)) {
        const text = readLogFileTailUtf8(item.fullPath, item.size, fsTailOps);
        const matches = text.match(CC_PROXY_UPSTREAM_URL_RE);
        if (matches && matches.length > 0) {
          for (let i = matches.length - 1; i >= 0; i -= 1) {
            const candidate = matches[i].replace(/\/+$/, '');
            if (isValidUpstreamCloudCodeUrl(candidate)) {
              return candidate;
            }
          }
        }
      }
    } catch {
      // 忽略单个日志目录读取异常
    }
  }

  return DEFAULT_UPSTREAM_CLOUDCODE_URL;
}

/**
 * 创建本地 CloudCode 反代生命周期控制器。
 *
 * @param {object} [options]
 */
export function createCloudCodeProxyController({
  callRpcFn = callLsRpc,
  getEndpointFn = () => lsRuntimeEndpoint,
  detectUpstreamFn = null,
  detectProxyFn = null,
  allowHttpUpstream = false,
  allowTestEndpoint = false,
  retryCooldownMs = CC_PROXY_RETRY_COOLDOWN_MS,
  tunnelTimeoutMs = CC_PROXY_DEFAULT_TUNNEL_TIMEOUT_MS,
  upstreamTlsOptions = null,
  stateFilePath = '',
  loadJsonFn = loadJson,
  saveJsonFn = saveJson,
} = {}) {
  let server = null;
  let localUrl = '';
  let preferredPort = 0;
  let upstreamUrl = '';
  let lsSwitched = false;
  let stateHydratedOnce = false;
  let activeRules = {};
  let activeDevOverrides = {};
  let activeObserveEnabled = false;
  let activeBlockTelemetry = false;
  let upstreamDefaults = {};
  let upstreamRawCatalog = null;
  let upstreamRawCapturedAtMs = 0;
  let upstreamListExperiments = null;
  let blockedTelemetryCount = 0;
  let rewrittenRequestsCount = 0;
  const endpointStatsMap = new Map();
  const observedPromptsMap = new Map();
  let observedPolicies = {};
  let appliedSig = '';
  let lastFailedSig = '';
  let lastErrorAtMs = 0;
  let cachedSysProxy = { url: '', checkedAtMs: 0, host: '' };
  let activeAgentEntry = null;
  let syncChain = Promise.resolve();

  let status = {
    state: 'disabled', // 'disabled' | 'active' | 'error'
    active: false,
    ruleCount: 0,
    overrideCount: 0,
    observeEnabled: false,
    blockTelemetry: false,
    blockedTelemetryCount: 0,
    observedPromptsCount: 0,
    appliedModels: [],
    upstreamUrl: '',
    localUrl: '',
    syncedAtMs: 0,
    error: '',
  };

  function recordCcEndpointHit(reqUrl, { rewritten = false, blocked = false } = {}) {
    const m = CC_PROXY_V1_METHOD_RE.exec(String(reqUrl || ''));
    const name = m ? m[1] : 'other';
    let entry = endpointStatsMap.get(name);
    if (!entry) {
      if (endpointStatsMap.size >= CC_PROXY_MAX_ENDPOINT_STATS) {
        const oldestKey = endpointStatsMap.keys().next().value;
        if (oldestKey !== undefined) endpointStatsMap.delete(oldestKey);
      }
      entry = { name, count: 0, rewrittenCount: 0, blockedCount: 0, lastAtMs: 0 };
    } else {
      endpointStatsMap.delete(name);
    }
    entry.count += 1;
    if (rewritten) entry.rewrittenCount += 1;
    if (blocked) entry.blockedCount += 1;
    entry.lastAtMs = Date.now();
    endpointStatsMap.set(name, entry);
  }

  function storeObservedPromptSummary(summary) {
    if (!summary || !summary.model) return;
    if (observedPromptsMap.has(summary.model)) {
      observedPromptsMap.delete(summary.model);
    }
    while (observedPromptsMap.size >= CC_PROXY_MAX_OBSERVED_PROMPTS) {
      const oldest = observedPromptsMap.keys().next().value;
      if (oldest === undefined) break;
      observedPromptsMap.delete(oldest);
    }
    observedPromptsMap.set(summary.model, summary);
    status = { ...status, observedPromptsCount: observedPromptsMap.size };
  }

  function recordPassivePolicySnapshot(methodName, parsed) {
    const patch = extractPassivePolicySnapshotPatch(methodName, parsed);
    if (patch) {
      observedPolicies = { ...observedPolicies, ...patch };
    }
  }

  function getObservedTraffic() {
    return buildObservedCloudCodeTrafficSnapshot({
      blockedTelemetryCount,
      rewrittenRequestsCount,
      endpointStatsMap,
      observedPromptsMap,
      upstreamListExperiments,
      observedPolicies,
    });
  }

  function clearObservedTraffic() {
    blockedTelemetryCount = 0;
    rewrittenRequestsCount = 0;
    endpointStatsMap.clear();
    observedPromptsMap.clear();
    observedPolicies = {};
    upstreamListExperiments = null;
    status = {
      ...status,
      blockedTelemetryCount: 0,
      observedPromptsCount: 0,
    };
  }

  function hydratePersistedStateOnce() {
    if (stateHydratedOnce) return;
    stateHydratedOnce = true;
    if (!stateFilePath || typeof loadJsonFn !== 'function') return;
    try {
      const saved = loadJsonFn(stateFilePath, null);
      if (!saved || typeof saved !== 'object') return;
      const savedPort = Number(saved.localPort || 0);
      if (Number.isInteger(savedPort) && savedPort > 0 && savedPort <= 65535) {
        preferredPort = savedPort;
      }
      const savedUpstream = String(saved.upstreamUrl || '').trim();
      if (
        savedUpstream &&
        !upstreamUrl &&
        isValidUpstreamCloudCodeUrl(savedUpstream, { allowHttp: allowHttpUpstream })
      ) {
        upstreamUrl = savedUpstream.replace(/\/+$/, '');
      }
      if (saved.switched === true) {
        lsSwitched = true;
      }
    } catch {
      // 忽略损坏的状态快照
    }
  }

  function persistProxyStateSnapshot(switchedFlag) {
    if (!stateFilePath || typeof saveJsonFn !== 'function') return;
    try {
      saveJsonFn(stateFilePath, {
        switched: Boolean(switchedFlag),
        localPort: preferredPort > 0 ? preferredPort : undefined,
        localUrl: switchedFlag && localUrl ? localUrl : undefined,
        upstreamUrl: upstreamUrl || DEFAULT_UPSTREAM_CLOUDCODE_URL,
        updatedAtMs: Date.now(),
      });
    } catch {
      // 忽略持久化状态异常
    }
  }

  function destroyActiveUpstreamAgent() {
    if (!activeAgentEntry) return;
    const prevAgent = activeAgentEntry.agent;
    activeAgentEntry = null;
    try {
      prevAgent?.destroy?.();
    } catch {
      // 忽略连接池销毁异常
    }
  }

  function getPooledUpstreamAgent(mods, isUpstreamHttps, upstreamHost, upstreamPort, proxyUrl) {
    const cleanProxy = isUpstreamHttps ? String(proxyUrl || '') : '';
    const key = `${isUpstreamHttps ? 'https' : 'http'}|${upstreamHost}:${upstreamPort}|${cleanProxy || 'direct'}`;
    if (activeAgentEntry && activeAgentEntry.key === key) {
      return activeAgentEntry.agent;
    }
    destroyActiveUpstreamAgent();

    const baseAgentOpts = {
      keepAlive: true,
      keepAliveMsecs: 10_000,
      maxSockets: 32,
      maxFreeSockets: 4,
      timeout: CC_PROXY_AGENT_FREE_SOCKET_TIMEOUT_MS,
      ...(isUpstreamHttps && upstreamTlsOptions ? upstreamTlsOptions : {}),
    };

    let agent;
    if (isUpstreamHttps && cleanProxy) {
      class CcProxyTunnelHttpsAgent extends mods.https.Agent {
        createConnection(_opts, callback) {
          openCcProxyTunnelSocket(mods, upstreamHost, upstreamPort, cleanProxy, {
            timeoutMs: tunnelTimeoutMs,
            tlsOptions: upstreamTlsOptions,
          }).then(
            (tlsSock) => callback(null, tlsSock),
            (err) => callback(err)
          );
          return null;
        }
      }
      agent = new CcProxyTunnelHttpsAgent(baseAgentOpts);
    } else {
      const AgentCtor = isUpstreamHttps ? mods.https.Agent : mods.http.Agent;
      agent = new AgentCtor(baseAgentOpts);
    }
    activeAgentEntry = { key, agent };
    return agent;
  }

  function getStatus() {
    return {
      ...status,
      blockedTelemetryCount,
      observedPromptsCount: observedPromptsMap.size,
      appliedModels: [...status.appliedModels],
    };
  }

  function getUpstreamDefaults() {
    return { ...upstreamDefaults };
  }

  function getUpstreamRawCatalog() {
    return upstreamRawCatalog
      ? {
          capturedAtMs: upstreamRawCapturedAtMs,
          models: cloneBoundedUpstreamModelsCatalog(upstreamRawCatalog),
        }
      : null;
  }

  function seedUpstreamDefaultsFromCatalog(catalogModels) {
    if (lsSwitched) return;
    if (catalogModels && typeof catalogModels === 'object' && !Array.isArray(catalogModels)) {
      const cloned = cloneBoundedUpstreamModelsCatalog(catalogModels);
      if (cloned && Object.keys(cloned).length > 0) {
        upstreamRawCatalog = cloned;
        upstreamRawCapturedAtMs = Date.now();
      }
    }
    const extracted = extractUpstreamCheckpointDefaults(catalogModels);
    if (Object.keys(extracted).length > 0) {
      upstreamDefaults = { ...upstreamDefaults, ...extracted };
    }
  }

  async function resolveUpstreamUrl() {
    if (upstreamUrl && isValidUpstreamCloudCodeUrl(upstreamUrl, { allowHttp: allowHttpUpstream })) {
      return upstreamUrl;
    }
    let detected = '';
    if (typeof detectUpstreamFn === 'function') {
      detected = String((await detectUpstreamFn()) || '').trim();
    } else {
      const mods = await loadCcProxyNodeModules().catch(() => null);
      detected = detectUpstreamCloudCodeUrl({
        fsTailOps: mods
          ? { openSync: mods.openSync, readSync: mods.readSync, closeSync: mods.closeSync }
          : null,
      });
    }
    upstreamUrl = isValidUpstreamCloudCodeUrl(detected, { allowHttp: allowHttpUpstream })
      ? detected.replace(/\/+$/, '')
      : DEFAULT_UPSTREAM_CLOUDCODE_URL;
    return upstreamUrl;
  }

  async function resolveSystemProxyForHost(targetHostname) {
    if (typeof detectProxyFn === 'function') {
      const now = Date.now();
      if (
        cachedSysProxy.host === targetHostname &&
        now - cachedSysProxy.checkedAtMs < CC_PROXY_SYS_PROXY_CACHE_MS
      ) {
        return cachedSysProxy.url;
      }
      const rawDetected = String((await detectProxyFn(targetHostname)) || '').trim();
      const proxyUrl = normalizeCcProxyCandidateUrl(rawDetected);
      cachedSysProxy = { host: targetHostname, url: proxyUrl, checkedAtMs: now };
      return proxyUrl;
    }
    return resolveEffectivePluginProxyUrl(targetHostname, {
      settings: loadSettings(),
    });
  }

  function invalidateUpstreamProxyCache() {
    cachedSysProxy = { url: '', checkedAtMs: 0, host: '' };
    destroyActiveUpstreamAgent();
  }

  async function closeProxyServer() {
    destroyActiveUpstreamAgent();
    const srv = server;
    server = null;
    localUrl = '';
    if (!srv) return;
    try {
      srv.closeAllConnections?.();
    } catch {
      // Node <18.2 fallback
    }
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function ensureProxyServerStarted() {
    if (server && localUrl) return localUrl;
    const mods = await loadCcProxyNodeModules();
    const { http, https, zlib } = mods;
    const targetBase = await resolveUpstreamUrl();
    const upstreamParsed = new URL(targetBase);
    const isUpstreamHttps = upstreamParsed.protocol === 'https:';
    const upstreamPort = Number(upstreamParsed.port || (isUpstreamHttps ? 443 : 80));

    const srv = http.createServer(async (req, res) => {
      const reqUrl = req.url || '/';
      const isFetchModels = /^\/v1internal:fetchAvailableModels(?:\?|$)/.test(reqUrl);
      const isListExperiments = /^\/v1internal:listExperiments(?:\?|$)/.test(reqUrl);
      const telemetryMatch = CC_PROXY_TELEMETRY_ENDPOINT_RE.exec(reqUrl);
      const generateMatch = CC_PROXY_GENERATE_ENDPOINT_RE.exec(reqUrl);
      const passiveConfigMatch = CC_PROXY_PASSIVE_CONFIG_RE.exec(reqUrl);

      if (activeBlockTelemetry && telemetryMatch) {
        blockedTelemetryCount += 1;
        recordCcEndpointHit(reqUrl, { blocked: true });
        status = { ...status, blockedTelemetryCount };
        req.resume();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': '2',
        });
        res.end('{}');
        return;
      }

      let clientAborted = false;
      let activeUpReq = null;
      let activeUpRes = null;

      const abortUpstreamOnClientDisconnect = () => {
        if (res.writableEnded) return;
        clientAborted = true;
        try {
          activeUpRes?.destroy();
        } catch {}
        try {
          activeUpReq?.destroy();
        } catch {}
      };
      req.once('aborted', abortUpstreamOnClientDisconnect);
      res.once('close', abortUpstreamOnClientDisconnect);
      req.on('error', abortUpstreamOnClientDisconnect);
      res.on('error', abortUpstreamOnClientDisconnect);

      try {
        const fwdHeaders = { ...req.headers, host: upstreamParsed.host };
        for (const hopKey of CC_PROXY_HOP_BY_HOP_HEADERS) {
          delete fwdHeaders[hopKey];
        }
        if (isFetchModels || isListExperiments) {
          delete fwdHeaders['accept-encoding'];
        }
        const proxyUrl = isUpstreamHttps
          ? await resolveSystemProxyForHost(upstreamParsed.hostname)
          : '';
        if (clientAborted || req.destroyed || res.destroyed || res.writableEnded) {
          return;
        }
        const agent = getPooledUpstreamAgent(
          mods,
          isUpstreamHttps,
          upstreamParsed.hostname,
          upstreamPort,
          proxyUrl
        );
        const upOpts = {
          hostname: upstreamParsed.hostname,
          port: upstreamPort,
          path: reqUrl,
          method: req.method,
          headers: fwdHeaders,
          agent,
          ...(isUpstreamHttps && upstreamTlsOptions ? upstreamTlsOptions : {}),
        };

        req.setTimeout?.(0);
        const transport = isUpstreamHttps ? https : http;
        const upReq = transport.request(upOpts, (upRes) => {
          activeUpRes = upRes;
          upRes.on('error', (err) => {
            if (clientAborted || res.destroyed || res.writableEnded) return;
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end(`Upstream stream error: ${err.message}`);
            } else {
              res.destroy();
            }
          });
          if (clientAborted || res.destroyed || res.writableEnded) {
            upRes.destroy();
            return;
          }
          const shouldRewriteJson =
            (isFetchModels || isListExperiments) && Number(upRes.statusCode || 0) === 200;
          if (!shouldRewriteJson) {
            recordCcEndpointHit(reqUrl);
            if (activeObserveEnabled && passiveConfigMatch && Number(upRes.statusCode || 0) === 200) {
              const tapChunks = [];
              let tapBytes = 0;
              let tapOverflow = false;
              upRes.on('data', (chunk) => {
                if (tapOverflow) return;
                tapBytes += chunk.length;
                if (tapBytes <= CC_PROXY_MAX_RES_TAP_BYTES) {
                  tapChunks.push(chunk);
                } else {
                  tapOverflow = true;
                  tapChunks.length = 0;
                }
              });
              upRes.on('end', () => {
                if (tapOverflow || tapChunks.length === 0) return;
                try {
                  const plain = decompressCcProxyBody(
                    zlib,
                    Buffer.concat(tapChunks),
                    upRes.headers['content-encoding']
                  );
                  const parsed = JSON.parse(plain.toString('utf8'));
                  recordPassivePolicySnapshot(passiveConfigMatch[1], parsed);
                } catch {
                  // 忽略只读旁路嗅探解析异常
                }
              });
            }
            const passthroughHeaders = { ...upRes.headers };
            for (const hopKey of CC_PROXY_HOP_BY_HOP_HEADERS) {
              delete passthroughHeaders[hopKey];
            }
            res.writeHead(upRes.statusCode || 502, passthroughHeaders);
            res.flushHeaders?.();
            upRes.pipe(res);
            return;
          }
          const chunks = [];
          upRes.on('data', (chunk) => chunks.push(chunk));
          upRes.on('end', () => {
            if (clientAborted || res.destroyed || res.writableEnded) return;
            const rawBuf = Buffer.concat(chunks);
            let outBuf = rawBuf;
            let wasRewritten = false;
            const outHeaders = { ...upRes.headers };
            for (const hopKey of CC_PROXY_HOP_BY_HOP_HEADERS) {
              delete outHeaders[hopKey];
            }
            try {
              const plain = decompressCcProxyBody(zlib, rawBuf, upRes.headers['content-encoding']);
              const parsed = JSON.parse(plain.toString('utf8'));
              if (isListExperiments) {
                const rwExp = rewriteListExperimentsPayload(parsed, activeDevOverrides);
                upstreamListExperiments = {
                  capturedAtMs: Date.now(),
                  experimentIds: Array.isArray(parsed?.experimentIds)
                    ? parsed.experimentIds.slice(0, 64)
                    : [],
                  filteredFlagsCount: Array.isArray(parsed?.filteredFlags)
                    ? parsed.filteredFlags.length
                    : 0,
                  flags: rwExp.rawFlags,
                };
                if (rwExp.modified) {
                  const rewritten = Buffer.from(JSON.stringify(parsed), 'utf8');
                  delete outHeaders['content-encoding'];
                  delete outHeaders['transfer-encoding'];
                  outHeaders['content-length'] = String(rewritten.length);
                  outBuf = rewritten;
                  wasRewritten = true;
                  rewrittenRequestsCount += 1;
                }
              } else {
                if (parsed?.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)) {
                  const rawClone = cloneBoundedUpstreamModelsCatalog(parsed.models);
                  if (rawClone && Object.keys(rawClone).length > 0) {
                    upstreamRawCatalog = rawClone;
                    upstreamRawCapturedAtMs = Date.now();
                  }
                }
                const rewriteRes = rewriteFetchAvailableModelsPayload(
                  parsed,
                  activeRules,
                  activeDevOverrides
                );
                if (Object.keys(rewriteRes.defaultsByModelId).length > 0) {
                  upstreamDefaults = { ...upstreamDefaults, ...rewriteRes.defaultsByModelId };
                }
                if (rewriteRes.modified) {
                  const rewritten = Buffer.from(JSON.stringify(parsed), 'utf8');
                  delete outHeaders['content-encoding'];
                  delete outHeaders['transfer-encoding'];
                  outHeaders['content-length'] = String(rewritten.length);
                  outBuf = rewritten;
                  wasRewritten = true;
                  rewrittenRequestsCount += 1;
                  status = {
                    ...status,
                    syncedAtMs: Date.now(),
                  };
                }
              }
            } catch {
              // 解析失败时原样回传上游响应
            }
            recordCcEndpointHit(reqUrl, { rewritten: wasRewritten });
            res.writeHead(upRes.statusCode || 200, outHeaders);
            res.end(outBuf);
          });
        });
        activeUpReq = upReq;

        upReq.setTimeout?.(0);
        upReq.on('error', (err) => {
          if (clientAborted || res.destroyed || res.writableEnded) return;
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Proxy upstream error: ${err.message}`);
          } else {
            res.destroy();
          }
        });
        if (activeObserveEnabled && generateMatch) {
          const reqTapChunks = [];
          let reqTapBytes = 0;
          let reqTapOverflow = false;
          const reqEncoding = req.headers['content-encoding'];
          req.on('data', (chunk) => {
            if (reqTapOverflow) return;
            reqTapBytes += chunk.length;
            if (reqTapBytes <= CC_PROXY_MAX_REQ_TAP_BYTES) {
              reqTapChunks.push(chunk);
            } else {
              reqTapOverflow = true;
              reqTapChunks.length = 0;
            }
          });
          req.on('end', () => {
            if (reqTapOverflow || reqTapChunks.length === 0) return;
            try {
              const plainReq = decompressCcProxyBody(
                zlib,
                Buffer.concat(reqTapChunks),
                reqEncoding
              );
              reqTapChunks.length = 0;
              const parsedReq = JSON.parse(plainReq.toString('utf8'));
              const summary = extractSanitizedGenerateRequestSummary(parsedReq, generateMatch[1]);
              if (summary) {
                storeObservedPromptSummary(summary);
              }
            } catch {
              // 忽略流式请求旁路解析异常，绝不影响主转发链路
            }
          });
        }
        req.pipe(upReq);
      } catch (err) {
        if (clientAborted || res.destroyed || res.writableEnded) return;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Proxy setup error: ${err.message}`);
        } else {
          res.destroy();
        }
      }
    });

    const tryListenOnPort = (candidatePort) =>
      new Promise((resolve, reject) => {
        const onErr = (err) => {
          srv.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          srv.off('error', onErr);
          resolve();
        };
        srv.once('error', onErr);
        srv.once('listening', onListening);
        srv.listen(candidatePort, '127.0.0.1');
      });

    if (preferredPort > 0) {
      try {
        await tryListenOnPort(preferredPort);
      } catch {
        await tryListenOnPort(0);
      }
    } else {
      await tryListenOnPort(0);
    }

    srv.unref?.();
    const addrInfo = srv.address();
    const port = typeof addrInfo === 'object' && addrInfo ? Number(addrInfo.port || 0) : 0;
    if (port > 0) {
      preferredPort = port;
    }
    server = srv;
    localUrl = `http://127.0.0.1:${port}`;
    return localUrl;
  }

  async function restoreLsCloudCodeUrl({ timeoutMs = 4000, clearEvenOnFailure = false } = {}) {
    if (!lsSwitched) return true;
    appliedSig = '';
    const targetRestore = (await resolveUpstreamUrl().catch(() => '')) || DEFAULT_UPSTREAM_CLOUDCODE_URL;
    try {
      await callRpcFn('SetCloudCodeURL', { url: targetRestore }, timeoutMs);
      lsSwitched = false;
      persistProxyStateSnapshot(false);
      return true;
    } catch {
      if (clearEvenOnFailure) {
        lsSwitched = false;
      }
      return false;
    }
  }

  async function reconcileInternal({
    enabled = false,
    rulesByModelId = {},
    developerOverrides = {},
    observeEnabled = false,
    blockTelemetry = false,
    initialCatalogModels = null,
  } = {}) {
    hydratePersistedStateOnce();
    if (initialCatalogModels) {
      seedUpstreamDefaultsFromCatalog(initialCatalogModels);
    }
    const cleanRules = sanitizeCcProxyRules(rulesByModelId);
    const cleanDevOverrides = normalizeDeveloperExperimentOverrides(developerOverrides);
    const nextObserve = Boolean(observeEnabled);
    const nextBlockTel = Boolean(blockTelemetry);
    const ruleKeys = Object.keys(cleanRules);
    const devOverrideCount = countDeveloperExperimentOverrides(cleanDevOverrides);
    const devModelKeys = Object.keys(cleanDevOverrides);
    const combinedModels = Array.from(new Set([...ruleKeys, ...devModelKeys]));
    const totalRuleCount = ruleKeys.length + devOverrideCount;
    const shouldEnable = Boolean(enabled && (totalRuleCount > 0 || nextObserve || nextBlockTel));
    const ep = getEndpointFn() || {};
    const hasUsableLs =
      Boolean(ep.baseUrl) && (allowTestEndpoint || String(ep.addr || '') !== 'test.invalid');

    if (!shouldEnable) {
      activeRules = {};
      activeDevOverrides = {};
      activeObserveEnabled = false;
      activeBlockTelemetry = false;
      lastFailedSig = '';
      lastErrorAtMs = 0;
      appliedSig = '';
      if (lsSwitched && hasUsableLs) {
        await restoreLsCloudCodeUrl({ timeoutMs: 3000 });
      }
      await closeProxyServer();
      status = {
        state: 'disabled',
        active: false,
        ruleCount: 0,
        overrideCount: 0,
        observeEnabled: false,
        blockTelemetry: false,
        blockedTelemetryCount,
        observedPromptsCount: observedPromptsMap.size,
        appliedModels: [],
        upstreamUrl: upstreamUrl || '',
        localUrl: '',
        syncedAtMs: 0,
        error: '',
      };
      return getStatus();
    }

    if (!hasUsableLs) {
      activeRules = cleanRules;
      activeDevOverrides = cleanDevOverrides;
      activeObserveEnabled = nextObserve;
      activeBlockTelemetry = nextBlockTel;
      status = {
        state: 'disabled',
        active: false,
        ruleCount: ruleKeys.length,
        overrideCount: devOverrideCount,
        observeEnabled: nextObserve,
        blockTelemetry: nextBlockTel,
        blockedTelemetryCount,
        observedPromptsCount: observedPromptsMap.size,
        appliedModels: combinedModels,
        upstreamUrl: upstreamUrl || '',
        localUrl: '',
        syncedAtMs: 0,
        error: '',
      };
      return getStatus();
    }

    activeRules = cleanRules;
    activeDevOverrides = cleanDevOverrides;
    activeObserveEnabled = nextObserve;
    activeBlockTelemetry = nextBlockTel;
    const epKey = `${String(ep.addr || ep.baseUrl)}|${String(ep.csrfToken || '')}`;
    const rulesCanon = canonicalizeCcProxyRules(cleanRules);
    const devCanon = JSON.stringify(cleanDevOverrides);
    const desiredSig = `${epKey}|${rulesCanon}|${devCanon}|obs:${nextObserve ? 1 : 0}|blk:${nextBlockTel ? 1 : 0}`;

    if (lsSwitched && server && localUrl && appliedSig === desiredSig && status.state === 'active') {
      return getStatus();
    }

    if (
      lastFailedSig === desiredSig &&
      lastErrorAtMs > 0 &&
      Date.now() - lastErrorAtMs < retryCooldownMs
    ) {
      return getStatus();
    }

    try {
      const targetUpstream = await resolveUpstreamUrl();
      const listenUrl = await ensureProxyServerStarted();
      persistProxyStateSnapshot(true);
      await callRpcFn('SetCloudCodeURL', { url: listenUrl }, 5000);
      lsSwitched = true;
      appliedSig = desiredSig;
      lastFailedSig = '';
      lastErrorAtMs = 0;
      persistProxyStateSnapshot(true);
      status = {
        state: 'active',
        active: true,
        ruleCount: ruleKeys.length,
        overrideCount: devOverrideCount,
        observeEnabled: nextObserve,
        blockTelemetry: nextBlockTel,
        blockedTelemetryCount,
        observedPromptsCount: observedPromptsMap.size,
        appliedModels: combinedModels,
        upstreamUrl: targetUpstream,
        localUrl: listenUrl,
        syncedAtMs: Date.now(),
        error: '',
      };
    } catch (err) {
      lastFailedSig = desiredSig;
      lastErrorAtMs = Date.now();
      if (!lsSwitched) {
        persistProxyStateSnapshot(false);
        await closeProxyServer();
      }
      status = {
        state: 'error',
        active: false,
        ruleCount: ruleKeys.length,
        overrideCount: devOverrideCount,
        observeEnabled: nextObserve,
        blockTelemetry: nextBlockTel,
        blockedTelemetryCount,
        observedPromptsCount: observedPromptsMap.size,
        appliedModels: combinedModels,
        upstreamUrl: upstreamUrl || '',
        localUrl: lsSwitched ? localUrl : '',
        syncedAtMs: status.syncedAtMs || 0,
        error: String(err?.message || 'SetCloudCodeURL failed'),
      };
    }
    return getStatus();
  }

  function reconcile(opts) {
    syncChain = syncChain.then(() => reconcileInternal(opts)).catch(() => getStatus());
    return syncChain;
  }

  function stop() {
    syncChain = syncChain
      .then(async () => {
        hydratePersistedStateOnce();
        activeRules = {};
        activeDevOverrides = {};
        activeObserveEnabled = false;
        activeBlockTelemetry = false;
        lastFailedSig = '';
        lastErrorAtMs = 0;
        appliedSig = '';
        const ep = getEndpointFn() || {};
        const hasUsableLs =
          Boolean(ep.baseUrl) && (allowTestEndpoint || String(ep.addr || '') !== 'test.invalid');
        if (lsSwitched && hasUsableLs) {
          await restoreLsCloudCodeUrl({ timeoutMs: 900, clearEvenOnFailure: true });
        } else {
          lsSwitched = false;
        }
        await closeProxyServer();
        status = {
          state: 'disabled',
          active: false,
          ruleCount: 0,
          overrideCount: 0,
          observeEnabled: false,
          blockTelemetry: false,
          blockedTelemetryCount,
          observedPromptsCount: observedPromptsMap.size,
          appliedModels: [],
          upstreamUrl: upstreamUrl || '',
          localUrl: '',
          syncedAtMs: 0,
          error: '',
        };
        return getStatus();
      })
      .catch(() => getStatus());
    return syncChain;
  }

  return {
    reconcile,
    stop,
    getStatus,
    getObservedTraffic,
    clearObservedTraffic,
    getUpstreamDefaults,
    getUpstreamRawCatalog,
    seedUpstreamDefaultsFromCatalog,
    invalidateUpstreamProxyCache,
  };
}

function resolveDefaultCloudCodeProxyStatePath() {
  const normDir = String(DATA_DIR || '').replace(/\\/g, '/');
  if (!normDir || normDir.startsWith('/test/') || normDir.startsWith('/test-home/')) {
    return '';
  }
  return join(DATA_DIR, 'cloudcode-proxy-state.json');
}

let defaultCloudCodeProxyController = null;

export function getDefaultCloudCodeProxy() {
  if (!defaultCloudCodeProxyController) {
    defaultCloudCodeProxyController = createCloudCodeProxyController({
      stateFilePath: resolveDefaultCloudCodeProxyStatePath(),
    });
  }
  return defaultCloudCodeProxyController;
}

export function getDefaultCloudCodeProxyStatus() {
  if (!defaultCloudCodeProxyController) {
    return {
      state: 'disabled',
      active: false,
      ruleCount: 0,
      overrideCount: 0,
      appliedModels: [],
      upstreamUrl: '',
      localUrl: '',
      syncedAtMs: 0,
      error: '',
    };
  }
  return defaultCloudCodeProxyController.getStatus();
}

export function getDefaultCloudCodeUpstreamDefaults() {
  if (!defaultCloudCodeProxyController) return {};
  return defaultCloudCodeProxyController.getUpstreamDefaults();
}

export function getDefaultCloudCodeUpstreamRawCatalog() {
  if (!defaultCloudCodeProxyController) return null;
  return defaultCloudCodeProxyController.getUpstreamRawCatalog?.() || null;
}

export function getDefaultCloudCodeObservedTraffic() {
  if (!defaultCloudCodeProxyController) {
    return {
      blockedTelemetryCount: 0,
      rewrittenRequestsCount: 0,
      observedPromptsCount: 0,
      endpoints: [],
      prompts: [],
      cloudExperiments: null,
      policySnapshots: {},
    };
  }
  return defaultCloudCodeProxyController.getObservedTraffic();
}

export function clearDefaultCloudCodeObservedTraffic() {
  defaultCloudCodeProxyController?.clearObservedTraffic?.();
}

export function reconcileDefaultCloudCodeProxy(opts) {
  return getDefaultCloudCodeProxy().reconcile(opts);
}

export function stopDefaultCloudCodeProxy() {
  if (!defaultCloudCodeProxyController) return Promise.resolve();
  return defaultCloudCodeProxyController.stop();
}

export function invalidateDefaultCloudCodeProxyUpstreamCache() {
  defaultCloudCodeProxyController?.invalidateUpstreamProxyCache?.();
}
