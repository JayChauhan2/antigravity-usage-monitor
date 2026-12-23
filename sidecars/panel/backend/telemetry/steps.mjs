/** @fileoverview 步骤模型事实、模型映射、丰富步骤和活跃上下文五阶段计算。 */

import { isDeepStrictEqual } from 'node:util';
import { activeTailBoundary, assignActiveTurns, cloneMissAccumulator, selectActiveCheckpoint } from './prefix.mjs';
import { computeStepCost, formatUpstreamModelId } from '../pricing/model-pricing.mjs';
import { getEndpointCacheStore } from '../upstream/endpoints.mjs';
import {
  accumulateCacheDiagnosis,
  createCacheAttributionTracker,
  createCacheMissAccumulator,
  finalizeCacheMissSummary,
  formatCacheDiagnosisSig,
} from '../metrics/cache-attribution.mjs';
import {
  roundMetric,
  speedMetric,
  streamSpeedMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../metrics/measurement.mjs';
import {
  alignContextChannelsToPrompt,
  isReliableApiContextPrompt,
  scaleBucketsExact,
} from '../../shared/telemetry-display-rules.mjs';

const trajectoryModelFacts = new WeakMap();
export function findTrajectoryCacheEntry(cascadeId, cacheStore = null, { hydrate = false } = {}) {
  if (!cascadeId) return null;
  const store = cacheStore || getEndpointCacheStore(null);
  if (hydrate && typeof store.getHydratedTrajectoryEntryByLower === 'function') {
    return store.getHydratedTrajectoryEntryByLower(cascadeId)?.entry || null;
  }
  if (hydrate && typeof store.getHydratedTrajectory === 'function') {
    const hit = store.getHydratedTrajectory(cascadeId);
    if (hit) return hit;
  }
  if (typeof store.getCachedTrajectoryEntryByLower === 'function') {
    return store.getCachedTrajectoryEntryByLower(cascadeId)?.entry || null;
  }
  const entry = store.getCachedTrajectory(cascadeId);
  if (entry) return entry;
  const targetLower = String(cascadeId).toLowerCase();
  for (const [k, v] of store.listCachedTrajectoryEntries({ shared: true })) {
    if (k.toLowerCase() === targetLower) return v;
  }
  return null;
}

function rememberModelContextLimit(limits, step) {
  const previous = limits.get(step.modelKey);
  if (!previous || step.createdAtMs > previous.at) {
    limits.set(step.modelKey, { tokens: step.reportedContextLimitTokens, at: step.createdAtMs });
  }
}

export function readTrajectoryModelFacts(steps, rev = 0) {
  const cached = trajectoryModelFacts.get(steps);
  if (cached?.length === steps.length && cached.rev === rev) return cached.result;
  const upstream = new Map();
  const limits = new Map();
  const fallbackModelKeys = new Set();
  let sortableLimits = true;
  for (const step of steps) {
    if (step?.modelKey && step.modelKey !== 'unknown') {
      if (step.responseModel) {
        upstream.set(step.modelKey, step.responseModel);
      } else {
        fallbackModelKeys.add(step.modelKey);
      }
    }
    if (
      !step?.isCompactionStep &&
      !step?.isImageGenStep &&
      !step?.isFailedAttemptStep &&
      step?.reportedContextLimitTokens > 0
    ) {
      sortableLimits &&= Number.isFinite(step.createdAtMs);
      rememberModelContextLimit(limits, step);
    }
  }
  const result = { upstream, limits: sortableLimits ? limits : null, fallbackModelKeys };
  trajectoryModelFacts.set(steps, { length: steps.length, rev, result });
  return result;
}

/** 合并各会话的上游模型与上下文上限，步骤数组更新后重新提取对应会话的数据。 */
export function buildKnownUpstreamModelMap(contextLimits, cacheStore = null) {
  const store = cacheStore || getEndpointCacheStore(null);
  const knownUpstreamByModelKey = new Map();
  for (const [, entry] of store.listCachedTrajectoryEntries({ shared: true })) {
    if (!entry?.steps?.length) continue;
    const facts = readTrajectoryModelFacts(entry.steps, entry._accountingRev);
    for (const [key, model] of facts.upstream) knownUpstreamByModelKey.set(key, model);
    if (entry.subagentSpec) continue;
    if (Array.isArray(entry._stepFlags?.modelLimits) && entry._stepFlags.modelLimits.length > 0) {
      for (const [key, tokens, at] of entry._stepFlags.modelLimits) {
        if (!key || !(tokens > 0)) continue;
        const previous = contextLimits.get(key);
        if (!previous || at > previous.at) {
          contextLimits.set(key, { tokens, at });
        }
      }
      continue;
    }
    if (facts.limits) {
      for (const [key, limit] of facts.limits) {
        const previous = contextLimits.get(key);
        if (!previous || limit.at > previous.at) contextLimits.set(key, limit);
      }
    } else {
      for (const step of entry.steps) {
        if (!step?.isCompactionStep && step?.reportedContextLimitTokens > 0) {
          rememberModelContextLimit(contextLimits, step);
        }
      }
    }
  }
  return knownUpstreamByModelKey;
}

/**
 * 为当前活跃会话的步骤补充模型标签、上游响应模型、单步费用、缓存命中率与生成速率指标，
 * 并剔除前端未使用的冗余诊断字段以减小 JSON 体积。
 *
 * @param {object[]} activeSteps 当前会话的原始缓存步骤
 * @param {ReturnType<typeof createStepModelResolver>} resolveStepModel 模型身份与价格解析器
 * @param {Map<string, string>} sharedUpstreamMap 预先构建的已知上游模型映射表
 * @param {object} agentFields 步骤所属代理的标签和标识
 */
export function enrichActiveConversationSteps(
  activeSteps,
  resolveStepModel,
  sharedUpstreamMap,
  agentFields,
  cacheTtlSettings = null,
  reuse = null
) {
  const sessionSpeed = summarizeSpeed(activeSteps);
  const sessionTtft = summarizeTtft(activeSteps);
  const boundary = activeTailBoundary(activeSteps.length);
  const start = selectActiveCheckpoint(reuse?.previous, reuse?.common, boundary);
  const reused = start?.count || 0;
  const cacheTracker = createCacheAttributionTracker(cacheTtlSettings, start?.tracker);
  const cacheMissAcc = start ? cloneMissAccumulator(start.miss) : createCacheMissAccumulator();
  let sessionCostUsd = start?.sessionCostUsd ?? 0;
  let sessionUnpricedCalls = start?.sessionUnpricedCalls ?? 0;
  let sessionInputTokens = start?.sessionInputTokens ?? 0;
  let sessionCacheReadTokens = start?.sessionCacheReadTokens ?? 0;
  let sessionOutputTokens = start?.sessionOutputTokens ?? 0;
  const checkpoint = count => ({
    count, tracker: cacheTracker.checkpoint(), miss: cloneMissAccumulator(cacheMissAcc),
    sessionCostUsd, sessionUnpricedCalls, sessionInputTokens, sessionCacheReadTokens, sessionOutputTokens,
  });
  let block = start && reuse.previous.block?.count === boundary ? reuse.previous.block : null;

  const knownUpstreamByModelKey = sharedUpstreamMap;
  const enrichedActiveSteps = reused ? reuse.previous.steps.slice(0, reused) : [];
  for (let i = reused; i < activeSteps.length; i++) {
    if (reuse && i === boundary && i > 0) block = checkpoint(i);
    const st = activeSteps[i];
    const isFailedAttempt = Boolean(st?.isFailedAttemptStep);
    const mInfo = resolveStepModel(st);
    const cacheDiagnosis = isFailedAttempt ? null : cacheTracker.observeStep(st, mInfo);
    if (cacheDiagnosis) {
      accumulateCacheDiagnosis(cacheMissAcc, cacheDiagnosis);
    }
    const cacheDiagnosisSig = cacheDiagnosis ? formatCacheDiagnosisSig(cacheDiagnosis) : '';
    const costUsd = isFailedAttempt ? null : computeStepCost(st, mInfo.pricing);
    const metric = speedMetric(st);
    const streamMetric = streamSpeedMetric(st);

    if (!isFailedAttempt) {
      sessionCostUsd += costUsd ?? 0;
      if (costUsd === null) sessionUnpricedCalls++;
      sessionInputTokens += st.inputTokens;
      sessionCacheReadTokens += st.cacheReadTokens;
    }
    const outputTokens = isFailedAttempt ? 0 : resolveStepOutputTokens(st);
    if (!isFailedAttempt) {
      sessionOutputTokens += outputTokens;
    }

    const tokPerSec = isFailedAttempt ? null : metric.value;
    const streamTokPerSec = isFailedAttempt ? null : streamMetric.value;
    const totalPrompt = isFailedAttempt ? 0 : st.inputTokens + st.cacheReadTokens;
    const cacheHitPct = totalPrompt > 0 ? (st.cacheReadTokens / totalPrompt) * 100 : 0;

    const inCostUsd =
      !isFailedAttempt && mInfo.pricing
        ? (st.inputTokens / 1_000_000) * mInfo.pricing.input
        : null;
    const cacheCostUsd =
      !isFailedAttempt && mInfo.pricing
        ? (st.cacheReadTokens / 1_000_000) * mInfo.pricing.cache
        : null;
    const effectiveOutRate =
      !isFailedAttempt && mInfo.pricing
        ? st.isImageGenStep &&
          typeof mInfo.pricing.imageOutput === 'number' &&
          mInfo.pricing.imageOutput > 0
          ? mInfo.pricing.imageOutput
          : mInfo.pricing.output
        : null;
    const outCostUsd =
      effectiveOutRate !== null ? (st.outputTokens / 1_000_000) * effectiveOutRate : null;
    const resolvedResponseModel =
      st.responseModel ||
      (st.modelKey && st.modelKey !== 'unknown'
        ? knownUpstreamByModelKey.get(st.modelKey) || ''
        : '');
    const rawUpstreamModel =
      resolvedResponseModel ||
      (mInfo.modelId && mInfo.modelId !== 'unknown' ? mInfo.modelId : mInfo.shortName);
    const annotatedUpstreamModel = formatUpstreamModelId(rawUpstreamModel, mInfo);
    const modelUpstream = st.isCompactionStep
      ? `${annotatedUpstreamModel}·压缩`
      : annotatedUpstreamModel;

    const {
      viewableDelaySec: _viewableDelaySec,
      ttftSource: _ttftSource,
      speedBasis: _speedBasis,
      ...serializedStep
    } = st;

    enrichedActiveSteps.push({
      ...serializedStep,
      responseModel: st.responseModel || '',
      hasKnownModel: Boolean(mInfo.modelId && mInfo.modelId !== 'unknown'),
      baseModelUpstream: annotatedUpstreamModel,
      baseModelLabel: mInfo.label,
      baseModelShort: mInfo.shortName,
      modelUpstream,
      modelLabel: st.isCompactionStep ? `${mInfo.label} [自动压缩]` : mInfo.label,
      modelShort: st.isCompactionStep ? `${mInfo.shortName}·压缩` : mInfo.shortName,
      family: mInfo.family,
      billingChannel: st.billingChannel || mInfo.billingChannel || 'official',
      ...(mInfo.externalSource ? { externalSource: mInfo.externalSource } : {}),
      tokPerSec: roundMetric(tokPerSec),
      streamTokPerSec: roundMetric(streamTokPerSec),
      selectedSpeedReason: metric.reason,
      streamSpeedReason: streamMetric.reason,
      ...(streamMetric.bufferedHint ? { streamBufferedHint: true } : {}),
      ttftSec: isFailedAttempt ? null : st.nativeTtftSec,
      cacheHitPct: isFailedAttempt ? null : +cacheHitPct.toFixed(1),
      ...(cacheDiagnosis ? { cacheDiagnosis, cacheDiagnosisSig } : {}),
      costUsd: costUsd === null ? null : +costUsd.toFixed(4),
      inCostUsd: inCostUsd === null ? null : +inCostUsd.toFixed(4),
      cacheCostUsd: cacheCostUsd === null ? null : +cacheCostUsd.toFixed(4),
      outCostUsd: outCostUsd === null ? null : +outCostUsd.toFixed(4),
      contextTokens: isFailedAttempt ? 0 : totalPrompt + outputTokens,
      ...agentFields,
    });
  }
  assignActiveTurns(activeSteps, enrichedActiveSteps, reused);
  if (reuse) reuse.next = { steps: enrichedActiveSteps, block, end: checkpoint(activeSteps.length) };

  const latestEnriched =
    enrichedActiveSteps.length > 0 ? enrichedActiveSteps[enrichedActiveSteps.length - 1] : null;
  let latestMetricStep = null;
  let realStepCount = 0;
  for (let i = 0; i < enrichedActiveSteps.length; i += 1) {
    const st = enrichedActiveSteps[i];
    if (st && !st.isFailedAttemptStep) {
      realStepCount += 1;
      latestMetricStep = st;
    }
  }
  const lastKnownTtftSec = findLastValidStepTtft(enrichedActiveSteps);
  const lastKnownTokPerSec = findLastValidStepTokPerSec(enrichedActiveSteps);
  const sessionAvgTokPerSec = roundMetric(sessionSpeed.avgTokPerSec);

  return {
    enrichedActiveSteps,
    latestEnriched,
    latestMetricStep,
    realStepCount,
    lastKnownTtftSec,
    lastKnownTokPerSec,
    sessionSpeed,
    sessionTtft,
    sessionAvgTokPerSec,
    sessionCostUsd,
    sessionUnpricedCalls,
    sessionInputTokens,
    sessionCacheReadTokens,
    sessionOutputTokens,
    cacheMissSummary: finalizeCacheMissSummary(cacheMissAcc),
  };
}

export function findLastValidStepTtft(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidateTtft = steps[i]?.ttftSec;
    if (
      candidateTtft != null &&
      Number.isFinite(Number(candidateTtft)) &&
      Number(candidateTtft) >= 0
    ) {
      return Number(candidateTtft);
    }
  }
  return null;
}

export function findLastValidStepTokPerSec(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (
      !st ||
      st.isCompactionStep ||
      st.isImageGenStep ||
      st.isReverted ||
      st.isFailedAttemptStep
    ) {
      continue;
    }
    const candidateTps = st.tokPerSec;
    if (
      candidateTps != null &&
      Number.isFinite(Number(candidateTps)) &&
      Number(candidateTps) > 0
    ) {
      return Number(candidateTps);
    }
  }
  return null;
}

const CONTEXT_CHANNEL_KEYS = [
  'userInput',
  'assistant',
  'toolResults',
  'subagent',
  'checkpoint',
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
];

const STATIC_CONTEXT_CHANNEL_KEYS = [
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
];

function applyFallbackStaticChannels(channels, fallbackStaticContext, capTotal = 0) {
  if (!fallbackStaticContext || typeof fallbackStaticContext !== 'object') return 0;
  let staticMap = {
    systemTools: Math.max(0, Math.round(Number(fallbackStaticContext.systemToolsTokens || 0))),
    mcpTools: Math.max(0, Math.round(Number(fallbackStaticContext.mcpToolsTokens || 0))),
    skills: Math.max(0, Math.round(Number(fallbackStaticContext.skillsTokens || 0))),
    systemPrompt: Math.max(0, Math.round(Number(fallbackStaticContext.systemPromptTokens || 0))),
    userRules: Math.max(0, Math.round(Number(fallbackStaticContext.userRulesTokens || 0))),
  };
  let staticSum = STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + staticMap[k], 0);
  if (staticSum <= 0) return 0;
  if (capTotal > 0 && staticSum > capTotal) {
    staticMap = scaleBucketsExact(staticMap, STATIC_CONTEXT_CHANNEL_KEYS, Math.round(capTotal));
    staticSum = STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + staticMap[k], 0);
  }
  for (const k of STATIC_CONTEXT_CHANNEL_KEYS) {
    channels[k] = staticMap[k];
  }
  return staticSum;
}

function resolveStepOutputTokens(st) {
  const explicitOut = Number(st?.outputTokens || 0);
  if (explicitOut > 0) return explicitOut;
  return Number(st?.thinkingTokens || 0) + Number(st?.responseTokens || 0);
}

function extractRawBreakdownChannels(breakdown) {
  const rawMessages = Number(breakdown?.messagesTokens || 0);
  const hasGranularMsgBreakdown =
    Boolean(breakdown) &&
    Object.prototype.hasOwnProperty.call(breakdown, 'toolResultsTokens');
  const channels = {
    userInput: hasGranularMsgBreakdown
      ? Number(breakdown?.userInputTokens || 0)
      : rawMessages,
    assistant: Number(breakdown?.assistantTokens || 0),
    toolResults: Number(breakdown?.toolResultsTokens || 0),
    subagent: Number(breakdown?.subagentTokens || 0),
    checkpoint: Number(breakdown?.checkpointTokens || 0),
    systemTools: Number(breakdown?.systemToolsTokens || 0),
    mcpTools: Number(breakdown?.mcpToolsTokens || 0),
    skills: Number(breakdown?.skillsTokens || 0),
    systemPrompt: Number(breakdown?.systemPromptTokens || 0),
    userRules: Number(breakdown?.userRulesTokens || 0),
  };
  const msgSubtotal =
    channels.userInput +
    channels.assistant +
    channels.toolResults +
    channels.subagent +
    channels.checkpoint;
  if (rawMessages > msgSubtotal) {
    channels.userInput += rawMessages - msgSubtotal;
  }
  return channels;
}

function scaleContextChannelDetails(rawDetails, rawChannels, alignedChannels) {
  if (!rawDetails || typeof rawDetails !== 'object') return null;
  const out = {};
  for (const key of STATIC_CONTEXT_CHANNEL_KEYS) {
    const targetTokens = Math.max(0, Math.round(Number(alignedChannels?.[key] || 0)));
    if (targetTokens <= 0) continue;
    const list = Array.isArray(rawDetails[key]) ? rawDetails[key] : null;
    if (!list || list.length === 0) continue;
    const rawTotal = Math.max(0, Number(rawChannels?.[key] || 0));
    const ratio = rawTotal > 0 ? targetTokens / rawTotal : 1;
    out[key] = list.map((item) => {
      const baseTok = Math.max(0, Number(item?.tokens || 0));
      const scaledTok =
        Math.abs(ratio - 1) <= 1e-4
          ? Math.round(baseTok)
          : baseTok > 0
            ? Math.max(1, Math.round(baseTok * ratio))
            : 0;
      return {
        ...item,
        tokens: scaledTok,
      };
    });
  }
  return Object.keys(out).length > 0 ? out : null;
}

function resolveCompactionSummaryTokens(compactionStep) {
  const respTok = Number(compactionStep?.responseTokens || 0);
  if (respTok > 0) return respTok;
  return resolveStepOutputTokens(compactionStep);
}

/**
 * 从当前活跃会话的最新步骤提取上下文 10 通道拆解、自动压缩水位与缓存命中率。
 *
 * `chatStartMetadata.contextWindowMetadata` 记录在步骤请求发送前且基于宿主离线估算器：
 * 1. 先按该步模型 API 真实计费输入（`inputTokens + cacheReadTokens`）对请求前 10 通道做等比整数对齐，消除离线估算偏差；
 * 2. 再将该步自身新生成的输出（`outputTokens`）补入 `assistantTokens`，并滚动推进后续无独立拆解的步骤，
 *    使上下文窗口总占用与调用明细表的单步 `contextTokens` 严格一致；
 * 3. 当末尾或最近边界为上下文压缩步骤（`isCompactionStep`）且压缩后尚未产生新的 `contextBreakdown` 时，
 *    继承压缩前最近一次拆解中的 5 个会话静态通道（`systemPrompt` / `systemTools` / `mcpTools` / `skills` / `userRules`），
 *    清空已被折叠的历史对话通道，并将压缩步生成的摘要正文计入 `checkpointTokens`，避免误把压缩前全量输入当作压缩后水位。
 *
 * @param {object[]} enrichedActiveSteps
 * @param {object|null} latestEnriched
 * @param {number} sessionInputTokens
 * @param {number} sessionCacheReadTokens
 */
export function extractActiveContextTelemetry(
  enrichedActiveSteps,
  latestEnriched,
  sessionInputTokens,
  sessionCacheReadTokens,
  fallbackStaticContext = null
) {
  const { lastCompactionIdx, latestBreakdown, breakdownIdx } = findActiveContextBoundary();

  let channels = extractRawBreakdownChannels(latestBreakdown);
  let detailSource = latestBreakdown?.details || null;
  let detailBaseChannels = latestBreakdown ? { ...channels } : null;
  let fallbackPreCompactionLimit = 0;

  if (latestBreakdown && breakdownIdx > lastCompactionIdx) {
    alignReportedContextChannels();
  } else if (lastCompactionIdx >= 0) {
    rebuildCompactedContextChannels();
  } else if (enrichedActiveSteps.length > 0) {
    rebuildUnmeasuredContextChannels();
  }

  return projectActiveContextTelemetry();

  function findActiveContextBoundary() {
    let lastCompactionIdx = -1;
    for (let i = enrichedActiveSteps.length - 1; i >= 0; i--) {
      if (enrichedActiveSteps[i]?.isCompactionStep) {
        lastCompactionIdx = i;
        break;
      }
    }

    let latestBreakdown = null;
    let breakdownIdx = -1;
    for (let i = enrichedActiveSteps.length - 1; i > lastCompactionIdx; i--) {
      if (enrichedActiveSteps[i]?.contextBreakdown) {
        latestBreakdown = enrichedActiveSteps[i].contextBreakdown;
        breakdownIdx = i;
        break;
      }
    }

    return { lastCompactionIdx, latestBreakdown, breakdownIdx };
  }

  function findPrevSegmentPromptTokens(beforeIdx, boundaryIdx) {
    for (let i = beforeIdx - 1; i > boundaryIdx; i--) {
      const st = enrichedActiveSteps[i];
      if (!st || st.isCompactionStep) break;
      if (st.isImageGenStep || st.isFailedAttemptStep || st.isReverted) continue;
      const prompt = Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0);
      if (prompt > 0) return prompt;
    }
    return 0;
  }

  function resolveObservedStaticScale(targetChannels, startIdx, endIdx) {
    for (let i = Math.max(0, startIdx); i < endIdx; i++) {
      const st = enrichedActiveSteps[i];
      if (!st || st.isCompactionStep || st.isImageGenStep || st.isFailedAttemptStep || st.isReverted) {
        continue;
      }
      if (!st.contextBreakdown) continue;
      const stChannels = extractRawBreakdownChannels(st.contextBreakdown);
      const stRawTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + stChannels[k], 0);
      const stPrompt = Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0);
      if (stRawTotal <= 0 || stPrompt <= 0) continue;
      const ratio = stPrompt / stRawTotal;
      if (ratio >= 0.65 && ratio <= 1.05) {
        return ratio;
      }
    }
    if (fallbackStaticContext && typeof fallbackStaticContext === 'object') {
      const fbSum =
        Math.max(0, Number(fallbackStaticContext.systemToolsTokens || 0)) +
        Math.max(0, Number(fallbackStaticContext.mcpToolsTokens || 0)) +
        Math.max(0, Number(fallbackStaticContext.skillsTokens || 0)) +
        Math.max(0, Number(fallbackStaticContext.systemPromptTokens || 0)) +
        Math.max(0, Number(fallbackStaticContext.userRulesTokens || 0));
      const rawStaticSum = STATIC_CONTEXT_CHANNEL_KEYS.reduce(
        (sum, k) => sum + Math.max(0, Number(targetChannels?.[k] || 0)),
        0
      );
      if (fbSum > 0 && rawStaticSum > 0) {
        const fbRatio = fbSum / rawStaticSum;
        if (fbRatio >= 0.65 && fbRatio <= 1.05) {
          return fbRatio;
        }
      }
    }
    return 0;
  }

  function alignReportedContextChannels() {
    const rawBreakdownTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + channels[k], 0);
    if (rawBreakdownTotal > 0) {
      const bdStep = enrichedActiveSteps[breakdownIdx];
      const bdPromptTokens =
        Number(bdStep?.inputTokens || 0) + Number(bdStep?.cacheReadTokens || 0);
      const bdOutTokens = resolveStepOutputTokens(bdStep);
      const nonEvictableRawTotal =
        STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + channels[k], 0) +
        channels.checkpoint;
      const prevPromptTokens = findPrevSegmentPromptTokens(breakdownIdx, lastCompactionIdx);
      // 校验云端回执具备完整请求级输入（放行多图高估和历史思考剥离导致的 < 0.5 真实回执，拦截漏传缓存的残缺网关或微型合成假桩）
      if (
        isReliableApiContextPrompt({
          promptTokens: bdPromptTokens,
          cacheReadTokens: bdStep?.cacheReadTokens,
          rawBreakdownTotal,
          nonEvictableRawTotal,
          prevPromptTokens,
        })
      ) {
        const preferredStaticScale = resolveObservedStaticScale(
          channels,
          lastCompactionIdx + 1,
          breakdownIdx
        );
        channels = alignContextChannelsToPrompt(channels, bdPromptTokens, {
          preferredStaticScale,
        });
        channels.assistant += bdOutTokens;
        let runningTotal = bdPromptTokens + bdOutTokens;

        for (let m = breakdownIdx + 1; m < enrichedActiveSteps.length; m++) {
          const stepM = enrichedActiveSteps[m];
          if (!stepM || stepM.isCompactionStep) break;
          if (stepM.isImageGenStep || stepM.isFailedAttemptStep) continue;
          const mPrompt =
            Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
          const mCache = Number(stepM.cacheReadTokens || 0);
          const mOut = resolveStepOutputTokens(stepM);
          if (
            mPrompt >= runningTotal * 0.5 ||
            (mCache > 0 && mPrompt >= 1500 && mPrompt >= runningTotal * 0.15)
          ) {
            if (mPrompt > runningTotal) {
              const delta = mPrompt - runningTotal;
              if (enrichedActiveSteps[m - 1]?.hasToolCalls) {
                channels.toolResults += delta;
              } else {
                channels.userInput += delta;
              }
            } else if (mPrompt < runningTotal) {
              channels = alignContextChannelsToPrompt(channels, mPrompt, {
                preferredStaticScale,
              });
            }
            channels.assistant += mOut;
            runningTotal = mPrompt + mOut;
          }
        }
      }
    }

  }

  function rebuildCompactedContextChannels() {
    const compactionStep = enrichedActiveSteps[lastCompactionIdx];
    let preStep = null;
    let preIdx = -1;
    for (let i = lastCompactionIdx - 1; i >= 0; i--) {
      if (enrichedActiveSteps[i]?.contextBreakdown) {
        preStep = enrichedActiveSteps[i];
        preIdx = i;
        break;
      }
    }
    if (preStep) {
      fallbackPreCompactionLimit = Number(preStep.maxContextBudgetTokens || 0);
      let preChannels = extractRawBreakdownChannels(preStep.contextBreakdown);
      detailSource = preStep.contextBreakdown?.details || fallbackStaticContext?.details || null;
      detailBaseChannels = preStep.contextBreakdown?.details
        ? { ...preChannels }
        : fallbackStaticContext?.details
          ? {
              systemTools: Number(fallbackStaticContext.systemToolsTokens || 0),
              mcpTools: Number(fallbackStaticContext.mcpToolsTokens || 0),
              skills: Number(fallbackStaticContext.skillsTokens || 0),
              systemPrompt: Number(fallbackStaticContext.systemPromptTokens || 0),
              userRules: Number(fallbackStaticContext.userRulesTokens || 0),
            }
          : null;
      const preRawTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + preChannels[k], 0);
      const prePromptTokens =
        Number(preStep.inputTokens || 0) + Number(preStep.cacheReadTokens || 0);
      const preNonEvictRaw =
        STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + preChannels[k], 0) +
        preChannels.checkpoint;
      let prevCompactIdx = -1;
      for (let i = preIdx - 1; i >= 0; i--) {
        if (enrichedActiveSteps[i]?.isCompactionStep) {
          prevCompactIdx = i;
          break;
        }
      }
      const prePrevPrompt = findPrevSegmentPromptTokens(preIdx, prevCompactIdx);
      if (
        isReliableApiContextPrompt({
          promptTokens: prePromptTokens,
          cacheReadTokens: preStep?.cacheReadTokens,
          rawBreakdownTotal: preRawTotal,
          nonEvictableRawTotal: preNonEvictRaw,
          prevPromptTokens: prePrevPrompt,
        })
      ) {
        const preferredStaticScale = resolveObservedStaticScale(
          preChannels,
          prevCompactIdx + 1,
          preIdx
        );
        preChannels = alignContextChannelsToPrompt(preChannels, prePromptTokens, {
          preferredStaticScale,
        });
      }
      channels.systemTools = preChannels.systemTools;
      channels.mcpTools = preChannels.mcpTools;
      channels.skills = preChannels.skills;
      channels.systemPrompt = preChannels.systemPrompt;
      channels.userRules = preChannels.userRules;
    } else if (fallbackStaticContext) {
      applyFallbackStaticChannels(channels, fallbackStaticContext, 0);
      if (fallbackStaticContext.details) {
        detailSource = fallbackStaticContext.details;
        detailBaseChannels = {
          systemTools: Number(fallbackStaticContext.systemToolsTokens || 0),
          mcpTools: Number(fallbackStaticContext.mcpToolsTokens || 0),
          skills: Number(fallbackStaticContext.skillsTokens || 0),
          systemPrompt: Number(fallbackStaticContext.systemPromptTokens || 0),
          userRules: Number(fallbackStaticContext.userRulesTokens || 0),
        };
      }
    }
    channels.userInput = 0;
    channels.assistant = 0;
    channels.toolResults = 0;
    channels.subagent = 0;
    channels.checkpoint = resolveCompactionSummaryTokens(compactionStep);

    let runningTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + channels[k], 0);
    for (let m = lastCompactionIdx + 1; m < enrichedActiveSteps.length; m++) {
      const stepM = enrichedActiveSteps[m];
      if (!stepM || stepM.isCompactionStep || stepM.isImageGenStep || stepM.isFailedAttemptStep) continue;
      const mPrompt =
        Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
      const mOut = resolveStepOutputTokens(stepM);
      if (mPrompt > 0 && (runningTotal === 0 || mPrompt >= runningTotal * 0.35)) {
        if (mPrompt > runningTotal) {
          const delta = mPrompt - runningTotal;
          if (m > lastCompactionIdx + 1 && enrichedActiveSteps[m - 1]?.hasToolCalls) {
            channels.toolResults += delta;
          } else {
            channels.userInput += delta;
          }
        } else if (mPrompt < runningTotal) {
          channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, mPrompt);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      }
    }

  }

  function rebuildUnmeasuredContextChannels() {
    // 当宿主回退或历史裁剪导致全部步骤均无 `contextBreakdown` 且未发生过压缩时，
    // 基于缓存的 5 通道静态基线（如有）和各步真实计费增量重建上下文通道，避免进度条和 10 项图例全归零。
    if (fallbackStaticContext?.details) {
      detailSource = fallbackStaticContext.details;
      detailBaseChannels = {
        systemTools: Number(fallbackStaticContext.systemToolsTokens || 0),
        mcpTools: Number(fallbackStaticContext.mcpToolsTokens || 0),
        skills: Number(fallbackStaticContext.skillsTokens || 0),
        systemPrompt: Number(fallbackStaticContext.systemPromptTokens || 0),
        userRules: Number(fallbackStaticContext.userRulesTokens || 0),
      };
    }
    let runningTotal = 0;
    let seededInitial = false;
    for (let m = 0; m < enrichedActiveSteps.length; m++) {
      const stepM = enrichedActiveSteps[m];
      if (!stepM || stepM.isCompactionStep || stepM.isImageGenStep || stepM.isFailedAttemptStep) continue;
      const mPrompt =
        Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
      const mOut = resolveStepOutputTokens(stepM);
      if (!seededInitial) {
        if (mPrompt <= 0 && mOut <= 0) continue;
        seededInitial = true;
        if (mPrompt > 0) {
          const staticUsed = applyFallbackStaticChannels(
            channels,
            fallbackStaticContext,
            mPrompt
          );
          channels.userInput += Math.max(0, mPrompt - staticUsed);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      } else if (mPrompt > 0) {
        if (mPrompt > runningTotal) {
          const delta = mPrompt - runningTotal;
          if (enrichedActiveSteps[m - 1]?.hasToolCalls) {
            channels.toolResults += delta;
          } else {
            channels.userInput += delta;
          }
        } else if (mPrompt < runningTotal) {
          channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, mPrompt);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      }
    }
    if (runningTotal === 0) {
      const estFallback = Math.max(
        0,
        Math.round(Number(latestEnriched?.estimatedContextTokens || 0))
      );
      if (estFallback > 0) {
        const staticUsed = applyFallbackStaticChannels(
          channels,
          fallbackStaticContext,
          estFallback
        );
        channels.userInput += Math.max(0, estFallback - staticUsed);
      }
    }

  }

  function projectActiveContextTelemetry() {
    const ctxUserInput = channels.userInput;
    const ctxAssistant = channels.assistant;
    const ctxToolResults = channels.toolResults;
    const ctxSubagent = channels.subagent;
    const ctxCheckpoint = channels.checkpoint;
    const ctxMessages =
      ctxUserInput + ctxAssistant + ctxToolResults + ctxSubagent + ctxCheckpoint;
    const ctxSystemTools = channels.systemTools;
    const ctxMcpTools = channels.mcpTools;
    const ctxSkills = channels.skills;
    const ctxSystemPrompt = channels.systemPrompt;
    const ctxUserRules = channels.userRules;
    const ctxBreakdownTotal =
      ctxMessages + ctxSystemTools + ctxMcpTools + ctxSkills + ctxSystemPrompt + ctxUserRules;

    let ctxRefStep = latestEnriched;
    if (ctxRefStep?.isImageGenStep || ctxRefStep?.isFailedAttemptStep) {
      ctxRefStep = null;
      for (let i = enrichedActiveSteps.length - 1; i >= 0; i--) {
        const cand = enrichedActiveSteps[i];
        if (cand && !cand.isImageGenStep && !cand.isFailedAttemptStep) {
          ctxRefStep = cand;
          break;
        }
      }
    }
    const isLatestCompaction = Boolean(ctxRefStep?.isCompactionStep);
    const ctxCached = ctxRefStep?.cacheReadTokens || 0;
    const ctxFreshInput = ctxRefStep?.inputTokens || 0;
    const ctxThinking = ctxRefStep?.thinkingTokens || 0;
    const ctxResponse = ctxRefStep?.responseTokens || 0;
    const ctxOut = resolveStepOutputTokens(ctxRefStep);
    const isNonCtxRef = Boolean(ctxRefStep?.isImageGenStep || ctxRefStep?.isFailedAttemptStep);
    const ctxTotal = isLatestCompaction
      ? ctxBreakdownTotal
      : ctxBreakdownTotal > 0
        ? ctxBreakdownTotal
        : (isNonCtxRef ? 0 : ctxCached + ctxFreshInput + ctxOut) ||
          Number(ctxRefStep?.estimatedContextTokens || 0);
    const compactionLimitTokens = Number(
      (isLatestCompaction && !ctxRefStep?.reportedContextLimitTokens && fallbackPreCompactionLimit > 0
        ? fallbackPreCompactionLimit
        : ctxRefStep?.maxContextBudgetTokens) || 256000
    );
    const compactionUsedTokens = isLatestCompaction
      ? Number(ctxTotal)
      : Number(
          ctxTotal ||
            ctxRefStep?.estimatedContextTokens ||
            (isNonCtxRef ? 0 : ctxCached + ctxFreshInput)
        );
    const compactionUsedPct =
      compactionLimitTokens > 0
        ? Math.min(100, +((compactionUsedTokens / compactionLimitTokens) * 100).toFixed(1))
        : 0;

    const ctxLimit = compactionLimitTokens;
    const ctxPct = ctxLimit > 0 ? Math.min(100, +((ctxTotal / ctxLimit) * 100).toFixed(1)) : 0;

    const latestPromptTokens = ctxCached + ctxFreshInput;
    const latestCacheHitPct =
      latestPromptTokens > 0 ? +((ctxCached / latestPromptTokens) * 100).toFixed(1) : 0;
    const sessionPromptTokens = sessionCacheReadTokens + sessionInputTokens;
    const sessionCacheHitPct =
      sessionPromptTokens > 0 ? +((sessionCacheReadTokens / sessionPromptTokens) * 100).toFixed(1) : 0;

    const channelDetails = scaleContextChannelDetails(
      detailSource,
      detailBaseChannels,
      channels
    );

    return {
      latestCacheHitPct,
      sessionCacheHitPct,
      context: {
        totalTokens: ctxTotal,
        limitTokens: ctxLimit,
        usedPct: ctxPct,
        compactionUsedTokens,
        compactionLimitTokens,
        compactionUsedPct,
        messagesTokens: ctxMessages,
        userInputTokens: ctxUserInput,
        assistantTokens: ctxAssistant,
        toolResultsTokens: ctxToolResults,
        subagentTokens: ctxSubagent,
        checkpointTokens: ctxCheckpoint,
        systemToolsTokens: ctxSystemTools,
        mcpToolsTokens: ctxMcpTools,
        skillsTokens: ctxSkills,
        systemPromptTokens: ctxSystemPrompt,
        userRulesTokens: ctxUserRules,
        cachedTokens: ctxCached,
        freshInputTokens: ctxFreshInput,
        thinkingTokens: ctxThinking,
        responseTokens: ctxResponse,
        ...(channelDetails ? { channelDetails } : {}),
      },
    };

  }
}

export function projectDisplayStep(st) {
  const {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, isFailedAttemptStep, isReverted, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    streamBufferedHint, anomaly, anomalySig,
    safetyReview, safetyReviewSig,
    cacheDiagnosis, cacheDiagnosisSig,
    railEvent, railIncoming, parentAgentId, railSig,
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  } = st;
  return {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep,
    ...(isFailedAttemptStep ? { isFailedAttemptStep: true } : {}),
    ...(isReverted ? { isReverted: true } : {}),
    modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    ...(streamBufferedHint ? { streamBufferedHint: true } : {}),
    ...(anomaly ? { anomaly, anomalySig } : {}),
    ...(safetyReview ? { safetyReview, safetyReviewSig } : {}),
    ...(cacheDiagnosis ? { cacheDiagnosis, cacheDiagnosisSig } : {}),
    ...(railEvent ? { railEvent } : {}),
    ...(railIncoming ? { railIncoming } : {}),
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(railSig ? { railSig } : {}),
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  };
}

function sameOptionalDisplayPayload(prevVal, prevSig, nextVal, nextSig) {
  const hasPrev = Boolean(prevVal);
  const hasNext = Boolean(nextVal);
  if (hasPrev !== hasNext) return false;
  if (!hasPrev) return true;
  if (prevSig !== nextSig) return false;
  return prevVal === nextVal || isDeepStrictEqual(prevVal, nextVal);
}

/**
 * Exact display-projection equality between a previously projected step (`before`)
 * and a raw or projected source step (`after`) without allocating a projected copy.
 */
export function areExactDisplayStepsEqual(before, after) {
  if (before === after) return true;
  if (!before || !after) return false;
  return (
    before.stepIndex === after.stepIndex && before.createdAtMs === after.createdAtMs &&
    before.isCompactionStep === after.isCompactionStep && before.isImageGenStep === after.isImageGenStep &&
    Boolean(before.isFailedAttemptStep) === Boolean(after.isFailedAttemptStep) &&
    Boolean(before.isReverted) === Boolean(after.isReverted) &&
    before.modelKey === after.modelKey && before.modelShort === after.modelShort &&
    before.modelLabel === after.modelLabel && before.modelUpstream === after.modelUpstream &&
    before.responseModel === after.responseModel && before.modelSource === after.modelSource &&
    before.tokPerSec === after.tokPerSec && before.streamTokPerSec === after.streamTokPerSec &&
    before.ttftSec === after.ttftSec && before.totalDurationSec === after.totalDurationSec &&
    before.nativeStreamSec === after.nativeStreamSec && before.thinkingDurationSec === after.thinkingDurationSec &&
    before.hasToolCalls === after.hasToolCalls && before.selectedSpeedReason === after.selectedSpeedReason &&
    before.streamSpeedReason === after.streamSpeedReason &&
    Boolean(before.streamBufferedHint) === Boolean(after.streamBufferedHint) &&
    before.contextTokens === after.contextTokens && before.inputTokens === after.inputTokens &&
    before.cacheReadTokens === after.cacheReadTokens && before.outputTokens === after.outputTokens &&
    before.thinkingTokens === after.thinkingTokens && before.responseTokens === after.responseTokens &&
    before.cacheHitPct === after.cacheHitPct && before.costUsd === after.costUsd &&
    before.inCostUsd === after.inCostUsd && before.cacheCostUsd === after.cacheCostUsd &&
    before.outCostUsd === after.outCostUsd && before.agentId === after.agentId &&
    before.agentCascadeId === after.agentCascadeId && before.agentKind === after.agentKind &&
    before.agentOrdinal === after.agentOrdinal && before.agentCustomRole === after.agentCustomRole &&
    before.agentLabel === after.agentLabel && before.agentBadge === after.agentBadge &&
    before.agentRole === after.agentRole && before.agentIndex === after.agentIndex &&
    before.isSubagent === after.isSubagent && before.isSideQuestion === after.isSideQuestion &&
    before.sideIndex === after.sideIndex && before.turnIndex === after.turnIndex &&
    before.isTurnStart === after.isTurnStart && before.isLatestTurn === after.isLatestTurn &&
    before.turnPrompt === after.turnPrompt && before.turnPromptClean === after.turnPromptClean &&
    before.turnHasMedia === after.turnHasMedia && before.turnMediaOnly === after.turnMediaOnly &&
    before.rootTurnIndex === after.rootTurnIndex && before.isRootTurnStart === after.isRootTurnStart &&
    before.isRootLatestTurn === after.isRootLatestTurn && before.rootTurnPrompt === after.rootTurnPrompt &&
    before.rootTurnPromptClean === after.rootTurnPromptClean &&
    before.rootTurnHasMedia === after.rootTurnHasMedia && before.rootTurnMediaOnly === after.rootTurnMediaOnly &&
    sameOptionalDisplayPayload(before.anomaly, before.anomalySig, after.anomaly, after.anomalySig) &&
    sameOptionalDisplayPayload(before.safetyReview, before.safetyReviewSig, after.safetyReview, after.safetyReviewSig) &&
    sameOptionalDisplayPayload(before.cacheDiagnosis, before.cacheDiagnosisSig, after.cacheDiagnosis, after.cacheDiagnosisSig) &&
    String(before.parentAgentId || '') === String(after.parentAgentId || '') &&
    String(before.railSig || '') === String(after.railSig || '') &&
    sameOptionalDisplayPayload(before.railEvent, before.railSig, after.railEvent, after.railSig) &&
    sameOptionalDisplayPayload(before.railIncoming, before.railSig, after.railIncoming, after.railSig)
  );
}

export function haveSameDisplaySteps(previous, current) {
  if (!previous || !current) return previous === current;
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i += 1) {
    if (!areExactDisplayStepsEqual(previous[i], current[i])) return false;
  }
  return true;
}

const STEP_PATCH_MAX_CHANGED_RATIO = 0.6;

export function computeDisplayStepListDiff(previousProjected, currentRaw, previousRaw = null) {
  const prevLen = previousProjected.length;
  const curLen = currentRaw.length;
  if (previousProjected === currentRaw) {
    return { unchanged: true, projected: previousProjected, oldLength: prevLen, newLength: curLen, prefix: curLen, suffix: 0, items: [] };
  }
  const minLen = Math.min(prevLen, curLen);
  let suffix = 0;
  while (suffix < minLen && ((previousRaw && previousRaw[prevLen - 1 - suffix] === currentRaw[curLen - 1 - suffix]) ||
      areExactDisplayStepsEqual(previousProjected[prevLen - 1 - suffix], currentRaw[curLen - 1 - suffix]))) {
    suffix += 1;
  }
  let prefix = 0;
  const maxPrefix = minLen - suffix;
  while (prefix < maxPrefix && ((previousRaw && previousRaw[prefix] === currentRaw[prefix]) ||
      areExactDisplayStepsEqual(previousProjected[prefix], currentRaw[prefix]))) {
    prefix += 1;
  }
  if (prevLen === curLen && prefix + suffix === curLen) {
    return { unchanged: true, projected: previousProjected, oldLength: prevLen, newLength: curLen, prefix: curLen, suffix: 0, items: [] };
  }
  const changedCount = curLen - suffix - prefix;
  const items = new Array(changedCount);
  for (let i = 0; i < changedCount; i += 1) {
    items[i] = projectDisplayStep(currentRaw[prefix + i]);
  }
  const projected = new Array(curLen);
  for (let i = 0; i < prefix; i += 1) projected[i] = previousProjected[i];
  for (let i = 0; i < changedCount; i += 1) projected[prefix + i] = items[i];
  for (let i = 0; i < suffix; i += 1) projected[prefix + changedCount + i] = previousProjected[prevLen - suffix + i];
  return { unchanged: false, projected, oldLength: prevLen, newLength: curLen, prefix, suffix, items };
}

function materializeDisplayStepPatch(projectedSteps, transition, totalStepCount) {
  if (!transition || !Array.isArray(transition.lists) || totalStepCount <= 0) return null;
  let changedItems = 0;
  const wireLists = [];
  for (const meta of transition.lists) {
    const list = projectedSteps[meta.listIndex];
    if (!Array.isArray(list) || list.length !== meta.newLength) return null;
    const endIdx = meta.newLength - meta.suffix;
    if (meta.prefix < 0 || meta.suffix < 0 || endIdx < meta.prefix) return null;
    const items = endIdx > meta.prefix ? list.slice(meta.prefix, endIdx) : [];
    changedItems += items.length;
    wireLists.push({
      listIndex: meta.listIndex,
      agentId: meta.agentId,
      agentCascadeId: meta.agentCascadeId,
      oldLength: meta.oldLength,
      newLength: meta.newLength,
      prefix: meta.prefix,
      suffix: meta.suffix,
      items,
    });
  }
  if (changedItems >= totalStepCount * STEP_PATCH_MAX_CHANGED_RATIO) return null;
  return { baseRevision: transition.baseRevision, lists: wireLists };
}

export function resolveDisplayStepTransition(previous, sourceSteps, active, agents, { requestedRevision = '', displayDelta = false } = {}) {
  const diffs = new Array(sourceSteps.length);
  let allUnchanged = true;
  let canPatch = Boolean(previous && Array.isArray(previous.steps) && previous.steps.length === sourceSteps.length);
  for (let i = 0; i < sourceSteps.length; i += 1) {
    const raw = sourceSteps[i];
    const prevSteps = canPatch ? previous.steps[i] : undefined;
    if (canPatch && raw && previous.sources?.[i]?.deref() === raw && Array.isArray(prevSteps)) {
      const len = prevSteps.length;
      diffs[i] = { unchanged: true, projected: prevSteps, oldLength: len, newLength: len, prefix: len, suffix: 0, items: [] };
    } else if (canPatch && Array.isArray(prevSteps) && Array.isArray(raw)) {
      const d = computeDisplayStepListDiff(prevSteps, raw, previous.sources?.[i]?.deref());
      if (!d.unchanged) allUnchanged = false;
      diffs[i] = d;
    } else if (canPatch && !prevSteps && !raw) {
      diffs[i] = { unchanged: true, projected: undefined };
    } else {
      allUnchanged = false;
      canPatch = false;
      diffs[i] = { unchanged: false, projected: raw?.map(projectDisplayStep) };
    }
  }
  if (previous && allUnchanged) {
    const stepPatch =
      displayDelta && requestedRevision && requestedRevision !== previous.revision && previous.transition?.baseRevision === requestedRevision
        ? materializeDisplayStepPatch(previous.steps, previous.transition, previous.stepCount)
        : null;
    return { reused: true, projected: previous.steps, transition: previous.transition || null, stepPatch };
  }
  const projected = diffs.map((d) => d.projected);
  let totalSteps = 0;
  let changedItems = 0;
  for (const d of diffs) {
    if (Array.isArray(d.projected)) totalSteps += d.projected.length;
    if (Array.isArray(d.items)) changedItems += d.items.length;
  }
  let transition = null;
  let stepPatch = null;
  if (canPatch && previous?.revision) {
    const metaLists = [];
    const wireLists = [];
    for (let i = 0; i < diffs.length; i += 1) {
      const d = diffs[i];
      if (!Array.isArray(d.projected)) continue;
      const agentId = i === 0 ? 'main' : String(agents[i - 1]?.agentId || '');
      const agentCascadeId = i === 0 ? String(active?.cascadeId || '') : String(agents[i - 1]?.cascadeId || '');
      metaLists.push({ listIndex: i, agentId, agentCascadeId, oldLength: d.oldLength, newLength: d.newLength, prefix: d.prefix, suffix: d.suffix });
      wireLists.push({ listIndex: i, agentId, agentCascadeId, oldLength: d.oldLength, newLength: d.newLength, prefix: d.prefix, suffix: d.suffix, items: d.items });
    }
    transition = { baseRevision: previous.revision, lists: metaLists };
    if (displayDelta && requestedRevision === previous.revision && totalSteps > 0 && changedItems < totalSteps * STEP_PATCH_MAX_CHANGED_RATIO) {
      stepPatch = { baseRevision: previous.revision, lists: wireLists };
    }
  }
  return { reused: false, projected, totalSteps, transition, stepPatch };
}
