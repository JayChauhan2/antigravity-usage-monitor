/** @fileoverview 轨迹步骤的上下文、撤回、账号归属、任务与子代理元数据处理。 */

import { extractLatestTaskSteps } from '../metrics/tool-summary.mjs';
import { extractSwarmMetaFromSteps } from '../metrics/activity.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  alignContextChannelsToPrompt,
  isReliableApiContextPrompt,
} from '../../shared/telemetry-display-rules.mjs';

export function normalizeScannerOwnerAccount(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * 为会话步骤维护细粒度账号归属：
 * - 已存在于旧缓存中的历史步骤保留原归属账号（兼容跨账号续聊同一会话）；
 * - 切换账号后在该会话中新产生的步骤写入当前活跃账号 `step.accountName`，仅供「可用额度」按账号隔离统计。
 */
const MAX_PRESERVED_BREAKDOWN_STEPS = 64;

function scaleStaticChannelDetails(rawDetails, scale = 1) {
  if (!rawDetails || typeof rawDetails !== 'object') return null;
  const effScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const out = {};
  for (const key of ['systemTools', 'mcpTools', 'skills', 'systemPrompt', 'userRules']) {
    const list = Array.isArray(rawDetails[key]) ? rawDetails[key] : null;
    if (!list || list.length === 0) continue;
    out[key] = list.map((item) => ({
      ...item,
      tokens:
        effScale === 1
          ? Math.max(0, Math.round(Number(item.tokens || 0)))
          : Math.max(Number(item.tokens || 0) > 0 ? 1 : 0, Math.round(Number(item.tokens || 0) * effScale)),
    }));
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function hasStaticContextBreakdownWithoutDetails(cached) {
  const steps = Array.isArray(cached?.steps) ? cached.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const cb = steps[i]?.contextBreakdown;
    if (!cb || typeof cb !== 'object') continue;
    if (cb.details && typeof cb.details === 'object') return false;
    const staticSum =
      Number(cb.systemToolsTokens || 0) +
      Number(cb.mcpToolsTokens || 0) +
      Number(cb.skillsTokens || 0) +
      Number(cb.systemPromptTokens || 0) +
      Number(cb.userRulesTokens || 0);
    return staticSum > 0;
  }
  return false;
}

function extractStaticContextFromStep(st, prevPromptTokens = 0, preferredStaticScale = 0) {
  const bd = st?.contextBreakdown;
  if (!bd || typeof bd !== 'object') return null;
  const sysPrompt = Math.max(0, Number(bd.systemPromptTokens || 0));
  const sysTools = Math.max(0, Number(bd.systemToolsTokens || 0));
  const mcpTools = Math.max(0, Number(bd.mcpToolsTokens || 0));
  const skills = Math.max(0, Number(bd.skillsTokens || 0));
  const userRules = Math.max(0, Number(bd.userRulesTokens || 0));
  const staticSum = sysPrompt + sysTools + mcpTools + skills + userRules;
  if (staticSum <= 0) return null;

  const rawMessages = Math.max(0, Number(bd.messagesTokens || 0));
  const hasGranularMsg = Object.prototype.hasOwnProperty.call(bd, 'toolResultsTokens');
  let userInput = hasGranularMsg ? Math.max(0, Number(bd.userInputTokens || 0)) : rawMessages;
  const assistant = Math.max(0, Number(bd.assistantTokens || 0));
  const toolResults = Math.max(0, Number(bd.toolResultsTokens || 0));
  const subagent = Math.max(0, Number(bd.subagentTokens || 0));
  const checkpoint = Math.max(0, Number(bd.checkpointTokens || 0));
  const msgSubtotal = userInput + assistant + toolResults + subagent + checkpoint;
  if (rawMessages > msgSubtotal) {
    userInput += rawMessages - msgSubtotal;
  }
  const rawTotal = staticSum + userInput + assistant + toolResults + subagent + checkpoint;
  const promptTokens =
    Math.max(0, Number(st?.inputTokens || 0)) + Math.max(0, Number(st?.cacheReadTokens || 0));
  const canAlign = isReliableApiContextPrompt({
    promptTokens,
    cacheReadTokens: st?.cacheReadTokens,
    rawBreakdownTotal: rawTotal,
    nonEvictableRawTotal: staticSum + checkpoint,
    prevPromptTokens,
  });
  if (!canAlign) {
    const details = scaleStaticChannelDetails(bd.details, 1);
    return {
      systemPromptTokens: Math.round(sysPrompt),
      systemToolsTokens: Math.round(sysTools),
      mcpToolsTokens: Math.round(mcpTools),
      skillsTokens: Math.round(skills),
      userRulesTokens: Math.round(userRules),
      ...(details ? { details } : {}),
    };
  }
  const aligned = alignContextChannelsToPrompt(
    {
      systemPrompt: sysPrompt,
      systemTools: sysTools,
      mcpTools: mcpTools,
      skills,
      userRules,
      checkpoint,
      userInput,
      assistant,
      toolResults,
      subagent,
    },
    promptTokens,
    { preferredStaticScale }
  );
  const alignedStaticSum =
    aligned.systemPrompt +
    aligned.systemTools +
    aligned.mcpTools +
    aligned.skills +
    aligned.userRules;
  const scale = staticSum > 0 ? alignedStaticSum / staticSum : 1;
  const details = scaleStaticChannelDetails(bd.details, scale);

  return {
    systemPromptTokens: aligned.systemPrompt,
    systemToolsTokens: aligned.systemTools,
    mcpToolsTokens: aligned.mcpTools,
    skillsTokens: aligned.skills,
    userRulesTokens: aligned.userRules,
    ...(details ? { details } : {}),
  };
}

function isSameHistoricalStep(nextStep, prevStep) {
  if (!nextStep || !prevStep || typeof nextStep !== 'object' || typeof prevStep !== 'object') {
    return false;
  }
  if (Number(nextStep.stepIndex) !== Number(prevStep.stepIndex)) return false;
  if (Boolean(nextStep.isCompactionStep) !== Boolean(prevStep.isCompactionStep)) return false;
  if (
    Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
    Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
    Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0)
  ) {
    return false;
  }
  const nextTs = Number(nextStep.createdAtMs || 0);
  const prevTs = Number(prevStep.createdAtMs || 0);
  if (nextTs > 0 && prevTs > 0 && Math.abs(nextTs - prevTs) > 2000) {
    return false;
  }
  return true;
}

function isSameStepSlot(nextStep, prevStep) {
  if (!nextStep || !prevStep || typeof nextStep !== 'object' || typeof prevStep !== 'object') {
    return false;
  }
  if (Number(nextStep.stepIndex) !== Number(prevStep.stepIndex)) return false;
  if (Boolean(nextStep.isCompactionStep) !== Boolean(prevStep.isCompactionStep)) return false;
  if (Boolean(nextStep.isImageGenStep) !== Boolean(prevStep.isImageGenStep)) return false;
  const nextTs = Number(nextStep.createdAtMs || 0);
  const prevTs = Number(prevStep.createdAtMs || 0);
  if (nextTs > 0 && prevTs > 0) {
    if (Math.abs(nextTs - prevTs) > 2000) return false;
    if (
      nextTs !== prevTs &&
      prevStep.isComplete === true &&
      nextStep.isComplete === true &&
      (Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
        Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
        Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0))
    ) {
      return false;
    }
    return true;
  }
  const prevHasTokens =
    Number(prevStep.inputTokens || 0) +
      Number(prevStep.cacheReadTokens || 0) +
      Number(prevStep.outputTokens || 0) >
    0;
  if (
    prevHasTokens &&
    prevStep.isComplete !== false &&
    (Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
      Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
      Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0))
  ) {
    return false;
  }
  return true;
}

/**
 * 宿主执行「撤销到此处」回退对话分支时，保留已发生过的历史调用步骤并标记 `isReverted: true`，
 * 确保历史 Token / 费用 / 额度统计不回缩，同时支持回退后继续在同一 `stepIndex` 上分叉产生新步骤。
 */
export function mergeRetainedRevertedSteps(liveSteps, prev) {
  const safeLive = Array.isArray(liveSteps) ? liveSteps : [];
  if (!prev || prev.offlineTranscriptFallback) return safeLive;
  const isLegacySchemaPrev =
    !prev.contextLimitTelemetry ||
    !prev.speedClearedTelemetry ||
    !prev.turnRailTelemetry ||
    Number(prev.contextGroupsTelemetry || 0) < 3 ||
    Number(prev.anomalyTelemetry || 0) < 2 ||
    !prev.imageGenTelemetry;
  if (isLegacySchemaPrev) return safeLive;
  const prevSteps = Array.isArray(prev.steps) ? prev.steps : [];
  if (prevSteps.length === 0) return safeLive;

  const liveByIndex = new Map();
  for (const st of safeLive) {
    if (!st || typeof st !== 'object') continue;
    const idx = Number(st.stepIndex);
    if (Number.isFinite(idx)) {
      liveByIndex.set(idx, st);
    }
  }

  const retainedReverted = [];
  for (const ps of prevSteps) {
    if (!ps || typeof ps !== 'object' || ps.isFailedAttemptStep) continue;
    const idx = Number(ps.stepIndex);
    const liveMatch = Number.isFinite(idx) ? liveByIndex.get(idx) : null;
    if (ps.isReverted) {
      if (liveMatch && isSameHistoricalStep(liveMatch, ps)) {
        continue;
      }
      retainedReverted.push(ps);
      continue;
    }
    if (!liveMatch || !isSameStepSlot(liveMatch, ps)) {
      retainedReverted.push({ ...ps, isReverted: true });
    }
  }

  if (retainedReverted.length === 0) return safeLive;

  const merged = [...safeLive, ...retainedReverted];
  merged.sort((a, b) => {
    const ta = Number(a?.createdAtMs || 0);
    const tb = Number(b?.createdAtMs || 0);
    if (ta !== tb) return ta - tb;
    const ia = Number(a?.stepIndex ?? 0);
    const ib = Number(b?.stepIndex ?? 0);
    if (ia !== ib) return ia - ib;
    return (a?.isReverted ? 0 : 1) - (b?.isReverted ? 0 : 1);
  });
  return merged;
}

/**
 * 宿主只保留末尾一条完整 `gen_metadata` 并裁剪历史拆解；对话运行或回退重扫时，
 * 为当前活跃窗口内（最近压缩前锚点至末尾，最多保留 64 步）完全匹配的未变更历史步保留已缓存的 `contextBreakdown`，
 * 同时维护紧凑的 5 通道静态基线，确保回退到任意较早轮次后上下文窗口拆解不归零。
 */
export function preserveCachedContextTelemetry(steps, prev) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      steps,
      lastKnownStaticContext: prev?.lastKnownStaticContext || null,
    };
  }

  let preservedSteps = steps;
  const prevSteps = Array.isArray(prev?.steps) ? prev.steps : [];
  if (prevSteps.length > 0) {
    const prevWithBdByIdx = new Map();
    for (const ps of prevSteps) {
      if (!ps || typeof ps !== 'object' || !ps.contextBreakdown) continue;
      const idx = Number(ps.stepIndex);
      if (Number.isFinite(idx) && (!ps.isReverted || !prevWithBdByIdx.has(idx))) {
        prevWithBdByIdx.set(idx, ps);
      }
    }

    if (prevWithBdByIdx.size > 0) {
      let lastCompIdx = -1;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        if (steps[i]?.isCompactionStep) {
          lastCompIdx = i;
          break;
        }
      }
      let keepStartIdx = Math.max(0, steps.length - MAX_PRESERVED_BREAKDOWN_STEPS);
      if (lastCompIdx >= 0) {
        const anchorIdx = Math.max(0, lastCompIdx - 1);
        keepStartIdx = Math.max(keepStartIdx, anchorIdx);
      }

      let mutated = false;
      const nextList = steps.map((st, pos) => {
        if (!st || st.isCompactionStep || st.contextBreakdown || pos < keepStartIdx) {
          return st;
        }
        const idx = Number(st.stepIndex);
        const matchedPrev = Number.isFinite(idx) ? prevWithBdByIdx.get(idx) : null;
        if (!matchedPrev || !isSameHistoricalStep(st, matchedPrev)) {
          return st;
        }
        mutated = true;
        return {
          ...st,
          contextBreakdown: matchedPrev.contextBreakdown,
          ...(!st.reportedContextLimitTokens && matchedPrev.reportedContextLimitTokens
            ? {
                reportedContextLimitTokens: matchedPrev.reportedContextLimitTokens,
                maxContextBudgetTokens: matchedPrev.maxContextBudgetTokens,
              }
            : {}),
        };
      });
      if (mutated) {
        preservedSteps = nextList;
      }
    }
  }

  let lastKnownStaticContext = null;
  for (let i = preservedSteps.length - 1; i >= 0; i -= 1) {
    const cand = preservedSteps[i];
    if (!cand?.contextBreakdown || cand.isReverted) continue;
    const cb = cand.contextBreakdown;
    const rawStaticCheck =
      Math.max(0, Number(cb.systemToolsTokens || 0)) +
      Math.max(0, Number(cb.mcpToolsTokens || 0)) +
      Math.max(0, Number(cb.skillsTokens || 0)) +
      Math.max(0, Number(cb.systemPromptTokens || 0)) +
      Math.max(0, Number(cb.userRulesTokens || 0));
    if (rawStaticCheck <= 0) continue;
    let prevPrompt = 0;
    let compBoundary = -1;
    for (let p = i - 1; p >= 0; p -= 1) {
      const prevSt = preservedSteps[p];
      if (!prevSt || prevSt.isCompactionStep) {
        compBoundary = p;
        break;
      }
      if (prevSt.isImageGenStep || prevSt.isFailedAttemptStep || prevSt.isReverted) continue;
      if (prevPrompt === 0) {
        const pt = Number(prevSt.inputTokens || 0) + Number(prevSt.cacheReadTokens || 0);
        if (pt > 0) prevPrompt = pt;
      }
    }
    let observedScale = 0;
    for (let s = compBoundary + 1; s < i; s += 1) {
      const stS = preservedSteps[s];
      if (!stS?.contextBreakdown || stS.isCompactionStep || stS.isImageGenStep || stS.isFailedAttemptStep || stS.isReverted) {
        continue;
      }
      const sRaw = Number(stS.contextBreakdown.totalTokens || 0);
      const sPrompt = Number(stS.inputTokens || 0) + Number(stS.cacheReadTokens || 0);
      if (sRaw > 0 && sPrompt > 0) {
        const r = sPrompt / sRaw;
        if (r >= 0.65 && r <= 1.05) {
          observedScale = r;
          break;
        }
      }
    }
    const extracted = extractStaticContextFromStep(cand, prevPrompt, observedScale);
    if (extracted) {
      lastKnownStaticContext = extracted;
      break;
    }
  }
  if (!lastKnownStaticContext && prev?.lastKnownStaticContext) {
    lastKnownStaticContext = prev.lastKnownStaticContext;
  }

  return { steps: preservedSteps, lastKnownStaticContext };
}

const TS_LIVE_CHANNEL_STAMP_MAX_AGE_MS = 10 * 60 * 1000;

export function attachStepAccountOwners(
  steps,
  prev,
  currentAccountName,
  entryAccountName,
  activeBillingChannel = ''
) {
  if (!Array.isArray(steps) || steps.length === 0) return steps;
  const activeOwner = normalizeScannerOwnerAccount(currentAccountName);
  const entryOwner = normalizeScannerOwnerAccount(entryAccountName);
  const prevOwner = normalizeScannerOwnerAccount(prev?.accountName);
  const prevSteps = Array.isArray(prev?.steps) ? prev.steps : [];
  const validLiveChannel =
    activeBillingChannel === 'gemini_api' || activeBillingChannel === 'vertex_ai'
      ? activeBillingChannel
      : '';
  const nowMs = Date.now();

  if (prevSteps.length === 0) {
    const initialOwner = prevOwner || activeOwner || entryOwner;
    const needOwner = Boolean(initialOwner && initialOwner !== entryOwner);
    if (!needOwner && !validLiveChannel) return steps;
    let changed = false;
    const mapped = steps.map((s) => {
      const cMs = Number(s?.createdAtMs || 0);
      const isFreshLiveStep =
        validLiveChannel && !s?.billingChannel && cMs > 0 && nowMs - cMs <= TS_LIVE_CHANNEL_STAMP_MAX_AGE_MS;
      if (!needOwner && !isFreshLiveStep) return s;
      changed = true;
      return {
        ...s,
        ...(needOwner ? { accountName: initialOwner } : {}),
        ...(isFreshLiveStep ? { billingChannel: validLiveChannel } : {}),
      };
    });
    return changed ? mapped : steps;
  }

  const prevByIndex = new Map();
  let maxPrevStepIndex = -1;
  let maxPrevCreatedAtMs = 0;
  for (const ps of prevSteps) {
    if (!ps || typeof ps !== 'object') continue;
    const idx = Number(ps.stepIndex);
    if (Number.isFinite(idx)) {
      if (!ps.isReverted) {
        prevByIndex.set(idx, ps);
      }
      if (idx > maxPrevStepIndex) maxPrevStepIndex = idx;
    }
    const cMs = Number(ps.createdAtMs || 0);
    if (cMs > maxPrevCreatedAtMs) maxPrevCreatedAtMs = cMs;
  }

  let mutated = false;
  const out = steps.map((s) => {
    const idx = Number(s?.stepIndex);
    const candidatePrev = Number.isFinite(idx) ? prevByIndex.get(idx) : null;
    const matchedPrev = candidatePrev && isSameStepSlot(s, candidatePrev) ? candidatePrev : null;
    let stepOwner = '';
    let stepChannel = s?.billingChannel || undefined;
    if (matchedPrev) {
      stepOwner = normalizeScannerOwnerAccount(matchedPrev.accountName) || prevOwner;
      if (!stepChannel && matchedPrev.billingChannel) {
        stepChannel = matchedPrev.billingChannel;
      }
    } else {
      const cMs = Number(s?.createdAtMs || 0);
      const hasComparableTs = cMs > 0 && maxPrevCreatedAtMs > 0;
      const isHistoricalBackfill = hasComparableTs
        ? cMs <= maxPrevCreatedAtMs
        : !candidatePrev && Number.isFinite(idx) && maxPrevStepIndex >= 0 && idx <= maxPrevStepIndex;
      stepOwner = isHistoricalBackfill ? prevOwner || activeOwner : activeOwner || prevOwner;
      if (!isHistoricalBackfill && !stepChannel && validLiveChannel) {
        stepChannel = validLiveChannel;
      }
    }
    const storedAccount = stepOwner && stepOwner !== entryOwner ? stepOwner : undefined;
    if (s?.accountName === storedAccount && s?.billingChannel === stepChannel) return s;
    mutated = true;
    const nextStep = { ...s };
    if (storedAccount) nextStep.accountName = storedAccount;
    else delete nextStep.accountName;
    if (stepChannel) nextStep.billingChannel = stepChannel;
    else delete nextStep.billingChannel;
    return nextStep;
  });
  return mutated ? out : steps;
}
export function isUserInputRawStep(step) {
  if (!step || typeof step !== 'object') return false;
  const t = String(step.type || '').toUpperCase();
  return t.includes('USER_INPUT') || Boolean(step.userInput && typeof step.userInput === 'object');
}

export function resolveTurnTaskStepsFromRaw(rawSteps, prevTaskSteps = null) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return prevTaskSteps || null;
  }
  let lastUserPos = -1;
  for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
    if (isUserInputRawStep(rawSteps[i])) {
      lastUserPos = i;
      break;
    }
  }
  if (lastUserPos >= 0) {
    return extractLatestTaskSteps(rawSteps, lastUserPos + 1);
  }
  return extractLatestTaskSteps(rawSteps, 0) || prevTaskSteps || null;
}

export function mergeLiveStepsWithActiveBackgroundTasks(rawSteps, activeBackgroundTasks) {
  const base = Array.isArray(rawSteps) ? rawSteps : [];
  if (!Array.isArray(activeBackgroundTasks) || activeBackgroundTasks.length === 0) {
    return base;
  }
  if (base.length === 0) {
    return activeBackgroundTasks;
  }
  const existingIdx = new Set();
  for (const st of base) {
    const idx = Number(st?.idx ?? st?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
    if (Number.isFinite(idx)) existingIdx.add(idx);
  }
  const missing = [];
  for (const bg of activeBackgroundTasks) {
    const idx = Number(bg?.idx ?? bg?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
    if (!Number.isFinite(idx) || !existingIdx.has(idx)) {
      missing.push(bg);
    }
  }
  return missing.length > 0 ? [...missing, ...base] : base;
}

export function collectOrchestratorExecModelsFromRaw(rawSteps = [], generatorMeta = []) {
  const out = new Set();
  const collectPc = (pc) => {
    const execModel = pc?.planExecuteConfig?.executionModel;
    if (typeof execModel !== 'string' || !execModel.trim()) return;
    const cleanExec = execModel.trim();
    const cleanPlan = String(pc?.planModel || '').trim();
    if (
      /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
        `${pc?.modelName || ''} ${cleanPlan}`
      ) ||
      (cleanPlan && cleanExec !== cleanPlan)
    ) {
      out.add(cleanExec);
    }
  };
  for (const gm of generatorMeta || []) {
    collectPc(gm?.plannerConfig);
  }
  for (const st of rawSteps || []) {
    const inlineList = st?.metadata?.generatorMetadata;
    if (Array.isArray(inlineList)) {
      for (const g of inlineList) collectPc(g?.plannerConfig);
    }
  }
  return Array.from(out);
}

export function findLastExplicitDonorStep(steps, maxCount) {
  const limit = Math.min(Array.isArray(steps) ? steps.length : 0, maxCount);
  for (let i = limit - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (
      st &&
      !st.isImageGenStep &&
      st.modelKey &&
      st.modelKey !== 'unknown' &&
      st.modelSource !== 'inferred_compaction' &&
      st.modelSource !== 'legacy_unverified'
    ) {
      return st;
    }
  }
  return null;
}

function isCloudDevboxOriginCascadeId(originCid) {
  return typeof originCid === 'string' && originCid.includes('/');
}

export function filterClonedTrajectorySteps(rawSteps, generatorMeta, targetCidLower) {
  if (!targetCidLower) {
    return { steps: rawSteps || [], generatorMeta: generatorMeta || [] };
  }
  const filteredSteps = (rawSteps || []).filter((s) => {
    const originCid = String(s?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
      .trim()
      .toLowerCase();
    return !originCid || originCid === targetCidLower || isCloudDevboxOriginCascadeId(originCid);
  });
  const filteredGen = (generatorMeta || []).filter((gm) => {
    const gmCid = String(gm?.chatModel?.customMetadata?.cascade_id || '')
      .trim()
      .toLowerCase();
    return !gmCid || gmCid === targetCidLower || isCloudDevboxOriginCascadeId(gmCid);
  });
  return { steps: filteredSteps, generatorMeta: filteredGen };
}

/**
 * 清洗并裁剪 `subagentSpec`，仅保留 UI 与分组所需的 `typeName` 和 `role`，
 * 剔除体积较大的 `initialPrompt`，避免膨胀 `trajectory_usage_cache.json`。
 *
 * @param {object|null|undefined} rawSpec
 * @returns {{ typeName: string, role: string } | null}
 */
export function sanitizeSubagentSpec(rawSpec) {
  if (!rawSpec || typeof rawSpec !== 'object') return null;
  const typeName = String(rawSpec.typeName || '').trim();
  const role = String(rawSpec.role || '').trim();
  if (!typeName && !role) return null;
  return { typeName, role };
}

/**
 * 按字段合并两个来源的 `subagentSpec`，避免仅含 `typeName` 的元数据覆盖掉父步骤中的 `role`。
 *
 * @param {object|null|undefined} primary
 * @param {object|null|undefined} secondary
 * @returns {{ typeName: string, role: string } | null}
 */
export function mergeSubagentSpecs(primary, secondary) {
  const a = sanitizeSubagentSpec(primary);
  const b = sanitizeSubagentSpec(secondary);
  if (!a && !b) return null;
  return {
    typeName: a?.typeName || b?.typeName || '',
    role: a?.role || b?.role || '',
  };
}

/**
 * 从主/父会话的原始轨迹步骤 (`CORTEX_STEP_TYPE_INVOKE_SUBAGENT`) 中提取派生子代理列表。
 *
 * @param {object[]} [rawSteps=[]]
 * @returns {Array<{ cascadeId: string, role: string, typeName: string, createdTimeMs: number, spawnOrder: number }>}
 */
export function extractSubagentRefsFromSteps(rawSteps = []) {
  const refsMap = new Map();
  let orderCounter = 0;
  for (const st of rawSteps || []) {
    const inv = st?.invokeSubagent;
    if (!inv) {
      const tcName = String(st?.metadata?.toolCall?.name || '')
        .trim()
        .toLowerCase()
        .replace(/^default_api:/, '');
      const renderInfo = tcName === 'swarm' ? st?.generic?.result?.stepRenderInfo : null;
      if (renderInfo && String(renderInfo.titlePrefix || '').trim().toLowerCase() === 'spawned') {
        const createdTimeMs = parseIsoMs(st?.metadata?.createdAt) || 0;
        for (const blk of Array.isArray(renderInfo.contentBlocks) ? renderInfo.contentBlocks : []) {
          const cid = String(blk?.agent?.conversationId || '').trim().toLowerCase();
          if (!cid) continue;
          const memberName = String(blk?.agent?.title || '').replace(/^@+/, '').trim();
          const prev = refsMap.get(cid);
          refsMap.set(cid, {
            cascadeId: cid,
            role: memberName || prev?.role || '',
            typeName: 'worker',
            createdTimeMs: createdTimeMs || prev?.createdTimeMs || 0,
            spawnOrder: prev ? prev.spawnOrder : orderCounter++,
          });
        }
      }
      continue;
    }
    let toolArgs = {};
    const argsJson = st?.metadata?.toolCall?.argumentsJson;
    if (typeof argsJson === 'string' && argsJson.trim()) {
      try {
        toolArgs = JSON.parse(argsJson);
      } catch {
        // 忽略非标准 JSON
      }
    }
    const subSpecs = Array.isArray(inv.subagents) ? inv.subagents : [];
    const results = Array.isArray(inv.results) ? inv.results : [];
    const createdTimeMs = parseIsoMs(st?.metadata?.createdAt) || 0;
    const count = Math.max(
      subSpecs.length,
      results.length,
      inv.conversationId || inv.subagentConversationId ? 1 : 0
    );
    for (let idx = 0; idx < count; idx++) {
      const resItem = results[idx] || {};
      const specItem = subSpecs[idx] || (subSpecs.length === 1 ? subSpecs[0] : {}) || {};
      const fallbackInvCid =
        idx === 0 || count === 1 ? inv.conversationId || inv.subagentConversationId || '' : '';
      const cid = String(
        resItem.conversationId ||
          resItem.subagentConversationId ||
          resItem.cascadeId ||
          specItem.conversationId ||
          specItem.subagentConversationId ||
          specItem.cascadeId ||
          fallbackInvCid
      )
        .trim()
        .toLowerCase();
      if (!cid) continue;
      const role = String(specItem.role || toolArgs.Role || toolArgs.role || '').trim();
      const typeName = String(
        specItem.typeName || toolArgs.TypeName || toolArgs.typeName || ''
      ).trim();
      const prev = refsMap.get(cid);
      refsMap.set(cid, {
        cascadeId: cid,
        role: role || prev?.role || '',
        typeName: typeName || prev?.typeName || '',
        createdTimeMs: createdTimeMs || prev?.createdTimeMs || 0,
        spawnOrder: prev ? prev.spawnOrder : orderCounter++,
      });
    }
  }
  return Array.from(refsMap.values());
}

/**
 * 从 `GetCascadeTrajectory` 响应的 `trajectory.metadata` 中提取子代理归属关系与角色元数据。
 *
 * @param {object} trajRes
 * @param {object} [fallback={}]
 */
export function extractTrajectorySubagentMeta(trajRes, fallback = {}) {
  const meta =
    trajRes?.trajectory?.metadata ||
    trajRes?.trajectory?.trajectoryMetadata ||
    trajRes?.trajectoryMetadata ||
    {};
  const parentConversationId = String(
    meta.parentConversationId || fallback.parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const rootConversationId = String(
    meta.rootConversationId || fallback.rootConversationId || parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const subagentSpec = mergeSubagentSpecs(meta.subagentSpec, fallback.subagentSpec);
  const agentScriptName = String(
    meta.agentScript?.name || fallback.agentScriptName || ''
  ).trim();
  const createdTimeMs =
    parseIsoMs(meta.createdAt || meta.createdTime) || fallback.createdTimeMs || 0;
  return {
    parentConversationId,
    rootConversationId,
    subagentSpec,
    agentScriptName,
    createdTimeMs,
  };
}


export function hasMissingTurnRailFields(cached) {
  if (cached?._stepFlags) {
    return Boolean(cached._stepFlags.hasMissingTurnRailFields);
  }
  const steps = cached?.steps || [];
  const lastCachedStep = steps[steps.length - 1];
  if (!lastCachedStep) return false;
  return !Object.prototype.hasOwnProperty.call(lastCachedStep, 'turnIndex');
}

export function hasDroppedContextGroups(cached) {
  const grpVer = Number(cached?.contextGroupsTelemetry || 0);
  if (grpVer >= 3) return false;
  const steps = cached?.steps || [];
  if (grpVer === 2) {
    if (cached?._stepFlags) {
      return steps.length > 0 && !cached._stepFlags.hasAnyContextBreakdown;
    }
    return steps.length > 0 && !steps.some((st) => Boolean(st?.contextBreakdown));
  }
  if (steps.some((st) => st?.isCompactionStep)) {
    return true;
  }
  if (cached?.contextGroupsTelemetry) return false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i];
    if (!st || st.isCompactionStep) break;
    if (st.contextBreakdown) {
      const cb = st.contextBreakdown;
      const cbSum =
        Number(cb.totalTokens || 0) ||
        Number(cb.messagesTokens || 0) +
          Number(cb.systemToolsTokens || 0) +
          Number(cb.mcpToolsTokens || 0) +
          Number(cb.skillsTokens || 0) +
          Number(cb.systemPromptTokens || 0) +
          Number(cb.userRulesTokens || 0);
      return Number(st.estimatedContextTokens || 0) > cbSum;
    }
  }
  return false;
}

export function needsWakeupTurnRefresh(conv, cached) {
  if (!conv?.isSubagent || conv.isSideQuestion || cached?.wakeupTurnTelemetry) return false;
  if (cached?._stepFlags) {
    return (cached.steps?.length || 0) > 0 && !cached._stepFlags.hasAnyTurnIndex;
  }
  const steps = cached?.steps || [];
  return steps.length > 0 && steps.every((s) => !s?.turnIndex);
}

/**
 * 解析会话的父级/根级归属关系，并将独立 `/fork` 会话与旁路提问、真实嵌套子代理区分开。
 *
 * 独立 `/fork` 会话仅携带 `forkParentConversationId`（无显式 `parentConversationId` / `rootConversationId` / `subagentSpec` 且非旁路提问），
 * 必须保持顶层根会话身份，并忽略旧缓存里误标的子代理/父会话字段。
 */
export function resolveConversationParentContext({
  cidLower,
  isSideQuestion,
  item,
  localSum,
  sqParentInfo,
  cached,
}) {
  const rawMeta = item?.trajectoryMetadata || item?.metadata || {};
  const rawMetaParentCid = String(rawMeta.parentConversationId || '').trim().toLowerCase();
  const localSumParentCid = String(localSum?.parentConversationId || '').trim().toLowerCase();
  const sqParentCid = String(sqParentInfo?.parentConversationId || '').trim().toLowerCase();
  const forkParentCid = String(
    item?.forkParentConversationId || localSum?.forkParentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const rawRootCid = String(
    rawMeta.rootConversationId || localSum?.rootConversationId || ''
  )
    .trim()
    .toLowerCase();
  const isStandaloneForkRoot =
    !isSideQuestion &&
    Boolean(forkParentCid) &&
    !rawMetaParentCid &&
    !localSumParentCid &&
    !sqParentCid &&
    !(rawRootCid && rawRootCid !== cidLower) &&
    !rawMeta.subagentSpec &&
    !localSum?.subagentSpec &&
    !cached?.subagentSpec;
  const cachedParentCid = isStandaloneForkRoot
    ? ''
    : String(cached?.parentConversationId || cached?.parentCascadeId || '')
        .trim()
        .toLowerCase();
  const parentConversationId =
    rawMetaParentCid ||
    sqParentCid ||
    (isSideQuestion ? forkParentCid : '') ||
    localSumParentCid ||
    cachedParentCid ||
    '';
  const cachedRootCid = isStandaloneForkRoot
    ? ''
    : String(cached?.rootConversationId || '').trim().toLowerCase();
  const rootConversationId =
    (rawRootCid && rawRootCid !== cidLower ? rawRootCid : '') ||
    (cachedRootCid && cachedRootCid !== cidLower ? cachedRootCid : '') ||
    parentConversationId ||
    '';
  const isSubagent =
    isSideQuestion ||
    (!isStandaloneForkRoot && Boolean(cached?.isSubagent)) ||
    Boolean(parentConversationId) ||
    Boolean(rootConversationId && rootConversationId !== cidLower);
  return {
    rawMeta,
    isStandaloneForkRoot,
    parentConversationId,
    rootConversationId,
    isSubagent,
  };
}

/**
 * 原地清洗独立 `/fork` 会话被旧版本误写进缓存/SQLite 账本的子代理归属字段，
 * 完整保留 `steps`、`signature`、`title` 等所有历史数据，无需重扫本地 SQLite 轨迹库。
 *
 * @param {object | null | undefined} cached
 * @returns {object | null} 返回清洗后的浅拷贝；若条目未受污染则返回 `null`。
 */
export function sanitizeStandaloneForkCacheEntry(cached) {
  if (!cached || typeof cached !== 'object') return null;
  const hasPoisonedCachedParent =
    Boolean(cached.isSubagent) ||
    Boolean(String(cached.parentConversationId || '').trim()) ||
    Boolean(String(cached.parentCascadeId || '').trim()) ||
    Boolean(String(cached.rootConversationId || '').trim());
  const hasPoisonedRemoteIncMeta = Boolean(
    String(cached.remoteIncMeta?.trajectoryMetadata?.parentConversationId || '').trim() ||
      String(cached.remoteIncMeta?.trajectoryMetadata?.rootConversationId || '').trim()
  );
  if (!hasPoisonedCachedParent && !hasPoisonedRemoteIncMeta) return null;

  const sanitized = { ...cached };
  delete sanitized.parentConversationId;
  delete sanitized.parentCascadeId;
  delete sanitized.rootConversationId;
  delete sanitized.isSubagent;
  if (hasPoisonedRemoteIncMeta && sanitized.remoteIncMeta) {
    const nextIncMeta = { ...sanitized.remoteIncMeta };
    if (nextIncMeta.trajectoryMetadata && typeof nextIncMeta.trajectoryMetadata === 'object') {
      const nextTrajMeta = { ...nextIncMeta.trajectoryMetadata };
      delete nextTrajMeta.parentConversationId;
      delete nextTrajMeta.rootConversationId;
      if (Object.keys(nextTrajMeta).length > 0) {
        nextIncMeta.trajectoryMetadata = nextTrajMeta;
      } else {
        delete nextIncMeta.trajectoryMetadata;
      }
    }
    sanitized.remoteIncMeta = nextIncMeta;
  }
  return sanitized;
}

const CLOUD_STEPS_PAGE_CONTINUE_MIN = 50;
const CLOUD_STEPS_MAX_PAGES = 32;

export function isCloudProxyGetTrajectoryUnsupportedError(err) {
  const msg = String(err?.message || err || '');
  return /\(501\)|cloudproxy|GetConversation:\s*unimplemented/i.test(msg);
}

function normalizeCloudStepIndices(rawSteps, baseOffset = 0) {
  return (rawSteps || []).map((s, localIdx) => {
    if (!s || typeof s !== 'object') return s;
    const explicitIdx = s.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    if (explicitIdx !== undefined && Number.isFinite(Number(explicitIdx))) return s;
    const globalIdx = baseOffset + localIdx;
    return {
      ...s,
      idx: globalIdx,
      metadata: {
        ...(s.metadata || {}),
        sourceTrajectoryStepInfo: {
          ...(s.metadata?.sourceTrajectoryStepInfo || {}),
          stepIndex: globalIdx,
        },
      },
    };
  });
}

async function paginateCloudStepsFromOffset({
  cascadeId,
  startOffset,
  firstPageSteps,
  callRpc,
  shouldAbort,
  maxStepPages = CLOUD_STEPS_MAX_PAGES,
}) {
  const combined = normalizeCloudStepIndices(firstPageSteps, startOffset);
  if (combined.length < CLOUD_STEPS_PAGE_CONTINUE_MIN) return combined;
  for (let page = 1; page < maxStepPages; page += 1) {
    if (shouldAbort?.()) return null;
    const nextOffset = startOffset + combined.length;
    const pageRes = await callRpc('GetCascadeTrajectorySteps', { cascadeId, stepOffset: nextOffset });
    if (shouldAbort?.()) return null;
    const rawPage = Array.isArray(pageRes?.steps) ? pageRes.steps : [];
    if (rawPage.length === 0) break;
    const firstIdx = rawPage[0]?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    if (firstIdx !== undefined && Number.isFinite(Number(firstIdx)) && Number(firstIdx) < nextOffset - 1) {
      break;
    }
    const normalizedPage = normalizeCloudStepIndices(rawPage, nextOffset);
    let added = 0;
    for (let j = 0; j < normalizedPage.length; j += 1) {
      const st = normalizedPage[j];
      const idx = Number(st?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? nextOffset + j);
      if (Number.isFinite(idx) && idx < nextOffset) continue;
      combined.push(st);
      added += 1;
    }
    if (added === 0 || rawPage.length < CLOUD_STEPS_PAGE_CONTINUE_MIN) break;
  }
  return combined;
}

/**
 * 面向云端对话（`cloud: true` 或 `GetCascadeTrajectory` 返回 `501 cloudproxy: unimplemented`）：
 * 优先复用 `remoteIncrementalCursorMap`（`cloud::<cid>`）做 `GetCascadeTrajectorySteps(stepOffset)` 增量尾读，
 * 冷启动、强刷或遇回退/无新步签名变更时自动全量分页拉取并同步拉取 `GetCascadeTrajectoryGeneratorMetadata`。
 */
export async function fetchCloudTrajectoryViaStepsRpc({
  conv,
  prev,
  cidLower,
  sig,
  isRunning,
  forceRefresh,
  shouldAbort,
  callRpc,
  hasMissingStepFieldsFn,
  cursorMap,
  buildSeedCursorFn,
}) {
  const cloudCursorKey = `cloud::${cidLower}`;
  if (!forceRefresh && prev && cursorMap && typeof buildSeedCursorFn === 'function') {
    let candCursor = cursorMap.get(cloudCursorKey) || null;
    if (!candCursor || prev.steps !== candCursor.stepsRef.deref()) {
      candCursor = buildSeedCursorFn(prev, conv);
    }
    const canUseCloudInc = Boolean(
      candCursor &&
        prev.steps === candCursor.stepsRef.deref() &&
        !prev.offlineTranscriptFallback &&
        prev.contextLimitTelemetry &&
        prev.speedClearedTelemetry &&
        prev.turnRailTelemetry &&
        Number(prev.contextGroupsTelemetry || 0) >= 3 &&
        Number(prev.anomalyTelemetry || 0) >= 2 &&
        Number(prev.contextDetailsTelemetry || 0) >= 1 &&
        prev.imageGenTelemetry &&
        !hasMissingStepFieldsFn(prev) &&
        !hasMissingTurnRailFields(prev) &&
        Array.isArray(prev.subagentRefs) &&
        !prev.swarmMeta &&
        prev.steps.length >= candCursor.stableModelStepsCount &&
        candCursor.stableRawStepOffset > 0
    );
    if (canUseCloudInc) {
      try {
        const [stepsRes, gmRes] = await Promise.all([
          callRpc('GetCascadeTrajectorySteps', {
            cascadeId: conv.cascadeId,
            stepOffset: candCursor.stableRawStepOffset,
          }),
          callRpc('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId: conv.cascadeId,
            generatorMetadataOffset: candCursor.stableGenMetaOffset,
          }).catch(() => ({ generatorMetadata: [] })),
        ]);
        if (shouldAbort?.()) return { aborted: true };
        const rawTailSteps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
        const rawTailGm = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
        if (rawTailSteps.length > 0) {
          const firstIdx = rawTailSteps[0]?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
          const serverIgnoredOffset =
            firstIdx !== undefined &&
            Number.isFinite(Number(firstIdx)) &&
            Number(firstIdx) < candCursor.stableRawStepOffset - 1;
          if (!serverIgnoredOffset) {
            const fullTail = await paginateCloudStepsFromOffset({
              cascadeId: conv.cascadeId,
              startOffset: candCursor.stableRawStepOffset,
              firstPageSteps: rawTailSteps,
              callRpc,
              shouldAbort,
            });
            if (fullTail === null) return { aborted: true };
            const filteredTail = filterClonedTrajectorySteps(fullTail, rawTailGm, cidLower);
            const tailSwarm = extractSwarmMetaFromSteps(filteredTail.steps);
            if (filteredTail.steps.length === fullTail.length && !tailSwarm) {
              const tailModelSteps = extractModelSteps(filteredTail.steps, filteredTail.generatorMeta, {
                turnCounter: candCursor.turnCounter,
                activeTurnIndex: candCursor.activeTurnIndex,
                hasHumanUserTurn: candCursor.hasHumanUserTurn,
                lastCompactionStepIdx: candCursor.lastCompactionStepIdx,
                lastKnownGmStepIdx: candCursor.lastKnownGmStepIdx,
                orchestratorExecModels: candCursor.orchestratorExecModels,
                lastExplicitDonorStep: candCursor.lastExplicitDonorStep,
              });
              const totalRawLen = candCursor.stableRawStepOffset + filteredTail.steps.length;
              const canAcceptEmptyModelTail =
                tailModelSteps.length === 0 &&
                (prev.steps.length === candCursor.stableModelStepsCount ||
                  (isRunning && totalRawLen >= Number(prev.rawStepCount || 0)));
              if (tailModelSteps.length > 0 || canAcceptEmptyModelTail) {
                return {
                  aborted: false,
                  usedIncremental: true,
                  prevCursor: candCursor,
                  incrementalTailModelSteps: tailModelSteps,
                  incrementalKeepPrevSteps: canAcceptEmptyModelTail,
                  trajRes: {
                    incremental: true,
                    isCloudTrajectory: true,
                    cascadeId: conv.cascadeId,
                    numTotalSteps: totalRawLen,
                    rawTableStepCount: totalRawLen,
                    isSideQuestion: candCursor.isSideQuestion,
                    trajectoryType: candCursor.trajectoryType,
                    forkParentConversationId: candCursor.forkParentConversationId,
                    firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
                    trajectory: {
                      metadata: conv.cloudTrajectoryMetadata || candCursor.trajectoryMetadata || {},
                      steps: filteredTail.steps,
                      generatorMetadata: filteredTail.generatorMeta,
                    },
                  },
                };
              }
            }
          }
        } else if (isRunning && prev.signature === sig && prev.steps.length === candCursor.stableModelStepsCount) {
          const totalRaw = Math.max(Number(prev.rawStepCount || 0), candCursor.stableRawStepOffset);
          return {
            aborted: false,
            usedIncremental: true,
            prevCursor: candCursor,
            incrementalTailModelSteps: [],
            incrementalKeepPrevSteps: true,
            trajRes: {
              incremental: true,
              isCloudTrajectory: true,
              cascadeId: conv.cascadeId,
              numTotalSteps: totalRaw,
              rawTableStepCount: totalRaw,
              isSideQuestion: candCursor.isSideQuestion,
              trajectoryType: candCursor.trajectoryType,
              forkParentConversationId: candCursor.forkParentConversationId,
              firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
              trajectory: {
                metadata: conv.cloudTrajectoryMetadata || candCursor.trajectoryMetadata || {},
                steps: [],
                generatorMetadata: rawTailGm,
              },
            },
          };
        }
      } catch {
        // Fall through to full paginated fetch
      }
    }
  }

  const [firstStepsRes, gmRes] = await Promise.all([
    callRpc('GetCascadeTrajectorySteps', { cascadeId: conv.cascadeId, stepOffset: 0 }),
    callRpc('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: conv.cascadeId }).catch(() => ({
      generatorMetadata: [],
    })),
  ]);
  if (shouldAbort?.()) return { aborted: true };
  const firstPage = Array.isArray(firstStepsRes?.steps) ? firstStepsRes.steps : [];
  const allSteps = await paginateCloudStepsFromOffset({
    cascadeId: conv.cascadeId,
    startOffset: 0,
    firstPageSteps: firstPage,
    callRpc,
    shouldAbort,
  });
  if (allSteps === null) return { aborted: true };
  const allGenMeta = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
  return {
    aborted: false,
    usedIncremental: false,
    prevCursor: null,
    incrementalTailModelSteps: null,
    incrementalKeepPrevSteps: false,
    trajRes: {
      isCloudTrajectory: true,
      cascadeId: conv.cascadeId,
      numTotalSteps: allSteps.length,
      rawTableStepCount: allSteps.length,
      trajectory: {
        metadata: conv.cloudTrajectoryMetadata || {},
        steps: allSteps,
        generatorMetadata: allGenMeta,
      },
    },
  };
}
