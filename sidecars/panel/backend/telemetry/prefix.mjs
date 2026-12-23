/** @fileoverview 活跃会话的尾部检查点、模型明细和不可变轮次映射。 */

import { isDeepStrictEqual } from 'node:util';
import { computeStepCost, sameStableDynamicModelMap } from '../pricing/model-pricing.mjs';
import { accumulateStepIntoModelMap, finalizeModelBreakdownMap } from '../usage/calculation.mjs';
import { createSpeedAccumulator } from '../metrics/measurement.mjs';

export function sameTelemetryModelMap(a, b) {
  if (a === b) return true;
  if (!(a instanceof Map || b instanceof Map)) return sameStableDynamicModelMap(a, b);
  return a instanceof Map && b instanceof Map && a.size === b.size &&
    sameStableDynamicModelMap(Object.fromEntries(a), Object.fromEntries(b));
}

// 保留尾端和前一个块边界。仅当原步骤前缀完全一致时，才能延续累计浮点数和缓存诊断。
export function activeStepPrefix(oldSteps, steps) {
  if (!oldSteps) return 0;
  const n = Math.min(oldSteps.length, steps.length);
  let i = 0;
  while (i < n && (oldSteps[i] === steps[i] || isDeepStrictEqual(oldSteps[i], steps[i]))) i++;
  return i;
}

export function activeTailBoundary(length) {
  return Math.max(0, Math.floor((length - 1) / 64) * 64);
}

export function selectActiveCheckpoint(previous, common, boundary) {
  if (!previous) return null;
  const limit = boundary && boundary !== previous.block?.count ? Math.min(common, boundary) : common;
  if (previous.end.count <= limit) return previous.end;
  return previous.block?.count <= limit ? previous.block : null;
}

export function cloneMissAccumulator(acc) {
  return { ...acc, byReason: new Map(Array.from(acc.byReason, ([key, v]) => [key, { ...v }])) };
}

function copyActiveModels(source) {
  const result = new Map();
  for (const [key, m] of source) {
    const speed = createSpeedAccumulator();
    const excludedReasons = Object.assign(speed.excludedReasons, m.speedAccumulator.excludedReasons);
    result.set(key, {
      ...m,
      shortNameCounts: new Map(m.shortNameCounts),
      upstreamModelCounts: new Map(m.upstreamModelCounts),
      modelKeyCounts: new Map(m.modelKeyCounts),
      anomalyByKind: { ...m.anomalyByKind },
      speedAccumulator: Object.assign(speed, m.speedAccumulator, { excludedReasons }),
    });
  }
  return result;
}

export function reduceActiveModels(steps, resolveStepModel, previous) {
  const common = activeStepPrefix(previous?.steps, steps);
  if (common === steps.length && common === previous?.steps.length) return previous;
  const boundary = activeTailBoundary(steps.length);
  const start = selectActiveCheckpoint(previous, common, boundary);
  const stats = start ? copyActiveModels(start.stats) : new Map();
  let block = start && previous.block?.count === boundary ? previous.block : null;
  for (let i = start?.count || 0; i < steps.length; i++) {
    if (i === boundary && i > 0) block = { count: i, stats: copyActiveModels(stats) };
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const info = resolveStepModel(st);
    accumulateStepIntoModelMap(stats, st, info, computeStepCost(st, info.pricing));
  }
  return { steps, block, end: { count: steps.length, stats }, rows: finalizeModelBreakdownMap(stats) };
}

export function assignActiveTurns(activeSteps, enrichedActiveSteps, reused) {
  // 关联每轮用户提问摘要与最新轮次标识，供步骤表极简导轨与气泡展示（已回退步骤保持自身历史摘要，不与新分支混并）
  let maxTurnIndex = 0;
  const promptByTurn = new Map();
  const mediaByTurn = new Map();
  for (const st of activeSteps) {
    if (st.isReverted) continue;
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
    if (tIdx > maxTurnIndex) maxTurnIndex = tIdx;
    if (st.turnPrompt && (st.isTurnStart || !promptByTurn.has(tIdx))) {
      promptByTurn.set(tIdx, st.turnPrompt);
    }
    if (st.isTurnStart || !mediaByTurn.has(tIdx)) {
      mediaByTurn.set(tIdx, {
        cleanPrompt: st.turnPromptClean ?? '',
        hasMedia: Boolean(st.turnHasMedia),
        mediaOnly: Boolean(st.turnMediaOnly),
      });
    }
  }
  for (let i = 0; i < enrichedActiveSteps.length; i++) {
    let st = enrichedActiveSteps[i];
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) {
      if (i < reused) continue;
      st.turnIndex = null;
      st.isTurnStart = false;
      st.isLatestTurn = false;
      st.turnPrompt = '';
      st.turnPromptClean = '';
      st.turnHasMedia = false;
      st.turnMediaOnly = false;
      continue;
    }
    if (st.isReverted) {
      if (i < reused) continue;
      st.isTurnStart = Boolean(st.isTurnStart);
      st.isLatestTurn = false;
      st.turnPrompt = st.turnPrompt || '';
      st.turnPromptClean = st.turnPromptClean ?? '';
      st.turnHasMedia = Boolean(st.turnHasMedia);
      st.turnMediaOnly = Boolean(st.turnMediaOnly);
      continue;
    }
    const turnMedia = mediaByTurn.get(tIdx);
    if (i < reused) {
      if (st.isLatestTurn === (tIdx === maxTurnIndex) &&
          st.turnPrompt === (promptByTurn.get(tIdx) || '') &&
          st.turnPromptClean === (turnMedia?.cleanPrompt || '') &&
          st.turnHasMedia === Boolean(turnMedia?.hasMedia) &&
          st.turnMediaOnly === Boolean(turnMedia?.mediaOnly)) continue;
      st = enrichedActiveSteps[i] = { ...st };
    }
    st.isTurnStart = Boolean(st.isTurnStart);
    st.isLatestTurn = tIdx === maxTurnIndex;
    st.turnPrompt = promptByTurn.get(tIdx) || '';
    st.turnPromptClean = turnMedia?.cleanPrompt || '';
    st.turnHasMedia = Boolean(turnMedia?.hasMedia);
    st.turnMediaOnly = Boolean(turnMedia?.mediaOnly);
  }
}

export function assignFamilyTurns(mainStepsForFamily, allCombinedEnrichedSteps, previous) {
  const byStep = new WeakMap();
  // 在多代理汇总视图下，将并行交错的子代理步骤按时间归入对应的主会话用户轮次，避免导轨被交错步骤切碎
  const mainTurnByIdx = new Map();
  let maxRootTurn = 0;
  for (const mSt of mainStepsForFamily) {
    if (mSt.isReverted) continue;
    const tIdx = mSt.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
    if (tIdx > maxRootTurn) maxRootTurn = tIdx;
    if (!mainTurnByIdx.has(tIdx) || mSt.isTurnStart) {
      mainTurnByIdx.set(tIdx, {
        turnIndex: tIdx,
        startMs: mSt.createdAtMs || 0,
        prompt: mSt.turnPrompt || '',
        cleanPrompt: mSt.turnPromptClean ?? '',
        hasMedia: Boolean(mSt.turnHasMedia),
        mediaOnly: Boolean(mSt.turnMediaOnly),
      });
    }
  }
  const mainTurns = Array.from(mainTurnByIdx.values()).sort(
    (a, b) => a.turnIndex - b.turnIndex
  );
  if (mainTurns.length > 0) {
    const mainTurnsByStart = mainTurns
      .slice()
      .sort((a, b) => a.startMs - b.startMs || a.turnIndex - b.turnIndex);
    let turnCursor = 0;
    let runningMaxTurn = null;
    const seenRootStarts = new Set();
    for (let i = 0; i < allCombinedEnrichedSteps.length; i++) {
      const st = allCombinedEnrichedSteps[i];
      const prior = previous?.get(st);
      if (st.isReverted) {
        if (Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
          const row = prior || {
            ...st, rootTurnIndex: st.turnIndex, isRootLatestTurn: false,
            isRootTurnStart: Boolean(st.isTurnStart), rootTurnPrompt: st.turnPrompt || '',
            rootTurnPromptClean: st.turnPromptClean ?? '', rootTurnHasMedia: Boolean(st.turnHasMedia),
            rootTurnMediaOnly: Boolean(st.turnMediaOnly),
          };
          byStep.set(st, row);
          allCombinedEnrichedSteps[i] = row;
        }
        continue;
      }
      let matched = null;
      if (!st.isSubagent && Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
        matched = mainTurnByIdx.get(st.turnIndex) || null;
      } else {
        const ts = st.createdAtMs || 0;
        while (turnCursor < mainTurnsByStart.length && mainTurnsByStart[turnCursor].startMs <= ts) {
          const candTurn = mainTurnsByStart[turnCursor];
          if (!runningMaxTurn || candTurn.turnIndex > runningMaxTurn.turnIndex) {
            runningMaxTurn = candTurn;
          }
          turnCursor += 1;
        }
        matched = runningMaxTurn || mainTurns[0];
      }
      if (matched) {
        const latest = matched.turnIndex === maxRootTurn;
        const first = !seenRootStarts.has(matched.turnIndex);
        if (first) seenRootStarts.add(matched.turnIndex);
        const row = prior && prior.rootTurnIndex === matched.turnIndex &&
          prior.isRootLatestTurn === latest && prior.isRootTurnStart === first &&
          prior.rootTurnPrompt === matched.prompt && prior.rootTurnPromptClean === matched.cleanPrompt &&
          prior.rootTurnHasMedia === matched.hasMedia && prior.rootTurnMediaOnly === matched.mediaOnly
          ? prior : {
            ...st, rootTurnIndex: matched.turnIndex, isRootLatestTurn: latest,
            rootTurnPrompt: matched.prompt, rootTurnPromptClean: matched.cleanPrompt,
            rootTurnHasMedia: matched.hasMedia, rootTurnMediaOnly: matched.mediaOnly,
            isRootTurnStart: first,
          };
        byStep.set(st, row);
        allCombinedEnrichedSteps[i] = row;
      }
    }
  }
  return byStep;
}
