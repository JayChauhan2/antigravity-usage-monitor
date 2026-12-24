/**
 * @fileoverview 开发者模式宿主热更新变动雷达与 CloudCode 实验参数透视引擎 (`hot-update-radar.mjs`)。
 *
 * 核心职责：
 * 1. 汇总 CloudCode 模型表（`GetUserStatus` + `GetAvailableModels` / 反代原始快照）、云端实验键值与 `ignoreExperiments`、
 *    宿主本地 Bundle 指纹（`language_server` 内嵌 ZIP CRC32、内嵌 JSONC 特性开关、IDE `main.js`）及可选 CDP UI 锚点/未汉化词条；
 * 2. 与持久化基准快照（`DATA_DIR/developer-radar-state.json`）做确定性结构 Diff，生成有界历史变更报告（最多保留 20 份）与未读计数；
 * 3. 自动剔除本插件 `cloudcode-proxy` 主动改写造成的本地覆盖差异，确保绝不把用户自己的实验覆盖误报为官方热更新；
 * 4. 在开发者模式开启期间提供零阻塞、单飞节流（10 分钟冷却）的后台静默巡检。
 */

import { join } from 'node:path';
import { DATA_DIR, lsRuntimeEndpoint } from '../core/environment.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import {
  countDeveloperExperimentOverrides,
  getActiveDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../settings/schema.mjs';
import { loadSettings } from '../settings/store.mjs';
import { inspectHostBundleFingerprint } from '../host/bundle-fingerprint.mjs';
import { callLsRpc, getContextModelCatalog } from '../upstream/rpc.mjs';
import {
  getDefaultCloudCodeProxy,
  getDefaultCloudCodeProxyStatus,
  getDefaultCloudCodeUpstreamDefaults,
  getDefaultCloudCodeUpstreamRawCatalog,
} from './cloudcode-proxy.mjs';
import {
  getDefaultWindowBridgeStatus,
  probeHostDomTopologyFromActiveTargets,
} from './controller.mjs';
import {
  diffDeveloperRadarSnapshots,
  hurIsExperimentLocallyOverridden,
  hurIsIgnoreLocallyModified,
  hurMergeBaselinePreservingProbedUi,
  parseCloudCodeExperimentCell,
  parseMendelFlagsResponse,
} from './hot-update-diff.mjs';

export {
  diffDeveloperRadarSnapshots,
  parseCloudCodeExperimentCell,
  parseMendelFlagsResponse,
};

export const HUR_AUTO_SCAN_INTERVAL_MS = 10 * 60 * 1000;
const HUR_STATE_SCHEMA_VERSION = 3;
const HUR_MAX_REPORTS = 20;

let hurCachedState = null;
let hurCachedStatePath = '';
let hurInFlightScanPromise = null;
let hurLastAutoScanAttemptMs = 0;

function hurResolveStateFilePath(customPath = '') {
  if (customPath) return customPath;
  const base = String(DATA_DIR || '').trim();
  return base ? join(base, 'developer-radar-state.json') : '';
}

function hurCreateEmptyState() {
  return {
    schemaVersion: HUR_STATE_SCHEMA_VERSION,
    baseline: null,
    latestSnapshot: null,
    lastCheckedAtMs: 0,
    lastChangeAtMs: 0,
    unreadCount: 0,
    reports: [],
  };
}

function hurStripDiskTransientSnapshot(snap) {
  if (!isPlainObject(snap)) return null;
  if (
    !Object.prototype.hasOwnProperty.call(snap, 'embeddedFlagValues') &&
    !Object.prototype.hasOwnProperty.call(snap, 'mendelFlagValues')
  ) {
    return snap;
  }
  const { embeddedFlagValues: _omitA, mendelFlagValues: _omitB, ...rest } = snap;
  return rest;
}

function hurSanitizeLoadedState(raw) {
  if (!isPlainObject(raw) || Number(raw.schemaVersion) !== HUR_STATE_SCHEMA_VERSION) {
    return hurCreateEmptyState();
  }
  const reports = Array.isArray(raw.reports)
    ? raw.reports.filter((r) => isPlainObject(r) && typeof r.id === 'string').slice(0, HUR_MAX_REPORTS)
    : [];
  const unreadRaw = Number(raw.unreadCount || 0);
  const cleanBaseline = hurStripDiskTransientSnapshot(raw.baseline);
  const cleanLatest = hurStripDiskTransientSnapshot(raw.latestSnapshot) || cleanBaseline;
  return {
    schemaVersion: HUR_STATE_SCHEMA_VERSION,
    baseline: cleanBaseline,
    latestSnapshot: cleanLatest,
    lastCheckedAtMs: Number.isFinite(raw.lastCheckedAtMs) ? Math.max(0, Math.floor(raw.lastCheckedAtMs)) : 0,
    lastChangeAtMs: Number.isFinite(raw.lastChangeAtMs) ? Math.max(0, Math.floor(raw.lastChangeAtMs)) : 0,
    unreadCount: Number.isFinite(unreadRaw) && unreadRaw > 0 ? Math.min(999, Math.floor(unreadRaw)) : 0,
    reports,
  };
}

export function loadDeveloperRadarState({ stateFilePath = '' } = {}) {
  const targetPath = hurResolveStateFilePath(stateFilePath);
  if (hurCachedState && hurCachedStatePath === targetPath) {
    return hurCachedState;
  }
  const loaded = targetPath ? loadJson(targetPath, null) : null;
  hurCachedState = hurSanitizeLoadedState(loaded);
  hurCachedStatePath = targetPath;
  return hurCachedState;
}

function hurSaveRadarState(nextState, { stateFilePath = '' } = {}) {
  const targetPath = hurResolveStateFilePath(stateFilePath);
  const clean = hurSanitizeLoadedState(nextState);
  hurCachedState = clean;
  hurCachedStatePath = targetPath;
  if (targetPath) {
    saveJson(targetPath, clean);
  }
  return clean;
}

export function resetDeveloperRadarRuntimeMemo() {
  hurCachedState = null;
  hurCachedStatePath = '';
  hurInFlightScanPromise = null;
  hurLastAutoScanAttemptMs = 0;
}

/**
 * 归一化单次采集的完整热更快照。
 */
export async function collectDeveloperRadarSnapshot({
  endpoint = null,
  settings = null,
  force = false,
  includeLiveUi = false,
  previousBaseline = null,
  bundleInspectOptions = null,
  callRpcFn = callLsRpc,
  getCatalogFn = getContextModelCatalog,
  getRawCatalogFn = getDefaultCloudCodeUpstreamRawCatalog,
  getProxyStatusFn = getDefaultCloudCodeProxyStatus,
  getUpstreamDefaultsFn = getDefaultCloudCodeUpstreamDefaults,
  probeDomFn = probeHostDomTopologyFromActiveTargets,
} = {}) {
  const curSettings = settings || loadSettings();
  const proxyStatus = getProxyStatusFn() || { state: 'disabled', active: false };
  const activeOverrides = getActiveDeveloperExperimentOverrides(curSettings);
  const swarmProxyActive = Boolean(
    proxyStatus.active && Number(proxyStatus.ruleCount || 0) > 0
  );

  const rawProxyCatalog = getRawCatalogFn()?.models || null;

  const [userStatusRes, liveCatalogRes, mendelRes, bundleSnap] = await Promise.all([
    callRpcFn('GetUserStatus', {}, force ? 3500 : 2200, endpoint).catch(() => null),
    rawProxyCatalog
      ? Promise.resolve(rawProxyCatalog)
      : force
        ? callRpcFn('GetAvailableModels', {}, 3500, endpoint)
            .then((r) => r?.response?.models || null)
            .catch(() => null)
        : getCatalogFn(endpoint).catch(() => null),
    callRpcFn('GetMendelFlags', {}, force ? 3000 : 2000, endpoint).catch(() => null),
    inspectHostBundleFingerprint({
      bypassMemo: force,
      ...(isPlainObject(bundleInspectOptions) ? bundleInspectOptions : {}),
    }).catch(() => ({
      bundles: {},
      embeddedFlags: {},
      embeddedFlagValues: {},
      appStorageKeys: [],
      silentDrops: null,
    })),
  ]);
  const parsedMendel = parseMendelFlagsResponse(mendelRes);

  if (!proxyStatus.active && isPlainObject(liveCatalogRes)) {
    try {
      getDefaultCloudCodeProxy()?.seedUpstreamDefaultsFromCatalog?.(liveCatalogRes);
    } catch {
      // 忽略缓存种子注入异常
    }
  }

  const usingRawUpstreamCatalog = Boolean(isPlainObject(rawProxyCatalog));
  const catalogSourceModels = isPlainObject(rawProxyCatalog)
    ? rawProxyCatalog
    : isPlainObject(liveCatalogRes)
      ? liveCatalogRes
      : {};
  const upstreamCheckpointDefaults = getUpstreamDefaultsFn() || {};
  const clientConfigs = Array.isArray(
    userStatusRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs
  )
    ? userStatusRes.userStatus.cascadeModelConfigData.clientModelConfigs
    : [];

  const configByEnum = new Map();
  const configBySlug = new Map();
  for (const cfg of clientConfigs) {
    if (!isPlainObject(cfg)) continue;
    const enumId = typeof cfg?.modelOrAlias?.model === 'string' ? cfg.modelOrAlias.model.trim() : '';
    const slugId = typeof cfg?.modelId === 'string' ? cfg.modelId.trim() : '';
    if (enumId && !configByEnum.has(enumId)) configByEnum.set(enumId, cfg);
    if (slugId && !configBySlug.has(slugId)) configBySlug.set(slugId, cfg);
  }

  const models = {};
  const experiments = {};
  const seenEnums = new Set();

  for (const [modelKey, entry] of Object.entries(catalogSourceModels)) {
    if (!isPlainObject(entry)) continue;
    const enumId = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (enumId) seenEnums.add(enumId);
    const matchedCfg =
      configBySlug.get(modelKey) || (enumId ? configByEnum.get(enumId) : null) || null;
    const label =
      String(matchedCfg?.label || entry.displayName || modelKey || enumId).trim() || modelKey;
    const tagTitle = String(matchedCfg?.tagTitle || entry.tagTitle || '').trim();
    const tagDescription = String(matchedCfg?.tagDescription || entry.tagDescription || '').trim();
    const ctxOpts = Array.isArray(matchedCfg?.contextWindowOptions)
      ? matchedCfg.contextWindowOptions
          .map((o) => String(o?.name || '').trim())
          .filter(Boolean)
      : [];

    models[modelKey] = {
      model: enumId,
      modelId: String(matchedCfg?.modelId || modelKey).trim(),
      label,
      maxTokens: Number.isFinite(entry.maxTokens) ? Number(entry.maxTokens) : 0,
      maxOutputTokens: Number.isFinite(entry.maxOutputTokens) ? Number(entry.maxOutputTokens) : 0,
      thinkingLevel: Number.isFinite(entry.thinkingLevel) ? Number(entry.thinkingLevel) : 0,
      disabled: Boolean(entry.disabled === true || matchedCfg?.disabled === true),
      tagTitle,
      tagDescription,
      contextOptions: ctxOpts,
      quotaBucket: String(
        matchedCfg?.quotaInfo?.bucketId || matchedCfg?.quotaInfo?.bucket_id || ''
      ).trim(),
    };

    const rawExpMap = isPlainObject(entry?.modelExperiments?.experiments)
      ? entry.modelExperiments.experiments
      : {};
    const parsedValues = {};
    for (const [expKey, expCell] of Object.entries(rawExpMap)) {
      const parsed = parseCloudCodeExperimentCell(expCell);
      if (!parsed) continue;
      if (
        !usingRawUpstreamCatalog &&
        proxyStatus.active &&
        hurIsExperimentLocallyOverridden(
          modelKey,
          enumId,
          expKey,
          activeOverrides,
          swarmProxyActive
        )
      ) {
        const prevBaseExp = previousBaseline?.experiments?.[modelKey]?.values?.[expKey];
        if (prevBaseExp) {
          parsedValues[expKey] = { ...prevBaseExp };
          continue;
        }
        if (
          expKey === 'CASCADE_USE_EXPERIMENT_CHECKPOINTER' &&
          enumId &&
          Number.isSafeInteger(upstreamCheckpointDefaults[enumId])
        ) {
          try {
            const ckObj = JSON.parse(parsed.value);
            ckObj.max_token_limit = String(upstreamCheckpointDefaults[enumId]);
            parsedValues[expKey] = { valueType: 'json', value: JSON.stringify(ckObj) };
            continue;
          } catch {
            // 忽略回填异常
          }
        }
      }
      parsedValues[expKey] = parsed;
    }

    let ignoreList = Array.isArray(entry.ignoreExperiments)
      ? entry.ignoreExperiments.map((x) => String(x || '').trim()).filter(Boolean).sort()
      : [];
    if (
      !usingRawUpstreamCatalog &&
      proxyStatus.active &&
      hurIsIgnoreLocallyModified(modelKey, enumId, activeOverrides, swarmProxyActive) &&
      Array.isArray(previousBaseline?.experiments?.[modelKey]?.ignoreExperiments)
    ) {
      ignoreList = [...previousBaseline.experiments[modelKey].ignoreExperiments];
    }

    experiments[modelKey] = {
      ignoreExperiments: ignoreList,
      values: parsedValues,
    };
  }

  // 补充仅出现在 GetUserStatus.clientModelConfigs 中（当 GetAvailableModels 暂未返回或新增占位符时）的模型
  for (const cfg of clientConfigs) {
    if (!isPlainObject(cfg)) continue;
    const enumId = typeof cfg?.modelOrAlias?.model === 'string' ? cfg.modelOrAlias.model.trim() : '';
    const slugId = typeof cfg?.modelId === 'string' ? cfg.modelId.trim() : '';
    const key = slugId || enumId;
    if (!key || models[key] || (enumId && seenEnums.has(enumId))) continue;
    if (enumId) seenEnums.add(enumId);
    models[key] = {
      model: enumId,
      modelId: slugId || enumId,
      label: String(cfg.label || key).trim(),
      maxTokens: 0,
      maxOutputTokens: 0,
      thinkingLevel: 0,
      disabled: cfg.disabled === true,
      tagTitle: String(cfg.tagTitle || '').trim(),
      tagDescription: String(cfg.tagDescription || '').trim(),
      contextOptions: Array.isArray(cfg.contextWindowOptions)
        ? cfg.contextWindowOptions.map((o) => String(o?.name || '').trim()).filter(Boolean)
        : [],
      quotaBucket: String(cfg?.quotaInfo?.bucketId || cfg?.quotaInfo?.bucket_id || '').trim(),
    };
  }

  const bridgeStatus = getDefaultWindowBridgeStatus();
  let domProbe = null;
  if (includeLiveUi && lsRuntimeEndpoint.addr !== 'test.invalid') {
    domProbe = await probeDomFn().catch(() => null);
  } else if (includeLiveUi && probeDomFn !== probeHostDomTopologyFromActiveTargets) {
    domProbe = await probeDomFn().catch(() => null);
  }

  const domProbed = Boolean(domProbe && Number(domProbe.targets || 0) > 0);

  return {
    capturedAtMs: Date.now(),
    usingRawUpstreamCatalog,
    cloudCodeAvailable: Object.keys(models).length > 0,
    models,
    experiments,
    bundles: bundleSnap.bundles || {},
    embeddedFlags: bundleSnap.embeddedFlags || {},
    embeddedFlagValues: bundleSnap.embeddedFlagValues || {},
    mendelFlags: parsedMendel.mendelFlags,
    mendelFlagValues: parsedMendel.mendelFlagValues,
    silentDrops: bundleSnap.silentDrops || null,
    appStorageKeys: Array.isArray(bundleSnap.appStorageKeys) ? bundleSnap.appStorageKeys : [],
    uiTopology: {
      bridgeState: String(bridgeStatus?.state || 'pending'),
      aliveCount: Number(bridgeStatus?.aliveCount || 0),
      probed: domProbed,
      targets: Number(domProbe?.targets || 0),
      hostVersion: String(domProbe?.hostVersion || ''),
      hasTopbar: Boolean(domProbe?.hasTopbar),
      hasComposer: Boolean(domProbe?.hasComposer),
      hasOverlay: Boolean(domProbe?.hasOverlay),
      mountedZones: Array.isArray(domProbe?.mountedZones) ? domProbe.mountedZones : [],
      untranslatedProbed: false,
      untranslatedCount: 0,
      untranslatedStrings: [],
    },
  };
}

/**
 * 构建供前端「云端实验台」渲染与搜索的结构化实验目录视图。
 */
export function buildDeveloperExperimentExplorerView(snapshot, settings = null) {
  const curSettings = settings || loadSettings();
  const savedOverrides = normalizeDeveloperExperimentOverrides(
    curSettings?.developerExperimentOverrides
  );
  const activeOverrides = getActiveDeveloperExperimentOverrides(curSettings);
  const proxyStatus = getDefaultCloudCodeProxyStatus();
  const snapModels = isPlainObject(snapshot?.models) ? snapshot.models : {};
  const snapExps = isPlainObject(snapshot?.experiments) ? snapshot.experiments : {};
  const globalSaved = savedOverrides['*'] || { unignore: [], experiments: {} };

  const allModelKeys = Array.from(
    new Set([
      ...Object.keys(snapModels),
      ...Object.keys(snapExps),
      ...Object.keys(savedOverrides).filter((k) => k !== '*'),
    ])
  ).sort((a, b) => {
    const la = String(snapModels[a]?.label || a);
    const lb = String(snapModels[b]?.label || b);
    return la.localeCompare(lb);
  });

  const modelEntries = [];
  let totalUpstreamExperiments = 0;
  let totalIgnoredExperiments = 0;

  for (const modelKey of allModelKeys) {
    const meta = snapModels[modelKey] || {
      model: /^MODEL_/.test(modelKey) ? modelKey : '',
      modelId: modelKey,
      label: modelKey,
      maxTokens: 0,
      maxOutputTokens: 0,
      disabled: false,
      tagTitle: '',
    };
    const enumId = meta.model || '';
    const expBucket = snapExps[modelKey] || { ignoreExperiments: [], values: {} };
    const upstreamIgnore = Array.isArray(expBucket.ignoreExperiments)
      ? expBucket.ignoreExperiments
      : [];
    const upstreamIgnoreSet = new Set(upstreamIgnore);
    const upstreamValues = isPlainObject(expBucket.values) ? expBucket.values : {};

    const keySaved = savedOverrides[modelKey] || { unignore: [], experiments: {} };
    const enumSaved =
      enumId && enumId !== modelKey && savedOverrides[enumId]
        ? savedOverrides[enumId]
        : { unignore: [], experiments: {} };

    const isUnignoredFn = (flagName) =>
      globalSaved.unignore.includes('*') ||
      globalSaved.unignore.includes(flagName) ||
      keySaved.unignore.includes('*') ||
      keySaved.unignore.includes(flagName) ||
      enumSaved.unignore.includes('*') ||
      enumSaved.unignore.includes(flagName);

    const resolveRuleFn = (expKey) => {
      if (Object.prototype.hasOwnProperty.call(enumSaved.experiments, expKey)) {
        return { scope: enumId, rule: enumSaved.experiments[expKey] };
      }
      if (Object.prototype.hasOwnProperty.call(keySaved.experiments, expKey)) {
        return { scope: modelKey, rule: keySaved.experiments[expKey] };
      }
      if (Object.prototype.hasOwnProperty.call(globalSaved.experiments, expKey)) {
        return { scope: '*', rule: globalSaved.experiments[expKey] };
      }
      return null;
    };

    const allExpKeys = Array.from(
      new Set([
        ...Object.keys(upstreamValues),
        ...Object.keys(keySaved.experiments),
        ...Object.keys(enumSaved.experiments),
        ...Object.keys(globalSaved.experiments),
      ])
    ).sort();

    const expRows = [];
    for (const expKey of allExpKeys) {
      const upCell = upstreamValues[expKey] || null;
      if (upCell) totalUpstreamExperiments += 1;
      const matchedOverride = resolveRuleFn(expKey);
      const ignoredUpstream = upstreamIgnoreSet.has(expKey);
      const unignored =
        isUnignoredFn(expKey) ||
        Boolean(matchedOverride && matchedOverride.rule?.mode === 'override');
      expRows.push({
        key: expKey,
        hasUpstream: Boolean(upCell),
        upstreamType: upCell?.valueType || 'string',
        upstreamValue: upCell ? upCell.value : '',
        ignoredUpstream,
        unignored,
        overrideScope: matchedOverride?.scope || '',
        overrideRule: matchedOverride?.rule || null,
      });
    }

    totalIgnoredExperiments += upstreamIgnore.length;
    const ignoreItems = upstreamIgnore.map((flagName) => ({
      key: flagName,
      unignored:
        isUnignoredFn(flagName) ||
        Boolean(resolveRuleFn(flagName)?.rule?.mode === 'override'),
      unignoredGlobally:
        globalSaved.unignore.includes('*') || globalSaved.unignore.includes(flagName),
    }));

    const modelOverrideCount =
      keySaved.unignore.length +
      Object.keys(keySaved.experiments).length +
      enumSaved.unignore.length +
      Object.keys(enumSaved.experiments).length;

    modelEntries.push({
      modelKey,
      modelEnum: enumId,
      label: meta.label || modelKey,
      tagTitle: meta.tagTitle || '',
      tagDescription: meta.tagDescription || '',
      isPlaceholder: /^MODEL_PLACEHOLDER_/i.test(enumId || modelKey),
      maxTokens: meta.maxTokens || 0,
      maxOutputTokens: meta.maxOutputTokens || 0,
      thinkingLevel: meta.thinkingLevel || 0,
      quotaBucket: meta.quotaBucket || '',
      contextOptions: Array.isArray(meta.contextOptions) ? meta.contextOptions : [],
      disabled: Boolean(meta.disabled),
      overrideCount: modelOverrideCount,
      ignoreExperiments: ignoreItems,
      experiments: expRows,
    });
  }

  return {
    cloudCodeProxy: proxyStatus,
    savedOverrides,
    activeOverrides,
    overrideCount: countDeveloperExperimentOverrides(savedOverrides),
    globalRuleCount:
      globalSaved.unignore.length + Object.keys(globalSaved.experiments).length,
    totals: {
      modelCount: modelEntries.length,
      experimentCount: totalUpstreamExperiments,
      ignoredCount: totalIgnoredExperiments,
    },
    models: modelEntries,
  };
}

/**
 * 执行一次热更雷达检测（单飞合并；首次建立基准，后续对比并追加变更报告，同时自动滚动基准以避免同一变动重复告警）。
 */
export async function runDeveloperRadarScan({
  endpoint = null,
  settings = null,
  trigger = 'manual',
  force = false,
  includeLiveUi = false,
  resetBaseline = false,
  clearReports = false,
  stateFilePath = '',
  scanDeps = null,
} = {}) {
  const execute = async () => {
    const curSettings = settings || loadSettings();
    const state = loadDeveloperRadarState({ stateFilePath });
    const snapshot = await collectDeveloperRadarSnapshot({
      endpoint,
      settings: curSettings,
      force,
      includeLiveUi,
      previousBaseline: state.baseline,
      ...(isPlainObject(scanDeps) ? scanDeps : {}),
    });

    const nowMs = snapshot.capturedAtMs || Date.now();
    if (resetBaseline || !state.baseline) {
      const nextState = hurSaveRadarState(
        {
          ...state,
          baseline: snapshot,
          latestSnapshot: snapshot,
          lastCheckedAtMs: nowMs,
          unreadCount: resetBaseline ? 0 : state.unreadCount,
          reports: clearReports ? [] : state.reports,
        },
        { stateFilePath }
      );
      return {
        baselineInitialized: true,
        detectedReport: null,
        state: nextState,
        snapshot,
        explorer: buildDeveloperExperimentExplorerView(snapshot, curSettings),
      };
    }

    const diff = diffDeveloperRadarSnapshots(state.baseline, snapshot);
    let detectedReport = null;
    let nextReports = clearReports ? [] : [...state.reports];
    let nextUnread = clearReports ? 0 : state.unreadCount;
    let nextLastChangeAtMs = clearReports ? 0 : state.lastChangeAtMs;
    let nextBaseline = state.baseline;

    if (diff.totalCount > 0) {
      detectedReport = {
        id: `hur-${nowMs}-${Math.random().toString(36).slice(2, 8)}`,
        detectedAtMs: nowMs,
        trigger: trigger === 'auto' ? 'auto' : 'manual',
        totalCount: diff.totalCount,
        truncatedCount: diff.truncatedCount,
        summary: diff.summary,
        changes: diff.changes,
      };
      nextReports = [detectedReport, ...nextReports].slice(0, HUR_MAX_REPORTS);
      nextUnread = Math.min(999, nextUnread + diff.totalCount);
      nextLastChangeAtMs = nowMs;
      // 滚动推进基准快照（保留未重测的 UI 探测段），确保同一次热更新不会在下轮后台巡检重复报警
      nextBaseline = hurMergeBaselinePreservingProbedUi(state.baseline, snapshot);
    } else if (includeLiveUi && snapshot.uiTopology?.probed && !state.baseline?.uiTopology?.probed) {
      // 首次补齐 UI 拓扑基准时不报警，直接并入基准快照
      nextBaseline = snapshot;
    } else if (
      (!state.baseline.cloudCodeAvailable && snapshot.cloudCodeAvailable) ||
      (!isPlainObject(state.baseline.silentDrops) && isPlainObject(snapshot.silentDrops)) ||
      (!Object.keys(state.baseline.mendelFlags || {}).length &&
        Object.keys(snapshot.mendelFlags || {}).length > 0)
    ) {
      // 启动初期或版本升级首次补齐模型表 / 暗下发目录 / Mendel 灰度基线时静默并入基准快照
      nextBaseline = hurMergeBaselinePreservingProbedUi(state.baseline, snapshot);
    }

    const nextState = hurSaveRadarState(
      {
        ...state,
        baseline: nextBaseline,
        latestSnapshot: snapshot,
        lastCheckedAtMs: nowMs,
        lastChangeAtMs: nextLastChangeAtMs,
        unreadCount: nextUnread,
        reports: nextReports,
      },
      { stateFilePath }
    );

    return {
      baselineInitialized: false,
      detectedReport,
      state: nextState,
      snapshot,
      explorer: buildDeveloperExperimentExplorerView(snapshot, curSettings),
    };
  };

  if (!force && hurInFlightScanPromise) {
    return hurInFlightScanPromise;
  }
  const p = execute().finally(() => {
    if (hurInFlightScanPromise === p) {
      hurInFlightScanPromise = null;
    }
  });
  hurInFlightScanPromise = p;
  return p;
}

export function markDeveloperRadarReportsRead({ clearReports = false, stateFilePath = '' } = {}) {
  const state = loadDeveloperRadarState({ stateFilePath });
  return hurSaveRadarState(
    {
      ...state,
      unreadCount: 0,
      ...(clearReports ? { reports: [], lastChangeAtMs: 0 } : {}),
    },
    { stateFilePath }
  );
}

/**
 * 供 `/api/telemetry` 零 I/O 读取的轻量级热更雷达摘要（仅在 `developerModeEnabled === true` 时启用）。
 */
export function getDeveloperRadarTelemetrySummary(settings, { stateFilePath = '' } = {}) {
  if (!settings || settings.developerModeEnabled !== true) {
    return {
      enabled: false,
      unreadCount: 0,
      lastCheckedAtMs: 0,
      lastChangeAtMs: 0,
      reportCount: 0,
      overrideCount: 0,
    };
  }
  const state = loadDeveloperRadarState({ stateFilePath });
  const latestReport = state.reports[0] || null;
  return {
    enabled: true,
    unreadCount: state.unreadCount,
    lastCheckedAtMs: state.lastCheckedAtMs,
    lastChangeAtMs: state.lastChangeAtMs,
    reportCount: state.reports.length,
    overrideCount: countDeveloperExperimentOverrides(
      getActiveDeveloperExperimentOverrides(settings)
    ),
    ...(latestReport
      ? {
          latestSummary: latestReport.summary,
          latestReportId: latestReport.id,
          latestTotalCount: latestReport.totalCount,
        }
      : {}),
  };
}

/**
 * 在开发者模式开启时按 10 分钟冷却窗口异步触发低频静默巡检（绝不阻塞遥测主请求）。
 */
export function maybeScheduleBackgroundDeveloperRadarCheck(
  settings,
  endpoint = null,
  { nowMs = Date.now(), intervalMs = HUR_AUTO_SCAN_INTERVAL_MS, stateFilePath = '' } = {}
) {
  if (!settings || settings.developerModeEnabled !== true) return false;
  if (lsRuntimeEndpoint.addr === 'test.invalid' && !stateFilePath) return false;
  if (hurInFlightScanPromise) return false;
  if (nowMs - hurLastAutoScanAttemptMs < intervalMs) return false;
  const state = loadDeveloperRadarState({ stateFilePath });
  if (state.lastCheckedAtMs > 0 && nowMs - state.lastCheckedAtMs < intervalMs) {
    hurLastAutoScanAttemptMs = state.lastCheckedAtMs;
    return false;
  }
  hurLastAutoScanAttemptMs = nowMs;
  void runDeveloperRadarScan({
    endpoint,
    settings,
    trigger: 'auto',
    force: false,
    includeLiveUi: false,
    stateFilePath,
  }).catch(() => {});
  return true;
}
