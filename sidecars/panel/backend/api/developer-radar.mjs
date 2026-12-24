/**
 * @fileoverview 开发者热更变动雷达与 CloudCode 实验参数覆盖 API 动作 (`developer-radar.mjs`)。
 */

import { SETTINGS_FILE } from '../core/environment.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import { saveJson } from '../storage/cache/json-files.mjs';
import {
  getActiveDeveloperExperimentOverrides,
  getActiveDeveloperProxyOptions,
  getContextWindowModels,
  hasActiveDeveloperExperimentOverrides,
  isContextWindowFeatureActive,
  isDeveloperExperimentFeatureActive,
  normalizeDeveloperExperimentOverrides,
  normalizeFullSettings,
  resolveContextWindowRules,
} from '../settings/schema.mjs';
import { inspectHostBundleFingerprint } from '../host/bundle-fingerprint.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import { callLsRpc, getContextModelCatalog } from '../upstream/rpc.mjs';
import {
  clearDefaultCloudCodeObservedTraffic,
  getDefaultCloudCodeObservedTraffic,
  reconcileDefaultCloudCodeProxy,
} from '../bridge/cloudcode-proxy.mjs';
import { notifyModelContextWindowsChanged } from '../bridge/controller.mjs';
import {
  buildDeveloperExperimentExplorerView,
  loadDeveloperRadarState,
  markDeveloperRadarReportsRead,
  parseMendelFlagsResponse,
  runDeveloperRadarScan,
} from '../bridge/hot-update-radar.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { clearTelemetryBuilderMemo, inFlightRequests } from '../telemetry/service.mjs';

function devRadarJsonResponse(status, payload) {
  return {
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

let devRadarMendelMemo = { capturedAtMs: 0, mendelFlags: {}, mendelFlagValues: {} };

function devRadarBuildSnapshotSummary(snapshot, liveHydration = null) {
  if (!isPlainObject(snapshot)) return null;
  const bundles = isPlainObject(snapshot.bundles) ? snapshot.bundles : {};
  const embeddedFlags = isPlainObject(snapshot.embeddedFlags) ? snapshot.embeddedFlags : {};
  const embeddedFlagValues = isPlainObject(liveHydration?.embeddedFlagValues)
    ? liveHydration.embeddedFlagValues
    : isPlainObject(snapshot.embeddedFlagValues)
      ? snapshot.embeddedFlagValues
      : {};
  const mendelFlags =
    isPlainObject(liveHydration?.mendelFlags) &&
    Object.keys(liveHydration.mendelFlags).length > 0
      ? liveHydration.mendelFlags
      : isPlainObject(snapshot.mendelFlags)
        ? snapshot.mendelFlags
        : {};
  const mendelFlagValues =
    isPlainObject(liveHydration?.mendelFlagValues) &&
    Object.keys(liveHydration.mendelFlagValues).length > 0
      ? liveHydration.mendelFlagValues
      : isPlainObject(snapshot.mendelFlagValues)
        ? snapshot.mendelFlagValues
        : {};
  const silentRaw = isPlainObject(liveHydration?.silentDrops)
    ? liveHydration.silentDrops
    : isPlainObject(snapshot.silentDrops)
      ? snapshot.silentDrops
      : null;

  const models = isPlainObject(snapshot.models) ? snapshot.models : {};
  const modelList = Object.values(models);
  const placeholderCount = modelList.filter((m) =>
    /^MODEL_PLACEHOLDER_/i.test(String(m?.model || ''))
  ).length;
  const badgedModels = modelList
    .filter((m) => Boolean(m?.tagTitle))
    .map((m) => ({ label: m.label, tagTitle: m.tagTitle }))
    .slice(0, 16);

  const appStorageKeys = Array.isArray(snapshot.appStorageKeys)
    ? snapshot.appStorageKeys.slice(0, 80)
    : [];
  const flagKeys = Object.keys(embeddedFlags).sort();
  const mendelKeys = Object.keys(mendelFlags).sort();
  const hiddenMendelKeys = mendelKeys.filter((k) => String(mendelFlags[k] || '').startsWith('off'));

  const silentDrops = silentRaw
    ? {
        pendingUpdate: isPlainObject(silentRaw.pendingUpdate) ? silentRaw.pendingUpdate : null,
        builtin: isPlainObject(silentRaw.builtin)
          ? {
              itemCount: Number(
                silentRaw.builtin.itemCount ||
                  Object.keys(silentRaw.builtin.items || {}).length ||
                  0
              ),
              fileCount: Number(silentRaw.builtin.fileCount || 0),
              builtinHash: String(silentRaw.builtin.builtinHash || ''),
              contribHash: String(silentRaw.builtin.contribHash || ''),
            }
          : null,
        marketplace: isPlainObject(silentRaw.marketplace)
          ? {
              officialCount: Number(silentRaw.marketplace.officialCount || 0),
              partnersCount: Number(silentRaw.marketplace.partnersCount || 0),
              otherCount: Number(silentRaw.marketplace.otherCount || 0),
              totalCount: Number(silentRaw.marketplace.totalCount || 0),
            }
          : null,
      }
    : null;

  return {
    capturedAtMs: Number(snapshot.capturedAtMs || 0),
    usingRawUpstreamCatalog: Boolean(snapshot.usingRawUpstreamCatalog),
    cloudCodeAvailable: Boolean(snapshot.cloudCodeAvailable),
    bundles,
    embeddedFlags,
    embeddedFlagValues,
    embeddedFlagKeys: flagKeys,
    embeddedFlagCount: flagKeys.length,
    mendelFlags,
    mendelFlagValues,
    hiddenMendelKeys,
    mendelStats: {
      total: mendelKeys.length,
      enabled: Math.max(0, mendelKeys.length - hiddenMendelKeys.length),
      hidden: hiddenMendelKeys.length,
    },
    silentDrops,
    appStorageKeys,
    appStorageKeyCount: appStorageKeys.length,
    modelStats: {
      total: modelList.length,
      placeholders: placeholderCount,
      badgedModels,
    },
    uiTopology: snapshot.uiTopology || null,
  };
}

async function devRadarResolveLiveHydration(snapshot, opts = {}) {
  if (!isPlainObject(snapshot)) return null;
  const hasFullEmbedded =
    isPlainObject(snapshot.embeddedFlagValues) &&
    Object.keys(snapshot.embeddedFlagValues).length > 0;
  const hasEmbeddedKeys =
    isPlainObject(snapshot.embeddedFlags) && Object.keys(snapshot.embeddedFlags).length > 0;
  const needsBundleHydrate =
    (!hasFullEmbedded && hasEmbeddedKeys) ||
    (!isPlainObject(snapshot.silentDrops) &&
      (hasEmbeddedKeys || Boolean(opts?.scanDeps?.bundleInspectOptions)));

  let liveBundle = null;
  if (needsBundleHydrate) {
    const bundleOpts = isPlainObject(opts?.scanDeps?.bundleInspectOptions)
      ? opts.scanDeps.bundleInspectOptions
      : {};
    liveBundle = await inspectHostBundleFingerprint(bundleOpts).catch(() => null);
  }

  let mendelFlags = isPlainObject(snapshot.mendelFlags) ? snapshot.mendelFlags : null;
  let mendelFlagValues = isPlainObject(snapshot.mendelFlagValues)
    ? snapshot.mendelFlagValues
    : null;
  const hasMendelFlags = mendelFlags && Object.keys(mendelFlags).length > 0;
  const hasMendelValues = mendelFlagValues && Object.keys(mendelFlagValues).length > 0;
  const customRpc = typeof opts?.scanDeps?.callRpcFn === 'function' ? opts.scanDeps.callRpcFn : null;
  if ((!hasMendelFlags || !hasMendelValues) && (customRpc || lsRuntimeEndpoint.addr !== 'test.invalid')) {
    const now = Date.now();
    if (
      customRpc ||
      now - devRadarMendelMemo.capturedAtMs > 60_000 ||
      Object.keys(devRadarMendelMemo.mendelFlags).length === 0
    ) {
      const callFn = customRpc || callLsRpc;
      const mendelRes = await callFn('GetMendelFlags', {}, 1800).catch(() => null);
      const parsed = parseMendelFlagsResponse(mendelRes);
      if (Object.keys(parsed.mendelFlags).length > 0) {
        if (!customRpc) {
          devRadarMendelMemo = {
            capturedAtMs: now,
            mendelFlags: parsed.mendelFlags,
            mendelFlagValues: parsed.mendelFlagValues,
          };
        } else {
          if (!hasMendelFlags) mendelFlags = parsed.mendelFlags;
          if (!hasMendelValues) mendelFlagValues = parsed.mendelFlagValues;
        }
      }
    }
    if (!customRpc) {
      if (!hasMendelFlags) mendelFlags = devRadarMendelMemo.mendelFlags;
      if (!hasMendelValues) mendelFlagValues = devRadarMendelMemo.mendelFlagValues;
    }
  }

  return {
    embeddedFlagValues: hasFullEmbedded
      ? snapshot.embeddedFlagValues
      : liveBundle?.embeddedFlagValues || {},
    silentDrops: isPlainObject(snapshot.silentDrops)
      ? snapshot.silentDrops
      : liveBundle?.silentDrops || null,
    mendelFlags: mendelFlags || {},
    mendelFlagValues: mendelFlagValues || {},
  };
}

async function devRadarFormatStateResponse(state, explorer, settings, extra = {}, opts = {}) {
  const activeSnap = extra?.liveSnapshot || state.latestSnapshot || state.baseline || null;
  if (
    !opts?.scanDeps?.callRpcFn &&
    isPlainObject(extra?.liveSnapshot?.mendelFlags) &&
    Object.keys(extra.liveSnapshot.mendelFlags).length > 0
  ) {
    devRadarMendelMemo = {
      capturedAtMs: Date.now(),
      mendelFlags: extra.liveSnapshot.mendelFlags,
      mendelFlagValues: isPlainObject(extra.liveSnapshot.mendelFlagValues)
        ? extra.liveSnapshot.mendelFlagValues
        : {},
    };
  }
  const liveHydration = await devRadarResolveLiveHydration(activeSnap, opts);
  const { liveSnapshot: _omitSnap, ...restExtra } = extra || {};
  return {
    ok: true,
    enabled: settings?.developerModeEnabled === true,
    unreadCount: state.unreadCount,
    lastCheckedAtMs: state.lastCheckedAtMs,
    lastChangeAtMs: state.lastChangeAtMs,
    baselineCapturedAtMs: Number(state.baseline?.capturedAtMs || 0),
    snapshot: devRadarBuildSnapshotSummary(activeSnap, liveHydration),
    proxyTraffic: getDefaultCloudCodeObservedTraffic(),
    reports: state.reports,
    explorer,
    ...restExtra,
  };
}

async function devRadarSyncCloudCodeProxyNow(updatedSettings) {
  inFlightRequests.clear();
  clearTelemetryBuilderMemo();
  void notifyModelContextWindowsChanged();

  const contextWindowAllowed = isContextWindowFeatureActive(updatedSettings);
  const contextWindows = contextWindowAllowed ? updatedSettings.modelContextWindows || {} : {};
  const needsContextSwarm =
    contextWindowAllowed &&
    updatedSettings.contextWindowSwarmEnabled === true &&
    Object.keys(contextWindows).length > 0;
  const activeDevOverrides = getActiveDeveloperExperimentOverrides(updatedSettings);
  const devProxyOptions = getActiveDeveloperProxyOptions(updatedSettings);
  const needsDevProxy = hasActiveDeveloperExperimentOverrides(updatedSettings);
  const shouldEnable = Boolean(needsContextSwarm || needsDevProxy);

  if (!shouldEnable) {
    return reconcileDefaultCloudCodeProxy({
      enabled: false,
      rulesByModelId: {},
      developerOverrides: {},
      observeEnabled: false,
      blockTelemetry: false,
    });
  }

  let swarmRules = {};
  let catalog = null;
  try {
    catalog = await getContextModelCatalog(null).catch(() => null);
    if (needsContextSwarm) {
      const stRes = await callLsRpc('GetUserStatus', {}, 2000).catch(() => null);
      const cfgs = stRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
      if (Array.isArray(cfgs)) {
        const models = getContextWindowModels(cfgs, catalog);
        swarmRules = models.length > 0 ? resolveContextWindowRules(models, contextWindows) : {};
      }
    }
  } catch {
    // 忽略即时解析异常，保留反代侧已有规则或等待下一轮窗口同步
  }

  return reconcileDefaultCloudCodeProxy({
    enabled: true,
    rulesByModelId: swarmRules,
    developerOverrides: activeDevOverrides,
    observeEnabled: devProxyOptions.observeEnabled,
    blockTelemetry: devProxyOptions.blockTelemetry,
    initialCatalogModels: catalog,
  });
}

export async function executeDeveloperRadarGetAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const settings = loadSettings();
  const forceRefresh =
    data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';
  const deepUi = data?.deep === true || data?.deep === '1' || data?.deep === 'true';
  const stateFilePath = opts?.stateFilePath || '';

  const curState = loadDeveloperRadarState({ stateFilePath });
  if (settings.developerModeEnabled === true && (forceRefresh || !curState.baseline)) {
    const res = await runDeveloperRadarScan({
      endpoint: epCtx.endpoint,
      settings,
      trigger: forceRefresh ? 'manual' : 'auto',
      force: forceRefresh,
      includeLiveUi: deepUi,
      stateFilePath,
      scanDeps: opts?.scanDeps || null,
    });
    clearTelemetryBuilderMemo();
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(
        res.state,
        res.explorer,
        settings,
        {
          liveSnapshot: res.snapshot,
          baselineInitialized: res.baselineInitialized,
          detectedReport: res.detectedReport,
        },
        opts
      )
    );
  }

  const activeSnap = curState.latestSnapshot || curState.baseline || null;
  const explorer = buildDeveloperExperimentExplorerView(activeSnap, settings);
  return devRadarJsonResponse(
    200,
    await devRadarFormatStateResponse(curState, explorer, settings, {}, opts)
  );
}

export async function executeDeveloperRadarPostAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const cleanData = isPlainObject(data) ? stripEndpointField(data) : {};
  const action = String(cleanData.action || '').trim().toLowerCase();
  const stateFilePath = opts?.stateFilePath || '';
  const currentSettings = loadSettings();

  if (action === 'mark_read') {
    const nextState = markDeveloperRadarReportsRead({
      clearReports: cleanData.clearReports === true,
      stateFilePath,
    });
    clearTelemetryBuilderMemo();
    const explorer = buildDeveloperExperimentExplorerView(
      nextState.latestSnapshot || nextState.baseline,
      currentSettings
    );
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(nextState, explorer, currentSettings, {}, opts)
    );
  }

  if (currentSettings.developerModeEnabled !== true) {
    return devRadarJsonResponse(403, { ok: false, error: 'developerModeDisabled' });
  }

  if (action === 'scan') {
    const res = await runDeveloperRadarScan({
      endpoint: epCtx.endpoint,
      settings: currentSettings,
      trigger: 'manual',
      force: true,
      includeLiveUi: cleanData.deep !== false,
      stateFilePath,
      scanDeps: opts?.scanDeps || null,
    });
    clearTelemetryBuilderMemo();
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(
        res.state,
        res.explorer,
        currentSettings,
        {
          liveSnapshot: res.snapshot,
          baselineInitialized: res.baselineInitialized,
          detectedReport: res.detectedReport,
        },
        opts
      )
    );
  }

  if (action === 'reset_baseline') {
    const res = await runDeveloperRadarScan({
      endpoint: epCtx.endpoint,
      settings: currentSettings,
      trigger: 'manual',
      force: true,
      includeLiveUi: cleanData.deep === true,
      resetBaseline: true,
      clearReports: cleanData.clearReports === true,
      stateFilePath,
      scanDeps: opts?.scanDeps || null,
    });
    clearTelemetryBuilderMemo();
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(
        res.state,
        res.explorer,
        currentSettings,
        {
          liveSnapshot: res.snapshot,
          baselineInitialized: true,
        },
        opts
      )
    );
  }

  if (action === 'clear_proxy_traffic') {
    clearDefaultCloudCodeObservedTraffic();
    clearTelemetryBuilderMemo();
    const curState = loadDeveloperRadarState({ stateFilePath });
    const explorer = buildDeveloperExperimentExplorerView(
      curState.latestSnapshot || curState.baseline,
      currentSettings
    );
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(curState, explorer, currentSettings, {}, opts)
    );
  }

  if (action === 'clear_reports') {
    const nextState = markDeveloperRadarReportsRead({
      clearReports: true,
      stateFilePath,
    });
    clearTelemetryBuilderMemo();
    const explorer = buildDeveloperExperimentExplorerView(
      nextState.latestSnapshot || nextState.baseline,
      currentSettings
    );
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(nextState, explorer, currentSettings, {}, opts)
    );
  }

  if (
    action === 'set_experiment' ||
    action === 'remove_experiment' ||
    action === 'toggle_unignore' ||
    action === 'clear_overrides' ||
    action === 'replace_overrides'
  ) {
    if (!isDeveloperExperimentFeatureActive(currentSettings)) {
      return devRadarJsonResponse(403, {
        ok: false,
        error: 'developerExperimentRiskGateClosed',
      });
    }
    let draftOverrides = normalizeDeveloperExperimentOverrides(
      currentSettings.developerExperimentOverrides
    );

    if (action === 'clear_overrides') {
      const targetModel = String(cleanData.modelKey || '').trim();
      if (targetModel) {
        delete draftOverrides[targetModel];
      } else {
        draftOverrides = {};
      }
    } else if (action === 'replace_overrides') {
      draftOverrides = normalizeDeveloperExperimentOverrides(cleanData.overrides);
    } else {
      const modelKey = String(cleanData.modelKey || '').trim();
      if (!modelKey) {
        return devRadarJsonResponse(400, { ok: false, error: 'Invalid modelKey' });
      }
      const bucket = draftOverrides[modelKey]
        ? {
            unignore: [...draftOverrides[modelKey].unignore],
            experiments: { ...draftOverrides[modelKey].experiments },
          }
        : { unignore: [], experiments: {} };

      if (action === 'toggle_unignore') {
        const flagKey = String(cleanData.flagKey || '').trim();
        if (!flagKey) {
          return devRadarJsonResponse(400, { ok: false, error: 'Invalid flagKey' });
        }
        const shouldUnignore =
          typeof cleanData.unignore === 'boolean'
            ? cleanData.unignore
            : !bucket.unignore.includes(flagKey);
        if (shouldUnignore) {
          if (!bucket.unignore.includes(flagKey)) bucket.unignore.push(flagKey);
        } else {
          bucket.unignore = bucket.unignore.filter((k) => k !== flagKey);
        }
      } else if (action === 'remove_experiment') {
        const expKey = String(cleanData.expKey || '').trim();
        if (!expKey) {
          return devRadarJsonResponse(400, { ok: false, error: 'Invalid expKey' });
        }
        delete bucket.experiments[expKey];
      } else if (action === 'set_experiment') {
        const expKey = String(cleanData.expKey || '').trim();
        if (!expKey) {
          return devRadarJsonResponse(400, { ok: false, error: 'Invalid expKey' });
        }
        const mode = cleanData.mode === 'delete' ? 'delete' : 'override';
        const valueType = String(cleanData.valueType || 'string').trim().toLowerCase();
        const candidateMap = normalizeDeveloperExperimentOverrides({
          [modelKey]: {
            unignore: [],
            experiments: {
              [expKey]:
                mode === 'delete'
                  ? { mode: 'delete' }
                  : { mode: 'override', valueType, value: cleanData.value },
            },
          },
        });
        const validatedRule = candidateMap[modelKey]?.experiments?.[expKey];
        if (!validatedRule) {
          return devRadarJsonResponse(400, {
            ok: false,
            error: valueType === 'json' ? 'invalidJsonValue' : 'invalidExperimentValue',
          });
        }
        bucket.experiments[expKey] = validatedRule;
      }

      draftOverrides[modelKey] = bucket;
      draftOverrides = normalizeDeveloperExperimentOverrides(draftOverrides);
    }

    const updatedSettings = normalizeFullSettings({
      ...currentSettings,
      developerExperimentOverrides: draftOverrides,
    });
    if (!saveJson(SETTINGS_FILE, updatedSettings)) {
      return devRadarJsonResponse(500, { ok: false, error: 'Failed to persist settings' });
    }
    await devRadarSyncCloudCodeProxyNow(updatedSettings);
    const curState = loadDeveloperRadarState({ stateFilePath });
    const explorer = buildDeveloperExperimentExplorerView(
      curState.latestSnapshot || curState.baseline,
      updatedSettings
    );
    return devRadarJsonResponse(
      200,
      await devRadarFormatStateResponse(
        curState,
        explorer,
        updatedSettings,
        {
          developerExperimentOverrides: updatedSettings.developerExperimentOverrides,
        },
        opts
      )
    );
  }

  return devRadarJsonResponse(400, { ok: false, error: `Unknown developer radar action: ${action}` });
}
