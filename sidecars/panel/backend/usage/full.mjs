/**
 * @fileoverview 多时间窗口解析、用量桶累加、趋势序列、月度序列与分模型/分来源聚合引擎。
 *
 * 负责将内存缓存 (`trajectoryCache`) 与外部深层统计缓存 (`loadExternalDeepStatsCache`)
 * 中的所有步骤按预设窗口（`all`, `cycle`, `5h`, `today`, `24h`, `week`, `7d`, `14d`, `30d`）与当前选定窗口
 * 进行去重遍历聚合，输出前端消费分析与模型明细所需的完整统计结构。
 */

import { ALL_CONSUMPTION_COMPUTE_FLAGS } from '../../shared/settings-normalization.mjs';
import { getCanonicalModelGroupKey } from '../pricing/model-pricing.mjs';
import {
  MAX_TREND_TIMESTAMP_MS,
  accumulateStepIntoBucket,
  accumulateStepIntoModelMap,
  buildQuotaPoolCycleMap,
  buildUsageTrendSeries,
  computeFamilySessionBuckets,
  computeStepUsage,
  createUsageBucket,
  finalizeModelBreakdownMap,
  finalizeUsageBucket,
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
  MAX_USAGE_SNAPSHOT_ENDPOINTS,
  USAGE_SOURCE_LABELS,
  accumulateFailedAttemptIntoCongestionIfInWindow,
  accumulateStepIntoCongestion,
  accumulateStepIntoConversationMap,
  accumulateStepIntoWorkspaceMap,
  buildFamilySig,
  cloneCongestionAccumulator,
  collectUsageEntriesToAggregate,
  collectUsageMergedKeys,
  createModelCongestionAccumulator,
  createWindowBoundaryTracker,
  extractTopConversationIds,
  finalizeMergedTopConversations,
  finalizeMergedTopWorkspaces,
  finalizeMergedUsageBucket,
  finalizeModelCongestion,
  formatMergedUsageCycleSummary,
  getStepsTimeBounds,
  lastFrozenUsageBaselinesByEndpoint,
  lastUsageSnapshotsByEndpoint,
  mergeCountMapInto,
  mergeModelStatsMaps,
  mergeUsageBucketInto,
  mergeUsageSourceStats,
  mergeWindowBoundaryTrackers,
  nextUsageSnapshotRevision,
  normalizeWorkspaceBucket,
  recordStepWindowBoundaries,
  resolveClampedQuotaRawEndMs,
  sameUsageEntries,
  sameUsageEntry,
  sameUsageModelEnv,
  sameUsageWindows,
  sameWindowBounds,
  snapshotUsageEntries,
  snapshotUsageEntry,
  sortedQuotaBillingTimestamps,
  sortedUsageTimestamps,
  sumUsageCounters,
  usageSnapshotRevisionSeq,
} from './snapshots.mjs';
import {
  USAGE_FROZEN_LOOKAHEAD_MS,
  buildPartialFrozenRecord,
  buildUsageTrendSeriesFromPreBuckets,
  createTrendPreBucketAccumulator,
  matchPartialFrozenRecord,
  recordTrendPreBucketStep,
  resolveFrozenTrendMode,
} from './selected.mjs';

const RECENT_10M_WINDOW_MS = 10 * 60 * 1000;
const SUBAGENT_CONCURRENCY_WINDOW_MS = 3 * 60 * 1000;
const USAGE_FROZEN_MIN_ENTRIES = 16;
const USAGE_FROZEN_MAX_HOT_ENTRIES = 128;
const USAGE_FROZEN_HOT_RECENCY_MS = 25 * 60 * 1000;
const USAGE_FROZEN_SETTLE_SLACK_MS = 10 * 60 * 1000;
const USAGE_FROZEN_PARTIAL_MIN_STEPS = 64;
const USAGE_FROZEN_PARTIAL_MIN_FROZEN = 32;
const USAGE_FROZEN_MAX_RANGES_PER_ENDPOINT = 4;
const FULL_USAGE_PRESET_KEYS = ['all', 'cycle', '5h', 'today', '24h', 'week', '7d', '14d', '30d'];

function createMonthlySeriesBuckets() {
  return Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1, label: `${idx + 1}月`, calls: 0, inputTokens: 0, cacheReadTokens: 0,
    responseTokens: 0, thinkingTokens: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0, perModelStats: new Map(),
  }));
}

function createFullUsageAccumulatorState(selectedWindow, isScopedCyclePool, quotaPoolsMap, nowMs, windows, cf, congestionAcc = null) {
  const accountBuckets = {};
  const sessionBuckets = {};
  for (const k of FULL_USAGE_PRESET_KEYS) {
    accountBuckets[k] = createUsageBucket();
    sessionBuckets[k] = createUsageBucket();
  }
  return {
    accountBuckets, sessionBuckets,
    poolCycleBuckets: buildQuotaPoolCycleMap(quotaPoolsMap, nowMs),
    externalChannelBuckets: new Map(),
    quotaWeekBucket: createUsageBucket(),
    selectedAccountBucket: !isScopedCyclePool && accountBuckets[selectedWindow.key] ? accountBuckets[selectedWindow.key] : createUsageBucket(),
    selectedSessionBucket: !isScopedCyclePool && sessionBuckets[selectedWindow.key] ? sessionBuckets[selectedWindow.key] : createUsageBucket(),
    perModelStats: cf.modelBreakdown ? new Map() : null,
    perConvStats: cf.topConversations ? new Map() : null,
    perWorkspaceStats: cf.topWorkspaces ? new Map() : null,
    perSourceStats: cf.sources ? new Map() : null,
    congestionAcc: cf.congestion ? (congestionAcc || createModelCongestionAccumulator()) : null,
    monthlySeries: cf.monthly ? createMonthlySeriesBuckets() : null,
    windowBounds: createWindowBoundaryTracker(windows, nowMs),
    clampedLastActivityByPool: null,
    earliestSelectedStepMs: Infinity,
    latestSelectedStepMs: 0,
    earliestActiveCyclePoolStartMs: Infinity,
  };
}

function patchCachedPoolLastActivity(poolCycleStats, clampedByPool, nowMs) {
  if (!(clampedByPool instanceof Map) || clampedByPool.size === 0 || !(poolCycleStats instanceof Map)) {
    return poolCycleStats;
  }
  let patched = null;
  for (const [poolKey, maxRawEndMs] of clampedByPool.entries()) {
    const stat = poolCycleStats.get(poolKey);
    if (!stat?.recent10m) continue;
    const nextLastMs = Math.max(stat.recent10m.lastActivityMs || 0, Math.min(nowMs, maxRawEndMs));
    if (nextLastMs !== stat.recent10m.lastActivityMs) {
      patched ??= new Map(poolCycleStats);
      patched.set(poolKey, { ...stat, recent10m: { ...stat.recent10m, lastActivityMs: nextLastMs } });
    }
  }
  return patched || poolCycleStats;
}

function buildEmptyTrendPlan(effectiveSelectedWindow, nowMs, earliest, latest) {
  const planned = planUsageTrend(effectiveSelectedWindow, nowMs, earliest, latest);
  return { trend: planned, trendStartMs: planned.start, trendEndMs: planned.end, trendSeries: [] };
}

function serializeMergedPoolMap(baseMap, hotMap, decimals) {
  let src = !baseMap?.size ? hotMap : !hotMap?.size ? baseMap : null;
  if (!src) {
    src = new Map(baseMap);
    mergeCountMapInto(src, hotMap);
  }
  const out = {};
  if (src) for (const [k, v] of src.entries()) {
    if (k && Number.isFinite(v) && v > 0) out[k] = decimals > 0 ? +v.toFixed(decimals) : Math.round(v);
  }
  return out;
}

export function mergeUsagePoolCycleResults(basePoolMap, hotPoolMap) {
  const poolCycleStats = new Map();
  let calls = 0; let tokens = 0; let costUsd = 0; let unpricedCalls = 0;
  const sourceMap = hotPoolMap || basePoolMap;
  const effectiveBase = hotPoolMap ? basePoolMap : null;
  for (const [poolKey, h] of sourceMap.entries()) {
    const b = effectiveBase ? effectiveBase.get(poolKey) || null : null;
    const fin5h = finalizeMergedUsageBucket(b?.b5h, h?.b5h);
    const finWk = finalizeMergedUsageBucket(b?.bWk, h?.bWk);
    const exactCost5h = (b?.b5h?.costUsd || 0) + (h?.b5h?.costUsd || 0);
    const exactCostWk = (b?.bWk?.costUsd || 0) + (h?.bWk?.costUsd || 0);
    const b10 = b?.recent10mSessions;
    const h10 = h?.recent10mSessions;
    let recent10mCostUsd = 0;
    let activeSessionCount = b10?.size || 0;
    if (b10?.size) for (const s of b10.values()) recent10mCostUsd += s.costUsd;
    if (h10?.size) for (const [sk, sv] of h10.entries()) { recent10mCostUsd += sv.costUsd; if (!b10?.has(sk)) activeSessionCount += 1; }
    poolCycleStats.set(poolKey, {
      cycle5h: formatMergedUsageCycleSummary(fin5h), cycleWeekly: formatMergedUsageCycleSummary(finWk),
      pricedTokens5h: Math.round((b?.pricedTokens5h || 0) + (h?.pricedTokens5h || 0)),
      pricedTokensWeekly: Math.round((b?.pricedTokensWk || 0) + (h?.pricedTokensWk || 0)),
      exactCost5hUsd: +exactCost5h.toFixed(6), exactCostWeeklyUsd: +exactCostWk.toFixed(6),
      modelCosts5h: serializeMergedPoolMap(b?.modelCosts5h, h?.modelCosts5h, 6),
      modelCostsWeekly: serializeMergedPoolMap(b?.modelCostsWk, h?.modelCostsWk, 6),
      modelTokens5h: serializeMergedPoolMap(b?.modelTokens5h, h?.modelTokens5h, 0),
      modelTokensWeekly: serializeMergedPoolMap(b?.modelTokensWk, h?.modelTokensWk, 0),
      recent10m: { lastActivityMs: Math.max(b?.lastActivityMs || 0, h?.lastActivityMs || 0), activeSessionCount, costUsd: +recent10mCostUsd.toFixed(4) },
    });
    calls += finWk.calls; tokens += finWk.totalTokens; costUsd += exactCostWk; unpricedCalls += finWk.unpricedCalls || 0;
  }
  return { poolCycleStats, poolsWeeklySummary: sourceMap.size > 0 ? { calls, tokens, costUsd: +costUsd.toFixed(2), unpricedCalls } : null };
}

function mergeUsageExternalChannels(baseMap, hotMap) {
  const externalChannelStats = new Map();
  for (const chKey of collectUsageMergedKeys(baseMap, hotMap)) {
    const b = baseMap?.get(chKey) || null;
    const h = hotMap?.get(chKey) || null;
    const models = b ? b.models.slice() : [];
    if (h) for (const m of h.models) { if (models.length >= 6) break; if (!models.includes(m)) models.push(m); }
    const sources = b ? b.sources.slice() : [];
    if (h) for (const s of h.sources) { if (sources.length >= 4) break; if (!sources.includes(s)) sources.push(s); }
    externalChannelStats.set(chKey, { channelKey: chKey, total: formatMergedUsageCycleSummary(finalizeMergedUsageBucket(b?.bTotal, h?.bTotal)), models, sources });
  }
  return externalChannelStats;
}

function isWithinFrozenLookahead(currentStart, baseStart) {
  return currentStart === baseStart || (currentStart >= baseStart && currentStart <= baseStart + USAGE_FROZEN_LOOKAHEAD_MS);
}

function canReuseFrozenUsageBase(frozen, ctx) {
  if (!frozen || ctx.nowMs < frozen.baseNowMs || ctx.nowMs > frozen.validUntilMs || !sameUsageModelEnv(ctx, frozen)) return false;
  if (ctx.selectedWindow.key !== frozen.selectedWindowKey || ctx.effectiveCyclePool !== frozen.effectiveCyclePool) return false;
  if (ctx.selectedWindow.key === 'custom' && (ctx.selectedWindow.startMs !== frozen.customStartMs || ctx.selectedWindow.endMs !== frozen.customEndMs)) return false;
  const pw = ctx.presetWindows;
  if (
    pw.today.startMs !== frozen.fixedStarts.today || pw['7d'].startMs !== frozen.fixedStarts.d7 ||
    pw['14d'].startMs !== frozen.fixedStarts.d14 || pw['30d'].startMs !== frozen.fixedStarts.d30 ||
    pw.week.startMs !== frozen.fixedStarts.week || pw.cycle.startMs !== frozen.fixedStarts.cycle ||
    !isWithinFrozenLookahead(pw['24h'].startMs, frozen.slidingStarts.d24) || !isWithinFrozenLookahead(pw['5h'].startMs, frozen.slidingStarts.d5h) ||
    ctx.poolCycleBuckets.size !== frozen.poolAnchors.length
  ) return false;
  let anchorIdx = 0;
  for (const [pKey, cur] of ctx.poolCycleBuckets.entries()) {
    const a = frozen.poolAnchors[anchorIdx++];
    if (!a || a.key !== pKey || cur.startWkMs !== a.startWkMs || Boolean(cur.hasOfficialWk) !== Boolean(a.hasOfficialWk) || !isWithinFrozenLookahead(cur.start5hMs, a.start5hMs)) return false;
  }
  return true;
}

/**
 * 聚合所有预设时间窗口、当前选定窗口、趋势图、年度月序列、来源占比与分模型统计。
 *
 * @param {{
 *   filterOpts?: { range?: string, startMs?: number, endMs?: number },
 *   cycleAnchors?: { fiveHourResetMs?: number, weeklyResetMs?: number },
 *   currentAccountName?: string|null,
 *   activeCascadeId?: string|null,
 *   activeFamilyCascadeIds?: Set<string>|null,
 *   resolveStepModel: StepModelResolver
 *   modelInputs?: { catalogRevision: number, dynamicModelMap: Map }
 * }} params
 */
export function aggregateMultiWindowUsage({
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
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs,
    cycleAnchors,
    isCustomWeeklyMode
  );

  const presetKeys = FULL_USAGE_PRESET_KEYS;
  const presetWindows = {};
  for (const k of presetKeys) {
    presetWindows[k] = resolveTimeWindow(k, 0, 0, nowMs, cycleAnchors, isCustomWeeklyMode);
  }

  const probePoolCycleBuckets = buildQuotaPoolCycleMap(quotaPoolsMap, nowMs);
  const effectiveCyclePool =
    selectedWindow.key === 'cycle'
      ? normalizeCyclePoolFilter(filterOpts.pool, probePoolCycleBuckets)
      : 'all';
  const isScopedCyclePool = selectedWindow.key === 'cycle' && effectiveCyclePool !== 'all';
  const selectedRangeCacheKey = isScopedCyclePool
    ? `cycle:${effectiveCyclePool}`
    : selectedWindow.key;
  const hasDedicatedCarbonPool = probePoolCycleBuckets.has('Carbon');
  const hasDedicatedArgonPool = probePoolCycleBuckets.has('Argon');
  const billingCtxBase = modelInputs
    ? {
        dynamicModelMap: modelInputs.dynamicModelMap || null,
        runtimeBillingMode: modelInputs.runtimeBillingMode || '',
        cliBillingMode: modelInputs.cliBillingMode || '',
        hasOfficialSubscriptionBuckets: modelInputs.hasOfficialSubscriptionBuckets !== false,
      }
    : null;
  const normalizedQuotaAccount =
    currentAccountName === null ? null : normalizeUsageOwnerAccount(currentAccountName);

  const cf = modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  const consumptionFlagsSig = String(cf.sig || '');
  const currentYear = new Date(nowMs).getFullYear();
  const monthBoundsMs = cf.monthly
    ? Array.from({ length: 13 }, (_, idx) => new Date(currentYear, idx, 1).getTime())
    : null;
  const yearStartMs = monthBoundsMs ? monthBoundsMs[0] : 0;
  const nextYearStartMs = monthBoundsMs ? monthBoundsMs[12] : 0;

  const allEntriesToAggregate = collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);

  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';
  const quotaWindows = Array.from(probePoolCycleBuckets, ([key, { start5hMs, startWkMs }]) => [
    { key: `${key}:5h`, label: `${key}:5h`, startMs: start5hMs, endMs: nowMs },
    { key: `${key}:week`, label: `${key}:week`, startMs: startWkMs, endMs: nowMs },
  ]).flat();
  if (probePoolCycleBuckets.size > 0) {
    quotaWindows.push(
      { key: '__pool__:recent10m', label: '__pool__:recent10m', startMs: nowMs - RECENT_10M_WINDOW_MS, endMs: nowMs },
      { key: '__pool__:recentSubagent', label: '__pool__:recentSubagent', startMs: nowMs - SUBAGENT_CONCURRENCY_WINDOW_MS, endMs: nowMs }
    );
  }
  const windows = [selectedWindow, ...Object.values(presetWindows), ...quotaWindows];
  const endpointInstanceId = endpoint?.isRemote ? Number(endpoint.instanceId || 0) : 0;
  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const envCtx = { modelInputs, endpointInstanceId, timeZone, currentYear, isCustomWeeklyMode, normalizedQuotaAccount, consumptionFlagsSig };
  const sameSnapshot = Boolean(snapshot && sameUsageModelEnv(envCtx, snapshot) && sameUsageEntries(snapshot.entries, allEntriesToAggregate));

  function computeCurrentSessionBucketsOnly() {
    const currentEntries = [];
    const currentIds = new Set();
    for (let i = 0; i < allEntriesToAggregate.length; i++) {
      const entry = allEntriesToAggregate[i];
      if (!entry.isCurrentConv) continue;
      currentEntries.push(entry);
      const cidLower = String(entry.cascadeId || '').toLowerCase();
      if (cidLower) currentIds.add(cidLower);
    }
    return computeFamilySessionBuckets({
      entries: currentEntries,
      familySet: currentIds,
      presetKeys,
      presetWindows,
      selectedWindow,
      effectiveCyclePool,
      isCustomWeeklyMode,
      poolCycleBuckets: probePoolCycleBuckets,
      normalizedQuotaAccount,
      nowMs,
      resolveStepModel,
      modelInputs,
    });
  }

  const previous = sameSnapshot ? snapshot.ranges.get(selectedRangeCacheKey) : null;
  if (previous) {
    // 时钟继续前进，只有实际有步骤跨过窗口边界时才重新聚合。
    const probeEffectiveWin =
      selectedWindow.key === 'cycle'
        ? resolveEffectiveSelectedCycleWindow({
            selectedWindow,
            effectiveCyclePool,
            isCustomWeeklyMode,
            cycleAnchors,
            nowMs,
            poolCycleBuckets: probePoolCycleBuckets,
            quotaPoolsMap,
            earliestActiveCyclePoolStartMs: previous.earliestActiveCyclePoolStartMs,
            earliestSelectedStepMs: previous.earliest,
          })
        : selectedWindow;
    const effectivePrevWin =
      selectedWindow.key === 'cycle' && previous.effectiveSelectedWindow
        ? { ...probeEffectiveWin, endMs: nowMs }
        : selectedWindow;
    const trend = planUsageTrend(effectivePrevWin, nowMs, previous.earliest, previous.latest);
    const fastBoundsMatch = sameWindowBounds(previous.windows, windows, previous.windowBounds, nowMs);
    if (
      Boolean(effectivePrevWin.isFallbackWeek) ===
        Boolean(previous.effectiveSelectedWindow?.isFallbackWeek) &&
      trend.hourly === previous.trend.hourly &&
      trend.stepMs === previous.trend.stepMs &&
      trend.first === previous.trend.first &&
      trend.last === previous.trend.last &&
      (fastBoundsMatch !== null
        ? fastBoundsMatch
        : sameUsageWindows(
            previous.windows,
            windows,
            (snapshot.dates ??= sortedUsageTimestamps(allEntriesToAggregate)),
            (snapshot.quotaDates ??= sortedQuotaBillingTimestamps(allEntriesToAggregate, nowMs))
          ))
    ) {
      snapshot.ranges.delete(selectedRangeCacheKey);
      snapshot.ranges.set(selectedRangeCacheKey, previous);
      const patchedPoolStats = patchCachedPoolLastActivity(
        previous.result.poolCycleStats,
        previous.clampedLastActivityByPool,
        nowMs
      );
      const baseHit = {
        ...previous.result, usageRevision: snapshot.revision, selectedWindow: effectivePrevWin,
        trendStartMs: trend.start, trendEndMs: trend.end,
        ...(patchedPoolStats !== previous.result.poolCycleStats ? { poolCycleStats: patchedPoolStats } : {}),
      };
      if (previous.familySig === familySig) return baseHit;
      const { finalizedSelectedSession: nextSelSession, sessionPresets } = computeCurrentSessionBucketsOnly();
      const prevPresets = previous.result.finalizedPresets || {};
      const nextFinalizedPresets = {};
      for (const k of presetKeys) nextFinalizedPresets[k] = { ...(prevPresets[k] || { label: presetWindows[k].label }), session: sessionPresets[k] };
      return { ...baseHit, finalizedSelectedSession: nextSelSession, finalizedPresets: nextFinalizedPresets };
    }
  }

  const extChannelBindings = modelInputs?.externalChannelBindings || null;
  const sharedPoolByModel = new Map();

  function accumulateBatchIntoState(entries, state, { trackSession = true, trendPreBucketAcc = null, rawTrendSteps = null, partialSessionMap = null } = {}) {
    const {
      accountBuckets, sessionBuckets, poolCycleBuckets, externalChannelBuckets,
      quotaWeekBucket, selectedAccountBucket, selectedSessionBucket,
      perModelStats, perConvStats, perWorkspaceStats, perSourceStats,
      congestionAcc, monthlySeries, windowBounds,
    } = state;
    const poolByModel = sharedPoolByModel;

    for (let eIdx = 0; eIdx < entries.length; eIdx++) {
      const rawItem = entries[eIdx];
      const entry = rawItem && rawItem.entry ? rawItem.entry : rawItem;
      const stepRanges = rawItem && rawItem.entry ? rawItem.ranges : null;
      const { cascadeId, isCurrentConv } = entry;
      const rawCascadeId = String(entry.rawCascadeId || cascadeId || '');
      const isSubagentStep = Boolean(rawCascadeId && rawCascadeId !== cascadeId);
      const pSess = partialSessionMap ? partialSessionMap.get(rawCascadeId) || null : null;
      const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
      const srcKey = entry.appSource || 'standalone';
      const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
      const workspace = cf.topWorkspaces ? normalizeWorkspaceBucket(entry.workspaceUri) : null;
      const entryBillingCtx = billingCtxBase
        ? { ...billingCtxBase, entryAppSource: srcKey }
        : { entryAppSource: srcKey };

      const entrySteps = entry.steps || [];
      const rangePairs = stepRanges || [0, entrySteps.length];
      for (let rIdx = 0; rIdx < rangePairs.length; rIdx += 2) {
        const sEnd = rangePairs[rIdx + 1];
        for (let sIdx = rangePairs[rIdx]; sIdx < sEnd; sIdx++) {
          const st = entrySteps[sIdx];
          if (!st || typeof st !== 'object') continue;
          if (st.isFailedAttemptStep) {
            if (cf.congestion) {
              accumulateFailedAttemptIntoCongestionIfInWindow({
                congestionAcc, windowBounds, st, entryOwner, selectedWindow,
                weekStartMs: presetWindows.week.startMs,
                cycleStartFallbackMs: presetWindows.cycle.startMs,
                effectiveCyclePool, isCustomWeeklyMode, normalizedQuotaAccount, nowMs,
                resolveStepModel, poolCycleBuckets, poolByModel,
                hasDedicatedCarbonPool, hasDedicatedArgonPool, entryBillingCtx,
              });
            }
            continue;
          }
          const nextSt = entrySteps[sIdx + 1] || null;
          const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
          const includeInQuotaPools =
            normalizedQuotaAccount === null
              ? false
              : normalizedQuotaAccount === '' || stepOwner === ''
                ? true
                : stepOwner === normalizedQuotaAccount;
          const mInfo = resolveStepModel(st);
          const stepUsage = computeStepUsage(st, mInfo.pricing);
          const { inTok, cacheTok, outTok, thinkTok, respTok, stepTotalTokens, stepCost, resolvedCost, unpriced } = stepUsage;
          const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
          const qMs = resolveStepQuotaBillingMs(st, nextSt, nowMs);
          const clampedRawEndMs = resolveClampedQuotaRawEndMs(st, nextSt, nowMs, tMs, qMs);
          recordStepWindowBoundaries(windowBounds, tMs, qMs, clampedRawEndMs, isSubagentStep);

          if (cf.monthly && tMs >= yearStartMs && tMs < nextYearStartMs) {
            let monthIdx = 11;
            for (let m = 0; m < 12; m++) {
              if (tMs < monthBoundsMs[m + 1]) { monthIdx = m; break; }
            }
            const mBucket = monthlySeries[monthIdx];
            if (mBucket) {
              mBucket.calls += 1;
              mBucket.inputTokens += inTok;
              mBucket.cacheReadTokens += cacheTok;
              mBucket.responseTokens += respTok;
              mBucket.thinkingTokens += thinkTok;
              mBucket.totalTokens += stepTotalTokens;
              mBucket.costUsd += resolvedCost;
              mBucket.unpricedCalls = (mBucket.unpricedCalls || 0) + unpriced;
              accumulateStepIntoModelMap(mBucket.perModelStats, st, mInfo, stepCost);
            }
          }

          const stepPool = resolveStepPoolAssignment(
            st, mInfo, poolCycleBuckets, poolByModel, hasDedicatedCarbonPool, hasDedicatedArgonPool, entryBillingCtx
          );
          const poolBucketEntry =
            stepPool.poolKey && poolCycleBuckets.size > 0
              ? poolCycleBuckets.get(stepPool.poolKey) || null
              : null;

          if (
            stepPool.billingChannel &&
            stepPool.billingChannel !== 'official' &&
            (normalizedQuotaAccount === null || includeInQuotaPools) &&
            qMs > 0 && qMs <= nowMs
          ) {
            const chBind = extChannelBindings ? extChannelBindings[stepPool.billingChannel] : null;
            const chSinceMs = Math.max(0, Number(chBind?.sinceMs || 0));
            const activeSrcs = Array.isArray(chBind?.activeSources) ? chBind.activeSources : [];
            const mismatchedOldSource = Boolean(
              activeSrcs.length > 0 && stepPool.externalSource && !activeSrcs.includes(stepPool.externalSource)
            );
            if (qMs >= chSinceMs && !mismatchedOldSource) {
              let chBucket = externalChannelBuckets.get(stepPool.billingChannel);
              if (!chBucket) {
                chBucket = { bTotal: createUsageBucket(), models: [], sources: [] };
                externalChannelBuckets.set(stepPool.billingChannel, chBucket);
              }
              accumulateStepIntoBucket(chBucket.bTotal, stepUsage, cascadeId);
              const cleanModel = getCanonicalModelGroupKey(mInfo.baseLabel || mInfo.label || '');
              if (cleanModel && !chBucket.models.includes(cleanModel) && chBucket.models.length < 6) chBucket.models.push(cleanModel);
              if (stepPool.externalSource && !chBucket.sources.includes(stepPool.externalSource) && chBucket.sources.length < 4) {
                chBucket.sources.push(stepPool.externalSource);
              }
            }
          }

          if (includeInQuotaPools && poolBucketEntry && qMs > 0 && qMs <= nowMs) {
            if (qMs > poolBucketEntry.lastActivityMs) poolBucketEntry.lastActivityMs = qMs;
            if (clampedRawEndMs > 0 && stepPool.poolKey) {
              state.clampedLastActivityByPool ??= new Map();
              const prevMax = state.clampedLastActivityByPool.get(stepPool.poolKey) || 0;
              if (clampedRawEndMs > prevMax) state.clampedLastActivityByPool.set(stepPool.poolKey, clampedRawEndMs);
            }
            if (qMs >= nowMs - RECENT_10M_WINDOW_MS) {
              const isActiveSubagentStep = isSubagentStep && qMs >= nowMs - SUBAGENT_CONCURRENCY_WINDOW_MS;
              const sessKey = String((isActiveSubagentStep ? rawCascadeId : cascadeId) || '');
              let sessStat = poolBucketEntry.recent10mSessions.get(sessKey);
              if (!sessStat) {
                sessStat = { costUsd: 0, calls: 0, lastActivityMs: 0 };
                poolBucketEntry.recent10mSessions.set(sessKey, sessStat);
              }
              sessStat.costUsd += resolvedCost;
              sessStat.calls += 1;
              if (qMs > sessStat.lastActivityMs) sessStat.lastActivityMs = qMs;
            }
            const quotaModelKey = getCanonicalModelGroupKey(mInfo.baseLabel || mInfo.label || '');
            if (qMs >= poolBucketEntry.start5hMs) {
              accumulateStepIntoBucket(poolBucketEntry.b5h, stepUsage, cascadeId);
              if (resolvedCost > 0 && stepTotalTokens > 0) poolBucketEntry.pricedTokens5h += stepTotalTokens;
              if (quotaModelKey && resolvedCost > 0) {
                poolBucketEntry.modelCosts5h.set(quotaModelKey, (poolBucketEntry.modelCosts5h.get(quotaModelKey) || 0) + resolvedCost);
                if (stepTotalTokens > 0) {
                  poolBucketEntry.modelTokens5h.set(quotaModelKey, (poolBucketEntry.modelTokens5h.get(quotaModelKey) || 0) + stepTotalTokens);
                }
              }
            }
            if (qMs >= poolBucketEntry.startWkMs) {
              accumulateStepIntoBucket(poolBucketEntry.bWk, stepUsage, cascadeId);
              if (resolvedCost > 0 && stepTotalTokens > 0) poolBucketEntry.pricedTokensWk += stepTotalTokens;
              if (quotaModelKey && resolvedCost > 0) {
                poolBucketEntry.modelCostsWk.set(quotaModelKey, (poolBucketEntry.modelCostsWk.get(quotaModelKey) || 0) + resolvedCost);
                if (stepTotalTokens > 0) {
                  poolBucketEntry.modelTokensWk.set(quotaModelKey, (poolBucketEntry.modelTokensWk.get(quotaModelKey) || 0) + stepTotalTokens);
                }
              }
            }
          }

          let inCurrentCycle = false;
          if (qMs > 0 && qMs <= nowMs) {
            if (isCustomWeeklyMode) {
              inCurrentCycle = tMs >= presetWindows.week.startMs;
            } else if (poolCycleBuckets.size > 0) {
              const effCycleStartMs = poolBucketEntry ? poolBucketEntry.startWkMs : presetWindows.cycle.startMs;
              inCurrentCycle = includeInQuotaPools && qMs >= effCycleStartMs;
            } else {
              inCurrentCycle = includeInQuotaPools && qMs >= presetWindows.cycle.startMs;
            }
          }

          for (let pIdx = 0; pIdx < presetKeys.length; pIdx++) {
            const k = presetKeys[pIdx];
            const w = presetWindows[k];
            const cmpMs = k === '5h' || k === 'week' ? qMs : tMs;
            const matchesPreset =
              k === 'all' ? true : k === 'cycle' ? inCurrentCycle : cmpMs > 0 && cmpMs >= w.startMs && cmpMs <= w.endMs;
            if (matchesPreset) {
              accumulateStepIntoBucket(accountBuckets[k], stepUsage, cascadeId);
              if (trackSession && isCurrentConv) accumulateStepIntoBucket(sessionBuckets[k], stepUsage, cascadeId);
              if (pSess) accumulateStepIntoBucket(pSess.presets[k], stepUsage, cascadeId);
              if (k === 'week' && includeInQuotaPools) accumulateStepIntoBucket(quotaWeekBucket, stepUsage, cascadeId);
            }
          }

          const selCmpMs = selectedWindow.key === '5h' || selectedWindow.key === 'week' ? qMs : tMs;
          const inSelectedWindow =
            selectedWindow.key === 'all'
              ? true
              : selectedWindow.key === 'cycle'
                ? inCurrentCycle && (effectiveCyclePool === 'all' || stepPool.poolKey === effectiveCyclePool)
                : selCmpMs > 0 && selCmpMs >= selectedWindow.startMs && selCmpMs <= selectedWindow.endMs;

          if (inSelectedWindow) {
            if (
              selectedWindow.key === 'cycle' && !isCustomWeeklyMode && poolBucketEntry &&
              poolBucketEntry.startWkMs < state.earliestActiveCyclePoolStartMs
            ) {
              state.earliestActiveCyclePoolStartMs = poolBucketEntry.startWkMs;
            }
            if (selectedWindow.key === 'custom' || isScopedCyclePool) {
              accumulateStepIntoBucket(selectedAccountBucket, stepUsage, cascadeId);
              if (trackSession && isCurrentConv) accumulateStepIntoBucket(selectedSessionBucket, stepUsage, cascadeId);
              if (pSess?.selected) accumulateStepIntoBucket(pSess.selected, stepUsage, cascadeId);
            }
            if (tMs > 0) {
              if (tMs < state.earliestSelectedStepMs) state.earliestSelectedStepMs = tMs;
              if (tMs > state.latestSelectedStepMs && tMs <= MAX_TREND_TIMESTAMP_MS) state.latestSelectedStepMs = tMs;
              if (cf.trend) {
                const trendStepItem = {
                  tMs, tokens: stepTotalTokens, inputTokens: inTok, cacheReadTokens: cacheTok,
                  outputTokens: outTok, thinkingTokens: thinkTok, responseTokens: respTok,
                  costUsd: resolvedCost, unpricedCalls: unpriced, mInfo,
                  modelKey: st.modelKey || '', responseModel: st.responseModel || '',
                };
                if (trendPreBucketAcc) recordTrendPreBucketStep(trendPreBucketAcc, trendStepItem);
                else if (rawTrendSteps) rawTrendSteps.push(trendStepItem);
              }
            }

            if (cf.sources) {
              let sAgg = perSourceStats.get(srcKey);
              if (!sAgg) {
                sAgg = {
                  name: srcName, calls: 0, inputTokens: 0, cacheReadTokens: 0,
                  responseTokens: 0, thinkingTokens: 0, totalTokens: 0, costUsd: 0, perModelStats: new Map(),
                };
                perSourceStats.set(srcKey, sAgg);
              }
              sAgg.calls += 1; sAgg.inputTokens += inTok; sAgg.cacheReadTokens += cacheTok;
              sAgg.responseTokens += respTok; sAgg.thinkingTokens += thinkTok;
              sAgg.totalTokens += stepTotalTokens; sAgg.costUsd += resolvedCost;
              sAgg.unpricedCalls = (sAgg.unpricedCalls || 0) + unpriced;
              accumulateStepIntoModelMap(sAgg.perModelStats, st, mInfo, stepCost);
            }
            if (cf.modelBreakdown) accumulateStepIntoModelMap(perModelStats, st, mInfo, stepCost);
            if (cf.congestion) accumulateStepIntoCongestion(congestionAcc, st, mInfo, tMs);
            if (cf.topConversations) {
              accumulateStepIntoConversationMap(perConvStats, entry, srcKey, srcName, stepUsage, tMs, st, mInfo, stepCost);
            }
            if (cf.topWorkspaces) {
              accumulateStepIntoWorkspaceMap(perWorkspaceStats, entry, workspace, stepUsage, tMs, st, mInfo, stepCost);
            }
          }
        }
      }
    }
  }

  // 尝试命中或构建冻结历史基线 + 活跃增量路径（零强引用步骤对象，大历史库稳态 +1 步提速 100×+）
  let activeFrozenBase = null;
  let activeState = null;
  let effectiveSelectedWindow = null;
  let trendBuilt = null;
  let mergedEarliest = Infinity;
  let mergedLatest = 0;
  let mergedEarliestActiveCyclePoolStartMs = Infinity;

  let hasFullFrozenCurrent = false;
  let currentPartialSnaps = null;

  if (modelInputs && allEntriesToAggregate.length >= USAGE_FROZEN_MIN_ENTRIES) {
    let epBaselines = lastFrozenUsageBaselinesByEndpoint.get(endpointKey) || null;
    let frozenBase = epBaselines ? epBaselines.get(selectedRangeCacheKey) || null : null;
    let hotEntries = null;
    if (frozenBase && canReuseFrozenUsageBase(frozenBase, { ...envCtx, nowMs, selectedWindow, effectiveCyclePool, presetWindows, poolCycleBuckets: probePoolCycleBuckets })) {
      let matchedFrozen = 0; let matchedPartial = 0; let partialInvalid = false;
      const nextHot = [];
      for (let i = 0; i < allEntriesToAggregate.length; i++) {
        const entry = allEntriesToAggregate[i];
        const key = entry.rawCascadeId || entry.cascadeId;
        const snap = key ? frozenBase.frozenById.get(key) : null;
        if (snap && sameUsageEntry(snap, entry, true)) {
          matchedFrozen += 1;
          if (entry.isCurrentConv) hasFullFrozenCurrent = true;
          continue;
        }
        const pSnap = key ? frozenBase.partialById.get(key) : null;
        if (pSnap) {
          const hotRanges = matchPartialFrozenRecord(pSnap, entry);
          if (!hotRanges) { partialInvalid = true; break; }
          matchedPartial += 1;
          if (entry.isCurrentConv && pSnap.frozenSessionBuckets) (currentPartialSnaps ??= []).push(pSnap);
          if (hotRanges.length > 0) nextHot.push({ entry, ranges: hotRanges });
          continue;
        }
        nextHot.push(entry);
      }
      if (!partialInvalid && matchedFrozen === frozenBase.frozenCount && matchedPartial === frozenBase.partialCount && nextHot.length <= USAGE_FROZEN_MAX_HOT_ENTRIES) {
        hotEntries = nextHot;
        epBaselines.delete(selectedRangeCacheKey);
        epBaselines.set(selectedRangeCacheKey, frozenBase);
      } else {
        epBaselines?.delete(selectedRangeCacheKey);
        frozenBase = null; hasFullFrozenCurrent = false; currentPartialSnaps = null;
      }
    } else {
      epBaselines?.delete(selectedRangeCacheKey);
      frozenBase = null;
    }

    if (!frozenBase) {
      const slidingEdges = [
        { low: presetWindows['24h'].startMs, high: presetWindows['24h'].startMs + USAGE_FROZEN_LOOKAHEAD_MS },
        { low: presetWindows['5h'].startMs - USAGE_FROZEN_SETTLE_SLACK_MS, high: presetWindows['5h'].startMs + USAGE_FROZEN_LOOKAHEAD_MS },
      ];
      for (const p of probePoolCycleBuckets.values()) slidingEdges.push({ low: p.start5hMs - USAGE_FROZEN_SETTLE_SLACK_MS, high: p.start5hMs + USAGE_FROZEN_LOOKAHEAD_MS });
      const frozenEntries = []; const frozenBatches = []; const partialById = new Map(); const nextHot = []; const seenIds = new Set();
      const recencyCutoff = nowMs - USAGE_FROZEN_HOT_RECENCY_MS;
      for (let i = 0; i < allEntriesToAggregate.length; i++) {
        const entry = allEntriesToAggregate[i];
        const eid = entry.rawCascadeId || entry.cascadeId;
        const steps = entry.steps || [];
        let canFreeze = Boolean(eid && !seenIds.has(eid) && steps.length > 0);
        if (canFreeze) {
          const b = getStepsTimeBounds(steps);
          if (!(b.minMs > 0) || !(b.maxMs > 0) || b.maxMs >= recencyCutoff) canFreeze = false;
          else for (let j = 0; j < slidingEdges.length; j++) if (b.maxMs >= slidingEdges[j].low && b.minMs <= slidingEdges[j].high) { canFreeze = false; break; }
        }
        if (canFreeze) {
          seenIds.add(eid); frozenEntries.push(entry); frozenBatches.push(entry);
          if (entry.isCurrentConv) hasFullFrozenCurrent = true;
        } else if (eid && !seenIds.has(eid) && steps.length >= USAGE_FROZEN_PARTIAL_MIN_STEPS) {
          const safeFlags = new Uint8Array(steps.length);
          let safeCount = 0;
          for (let s = 0; s < steps.length; s++) {
            const t = Number(steps[s]?.createdAtMs) || 0;
            if (!(t > 0) || t >= recencyCutoff) continue;
            let hitsEdge = false;
            for (let j = 0; j < slidingEdges.length; j++) if (t >= slidingEdges[j].low && t <= slidingEdges[j].high) { hitsEdge = true; break; }
            if (!hitsEdge) { safeFlags[s] = 1; safeCount += 1; }
          }
          for (let s = steps.length - 1; s >= 0; s--) {
            if (safeFlags[s] && steps[s]?.isCompactionStep && !(s + 1 < steps.length && safeFlags[s + 1])) { safeFlags[s] = 0; safeCount -= 1; }
          }
          if (safeCount >= USAGE_FROZEN_PARTIAL_MIN_FROZEN) {
            const pRec = buildPartialFrozenRecord(entry, safeFlags);
            seenIds.add(eid); frozenBatches.push({ entry, ranges: pRec.frozenRanges }); partialById.set(eid, pRec);
            if (entry.isCurrentConv) (currentPartialSnaps ??= []).push(pRec);
            if (pRec.hotRanges.length > 0) nextHot.push({ entry, ranges: pRec.hotRanges });
          } else nextHot.push(entry);
        } else nextHot.push(entry);
      }
      if (frozenBatches.length >= USAGE_FROZEN_MIN_ENTRIES) {
        const trendPreBucketAcc = cf.trend
          ? createTrendPreBucketAccumulator(resolveFrozenTrendMode(selectedWindow, presetWindows, probePoolCycleBuckets, isCustomWeeklyMode, frozenBatches, nowMs))
          : null;
        const frozenState = createFullUsageAccumulatorState(selectedWindow, isScopedCyclePool, quotaPoolsMap, nowMs, windows, cf);
        let partialSessionMap = null;
        if (partialById.size > 0) {
          partialSessionMap = new Map();
          const needCustomSel = selectedWindow.key === 'custom' || isScopedCyclePool;
          for (const [eid, pRec] of partialById.entries()) {
            const presets = Object.fromEntries(presetKeys.map((k) => [k, createUsageBucket()]));
            const sb = { presets, selected: needCustomSel ? createUsageBucket() : null };
            pRec.frozenSessionBuckets = sb;
            partialSessionMap.set(eid, sb);
          }
        }
        accumulateBatchIntoState(frozenBatches, frozenState, { trackSession: false, trendPreBucketAcc, partialSessionMap });
        const finalizedMonths = cf.monthly
          ? frozenState.monthlySeries.map(({ perModelStats: mMap, ...mb }) => ({ ...mb, costUsd: +mb.costUsd.toFixed(4), models: finalizeModelBreakdownMap(mMap) }))
          : null;
        const frozenById = new Map(frozenEntries.map((fe) => [fe.rawCascadeId || fe.cascadeId, snapshotUsageEntry(fe)]));
        const poolAnchors = Array.from(probePoolCycleBuckets, ([key, v]) => ({ key, start5hMs: v.start5hMs, startWkMs: v.startWkMs, hasOfficialWk: v.hasOfficialWk }));
        frozenBase = {
          baseNowMs: nowMs, validUntilMs: nowMs + USAGE_FROZEN_LOOKAHEAD_MS,
          ...envCtx, isCustomWeeklyMode: Boolean(isCustomWeeklyMode), selectedWindowKey: selectedWindow.key, effectiveCyclePool,
          customStartMs: selectedWindow.key === 'custom' ? selectedWindow.startMs : 0,
          customEndMs: selectedWindow.key === 'custom' ? selectedWindow.endMs : 0,
          fixedStarts: { today: presetWindows.today.startMs, d7: presetWindows['7d'].startMs, d14: presetWindows['14d'].startMs, d30: presetWindows['30d'].startMs, week: presetWindows.week.startMs, cycle: presetWindows.cycle.startMs },
          slidingStarts: { d24: presetWindows['24h'].startMs, d5h: presetWindows['5h'].startMs },
          poolAnchors, frozenById, frozenCount: frozenEntries.length, partialById, partialCount: partialById.size,
          state: frozenState, finalizedMonths,
          topConvIds: cf.topConversations ? extractTopConversationIds(frozenState.perConvStats) : null,
          trendPreBucketAcc,
        };
        if (!epBaselines) {
          epBaselines = new Map();
          if (lastFrozenUsageBaselinesByEndpoint.size >= MAX_USAGE_SNAPSHOT_ENDPOINTS) lastFrozenUsageBaselinesByEndpoint.delete(lastFrozenUsageBaselinesByEndpoint.keys().next().value);
          lastFrozenUsageBaselinesByEndpoint.set(endpointKey, epBaselines);
        }
        epBaselines.delete(selectedRangeCacheKey);
        epBaselines.set(selectedRangeCacheKey, frozenBase);
        if (epBaselines.size > USAGE_FROZEN_MAX_RANGES_PER_ENDPOINT) epBaselines.delete(epBaselines.keys().next().value);
        hotEntries = nextHot;
      } else { hasFullFrozenCurrent = false; currentPartialSnaps = null; }
    }

    if (frozenBase && hotEntries !== null) {
      const fState = frozenBase.state;
      const hotState = createFullUsageAccumulatorState(selectedWindow, isScopedCyclePool, quotaPoolsMap, nowMs, windows, cf, cf.congestion ? cloneCongestionAccumulator(fState.congestionAcc) : null);
      const hotSelectedWindowSteps = cf.trend ? [] : null;
      accumulateBatchIntoState(hotEntries, hotState, { trackSession: true, rawTrendSteps: hotSelectedWindowSteps });
      const mEarliest = Math.min(fState.earliestSelectedStepMs, hotState.earliestSelectedStepMs);
      const mLatest = Math.max(fState.latestSelectedStepMs, hotState.latestSelectedStepMs);
      const mPoolStart = Math.min(fState.earliestActiveCyclePoolStartMs, hotState.earliestActiveCyclePoolStartMs);
      const effWin = resolveEffectiveSelectedCycleWindow({
        selectedWindow, effectiveCyclePool, isCustomWeeklyMode, cycleAnchors, nowMs,
        poolCycleBuckets: hotState.poolCycleBuckets, quotaPoolsMap,
        earliestActiveCyclePoolStartMs: mPoolStart, earliestSelectedStepMs: mEarliest,
      });
      const built = cf.trend
        ? buildUsageTrendSeriesFromPreBuckets(selectedWindow, effWin, frozenBase.trendPreBucketAcc, hotSelectedWindowSteps, nowMs, mEarliest, mLatest)
        : buildEmptyTrendPlan(effWin, nowMs, mEarliest, mLatest);
      if (built) {
        activeFrozenBase = frozenBase; activeState = hotState; effectiveSelectedWindow = effWin; trendBuilt = built;
        mergedEarliest = mEarliest; mergedLatest = mLatest; mergedEarliestActiveCyclePoolStartMs = mPoolStart;
      } else {
        epBaselines?.delete(selectedRangeCacheKey);
        hasFullFrozenCurrent = false; currentPartialSnaps = null;
      }
    }
  } else if (modelInputs) {
    lastFrozenUsageBaselinesByEndpoint.get(endpointKey)?.delete(selectedRangeCacheKey);
  }

  if (!activeState) {
    activeState = createFullUsageAccumulatorState(selectedWindow, isScopedCyclePool, quotaPoolsMap, nowMs, windows, cf);
    const selectedWindowSteps = cf.trend ? [] : null;
    accumulateBatchIntoState(allEntriesToAggregate, activeState, { trackSession: true, rawTrendSteps: selectedWindowSteps });
    mergedEarliest = activeState.earliestSelectedStepMs;
    mergedLatest = activeState.latestSelectedStepMs;
    mergedEarliestActiveCyclePoolStartMs = activeState.earliestActiveCyclePoolStartMs;
    effectiveSelectedWindow = resolveEffectiveSelectedCycleWindow({
      selectedWindow, effectiveCyclePool, isCustomWeeklyMode, cycleAnchors, nowMs,
      poolCycleBuckets: activeState.poolCycleBuckets, quotaPoolsMap,
      earliestActiveCyclePoolStartMs: mergedEarliestActiveCyclePoolStartMs, earliestSelectedStepMs: mergedEarliest,
    });
    trendBuilt = cf.trend
      ? buildUsageTrendSeries(selectedWindow, effectiveSelectedWindow, selectedWindowSteps, nowMs, mergedEarliest, mergedLatest)
      : buildEmptyTrendPlan(effectiveSelectedWindow, nowMs, mergedEarliest, mergedLatest);
  }

  // 统一出口：冻结增量路径（fState != null）与全量回退路径（fState == null）共用同一套 finalize 逻辑
  const fState = activeFrozenBase?.state || null;
  if (activeFrozenBase && !hasFullFrozenCurrent && currentPartialSnaps) {
    for (let i = 0; i < currentPartialSnaps.length; i++) {
      const sb = currentPartialSnaps[i].frozenSessionBuckets;
      if (!sb) continue;
      for (const k of presetKeys) mergeUsageBucketInto(activeState.sessionBuckets[k], sb.presets[k]);
      if (sb.selected) mergeUsageBucketInto(activeState.selectedSessionBucket, sb.selected);
    }
  }
  const { finalizedSelectedSession, sessionPresets } = hasFullFrozenCurrent
    ? computeCurrentSessionBucketsOnly()
    : {
        finalizedSelectedSession: finalizeUsageBucket(activeState.selectedSessionBucket),
        sessionPresets: Object.fromEntries(presetKeys.map((k) => [k, finalizeUsageBucket(activeState.sessionBuckets[k])])),
      };
  const finalizedMonthlySeries = cf.monthly
    ? activeState.monthlySeries.map((hm, m) => {
        if (fState && hm.calls === 0) return activeFrozenBase.finalizedMonths[m];
        const bm = fState ? fState.monthlySeries[m] : null;
        const c = sumUsageCounters(bm, hm);
        return { month: hm.month, label: hm.label, ...c, costUsd: +c.costUsd.toFixed(4), models: finalizeModelBreakdownMap(mergeModelStatsMaps(bm?.perModelStats, hm.perModelStats)) };
      })
    : [];
  const finalizedPresets = {};
  for (const k of presetKeys) {
    finalizedPresets[k] = {
      label: presetWindows[k].label,
      session: sessionPresets[k],
      account: finalizeMergedUsageBucket(fState?.accountBuckets[k], activeState.accountBuckets[k]),
    };
  }
  const finalizedSelectedAccount =
    !isScopedCyclePool && finalizedPresets[selectedWindow.key]
      ? finalizedPresets[selectedWindow.key].account
      : finalizeMergedUsageBucket(fState?.selectedAccountBucket, activeState.selectedAccountBucket);
  const { poolCycleStats, poolsWeeklySummary } = mergeUsagePoolCycleResults(fState?.poolCycleBuckets, activeState.poolCycleBuckets);
  const mergedOut = {
    effectiveSelectedWindow,
    trend: trendBuilt.trend, trendStartMs: trendBuilt.trendStartMs, trendEndMs: trendBuilt.trendEndMs, trendSeries: trendBuilt.trendSeries,
    finalizedMonthlySeries, finalizedPresets, finalizedSelectedSession, finalizedSelectedAccount,
    finalizedQuotaWeekBucket: finalizeMergedUsageBucket(fState?.quotaWeekBucket, activeState.quotaWeekBucket),
    sourcesBreakdown: cf.sources ? mergeUsageSourceStats(fState?.perSourceStats, activeState.perSourceStats) : [],
    modelBreakdown: cf.modelBreakdown ? finalizeModelBreakdownMap(mergeModelStatsMaps(fState?.perModelStats, activeState.perModelStats)) : [],
    topConversations: cf.topConversations ? finalizeMergedTopConversations(fState?.perConvStats, activeFrozenBase?.topConvIds, activeState.perConvStats) : [],
    topWorkspaces: cf.topWorkspaces ? finalizeMergedTopWorkspaces(fState?.perWorkspaceStats, activeState.perWorkspaceStats) : [],
    modelCongestion: cf.congestion ? finalizeModelCongestion(activeState.congestionAcc).modelCongestion : [],
    poolCycleStats, poolsWeeklySummary,
    externalChannelStats: mergeUsageExternalChannels(fState?.externalChannelBuckets, activeState.externalChannelBuckets),
    windowBounds: mergeWindowBoundaryTrackers(fState?.windowBounds, activeState.windowBounds),
    clampedLastActivityByPool: activeState.clampedLastActivityByPool,
    earliestSelectedStepMs: mergedEarliest, latestSelectedStepMs: mergedLatest, earliestActiveCyclePoolStartMs: mergedEarliestActiveCyclePoolStartMs,
  };

  let resolvedUsageRevision = usageSnapshotRevisionSeq;
  let activeSnap = snapshot;
  if (modelInputs) {
    if (!sameSnapshot) {
      resolvedUsageRevision = nextUsageSnapshotRevision();
      activeSnap = {
        revision: resolvedUsageRevision,
        endpointInstanceId, timeZone, modelInputs, currentYear,
        isCustomWeeklyMode: Boolean(isCustomWeeklyMode),
        normalizedQuotaAccount,
        consumptionFlagsSig,
        // 聚合缓存只需判断步骤是否变化，避免把已从轨迹热缓存淘汰的详情留在内存中。
        entries: snapshotUsageEntries(allEntriesToAggregate),
        dates: null,
        ranges: new Map(),
        selectedRanges: new Map(),
      };
      lastUsageSnapshotsByEndpoint.delete(endpointKey);
      if (lastUsageSnapshotsByEndpoint.size >= MAX_USAGE_SNAPSHOT_ENDPOINTS) {
        const oldestKey = lastUsageSnapshotsByEndpoint.keys().next().value;
        if (oldestKey !== undefined) lastUsageSnapshotsByEndpoint.delete(oldestKey);
      }
      lastUsageSnapshotsByEndpoint.set(endpointKey, activeSnap);
    } else if (previous) {
      resolvedUsageRevision = nextUsageSnapshotRevision();
      activeSnap.revision = resolvedUsageRevision;
      activeSnap.ranges.clear();
      activeSnap.selectedRanges?.clear?.();
    } else {
      resolvedUsageRevision = activeSnap.revision;
    }
  } else {
    resolvedUsageRevision = nextUsageSnapshotRevision();
  }

  const result = {
    usageRevision: resolvedUsageRevision,
    selectedWindow: mergedOut.effectiveSelectedWindow,
    trendStartMs: mergedOut.trendStartMs,
    trendEndMs: mergedOut.trendEndMs,
    finalizedSelectedSession: mergedOut.finalizedSelectedSession,
    finalizedSelectedAccount: mergedOut.finalizedSelectedAccount,
    finalizedPresets: mergedOut.finalizedPresets,
    trendSeries: mergedOut.trendSeries,
    sourcesBreakdown: mergedOut.sourcesBreakdown,
    currentYear,
    monthlySeries: mergedOut.finalizedMonthlySeries,
    todayBucket: mergedOut.finalizedPresets.today.account,
    weekBucket: mergedOut.finalizedPresets.week.account,
    quotaWeekBucket: mergedOut.finalizedQuotaWeekBucket,
    modelBreakdown: mergedOut.modelBreakdown,
    topConversations: mergedOut.topConversations,
    topWorkspaces: mergedOut.topWorkspaces,
    modelCongestion: mergedOut.modelCongestion,
    poolCycleStats: mergedOut.poolCycleStats,
    poolsWeeklySummary: mergedOut.poolsWeeklySummary,
    externalChannelStats: mergedOut.externalChannelStats,
  };
  if (modelInputs && activeSnap) {
    const { ranges } = activeSnap;
    ranges.delete(selectedRangeCacheKey);
    ranges.set(selectedRangeCacheKey, {
      familySig,
      windows,
      windowBounds: mergedOut.windowBounds,
      clampedLastActivityByPool: mergedOut.clampedLastActivityByPool,
      selectedWindow,
      effectiveSelectedWindow: mergedOut.effectiveSelectedWindow,
      earliestActiveCyclePoolStartMs: mergedOut.earliestActiveCyclePoolStartMs,
      trend: mergedOut.trend,
      result,
      earliest: mergedOut.earliestSelectedStepMs,
      latest: mergedOut.latestSelectedStepMs,
    });
    // 缓存各时间窗口的完整多窗口聚合结果，同快照复用时亚毫秒命中。
    if (ranges.size > 16) ranges.delete(ranges.keys().next().value);
  }
  return result;
}
