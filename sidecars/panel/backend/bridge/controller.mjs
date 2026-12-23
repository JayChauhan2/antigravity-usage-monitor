/**
 * @fileoverview 双栖模式（Window Overlay）本地回环桥接服务与 CDP 多窗口自动挂载调度器。
 *
 * 职责边界：
 * 1. 在 Sidecar 进程内维护仅绑定 `127.0.0.1` 随机端口的受保护 HTTP 桥接端点，
 *    通过一次性 256-bit 随机令牌 (`X-Usage-Monitor-Token`)、严格 `Origin` 校验与 Private Network CORS 头，
 *    为主窗口 Shadow DOM 内的悬浮面板提供与辅助栏完全一致的 `/api/*` 遥测与控制接口；
 * 2. 周期性探测本机 `Antigravity/DevToolsActivePort`，发现所有打开的主聊天窗口（支持多窗口并存），
 *    按需将最新的 `styles.css` 与 `app.js` 热挂载至窗口顶栏，并在用户关闭双栖开关时立即清理卸载；
 * 3. 完全不触碰宿主 `app.asar` 文件，客户端升级或无调试端口时静默回退至右侧辅助栏。
 */

import { loadSettings } from '../settings/store.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { homedir } from 'node:os';
import { existsSync, readFileSync, statSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { getLocalHubPorts } from '../upstream/discovery.mjs';
import { getHostI18nBridgeDescriptor } from '../host-i18n/service.mjs';
import { getDefaultCloudCodeProxy } from './cloudcode-proxy.mjs';
import { createDevToolsPortProber } from '../host/devtools-port-probe.mjs';
import { createIdeRemoteSshCoordinator } from '../remote/ide-ssh.mjs';
import { createLocalVsCodeSupportCache } from '../host/vscode-support.mjs';
import {
  createCurrentHostProductResolver,
  detectCurrentHostProduct,
  resolveEffectiveBridgeLauncherFlags,
  resolvePreferredBridgeTargetProduct,
} from '../launcher/common.mjs';
import { inspectMacOsLaunchWrapperStatus } from '../launcher/posix.mjs';
import { getHostThemeSignature } from '../../shared/host-theme.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { createBridgeTransports } from './transports.mjs';
import { normalizeEndpointId, setRemoteWindowRpcInvoker } from '../upstream/endpoints.mjs';
import { collectAllChatDebuggerUrls, createWindowTargetDiscovery } from './targets.mjs';
import { createWindowContextSync } from './context-sync.mjs';
import { createWindowRpcInvoker } from './window-rpc.mjs';
import { createWindowSyncRunner } from './window-sync.mjs';
import { ensureIdeRemoteDebuggingArgv, ensureVsCodeRemoteDebuggingArgv } from '../launcher/ide-argv.mjs';
import { ensureDesktopLaunchEntriesConfigured } from '../launcher/configure.mjs';
import {
  isContextWindowFeatureActive,
  normalizeAutoConfigureLaunch,
  normalizeEnableRemoteSshTelemetry,
  normalizeEnableVsCodeIntegration,
  normalizeVsCodeMountMode,
  normalizeWindowMountMode,
} from '../settings/schema.mjs';
import { buildBridgeStopDisposeExpression, buildOverlayApplySettingsExpression } from './page-scripts.mjs';
import { createHostI18nDisposeExpression } from '../host-i18n/runtime-translator.mjs';
import { DATA_DIR, SETTINGS_FILE, SHARED_BRIDGE_LEASE_FILE, detectRemoteHostEnvironment, lsRuntimeEndpoint } from '../core/environment.mjs';

/**
 * 创建双栖模式桥接与 CDP 热挂载控制器实例。
 *
 * @param {{
 *   handleApiRequest: (pathname: string, method: string, data: Record<string, any>) => Promise<{ status: number, contentType?: string, headers?: Record<string, string>, body: string }>,
 *   readAssetFn: (relPath: string) => Promise<string>,
 *   getSettingsFn?: () => { enableWindowOverlay?: boolean },
 *   getBundleVersionFn?: () => string,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   pollIntervalMs?: number,
 *   cdpTimeoutMs?: number,
 *   WebSocketImpl?: typeof WebSocket,
 * }} options
 */
export function createWindowBridgeController(options) {
  const {
    handleApiRequest,
    readAssetFn,
    getSettingsFn = loadSettings,
    getBundleVersionFn = computeRuntimeCodeVersion,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    pollIntervalMs = 3000,
    fastPollIntervalMs = 400,
    cdpTimeoutMs = 3500,
    bootBundleVersion = '',
    onVersionDrift = null,
    leaseFilePath = '',
    dataDir = '',
    hostRole: explicitHostRole = '',
    autoConfigureIdeArgv = options?.env === undefined && options?.homeDir === undefined,
    launcherRecheckIntervalMs = 15 * 60 * 1000,
    launcherExecFileFn = null,
    launcherFsOps = null,
    ancestorHostProbeFn = null,
    allowDesktopLauncherInTest = false,
    existsHostFn = existsSync,
    WebSocketImpl = globalThis.WebSocket,
    bindRemoteRpcInvoker = false,
    getLocalHubPortsFn = getLocalHubPorts,
    cloudCodeProxy = null,
    manageCloudCodeProxy = false,
    resolveLocalContextRulesFn = null,
    hasOtherHostAliveFn = null,
    portProberOptions = null,
    ideRemoteSshOptions = null,
    activeTransientMissTolerance = 2,
    overlayHeartbeatGraceMs = 15_000,
    settingsFilePath =
      options?.env === undefined && options?.homeDir === undefined && lsRuntimeEndpoint.addr !== 'test.invalid'
        ? SETTINGS_FILE
        : '',
    settingsWatchDebounceMs = 40,
    getHostI18nDescriptorFn =
      options?.env === undefined && options?.homeDir === undefined
        ? getHostI18nBridgeDescriptor
        : () => ({ active: false, revision: '', getPayload: null }),
  } = options || {};

  const { isRemoteHost, isWslRemote, remoteKind: remoteHostKind } = detectRemoteHostEnvironment({
    env, platform, procVersion: options?.procVersion, readProcVersion: options?.readProcVersion, execPath: options?.execPath,
  });
  const activeCloudCodeProxy =
    cloudCodeProxy || (manageCloudCodeProxy ? getDefaultCloudCodeProxy() : null);
  const enableDefaultProcessPortFallback =
    platform === 'win32' &&
    !isRemoteHost &&
    options?.env === undefined &&
    options?.homeDir === undefined &&
    lsRuntimeEndpoint.addr !== 'test.invalid';
  const portProber = createDevToolsPortProber({
    platform,
    enableProcessFallback: enableDefaultProcessPortFallback,
    ...(portProberOptions || {}),
    fsOps: {
      existsSync: portProberOptions?.fsOps?.existsSync || existsSync,
      readFileSync: portProberOptions?.fsOps?.readFileSync || readFileSync,
      statSync: portProberOptions?.fsOps?.statSync || statSync,
    },
  });
  const ideSshCoordinator = createIdeRemoteSshCoordinator(ideRemoteSshOptions || {});
  const localVsCodeSupportCache = createLocalVsCodeSupportCache();

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  const bridgeHttpState = { server: null };
  bridgeHttpState.serverStartPromise = null;
  bridgeHttpState.bridgePort = 0;
  bridgeHttpState.bridgeToken = '';
  let pollTimer = null;
  let initialTimer = null;
  let routePingTimer = null;
  let settingsWatcher = null;
  let settingsWatchTimer = null;
  let lastPushedSettingsJson = '';
  let lastObservedBridgeSettingsSig = '';
  let lastNotifiedOverlayEnabled = null;
  const lifecycleState = { stopped: false };
  lifecycleState.stopping = false;
  let syncInFlight = null;
  let pendingSyncOpts = null;
  let pendingSyncPromise = null;
  const attachmentState = { hadInjectedTargets: false };
  attachmentState.activeOverlayWsUrls = new Set();
  const injectedChatFrameWsUrls = new Set();
  const rememberedVsCodePortFiles = new Set();
  const appliedContextWindowWsUrls = new Set();
  const appliedHostI18nWsUrls = new Set();
  attachmentState.hadRouteWatchers = false;
  attachmentState.activeIdeSshHostKeys = new Set();
  attachmentState.cdpFallbackActive = false;
  attachmentState.anyCdpTargetVisible = false;
  attachmentState.lastCdpRpcActivityMs = 0;
  const targetInjectBackoffMap = new Map();
  const INJECT_BACKOFF_STEPS_MS = [5000, 15000, 30000, 60000];
  const CDP_FAST_BURST_MS = 5000;
  const launcherState = { lastLauncherProvisionAtMs: 0 };
  launcherState.lastVsCodeLauncherProvisionAtMs = 0;
  launcherState.vsCodeLauncherProvisioned = false;
  launcherState.hostLauncherPromise = null;
  launcherState.argvUpdatedThisBoot = false;
  launcherState.desktopLauncherUpdatedThisBoot = false;
  launcherState.argvConfigured = false;
  launcherState.launcherConfigured = false;
  launcherState.hasReadOnlyShortcuts = false;
  launcherState.hasReadOnlySplit = false;
  launcherState.hasReadOnlyDesktop = false;
  launcherState.hasReadOnlyIde = false;
  launcherState.managedLaunchersActive = false;
  launcherState.lastObservedUserAutoLaunch = null;
  launcherState.lastStalePortDetected = false;
  launcherState.lastLiveProducts = [];
  launcherState.lastStaleProducts = [];
  const remoteHostFields = { isRemoteHost, isWslRemote, remoteKind: remoteHostKind };
  // Windows / macOS / Linux 支持从运行中宿主进程动态反查路径；WSL / Remote SSH 远端无本机桌面 GUI，明确禁用一键重拉
  const hostProductResolver = createCurrentHostProductResolver({
    env,
    platform,
    homeDir,
    existsFn: isRemoteHost ? () => false : existsHostFn,
    allowDynamicRelaunchFallback: !isRemoteHost && options?.existsHostFn === undefined,
    execFileFn: launcherExecFileFn,
    probeFn: isRemoteHost ? () => '' : ancestorHostProbeFn,
    onResolved: (prod) => {
      launcherState.lastTargetProduct = prod;
    },
  });
  const { desktopExecInfo, ideExecInfo } = hostProductResolver;
  const getCurrentHostProduct = hostProductResolver.get;
  const ensureCurrentHostProductResolved = hostProductResolver.ensure;
  const getCanRelaunch = () => Boolean(!isRemoteHost && hostProductResolver.getCanRelaunch());
  launcherState.lastTargetProduct = hostProductResolver.initialTargetProduct();
  const resolveEffectiveLauncherFlags = (targetProd = launcherState.lastTargetProduct) =>
    resolveEffectiveBridgeLauncherFlags(launcherState, targetProd);
  function readMacWrapperSnapshot() {
    if (platform !== 'darwin') {
      return { exists: false, desktopExists: false, ideExists: false, paths: [] };
    }
    const snap = inspectMacOsLaunchWrapperStatus({
      platform,
      homeDir,
      existsFn: launcherFsOps?.existsFn || existsHostFn,
      readFn: launcherFsOps?.readFn || readFileSync,
      ...(launcherFsOps?.lstatFn ? { lstatFn: launcherFsOps.lstatFn } : {}),
    });
    return {
      exists: Boolean(snap.exists),
      desktopExists: Boolean(snap.desktopExists),
      ideExists: Boolean(snap.ideExists),
      paths: snap.paths || [],
    };
  }
  function computeLeaseSignature(st, themeObj) {
    const hostThemeSig = getHostThemeSignature(themeObj);
    const liveProdSig = Array.isArray(launcherState.lastLiveProducts)
      ? launcherState.lastLiveProducts.join(',')
      : '';
    const staleProdSig = Array.isArray(launcherState.lastStaleProducts)
      ? launcherState.lastStaleProducts.join(',')
      : '';
    return `${st.state}:${st.aliveCount}:${st.targets}:${st.argvUpdatedThisBoot ? 1 : 0}:${st.launcherConfigured ? 1 : 0}:${st.hasReadOnlyShortcuts ? 1 : 0}:${st.stalePortDetected ? 1 : 0}:${st.targetProduct || 'auto'}:${st.canRelaunch ? 1 : 0}:${st.isRemoteHost ? 1 : 0}:${st.isWslRemote ? 1 : 0}:${st.remoteKind || ''}:${liveProdSig}:${staleProdSig}:${hostThemeSig}`;
  }
  function resolvePreferredTargetProduct(probeReport) {
    return resolvePreferredBridgeTargetProduct({
      currentHostProduct: getCurrentHostProduct(),
      probeReport,
      desktopFound: desktopExecInfo.found,
      ideFound: ideExecInfo.found,
      argvConfigured: launcherState.argvConfigured,
    });
  }
  const hostRole =
    explicitHostRole === 'sidecar' || explicitHostRole === 'daemon'
      ? explicitHostRole
      : env?.USAGE_MONITOR_HOST_PPID
        ? 'daemon'
        : 'sidecar';
  const effectiveDataDir = String(dataDir || '').trim();
  const LEASE_PEER_TTL_MS = 30_000;
  const LEASE_PEER_HEARTBEAT_MS = 10_000;
  const MAX_LEASE_PEERS = 32;
  const leaseState = { lastPeerTouchMs: 0 };

  function resolveLeaseRole(lease) {
    if (!lease || typeof lease !== 'object') return '';
    if (lease.role === 'sidecar' || lease.role === 'daemon') return lease.role;
    const pidKey = String(Number(lease.pid || 0));
    const peerRole = lease?.peers?.[pidKey]?.role;
    if (peerRole === 'sidecar' || peerRole === 'daemon') return peerRole;
    return '';
  }

  function canPreemptExternalLeader(lease) {
    return hostRole === 'sidecar' && resolveLeaseRole(lease) === 'daemon';
  }

  function pruneLeasePeers(rawPeers, now = Date.now(), { excludePid = 0 } = {}) {
    if (!rawPeers || typeof rawPeers !== 'object') return {};
    const valid = [];
    for (const [key, entry] of Object.entries(rawPeers)) {
      const pid = Number(key);
      if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) continue;
      const updatedAtMs = Number(entry?.updatedAtMs || 0);
      const ageMs = now - updatedAtMs;
      if (!(updatedAtMs > 0 && ageMs >= 0 && ageMs < LEASE_PEER_TTL_MS)) continue;
      if (!isPidAlive(pid)) continue;
      valid.push([
        String(pid),
        {
          role: entry?.role === 'daemon' ? 'daemon' : 'sidecar',
          updatedAtMs,
        },
      ]);
    }
    if (valid.length > MAX_LEASE_PEERS) {
      valid.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
      valid.length = MAX_LEASE_PEERS;
    }
    return Object.fromEntries(valid);
  }

  function buildMergedLeasePeers(baseLease = null, { includeSelf = true, now = Date.now() } = {}) {
    const diskLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
    const mergedRaw = {
      ...(baseLease?.peers && typeof baseLease.peers === 'object' ? baseLease.peers : {}),
      ...(diskLease?.peers && typeof diskLease.peers === 'object' ? diskLease.peers : {}),
    };
    const peers = pruneLeasePeers(mergedRaw, now, { excludePid: includeSelf ? 0 : process.pid });
    if (includeSelf) {
      peers[String(process.pid)] = { role: hostRole, updatedAtMs: now };
      leaseState.lastPeerTouchMs = now;
    }
    return peers;
  }

  function saveLeaseWithPeers(payload, { includeSelf = true, baseLease = null } = {}) {
    if (!leaseFilePath) return;
    const now = Date.now();
    const diskLease = loadJson(leaseFilePath, null);
    const peers = buildMergedLeasePeers(baseLease, { includeSelf, now });
    const isSelfLeaderPayload = Number(payload?.pid || 0) === process.pid;
    const resolvedRole = isSelfLeaderPayload
      ? hostRole
      : resolveLeaseRole(payload) || resolveLeaseRole(baseLease) || resolveLeaseRole(diskLease);
    const sidecarDataDir =
      (hostRole === 'sidecar' && effectiveDataDir ? effectiveDataDir : '') ||
      String(
        payload?.sidecarDataDir || baseLease?.sidecarDataDir || diskLease?.sidecarDataDir || ''
      ).trim();
    saveJson(leaseFilePath, {
      ...payload,
      ...(resolvedRole ? { role: resolvedRole } : {}),
      ...(sidecarDataDir ? { sidecarDataDir } : {}),
      peers,
    });
  }

  function touchSelfPeerInLease({ force = false } = {}) {
    if (!leaseFilePath) return;
    const now = Date.now();
    const curLease = loadJson(leaseFilePath, null);
    const selfEntry = curLease?.peers?.[String(process.pid)];
    const selfAgeMs = selfEntry ? now - Number(selfEntry.updatedAtMs || 0) : Infinity;
    if (!force && selfAgeMs >= 0 && selfAgeMs < LEASE_PEER_HEARTBEAT_MS && now - leaseState.lastPeerTouchMs < LEASE_PEER_HEARTBEAT_MS) {
      return;
    }
    try {
      saveLeaseWithPeers(curLease && typeof curLease === 'object' ? curLease : { pid: 0, updatedAtMs: 0 }, {
        includeSelf: true,
        baseLease: curLease,
      });
    } catch {
      // 忽略租约心跳写入失败
    }
  }

  function hasOtherLiveUsageMonitorHost(currentLease = null) {
    const lease = currentLease ?? (leaseFilePath ? loadJson(leaseFilePath, null) : null);
    const leasePid = Number(lease?.pid || 0);
    if (leasePid > 0 && leasePid !== process.pid && isPidAlive(leasePid)) {
      return true;
    }
    if (typeof hasOtherHostAliveFn === 'function') {
      try {
        return Boolean(hasOtherHostAliveFn());
      } catch {
        return false;
      }
    }
    if (!lease || typeof lease !== 'object') return false;
    const liveOtherPeers = pruneLeasePeers(lease.peers, Date.now(), { excludePid: process.pid });
    return Object.keys(liveOtherPeers).length > 0;
  }

  function hasActiveExternalLeaderLease(curBundleVersion = '') {
    if (!leaseFilePath) return false;
    const lease = loadJson(leaseFilePath, null);
    const leasePid = Number(lease?.pid || 0);
    const leaseAgeMs = Date.now() - Number(lease?.updatedAtMs || 0);
    if (!(leasePid > 0 && leasePid !== process.pid && leaseAgeMs >= 0 && leaseAgeMs < 9000 && isPidAlive(leasePid))) {
      return false;
    }
    const myVerStr = String(curBundleVersion || getBundleVersionFn() || '');
    const leaseVerStr = String(lease?.bundleVersion || '');
    const leaseVerNum = Number(leaseVerStr) || 0;
    const myVerNum = Number(myVerStr) || 0;
    if (leaseVerNum > 0 && myVerNum > 0 && leaseVerNum > myVerNum) {
      return true;
    }
    if (canPreemptExternalLeader(lease)) {
      return false;
    }
    if (leaseVerNum > 0 && myVerNum > 0) {
      return leaseVerNum >= myVerNum;
    }
    return Boolean(leaseVerStr && leaseVerStr === myVerStr);
  }
  leaseState.lastPersistedLeaseSig = '';
  function buildBridgeStatusObject(nextState, { enabled = true, aliveCount = 0, targets = 0, updatedAtMs = 0 } = {}) {
    const macSnap = readMacWrapperSnapshot();
    const targetProd = launcherState.lastTargetProduct || 'auto';
    const launcherFlags = resolveEffectiveLauncherFlags(targetProd);
    return {
      state: nextState,
      enabled: Boolean(enabled),
      aliveCount: Number(aliveCount || 0),
      targets: Number(targets || 0),
      argvUpdatedThisBoot: launcherFlags.argvUpdatedThisBoot,
      argvConfigured: launcherFlags.argvConfigured,
      launcherConfigured: launcherFlags.launcherConfigured,
      hasReadOnlyShortcuts: launcherFlags.hasReadOnlyShortcuts,
      stalePortDetected: Boolean(launcherState.lastStalePortDetected),
      targetProduct: targetProd,
      macWrapperExists: macSnap.exists,
      macDesktopWrapperExists: macSnap.desktopExists,
      macIdeWrapperExists: macSnap.ideExists,
      macWrapperPaths: macSnap.paths,
      canRelaunch: Boolean(getCanRelaunch()),
      ...remoteHostFields,
      updatedAtMs,
    };
  }
  leaseState.lastBridgeStatus = buildBridgeStatusObject('pending');
  const contextState = { hadContextWindows: false };
  contextState.contextWindowBootId = `${process.pid}:${Date.now()}`;
  const hostI18nState = { hadHostI18n: false };
  hostI18nState.hostI18nBootId = `hi18n:${process.pid}:${Date.now()}`;
  hostI18nState.lastHostI18nAppliedCount = 0;
  hostI18nState.cachedHostI18nApply = { revision: '', bootId: '', expr: '' };
  const cachedBackendCtxModelsByEndpoint = new Map();
  const targetClassifyCache = new Map();
  const themeState = { lastDetectedHostTheme: null };
  themeState.lastPassiveThemeProbeMs = 0;
  bridgeHttpState.lastBridgeHttpActivityMs = 0;
  attachmentState.consecutiveActiveCdpMisses = 0;
  bridgeHttpState.nodeDepsPromise = null;
  const allowedDynamicOrigins = new Set();

  const { loadNodeDeps, invokeApiHandler, executeRpcBatch, ensureBridgeServer, evaluateOnTarget, evaluateSequentialOnTarget, evaluateScriptOnTarget, deliverRpcResultsToTarget } = createBridgeTransports({
    bridgeHttpState,
    handleApiRequest,
    leaseFilePath,
    getBundleVersionFn,
    hasActiveExternalLeaderLease,
    saveLeaseWithPeers,
    scheduleRoutePingSync,
    allowedDynamicOrigins,
    getLocalHubPortsFn,
    normalizeEndpointId,
    WebSocketImpl,
    cdpTimeoutMs,
  });

  const { findActiveDevToolsPorts, collectAllMainWindowTargets } = createWindowTargetDiscovery({
    env,
    platform,
    homeDir,
    getSettingsFn,
    rememberedVsCodePortFiles,
    allowedDynamicOrigins,
    loadNodeDeps,
    getExtraLivePortsFn: (opts) => portProber.getRecoveredLivePorts?.(opts) || [],
    getLocalHubPortsFn,
  });

  const { resolveFallbackRulesForEndpoint, syncContextWindows, syncHostI18n, collectHostI18nUntranslatedFromTargets, probeHostDomTopologyFromTargets } = createWindowContextSync({
    contextState,
    hostI18nState,
    appliedContextWindowWsUrls,
    appliedHostI18nWsUrls,
    cachedBackendCtxModelsByEndpoint,
    resolveLocalContextRulesFn,
    activeCloudCodeProxy,
    evaluateOnTarget,
    findActiveDevToolsPorts,
    collectAllMainWindowTargets,
  });

  const { invokeRemoteWindowRpc } = createWindowRpcInvoker({
    cdpTimeoutMs,
    evaluateOnTarget,
    evaluateSequentialOnTarget,
  });

  const { runSyncInternal } = createWindowSyncRunner({
    lifecycleState,
    bridgeHttpState,
    attachmentState,
    launcherState,
    contextState,
    hostI18nState,
    themeState,
    leaseState,
    injectedChatFrameWsUrls,
    rememberedVsCodePortFiles,
    appliedContextWindowWsUrls,
    appliedHostI18nWsUrls,
    targetInjectBackoffMap,
    targetClassifyCache,
    INJECT_BACKOFF_STEPS_MS,
    getBundleVersionFn,
    bootBundleVersion,
    onVersionDrift,
    getSettingsFn,
    getHostI18nDescriptorFn,
    localVsCodeSupportCache,
    env,
    platform,
    homeDir,
    leaseFilePath,
    isPidAlive,
    canPreemptExternalLeader,
    readMacWrapperSnapshot,
    resolveEffectiveLauncherFlags,
    getCurrentHostProduct,
    ensureCurrentHostProductResolved,
    getCanRelaunch,
    isRemoteHost,
    isWslRemote,
    remoteHostKind,
    touchSelfPeerInLease,
    computeLeaseSignature,
    saveLeaseWithPeers,
    activeCloudCodeProxy,
    resolveFallbackRulesForEndpoint,
    ideSshCoordinator,
    autoConfigureIdeArgv,
    provisionHostLaunchersOnce,
    launcherRecheckIntervalMs,
    portProber,
    overlayHeartbeatGraceMs,
    activeTransientMissTolerance,
    updateBridgeStatus,
    resolvePreferredTargetProduct,
    collectAllMainWindowTargets,
    allowedDynamicOrigins,
    evaluateOnTarget,
    getLocalHubPortsFn,
    ideRemoteSshOptions,
    syncAllWindows,
    syncContextWindows,
    syncHostI18n,
    ensureBridgeServer,
    cdpTimeoutMs,
    evaluateScriptOnTarget,
    invokeApiHandler,
    executeRpcBatch,
    deliverRpcResultsToTarget,
    readAssetFn,
  });


  function scheduleRoutePingSync(delayMs = 80) {
    if (lifecycleState.stopped || lifecycleState.stopping) return;
    if (routePingTimer) clearTimeout(routePingTimer);
    routePingTimer = setTimeout(() => {
      routePingTimer = null;
      if (!lifecycleState.stopped && !lifecycleState.stopping) {
        void syncAllWindows().catch(() => {});
      }
    }, Math.max(20, Number(delayMs) || 80));
    routePingTimer.unref?.();
  }


  function updateBridgeStatus(nextState, { enabled = true, aliveCount = 0, targets = 0, leasedBySelf = false, bundleVersion = '', prevLease = null } = {}) {
    leaseState.lastBridgeStatus = buildBridgeStatusObject(nextState, { enabled, aliveCount, targets, updatedAtMs: Date.now() });
    if (leasedBySelf && leaseFilePath) {
      const sig = computeLeaseSignature(leaseState.lastBridgeStatus, themeState.lastDetectedHostTheme);
      if (sig !== leaseState.lastPersistedLeaseSig) {
        leaseState.lastPersistedLeaseSig = sig;
        saveLeaseWithPeers(
          {
            pid: process.pid,
            bundleVersion,
            bridgePort: bridgeHttpState.bridgePort > 0 ? bridgeHttpState.bridgePort : Number(prevLease?.bridgePort || 0) || undefined,
            bridgeToken: bridgeHttpState.bridgeToken || String(prevLease?.bridgeToken || '') || undefined,
            syncState: leaseState.lastBridgeStatus.state,
            aliveCount: leaseState.lastBridgeStatus.aliveCount,
            targets: leaseState.lastBridgeStatus.targets,
            argvUpdatedThisBoot: leaseState.lastBridgeStatus.argvUpdatedThisBoot,
            argvConfigured: leaseState.lastBridgeStatus.argvConfigured,
            launcherConfigured: leaseState.lastBridgeStatus.launcherConfigured,
            hasReadOnlyShortcuts: leaseState.lastBridgeStatus.hasReadOnlyShortcuts,
            stalePortDetected: leaseState.lastBridgeStatus.stalePortDetected,
            targetProduct: leaseState.lastBridgeStatus.targetProduct,
            liveProducts: Array.isArray(launcherState.lastLiveProducts) ? launcherState.lastLiveProducts : [],
            staleProducts: Array.isArray(launcherState.lastStaleProducts) ? launcherState.lastStaleProducts : [],
            canRelaunch: leaseState.lastBridgeStatus.canRelaunch,
            ...remoteHostFields,
            ...(themeState.lastDetectedHostTheme ? { hostTheme: themeState.lastDetectedHostTheme } : {}),
            updatedAtMs: Date.now(),
          },
          { baseLease: prevLease }
        );
      }
    }
  }

  function provisionHostLaunchersOnce({ fastCheckIfActive = false, targetEnabled = true } = {}) {
    if (isRemoteHost) return Promise.resolve();
    if (launcherState.hostLauncherPromise) return launcherState.hostLauncherPromise;
    launcherState.hostLauncherPromise = (async () => {
      const ideRes = ensureIdeRemoteDebuggingArgv({ env, homeDir, enabled: targetEnabled });
      const desktopRes = await ensureDesktopLaunchEntriesConfigured({
        enabled: targetEnabled,
        fastCheckIfActive,
        product: 'both',
        env,
        platform,
        homeDir,
        execFileFn: launcherExecFileFn,
        fsOps: launcherFsOps,
        allowInTest: allowDesktopLauncherInTest,
      });
      if (targetEnabled) {
        launcherState.managedLaunchersActive = true;
        if (desktopRes.updated) {
          launcherState.desktopLauncherUpdatedThisBoot = true;
        }
        if (ideRes.updated || desktopRes.updated) {
          launcherState.argvUpdatedThisBoot = true;
        }
        if (ideRes.updated || ideRes.alreadyConfigured) {
          launcherState.argvConfigured = true;
        }
        launcherState.launcherConfigured = Boolean(
          desktopRes.updated || desktopRes.alreadyConfigured || desktopRes.configured
        );
        if (!desktopRes.fastPath) {
          launcherState.hasReadOnlyShortcuts = Boolean(desktopRes.hasReadOnlyShortcuts);
          launcherState.hasReadOnlySplit = Boolean(desktopRes.readOnlySplitByProduct);
          launcherState.hasReadOnlyDesktop = Array.isArray(desktopRes.readOnlyDesktopPaths)
            ? desktopRes.readOnlyDesktopPaths.length > 0
            : false;
          launcherState.hasReadOnlyIde = Array.isArray(desktopRes.readOnlyIdePaths)
            ? desktopRes.readOnlyIdePaths.length > 0
            : false;
        }
        launcherState.lastLauncherProvisionAtMs = Date.now();
      } else {
        launcherState.managedLaunchersActive = false;
        launcherState.desktopLauncherUpdatedThisBoot = false;
        launcherState.argvConfigured = Boolean(ideRes.alreadyConfigured);
        launcherState.launcherConfigured = false;
        launcherState.hasReadOnlyShortcuts = false;
        launcherState.hasReadOnlySplit = false;
        launcherState.hasReadOnlyDesktop = false;
        launcherState.hasReadOnlyIde = false;
        launcherState.lastLauncherProvisionAtMs = 0;
      }
    })().finally(() => {
      launcherState.hostLauncherPromise = null;
    });
    return launcherState.hostLauncherPromise;
  }

  if (bindRemoteRpcInvoker) {
    setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
  }

  function syncAllWindows(opts = {}) {
    if (lifecycleState.stopped || lifecycleState.stopping) {
      return Promise.resolve({ ok: false, reason: 'stopped' });
    }
    const normalizedOpts = { forceReinject: Boolean(opts?.forceReinject) };
    if (syncInFlight) {
      pendingSyncOpts = {
        forceReinject: Boolean(pendingSyncOpts?.forceReinject || normalizedOpts.forceReinject),
      };
      if (!pendingSyncPromise) {
        const flushPending = () => {
          const nextOpts = pendingSyncOpts;
          pendingSyncOpts = null;
          pendingSyncPromise = null;
          if (lifecycleState.stopped || lifecycleState.stopping || !nextOpts) {
            return { ok: false, reason: 'stopped' };
          }
          return syncAllWindows(nextOpts);
        };
        pendingSyncPromise = syncInFlight.then(flushPending, flushPending);
      }
      return pendingSyncPromise;
    }
    syncInFlight = runSyncInternal(normalizedOpts).finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  }

  function computeNextPollDelayMs(nowMs = Date.now()) {
    if (!attachmentState.cdpFallbackActive) return pollIntervalMs;
    if (!attachmentState.anyCdpTargetVisible) return pollIntervalMs;
    if (attachmentState.lastCdpRpcActivityMs > 0 && nowMs - attachmentState.lastCdpRpcActivityMs < CDP_FAST_BURST_MS) {
      return fastPollIntervalMs;
    }
    return Math.min(pollIntervalMs, Math.max(fastPollIntervalMs, 1500));
  }

  function scheduleNextPoll() {
    if (lifecycleState.stopped || lifecycleState.stopping) return;
    if (pollTimer) clearTimeout(pollTimer);
    const delayMs = computeNextPollDelayMs();
    pollTimer = setTimeout(() => {
      pollTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, delayMs);
    pollTimer.unref?.();
  }

  function computeBridgeSettingsSig(cur) {
    const mount = normalizeWindowMountMode(cur?.windowMountMode, cur?.enableWindowOverlay);
    const vsMount = normalizeVsCodeMountMode(cur?.vsCodeMountMode);
    const overlayOn = cur?.enableWindowOverlay !== false && mount !== 'sidebar' ? 1 : 0;
    const autoLaunch = normalizeAutoConfigureLaunch(cur?.autoConfigureLaunch) ? 1 : 0;
    const vsCodeInt = normalizeEnableVsCodeIntegration(cur?.enableVsCodeIntegration) ? 1 : 0;
    const remoteSsh = normalizeEnableRemoteSshTelemetry(cur?.enableRemoteSshTelemetry) ? 1 : 0;
    const ctxActive = isContextWindowFeatureActive(cur) ? 1 : 0;
    const ctxJson = ctxActive ? JSON.stringify(cur?.modelContextWindows || {}) : '';
    const auxPart = `${autoLaunch}|${vsCodeInt}|${remoteSsh}`;
    const mountPart = `${overlayOn}|${mount}|${vsMount}|${auxPart}`;
    return {
      full: `${mountPart}|${ctxActive}|${cur?.contextWindowMainEnabled !== false ? 1 : 0}|${cur?.contextWindowSwarmEnabled === true ? 1 : 0}|${ctxJson}`,
      mountPart,
      auxPart,
    };
  }

  async function pushSettingsToActiveOverlays(settingsObj) {
    if (lifecycleState.stopped || lifecycleState.stopping || !settingsObj || typeof settingsObj !== 'object') {
      return { ok: false, pushed: 0 };
    }
    lastPushedSettingsJson = JSON.stringify(settingsObj);
    const wsUrls = Array.from(attachmentState.activeOverlayWsUrls);
    if (wsUrls.length === 0) return { ok: true, pushed: 0 };
    const expr = buildOverlayApplySettingsExpression(settingsObj);
    const timeoutMs = Math.min(Number(cdpTimeoutMs) || 3500, 1200);
    let pushed = 0;
    await Promise.all(
      wsUrls.map((wsUrl) =>
        evaluateOnTarget(wsUrl, expr, timeoutMs)
          .then((res) => {
            if (res && !res.error && !res.result?.exceptionDetails && res.result?.result?.value === true) pushed += 1;
          })
          .catch(() => {})
      )
    );
    return { ok: true, pushed };
  }

  function stopSettingsFileWatcher() {
    if (settingsWatchTimer) { clearTimeout(settingsWatchTimer); settingsWatchTimer = null; }
    if (settingsWatcher) {
      try { settingsWatcher.close(); } catch {}
      settingsWatcher = null;
    }
  }

  function handleExternalSettingsFileChange() {
    if (lifecycleState.stopped || lifecycleState.stopping) return;
    const disk = getSettingsFn() || {};
    if (JSON.stringify(disk) === lastPushedSettingsJson) return;
    const prevSig = lastObservedBridgeSettingsSig;
    const nextSig = computeBridgeSettingsSig(disk);
    lastObservedBridgeSettingsSig = nextSig;
    void pushSettingsToActiveOverlays(disk).catch(() => {});
    if (prevSig && nextSig.full !== prevSig.full) {
      if (nextSig.mountPart !== prevSig.mountPart) {
        void notifySettingChanged(disk.enableWindowOverlay !== false, {
          bridgeAuxChanged: nextSig.auxPart !== prevSig.auxPart,
        });
      } else {
        void notifyContextWindowsChanged();
      }
    }
  }

  function startSettingsFileWatcher() {
    stopSettingsFileWatcher();
    const targetPath = String(settingsFilePath || '').trim();
    if (!targetPath) return;
    const watchDir = dirname(targetPath);
    const targetName = basename(targetPath).toLowerCase();
    if (!watchDir || !existsHostFn(watchDir)) return;
    try {
      settingsWatcher = watch(watchDir, { persistent: false }, (_eventType, filename) => {
        if (lifecycleState.stopped || lifecycleState.stopping) return;
        if (filename && String(filename).toLowerCase() !== targetName) return;
        if (settingsWatchTimer) clearTimeout(settingsWatchTimer);
        settingsWatchTimer = setTimeout(() => {
          settingsWatchTimer = null;
          handleExternalSettingsFileChange();
        }, Math.max(10, Number(settingsWatchDebounceMs) || 40));
        settingsWatchTimer.unref?.();
      });
      settingsWatcher.on?.('error', () => stopSettingsFileWatcher());
    } catch {
      settingsWatcher = null;
    }
  }

  function start() {
    lifecycleState.stopped = false;
    lifecycleState.stopping = false;
    const bootSettings = getSettingsFn() || {};
    lastPushedSettingsJson = JSON.stringify(bootSettings);
    lastObservedBridgeSettingsSig = computeBridgeSettingsSig(bootSettings);
    lastNotifiedOverlayEnabled = bootSettings.enableWindowOverlay !== false;
    startSettingsFileWatcher();
    contextState.contextWindowBootId = `${process.pid}:${Date.now()}`;
    if (bindRemoteRpcInvoker) {
      setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
    }
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearTimeout(pollTimer);

    if (leaseFilePath) {
      touchSelfPeerInLease({ force: true });
    }

    if (leaseFilePath && !hasActiveExternalLeaderLease()) {
      const curSettings = getSettingsFn() || {};
      const mountMode = normalizeWindowMountMode(
        curSettings.windowMountMode,
        curSettings.enableWindowOverlay
      );
      if (curSettings.enableWindowOverlay !== false && mountMode !== 'sidebar') {
        ensureBridgeServer().catch(() => {});
      }
    }

    initialTimer = setTimeout(() => {
      initialTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, 120);
    initialTimer.unref?.();
  }

  async function stop({ disposeWindows = false } = {}) {
    lifecycleState.stopping = true;
    try {
      stopSettingsFileWatcher();
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (routePingTimer) {
        clearTimeout(routePingTimer);
        routePingTimer = null;
      }
      pendingSyncOpts = null;
      pendingSyncPromise = null;
      let shouldDisposeWindows = Boolean(
        disposeWindows &&
          (attachmentState.hadInjectedTargets ||
            injectedChatFrameWsUrls.size > 0 ||
            attachmentState.hadRouteWatchers ||
            contextState.hadContextWindows ||
            appliedContextWindowWsUrls.size > 0 ||
            hostI18nState.hadHostI18n ||
            appliedHostI18nWsUrls.size > 0)
      );
      let leaseReleasedInStop = false;
      if (leaseFilePath) {
        const currentLease = loadJson(leaseFilePath, null);
        const leasePid = Number(currentLease?.pid || 0);
        const otherHostAlive = hasOtherLiveUsageMonitorHost(currentLease);
        if (otherHostAlive) {
          shouldDisposeWindows = false;
        }
        if (currentLease && typeof currentLease === 'object') {
          const isSelfLeader = leasePid === process.pid;
          const hadSelfPeer = Boolean(currentLease?.peers?.[String(process.pid)]);
          if (isSelfLeader || hadSelfPeer) {
            try {
              saveLeaseWithPeers(
                isSelfLeader ? { ...currentLease, pid: 0, updatedAtMs: 0 } : currentLease,
                { includeSelf: false, baseLease: currentLease }
              );
              leaseReleasedInStop = true;
            } catch {
              // 忽略租约释放失败
            }
          }
        }
      }
      if (shouldDisposeWindows) {
        const prevStopped = lifecycleState.stopped;
        lifecycleState.stopped = false;
        try {
          const cdpPorts = findActiveDevToolsPorts();
          if (cdpPorts.length) {
            const { targets, hostI18nExtraWsUrls } = await collectAllMainWindowTargets(
              cdpPorts
            ).catch(() => ({
              targets: [],
              hostI18nExtraWsUrls: [],
            }));
            const disposeExpr = buildBridgeStopDisposeExpression();
            const allUrls = new Set([
              ...targets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
              ...collectAllChatDebuggerUrls(targets),
            ]);
            for (const wsUrl of allUrls) {
              await evaluateOnTarget(wsUrl, disposeExpr).catch(() => {});
            }
            const disposeHostI18nExpr = createHostI18nDisposeExpression();
            for (const extraWsUrl of new Set(hostI18nExtraWsUrls)) {
              if (extraWsUrl && !allUrls.has(extraWsUrl)) {
                await evaluateOnTarget(extraWsUrl, disposeHostI18nExpr).catch(() => {});
              }
            }
          }
        } finally {
          lifecycleState.stopped = prevStopped;
        }
      }
      lifecycleState.stopped = true;
      attachmentState.hadInjectedTargets = false;
      attachmentState.activeOverlayWsUrls.clear();
      lastPushedSettingsJson = '';
      lastObservedBridgeSettingsSig = '';
      lastNotifiedOverlayEnabled = null;
      injectedChatFrameWsUrls.clear();
      rememberedVsCodePortFiles.clear();
      appliedContextWindowWsUrls.clear();
      appliedHostI18nWsUrls.clear();
      attachmentState.hadRouteWatchers = false;
      attachmentState.activeIdeSshHostKeys = new Set();
      attachmentState.cdpFallbackActive = false;
      attachmentState.anyCdpTargetVisible = false;
      attachmentState.lastCdpRpcActivityMs = 0;
      targetInjectBackoffMap.clear();
      contextState.hadContextWindows = false;
      hostI18nState.hadHostI18n = false;
      hostI18nState.lastHostI18nAppliedCount = 0;
      hostI18nState.cachedHostI18nApply = { revision: '', bootId: '', expr: '' };
      bridgeHttpState.lastBridgeHttpActivityMs = 0;
      attachmentState.consecutiveActiveCdpMisses = 0;
      portProber.clearCache();
      localVsCodeSupportCache.clear();
      ideSshCoordinator.disposeAll();
      if (leaseFilePath && !leaseReleasedInStop) {
        const curLease = loadJson(leaseFilePath, null);
        if (curLease && Number(curLease.pid || 0) === process.pid) {
          saveLeaseWithPeers(
            {
              ...curLease,
              pid: 0,
              updatedAtMs: 0,
            },
            { includeSelf: false, baseLease: curLease }
          );
        }
      }
      if (activeCloudCodeProxy) {
        await activeCloudCodeProxy.stop().catch(() => {});
      }
      if (bindRemoteRpcInvoker) {
        setRemoteWindowRpcInvoker(null);
      }
      if (bridgeHttpState.server) {
        const srv = bridgeHttpState.server;
        bridgeHttpState.server = null;
        bridgeHttpState.bridgePort = 0;
        await new Promise((resolve) => srv.close(() => resolve()));
      }
    } finally {
      lifecycleState.stopped = true;
      lifecycleState.stopping = false;
    }
  }

  function stripManagedLaunchersWhenIdle(cur) {
    if (!autoConfigureIdeArgv || isRemoteHost) return;
    const allowAuto = normalizeAutoConfigureLaunch(cur?.autoConfigureLaunch);
    const transitionedOff = launcherState.lastObservedUserAutoLaunch === true && !allowAuto;
    launcherState.lastObservedUserAutoLaunch = allowAuto;
    if (!allowAuto) {
      ensureVsCodeRemoteDebuggingArgv({
        env,
        homeDir,
        enabled: false,
        enableRemoteSsh: false,
        platform,
      });
      launcherState.vsCodeLauncherProvisioned = false;
      launcherState.lastVsCodeLauncherProvisionAtMs = 0;
    }
    if (!allowAuto && !transitionedOff && !launcherState.managedLaunchersActive) {
      return;
    }
    launcherState.lastLauncherProvisionAtMs = 0;
    void provisionHostLaunchersOnce({ fastCheckIfActive: false, targetEnabled: false }).catch(
      () => {}
    );
  }

  function notifySettingsChanged(updatedSettings = null) {
    const next = updatedSettings && typeof updatedSettings === 'object' ? updatedSettings : getSettingsFn() || {};
    lastObservedBridgeSettingsSig = computeBridgeSettingsSig(next);
    return pushSettingsToActiveOverlays(next).catch(() => ({ ok: false, pushed: 0 }));
  }

  function notifySettingChanged(enabled, { bridgeAuxChanged = false } = {}) {
    const cur = getSettingsFn() || {};
    const prevEnabled = lastNotifiedOverlayEnabled;
    lastNotifiedOverlayEnabled = Boolean(enabled);
    lastObservedBridgeSettingsSig = computeBridgeSettingsSig(cur);
    localVsCodeSupportCache.clear();
    if (!normalizeEnableRemoteSshTelemetry(cur.enableRemoteSshTelemetry)) {
      attachmentState.activeIdeSshHostKeys = new Set();
      ideSshCoordinator.disposeAll();
    }
    if (autoConfigureIdeArgv && !isRemoteHost && !normalizeEnableVsCodeIntegration(cur.enableVsCodeIntegration)) {
      ensureVsCodeRemoteDebuggingArgv({ env, homeDir, enabled: false, enableRemoteSsh: false, platform });
      launcherState.vsCodeLauncherProvisioned = false;
      launcherState.lastVsCodeLauncherProvisionAtMs = 0;
    }
    if (!enabled) {
      attachmentState.hadInjectedTargets = true;
      const hasCtx =
        isContextWindowFeatureActive(cur) &&
        Object.keys(cur.modelContextWindows || {}).length > 0 &&
        cur.contextWindowMainEnabled !== false;
      const hasHostI18n = Boolean(
        typeof getHostI18nDescriptorFn === 'function' && getHostI18nDescriptorFn()?.active
      );
      if (!hasCtx && !hasHostI18n) {
        stripManagedLaunchersWhenIdle(cur);
      }
      if (normalizeAutoConfigureLaunch(cur.autoConfigureLaunch) && bridgeAuxChanged) {
        launcherState.lastVsCodeLauncherProvisionAtMs = 0;
      }
    } else {
      if (!normalizeAutoConfigureLaunch(cur.autoConfigureLaunch)) {
        stripManagedLaunchersWhenIdle(cur);
      } else if (bridgeAuxChanged || prevEnabled === false || !launcherState.launcherConfigured) {
        launcherState.lastLauncherProvisionAtMs = 0;
        launcherState.lastVsCodeLauncherProvisionAtMs = 0;
      }
    }
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  function notifyContextWindowsChanged() {
    const cur = getSettingsFn() || {};
    const mountMode = normalizeWindowMountMode(cur.windowMountMode, cur.enableWindowOverlay);
    const overlayOn = Boolean(cur.enableWindowOverlay !== false && mountMode !== 'sidebar');
    const hasCtx =
      isContextWindowFeatureActive(cur) &&
      Object.keys(cur.modelContextWindows || {}).length > 0 &&
      cur.contextWindowMainEnabled !== false;
    const hasHostI18n = Boolean(
      typeof getHostI18nDescriptorFn === 'function' && getHostI18nDescriptorFn()?.active
    );
    if (hasCtx) {
      if (normalizeAutoConfigureLaunch(cur.autoConfigureLaunch)) {
        launcherState.lastLauncherProvisionAtMs = 0;
      }
    } else if (!overlayOn && !hasHostI18n) {
      stripManagedLaunchersWhenIdle(cur);
    }
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  function notifyHostI18nChanged() {
    const cur = getSettingsFn() || {};
    const mountMode = normalizeWindowMountMode(cur.windowMountMode, cur.enableWindowOverlay);
    const overlayOn = Boolean(cur.enableWindowOverlay !== false && mountMode !== 'sidebar');
    const hasCtx =
      isContextWindowFeatureActive(cur) &&
      Object.keys(cur.modelContextWindows || {}).length > 0 &&
      cur.contextWindowMainEnabled !== false;
    const hasHostI18n = Boolean(
      typeof getHostI18nDescriptorFn === 'function' && getHostI18nDescriptorFn()?.active
    );
    if (hasHostI18n) {
      if (normalizeAutoConfigureLaunch(cur.autoConfigureLaunch)) {
        launcherState.lastLauncherProvisionAtMs = 0;
      }
    } else {
      hostI18nState.hadHostI18n = true;
      if (!overlayOn && !hasCtx) {
        stripManagedLaunchersWhenIdle(cur);
      }
    }
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  return {
    ensureBridgeServer,
    syncAllWindows,
    invokeRemoteWindowRpc,
    notifySettingsChanged,
    notifySettingChanged,
    notifyContextWindowsChanged,
    notifyHostI18nChanged,
    collectHostI18nUntranslatedFromTargets,
    probeHostDomTopologyFromTargets,
    start,
    stop,
    getBridgeInfo: () => ({ port: bridgeHttpState.bridgePort, token: bridgeHttpState.bridgeToken, running: Boolean(bridgeHttpState.server) }),
    getBridgeStatus: () => ({
      ...leaseState.lastBridgeStatus,
      hostI18nAppliedCount: hostI18nState.lastHostI18nAppliedCount,
    }),
  };
}

let defaultBridgeController = null;

export function getDefaultWindowBridgeStatus() {
  if (!defaultBridgeController) {
    const macSnap = inspectMacOsLaunchWrapperStatus();
    const { isRemoteHost, isWslRemote, remoteKind } = detectRemoteHostEnvironment();
    return {
      state: 'pending', enabled: true, aliveCount: 0, targets: 0,
      argvUpdatedThisBoot: false, argvConfigured: false, launcherConfigured: false,
      hasReadOnlyShortcuts: false, stalePortDetected: false,
      targetProduct: detectCurrentHostProduct() || 'auto',
      macWrapperExists: Boolean(macSnap.exists),
      macDesktopWrapperExists: Boolean(macSnap.desktopExists),
      macIdeWrapperExists: Boolean(macSnap.ideExists),
      macWrapperPaths: macSnap.paths || [],
      canRelaunch: false, isRemoteHost, isWslRemote, remoteKind, updatedAtMs: 0,
    };
  }
  return defaultBridgeController.getBridgeStatus();
}

export function startDefaultWindowBridge(options) {
  if (!defaultBridgeController) {
    defaultBridgeController = createWindowBridgeController({
      leaseFilePath: SHARED_BRIDGE_LEASE_FILE, dataDir: DATA_DIR,
      bindRemoteRpcInvoker: true, manageCloudCodeProxy: true, ...options,
    });
    defaultBridgeController.start();
  }
  return defaultBridgeController;
}

export function notifyOverlaySettingsChanged(updatedSettings = null) {
  return defaultBridgeController ? defaultBridgeController.notifySettingsChanged(updatedSettings) : Promise.resolve({ ok: false, pushed: 0 });
}

export function notifyWindowOverlaySetting(enabled, opts = undefined) {
  return defaultBridgeController ? defaultBridgeController.notifySettingChanged(enabled, opts) : Promise.resolve({ ok: false });
}

export function notifyModelContextWindowsChanged() {
  return defaultBridgeController ? defaultBridgeController.notifyContextWindowsChanged() : Promise.resolve({ ok: false });
}

export function notifyHostI18nChanged() {
  return defaultBridgeController ? defaultBridgeController.notifyHostI18nChanged() : Promise.resolve({ ok: false });
}

export function collectHostI18nUntranslatedFromActiveTargets() {
  return defaultBridgeController ? defaultBridgeController.collectHostI18nUntranslatedFromTargets() : Promise.resolve({ targets: 0, items: [] });
}

export function probeHostDomTopologyFromActiveTargets() {
  return defaultBridgeController
    ? defaultBridgeController.probeHostDomTopologyFromTargets()
    : Promise.resolve({ targets: 0, hasTopbar: false, hasComposer: false, hasOverlay: false, dockKinds: [], mountedZones: [], hostVersion: '' });
}
