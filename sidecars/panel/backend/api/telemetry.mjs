/** @fileoverview API 遥测显示投影、首次加载版本、显示缓存和重建/配额日志动作。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { isPromptCacheAutoCompactActive } from '../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheAutoCompactStatus,
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../../shared/telemetry-display-rules.mjs';
import { dispatchLocalPromptCacheCompactViaLsRpc } from '../upstream/rpc.mjs';
import { execFile } from 'node:child_process';
import {
  buildEndpointErrorResponse,
  clearRemoteEndpointCaches,
  clearRuntimeCaches,
  resolveActionEndpoint,
  trackEndpointRequestEnd,
  trackEndpointRequestStart,
} from '../upstream/endpoints.mjs';
import {
  buildTelemetryPayload,
  clearTelemetryBuilderMemo,
  inFlightRequests,
} from '../telemetry/service.mjs';
import { projectDisplayStep, resolveDisplayStepTransition } from '../telemetry/steps.mjs';
import { buildSlimSparklineSteps } from '../telemetry/views.mjs';
import { clearScannerRuntimeMemos, collectAuthoritativeLiveCascadeIds } from '../scanner/scan-conversations.mjs';
import { cloudSyncState, getCloudStatus } from '../pricing/catalog.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import { getQuotaReservationLogSnapshot } from '../quota/reservation-tracker.mjs';
import { isDeepStrictEqual } from 'node:util';
import { isLocalBackgroundRebuildActive } from '../scanner/background-drain.mjs';
import { loadSettings } from '../settings/store.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { randomUUID } from 'node:crypto';
import { scheduleSidecarRestart, syncCloudCatalog } from '../updater/plugin-updater.mjs';
import { syncFxRates } from '../pricing/fx-rates.mjs';
import { buildDisplayListPatch, requestedDisplayPatch, resolveDisplayListEntry } from './display-lists.mjs';

export const bootBundleVersion = computeRuntimeCodeVersion();

const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

function sanitizePositiveFiniteMs(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 && num <= MAX_SAFE_DATE_MS ? Math.floor(num) : 0;
}

const MAX_DISPLAY_STEP_CACHE_ENTRIES = 8;
const MAX_DISPLAY_STEP_CACHE_TOTAL_STEPS = 12000;
const MAX_DISPLAY_STEP_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_DISPLAY_SERIALIZED_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_DISPLAY_SINGLE_ENTRY_BYTES = 2 * 1024 * 1024;
const displayStepsCache = new Map();
const displayConversationLists = new Map();
const displayAgentSummaries = new Map();
const displayRankings = new Map();
const displayEndpointGenByKey = new Map();
let displayEndpointGenSeq = 0;

function resolveDisplayEndpointGeneration(endpoint, isRemote) {
  const key = String(endpoint?.id || LOCAL_ENDPOINT_ID);
  const sig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  const prev = displayEndpointGenByKey.get(key);
  if (prev && prev.sig === sig) return prev.gen;
  const gen = ++displayEndpointGenSeq;
  displayEndpointGenByKey.set(key, { sig, gen });
  return gen;
}

function countProjectedDisplaySteps(stepLists) {
  let total = 0;
  for (const list of stepLists || []) {
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

function endpointPrefixOfCacheKey(k) {
  const str = String(k || '');
  const sep = str.indexOf('::');
  return sep >= 0 ? str.slice(0, sep) : str;
}

function pruneBoundedEndpointCache(cacheMap, maxEntries, maxWeight, getWeight, { preserveLastPerEndpoint = true } = {}) {
  let totalWeight = 0;
  const endpointEntryCounts = new Map();
  for (const [k, rec] of cacheMap.entries()) {
    totalWeight += Number(getWeight(rec) || 0);
    const ep = endpointPrefixOfCacheKey(k);
    endpointEntryCounts.set(ep, (endpointEntryCounts.get(ep) || 0) + 1);
  }
  while (cacheMap.size > maxEntries) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = cacheMap.get(oldestKey);
    cacheMap.delete(oldestKey);
    totalWeight -= Number(getWeight(evicted) || 0);
    const ep = endpointPrefixOfCacheKey(oldestKey);
    endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
  }
  if (totalWeight > maxWeight) {
    for (const key of Array.from(cacheMap.keys())) {
      if (totalWeight <= maxWeight) break;
      const ep = endpointPrefixOfCacheKey(key);
      if (preserveLastPerEndpoint && (endpointEntryCounts.get(ep) || 0) <= 1) continue;
      const evicted = cacheMap.get(key);
      cacheMap.delete(key);
      totalWeight -= Number(getWeight(evicted) || 0);
      endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
    }
  }
}

function cacheProjectedSteps(key, entry, previous, patch, body) {
  // 完整响应字节数是投影的上界。差量仅加新增数据，接近上限时才重新精确计量。
  entry.byteLen = patch ? previous.byteLen + Buffer.byteLength(JSON.stringify(patch)) : Buffer.byteLength(body);
  if (entry.byteLen > MAX_DISPLAY_STEP_CACHE_BYTES) entry.byteLen = Buffer.byteLength(JSON.stringify(entry.steps));
  displayStepsCache.delete(key);
  if (entry.byteLen > MAX_DISPLAY_STEP_CACHE_BYTES) return;
  displayStepsCache.set(key, entry);
  pruneBoundedEndpointCache(displayStepsCache, MAX_DISPLAY_STEP_CACHE_ENTRIES, MAX_DISPLAY_STEP_CACHE_TOTAL_STEPS, (rec) => rec?.stepCount, { preserveLastPerEndpoint: true });
  pruneBoundedEndpointCache(displayStepsCache, MAX_DISPLAY_STEP_CACHE_ENTRIES, MAX_DISPLAY_STEP_CACHE_BYTES, rec => rec.byteLen, { preserveLastPerEndpoint: false });
}

function pruneSerializedDisplayCache(cacheMap) {
  pruneBoundedEndpointCache(cacheMap, MAX_DISPLAY_STEP_CACHE_ENTRIES, MAX_DISPLAY_SERIALIZED_CACHE_BYTES, (rec) => rec?.byteLen, { preserveLastPerEndpoint: false });
}

function makeWeakObjRef(val) {
  return val && typeof val === 'object' ? new WeakRef(val) : val;
}

function sameWeakObjRef(ref, val) {
  if (val && typeof val === 'object') {
    return ref instanceof WeakRef && ref.deref() === val;
  }
  return ref === val;
}

function stripAgentRecentSteps(agent) {
  if (!agent || typeof agent !== 'object') return agent;
  if (!Object.prototype.hasOwnProperty.call(agent, 'recentSteps')) return agent;
  const { recentSteps: _ignored, ...summary } = agent;
  return summary;
}

function resolveDisplayAgentSummariesCache(endpointKey, payload, rawAgents, endpointGen, allowCacheWrite, patches) {
  const active = payload?.activeConversation;
  if (!active || !Array.isArray(active.agents)) return null;
  const cacheKey = `${endpointKey}::${active.cascadeId || '__empty__'}`;
  const scope = [
    endpointKey,
    endpointGen,
    payload.account?.status,
    payload.account?.email || payload.account?.name || '',
    active.cascadeId || '',
  ];
  const previous = displayAgentSummaries.get(cacheKey);
  if (
    previous &&
    isDeepStrictEqual(scope, previous.scope) &&
    rawAgents &&
    sameWeakObjRef(previous.rawAgentsRef, rawAgents)
  ) {
    displayAgentSummaries.delete(cacheKey);
    displayAgentSummaries.set(cacheKey, previous);
    return previous;
  }
  const summaries = active.agents.map(stripAgentRecentSteps);
  const json = JSON.stringify(summaries);
  const byteLen = Buffer.byteLength(json, 'utf8');
  const entry = previous && isDeepStrictEqual(scope, previous.scope) && previous.json === json
    ? { ...previous, rawAgentsRef: makeWeakObjRef(rawAgents) }
    : { scope, json, byteLen, revision: randomUUID(), rawAgentsRef: makeWeakObjRef(rawAgents) };
  if (patches && previous && entry.revision !== previous.revision &&
      byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES && isDeepStrictEqual(scope, previous.scope)) {
    entry.patch = buildDisplayListPatch(previous, entry, 'agents');
    if (entry.patch) entry.byteLen += Buffer.byteLength(JSON.stringify(entry.patch));
  }
  if (allowCacheWrite && entry.byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES) {
    displayAgentSummaries.delete(cacheKey);
    displayAgentSummaries.set(cacheKey, entry);
    pruneSerializedDisplayCache(displayAgentSummaries);
  } else if (allowCacheWrite) {
    displayAgentSummaries.delete(cacheKey);
  }
  return entry;
}

function resolveDisplayRankingsCache(endpointKey, payload, endpointGen = 0, allowCacheWrite = true) {
  const cons = payload?.consumption;
  if (!cons || typeof cons !== 'object') return null;
  const sel = cons.selectedRange || {};
  const customTag = sel.key === 'custom' ? `::${Number(sel.startMs) || 0}::${Number(sel.endMs) || 0}` : '';
  const cacheKey = `${endpointKey}::${String(sel.key || 'all')}::${String(sel.pool || 'all')}${customTag}`;
  const scope = [
    endpointKey,
    endpointGen,
    payload.account?.status,
    payload.account?.email || payload.account?.name || '',
    sel.key || '',
    sel.pool || '',
    customTag,
  ];
  const previous = displayRankings.get(cacheKey);
  if (
    previous &&
    isDeepStrictEqual(scope, previous.scope) &&
    sameWeakObjRef(previous.topConversationsRef, cons.topConversations) &&
    sameWeakObjRef(previous.topWorkspacesRef, cons.topWorkspaces) &&
    sameWeakObjRef(previous.modelCongestionRef, cons.modelCongestion) &&
    sameWeakObjRef(previous.modelBreakdownRef, payload.modelBreakdown)
  ) {
    displayRankings.delete(cacheKey);
    displayRankings.set(cacheKey, previous);
    return previous;
  }
  const json = JSON.stringify({
    topConversations: cons.topConversations,
    topWorkspaces: cons.topWorkspaces,
    modelCongestion: cons.modelCongestion,
    modelBreakdown: payload.modelBreakdown,
  });
  const byteLen = Buffer.byteLength(json, 'utf8');
  const refs = {
    topConversationsRef: makeWeakObjRef(cons.topConversations),
    topWorkspacesRef: makeWeakObjRef(cons.topWorkspaces),
    modelCongestionRef: makeWeakObjRef(cons.modelCongestion),
    modelBreakdownRef: makeWeakObjRef(payload.modelBreakdown),
  };
  const entry = previous && isDeepStrictEqual(scope, previous.scope) && previous.json === json
    ? { ...previous, ...refs }
    : { scope, json, byteLen, revision: randomUUID(), ...refs };
  if (allowCacheWrite && byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES) {
    displayRankings.delete(cacheKey);
    displayRankings.set(cacheKey, entry);
    pruneSerializedDisplayCache(displayRankings);
  } else if (byteLen > MAX_DISPLAY_SINGLE_ENTRY_BYTES) {
    displayRankings.delete(cacheKey);
  }
  return entry;
}

function clearDisplayProjectionCachesForEndpoint(endpointId) {
  const ep = String(endpointId || LOCAL_ENDPOINT_ID);
  displayEndpointGenByKey.delete(ep);
  displayConversationLists.delete(ep);
  const prefix = `${ep}::`;
  for (const map of [displayStepsCache, displayAgentSummaries, displayRankings, displayUsageHistories]) {
    for (const key of Array.from(map.keys())) {
      if (key === ep || key.startsWith(prefix)) {
        map.delete(key);
      }
    }
  }
}

function projectDisplayTelemetry(payload, requestedRevision, { omitSteps = false, displayDelta = false, endpointGen = 0, allowCacheWrite = true, pending } = {}) {
  const active = payload?.activeConversation;
  if (!active || typeof active !== 'object') {
    return omitSteps ? { ...payload, stepsOmitted: true } : payload;
  }
  const agents = Array.isArray(active.agents) ? active.agents : [];
  if (omitSteps) {
    const sparklineSteps = buildSlimSparklineSteps(active);
    return {
      ...payload,
      stepsOmitted: true,
      activeConversation: {
        ...active,
        recentSteps: undefined,
        ...(sparklineSteps.length > 0 ? { sparklineSteps } : {}),
        agents: agents.map((agent) =>
          Object.prototype.hasOwnProperty.call(agent, 'recentSteps')
            ? { ...agent, recentSteps: undefined }
            : agent
        ),
      },
    };
  }
  const endpointKey = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  const sourceSteps = [active.recentSteps, ...agents.map((agent) => agent.recentSteps)];
  let projected;
  let revision;
  let stepPatch = null;
  if (typeof requestedRevision === 'string') {
    const cacheKey = `${endpointKey}::${active.cascadeId || '__empty__'}`;
    const scope = [
      endpointKey,
      endpointGen,
      payload.account?.status,
      payload.account?.email || payload.account?.name || '',
      active.cascadeId,
      ...agents.flatMap((agent) => [agent?.agentId || '', agent?.cascadeId || '']),
    ];
    const previous = displayStepsCache.get(cacheKey);
    const compatiblePrevious = previous && isDeepStrictEqual(scope, previous.scope) ? previous : null;
    const resolved = resolveDisplayStepTransition(compatiblePrevious, sourceSteps, active, agents, {
      requestedRevision,
      displayDelta,
    });
    if (resolved.reused) {
      ({ revision, steps: projected } = compatiblePrevious);
      stepPatch = resolved.stepPatch;
      if (allowCacheWrite) {
        compatiblePrevious.sources = sourceSteps.map((steps) => (steps ? new WeakRef(steps) : undefined));
        displayStepsCache.delete(cacheKey);
        displayStepsCache.set(cacheKey, compatiblePrevious);
      }
    } else {
      revision = randomUUID();
      projected = resolved.projected;
      stepPatch = resolved.stepPatch;
      if (allowCacheWrite) {
        pending.commit = body => cacheProjectedSteps(cacheKey, {
          scope,
          steps: projected,
          stepCount: resolved.totalSteps ?? countProjectedDisplaySteps(projected),
          revision,
          sources: sourceSteps.map((steps) => (steps ? new WeakRef(steps) : undefined)),
          transition: resolved.transition,
        }, compatiblePrevious, stepPatch, body);
      }
    }
  }
  projected ||= sourceSteps.map((steps) => steps?.map(projectDisplayStep));
  const stepsUnchanged = revision !== undefined && requestedRevision === revision;
  const omitProjectedSteps = stepsUnchanged || Boolean(stepPatch);
  return {
    ...payload,
    ...(displayDelta && stepPatch ? { displayDelta: 1 } : {}),
    ...(revision ? { stepRevision: revision, stepsUnchanged } : {}),
    ...(stepPatch ? { stepPatch } : {}),
    activeConversation: {
      ...active,
      recentSteps: omitProjectedSteps ? undefined : projected[0],
      agents: agents.map((agent, index) => projected[index + 1]
        ? { ...agent, recentSteps: omitProjectedSteps ? undefined : projected[index + 1] }
        : agent),
    },
  };
}

const displayUsageHistories = new Map();

function resolveUsageDisplayHistoryCache(key, cons, scope, patches, allowCacheWrite) {
  if (!cons || typeof cons !== 'object') return null;
  const trendSeries = Array.isArray(cons.trendSeries) ? cons.trendSeries : null;
  const monthlySeries = Array.isArray(cons.monthlySeries) ? cons.monthlySeries : null;
  const sourcesBreakdown = Array.isArray(cons.sourcesBreakdown) ? cons.sourcesBreakdown : null;
  const cached = displayUsageHistories.get(key);
  const previous = cached?.scope === scope ? cached : null;
  let entry = previous;
  const sameRefs = Boolean(
    previous &&
      previous.trendSeries === trendSeries &&
      previous.monthlySeries === monthlySeries &&
      previous.sourcesBreakdown === sourcesBreakdown
  );
  if (!sameRefs) {
    const json = JSON.stringify({
      trendSeries,
      monthlySeries,
      sourcesBreakdown,
    });
    if (previous?.json === json) {
      entry = {
        ...previous,
        trendSeries,
        monthlySeries,
        sourcesBreakdown,
      };
    } else {
      entry = {
        scope,
        json,
        revision: randomUUID(),
        trendSeries,
        monthlySeries,
        sourcesBreakdown,
      };
      entry.byteLen = Buffer.byteLength(json);
      if (patches && previous && entry.byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES) {
        entry.patch = buildDisplayListPatch(previous, entry, 'trend');
        if (entry.patch) entry.byteLen += Buffer.byteLength(JSON.stringify(entry.patch));
      }
    }
  }
  if (allowCacheWrite) {
    displayUsageHistories.delete(key);
    if (entry.byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES) displayUsageHistories.set(key, entry);
    pruneSerializedDisplayCache(displayUsageHistories);
  }
  return entry;
}

function serializeDisplayTelemetry(
  payload,
  requestedListRevision,
  requestedUsageDisplayRevision,
  {
    displayDelta = false,
    listPatches = false,
    requestedAgentRevision = undefined,
    requestedRankRevision = undefined,
    rawAgentsRef = null,
    endpointGen = 0,
    allowCacheWrite = true,
  } = {}
) {
  const negotiateList =
    typeof requestedListRevision === 'string' && Array.isArray(payload.conversations);
  const negotiateUsage =
    typeof requestedUsageDisplayRevision === 'string' &&
    Boolean(payload.consumption && typeof payload.consumption === 'object');
  const negotiateAgents =
    displayDelta &&
    typeof requestedAgentRevision === 'string' &&
    Boolean(payload.activeConversation && Array.isArray(payload.activeConversation.agents));
  const negotiateRankings =
    displayDelta &&
    typeof requestedRankRevision === 'string' &&
    Boolean(payload.consumption && typeof payload.consumption === 'object');
  if (!negotiateList && !negotiateUsage && !displayDelta) {
    return JSON.stringify(payload);
  }
  const key = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  let projectedPayload = displayDelta ? { ...payload, displayDelta: 1 } : payload;
  let list = null;
  let conversationsUnchanged = false;

  const patches = displayDelta && listPatches && allowCacheWrite;
  const scope = JSON.stringify([endpointGen, payload.account?.status, payload.account?.email || payload.account?.name]);
  if (negotiateList) {
    list = resolveDisplayListEntry(displayConversationLists.get(key), scope, payload.conversations, patches);
    if (allowCacheWrite) {
      displayConversationLists.delete(key);
      if (list.byteLen <= MAX_DISPLAY_SINGLE_ENTRY_BYTES) displayConversationLists.set(key, list);
      pruneSerializedDisplayCache(displayConversationLists);
    }
    conversationsUnchanged = requestedListRevision === list.revision;
  }

  let nextConsumption = projectedPayload.consumption;
  let consumptionCloned = false;
  const ensureMutableConsumption = () => {
    if (!consumptionCloned) {
      nextConsumption = { ...projectedPayload.consumption };
      consumptionCloned = true;
    }
    return nextConsumption;
  };

  if (negotiateUsage) {
    const sel = payload.consumption?.selectedRange || {};
    const customTag = sel.key === 'custom' ? `::${Number(sel.startMs) || 0}::${Number(sel.endMs) || 0}` : '';
    const usageHistKey = `${key}::${String(sel.key || 'all')}::${String(sel.pool || 'all')}${customTag}`;
    const usageHistScope = JSON.stringify([endpointGen, payload.account?.status, payload.account?.email || payload.account?.name, sel.key || '', sel.pool || '', customTag]);
    const usageHist = resolveUsageDisplayHistoryCache(usageHistKey, payload.consumption, usageHistScope, patches, allowCacheWrite);
    if (usageHist) {
      const usageDisplayUnchanged = requestedUsageDisplayRevision === usageHist.revision;
      const trendSeriesPatch = requestedDisplayPatch(usageHist, requestedUsageDisplayRevision, patches);
      if (trendSeriesPatch) ensureMutableConsumption().trendSeries = undefined;
      if (usageDisplayUnchanged) {
        const cons = ensureMutableConsumption();
        cons.trendSeries = undefined;
        cons.monthlySeries = undefined;
        cons.sourcesBreakdown = undefined;
      }
      projectedPayload = {
        ...projectedPayload,
        usageDisplayRevision: usageHist.revision,
        usageDisplayUnchanged,
        ...(trendSeriesPatch ? { trendSeriesPatch } : {}),
        ...(consumptionCloned ? { consumption: nextConsumption } : {}),
      };
    }
  }

  if (negotiateRankings) {
    const rankEntry = resolveDisplayRankingsCache(key, payload, endpointGen, allowCacheWrite);
    if (rankEntry) {
      const rankingsUnchanged = requestedRankRevision === rankEntry.revision;
      if (rankingsUnchanged) {
        const cons = ensureMutableConsumption();
        cons.topConversations = undefined;
        cons.topWorkspaces = undefined;
        cons.modelCongestion = undefined;
      }
      projectedPayload = {
        ...projectedPayload,
        rankRevision: rankEntry.revision,
        rankingsUnchanged,
        ...(consumptionCloned ? { consumption: nextConsumption } : {}),
        ...(rankingsUnchanged ? { modelBreakdown: undefined } : {}),
      };
    }
  }

  if (negotiateAgents) {
    const agentEntry = resolveDisplayAgentSummariesCache(key, payload, rawAgentsRef, endpointGen, allowCacheWrite, patches);
    if (agentEntry) {
      const canOmitAgents = Boolean(
        projectedPayload.stepsOmitted ||
          projectedPayload.stepsUnchanged ||
          projectedPayload.stepPatch
      );
      const agentsUnchanged = canOmitAgents && requestedAgentRevision === agentEntry.revision;
      const agentSummariesPatch = requestedDisplayPatch(agentEntry, requestedAgentRevision, patches && canOmitAgents);
      projectedPayload = {
        ...projectedPayload,
        agentRevision: agentEntry.revision,
        agentsUnchanged,
        ...(agentSummariesPatch ? { agentSummariesPatch } : {}),
        ...(agentsUnchanged || agentSummariesPatch
          ? {
              activeConversation: {
                ...projectedPayload.activeConversation,
                agents: undefined,
              },
            }
          : {}),
      };
    }
  }

  if (!negotiateList) {
    return JSON.stringify(projectedPayload);
  }
  const conversationsPatch = requestedDisplayPatch(list, requestedListRevision, patches);
  const body = JSON.stringify({
    ...projectedPayload,
    conversations: undefined,
    conversationsRevision: list.revision,
    conversationsUnchanged,
    ...(conversationsPatch ? { conversationsPatch } : {}),
  });
  // 列表有变化时复用上面已序列化的数组，避免再遍历整份列表。
  return conversationsUnchanged || conversationsPatch ? body : `${body.slice(0, -1)},"conversations":${list.json}}`;
}

const MAX_PROMPT_CACHE_DESKTOP_TIMERS = 8;
const MAX_NOTIFIED_PROMPT_CACHE_CYCLES = 64;
const promptCacheDesktopTimers = new Map();
const notifiedPromptCacheDesktopCycles = new Set();

function rememberBoundedSetEntry(set, key, maxSize) {
  if (!key) return;
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > maxSize) set.delete(set.values().next().value);
}

function setBoundedMapEntry(map, key, val, maxSize) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) map.delete(map.keys().next().value);
}

function rememberNotifiedPromptCacheCycle(cycleKey) {
  rememberBoundedSetEntry(notifiedPromptCacheDesktopCycles, cycleKey, MAX_NOTIFIED_PROMPT_CACHE_CYCLES);
}

function clearPromptCacheDesktopTimerForKey(timerKey) {
  const existing = promptCacheDesktopTimers.get(timerKey);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  promptCacheDesktopTimers.delete(timerKey);
}

export function clearPromptCacheDesktopAlerts() {
  for (const rec of promptCacheDesktopTimers.values()) {
    if (rec?.timer) clearTimeout(rec.timer);
  }
  promptCacheDesktopTimers.clear();
}

export function resetPromptCacheDesktopAlertState() {
  clearPromptCacheDesktopAlerts();
  notifiedPromptCacheDesktopCycles.clear();
}

function formatPromptCacheDesktopNotificationCopy(evalRes, settings) {
  const lang = String(settings?.language || 'auto').toLowerCase();
  const isZh = lang.startsWith('zh') || lang === 'auto';
  const remText = formatPromptCacheCountdown(evalRes.remainingSec);
  const ctxText = formatPromptCacheContextSummary(evalRes.contextPct, evalRes.contextTokens);
  const modelText = evalRes.modelLabel || evalRes.modelFamily || 'Model';
  const sessionText = String(evalRes.title || '').trim();
  const shortSession = sessionText.length > 32 ? `${sessionText.slice(0, 31)}…` : sessionText;
  if (isZh) {
    return {
      title: `主会话缓存即将过期（约剩 ${remText}）`,
      body: `${shortSession ? `${shortSession} · ` : ''}${modelText} · 上下文 ${ctxText}，可尽快续聊或执行 /compact`,
    };
  }
  return {
    title: `Main session cache expiring (~${remText} left)`,
    body: `${shortSession ? `${shortSession} · ` : ''}${modelText} · Context ${ctxText}. Resume or run /compact while warm.`,
  };
}

function sendOsDesktopNotification(title, body, { platform = process.platform, execFileFn = execFile } = {}) {
  const cleanTitle = String(title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
  const cleanBody = String(body || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
  if (!cleanTitle || typeof execFileFn !== 'function') return;
  try {
    if (platform === 'darwin') {
      execFileFn(
        'osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e',
          'end run',
          '--',
          cleanTitle,
          cleanBody,
        ],
        { timeout: 5000 },
        () => {}
      );
      return;
    }
    if (platform === 'win32') {
      const psScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        '$t = [string]$env:AG_PC_TITLE',
        '$b = [string]$env:AG_PC_BODY',
        'try {',
        '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
        '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
        '  $escT = [System.Security.SecurityElement]::Escape($t)',
        '  $escB = [System.Security.SecurityElement]::Escape($b)',
        '  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '  $xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$escT</text><text>$escB</text></binding></visual></toast>")',
        '  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
        '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
        '} catch {}',
      ].join('; ');
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        {
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            AG_PC_TITLE: cleanTitle,
            AG_PC_BODY: cleanBody,
          },
        },
        () => {}
      );
      return;
    }
    execFileFn(
      'notify-send',
      ['-a', 'Antigravity Usage Monitor', '-u', 'normal', '--', cleanTitle, cleanBody],
      { timeout: 5000 },
      () => {}
    );
  } catch {
    // 桌面通知属于旁路提醒，任何异常静默忽略
  }
}

const PROMPT_CACHE_TIMER_EARLY_FIRE_GRACE_MS = 35;

function resolvePromptCacheTimerFireNowMs(triggerAtMs, nowMs = Date.now()) {
  return nowMs < triggerAtMs && triggerAtMs - nowMs <= PROMPT_CACHE_TIMER_EARLY_FIRE_GRACE_MS
    ? triggerAtMs
    : nowMs;
}

export function syncPromptCacheDesktopAlertTimer(
  promptCache,
  settings,
  {
    endpointId = LOCAL_ENDPOINT_ID,
    nowMs = Date.now(),
    platform = process.platform,
    execFileFn = execFile,
    dispatchDesktopNotificationFn = null,
    getLatestSettingsFn = loadSettings,
  } = {}
) {
  const cascadeKey = String(promptCache?.cascadeId || '').trim().toLowerCase();
  const timerKey = `${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeKey}`;

  if (
    !settings ||
    settings.promptCacheAlertEnabled !== true ||
    settings.promptCacheDesktopNotify !== true
  ) {
    clearPromptCacheDesktopAlerts();
    return { action: 'disabled' };
  }
  if (!cascadeKey) {
    return { action: 'noop' };
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && typeof dispatchDesktopNotificationFn !== 'function') {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'skipped_test_env' };
  }

  const evalRes = evaluatePromptCacheStatus(promptCache, settings, nowMs);
  if (!evalRes.cycleKey || notifiedPromptCacheDesktopCycles.has(evalRes.cycleKey)) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'already_notified_or_empty' };
  }
  if (evalRes.hasRunningSubagents || evalRes.waitingApproval) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'paused_busy' };
  }

  const dispatchNow = (currentEval, currentSettings) => {
    if (!currentEval.cycleKey || notifiedPromptCacheDesktopCycles.has(currentEval.cycleKey)) return false;
    rememberNotifiedPromptCacheCycle(currentEval.cycleKey);
    const copy = formatPromptCacheDesktopNotificationCopy(currentEval, currentSettings);
    if (typeof dispatchDesktopNotificationFn === 'function') {
      dispatchDesktopNotificationFn(copy, currentEval);
    } else {
      sendOsDesktopNotification(copy.title, copy.body, { platform, execFileFn });
    }
    return true;
  };

  if (evalRes.shouldAlert) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    dispatchNow(evalRes, settings);
    return { action: 'notified', cycleKey: evalRes.cycleKey };
  }

  if (evalRes.state === 'warm') {
    const triggerAtMs =
      evalRes.lastTouchMs + Math.max(0, evalRes.ttlSec - evalRes.warnBeforeSec) * 1000;
    const delayMs = Math.max(0, triggerAtMs - nowMs);
    const existing = promptCacheDesktopTimers.get(timerKey);
    if (
      existing &&
      existing.cycleKey === evalRes.cycleKey &&
      Math.abs(existing.triggerAtMs - triggerAtMs) <= 1000
    ) {
      return { action: 'kept_timer', cycleKey: evalRes.cycleKey, delayMs };
    }
    clearPromptCacheDesktopTimerForKey(timerKey);
    const timer = setTimeout(() => {
      promptCacheDesktopTimers.delete(timerKey);
      const latestSettings =
        typeof getLatestSettingsFn === 'function' ? getLatestSettingsFn() : settings;
      if (
        latestSettings?.promptCacheAlertEnabled !== true ||
        latestSettings?.promptCacheDesktopNotify !== true
      ) {
        return;
      }
      const firedEval = evaluatePromptCacheStatus(
        promptCache,
        latestSettings,
        resolvePromptCacheTimerFireNowMs(triggerAtMs)
      );
      if (firedEval.shouldAlert) {
        dispatchNow(firedEval, latestSettings);
      }
    }, delayMs);
    timer?.unref?.();
    promptCacheDesktopTimers.set(timerKey, {
      cycleKey: evalRes.cycleKey,
      triggerAtMs,
      timer,
    });
    while (promptCacheDesktopTimers.size > MAX_PROMPT_CACHE_DESKTOP_TIMERS) {
      const oldestKey = promptCacheDesktopTimers.keys().next().value;
      if (!oldestKey) break;
      clearPromptCacheDesktopTimerForKey(oldestKey);
    }
    return { action: 'scheduled', cycleKey: evalRes.cycleKey, delayMs };
  }

  clearPromptCacheDesktopTimerForKey(timerKey);
  return { action: 'cleared', state: evalRes.state };
}

const MAX_PROMPT_CACHE_AUTO_COMPACT_TIMERS = 16;
const MAX_AUTO_COMPACT_CYCLE_HISTORY = 64;
const MAX_AUTO_COMPACT_RESULTS = 32;
const promptCacheAutoCompactTimers = new Map();
const triggeredAutoCompactCycles = new Set();
const skippedAutoCompactCycles = new Set();
const inFlightAutoCompactCycles = new Set();
const autoCompactResultByCycle = new Map();
const lastAutoCompactResultByCascade = new Map();

function recordAutoCompactResult(cycleKey, cascadeId, result, nowMs = Date.now()) {
  const entry = {
    cycleKey: String(cycleKey || ''),
    cascadeId: String(cascadeId || ''),
    status: String(result?.status || 'failed'),
    reason: String(result?.reason || ''),
    atMs: Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now(),
  };
  setBoundedMapEntry(autoCompactResultByCycle, entry.cycleKey, entry, MAX_AUTO_COMPACT_RESULTS);
  setBoundedMapEntry(lastAutoCompactResultByCascade, entry.cascadeId.toLowerCase(), entry, MAX_AUTO_COMPACT_RESULTS);
  return entry;
}

function clearPromptCacheAutoCompactTimerForKey(timerKey) {
  const existing = promptCacheAutoCompactTimers.get(timerKey);
  if (existing?.timer) clearTimeout(existing.timer);
  promptCacheAutoCompactTimers.delete(timerKey);
}

export function clearPromptCacheAutoCompactTimers() {
  for (const rec of promptCacheAutoCompactTimers.values()) {
    if (rec?.timer) clearTimeout(rec.timer);
  }
  promptCacheAutoCompactTimers.clear();
}

export function resetPromptCacheAutoCompactState() {
  clearPromptCacheAutoCompactTimers();
  triggeredAutoCompactCycles.clear();
  skippedAutoCompactCycles.clear();
  inFlightAutoCompactCycles.clear();
  autoCompactResultByCycle.clear();
  lastAutoCompactResultByCascade.clear();
}

export function skipPromptCacheAutoCompactCycle({ cycleKey = '', cascadeId = '', endpointId = LOCAL_ENDPOINT_ID, nowMs = Date.now() } = {}) {
  const cleanCycleKey = String(cycleKey || '').trim().toLowerCase();
  const cleanCascadeId = String(cascadeId || cleanCycleKey.split(':')[0] || '').trim();
  const cascadeLower = cleanCascadeId.toLowerCase();
  rememberBoundedSetEntry(skippedAutoCompactCycles, cleanCycleKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
  if (cascadeLower) clearPromptCacheAutoCompactTimerForKey(`${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeLower}`);
  const recorded = recordAutoCompactResult(cleanCycleKey, cleanCascadeId, { status: 'skipped', reason: 'user_skipped' }, nowMs);
  return { ok: true, skipped: true, cycleKey: cleanCycleKey, result: recorded };
}

export function getPromptCacheAutoCompactSnapshot(promptCache, settings, { endpointId = LOCAL_ENDPOINT_ID, isRemote = false, nowMs = Date.now() } = {}) {
  const evalRes = evaluatePromptCacheAutoCompactStatus(promptCache, settings, nowMs);
  const { cycleKey } = evalRes;
  const cascadeLower = String(evalRes.cascadeId || '').toLowerCase();
  const supportedEndpoint = !isRemote;
  const skipped = Boolean(cycleKey && skippedAutoCompactCycles.has(cycleKey));
  const triggered = Boolean(cycleKey && triggeredAutoCompactCycles.has(cycleKey));
  const inFlight = Boolean(cycleKey && inFlightAutoCompactCycles.has(cycleKey));
  const cycleResult = cycleKey ? autoCompactResultByCycle.get(cycleKey) || null : null;
  const lastResult = cycleResult || (cascadeLower ? lastAutoCompactResultByCascade.get(cascadeLower) || null : null);
  let effectiveState = evalRes.state;
  if (evalRes.active && !supportedEndpoint) effectiveState = 'unsupported';
  else if (skipped) effectiveState = 'skipped';
  else if (inFlight) effectiveState = 'triggering';
  else if (triggered && cycleResult) effectiveState = cycleResult.status;
  return {
    active: evalRes.active,
    state: effectiveState,
    minContextPct: evalRes.minContextPct,
    beforeSec: evalRes.beforeSec,
    triggerAtMs: evalRes.triggerAtMs,
    remainingToTriggerSec: evalRes.remainingToTriggerSec,
    cycleKey,
    supportedEndpoint,
    skipped,
    endpointId: String(endpointId || LOCAL_ENDPOINT_ID),
    lastResult,
  };
}

export function syncPromptCacheAutoCompactTimer(
  promptCache,
  settings,
  { endpointId = LOCAL_ENDPOINT_ID, isRemote = false, nowMs = Date.now(), getLatestSettingsFn = loadSettings, dispatchCompactFn = dispatchLocalPromptCacheCompactViaLsRpc } = {}
) {
  const cascadeKey = String(promptCache?.cascadeId || '').trim().toLowerCase();
  const timerKey = `${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeKey}`;
  if (!isPromptCacheAutoCompactActive(settings)) {
    clearPromptCacheAutoCompactTimers();
    return { action: 'disabled' };
  }
  if (!cascadeKey) return { action: 'noop' };
  if (isRemote) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'unsupported_remote' };
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && dispatchCompactFn === dispatchLocalPromptCacheCompactViaLsRpc) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'skipped_test_env' };
  }
  const evalRes = evaluatePromptCacheAutoCompactStatus(promptCache, settings, nowMs);
  if (!evalRes.cycleKey) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'empty' };
  }
  if (triggeredAutoCompactCycles.has(evalRes.cycleKey) || skippedAutoCompactCycles.has(evalRes.cycleKey) || inFlightAutoCompactCycles.has(evalRes.cycleKey)) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'already_handled', cycleKey: evalRes.cycleKey };
  }

  const runCompactNow = (currentEval) => {
    const cKey = currentEval.cycleKey;
    if (!cKey || triggeredAutoCompactCycles.has(cKey) || skippedAutoCompactCycles.has(cKey) || inFlightAutoCompactCycles.has(cKey)) {
      return Promise.resolve({ action: 'already_handled', cycleKey: cKey });
    }
    inFlightAutoCompactCycles.add(cKey);
    return Promise.resolve()
      .then(() => dispatchCompactFn({ cascadeId: currentEval.cascadeId, endpoint: null }))
      .then((res) => {
        const normalized = res && typeof res === 'object' ? res : { ok: false, status: 'failed', reason: 'invalid_result' };
        if (normalized.status === 'triggered' || normalized.status === 'unsupported' || normalized.status === 'failed') {
          rememberBoundedSetEntry(triggeredAutoCompactCycles, cKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
        }
        recordAutoCompactResult(cKey, currentEval.cascadeId, normalized, Date.now());
        if (normalized.ok) clearTelemetryBuilderMemo();
        return normalized;
      })
      .catch((err) => {
        rememberBoundedSetEntry(triggeredAutoCompactCycles, cKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
        return recordAutoCompactResult(cKey, currentEval.cascadeId, { status: 'failed', reason: String(err?.message || err || 'unknown').slice(0, 140) }, Date.now());
      })
      .finally(() => {
        inFlightAutoCompactCycles.delete(cKey);
      });
  };

  if (evalRes.shouldTriggerNow) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'triggered', cycleKey: evalRes.cycleKey, promise: runCompactNow(evalRes) };
  }
  if (evalRes.state === 'scheduled') {
    const delayMs = Math.max(0, evalRes.triggerAtMs - nowMs);
    const existing = promptCacheAutoCompactTimers.get(timerKey);
    if (existing && existing.cycleKey === evalRes.cycleKey && Math.abs(existing.triggerAtMs - evalRes.triggerAtMs) <= 1000) {
      return { action: 'kept_timer', cycleKey: evalRes.cycleKey, delayMs };
    }
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    const timer = setTimeout(() => {
      promptCacheAutoCompactTimers.delete(timerKey);
      const latestSettings = typeof getLatestSettingsFn === 'function' ? getLatestSettingsFn() : settings;
      if (!isPromptCacheAutoCompactActive(latestSettings)) return;
      const firedEval = evaluatePromptCacheAutoCompactStatus(
        promptCache,
        latestSettings,
        resolvePromptCacheTimerFireNowMs(evalRes.triggerAtMs)
      );
      if (firedEval.shouldTriggerNow) void runCompactNow(firedEval);
    }, delayMs);
    timer?.unref?.();
    promptCacheAutoCompactTimers.set(timerKey, { cycleKey: evalRes.cycleKey, triggerAtMs: evalRes.triggerAtMs, timer });
    while (promptCacheAutoCompactTimers.size > MAX_PROMPT_CACHE_AUTO_COMPACT_TIMERS) {
      clearPromptCacheAutoCompactTimerForKey(promptCacheAutoCompactTimers.keys().next().value);
    }
    return { action: 'scheduled', cycleKey: evalRes.cycleKey, delayMs };
  }
  clearPromptCacheAutoCompactTimerForKey(timerKey);
  return { action: 'cleared', state: evalRes.state };
}

export function executePromptCacheAutoCompactAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  const action = String(data?.action || '').trim().toLowerCase();
  if (action === 'skip_cycle') {
    const cycleKey = String(data?.cycleKey || '').trim();
    const cascadeId = String(data?.cascadeId || '').trim();
    if (!cycleKey && !cascadeId) {
      return { status: 400, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ ok: false, error: 'Missing cycleKey or cascadeId' }) };
    }
    const res = skipPromptCacheAutoCompactCycle({ cycleKey, cascadeId, endpointId: epCtx.id });
    return { status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(res) };
  }
  return { status: 400, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ ok: false, error: 'Unsupported promptCache auto-compact action' }) };
}

export async function executeTelemetryAction(data, opts = {}) {
  const { onRestart = null } = opts || {};
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (data?.scope === 'update-status') {
    const body = JSON.stringify({ scope: 'update-status', cloudStatus: getCloudStatus() });
    return { status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body };
  }
  const isRemote = epCtx.isRemote;
  const rawConvId = String(
    data?.conversationId || (isRemote ? '' : process.env.ANTIGRAVITY_CONVERSATION_ID || '')
  ).trim();
  const convId = rawConvId && !/[\\/]|\.\./.test(rawConvId) ? rawConvId : '';
  const force = data?.force === '1' || data?.force === true;
  if (lsRuntimeEndpoint.addr !== 'test.invalid') {
    if (!isRemote && !lsRuntimeEndpoint.baseUrl) {
      await ensureLsEndpointDiscovered({ force: false });
    }
    if (isRemote || lsRuntimeEndpoint.baseUrl) {
      if (force && Date.now() - cloudSyncState.lastAttemptMs > 15_000) {
        await Promise.race([
          syncCloudCatalog({ force: true }).catch(() => {}),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
      } else {
        syncCloudCatalog({ force: false }).catch(() => {});
      }
      syncFxRates({ force: false }).catch(() => {});
    }
  }
  const rawScope = String(data?.scope || '').trim();
  const scope =
    rawScope === 'consumption' ||
    rawScope === 'consumption-presets' ||
    rawScope === 'conversation'
      ? rawScope
      : '';
  const rawPool = typeof data?.pool === 'string' ? data.pool.trim().slice(0, 48) : '';
  const filterOpts = {
    range: data?.range || 'all',
    ...(rawPool ? { pool: rawPool } : {}),
    startMs: sanitizePositiveFiniteMs(data?.startMs),
    endMs: sanitizePositiveFiniteMs(data?.endMs),
    ...(scope ? { scope } : {}),
    ...(!epCtx.isTrueRemote &&
    (scope === '' || scope === 'conversation' || isLocalBackgroundRebuildActive())
      ? { progressiveLocalSync: true }
      : {}),
    endpoint: epCtx.endpoint,
  };
  const endpointGenStart = resolveDisplayEndpointGeneration(epCtx.endpoint, isRemote);
  let payload;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    payload = await buildTelemetryPayload(convId, force, filterOpts);
  } catch (err) {
    if (
      lsRuntimeEndpoint.addr !== 'test.invalid' &&
      bootBundleVersion &&
      String(computeRuntimeCodeVersion()) !== String(bootBundleVersion)
    ) {
      if (typeof onRestart === 'function') {
        onRestart();
      } else {
        scheduleSidecarRestart(150);
      }
    }
    throw err;
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
  }
  if (
    bootBundleVersion &&
    payload?.uiBundleVersion &&
    String(payload.uiBundleVersion) !== String(bootBundleVersion)
  ) {
    if (typeof onRestart === 'function') {
      onRestart();
    } else {
      scheduleSidecarRestart(150);
    }
  }
  const isScopedConsumptionPayload =
    payload?.scope === 'consumption' || payload?.scope === 'consumption-presets';
  if (!isScopedConsumptionPayload && payload?.activeConversation?.promptCache) {
    syncPromptCacheDesktopAlertTimer(payload.activeConversation.promptCache, payload.settings, {
      endpointId: epCtx.id,
    });
    syncPromptCacheAutoCompactTimer(payload.activeConversation.promptCache, payload.settings, {
      endpointId: epCtx.id,
      isRemote,
    });
    const autoCompactState = getPromptCacheAutoCompactSnapshot(
      payload.activeConversation.promptCache,
      payload.settings,
      { endpointId: epCtx.id, isRemote }
    );
    payload = {
      ...payload,
      activeConversation: {
        ...payload.activeConversation,
        promptCache: {
          ...payload.activeConversation.promptCache,
          autoCompact: autoCompactState,
        },
      },
    };
  }
  const displayMode = !isScopedConsumptionPayload && data?.stepDetails === 'display';
  const displayDelta =
    displayMode &&
    (data?.displayDelta === '1' || data?.displayDelta === 1 || data?.displayDelta === true);
  const omitSteps =
    !isScopedConsumptionPayload &&
    (data?.includeSteps === '0' || data?.includeSteps === false);
  const rawAgentsRef = Array.isArray(payload?.activeConversation?.agents)
    ? payload.activeConversation.agents
    : null;
  const endpointGenNow = resolveDisplayEndpointGeneration(epCtx.endpoint, isRemote);
  const allowDisplayCacheWrite = endpointGenNow === endpointGenStart;
  const pending = {};
  const responsePayload = displayMode
    ? projectDisplayTelemetry(payload, data.stepRevision, { omitSteps, displayDelta, endpointGen: endpointGenNow, allowCacheWrite: allowDisplayCacheWrite, pending })
    : omitSteps
      ? projectDisplayTelemetry(payload, undefined, { omitSteps: true })
      : payload;
  const body = displayMode && !scope
    ? serializeDisplayTelemetry(responsePayload, data?.conversationsRevision, data?.usageDisplayRevision, {
        displayDelta,
        listPatches: String(data?.listPatches) === '1',
        requestedAgentRevision: data?.agentRevision,
        requestedRankRevision: data?.rankRevision,
        rawAgentsRef,
        endpointGen: endpointGenNow,
        allowCacheWrite: allowDisplayCacheWrite,
      })
    : JSON.stringify(responsePayload);
  pending.commit?.(body);
  return { status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body };
}

export function executeRebuildCacheAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const isTrueRemote = epCtx.isTrueRemote === true;
  const liveCascadeIds = collectAuthoritativeLiveCascadeIds(
    isTrueRemote ? epCtx.endpoint : null
  );
  const ok = isTrueRemote
    ? clearRemoteEndpointCaches(epCtx.id, { liveCascadeIds })
    : clearRuntimeCaches({ liveCascadeIds, preserveFreshSummaryMemo: true });
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to clear trajectory cache' }),
    };
  }
  if (epCtx.isLocalVsCode) {
    clearRemoteEndpointCaches(epCtx.id, { liveCascadeIds });
  }
  inFlightRequests.clear();
  clearDisplayProjectionCachesForEndpoint(epCtx.id);
  if (epCtx.isLocalVsCode) {
    clearDisplayProjectionCachesForEndpoint(LOCAL_ENDPOINT_ID);
  }
  const liveCount = liveCascadeIds instanceof Set ? liveCascadeIds.size : 0;
  clearScannerRuntimeMemos(isTrueRemote ? epCtx.id : null, {
    totalHint: liveCount,
    armed: !isTrueRemote && liveCount > 0,
  });
  clearTelemetryBuilderMemo(epCtx.id);
  if (epCtx.isLocalVsCode) {
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      endpointId: epCtx.id,
      clearedAt: Date.now(),
      totalLive: liveCount,
    }),
  };
}

export function executeQuotaReservationLogAction() {
  const snapshot = getQuotaReservationLogSnapshot();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: true, ...snapshot }),
  };
}

export function invalidateLocalDisplayProjectionCaches() {
  clearDisplayProjectionCachesForEndpoint(LOCAL_ENDPOINT_ID);
}
