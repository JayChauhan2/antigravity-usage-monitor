/** @fileoverview 选定窗口、会话家族与预设用量编排，复用原条目和时钟。 */

import { ALL_CONSUMPTION_COMPUTE_FLAGS } from '../../shared/settings-normalization.mjs';
import { preferCanonicalModelGroupLabel } from '../pricing/model-pricing.mjs';
import {
  COMPACTION_QUOTA_SETTLE_MAX_MS,
  CONSUMPTION_PRESET_RANGE_KEYS,
  MAX_TREND_TIMESTAMP_MS,
  STEP_QUOTA_DURATION_CAP_SEC,
  accumulateStepIntoBucket,
  accumulateStepIntoModelMap,
  accumulateTrendBucketItem,
  buildQuotaPoolCycleMap,
  buildUsageTrendSeries,
  computeFamilySessionBuckets,
  computeStepUsage,
  createUsageBucket,
  finalizeModelBreakdownMap,
  finalizeUsageBucket,
  finalizeUsageTrendSeries,
  findTrendBucketIndex,
  normalizeCyclePoolFilter,
  normalizeUsageOwnerAccount,
  planUsageTrend,
  resolveCachedLocalTimeZone,
  resolveEffectiveSelectedCycleWindow,
  resolveStepPoolAssignment,
  resolveStepQuotaBillingMs,
  resolveTimeWindow,
} from './calculation.mjs';
import {
  USAGE_SOURCE_LABELS,
  accumulateFailedAttemptIntoCongestionIfInWindow,
  accumulateStepIntoCongestion,
  accumulateStepIntoConversationMap,
  accumulateStepIntoWorkspaceMap,
  buildFamilySig,
  collectUsageEntriesToAggregate,
  createModelCongestionAccumulator,
  createWindowBoundaryTracker,
  finalizeModelCongestion,
  finalizeTopConversationsMap,
  finalizeTopWorkspacesMap,
  getStepsTimeBounds,
  lastUsageSnapshotsByEndpoint,
  mergeCountMapInto,
  nextUsageSnapshotRevision,
  normalizeWorkspaceBucket,
  recordStepWindowBoundaries,
  resolveClampedQuotaRawEndMs,
  sameUsageEntries,
  sameUsageEntryMeta,
  sameUsageModelEnv,
  sameUsageWindows,
  sameWindowBounds,
  sortedQuotaBillingTimestamps,
  sortedUsageTimestamps,
  sumUsageCounters,
  usageSnapshotRevisionSeq,
} from './snapshots.mjs';
import { getEndpointCacheStore, isTrueRemoteEndpoint } from '../upstream/endpoints.mjs';

/**
 * 轻量级单时间窗口剪枝聚合器（专为 `scope=consumption` / `scope=consumption-presets` 瞬切服务）：
 * 1. 跳过 12 个月年度柱、9 预设桶与配额池 5h/周统计；
 * 2. 基于会话级 `[minMs, maxMs]` 边界直接跳过时间完全不重叠的历史会话；
 * 3. 与 `aggregateMultiWindowUsage` 共用完全一致的周期锚点、来源/模型归并及趋势分桶逻辑。
 */
export function aggregateSelectedWindowUsage({
  filterOpts = {},
  cycleAnchors = {},
  isCustomWeeklyMode = false,
  currentAccountName = '',
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  quotaPoolsMap = null,
  modelInputs = null,
  precollectedEntries = null,
  endpoint = null,
  nowMs: explicitNowMs = 0,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const nowMs = Number(explicitNowMs) > 0 ? Number(explicitNowMs) : Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs,
    cycleAnchors,
    isCustomWeeklyMode
  );
  const weekStartMs =
    selectedWindow.key === 'cycle'
      ? resolveTimeWindow('week', 0, 0, nowMs, cycleAnchors, isCustomWeeklyMode).startMs
      : 0;
  const poolCycleBuckets =
    selectedWindow.key === 'cycle' ? buildQuotaPoolCycleMap(quotaPoolsMap, nowMs) : new Map();
  const effectiveCyclePool =
    selectedWindow.key === 'cycle'
      ? normalizeCyclePoolFilter(filterOpts.pool, poolCycleBuckets)
      : 'all';
  const selectedRangeCacheKey =
    selectedWindow.key === 'cycle' && effectiveCyclePool !== 'all'
      ? `cycle:${effectiveCyclePool}`
      : selectedWindow.key;
  const hasDedicatedCarbonPool = poolCycleBuckets.has('Carbon');
  const hasDedicatedArgonPool = poolCycleBuckets.has('Argon');
  const poolByModel = new Map();
  const normalizedQuotaAccount =
    currentAccountName === null ? null : normalizeUsageOwnerAccount(currentAccountName);

  const allEntriesToAggregate = Array.isArray(precollectedEntries)
    ? precollectedEntries
    : collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);
  const currentYear = new Date(nowMs).getFullYear();
  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';

  const currentCheckWindows =
    selectedWindow.key === 'cycle'
      ? [
          selectedWindow,
          ...Array.from(poolCycleBuckets, ([key, { startWkMs }]) => ({
            key: `${key}:week`,
            label: `${key}:week`,
            startMs: startWkMs,
            endMs: nowMs,
          })),
        ]
      : [selectedWindow];

  const cf = modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  const consumptionFlagsSig = String(cf.sig || '');
  const endpointInstanceId = endpoint?.isRemote ? Number(endpoint.instanceId || 0) : 0;
  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const sameSnapshot = Boolean(
    snapshot &&
      sameUsageModelEnv(
        { modelInputs, endpointInstanceId, timeZone, currentYear, isCustomWeeklyMode, normalizedQuotaAccount, consumptionFlagsSig },
        snapshot
      ) &&
      sameUsageEntries(snapshot.entries, allEntriesToAggregate)
  );

  if (sameSnapshot) {
    snapshot.selectedRanges ??= new Map();
    const cachedFull = snapshot.ranges.get(selectedRangeCacheKey);
    const cachedLite = snapshot.selectedRanges.get(selectedRangeCacheKey);
    const candidate = cachedFull || cachedLite;
    if (candidate) {
      const prevWin = candidate.selectedWindow || candidate.windows?.[0] || selectedWindow;
      const probeEffectiveWin =
        selectedWindow.key === 'cycle'
          ? resolveEffectiveSelectedCycleWindow({
              selectedWindow,
              effectiveCyclePool,
              isCustomWeeklyMode,
              cycleAnchors,
              nowMs,
              poolCycleBuckets,
              quotaPoolsMap,
              earliestActiveCyclePoolStartMs: candidate.earliestActiveCyclePoolStartMs,
              earliestSelectedStepMs: candidate.earliest,
            })
          : selectedWindow;
      const effectivePrevWin =
        selectedWindow.key === 'cycle' && candidate.effectiveSelectedWindow
          ? { ...probeEffectiveWin, endMs: nowMs }
          : selectedWindow;
      const trend = planUsageTrend(effectivePrevWin, nowMs, candidate.earliest, candidate.latest);
      let cmpPrevWindows = candidate.checkWindows || null;
      if (!cmpPrevWindows) {
        if (selectedWindow.key === 'cycle' && Array.isArray(candidate.windows) && currentCheckWindows.length > 1) {
          const matched = currentCheckWindows.slice(1).map((cw) => candidate.windows.find((w) => w?.key === cw.key));
          cmpPrevWindows = matched.every(Boolean) ? [prevWin, ...matched] : null;
        } else cmpPrevWindows = [prevWin];
      }
      const windowsComparable = Boolean(cmpPrevWindows && cmpPrevWindows.length === currentCheckWindows.length);
      const fastBoundsMatch = windowsComparable
        ? sameWindowBounds(
            cmpPrevWindows,
            currentCheckWindows,
            candidate.windowBounds,
            nowMs,
            candidate.checkWindows || candidate.windows || null
          )
        : false;
      if (
        windowsComparable &&
        Boolean(effectivePrevWin.isFallbackWeek) ===
          Boolean(candidate.effectiveSelectedWindow?.isFallbackWeek) &&
        trend.hourly === candidate.trend.hourly &&
        trend.stepMs === candidate.trend.stepMs &&
        trend.first === candidate.trend.first &&
        trend.last === candidate.trend.last &&
        (fastBoundsMatch !== null
          ? fastBoundsMatch
          : sameUsageWindows(
              cmpPrevWindows,
              currentCheckWindows,
              (snapshot.dates ??= sortedUsageTimestamps(allEntriesToAggregate)),
              (snapshot.quotaDates ??= sortedQuotaBillingTimestamps(allEntriesToAggregate, nowMs))
            ))
      ) {
        const res = candidate.result;
        const resolvedSelectedSession =
          candidate.familySig === familySig
            ? res.finalizedSelectedSession
            : computeFamilySessionBuckets({
                entries: allEntriesToAggregate,
                familySet,
                presetKeys: [],
                presetWindows: {},
                selectedWindow,
                effectiveCyclePool,
                isCustomWeeklyMode,
                poolCycleBuckets,
                normalizedQuotaAccount,
                nowMs,
                resolveStepModel,
                weekStartMs,
              }).finalizedSelectedSession;
        return {
          usageRevision: snapshot.revision,
          selectedWindow: effectivePrevWin,
          trendStartMs: trend.start,
          trendEndMs: trend.end,
          finalizedSelectedSession: resolvedSelectedSession,
          finalizedSelectedAccount: res.finalizedSelectedAccount,
          trendSeries: res.trendSeries,
          sourcesBreakdown: res.sourcesBreakdown,
          modelBreakdown: res.modelBreakdown,
          topConversations: res.topConversations || [],
          topWorkspaces: res.topWorkspaces || [],
          modelCongestion: res.modelCongestion || [],
        };
      }
      snapshot.revision = nextUsageSnapshotRevision();
      snapshot.ranges.clear();
      snapshot.selectedRanges.clear();
    }
  }

  const maxSettlementSlackMs = Math.max(
    COMPACTION_QUOTA_SETTLE_MAX_MS,
    STEP_QUOTA_DURATION_CAP_SEC * 1000
  );
  let minCutoffMs = 0;
  let maxCutoffMs = Infinity;
  let canPruneByTime = false;
  if (selectedWindow.key === 'cycle') {
    canPruneByTime = true;
    maxCutoffMs = nowMs;
    if (isCustomWeeklyMode) {
      minCutoffMs = weekStartMs;
    } else if (effectiveCyclePool !== 'all' && poolCycleBuckets.has(effectiveCyclePool)) {
      minCutoffMs = Math.max(
        0,
        poolCycleBuckets.get(effectiveCyclePool).startWkMs - maxSettlementSlackMs
      );
    } else if (poolCycleBuckets.size > 0) {
      minCutoffMs = selectedWindow.startMs;
      for (const entry of poolCycleBuckets.values()) {
        if (entry.startWkMs < minCutoffMs) minCutoffMs = entry.startWkMs;
      }
      minCutoffMs = Math.max(0, minCutoffMs - maxSettlementSlackMs);
    } else {
      minCutoffMs = Math.max(0, selectedWindow.startMs - maxSettlementSlackMs);
    }
  } else if (selectedWindow.key === '5h' || selectedWindow.key === 'week') {
    canPruneByTime = true;
    minCutoffMs = Math.max(0, selectedWindow.startMs - maxSettlementSlackMs);
    maxCutoffMs = selectedWindow.endMs;
  } else if (selectedWindow.key !== 'all') {
    canPruneByTime = true;
    minCutoffMs = selectedWindow.startMs;
    maxCutoffMs = selectedWindow.endMs;
  }

  const selectedAccountBucket = createUsageBucket();
  const selectedSessionBucket = createUsageBucket();
  const perModelStats = new Map();
  const perSourceStats = new Map();
  const perConvStats = new Map();
  const perWorkspaceStats = new Map();
  const congestionAcc = createModelCongestionAccumulator();
  const selectedWindowSteps = [];
  const selectedWindowBounds = createWindowBoundaryTracker(currentCheckWindows, nowMs);
  let earliestSelectedStepMs = Infinity;
  let latestSelectedStepMs = 0;
  let earliestActiveCyclePoolStartMs = Infinity;

  accumulateSelectedWindowEntries();

  const effectiveSelectedWindow = resolveEffectiveSelectedCycleWindow({
    selectedWindow,
    effectiveCyclePool,
    isCustomWeeklyMode,
    cycleAnchors,
    nowMs,
    poolCycleBuckets,
    quotaPoolsMap,
    earliestActiveCyclePoolStartMs,
    earliestSelectedStepMs,
  });

  const { trend, trendStartMs, trendEndMs, trendSeries } = cf.trend
    ? buildUsageTrendSeries(
        selectedWindow,
        effectiveSelectedWindow,
        selectedWindowSteps,
        nowMs,
        earliestSelectedStepMs,
        latestSelectedStepMs
      )
    : (() => {
        const planned = planUsageTrend(
          effectiveSelectedWindow,
          nowMs,
          earliestSelectedStepMs,
          latestSelectedStepMs
        );
        return {
          trend: planned,
          trendStartMs: planned.start,
          trendEndMs: planned.end,
          trendSeries: [],
        };
      })();

  const finalizedSelectedSession = finalizeUsageBucket(selectedSessionBucket);
  const finalizedSelectedAccount = finalizeUsageBucket(selectedAccountBucket);
  const sourcesBreakdown = cf.sources
    ? Array.from(perSourceStats.values())
        .filter((s) => s.totalTokens > 0 || s.calls > 0)
        .map(({ perModelStats: sourceModelMap, ...s }) => ({
          ...s,
          costUsd: +s.costUsd.toFixed(2),
          models: finalizeModelBreakdownMap(sourceModelMap),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)
    : [];
  const modelBreakdown = cf.modelBreakdown ? finalizeModelBreakdownMap(perModelStats) : [];
  const topConversations = cf.topConversations ? finalizeTopConversationsMap(perConvStats) : [];
  const topWorkspaces = cf.topWorkspaces ? finalizeTopWorkspacesMap(perWorkspaceStats) : [];
  const { modelCongestion } = cf.congestion
    ? finalizeModelCongestion(congestionAcc)
    : { modelCongestion: [] };

  const sliceResult = {
    usageRevision: sameSnapshot ? snapshot.revision : usageSnapshotRevisionSeq,
    selectedWindow: effectiveSelectedWindow,
    trendStartMs,
    trendEndMs,
    finalizedSelectedSession,
    finalizedSelectedAccount,
    trendSeries,
    sourcesBreakdown,
    modelBreakdown,
    topConversations,
    topWorkspaces,
    modelCongestion,
  };

  if (sameSnapshot) {
    snapshot.selectedRanges ??= new Map();
    snapshot.selectedRanges.delete(selectedRangeCacheKey);
    snapshot.selectedRanges.set(selectedRangeCacheKey, {
      familySig,
      checkWindows: currentCheckWindows,
      windowBounds: selectedWindowBounds,
      selectedWindow,
      effectiveSelectedWindow,
      earliestActiveCyclePoolStartMs,
      trend,
      result: sliceResult,
      earliest: earliestSelectedStepMs,
      latest: latestSelectedStepMs,
    });
    if (snapshot.selectedRanges.size > 16) {
      snapshot.selectedRanges.delete(snapshot.selectedRanges.keys().next().value);
    }
  }

  return sliceResult;

  function accumulateSelectedWindowEntries() {
    for (const entry of allEntriesToAggregate) {
      const steps = entry.steps || [];
      if (steps.length === 0) continue;
      if (canPruneByTime) {
        const bounds = getStepsTimeBounds(steps);
        if (bounds.maxMs <= 0 || bounds.maxMs < minCutoffMs || bounds.minMs > maxCutoffMs) {
          if (bounds.maxMs > 0) {
            const safeMaxQ = bounds.maxMs > nowMs ? bounds.maxMs : Math.min(nowMs, bounds.maxMs + maxSettlementSlackMs);
            recordStepWindowBoundaries(selectedWindowBounds, bounds.maxMs, safeMaxQ, 0);
            if (bounds.minMs > 0 && bounds.minMs !== bounds.maxMs) {
              recordStepWindowBoundaries(selectedWindowBounds, bounds.minMs, bounds.minMs, 0);
            }
          }
          continue;
        }
      }
      const { cascadeId, isCurrentConv } = entry;
      const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
      const srcKey = entry.appSource || 'standalone';
      const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
      const workspace = normalizeWorkspaceBucket(entry.workspaceUri);

      for (let sIdx = 0; sIdx < steps.length; sIdx++) {
        const st = steps[sIdx];
        if (!st || typeof st !== 'object') continue;
        if (st.isFailedAttemptStep) {
          if (cf.congestion) {
            accumulateFailedAttemptIntoCongestionIfInWindow({
              congestionAcc,
              windowBounds: selectedWindowBounds,
              st,
              entryOwner,
              selectedWindow,
              weekStartMs,
              cycleStartFallbackMs: selectedWindow.startMs,
              effectiveCyclePool,
              isCustomWeeklyMode,
              normalizedQuotaAccount,
              nowMs,
              resolveStepModel,
              poolCycleBuckets,
              poolByModel,
              hasDedicatedCarbonPool,
              hasDedicatedArgonPool,
              entryBillingCtx: modelInputs
                ? {
                    dynamicModelMap: modelInputs.dynamicModelMap || null,
                    runtimeBillingMode: modelInputs.runtimeBillingMode || '',
                    cliBillingMode: modelInputs.cliBillingMode || '',
                    hasOfficialSubscriptionBuckets:
                      modelInputs.hasOfficialSubscriptionBuckets !== false,
                    entryAppSource: srcKey,
                  }
                : { entryAppSource: srcKey },
            });
          }
          continue;
        }
        const nextSt = steps[sIdx + 1] || null;
        const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
        const qMs = resolveStepQuotaBillingMs(st, nextSt, nowMs);
        recordStepWindowBoundaries(
          selectedWindowBounds,
          tMs,
          qMs,
          resolveClampedQuotaRawEndMs(st, nextSt, nowMs, tMs, qMs)
        );
        const isQuotaWin =
          selectedWindow.key === 'cycle' ||
          selectedWindow.key === '5h' ||
          selectedWindow.key === 'week';
        const effStepMs = isQuotaWin && !(selectedWindow.key === 'cycle' && isCustomWeeklyMode) ? qMs : tMs;
        if (canPruneByTime && (effStepMs <= 0 || effStepMs < minCutoffMs || effStepMs > maxCutoffMs)) {
          continue;
        }
        if (
          (selectedWindow.key === '5h' || selectedWindow.key === 'week') &&
          effStepMs < selectedWindow.startMs
        ) {
          continue;
        }

        let poolBucketEntry = null;
        let mInfo = null;
        if (selectedWindow.key === 'cycle') {
          const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
          const includeInQuotaPools =
            normalizedQuotaAccount === null
              ? false
              : normalizedQuotaAccount === '' || stepOwner === ''
                ? true
                : stepOwner === normalizedQuotaAccount;
          mInfo = resolveStepModel(st);
          const stepPool = resolveStepPoolAssignment(
            st,
            mInfo,
            poolCycleBuckets,
            poolByModel,
            hasDedicatedCarbonPool,
            hasDedicatedArgonPool,
            modelInputs
              ? {
                  dynamicModelMap: modelInputs.dynamicModelMap || null,
                  runtimeBillingMode: modelInputs.runtimeBillingMode || '',
                  cliBillingMode: modelInputs.cliBillingMode || '',
                  hasOfficialSubscriptionBuckets:
                    modelInputs.hasOfficialSubscriptionBuckets !== false,
                  entryAppSource: srcKey,
                }
              : { entryAppSource: srcKey }
          );
          poolBucketEntry = stepPool.bucket;
          if (effectiveCyclePool !== 'all' && stepPool.poolKey !== effectiveCyclePool) {
            continue;
          }
          let inCurrentCycle = false;
          if (isCustomWeeklyMode) {
            inCurrentCycle = tMs >= weekStartMs;
          } else if (poolCycleBuckets.size > 0) {
            if (!includeInQuotaPools) continue;
            const effCycleStartMs = poolBucketEntry
              ? poolBucketEntry.startWkMs
              : selectedWindow.startMs;
            inCurrentCycle = qMs >= effCycleStartMs;
          } else {
            inCurrentCycle = includeInQuotaPools && qMs >= selectedWindow.startMs;
          }
          if (!inCurrentCycle) continue;
          if (
            !isCustomWeeklyMode &&
            poolBucketEntry &&
            poolBucketEntry.startWkMs < earliestActiveCyclePoolStartMs
          ) {
            earliestActiveCyclePoolStartMs = poolBucketEntry.startWkMs;
          }
        }

        mInfo ??= resolveStepModel(st);
        const stepUsage = computeStepUsage(st, mInfo.pricing);
        const {
          inTok,
          cacheTok,
          outTok,
          thinkTok,
          respTok,
          stepTotalTokens,
          stepCost,
          resolvedCost,
          unpriced,
        } = stepUsage;

        accumulateStepIntoBucket(selectedAccountBucket, stepUsage, cascadeId);
        if (isCurrentConv) {
          accumulateStepIntoBucket(selectedSessionBucket, stepUsage, cascadeId);
        }

        if (tMs > 0) {
          if (tMs < earliestSelectedStepMs) earliestSelectedStepMs = tMs;
          if (tMs > latestSelectedStepMs && tMs <= MAX_TREND_TIMESTAMP_MS) latestSelectedStepMs = tMs;
          if (cf.trend) {
            selectedWindowSteps.push({
              tMs,
              tokens: stepTotalTokens,
              inputTokens: inTok,
              cacheReadTokens: cacheTok,
              outputTokens: outTok,
              thinkingTokens: thinkTok,
              responseTokens: respTok,
              costUsd: resolvedCost,
              unpricedCalls: unpriced,
              mInfo,
              modelKey: st.modelKey || '',
              responseModel: st.responseModel || '',
            });
          }
        }

        if (cf.sources) {
          if (!perSourceStats.has(srcKey)) {
            perSourceStats.set(srcKey, {
              name: srcName,
              calls: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              responseTokens: 0,
              thinkingTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              perModelStats: new Map(),
            });
          }
          const sAgg = perSourceStats.get(srcKey);
          sAgg.calls += 1;
          sAgg.inputTokens += inTok;
          sAgg.cacheReadTokens += cacheTok;
          sAgg.responseTokens += respTok;
          sAgg.thinkingTokens += thinkTok;
          sAgg.totalTokens += stepTotalTokens;
          sAgg.costUsd += resolvedCost;
          sAgg.unpricedCalls = (sAgg.unpricedCalls || 0) + unpriced;
          accumulateStepIntoModelMap(sAgg.perModelStats, st, mInfo, stepCost);
        }

        if (cf.modelBreakdown) {
          accumulateStepIntoModelMap(perModelStats, st, mInfo, stepCost);
        }
        if (cf.congestion) {
          accumulateStepIntoCongestion(congestionAcc, st, mInfo, tMs);
        }
        if (cf.topConversations) {
          accumulateStepIntoConversationMap(
            perConvStats,
            entry,
            srcKey,
            srcName,
            stepUsage,
            tMs,
            st,
            mInfo,
            stepCost
          );
        }
        if (cf.topWorkspaces) {
          accumulateStepIntoWorkspaceMap(
            perWorkspaceStats,
            entry,
            workspace,
            stepUsage,
            tMs,
            st,
            mInfo,
            stepCost
          );
        }
      }
    }
  }
}

/**
 * 轻量级单会话家族用量汇总（专为 `scope=conversation` 瞬切服务）：
 * 仅遍历当前选中根会话及其子代理步骤，不触碰其余历史会话与全局账户聚合缓存。
 */
export function aggregateSessionUsageForFamily({
  filterOpts = {},
  cycleAnchors = {},
  isCustomWeeklyMode = false,
  currentAccountName = '',
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  quotaPoolsMap = null,
  modelInputs = null,
  endpoint = null,
}) {
  const isRemote = isTrueRemoteEndpoint(endpoint);
  const cacheStore = getEndpointCacheStore(endpoint);
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()).filter(Boolean));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs,
    cycleAnchors,
    isCustomWeeklyMode
  );
  const presetKeys = ['all', 'cycle', '5h', 'today', '24h', 'week', '7d', '14d', '30d'];
  const presetWindows = {};
  for (const k of presetKeys) {
    presetWindows[k] = resolveTimeWindow(k, 0, 0, nowMs, cycleAnchors, isCustomWeeklyMode);
  }
  const poolCycleBuckets = buildQuotaPoolCycleMap(quotaPoolsMap, nowMs);
  const effectiveCyclePool =
    selectedWindow.key === 'cycle'
      ? normalizeCyclePoolFilter(filterOpts.pool, poolCycleBuckets)
      : 'all';
  const normalizedQuotaAccount =
    currentAccountName === null ? null : normalizeUsageOwnerAccount(currentAccountName);

  const familyEntries = [];
  if (typeof cacheStore.getCachedTrajectoryEntryByLower === 'function') {
    for (const fidLower of familySet) {
      const hit = cacheStore.getCachedTrajectoryEntryByLower(fidLower);
      const entry = hit?.entry;
      if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
      familyEntries.push({
        cascadeId: hit.id,
        appSource: isRemote ? 'ssh' : entry.appSource || 'standalone',
        accountName: entry.accountName || '',
        steps: entry.steps,
        isCurrentConv: true,
      });
    }
  } else {
    for (const [cid, entry] of cacheStore.listCachedTrajectoryEntries()) {
      if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
      const cidLower = String(cid || '').toLowerCase();
      if (!familySet.has(cidLower)) continue;
      familyEntries.push({
        cascadeId: cid,
        appSource: isRemote ? 'ssh' : entry.appSource || 'standalone',
        accountName: entry.accountName || '',
        steps: entry.steps,
        isCurrentConv: true,
      });
    }
  }

  return computeFamilySessionBuckets({
    entries: familyEntries,
    familySet,
    presetKeys,
    presetWindows,
    selectedWindow,
    effectiveCyclePool,
    isCustomWeeklyMode,
    poolCycleBuckets,
    normalizedQuotaAccount,
    nowMs,
    resolveStepModel,
    modelInputs,
  });
}

/**
 * 批量预聚合全部 7 个用量页预设区间及各配额池独立周期（复用同一次条目收集和时间剪枝），供前端进入「用量统计」时静默预取实现 0ms 瞬切。
 */
export function aggregateConsumptionPresetBundle(params) {
  const cf = params?.modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  if (!cf.any) {
    return { usageRevision: usageSnapshotRevisionSeq, ranges: {} };
  }
  const { activeCascadeId = null, activeFamilyCascadeIds = null, endpoint = null } = params || {};
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const precollectedEntries = collectUsageEntriesToAggregate(familySet, endpoint);
  const bundleNowMs = Number(params?.nowMs) > 0 ? Number(params.nowMs) : Date.now();
  const ranges = {};
  let usageRevision = usageSnapshotRevisionSeq;

  const packSlice = (agg) => ({
    selectedRange: {
      key: agg.selectedWindow.key,
      ...(agg.selectedWindow.pool ? { pool: agg.selectedWindow.pool } : {}),
      ...(agg.selectedWindow.poolLabel ? { poolLabel: agg.selectedWindow.poolLabel } : {}),
      ...(agg.selectedWindow.isFallbackWeek ? { isFallbackWeek: true } : {}),
      label: agg.selectedWindow.label,
      startMs: agg.trendStartMs,
      endMs: agg.trendEndMs,
    },
    session: agg.finalizedSelectedSession,
    account: agg.finalizedSelectedAccount,
    trendSeries: agg.trendSeries,
    sourcesBreakdown: agg.sourcesBreakdown,
    modelBreakdown: agg.modelBreakdown,
    topConversations: agg.topConversations || [],
    topWorkspaces: agg.topWorkspaces || [],
    modelCongestion: agg.modelCongestion || [],
  });

  const targetPresetKeys = Array.isArray(cf.presetRanges)
    ? CONSUMPTION_PRESET_RANGE_KEYS.filter((k) => cf.presetRanges.includes(k))
    : CONSUMPTION_PRESET_RANGE_KEYS;

  for (const rangeKey of targetPresetKeys) {
    const agg = aggregateSelectedWindowUsage({
      ...params,
      nowMs: bundleNowMs,
      filterOpts: { range: rangeKey },
      precollectedEntries,
    });
    usageRevision = agg.usageRevision;
    ranges[rangeKey] = packSlice(agg);
  }

  if (targetPresetKeys.includes('cycle') && params?.quotaPoolsMap instanceof Map) {
    for (const poolKey of params.quotaPoolsMap.keys()) {
      if (!poolKey || poolKey === 'all') continue;
      const agg = aggregateSelectedWindowUsage({
        ...params,
        nowMs: bundleNowMs,
        filterOpts: { range: 'cycle', pool: poolKey },
        precollectedEntries,
      });
      usageRevision = agg.usageRevision;
      ranges[`cycle:${poolKey}`] = packSlice(agg);
    }
  }

  return { usageRevision, ranges };
}

export function createTrendPreBucketAccumulator(mode = 'daily') {
  return { mode, buckets: new Map(), rawSteps: mode === 'raw' ? [] : null, cachedKey: 0, cachedStart: 0, cachedEnd: 0 };
}

export function recordTrendPreBucketStep(acc, item) {
  if (!acc || !item) return;
  if (acc.mode === 'raw') { acc.rawSteps.push(item); return; }
  const tMs = item.tMs;
  let slotKey = acc.cachedKey;
  if (!(tMs >= acc.cachedStart && tMs < acc.cachedEnd)) {
    const d = new Date(tMs);
    if (acc.mode === 'daily') {
      d.setHours(0, 0, 0, 0); slotKey = d.getTime();
      d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0);
      acc.cachedEnd = d.getTime();
    } else {
      slotKey = tMs - (d.getMinutes() * 60 + d.getSeconds()) * 1000 - d.getMilliseconds();
      acc.cachedEnd = slotKey + 3600 * 1000;
    }
    acc.cachedKey = slotKey; acc.cachedStart = slotKey;
  }
  let b = acc.buckets.get(slotKey);
  if (!b) {
    b = { slotKey, tokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, costUsd: 0, unpricedCalls: 0, calls: 0, perModelStats: null };
    acc.buckets.set(slotKey, b);
  }
  accumulateTrendBucketItem(b, item);
}

export function buildUsageTrendSeriesFromPreBuckets(selectedWindow, effectiveSelectedWindow, preBucketAcc, hotSteps, nowMs, earliestSelectedStepMs, latestSelectedStepMs) {
  if (preBucketAcc?.mode === 'raw') {
    const combined = hotSteps?.length ? preBucketAcc.rawSteps.concat(hotSteps) : preBucketAcc.rawSteps;
    return buildUsageTrendSeries(selectedWindow, effectiveSelectedWindow, combined, nowMs, earliestSelectedStepMs, latestSelectedStepMs);
  }
  const built = buildUsageTrendSeries(selectedWindow, effectiveSelectedWindow, [], nowMs, earliestSelectedStepMs, latestSelectedStepMs);
  const { trend, trendSeries } = built;
  if (preBucketAcc?.mode === 'daily' && trend.hourly) return null;
  if (preBucketAcc?.mode === 'hourly' && trend.hourly && (trend.stepMs < 3600 * 1000 || trend.stepMs % (3600 * 1000) !== 0)) return null;
  if (trendSeries.length === 0) return built;
  let hintIdx = 0;
  if (preBucketAcc?.buckets) {
    for (const pb of preBucketAcc.buckets.values()) {
      hintIdx = findTrendBucketIndex(trendSeries, pb.slotKey, hintIdx);
      const t = trendSeries[hintIdx];
      accumulateTrendBucketItem(t, pb, pb.calls);
      if (pb.perModelStats?.size) {
        t.perModelStats ??= new Map();
        for (const [k, src] of pb.perModelStats.entries()) {
          const dst = t.perModelStats.get(k);
          if (!dst) {
            t.perModelStats.set(k, { ...src, shortNameCounts: new Map(src.shortNameCounts), upstreamModelCounts: new Map(src.upstreamModelCounts), modelKeyCounts: new Map(src.modelKeyCounts) });
          } else {
            mergeCountMapInto(dst.shortNameCounts, src.shortNameCounts);
            mergeCountMapInto(dst.upstreamModelCounts, src.upstreamModelCounts);
            mergeCountMapInto(dst.modelKeyCounts, src.modelKeyCounts);
            dst.label = preferCanonicalModelGroupLabel(dst.label, src.label);
            if (!dst.fallbackModelId && src.fallbackModelId) dst.fallbackModelId = src.fallbackModelId;
            Object.assign(dst, sumUsageCounters(dst, src));
            dst.outputTokens += src.outputTokens;
          }
        }
      }
    }
  }
  if (Array.isArray(hotSteps)) {
    for (let i = 0; i < hotSteps.length; i++) {
      hintIdx = findTrendBucketIndex(trendSeries, hotSteps[i].tMs, hintIdx);
      accumulateTrendBucketItem(trendSeries[hintIdx], hotSteps[i]);
    }
  }
  finalizeUsageTrendSeries(trendSeries);
  return built;
}

export const USAGE_FROZEN_LOOKAHEAD_MS = 5 * 60 * 1000;
const frozenStepDigestCache = new WeakMap();
const frozenFloatF64 = new Float64Array(1);
const frozenFloatU32 = new Uint32Array(frozenFloatF64.buffer);
const EMPTY_FROZEN_STEP_DIGEST = [0x9e3779b9, 0x7f4a7c15];

function mixD2(s, v) {
  const x = v | 0;
  s[0] = Math.imul((s[0] ^ x) >>> 0, 0x85ebca6b) >>> 0;
  s[1] = Math.imul(((s[1] + x) ^ (s[0] >>> 13)) >>> 0, 0xc2b2ae35) >>> 0;
}

function mixD2Val(s, val, depth = 0) {
  if (val === null || val === undefined) { mixD2(s, 0); return; }
  const t = typeof val;
  if (t === 'number') {
    if (!Number.isFinite(val)) { mixD2(s, Number.isNaN(val) ? 1 : val > 0 ? 2 : 3); return; }
    frozenFloatF64[0] = val === 0 ? 0 : val;
    mixD2(s, 4); mixD2(s, frozenFloatU32[0]); mixD2(s, frozenFloatU32[1]);
    return;
  }
  if (t === 'string') {
    mixD2(s, 5); mixD2(s, val.length);
    for (let i = 0; i < val.length; i++) mixD2(s, val.charCodeAt(i));
    return;
  }
  if (t === 'boolean') { mixD2(s, val ? 6 : 7); return; }
  if (t !== 'object' || depth > 6) { mixD2(s, 8); return; }
  if (Array.isArray(val)) {
    mixD2(s, 9); mixD2(s, val.length);
    for (let i = 0; i < val.length; i++) mixD2Val(s, val[i], depth + 1);
    return;
  }
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  mixD2(s, 10); mixD2(s, keys.length);
  for (let i = 0; i < keys.length; i++) { mixD2Val(s, keys[i], depth + 1); mixD2Val(s, val[keys[i]], depth + 1); }
}

export function computeStepAccountingDigest(st) {
  if (!st || typeof st !== 'object') return EMPTY_FROZEN_STEP_DIGEST;
  const cached = frozenStepDigestCache.get(st);
  if (cached) return cached;
  const s = [0x243f6a88, 0x85a308d3];
  const mNum = (v) => mixD2Val(s, v === null || v === undefined ? null : Number(v));
  const mStr = (v) => mixD2Val(s, v ? String(v) : '');
  const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  const outTok = Number(st.outputTokens || 0);
  const thinkTok = Number(st.thinkingTokens || 0);
  const respTok = st.responseTokens !== undefined && st.responseTokens !== null ? Number(st.responseTokens) : Math.max(0, outTok - thinkTok);
  mixD2Val(s, tMs);
  if (!(tMs > 0)) mStr(st.createdAt);
  mixD2Val(s, Number(st.inputTokens || 0)); mixD2Val(s, Number(st.cacheReadTokens || 0));
  mixD2Val(s, outTok); mixD2Val(s, thinkTok); mixD2Val(s, respTok);
  mStr(st.modelKey); mStr(st.responseModel); mStr(st.apiProvider); mStr(st.modelDisplayName); mStr(st.modelSource);
  mNum(st.modelIdentityVersion); mStr(st.billingChannel); mStr(st.accountName);
  mNum(st.totalDurationSec); mNum(st.totalTokPerSec); mNum(st.nativeTtftSec); mStr(st.speedReason); mNum(st.measurementVersion);
  mixD2(s, (st.isCompactionStep ? 1 : 0) | (st.isImageGenStep ? 2 : 0) | (st.isFailedAttemptStep ? 4 : 0) | (st.isComplete ? 8 : 0) | (st.speedSampleEligible ? 16 : 0));
  mixD2Val(s, st.anomaly || null);
  s[0] = Math.imul((s[0] ^ (s[1] >>> 15)) >>> 0, 0x85ebca6b) >>> 0;
  s[1] = Math.imul((s[1] ^ (s[0] >>> 13)) >>> 0, 0xc2b2ae35) >>> 0;
  frozenStepDigestCache.set(st, s);
  return s;
}

export function computeFrozenRangesDigest(steps, frozenRanges) {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  for (let r = 0; r < frozenRanges.length; r += 2) {
    const end = frozenRanges[r + 1];
    for (let idx = frozenRanges[r]; idx < end; idx++) {
      const st = steps[idx];
      const d = (st && frozenStepDigestCache.get(st)) || computeStepAccountingDigest(st);
      h0 = Math.imul(((h0 ^ idx) ^ d[0]) >>> 0, 0x85ebca6b) >>> 0;
      h1 = Math.imul(((h1 + d[1]) ^ (h0 >>> 13)) >>> 0, 0xc2b2ae35) >>> 0;
    }
  }
  h0 = Math.imul((h0 ^ (h1 >>> 15)) >>> 0, 0x85ebca6b) >>> 0;
  h1 = Math.imul((h1 ^ (h0 >>> 13)) >>> 0, 0xc2b2ae35) >>> 0;
  return [h0, h1];
}

export function buildPartialFrozenRecord(entry, safeFlags) {
  const steps = entry.steps || [];
  const frozenRanges = [];
  const hotRanges = [];
  for (let i = 0; i < safeFlags.length; ) {
    const isSafe = safeFlags[i];
    const start = i;
    while (i < safeFlags.length && safeFlags[i] === isSafe) i += 1;
    (isSafe ? frozenRanges : hotRanges).push(start, i);
  }
  const [d0, d1] = computeFrozenRangesDigest(steps, frozenRanges);
  const rev = Number(entry.accountingRev || 0);
  const ref = rev > 0 ? null : new WeakRef(steps);
  return {
    accountingRev: rev, cascadeId: entry.cascadeId, rawCascadeId: entry.rawCascadeId || entry.cascadeId,
    appSource: entry.appSource, accountName: entry.accountName, workspaceUri: entry.workspaceUri, title: entry.title,
    stepsRef: ref, origLen: steps.length, lastVerifiedRef: ref, lastVerifiedRev: rev, lastVerifiedLen: steps.length,
    frozenRanges, hotRanges, d0, d1,
  };
}

export function matchPartialFrozenRecord(pSnap, entry) {
  const steps = entry.steps || [];
  if (!sameUsageEntryMeta(pSnap, entry, true) || steps.length < pSnap.origLen) return null;
  const rev = Number(entry.accountingRev || 0);
  const sameKnown =
    (steps.length === pSnap.origLen && ((rev > 0 && rev === pSnap.accountingRev) || (pSnap.stepsRef !== null && steps === pSnap.stepsRef.deref()))) ||
    (steps.length === pSnap.lastVerifiedLen && ((rev > 0 && rev === pSnap.lastVerifiedRev) || (pSnap.lastVerifiedRef !== null && steps === pSnap.lastVerifiedRef.deref())));
  if (!sameKnown) {
    const [d0, d1] = computeFrozenRangesDigest(steps, pSnap.frozenRanges);
    if (d0 !== pSnap.d0 || d1 !== pSnap.d1) return null;
    pSnap.lastVerifiedRef = rev > 0 ? null : new WeakRef(steps);
    pSnap.lastVerifiedRev = rev;
    pSnap.lastVerifiedLen = steps.length;
  }
  if (steps.length === pSnap.origLen) return pSnap.hotRanges;
  const baseHot = pSnap.hotRanges;
  if (baseHot.length >= 2 && baseHot[baseHot.length - 1] === pSnap.origLen) {
    const next = baseHot.slice(); next[next.length - 1] = steps.length; return next;
  }
  return baseHot.concat(pSnap.origLen, steps.length);
}

export function resolveFrozenTrendMode(selectedWindow, presetWindows, poolCycleBuckets, isCustomWeeklyMode, frozenEntries, nowMs) {
  const key = selectedWindow.key;
  if (key === '7d' || key === '14d' || key === '30d') return 'daily';
  if (key === '24h') return 'hourly';
  if (key === 'custom' || key === 'week') {
    const span = key === 'custom' ? selectedWindow.endMs - selectedWindow.startMs : nowMs - presetWindows.week.startMs;
    return span > 72 * 3600 * 1000 ? 'daily' : span >= 2 * 3600 * 1000 ? 'hourly' : 'raw';
  }
  if (key === 'all') {
    let minMs = Infinity;
    for (let i = 0; i < frozenEntries.length; i++) {
      const b = getStepsTimeBounds(frozenEntries[i]?.entry ? frozenEntries[i].entry.steps : frozenEntries[i]?.steps);
      if (b.minMs > 0 && b.minMs < minMs) minMs = b.minMs;
    }
    return minMs < Infinity && nowMs - minMs > 72 * 3600 * 1000 ? 'daily' : 'hourly';
  }
  if (key === 'cycle') {
    const cutoff = nowMs - 72 * 3600 * 1000;
    return selectedWindow.startMs < cutoff && (isCustomWeeklyMode || poolCycleBuckets.size === 0 || Array.from(poolCycleBuckets.values()).every((p) => p.startWkMs < cutoff)) ? 'daily' : 'raw';
  }
  return (key === '5h' || key === 'today') && nowMs - presetWindows[key].startMs >= 2 * 3600 * 1000 ? 'hourly' : 'raw';
}
