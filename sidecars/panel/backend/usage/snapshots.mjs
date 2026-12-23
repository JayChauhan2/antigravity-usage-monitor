/** @fileoverview 用量来源收集、排名与按端点复用的弱引用快照。 */

import {
  COMPACTION_QUOTA_SETTLE_MAX_MS,
  STEP_QUOTA_DURATION_CAP_SEC,
  accumulateStepIntoModelMap,
  finalizeModelBreakdownMap,
  normalizeUsageOwnerAccount,
  resolvePrimaryShortName,
  resolveStepPoolAssignment,
  resolveStepQuotaBillingMs,
} from './calculation.mjs';
import {
  MEASUREMENT_VERSION,
  accumulateSpeed,
  createSpeedAccumulator,
  finishSpeed,
  roundMetric,
} from '../metrics/measurement.mjs';
import {
  formatUpstreamModelId,
  getCanonicalModelGroupKey,
  preferCanonicalModelGroupLabel,
  sameStableDynamicModelMap,
} from '../pricing/model-pricing.mjs';
import { computeModelHourlyCongestionScore } from '../../shared/telemetry-display-rules.mjs';
import { normalizeWorkspaceBucket } from '../../shared/workspace-uri.mjs';
import { getEndpointCacheStore, isTrueRemoteEndpoint } from '../upstream/endpoints.mjs';
import { loadExternalDeepStatsCache } from '../sources/external-stats.mjs';

export { normalizeWorkspaceBucket };

export const MAX_USAGE_SNAPSHOT_ENDPOINTS = 8;
export const lastUsageSnapshotsByEndpoint = new Map();
export const lastFrozenUsageBaselinesByEndpoint = new Map();
export let usageSnapshotRevisionSeq = 0;
const stepsTimeBoundsCache = new WeakMap();
const liveCollectedViewCache = new WeakMap();
const EMPTY_USAGE_STEPS = [];
const lowerIdMemo = new Map();
class LiveUsageEntry {
  constructor(cascadeId, rawCascadeId, title, appSource, accountName, workspaceUri, rawEntry, isCurrentConv) {
    this.cascadeId = cascadeId; this.rawCascadeId = rawCascadeId; this.title = title;
    this.appSource = appSource; this.accountName = accountName; this.workspaceUri = workspaceUri;
    this._raw = rawEntry; this.isCurrentConv = isCurrentConv;
  }
  get steps() { return this._raw.steps || EMPTY_USAGE_STEPS; }
  get accountingRev() { return Number(this._raw._accountingRev || 0); }
}
function toLowerCached(raw) {
  if (typeof raw !== 'string') return '';
  let lower = lowerIdMemo.get(raw);
  if (lower === undefined) {
    lower = raw.toLowerCase();
    if (lowerIdMemo.size >= 4096) lowerIdMemo.clear();
    lowerIdMemo.set(raw, lower);
  }
  return lower;
}
export const USAGE_SOURCE_LABELS = {
  standalone: 'Antigravity App',
  ide: 'Antigravity IDE',
  cli: 'Antigravity CLI',
  ssh: 'Antigravity SSH',
};

export function clearUsageAggregatorMemo(endpointId = null) {
  if (endpointId) {
    const key = String(endpointId);
    lastUsageSnapshotsByEndpoint.delete(key);
    lastFrozenUsageBaselinesByEndpoint.delete(key);
  } else {
    lastUsageSnapshotsByEndpoint.clear();
    lastFrozenUsageBaselinesByEndpoint.clear();
  }
  usageSnapshotRevisionSeq += 1;
}

export function getStepsTimeBounds(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { minMs: Infinity, maxMs: 0 };
  }
  const cached = stepsTimeBoundsCache.get(steps);
  if (cached) return cached;
  let minMs = Infinity;
  let maxMs = 0;
  for (let i = 0; i < steps.length; i++) {
    const tMs = Number(steps[i]?.createdAtMs);
    if (tMs > 0) {
      if (tMs < minMs) minMs = tMs;
      if (tMs > maxMs) maxMs = tMs;
    }
  }
  const bounds = { minMs, maxMs };
  stepsTimeBoundsCache.set(steps, bounds);
  return bounds;
}

export function collectUsageEntriesToAggregate(familySet, endpoint = null) {
  const isRemote = isTrueRemoteEndpoint(endpoint);
  const cacheStore = getEndpointCacheStore(endpoint);
  const rawEntries = cacheStore.listCachedTrajectoryEntries({ shared: true });
  const hasFamily = familySet instanceof Set && familySet.size > 0;
  const cachedView = liveCollectedViewCache.get(rawEntries);
  if (cachedView && cachedView.isRemote === isRemote && cachedView.rawLen === rawEntries.length) {
    const ext = isRemote ? null : loadExternalDeepStatsCache({ coveredByLive: cachedView.allLiveByLower });
    if (!(ext && ext.size > 0)) {
      if (!hasFamily) return cachedView.baseEntries;
      const out = cachedView.baseEntries.slice();
      for (const fid of familySet) {
        const idx = cachedView.indexByLower.get(fid);
        if (idx !== undefined) {
          const b = out[idx];
          out[idx] = new LiveUsageEntry(b.cascadeId, b.rawCascadeId, b.title, b.appSource, b.accountName, b.workspaceUri, b._raw, true);
        }
      }
      return out;
    }
  }

  // 构建大小写归一化的内存缓存与跨端深层缓存索引，彻底杜绝 `${appSource}:${cascadeId}` 键不匹配导致的双倍重复计费
  const allLiveByLower = new Map();
  for (let i = 0; i < rawEntries.length; i++) {
    const pair = rawEntries[i];
    const entry = pair[1];
    const cidLower = toLowerCached(pair[0]);
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = allLiveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) allLiveByLower.set(cidLower, entry);
  }

  const externalConvos = isRemote ? null : loadExternalDeepStatsCache({ coveredByLive: allLiveByLower });
  const hasExternal = Boolean(externalConvos && externalConvos.size > 0);
  const externalByCid = hasExternal ? new Map() : null;
  if (hasExternal) {
    for (const ext of externalConvos.values()) {
      const extCidLower = toLowerCached(ext?.cascadeId);
      if (!extCidLower) continue;
      const prevExt = externalByCid.get(extCidLower);
      if (!prevExt || (ext.steps?.length || 0) > (prevExt.steps?.length || 0)) externalByCid.set(extCidLower, ext);
    }
  }

  const allEntriesToAggregate = [];
  const indexByLower = hasExternal ? null : new Map();
  for (const [cidLower, entry] of allLiveByLower.entries()) {
    const extMatch = hasExternal ? externalByCid.get(cidLower) : null;
    if (extMatch && (extMatch.steps?.length || 0) > (entry.steps?.length || 0)) continue;
    const parentRef = entry.rootConversationId || entry.parentConversationId;
    const groupCascadeId = parentRef ? toLowerCached(String(parentRef)) : cidLower;
    const rootLive = groupCascadeId !== cidLower ? allLiveByLower.get(groupCascadeId) : null;
    const rawTitle = rootLive?.title || entry.title || extMatch?.title || '';
    const rawWs = rootLive?.workspaceUri || entry.workspaceUri || extMatch?.workspaceUri || '';
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : String(rawTitle).trim();
    const workspaceUri = typeof rawWs === 'string' ? rawWs.trim() : String(rawWs).trim();
    const appSource = isRemote ? 'ssh' : entry.appSource || 'standalone';
    const accountName = entry.accountName || extMatch?.accountName || '';
    if (!hasExternal) {
      indexByLower.set(cidLower, allEntriesToAggregate.length);
      allEntriesToAggregate.push(
        new LiveUsageEntry(groupCascadeId, cidLower, title, appSource, accountName, workspaceUri, entry, false)
      );
    } else {
      allEntriesToAggregate.push({
        cascadeId: groupCascadeId, rawCascadeId: cidLower, title, appSource, accountName, workspaceUri,
        steps: entry.steps || [], accountingRev: Number(entry._accountingRev || 0),
        isCurrentConv: hasFamily ? familySet.has(cidLower) : false,
      });
    }
  }

  if (!hasExternal) {
    liveCollectedViewCache.set(rawEntries, { isRemote, rawLen: rawEntries.length, allLiveByLower, baseEntries: allEntriesToAggregate, indexByLower });
    if (!hasFamily) return allEntriesToAggregate;
    const out = allEntriesToAggregate.slice();
    for (const fid of familySet) {
      const idx = indexByLower.get(fid);
      if (idx !== undefined) {
        const b = out[idx];
        out[idx] = new LiveUsageEntry(b.cascadeId, b.rawCascadeId, b.title, b.appSource, b.accountName, b.workspaceUri, b._raw, true);
      }
    }
    return out;
  }

  for (const [extCidLower, ext] of externalByCid.entries()) {
    const liveEntry = allLiveByLower.get(extCidLower);
    if (liveEntry && (liveEntry.steps?.length || 0) >= (ext.steps?.length || 0)) continue;
    allEntriesToAggregate.push({
      cascadeId: extCidLower, rawCascadeId: extCidLower,
      title: String(ext.title || liveEntry?.title || '').trim(),
      appSource: ext.appSource || 'ide',
      accountName: ext.accountName || liveEntry?.accountName || '',
      workspaceUri: String(ext.workspaceUri || liveEntry?.workspaceUri || '').trim(),
      steps: ext.steps || [],
      isCurrentConv: hasFamily ? familySet.has(extCidLower) : false,
    });
  }
  return allEntriesToAggregate;
}

const MAX_TOP_CONVERSATIONS_LIMIT = 10;
const MAX_TOP_WORKSPACES_LIMIT = 12;
const UNBOUND_WORKSPACE_KEY = '__unbound__';

export function accumulateStepIntoWorkspaceMap(
  perWorkspaceMap,
  entry,
  norm,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const key = norm ? norm.workspaceKey : UNBOUND_WORKSPACE_KEY;
  let acc = perWorkspaceMap.get(key);
  if (!acc) {
    acc = {
      workspaceKey: key,
      label: norm ? norm.label : '',
      workspacePath: norm ? norm.workspacePath : '',
      isUnbound: !norm,
      sessionIds: new Set(),
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      latestCascadeId: '',
      perModelStats: new Map(),
    };
    perWorkspaceMap.set(key, acc);
  }
  const cid = String(entry?.cascadeId || '').trim();
  if (cid) acc.sessionIds.add(cid);
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs >= acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
    if (cid) acc.latestCascadeId = cid;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopWorkspacesMap(perWorkspaceMap, maxItems = MAX_TOP_WORKSPACES_LIMIT) {
  let hasRealWorkspace = false;
  for (const w of perWorkspaceMap.values()) {
    if (!w.isUnbound && (w.totalTokens > 0 || w.calls > 0)) {
      hasRealWorkspace = true;
      break;
    }
  }
  if (!hasRealWorkspace) return [];
  return Array.from(perWorkspaceMap.values())
    .filter((w) => w.totalTokens > 0 || w.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((w) => {
      const promptTokens = w.inputTokens + w.cacheReadTokens;
      return {
        workspaceKey: w.workspaceKey,
        label: w.label,
        workspacePath: w.workspacePath,
        isUnbound: w.isUnbound,
        sessionCount: w.sessionIds.size,
        calls: w.calls,
        inputTokens: w.inputTokens,
        cacheReadTokens: w.cacheReadTokens,
        responseTokens: w.responseTokens,
        thinkingTokens: w.thinkingTokens,
        totalTokens: w.totalTokens,
        costUsd: +w.costUsd.toFixed(6),
        unpricedCalls: w.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((w.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: w.lastTimestampMs,
        latestCascadeId: w.latestCascadeId,
        models: finalizeModelBreakdownMap(w.perModelStats),
      };
    });
}

export function accumulateStepIntoConversationMap(
  perConvMap,
  entry,
  srcKey,
  srcName,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const cid = String(entry?.cascadeId || '').trim();
  if (!cid) return;
  let acc = perConvMap.get(cid);
  if (!acc) {
    acc = {
      cascadeId: cid,
      title: String(entry?.title || '').trim(),
      appSource: srcKey,
      sourceName: srcName,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      perModelStats: new Map(),
    };
    perConvMap.set(cid, acc);
  }
  if (!acc.title && entry?.title) {
    acc.title = String(entry.title).trim();
  }
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs > acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopConversationsMap(perConvMap, maxItems = MAX_TOP_CONVERSATIONS_LIMIT) {
  return Array.from(perConvMap.values())
    .filter((c) => c.totalTokens > 0 || c.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((c) => {
      const promptTokens = c.inputTokens + c.cacheReadTokens;
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        appSource: c.appSource,
        sourceName: c.sourceName,
        calls: c.calls,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        responseTokens: c.responseTokens,
        thinkingTokens: c.thinkingTokens,
        totalTokens: c.totalTokens,
        costUsd: +c.costUsd.toFixed(6),
        unpricedCalls: c.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((c.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: c.lastTimestampMs,
        models: finalizeModelBreakdownMap(c.perModelStats),
      };
    });
}

export function sameUsageModelEnv(cur, prev) {
  return Boolean(
    cur?.modelInputs && prev?.modelInputs &&
      Number(cur.endpointInstanceId || 0) === Number(prev.endpointInstanceId || 0) &&
      cur.timeZone === prev.timeZone &&
      cur.currentYear === prev.currentYear &&
      Boolean(cur.isCustomWeeklyMode) === Boolean(prev.isCustomWeeklyMode) &&
      cur.normalizedQuotaAccount === prev.normalizedQuotaAccount &&
      String(cur.consumptionFlagsSig || '') === String(prev.consumptionFlagsSig || '') &&
      cur.modelInputs.catalogRevision === prev.modelInputs.catalogRevision &&
      Number(cur.modelInputs.phaseEpoch || 0) === Number(prev.modelInputs.phaseEpoch || 0) &&
      (cur.modelInputs.runtimeBillingMode || '') === (prev.modelInputs.runtimeBillingMode || '') &&
      (cur.modelInputs.cliBillingMode || '') === (prev.modelInputs.cliBillingMode || '') &&
      (cur.modelInputs.externalChannelBindingsSig || '') === (prev.modelInputs.externalChannelBindingsSig || '') &&
      Boolean(cur.modelInputs.hasOfficialSubscriptionBuckets !== false) === Boolean(prev.modelInputs.hasOfficialSubscriptionBuckets !== false) &&
      sameStableDynamicModelMap(cur.modelInputs.dynamicModelMap, prev.modelInputs.dynamicModelMap)
  );
}

export function snapshotUsageEntry(entry) {
  const steps = entry.steps;
  const isArr = Array.isArray(steps);
  const accountingRev = Number(entry.accountingRev || 0);
  return {
    accountingRev, cascadeId: entry.cascadeId, rawCascadeId: entry.rawCascadeId || entry.cascadeId,
    appSource: entry.appSource, accountName: entry.accountName, workspaceUri: entry.workspaceUri, title: entry.title,
    stepsRef: isArr && !(accountingRev > 0) ? new WeakRef(steps) : null,
    stepsLength: isArr ? steps.length : null,
    steps: isArr ? null : steps,
  };
}

export function snapshotUsageEntries(entries) {
  return entries.map(snapshotUsageEntry);
}

export function sameUsageEntryMeta(snap, entry, checkTitle = false) {
  return (
    entry.cascadeId === snap.cascadeId &&
    (entry.rawCascadeId || entry.cascadeId) === snap.rawCascadeId &&
    entry.appSource === snap.appSource &&
    entry.accountName === snap.accountName &&
    entry.workspaceUri === snap.workspaceUri &&
    (!checkTitle || entry.title === snap.title)
  );
}

export function sameUsageEntry(snap, entry, checkTitle = false) {
  if (!snap || !entry) return false;
  const steps = entry.steps;
  const rev = entry.accountingRev;
  const sameSteps = Array.isArray(steps)
    ? steps.length === snap.stepsLength && ((rev > 0 && rev === snap.accountingRev) || (snap.stepsRef !== null && steps === snap.stepsRef.deref()))
    : steps === snap.steps;
  return sameSteps && sameUsageEntryMeta(snap, entry, checkTitle);
}

export function sameUsageEntries(previous, current) {
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) if (!sameUsageEntry(previous[i], current[i])) return false;
  return true;
}

export function buildFamilySig(familySet) {
  if (!(familySet instanceof Set) || familySet.size === 0) return '';
  return Array.from(familySet).sort().join(',');
}

export function sortedUsageTimestamps(entries) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (const step of steps) {
      const date = Number(step?.createdAtMs);
      if (date > 0) dates[count++] = date;
    }
  }
  return dates.subarray(0, count).sort();
}

function usageTimestampBoundary(dates, value, inclusive) {
  let start = 0;
  let end = dates.length;
  while (start < end) {
    const i = (start + end) >>> 1;
    if (dates[i] < value || (inclusive && dates[i] === value)) start = i + 1;
    else end = i;
  }
  return start;
}

export function sortedQuotaBillingTimestamps(entries, nowMs) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (let i = 0; i < steps.length; i++) {
      const qMs = steps[i]?.isFailedAttemptStep
        ? Number(steps[i].createdAtMs)
        : resolveStepQuotaBillingMs(steps[i], steps[i + 1] || null, nowMs);
      if (qMs > 0) dates[count++] = qMs;
    }
  }
  return dates.subarray(0, count).sort();
}

function isQuotaAnchoredWindowKey(key) {
  return key === '5h' || key === 'week' || key === 'cycle' || String(key || '').includes(':');
}

export function sameUsageWindows(previous, current, dates, quotaDates = dates) {
  return previous.length === current.length && current.every((window, index) => {
    const before = previous[index];
    const refDates = isQuotaAnchoredWindowKey(window.key) ? quotaDates : dates;
    return before.key === window.key && before.label === window.label &&
      (before.startMs === window.startMs ||
        usageTimestampBoundary(refDates, before.startMs, false) ===
          usageTimestampBoundary(refDates, window.startMs, false)) &&
      (before.endMs === window.endMs ||
        usageTimestampBoundary(refDates, before.endMs, true) ===
          usageTimestampBoundary(refDates, window.endMs, true));
  });
}


export function resolveClampedQuotaRawEndMs(st, nextStep, nowMs, tMs, qMs) {
  if (qMs !== nowMs || !(tMs > 0) || tMs > nowMs) return 0;
  const durSec = Number(st?.totalDurationSec);
  if (Number.isFinite(durSec) && durSec > 0) {
    const rawEndMs = tMs + Math.round(Math.min(durSec, STEP_QUOTA_DURATION_CAP_SEC) * 1000);
    return rawEndMs > nowMs ? rawEndMs : 0;
  }
  if (st?.isCompactionStep) {
    const nextMs = Number(nextStep?.createdAtMs) > tMs ? Number(nextStep.createdAtMs) : Infinity;
    const rawEndMs = Math.min(nextMs, tMs + COMPACTION_QUOTA_SETTLE_MAX_MS);
    return rawEndMs > nowMs ? rawEndMs : 0;
  }
  return 0;
}

export function createWindowBoundaryTracker(windows, nowMs = 0) {
  const bounds = (Array.isArray(windows) ? windows : []).map((w) => ({
    key: String(w?.key || ''), isQuota: isQuotaAnchoredWindowKey(w?.key), subagentOnly: w?.key === '__pool__:recentSubagent',
    startMs: Number(w?.startMs ?? 0), endMs: Number(w?.endMs ?? Infinity),
    maxBelowStart: -Infinity, minAtOrAboveStart: Infinity, maxAtOrBelowEnd: -Infinity, minAboveEnd: Infinity,
  }));
  return { bounds, hasClampedQuotaStep: false, hasClampedSubagentStep: false, clampedAtMs: Number(nowMs) || 0, minClampedRawEndMs: Infinity, minClampedSubagentRawEndMs: Infinity };
}

export function recordStepWindowBoundaries(tracker, tMs, qMs, clampedRawEndMs = 0, isSubagentStep = true) {
  if (!tracker) return;
  const clampedEnd = Number(clampedRawEndMs) > 0 ? Number(clampedRawEndMs) : 0;
  if (clampedEnd > 0) {
    tracker.hasClampedQuotaStep = true;
    if (clampedEnd < tracker.minClampedRawEndMs) tracker.minClampedRawEndMs = clampedEnd;
    if (isSubagentStep) {
      tracker.hasClampedSubagentStep = true;
      if (clampedEnd < tracker.minClampedSubagentRawEndMs) tracker.minClampedSubagentRawEndMs = clampedEnd;
    }
  }
  const { bounds } = tracker;
  for (let i = 0; i < bounds.length; i++) {
    const b = bounds[i];
    if ((b.subagentOnly && !isSubagentStep) || (b.isQuota && clampedEnd > 0 && qMs >= b.startMs && qMs <= b.endMs)) continue;
    const ts = b.isQuota ? qMs : tMs;
    if (!(ts > 0)) continue;
    if (ts < b.startMs) { if (ts > b.maxBelowStart) b.maxBelowStart = ts; }
    else if (ts < b.minAtOrAboveStart) b.minAtOrAboveStart = ts;
    if (ts <= b.endMs) { if (ts > b.maxAtOrBelowEnd) b.maxAtOrBelowEnd = ts; }
    else if (ts < b.minAboveEnd) b.minAboveEnd = ts;
  }
}

export function mergeWindowBoundaryTrackers(baseTracker, hotTracker) {
  if (!baseTracker || !hotTracker) return hotTracker || baseTracker || null;
  const baseBounds = baseTracker.bounds;
  let baseByKey = null;
  const bounds = hotTracker.bounds.map((b, i) => {
    let a = i < baseBounds.length && baseBounds[i]?.key === b.key ? baseBounds[i] : null;
    if (!a) {
      baseByKey ??= new Map(baseBounds.filter((x) => x?.key).map((x) => [x.key, x]));
      a = baseByKey.get(b.key) || null;
    }
    return a ? {
      ...b, maxBelowStart: Math.max(a.maxBelowStart, b.maxBelowStart), minAtOrAboveStart: Math.min(a.minAtOrAboveStart, b.minAtOrAboveStart),
      maxAtOrBelowEnd: Math.max(a.maxAtOrBelowEnd, b.maxAtOrBelowEnd), minAboveEnd: Math.min(a.minAboveEnd, b.minAboveEnd),
    } : { ...b };
  });
  return {
    bounds,
    hasClampedQuotaStep: Boolean(baseTracker.hasClampedQuotaStep || hotTracker.hasClampedQuotaStep),
    hasClampedSubagentStep: Boolean(baseTracker.hasClampedSubagentStep || hotTracker.hasClampedSubagentStep),
    clampedAtMs: hotTracker.clampedAtMs || baseTracker.clampedAtMs || 0,
    minClampedRawEndMs: Math.min(baseTracker.minClampedRawEndMs ?? Infinity, hotTracker.minClampedRawEndMs ?? Infinity),
    minClampedSubagentRawEndMs: Math.min(baseTracker.minClampedSubagentRawEndMs ?? Infinity, hotTracker.minClampedSubagentRawEndMs ?? Infinity),
  };
}

function windowBoundaryMatches(before, win, b, tracker, nextNowMs) {
  if (before.key !== win.key || before.label !== win.label) return false;
  if (b.isQuota && (b.subagentOnly ? tracker.hasClampedSubagentStep : tracker.hasClampedQuotaStep)) {
    const cAt = tracker.clampedAtMs;
    if (!(cAt > 0) || !(nextNowMs >= cAt) || before.endMs !== cAt || win.endMs !== nextNowMs || before.startMs > cAt) return null;
    const minRaw = b.subagentOnly ? tracker.minClampedSubagentRawEndMs : tracker.minClampedRawEndMs;
    if (win.startMs !== before.startMs && (win.startMs > before.startMs ? (b.minAtOrAboveStart < win.startMs || Math.min(nextNowMs, minRaw ?? cAt) < win.startMs) : b.maxBelowStart >= win.startMs)) return false;
    return !(win.endMs !== before.endMs && b.minAboveEnd <= win.endMs);
  }
  if (win.startMs !== before.startMs && (win.startMs > before.startMs ? b.minAtOrAboveStart < win.startMs : b.maxBelowStart >= win.startMs)) return false;
  return !(win.endMs !== before.endMs && (win.endMs > before.endMs ? b.minAboveEnd <= win.endMs : b.maxAtOrBelowEnd > win.endMs));
}

export function sameWindowBounds(previous, current, tracker, nextNowMs = 0, trackedWindows = previous) {
  if (!tracker || !Array.isArray(previous) || !Array.isArray(current) || previous.length !== current.length || !Array.isArray(trackedWindows) || tracker.bounds.length !== trackedWindows.length) return null;
  const direct = trackedWindows === previous || (trackedWindows.length === current.length && current.every((_, i) => trackedWindows[i]?.key === previous[i]?.key));
  const indexByKey = direct ? null : new Map(trackedWindows.map((w, i) => [w?.key, i]));
  for (let i = 0; i < current.length; i++) {
    const before = previous[i];
    const idx = direct ? i : indexByKey.get(before.key);
    if (idx === undefined) return null;
    const b = tracker.bounds[idx];
    if (!direct && (b.startMs !== before.startMs || b.endMs !== before.endMs)) return null;
    const m = windowBoundaryMatches(before, current[i], b, tracker, nextNowMs);
    if (m !== true) return m;
  }
  return true;
}

export function mergeCountMapInto(target, source) {
  if (source instanceof Map) for (const [k, v] of source.entries()) target.set(k, (target.get(k) || 0) + v);
}

export function collectUsageMergedKeys(baseMap, hotMap) {
  if (!baseMap?.size) return hotMap instanceof Map ? hotMap.keys() : [];
  if (!hotMap?.size) return baseMap.keys();
  const keys = new Set(baseMap.keys());
  for (const k of hotMap.keys()) keys.add(k);
  return keys;
}

function countMergedSetSize(baseSet, hotSet) {
  let n = baseSet ? baseSet.size : 0;
  if (!hotSet?.size) return n;
  if (!baseSet?.size) return hotSet.size;
  for (const cid of hotSet) if (!baseSet.has(cid)) n += 1;
  return n;
}

export function sumUsageCounters(b, h) {
  return {
    calls: (b?.calls || 0) + (h?.calls || 0),
    inputTokens: (b?.inputTokens || 0) + (h?.inputTokens || 0),
    cacheReadTokens: (b?.cacheReadTokens || 0) + (h?.cacheReadTokens || 0),
    responseTokens: (b?.responseTokens || 0) + (h?.responseTokens || 0),
    thinkingTokens: (b?.thinkingTokens || 0) + (h?.thinkingTokens || 0),
    totalTokens: (b?.totalTokens || 0) + (h?.totalTokens || 0),
    costUsd: (b?.costUsd || 0) + (h?.costUsd || 0),
    unpricedCalls: (b?.unpricedCalls || 0) + (h?.unpricedCalls || 0),
  };
}

export function mergeUsageBucketInto(target, src) {
  if (!target || !src || !(src.calls > 0)) return;
  for (const cid of src.conversationsSet) target.conversationsSet.add(cid);
  Object.assign(target, sumUsageCounters(target, src));
  target.outputTokens += src.outputTokens;
  target.savedCostUsd += src.savedCostUsd;
}

function mergeSpeedAccumulators(a, b) {
  const out = createSpeedAccumulator();
  out.tokens = (a?.tokens || 0) + (b?.tokens || 0);
  out.seconds = (a?.seconds || 0) + (b?.seconds || 0);
  out.sampleCount = (a?.sampleCount || 0) + (b?.sampleCount || 0);
  out.excludedCount = (a?.excludedCount || 0) + (b?.excludedCount || 0);
  for (const src of [a?.excludedReasons, b?.excludedReasons]) {
    if (src) for (const [k, v] of Object.entries(src)) out.excludedReasons[k] = (out.excludedReasons[k] || 0) + v;
  }
  return out;
}

export function mergeModelStatsMaps(baseMap, hotMap) {
  if (!baseMap?.size) return hotMap || new Map();
  if (!hotMap?.size) return baseMap;
  const merged = new Map(hotMap);
  for (const [key, b] of baseMap.entries()) {
    const h = hotMap.get(key);
    if (!h) { merged.set(key, b); continue; }
    const shortNameCounts = new Map(b.shortNameCounts); mergeCountMapInto(shortNameCounts, h.shortNameCounts);
    const upstreamModelCounts = new Map(b.upstreamModelCounts); mergeCountMapInto(upstreamModelCounts, h.upstreamModelCounts);
    const modelKeyCounts = new Map(b.modelKeyCounts); mergeCountMapInto(modelKeyCounts, h.modelKeyCounts);
    const anomalyByKind = { ...(b.anomalyByKind || {}) };
    if (h.anomalyByKind) for (const [ak, av] of Object.entries(h.anomalyByKind)) anomalyByKind[ak] = (anomalyByKind[ak] || 0) + av;
    merged.set(key, {
      ...b, ...sumUsageCounters(b, h), label: preferCanonicalModelGroupLabel(b.label, h.label), shortNameCounts, upstreamModelCounts, modelKeyCounts,
      fallbackModelId: b.fallbackModelId || h.fallbackModelId, outputTokens: b.outputTokens + h.outputTokens,
      ttftSumSec: (b.ttftSumSec || 0) + (h.ttftSumSec || 0), ttftSampleCount: (b.ttftSampleCount || 0) + (h.ttftSampleCount || 0),
      speedAccumulator: mergeSpeedAccumulators(b.speedAccumulator, h.speedAccumulator),
      anomalySteps: (b.anomalySteps || 0) + (h.anomalySteps || 0), anomalyCount: (b.anomalyCount || 0) + (h.anomalyCount || 0),
      anomalyDangerCount: (b.anomalyDangerCount || 0) + (h.anomalyDangerCount || 0),
      anomalyTotalDelaySec: (b.anomalyTotalDelaySec || 0) + (h.anomalyTotalDelaySec || 0), anomalyByKind,
    });
  }
  return merged;
}

export function finalizeMergedUsageBucket(b, h) {
  const c = sumUsageCounters(b, h);
  const promptTokens = c.inputTokens + c.cacheReadTokens;
  return {
    ...c, conversationsCount: countMergedSetSize(b?.conversationsSet, h?.conversationsSet),
    outputTokens: (b?.outputTokens || 0) + (h?.outputTokens || 0),
    costUsd: +c.costUsd.toFixed(2), savedCostUsd: +((b?.savedCostUsd || 0) + (h?.savedCostUsd || 0)).toFixed(2),
    cacheHitPct: promptTokens > 0 ? +((c.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
  };
}

export function cloneCongestionAccumulator(acc) {
  const perModel = new Map();
  if (!acc?.perModel) return { perModel };
  const cloneRes = (r) => ({ ...r, samples: r.samples.slice() });
  for (const [label, m] of acc.perModel.entries()) {
    const hourlyBuckets = new Map();
    for (const [hKey, hb] of m.hourlyBuckets.entries()) {
      hourlyBuckets.set(hKey, { ...hb, ttftReservoir: cloneRes(hb.ttftReservoir), speedAccumulator: mergeSpeedAccumulators(hb.speedAccumulator, null) });
    }
    perModel.set(label, { ...m, shortNameCounts: new Map(m.shortNameCounts), upstreamModelCounts: new Map(m.upstreamModelCounts), modelKeyCounts: new Map(m.modelKeyCounts), ttftReservoir: cloneRes(m.ttftReservoir), hourlyBuckets });
  }
  return { perModel };
}

export function extractTopConversationIds(perConvMap, maxItems = MAX_TOP_CONVERSATIONS_LIMIT) {
  if (!perConvMap?.size) return [];
  return Array.from(perConvMap.values()).filter((c) => c.totalTokens > 0 || c.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems).map((c) => c.cascadeId);
}

export function finalizeMergedTopConversations(baseConvMap, baseTopIds, hotConvMap, maxItems = MAX_TOP_CONVERSATIONS_LIMIT) {
  if (!baseConvMap?.size) return finalizeTopConversationsMap(hotConvMap || new Map(), maxItems);
  const merged = new Map();
  for (const cid of new Set([...(baseTopIds || []), ...(hotConvMap instanceof Map ? hotConvMap.keys() : [])])) {
    const b = baseConvMap.get(cid);
    const h = hotConvMap?.get(cid);
    if (b && h) {
      merged.set(cid, { ...b, ...sumUsageCounters(b, h), title: b.title || h.title, lastTimestampMs: Math.max(b.lastTimestampMs || 0, h.lastTimestampMs || 0), perModelStats: mergeModelStatsMaps(b.perModelStats, h.perModelStats) });
    } else if (b || h) merged.set(cid, b || h);
  }
  return finalizeTopConversationsMap(merged, maxItems);
}

export function finalizeMergedTopWorkspaces(baseWsMap, hotWsMap, maxItems = MAX_TOP_WORKSPACES_LIMIT) {
  if (!baseWsMap?.size || !hotWsMap?.size) return finalizeTopWorkspacesMap(baseWsMap?.size ? baseWsMap : hotWsMap || new Map(), maxItems);
  const merged = new Map();
  for (const key of collectUsageMergedKeys(baseWsMap, hotWsMap)) {
    const b = baseWsMap.get(key);
    const h = hotWsMap.get(key);
    if (!b || !h) { merged.set(key, b || h); continue; }
    const useHot = (h.lastTimestampMs || 0) >= (b.lastTimestampMs || 0);
    merged.set(key, {
      ...b, ...sumUsageCounters(b, h), sessionIds: { size: countMergedSetSize(b.sessionIds, h.sessionIds) },
      lastTimestampMs: useHot ? h.lastTimestampMs : b.lastTimestampMs,
      latestCascadeId: useHot ? h.latestCascadeId || b.latestCascadeId || '' : b.latestCascadeId || '',
      perModelStats: mergeModelStatsMaps(b.perModelStats, h.perModelStats),
    });
  }
  return finalizeTopWorkspacesMap(merged, maxItems);
}

export function formatMergedUsageCycleSummary(fin) {
  return { calls: fin.calls, tokens: fin.totalTokens, inputTokens: fin.inputTokens, cacheReadTokens: fin.cacheReadTokens, outputTokens: fin.outputTokens, costUsd: fin.costUsd, unpricedCalls: fin.unpricedCalls };
}

export function mergeUsageSourceStats(baseMap, hotMap) {
  const out = [];
  for (const k of collectUsageMergedKeys(baseMap, hotMap)) {
    const b = baseMap?.get(k);
    const h = hotMap?.get(k);
    const c = sumUsageCounters(b, h);
    if (c.totalTokens <= 0 && c.calls <= 0) continue;
    out.push({ name: (b || h).name, ...c, costUsd: +c.costUsd.toFixed(2), models: finalizeModelBreakdownMap(mergeModelStatsMaps(b?.perModelStats, h?.perModelStats)) });
  }
  return out.sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
}

export function nextUsageSnapshotRevision() {
  return ++usageSnapshotRevisionSeq;
}

export const CONGESTION_MODEL_TTFT_SAMPLES = 256;
export const CONGESTION_HOUR_TTFT_SAMPLES = 64;
const CONGESTION_MAX_MODEL_KEYS = 16;
const CONGESTION_SEVERE_ANOMALY_KINDS = new Set([
  'rate_limit',
  'timeout',
  'capacity',
  'disconnect',
  'upstream',
  'auth_or_model',
  'error',
]);

function roundCongestionSec(value) {
  return Number.isFinite(value) ? +value.toFixed(2) : null;
}

export function createTtftReservoir(maxSamples = CONGESTION_MODEL_TTFT_SAMPLES) {
  const cap = Math.max(1, Math.floor(Number(maxSamples) || CONGESTION_MODEL_TTFT_SAMPLES));
  return {
    cap,
    samples: [],
    count: 0,
    sum: 0,
    rngState: 0x9e3779b9,
  };
}

export function pushTtftSample(reservoir, value) {
  if (!reservoir || !Number.isFinite(value) || value < 0) return;
  const idx = reservoir.count;
  reservoir.count += 1;
  reservoir.sum += value;
  if (reservoir.samples.length < reservoir.cap) {
    reservoir.samples.push(value);
    return;
  }
  // 确定性 Algorithm R 水塘采样：严格将样本缓冲锁定在 O(cap)，且跨次聚合结果可复现
  reservoir.rngState = (Math.imul(reservoir.rngState, 1664525) + 1013904223) >>> 0;
  const slot = reservoir.rngState % (idx + 1);
  if (slot < reservoir.cap) {
    reservoir.samples[slot] = value;
  }
}

export function computeSortedQuantile(sortedValues, q) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const n = sortedValues.length;
  const clampedQ = Math.max(0, Math.min(1, Number(q) || 0));
  const pos = (n - 1) * clampedQ;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const val =
    lo === hi
      ? sortedValues[lo]
      : sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
  return roundCongestionSec(val);
}

export function computeReservoirQuantiles(reservoir) {
  if (!reservoir || reservoir.count <= 0 || reservoir.samples.length === 0) {
    return { p50: null, p90: null, avg: null, count: 0 };
  }
  const sorted = reservoir.samples.slice().sort((a, b) => a - b);
  return {
    p50: computeSortedQuantile(sorted, 0.5),
    p90: computeSortedQuantile(sorted, 0.9),
    avg: roundCongestionSec(reservoir.sum / reservoir.count),
    count: reservoir.count,
  };
}

function isValidCongestionTtftStep(st) {
  return Boolean(
    st &&
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isFailedAttemptStep &&
      st.measurementVersion === MEASUREMENT_VERSION &&
      st.isComplete &&
      Number.isFinite(st.totalDurationSec) &&
      Number.isFinite(st.nativeTtftSec) &&
      st.nativeTtftSec >= 0 &&
      st.nativeTtftSec <= st.totalDurationSec + 0.01
  );
}

function extractCongestionAnomalyStats(st) {
  const anomaly = st?.anomaly;
  if (!anomaly || !(Number(anomaly.count) > 0)) {
    const failedByReason = st?.speedReason === 'error' || st?.speedReason === 'interrupted';
    if (failedByReason) {
      return { severeAnomalyCount: 1, rateLimitCount: 0 };
    }
    return { severeAnomalyCount: 0, rateLimitCount: 0 };
  }

  const totalCount = Math.max(0, Math.floor(Number(anomaly.count)));
  let rateLimitCount = 0;
  let severeAnomalyCount = 0;

  if (anomaly.kinds && typeof anomaly.kinds === 'object') {
    rateLimitCount = Math.max(0, Math.floor(Number(anomaly.kinds.rate_limit || 0)));
    for (const [k, v] of Object.entries(anomaly.kinds)) {
      const n = Math.max(0, Math.floor(Number(v || 0)));
      if (n > 0 && CONGESTION_SEVERE_ANOMALY_KINDS.has(k)) {
        severeAnomalyCount += n;
      }
    }
    if (
      severeAnomalyCount === 0 &&
      (st?.isFailedAttemptStep || anomaly.severity === 'danger') &&
      anomaly.primaryKind !== 'canceled'
    ) {
      severeAnomalyCount = totalCount;
    }
  } else {
    if (anomaly.primaryKind === 'rate_limit') {
      rateLimitCount = totalCount;
    }
    if (
      CONGESTION_SEVERE_ANOMALY_KINDS.has(anomaly.primaryKind) ||
      ((st?.isFailedAttemptStep || anomaly.severity === 'danger') &&
        anomaly.primaryKind !== 'canceled')
    ) {
      severeAnomalyCount = totalCount;
    }
  }

  return { severeAnomalyCount, rateLimitCount };
}

export { computeModelHourlyCongestionScore };

export function createModelCongestionAccumulator() {
  return {
    perModel: new Map(),
  };
}

export function accumulateStepIntoCongestion(acc, st, mInfo, tMs = 0) {
  if (!acc || !st || typeof st !== 'object') return;
  if (st.isCompactionStep || st.isImageGenStep) return;

  const stepMs =
    Number(tMs) > 0 ? Number(tMs) : Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  if (!(stepMs > 0)) return;

  const anomalyStats = extractCongestionAnomalyStats(st);
  const isFailed = Boolean(st.isFailedAttemptStep);
  if (isFailed && anomalyStats.severeAnomalyCount <= 0 && anomalyStats.rateLimitCount <= 0) return;

  const rawKey = typeof st.modelKey === 'string' ? st.modelKey.trim() : '';
  const hasKnownModel = Boolean(
    (rawKey && rawKey !== 'unknown') || (mInfo?.modelId && mInfo.modelId !== 'unknown')
  );
  if (isFailed && !hasKnownModel) return;

  const rawBaseLabel = String(mInfo?.baseLabel || mInfo?.label || rawKey || 'Unknown').trim();
  const groupKey = getCanonicalModelGroupKey(rawBaseLabel) || rawBaseLabel;
  let mAgg = acc.perModel.get(groupKey);
  if (!mAgg) {
    mAgg = {
      label: rawBaseLabel,
      baseLabel: rawBaseLabel,
      shortName: mInfo?.shortName || rawBaseLabel,
      shortNameCounts: new Map(),
      fallbackModelId:
        mInfo?.modelId && mInfo.modelId !== 'unknown'
          ? formatUpstreamModelId(mInfo.modelId, mInfo)
          : '',
      upstreamModelCounts: new Map(),
      family: mInfo?.family || 'Other',
      modelKeyCounts: new Map(),
      calls: 0,
      ttftReservoir: createTtftReservoir(CONGESTION_MODEL_TTFT_SAMPLES),
      severeAnomalyCount: 0,
      rateLimitCount: 0,
      hourlyBuckets: new Map(),
    };
    acc.perModel.set(groupKey, mAgg);
  }
  const preferredLabel = preferCanonicalModelGroupLabel(mAgg.label, rawBaseLabel);
  mAgg.label = preferredLabel;
  mAgg.baseLabel = preferredLabel;

  if (mInfo?.shortName) {
    mAgg.shortNameCounts.set(mInfo.shortName, (mAgg.shortNameCounts.get(mInfo.shortName) || 0) + 1);
  }
  if (st.responseModel) {
    const formattedResp = formatUpstreamModelId(st.responseModel, mInfo);
    if (formattedResp) {
      mAgg.upstreamModelCounts.set(
        formattedResp,
        (mAgg.upstreamModelCounts.get(formattedResp) || 0) + 1
      );
    }
  }
  const effectiveKey = rawKey && rawKey !== 'unknown' ? rawKey : mInfo?.modelId || '';
  if (
    effectiveKey &&
    effectiveKey !== 'unknown' &&
    (mAgg.modelKeyCounts.has(effectiveKey) || mAgg.modelKeyCounts.size < CONGESTION_MAX_MODEL_KEYS)
  ) {
    mAgg.modelKeyCounts.set(effectiveKey, (mAgg.modelKeyCounts.get(effectiveKey) || 0) + 1);
  }

  const validTtft = isValidCongestionTtftStep(st);
  const hourIdx = new Date(stepMs).getHours();
  let hBucket = mAgg.hourlyBuckets.get(hourIdx);
  if (!hBucket) {
    hBucket = {
      hour: hourIdx,
      calls: 0,
      ttftReservoir: createTtftReservoir(CONGESTION_HOUR_TTFT_SAMPLES),
      speedAccumulator: createSpeedAccumulator(),
      rateLimitCount: 0,
      severeAnomalyCount: 0,
    };
    mAgg.hourlyBuckets.set(hourIdx, hBucket);
  }

  mAgg.calls += 1;
  hBucket.calls += 1;

  if (anomalyStats.severeAnomalyCount > 0) {
    mAgg.severeAnomalyCount += anomalyStats.severeAnomalyCount;
    hBucket.severeAnomalyCount += anomalyStats.severeAnomalyCount;
  }
  if (anomalyStats.rateLimitCount > 0) {
    mAgg.rateLimitCount += anomalyStats.rateLimitCount;
    hBucket.rateLimitCount += anomalyStats.rateLimitCount;
  }
  if (isFailed) return;

  if (validTtft) {
    pushTtftSample(mAgg.ttftReservoir, st.nativeTtftSec);
    pushTtftSample(hBucket.ttftReservoir, st.nativeTtftSec);
  }
  accumulateSpeed(hBucket.speedAccumulator, st);
}

export function finalizeModelCongestion(acc) {
  if (!acc || !acc.perModel) {
    return { modelCongestion: [] };
  }

  const modelCongestion = Array.from(acc.perModel.values())
    .filter((m) => m.calls > 0 && m.hourlyBuckets.size > 0)
    .sort((a, b) => b.calls - a.calls || String(a.label).localeCompare(String(b.label)))
    .map((m) => {
      const primaryShortName = resolvePrimaryShortName(m.shortNameCounts, m.shortName);
      const sortedUpstream = Array.from(m.upstreamModelCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([name]) => name);
      const primaryUpstream =
        sortedUpstream.length > 0
          ? sortedUpstream[0]
          : m.fallbackModelId || primaryShortName || m.label;
      const sortedKeys = Array.from(m.modelKeyCounts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k]) => k);

      const modelQ = computeReservoirQuantiles(m.ttftReservoir);
      const baselineTtftSec = modelQ.p50 ?? modelQ.avg;
      const baselineP90TtftSec = modelQ.p90;
      const baselineSamples = modelQ.count;

      const hourly = Array.from(m.hourlyBuckets.values())
        .filter((b) => b.calls > 0)
        .sort((a, b) => a.hour - b.hour)
        .map((b) => {
          const hq = computeReservoirQuantiles(b.ttftReservoir);
          const finishedSpeed = finishSpeed(b.speedAccumulator);
          const avgTps = roundMetric(finishedSpeed.avgTokPerSec);
          const anomalyRatePct =
            b.calls > 0 ? +((b.severeAnomalyCount / b.calls) * 100).toFixed(1) : 0;
          const congestionScore = computeModelHourlyCongestionScore({
            calls: b.calls,
            ttftSamples: hq.count,
            p50TtftSec: hq.p50,
            avgTtftSec: hq.avg,
            p90TtftSec: hq.p90,
            baselineTtftSec,
            baselineSamples,
            rateLimitCount: b.rateLimitCount,
            severeAnomalyCount: b.severeAnomalyCount,
          });
          return {
            hour: b.hour,
            calls: b.calls,
            ttftSamples: hq.count,
            p50TtftSec: hq.p50,
            p90TtftSec: hq.p90,
            avgTtftSec: hq.avg,
            avgTps,
            speedTokens: finishedSpeed.tokens,
            speedSeconds: +finishedSpeed.seconds.toFixed(6),
            rateLimitCount: b.rateLimitCount,
            severeAnomalyCount: b.severeAnomalyCount,
            anomalyRatePct,
            congestionScore,
          };
        });

      return {
        label: m.label,
        baseLabel: m.baseLabel,
        shortName: primaryShortName,
        upstreamName: primaryUpstream,
        upstreamModels: sortedUpstream,
        family: m.family,
        modelKey: sortedKeys[0] || '',
        modelKeys: sortedKeys,
        calls: m.calls,
        baselineTtftSec,
        baselineP90TtftSec,
        baselineSamples,
        rateLimitCount: m.rateLimitCount,
        severeAnomalyCount: m.severeAnomalyCount,
        hourly,
      };
    });

  return { modelCongestion };
}

export function accumulateFailedAttemptIntoCongestionIfInWindow({
  congestionAcc,
  windowBounds,
  st,
  entryOwner,
  selectedWindow,
  weekStartMs,
  cycleStartFallbackMs,
  effectiveCyclePool,
  isCustomWeeklyMode,
  normalizedQuotaAccount,
  nowMs,
  resolveStepModel,
  poolCycleBuckets,
  poolByModel,
  hasDedicatedCarbonPool,
  hasDedicatedArgonPool,
  entryBillingCtx,
}) {
  if (!st?.anomaly || !(Number(st.anomaly.count) > 0)) return;
  const fMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  if (!(fMs > 0)) return;
  // 失败请求只影响拥堵统计，即使在配额窗口内也按发起时间判断是否过期。
  recordStepWindowBoundaries(windowBounds, fMs, fMs, 0, false);
  let inSelFailed = false;
  let fInfo = null;
  if (selectedWindow.key === 'all') {
    inSelFailed = true;
  } else if (selectedWindow.key === 'cycle') {
    if (fMs <= nowMs) {
      const fOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
      const incQuota =
        normalizedQuotaAccount === null
          ? false
          : normalizedQuotaAccount === '' || fOwner === ''
            ? true
            : fOwner === normalizedQuotaAccount;
      fInfo = resolveStepModel(st);
      const fPool = resolveStepPoolAssignment(
        st,
        fInfo,
        poolCycleBuckets,
        poolByModel,
        hasDedicatedCarbonPool,
        hasDedicatedArgonPool,
        entryBillingCtx
      );
      const effStart = fPool.bucket ? fPool.bucket.startWkMs : cycleStartFallbackMs;
      const inCyc = isCustomWeeklyMode ? fMs >= weekStartMs : incQuota && fMs >= effStart;
      inSelFailed = inCyc && (effectiveCyclePool === 'all' || fPool.poolKey === effectiveCyclePool);
    }
  } else {
    inSelFailed = fMs >= selectedWindow.startMs && fMs <= selectedWindow.endMs;
  }
  if (inSelFailed) {
    fInfo ??= resolveStepModel(st);
    accumulateStepIntoCongestion(congestionAcc, st, fInfo, fMs);
  }
}
