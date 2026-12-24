/**
 * @fileoverview Shared Decoupled Capsule Bar Primitives & Widget (`CapsuleBarWidget.js`).
 * Powers both the live host window capsule (`WindowOverlayShell.js`) and the
 * real-UI structure preview (`SettingsStructureTab.js`), ensuring 100% DOM/CSS parity.
 */

import { defineComponent } from '../../core/component.js';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  setTranslate3d,
  startLinearDragReorder,
} from '../../core/drag.js';
import {
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, SVG_NS } from '../../icons/SvgIcon.js';
import { resolveCapsuleMetricPresentation } from '../../registries/metricRegistry.js';
import {
  CAPSULE_MOUNT_ZONES,
  COMPOSER_MOUNT_ZONES,
  groupCapsuleItemsByZone,
  isComposerMountZone,
  isTopbarMultiSessionVisible as isClientTopbarMultiSessionVisible,
  normalizeCapsuleItemZones,
  normalizeMultiSessionCapsuleStyle,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizeWindowMountMode as normalizeClientWindowMountMode,
} from '../../../shared/settings-normalization.mjs';
import {
  computeNextZoneLayout,
  startCapsuleZoneDrag,
} from './capsuleBarZoneDrag.js';
import {
  resolveOverlayCtxInspectorAgentId,
  resolveScopedConversation,
} from '../../domain/telemetrySelectors.js';
import { buildFallbackRunningConversations } from './LiveActivityWidget.js';

export const RING_RADIUS = 5.2;
export const RING_CIRCUMFERENCE = +(2 * Math.PI * RING_RADIUS).toFixed(2);

const ODOMETER_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
const capsuleOdometerState = new WeakMap();

/**
 * 将胶囊指标文本拆分为「按数位对齐的数字滚轮 + 静态字符片段」：
 * - 整数部分从右向左按位次键控（个位 `i:0`、十位 `i:1`...），小数部分从左向右键控（`f:0`...）；
 * - 位数增减时既有数位节点原地复用，仅发生变化的数字位执行 0.15s 老虎机垂直滚动，未变位与单位纹丝不动。
 *
 * @param {string} rawText
 * @returns {Array<{ key: string, kind: 'digit' | 'static', digit?: number, text?: string }>}
 */
export function tokenizeCapsuleOdometerText(rawText) {
  const str = String(rawText ?? '');
  if (!str) return [];
  const parts = str.split(/(\d+(?:\.\d+)?)/g);
  const tokens = [];
  let numIdx = 0;
  let staticIdx = 0;

  for (let p = 0; p < parts.length; p += 1) {
    const seg = parts[p];
    if (!seg) continue;
    if (/^\d+(?:\.\d+)?$/.test(seg)) {
      const dotPos = seg.indexOf('.');
      const intPart = dotPos >= 0 ? seg.slice(0, dotPos) : seg;
      const fracPart = dotPos >= 0 ? seg.slice(dotPos + 1) : '';
      const intLen = intPart.length;
      for (let i = 0; i < intLen; i += 1) {
        const place = intLen - 1 - i;
        tokens.push({
          key: `n:${numIdx}:i:${place}`,
          kind: 'digit',
          digit: Number(intPart[i]),
        });
      }
      if (dotPos >= 0) {
        tokens.push({ key: `n:${numIdx}:dot`, kind: 'static', text: '.' });
        for (let j = 0; j < fracPart.length; j += 1) {
          tokens.push({
            key: `n:${numIdx}:f:${j}`,
            kind: 'digit',
            digit: Number(fracPart[j]),
          });
        }
      }
      numIdx += 1;
    } else {
      tokens.push({ key: `s:${staticIdx}`, kind: 'static', text: seg });
      staticIdx += 1;
    }
  }
  return tokens;
}

function createOdometerDigitReel(initialDigit) {
  const cells = ODOMETER_DIGITS.map((d) => h('span', { className: 'wm-od-cell', text: d }));
  const trackEl = h('span', { className: 'wm-od-track' }, cells);
  patchStyleVar(trackEl, '--od-val', String(initialDigit));
  const digitEl = h('span', { className: 'wm-od-digit', 'aria-hidden': 'true' }, [trackEl]);
  return { el: digitEl, trackEl, kind: 'digit', digit: initialDigit };
}

/**
 * 将胶囊数字渲染为 0.15s 老虎机垂直滚轮；
 * 无数字占位文本（如 `-- t/s`）或显式关闭滚轮时退回原生纯文本 `patchText`，零多余 DOM 与动画。
 */
export function patchCapsuleOdometerText(
  el,
  nextValue,
  { resetKey = '', modernUi = true } = {}
) {
  if (!el) return false;
  const nextStr = String(nextValue ?? '');
  const isModern = modernUi !== false;
  const prev = capsuleOdometerState.get(el);

  if (!isModern || !/\d/.test(nextStr)) {
    if (prev?.active) {
      el.textContent = '';
      while (el.firstChild) el.removeChild(el.firstChild);
      patchAttr(el, 'data-od-active', null);
      patchAttr(el, 'data-od-value', null);
      patchAttr(el, 'aria-label', null);
    }
    const changed = patchText(el, nextStr);
    capsuleOdometerState.set(el, { active: false, text: nextStr, resetKey, nodes: null });
    return changed;
  }

  if (prev?.active && prev.text === nextStr && prev.resetKey === resetKey) {
    return false;
  }

  let nodes;
  if (!prev?.active || prev.resetKey !== resetKey || !(prev.nodes instanceof Map)) {
    el.textContent = '';
    while (el.firstChild) el.removeChild(el.firstChild);
    nodes = new Map();
  } else {
    nodes = prev.nodes;
  }

  const tokens = tokenizeCapsuleOdometerText(nextStr);
  const nextKeys = new Set();
  const orderedEls = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    nextKeys.add(tok.key);
    let rec = nodes.get(tok.key);
    if (!rec || rec.kind !== tok.kind) {
      if (rec?.el?.parentNode === el) {
        el.removeChild(rec.el);
      }
      if (tok.kind === 'digit') {
        rec = createOdometerDigitReel(tok.digit);
      } else {
        rec = {
          el: h('span', { className: 'wm-od-static', 'aria-hidden': 'true', text: tok.text }),
          trackEl: null,
          kind: 'static',
          text: tok.text,
        };
      }
      nodes.set(tok.key, rec);
    } else if (tok.kind === 'digit') {
      if (rec.digit !== tok.digit) {
        patchStyleVar(rec.trackEl, '--od-val', String(tok.digit));
        rec.digit = tok.digit;
      }
    } else if (rec.text !== tok.text) {
      patchText(rec.el, tok.text);
      rec.text = tok.text;
    }
    orderedEls.push(rec.el);
  }

  for (const [oldKey, rec] of nodes.entries()) {
    if (!nextKeys.has(oldKey)) {
      if (rec.el?.parentNode === el) {
        el.removeChild(rec.el);
      }
      nodes.delete(oldKey);
    }
  }

  for (let i = 0; i < orderedEls.length; i += 1) {
    const targetNode = orderedEls[i];
    const currentNode = el.children[i] || null;
    if (currentNode !== targetNode) {
      el.insertBefore(targetNode, currentNode);
    }
  }

  patchAttr(el, 'data-od-active', '1');
  patchAttr(el, 'data-od-value', nextStr);
  patchAttr(el, 'aria-label', nextStr);
  capsuleOdometerState.set(el, { active: true, text: nextStr, resetKey, nodes });
  return true;
}

function isValidTtftSec(val) {
  return val != null && Number.isFinite(Number(val)) && Number(val) >= 0;
}

function isValidTokPerSec(val) {
  return val != null && Number.isFinite(Number(val)) && Number(val) > 0;
}

function isEligibleCapsuleSpeedStep(st) {
  return Boolean(
    st &&
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isReverted &&
      !st.isFailedAttemptStep
  );
}

function findFallbackRecentStepTokPerSec(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const firstIdx = Number(steps[0]?.stepIndex ?? 0);
  const lastIdx = Number(steps[steps.length - 1]?.stepIndex ?? 0);
  if (firstIdx >= lastIdx) {
    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i];
      if (isEligibleCapsuleSpeedStep(st) && isValidTokPerSec(st.tokPerSec)) {
        return Number(st.tokPerSec);
      }
    }
    return null;
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (isEligibleCapsuleSpeedStep(st) && isValidTokPerSec(st.tokPerSec)) {
      return Number(st.tokPerSec);
    }
  }
  return null;
}

function findFallbackRecentStepTtft(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const firstIdx = Number(steps[0]?.stepIndex ?? 0);
  const lastIdx = Number(steps[steps.length - 1]?.stepIndex ?? 0);
  if (firstIdx >= lastIdx) {
    for (let i = 0; i < steps.length; i += 1) {
      const candidate = steps[i]?.ttftSec;
      if (isValidTtftSec(candidate)) return Number(candidate);
    }
    return null;
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidate = steps[i]?.ttftSec;
    if (isValidTtftSec(candidate)) return Number(candidate);
  }
  return null;
}

/**
 * Compute shared context ring + 1..5 capsule slot metric payload from telemetry & scoped conversation.
 */
export function buildCapsuleSlotContext(
  data,
  { scopedConv = null, overviewConv = null, ctxAgent = null, aggregated = null } = {}
) {
  if (!data) return { hasTelemetry: false };
  const activeConv = data.activeConversation || {};
  const overviewActive = overviewConv || scopedConv || aggregated || activeConv;
  const capActive = scopedConv || aggregated || activeConv || {};
  const ctx = ctxAgent?.context || overviewActive.context || activeConv.context || {};
  const limitTokens = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
  const totalTokens = Number(ctx.totalTokens || 0);
  const usedPct =
    limitTokens > 0 ? Math.min(100, +((totalTokens / limitTokens) * 100).toFixed(1)) : 0;
  const dashOffset = +(
    RING_CIRCUMFERENCE *
    (1 - Math.max(0, Math.min(100, usedPct)) / 100)
  ).toFixed(2);

  const isRunning = Boolean(aggregated?.isRunning || activeConv.isRunning);
  const convId = String(capActive.cascadeId || activeConv.cascadeId || '')
    .trim()
    .toLowerCase();
  const scopeId = String(scopedConv?.agentId || aggregated?.agentId || 'main');
  const conversationKey = convId ? `${convId}::${scopeId}` : '';
  const stepCount = Math.max(0, Number(capActive.stepCount ?? activeConv.stepCount ?? 0));

  const rawTps =
    scopedConv?.latestTokPerSec ?? aggregated?.latestTokPerSec ?? activeConv.latestTokPerSec ?? null;
  const fallbackTps = isValidTokPerSec(rawTps)
    ? Number(rawTps)
    : scopedConv?.lastKnownTokPerSec ??
      findFallbackRecentStepTokPerSec(scopedConv?.recentSteps) ??
      aggregated?.lastKnownTokPerSec ??
      activeConv.lastKnownTokPerSec ??
      findFallbackRecentStepTokPerSec(activeConv.recentSteps);
  const resolvedTps = isValidTokPerSec(fallbackTps) ? Number(fallbackTps) : null;

  const rawTtft =
    scopedConv?.latestTtftSec ?? aggregated?.latestTtftSec ?? activeConv.latestTtftSec ?? null;
  const fallbackTtft = isValidTtftSec(rawTtft)
    ? Number(rawTtft)
    : scopedConv?.lastKnownTtftSec ??
      findFallbackRecentStepTtft(scopedConv?.recentSteps) ??
      aggregated?.lastKnownTtftSec ??
      activeConv.lastKnownTtftSec ??
      findFallbackRecentStepTtft(activeConv.recentSteps);
  const resolvedTtft = isValidTtftSec(fallbackTtft) ? Number(fallbackTtft) : null;

  const capInTok = Math.max(0, Number(capActive.inputTokens || 0));
  const capCacheTok = Math.max(0, Number(capActive.cacheReadTokens || 0));
  const capOutTok = Math.max(0, Number(capActive.outputTokens || 0));
  const sessionTokens =
    stepCount > 0 ||
    capActive.totalTokens != null ||
    capInTok + capCacheTok + capOutTok > 0
      ? Math.max(0, Number(capActive.totalTokens ?? capInTok + capCacheTok + capOutTok))
      : null;

  return {
    hasTelemetry: true,
    settings: data.settings || {},
    conversationKey,
    stepCount,
    usedPct,
    dashOffset,
    isRunning,
    tps: resolvedTps,
    streamTps:
      scopedConv?.latestStreamTokPerSec ??
      aggregated?.latestStreamTokPerSec ??
      activeConv.latestStreamTokPerSec ??
      null,
    avgTps: scopedConv?.avgTokPerSec ?? aggregated?.avgTokPerSec ?? activeConv.avgTokPerSec ?? null,
    ttft: resolvedTtft,
    stepCost:
      scopedConv?.latestStepCostUsd ??
      aggregated?.latestStepCostUsd ??
      activeConv.latestStepCostUsd ??
      null,
    sessionCost:
      scopedConv?.sessionCostUsd ?? aggregated?.sessionCostUsd ?? activeConv.sessionCostUsd ?? null,
    cacheHitPct:
      Number(capActive.stepCount || 0) > 0
        ? capActive.latestCacheHitPct ?? capActive.sessionCacheHitPct ?? null
        : null,
    latestPromptTokens: capActive.latestPromptTokens ?? null,
    sessionTokens,
    promptCache: activeConv.promptCache || null,
    quotas: data.quotas,
  };
}

/**
 * Compute multi-session button state & normalized running conversation list.
 */
export function resolveMultiSessionCapsuleState(
  data,
  { agents = [], aggregated = null, latestTokPerSec = undefined, contextUsedPct = undefined } = {}
) {
  const rawRunningList = buildFallbackRunningConversations(data, {
    agents,
    aggregated,
    latestTokPerSec,
    contextUsedPct,
  });
  const runningCount = rawRunningList.length;
  const runningSubCount = rawRunningList.reduce(
    (acc, item) => acc + Number(item.runningSubagentCount || 0),
    0
  );
  const runningSwarmCount = rawRunningList.reduce(
    (acc, item) => acc + Number(item.runningSwarmCount || 0),
    0
  );
  const isPureSwarmSubs = runningSubCount > 0 && runningSwarmCount === runningSubCount;
  const hasWaiting = rawRunningList.some((item) => item.mainActivity?.phase === 'waiting');
  const multiStyle = normalizeMultiSessionCapsuleStyle(data?.settings?.multiSessionCapsuleStyle);
  const fullText =
    runningCount > 0
      ? runningSubCount > 0
        ? t(isPureSwarmSubs ? 'capsule.multiRunningWithSwarm' : 'capsule.multiRunningWithSubs', {
            count: runningCount,
            subs: runningSubCount,
          })
        : t('capsule.multiRunning', { count: runningCount })
      : t('capsule.multiZero');
  const multiBtnText =
    multiStyle === 'dot_only'
      ? ''
      : multiStyle === 'compact_count'
        ? String(runningCount)
        : fullText;
  return {
    rawRunningList,
    runningCount,
    runningSubCount,
    runningSwarmCount,
    hasWaiting,
    multiStyle,
    multiBtnText,
  };
}

/**
 * Create a single reusable capsule metric slot node (`0..4`) with an optional SVG context ring.
 */
export function createCapsuleSlotNode(slotIndex, initialMetric) {
  const ringSvg = document.createElementNS(SVG_NS, 'svg');
  ringSvg.setAttribute('viewBox', '0 0 14 14');
  ringSvg.setAttribute('class', 'wm-ring-svg');
  ringSvg.setAttribute('aria-hidden', 'true');

  const ringTrack = document.createElementNS(SVG_NS, 'circle');
  ringTrack.setAttribute('cx', '7');
  ringTrack.setAttribute('cy', '7');
  ringTrack.setAttribute('r', String(RING_RADIUS));
  ringTrack.setAttribute('class', 'wm-ring-track');

  const ringFill = document.createElementNS(SVG_NS, 'circle');
  ringFill.setAttribute('cx', '7');
  ringFill.setAttribute('cy', '7');
  ringFill.setAttribute('r', String(RING_RADIUS));
  ringFill.setAttribute('class', 'wm-ring-fill');
  ringFill.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
  ringFill.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE));

  ringSvg.appendChild(ringTrack);
  ringSvg.appendChild(ringFill);

  const miniBarFill = h('span', { className: 'wm-mini-bar-fill' });
  const miniBarEl = h('span', { className: 'wm-mini-bar', 'aria-hidden': 'true' }, [miniBarFill]);

  const isNone = initialMetric === 'none';
  const isCtx = initialMetric === 'context';
  const prefixSpan = h('span', { className: 'wm-slot-prefix' });
  const textSpan = h('span', {
    className: isCtx ? 'wm-slot-text wm-ctx-pct' : 'wm-slot-text',
    text: isNone
      ? ''
      : isCtx
        ? '--%'
        : initialMetric === 'tps'
          ? '-- t/s'
          : initialMetric === 'ttft'
            ? '--s'
            : '--%',
  });
  const el = h(
    'span',
    {
      className: isNone
        ? 'wm-cap-slot'
        : isCtx
          ? 'wm-cap-slot wm-ctx-seg'
          : initialMetric === 'tps'
            ? 'wm-cap-slot wm-seg-speed'
            : initialMetric === 'ttft'
              ? 'wm-cap-slot wm-seg-metric'
              : 'wm-cap-slot wm-seg-quota',
      hidden: isNone,
      'data-slot-idx': String(slotIndex),
      'data-metric': initialMetric,
      'data-vis-rank': isNone ? '' : String(slotIndex + 1),
    },
    isCtx ? [ringSvg, textSpan] : [textSpan]
  );

  return {
    el,
    ringSvg,
    ringFill,
    miniBarEl,
    miniBarFill,
    prefixSpan,
    textSpan,
    ringMounted: isCtx,
    barMounted: false,
    prefixMounted: false,
    heldTtft: null,
  };
}

/**
 * Patch 5 pre-allocated capsule slots and 4 separators in-place via `metricRegistry`.
 */
export function syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx) {
  let visRank = 0;
  const visRanks = [0, 0, 0, 0, 0];
  for (let i = 0; i < capsuleSlots.length; i += 1) {
    const slot = capsuleSlots[i];
    const metricKey = i < slotKeys.length ? slotKeys[i] : 'none';
    if (!slotCtx?.hasTelemetry || metricKey !== 'ttft') {
      slot.heldTtft = null;
    }
    let pres = resolveCapsuleMetricPresentation(metricKey, slotCtx, RING_CIRCUMFERENCE);
    if (metricKey === 'ttft' && slotCtx?.hasTelemetry) {
      const convKey = String(slotCtx.conversationKey || '');
      if (isValidTtftSec(slotCtx.ttft)) {
        slot.heldTtft = convKey ? { conversationKey: convKey, pres } : null;
      } else if (
        convKey &&
        slot.heldTtft &&
        slot.heldTtft.conversationKey === convKey &&
        (slotCtx.isRunning || Number(slotCtx.stepCount) > 0)
      ) {
        pres = { ...slot.heldTtft.pres, running: Boolean(slotCtx.isRunning) };
      } else {
        slot.heldTtft = null;
      }
    }
    if (pres.hidden) {
      patchAttr(slot.el, 'hidden', true);
      patchAttr(slot.el, 'data-metric', 'none');
      patchAttr(slot.el, 'data-vis-rank', '');
      continue;
    }
    visRank += 1;
    visRanks[i] = visRank;
    patchAttr(slot.el, 'hidden', false);
    patchAttr(slot.el, 'data-metric', pres.metric);
    patchAttr(slot.el, 'data-vis-rank', String(visRank));

    if (pres.showRing && !slot.ringMounted) {
      slot.el.insertBefore(slot.ringSvg, slot.el.firstChild || slot.textSpan);
      slot.ringMounted = true;
    } else if (!pres.showRing && slot.ringMounted) {
      slot.ringSvg.remove();
      slot.ringMounted = false;
    }

    if (pres.showBar && !slot.barMounted) {
      slot.el.insertBefore(slot.miniBarEl, slot.el.firstChild || slot.textSpan);
      slot.barMounted = true;
    } else if (!pres.showBar && slot.barMounted) {
      slot.miniBarEl.remove();
      slot.barMounted = false;
    }

    const prefixText = pres.hideText ? '' : String(pres.prefix || '');
    if (prefixText) {
      patchText(slot.prefixSpan, prefixText);
      if (!slot.prefixMounted) {
        slot.el.insertBefore(slot.prefixSpan, slot.textSpan);
        slot.prefixMounted = true;
      }
    } else if (slot.prefixMounted) {
      slot.prefixSpan.remove();
      slot.prefixMounted = false;
    }

    const toneCls =
      pres.toneClass || (pres.danger ? 'tone-danger' : pres.warn ? 'tone-warn' : '');
    const fullSegClass = `${pres.segClass}${pres.running ? ' state-running' : ''}${toneCls ? ` ${toneCls}` : ''}`;
    patchAttr(slot.el, 'class', fullSegClass);
    applyStageColorVars(slot.el, pres.customHex);

    const fullTextClass = `${pres.textClass}${toneCls ? ` ${toneCls}` : ''}`;
    patchAttr(slot.textSpan, 'class', fullTextClass);
    patchAttr(slot.textSpan, 'hidden', Boolean(pres.hideText));
    if (!pres.hideText) {
      patchCapsuleOdometerText(slot.textSpan, pres.text, { resetKey: pres.metric });
    }

    if (pres.showRing) {
      slot.ringFill.setAttribute('stroke-dashoffset', String(pres.dashOffset));
      patchClasses(slot.ringFill, {
        'is-quota': pres.ringKind === 'quota',
        'is-empty': pres.ringEmpty === true,
        'tone-good': toneCls === 'tone-good',
        'tone-info': toneCls === 'tone-info',
        'tone-warn': toneCls === 'tone-warn' || pres.warn,
        'tone-danger': toneCls === 'tone-danger' || pres.danger,
        'tone-accent': toneCls === 'tone-accent',
        'tone-violet': toneCls === 'tone-violet',
        'tone-rose': toneCls === 'tone-rose',
      });
      applyStageColorVars(slot.ringFill, pres.customHex);
    }

    if (pres.showBar) {
      const clampedBar = Math.max(0, Math.min(100, Number(pres.barPct || 0)));
      patchStyleVar(slot.miniBarFill, '--bar-pct', `${clampedBar}%`);
      patchClasses(slot.miniBarFill, {
        'is-quota': pres.ringKind === 'quota',
        'is-empty': pres.ringEmpty === true,
        'tone-good': toneCls === 'tone-good',
        'tone-info': toneCls === 'tone-info',
        'tone-warn': toneCls === 'tone-warn' || pres.warn,
        'tone-danger': toneCls === 'tone-danger' || pres.danger,
        'tone-accent': toneCls === 'tone-accent',
        'tone-violet': toneCls === 'tone-violet',
        'tone-rose': toneCls === 'tone-rose',
      });
      applyStageColorVars(slot.miniBarFill, pres.customHex);
    }
  }

  for (let s = 0; s < capsuleSeps.length; s += 1) {
    const sepEl = capsuleSeps[s];
    const nextRank = visRanks[s + 1] || 0;
    const showSep = nextRank >= 2;
    patchAttr(sepEl, 'hidden', !showSep);
    patchAttr(sepEl, 'data-sep-for-rank', showSep ? String(nextRank) : '');
  }
}

/**
 * Standalone Capsule Bar Preview Widget mounting the real `.wm-multi-btn` and `.wm-capsule-btn`
 * inside a contextual host bar (`dual` titlebar, `composer` toolbar, or `sidebar` disabled state).
 * When `onReorderSlots` / `onPreviewSlots` callbacks are supplied, metric chips inside the
 * preview capsule support direct horizontal pointer drag-to-reorder.
 */
export const CapsuleBarWidget = defineComponent({
  name: 'CapsuleBarWidget',
  setup({ props, onCleanup }) {
    const hasReorderCallbacks =
      typeof props?.onReorderSlots === 'function' || typeof props?.onPreviewSlots === 'function';
    const hasZoneDragCallback = typeof props?.onChangeMountLayout === 'function';
    const hasClickCallback = typeof props?.onClickSlot === 'function';
    const hasMultiClickCallback = typeof props?.onClickMulti === 'function';
    const hasMultiRestoreCallback = typeof props?.onRestoreMulti === 'function';
    const hasHoverSlotCallback = typeof props?.onHoverSlot === 'function';
    const isEditable = hasReorderCallbacks || hasClickCallback || hasZoneDragCallback;
    let currentSlotKeys = ['tps', 'ttft', 'context'];
    let currentMountMode = 'dual';
    let currentShowMulti = true;
    let currentPersistedZones = {};
    let currentZonesByKey = { multi: 'topbar', tps: 'topbar', ttft: 'topbar', context: 'topbar' };
    let lastUpdatePayload = null;
    let pendingUpdatePayload = null;
    let activeDrag = null;
    let previewLayoutMode = String(props?.previewLayoutMode || 'wide');
    const settleAnimator = createDropSettleAnimator('is-settling', ' scale(1.04)');
    const clickSuppressor = createClickSuppressor();

    const multiDot = h('span', { className: 'wm-multi-dot' });
    const multiLabel = h('span', {
      className: 'wm-multi-label',
      text: t('capsule.multiZero'),
    });
    const multiBtn = h(
      'button',
      {
        type: 'button',
        className: hasMultiClickCallback ? 'wm-multi-btn is-multi-editable' : 'wm-multi-btn',
        tabindex: hasMultiClickCallback ? '0' : '-1',
        ...(hasMultiClickCallback
          ? {
              onClick: (e) => {
                if (clickSuppressor.consume()) return;
                e?.stopPropagation?.();
                props?.onClickMulti?.(multiBtn);
              },
            }
          : { 'aria-hidden': 'true' }),
      },
      [multiDot, multiLabel]
    );
    const multiRestoreLabel = h('span', { text: t('settings.str.restoreMultiBadge') });
    const multiRestoreChip = h(
      'button',
      {
        type: 'button',
        className: 'preview-multi-restore-chip',
        hidden: true,
        onClick: (e) => {
          e?.stopPropagation?.();
          props?.onRestoreMulti?.();
        },
      },
      [createSvgIcon('plus', { size: 10 }), multiRestoreLabel]
    );

    const capsuleSlots = [
      createCapsuleSlotNode(0, 'tps'),
      createCapsuleSlotNode(1, 'ttft'),
      createCapsuleSlotNode(2, 'context'),
      createCapsuleSlotNode(3, 'none'),
      createCapsuleSlotNode(4, 'none'),
    ];
    const capsuleSeps = [
      h('span', { className: 'wm-sep wm-sep-speed', 'data-sep-for-rank': '2' }),
      h('span', { className: 'wm-sep wm-sep-quota', 'data-sep-for-rank': '3' }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
    ];

    const capsuleBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-capsule-btn',
        tabindex: '-1',
        ...(isEditable ? {} : { 'aria-hidden': 'true' }),
      },
      [
        capsuleSlots[0].el,
        capsuleSeps[0],
        capsuleSlots[1].el,
        capsuleSeps[1],
        capsuleSlots[2].el,
        capsuleSeps[2],
        capsuleSlots[3].el,
        capsuleSeps[3],
        capsuleSlots[4].el,
      ]
    );

    const capsuleCluster = h('div', { className: 'preview-capsule-cluster' }, [
      multiRestoreChip,
      multiBtn,
      capsuleBtn,
    ]);

    // Contextual host chrome affordances for single-bar (legacy/unit) vs dual-bar interactive stage
    const titlebarLeftMock = h('div', { className: 'preview-host-left is-titlebar' }, [
      h('span', { className: 'preview-win-title', text: 'Antigravity' }),
    ]);
    const composerLeftMock = h(
      'div',
      { className: 'preview-host-left is-composer', hidden: true },
      [
        h('span', { className: 'preview-composer-chip' }, [
          h('span', { text: 'Carbon (High)' }),
          createSvgIcon('chevron-down', { size: 10 }),
        ]),
      ]
    );
    const composerSendMock = h(
      'span',
      { className: 'preview-composer-send', 'aria-hidden': 'true', hidden: true },
      [createSvgIcon('arrow-up', { size: 11 })]
    );

    function createComposerContextRingSvg() {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 14 14');
      svg.setAttribute('class', 'preview-composer-ctx-svg');
      svg.setAttribute('aria-hidden', 'true');
      const track = document.createElementNS(SVG_NS, 'circle');
      track.setAttribute('cx', '7');
      track.setAttribute('cy', '7');
      track.setAttribute('r', '5.2');
      track.setAttribute('class', 'wm-ring-track');
      const fill = document.createElementNS(SVG_NS, 'circle');
      fill.setAttribute('cx', '7');
      fill.setAttribute('cy', '7');
      fill.setAttribute('r', '5.2');
      fill.setAttribute('class', 'preview-composer-ctx-arc');
      fill.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
      fill.setAttribute('stroke-dashoffset', String(+(RING_CIRCUMFERENCE * 0.62).toFixed(2)));
      svg.appendChild(track);
      svg.appendChild(fill);
      return svg;
    }

    const zoneViews = new Map();
    const zoneElementsById = new Map();
    let topbarRowEl = null;
    let composerRowEl = null;
    let topbarChromeEl = null;
    let composerFooterEl = null;
    let topbarSessionLabelEl = null;
    let topbarOpenIdeLabelEl = null;
    let composerModeLabelEl = null;

    function createZoneView(zoneId) {
      const isComposer = isComposerMountZone(zoneId);
      const isTopbar = zoneId === 'topbar';
      const seps = isTopbar
        ? capsuleSeps
        : [
            h('span', { className: 'wm-sep', hidden: true }),
            h('span', { className: 'wm-sep', hidden: true }),
            h('span', { className: 'wm-sep', hidden: true }),
            h('span', { className: 'wm-sep', hidden: true }),
          ];
      const zoneBtn = isTopbar
        ? capsuleBtn
        : h('button', {
            type: 'button',
            className: 'wm-capsule-btn',
            tabindex: '-1',
            hidden: true,
          });
      const groupGrip = h(
        'span',
        {
          className: 'preview-zone-group-grip',
          title: t('settings.str.previewGroupDragHint'),
          hidden: true,
        },
        [createSvgIcon('grip', { size: 11 })]
      );
      const dropPill = h('span', { className: 'preview-zone-drop-pill', 'aria-hidden': 'true' });
      const group = zoneId.startsWith('composer_left')
        ? 'left'
        : isComposer
          ? 'right'
          : 'topbar';
      const el = h(
        'div',
        {
          className: isTopbar ? 'preview-zone-slot is-topbar-zone' : 'preview-zone-slot is-composer-zone',
          'data-drop-zone': zoneId,
          'data-zone-dock': isComposer ? 'composer' : 'topbar',
          'data-composer-group': group,
          'data-has-items': '0',
        },
        isTopbar ? [groupGrip, multiRestoreChip, multiBtn, zoneBtn, dropPill] : [groupGrip, zoneBtn, dropPill]
      );
      const view = {
        zoneId,
        isComposer,
        el,
        groupGrip,
        capsuleBtn: zoneBtn,
        seps,
        dropPill,
        slotIndices: [],
      };
      zoneViews.set(zoneId, view);
      zoneElementsById.set(zoneId, el);
      return view;
    }

    let hostBarEl;
    if (hasZoneDragCallback) {
      for (const zoneId of CAPSULE_MOUNT_ZONES) {
        createZoneView(zoneId);
      }
      topbarSessionLabelEl = h('span', {
        className: 'preview-topbar-session',
        text: t('settings.str.previewTopbarSession'),
      });
      const topbarBreadcrumbEl = h('div', { className: 'preview-host-left is-titlebar is-breadcrumb', 'aria-hidden': 'true' }, [
        h('span', { className: 'preview-win-title', text: 'Antigravity' }),
        h('span', { className: 'preview-topbar-slash', text: '/' }),
        topbarSessionLabelEl,
      ]);
      topbarOpenIdeLabelEl = h('span', {
        className: 'preview-topbar-ide-label',
        text: t('settings.str.previewTopbarOpenIde'),
      });
      const topbarRightActionsEl = h('div', { className: 'preview-topbar-actions', 'aria-hidden': 'true' }, [
        h('span', { className: 'preview-topbar-icon-btn' }, [createSvgIcon('more-vertical', { size: 13 })]),
        h('span', { className: 'preview-topbar-ide-btn' }, [topbarOpenIdeLabelEl]),
        h('span', { className: 'preview-topbar-icon-btn' }, [createSvgIcon('file-text', { size: 14 })]),
      ]);
      topbarChromeEl = h('div', { className: 'preview-topbar-chrome' }, [
        topbarBreadcrumbEl,
        zoneViews.get('topbar').el,
        topbarRightActionsEl,
      ]);
      topbarRowEl = h(
        'div',
        {
          className: 'preview-host-row is-topbar-row',
          'aria-label': t('settings.str.previewRowTopbar'),
        },
        [topbarChromeEl]
      );

      composerModeLabelEl = h('span', {
        className: 'preview-composer-mode-label',
        text: t('settings.str.previewComposerMode'),
      });
      const composerLeftGroupEl = h('div', { className: 'preview-composer-left' }, [
        zoneViews.get('composer_left_start').el,
        h('span', { className: 'preview-composer-icon-btn is-add', 'aria-hidden': 'true' }, [
          createSvgIcon('plus', { size: 14 }),
        ]),
        zoneViews.get('composer_left_mid').el,
        h('span', { className: 'preview-composer-chip is-model', 'aria-hidden': 'true' }, [
          createSvgIcon('sparkles', { size: 13 }),
          h('span', { className: 'preview-composer-model-text', text: 'Carbon (High)' }),
          createSvgIcon('chevron-down', { size: 11 }),
        ]),
        zoneViews.get('composer_left_end').el,
      ]);
      const composerRightGroupEl = h('div', { className: 'preview-composer-right' }, [
        zoneViews.get('composer_right_start').el,
        h('span', { className: 'preview-composer-mode-btn', 'aria-hidden': 'true' }, [
          createSvgIcon('shield', { size: 13 }),
          composerModeLabelEl,
          createSvgIcon('chevron-down', { size: 11 }),
        ]),
        zoneViews.get('composer_right_after_mode').el,
        h('span', { className: 'preview-composer-icon-btn is-ctx-ring', 'aria-hidden': 'true' }, [
          createComposerContextRingSvg(),
        ]),
        zoneViews.get('composer_right_after_context').el,
        h('span', { className: 'preview-composer-icon-btn is-mic', 'aria-hidden': 'true' }, [
          createSvgIcon('mic', { size: 14 }),
        ]),
        zoneViews.get('composer_right_before_send').el,
        h('span', { className: 'preview-composer-send is-v239', 'aria-hidden': 'true' }, [
          createSvgIcon('arrow-right', { size: 14 }),
        ]),
      ]);
      composerFooterEl = h('div', { className: 'preview-composer-footer' }, [
        composerLeftGroupEl,
        composerRightGroupEl,
      ]);
      composerRowEl = h(
        'div',
        {
          className: 'preview-host-row is-composer-row',
          'aria-label': t('settings.str.previewRowComposer'),
        },
        [h('div', { className: 'preview-composer-card' }, [composerFooterEl])]
      );

      hostBarEl = h(
        'div',
        { className: 'preview-capsule-bar is-dual-stage', 'data-mount-mode': 'dual' },
        [topbarRowEl, composerRowEl]
      );
    } else {
      hostBarEl = h(
        'div',
        { className: 'preview-capsule-bar', 'data-mount-mode': 'dual' },
        [titlebarLeftMock, composerLeftMock, capsuleCluster, composerSendMock]
      );
    }

    const sidebarHintEl = h('div', {
      className: 'preview-sidebar-note',
      hidden: true,
      text: t('settings.str.previewMountSidebarHint'),
    });

    const rootEl = h('div', { className: 'capsule-preview-widget' }, [hostBarEl, sidebarHintEl]);

    function syncPreviewOrderedChildren(parent, desiredChildren) {
      if (!parent) return;
      const curChildren = parent.children || parent.childNodes || [];
      let same = curChildren.length === desiredChildren.length;
      if (same) {
        for (let i = 0; i < desiredChildren.length; i += 1) {
          if (curChildren[i] !== desiredChildren[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) return;
      for (let i = 0; i < desiredChildren.length; i += 1) {
        const child = desiredChildren[i];
        if (!child) continue;
        const curAt = (parent.children || parent.childNodes || [])[i] || null;
        if (curAt === child) continue;
        if (curAt && typeof parent.insertBefore === 'function') {
          parent.insertBefore(child, curAt);
        } else {
          parent.appendChild(child);
        }
      }
    }

    function syncDualStageZoneDom(settings, slotKeys, showMulti, isRunning) {
      if (!hasZoneDragCallback) return;
      const mountMode = normalizeClientWindowMountMode(
        settings?.windowMountMode,
        settings?.enableWindowOverlay
      );
      const grouped = groupCapsuleItemsByZone(settings, {
        mountMode,
        slots: slotKeys,
        includeMulti: showMulti,
      });
      const fallbackZone = grouped.fallbackZone;
      const rawZones = normalizeCapsuleItemZones(settings?.capsuleItemZones);
      currentMountMode = mountMode;
      currentShowMulti = showMulti;
      currentPersistedZones = rawZones;

      const nextZonesByKey = {};
      if (showMulti) {
        nextZonesByKey.multi = rawZones.multi || fallbackZone;
      }
      const slotIndexByKey = new Map();
      for (let i = 0; i < slotKeys.length; i += 1) {
        const key = slotKeys[i];
        slotIndexByKey.set(key, i);
        nextZonesByKey[key] = rawZones[key] || fallbackZone;
      }
      currentZonesByKey = nextZonesByKey;

      const multiTargetZoneId = showMulti ? nextZonesByKey.multi : fallbackZone;
      const assignedSlotSet = new Set();

      for (const zoneId of CAPSULE_MOUNT_ZONES) {
        const view = zoneViews.get(zoneId);
        const bucket = grouped.byZone.get(zoneId) || null;
        const slotIndices = [];
        if (bucket) {
          for (const key of bucket.slots) {
            const idx = slotIndexByKey.get(key);
            if (idx !== undefined) {
              slotIndices.push(idx);
              assignedSlotSet.add(idx);
            }
          }
        }
        view.slotIndices = slotIndices;
      }

      const primaryInactiveSlotOwner =
        grouped.hasTopbarItems || mountMode !== 'composer' ? 'topbar' : fallbackZone;

      for (const zoneId of CAPSULE_MOUNT_ZONES) {
        const view = zoneViews.get(zoneId);
        const hasMultiInZone = showMulti && multiTargetZoneId === zoneId;
        const showRestoreInZone = hasMultiRestoreCallback && !showMulti && zoneId === fallbackZone;
        const hasSlots = view.slotIndices.length > 0;
        const totalItems = (hasMultiInZone ? 1 : 0) + view.slotIndices.length;

        const btnChildren = [];
        for (let k = 0; k < view.slotIndices.length; k += 1) {
          const slotEl = capsuleSlots[view.slotIndices[k]].el;
          patchAttr(slotEl, 'data-vis-rank', String(k + 1));
          btnChildren.push(slotEl);
          if (k < view.slotIndices.length - 1 && view.seps[k]) {
            patchAttr(view.seps[k], 'hidden', false);
            patchAttr(view.seps[k], 'data-sep-for-rank', String(k + 2));
            btnChildren.push(view.seps[k]);
          }
        }
        for (let k = Math.max(0, view.slotIndices.length - 1); k < view.seps.length; k += 1) {
          patchAttr(view.seps[k], 'hidden', true);
          patchAttr(view.seps[k], 'data-sep-for-rank', '');
          btnChildren.push(view.seps[k]);
        }
        if (zoneId === primaryInactiveSlotOwner) {
          for (let i = 0; i < capsuleSlots.length; i += 1) {
            if (!assignedSlotSet.has(i)) {
              patchAttr(capsuleSlots[i].el, 'hidden', true);
              btnChildren.push(capsuleSlots[i].el);
            }
          }
        }
        syncPreviewOrderedChildren(view.capsuleBtn, btnChildren);

        patchAttr(view.capsuleBtn, 'hidden', !hasSlots);
        patchClasses(view.capsuleBtn, {
          'is-running': isRunning,
          'is-slot-reorderable': true,
          'is-slot-clickable': hasClickCallback,
        });
        const isSingleGraphic =
          view.isComposer &&
          view.slotIndices.length === 1 &&
          Boolean(capsuleSlots[view.slotIndices[0]]?.el?.classList?.contains?.('is-graphic-only'));
        patchAttr(view.capsuleBtn, 'data-single-graphic', isSingleGraphic ? '1' : null);

        patchAttr(view.groupGrip, 'hidden', totalItems < 2);
        patchAttr(view.groupGrip, 'title', t('settings.str.previewGroupDragHint'));

        const zoneChildren = [view.groupGrip];
        if (showRestoreInZone) zoneChildren.push(multiRestoreChip);
        if (hasMultiInZone || (!showMulti && zoneId === primaryInactiveSlotOwner)) {
          zoneChildren.push(multiBtn);
        }
        zoneChildren.push(view.capsuleBtn, view.dropPill);
        syncPreviewOrderedChildren(view.el, zoneChildren);
        patchAttr(view.el, 'data-has-items', totalItems > 0 ? '1' : '0');
      }

      patchClasses(hostBarEl, {
        'is-composer': mountMode === 'composer' && !grouped.hasTopbarItems,
        'is-sidebar-only': mountMode === 'sidebar',
        'is-split-mount': grouped.hasTopbarItems && grouped.hasComposerItems,
        'is-topbar-active': mountMode !== 'sidebar' && grouped.hasTopbarItems,
        'is-composer-active': mountMode !== 'sidebar' && grouped.hasComposerItems,
      });
    }

    function resetDragVisuals() {
      patchClasses(hostBarEl, {
        'is-dragging-capsule': false,
        'is-zone-dragging': false,
        'is-drop-hover-composer': false,
        'is-drop-hover-topbar': false,
      });
      patchClasses(capsuleBtn, { 'is-dragging-capsule': false });
      for (const slot of capsuleSlots) {
        patchClasses(slot.el, {
          'is-dragging': false,
          'is-drag-sibling': false,
          'is-drag-origin': false,
          'is-drag-placeholder': false,
          'is-placeholder-active': false,
        });
        if (slot.el?.style) {
          slot.el.style.transition = '';
          slot.el.style.transform = '';
        }
      }
      for (const sep of capsuleSeps) {
        patchClasses(sep, { 'is-drag-sep': false });
        if (sep?.style) {
          sep.style.transition = '';
          sep.style.transform = '';
        }
      }
      for (const view of zoneViews.values()) {
        patchClasses(view.el, { 'is-drop-active': false, 'is-drag-source-zone': false });
        patchClasses(view.capsuleBtn, { 'is-dragging-capsule': false });
        for (const sep of view.seps) {
          patchClasses(sep, { 'is-drag-sep': false });
          if (sep?.style) {
            sep.style.transition = '';
            sep.style.transform = '';
          }
        }
      }
    }

    function syncSlotDragAffordances(slotCount) {
      const canDrag = hasZoneDragCallback ? slotCount >= 1 : hasReorderCallbacks && slotCount > 1;
      const canClick = hasClickCallback && slotCount >= 1;
      patchClasses(hostBarEl, {
        'is-slot-reorderable': canDrag,
        'is-slot-clickable': canClick,
      });
      patchClasses(capsuleBtn, {
        'is-slot-reorderable': canDrag,
        'is-slot-clickable': canClick,
      });
      const hint = hasZoneDragCallback
        ? t('settings.str.previewZoneDragHint')
        : canDrag
          ? canClick
            ? t('settings.str.capsuleEditHint')
            : t('settings.str.capsuleDragHint')
          : canClick
            ? t('settings.str.canvasClickSwitchHint')
            : null;
      for (let i = 0; i < capsuleSlots.length; i += 1) {
        patchAttr(capsuleSlots[i].el, 'title', (canDrag || canClick) && i < slotCount ? hint : null);
      }
      if (hasZoneDragCallback) {
        patchAttr(multiBtn, 'title', t('settings.str.previewMultiDragHint'));
      }
    }

    function teardownActiveDrag({ revert = false, flushPending = true } = {}) {
      if (!activeDrag) return;
      const { startKeys, getWorkingKeys, session } = activeDrag;
      const moved = session.isMoved();
      activeDrag = null;
      session.cancel(true);
      resetDragVisuals();
      if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
        props?.onPreviewSlots?.([...startKeys]);
      }
      if (flushPending && pendingUpdatePayload) {
        const queued = pendingUpdatePayload;
        pendingUpdatePayload = null;
        applyUpdatePayload(queued);
      }
    }

    function triggerZoneDropSettle(ghostCenter, itemKind, itemKey, targetZoneId) {
      if (!ghostCenter) return;
      let landedEls = [];
      if (itemKind === 'slot') {
        const landedIdx = currentSlotKeys.indexOf(itemKey);
        const slotEl = landedIdx >= 0 ? capsuleSlots[landedIdx]?.el : null;
        if (slotEl && !slotEl.hasAttribute?.('hidden')) {
          landedEls = [slotEl];
        }
      } else if (itemKind === 'multi') {
        if (!multiBtn.hasAttribute?.('hidden')) {
          landedEls = [multiBtn];
        }
      } else if (itemKind === 'group') {
        const view = zoneViews.get(targetZoneId);
        if (currentShowMulti && currentZonesByKey.multi === targetZoneId && !multiBtn.hasAttribute?.('hidden')) {
          landedEls.push(multiBtn);
        }
        if (view && view.slotIndices.length > 0 && !view.capsuleBtn.hasAttribute?.('hidden')) {
          landedEls.push(view.capsuleBtn);
        }
      }
      if (landedEls.length === 0) return;

      let minL = Infinity;
      let minT = Infinity;
      let maxR = -Infinity;
      let maxB = -Infinity;
      for (const el of landedEls) {
        const r = el?.getBoundingClientRect?.();
        if (!r || !(r.width > 0 && r.height > 0)) continue;
        if (r.left < minL) minL = r.left;
        if (r.top < minT) minT = r.top;
        if (r.right > maxR) maxR = r.right;
        if (r.bottom > maxB) maxB = r.bottom;
      }
      if (!Number.isFinite(minL) || !Number.isFinite(maxR)) return;
      const finalCenterX = (minL + maxR) * 0.5;
      const finalCenterY = (minT + maxB) * 0.5;
      const residualX = Math.max(-88, Math.min(88, ghostCenter.x - finalCenterX));
      const residualY = Math.max(-14, Math.min(14, ghostCenter.y - finalCenterY));
      settleAnimator.trigger(landedEls.length === 1 ? landedEls[0] : landedEls, residualX, residualY);
    }

    function startCrossZoneDrag(e, { itemKind, slotIdx = -1, itemKey = '', sourceZoneId = 'topbar', originEl, originEls = null, excludeSlotEl = null, ghostLabelText = '' }) {
      if (!hasZoneDragCallback || (e && e.button != null && e.button !== 0)) return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      if (activeDrag) teardownActiveDrag({ revert: false, flushPending: true });
      settleAnimator.clear();

      const startKeys = [...currentSlotKeys];
      let workingSlotKeys = [...startKeys];
      const fallbackZone = currentMountMode === 'composer' ? 'composer_right_start' : 'topbar';
      const session = startCapsuleZoneDrag(e, {
        hostBarEl,
        topbarRowEl,
        composerRowEl,
        topbarScrollEl: topbarChromeEl,
        composerScrollEl: composerFooterEl,
        zoneElementsById,
        getZoneSlotEls: (zoneId) => {
          const view = zoneViews.get(zoneId);
          return view ? view.slotIndices.map((idx) => capsuleSlots[idx].el) : [];
        },
        getZoneLayout: (zoneId) => {
          const view = zoneViews.get(zoneId);
          if (!view) return { containerEl: null, slotEls: [], sepEls: [] };
          const slotEls = view.slotIndices.map((idx) => capsuleSlots[idx].el);
          const sepCount = Math.max(0, slotEls.length - 1);
          return {
            containerEl: view.capsuleBtn,
            slotEls,
            sepEls: view.seps.slice(0, sepCount),
          };
        },
        itemKind,
        originEl,
        originEls,
        excludeSlotEl,
        ghostLabelText,
        initialZoneId: sourceZoneId,
        onDragStart: () => {
          props?.onDragStart?.();
        },
        onTargetChange: (nextTarget) => {
          if (itemKind !== 'slot') return;
          const preview = computeNextZoneLayout({
            itemKind,
            itemKey,
            sourceZoneId,
            targetZoneId: nextTarget.zoneId,
            insertIndexInZone: nextTarget.insertIndex,
            currentSlots: startKeys,
            currentZonesByKey,
            currentMountMode,
            currentPersistedZones,
            includeMulti: currentShowMulti,
            fallbackZone,
          });
          if (!areSlotListsEqual(workingSlotKeys, preview.topbarCapsuleSlots)) {
            workingSlotKeys = [...preview.topbarCapsuleSlots];
            props?.onPreviewSlots?.([...workingSlotKeys]);
          }
        },
        onTap: () => {
          clickSuppressor.arm();
          teardownActiveDrag({ revert: false, flushPending: true });
          if (itemKind === 'slot' && hasClickCallback && slotIdx >= 0 && slotIdx < currentSlotKeys.length) {
            props?.onClickSlot?.(slotIdx, currentSlotKeys[slotIdx], capsuleSlots[slotIdx].el);
          } else if (itemKind === 'multi' && hasMultiClickCallback) {
            props?.onClickMulti?.(multiBtn);
          }
        },
        onCancel: () => {
          teardownActiveDrag({ revert: true, flushPending: true });
        },
        onDrop: (target) => {
          clickSuppressor.arm();
          const result = computeNextZoneLayout({
            itemKind,
            itemKey,
            sourceZoneId,
            targetZoneId: target.zoneId,
            insertIndexInZone: target.insertIndex,
            currentSlots: startKeys,
            currentZonesByKey,
            currentMountMode,
            currentPersistedZones,
            includeMulti: currentShowMulti,
            fallbackZone,
          });
          teardownActiveDrag({ revert: false, flushPending: !result.changed });
          if (result.changed) {
            pendingUpdatePayload = null;
            currentSlotKeys = result.topbarCapsuleSlots;
            if (lastUpdatePayload?.data) {
              applyUpdatePayload({
                data: {
                  ...lastUpdatePayload.data,
                  settings: {
                    ...(lastUpdatePayload.data.settings || {}),
                    topbarCapsuleSlots: result.topbarCapsuleSlots,
                    capsuleItemZones: result.capsuleItemZones,
                    windowMountMode: result.windowMountMode,
                    enableWindowOverlay: result.enableWindowOverlay,
                  },
                },
              });
            }
            props?.onChangeMountLayout?.({
              topbarCapsuleSlots: [...result.topbarCapsuleSlots],
              capsuleItemZones: { ...result.capsuleItemZones },
              windowMountMode: result.windowMountMode,
              enableWindowOverlay: result.enableWindowOverlay,
            });
          }
          triggerZoneDropSettle(target.ghostCenter, itemKind, itemKey, target.zoneId);
        },
      });

      activeDrag = {
        isZoneSession: true,
        startKeys,
        getWorkingKeys: () => workingSlotKeys,
        session,
      };
    }

    function startSlotDrag(e, initialSlotIdx) {
      if (hasZoneDragCallback) {
        if (initialSlotIdx < 0 || initialSlotIdx >= currentSlotKeys.length) return;
        const slotKey = currentSlotKeys[initialSlotIdx];
        const sourceZoneId =
          currentZonesByKey[slotKey] ||
          (currentMountMode === 'composer' ? 'composer_right_start' : 'topbar');
        startCrossZoneDrag(e, {
          itemKind: 'slot',
          slotIdx: initialSlotIdx,
          itemKey: slotKey,
          sourceZoneId,
          originEl: capsuleSlots[initialSlotIdx].el,
          excludeSlotEl: capsuleSlots[initialSlotIdx].el,
        });
        return;
      }
      if (!hasReorderCallbacks || (e && e.button != null && e.button !== 0)) return;
      if (currentSlotKeys.length <= 1 || initialSlotIdx < 0 || initialSlotIdx >= currentSlotKeys.length) {
        return;
      }
      e?.preventDefault?.();
      e?.stopPropagation?.();
      if (activeDrag) teardownActiveDrag({ revert: false, flushPending: true });
      settleAnimator.clear();

      const startKeys = [...currentSlotKeys];
      const count = startKeys.length;
      const startIdx = initialSlotIdx;
      let sepMetrics = [];

      const session = startLinearDragReorder(e, {
        axis: 'x',
        items: startKeys,
        startIdx,
        itemEls: capsuleSlots.slice(0, count).map((s) => s.el),
        containerEl: capsuleBtn,
        fallbackSize: 54,
        fallbackGap: 17,
        threshold: 3,
        rubberBandMax: 12,
        crossMax: 4,
        crossRatio: 0.14,
        dragScale: ' scale(1.04)',
        onStart: ({ metrics }) => {
          props?.onDragStart?.();
          sepMetrics = [];
          for (let s = 0; s < count - 1; s += 1) {
            const sr = capsuleSeps[s]?.getBoundingClientRect?.();
            const ok = Boolean(sr && Number.isFinite(sr.width) && sr.width > 0);
            sepMetrics.push({ left: ok ? sr.left : metrics[s].end + 8, width: ok ? sr.width : 1 });
          }
          patchClasses(hostBarEl, { 'is-dragging-capsule': true });
          patchClasses(capsuleBtn, { 'is-dragging-capsule': true });
          for (let k = 0; k < count; k += 1) {
            patchClasses(capsuleSlots[k].el, { 'is-dragging': k === startIdx, 'is-drag-sibling': k !== startIdx });
          }
          for (let s = 0; s < count - 1; s += 1) patchClasses(capsuleSeps[s], { 'is-drag-sep': true });
        },
        onLayout: ({ perm, targetStartByOrig, metrics, gap }) => {
          for (let s = 0; s < count - 1; s += 1) {
            if (!sepMetrics[s]) continue;
            const leftOrig = perm[s];
            const desiredSepLeft =
              targetStartByOrig[leftOrig] + metrics[leftOrig].size + (gap - (sepMetrics[s].width || 1)) * 0.5;
            setTranslate3d(capsuleSeps[s], desiredSepLeft - sepMetrics[s].left);
          }
        },
        onPreview: (working) => props?.onPreviewSlots?.(working),
        onCancel: () => teardownActiveDrag({ revert: true, flushPending: true }),
        onFinish: ({ moved, changed, targetIdx, finalItems, residualX, residualY }) => {
          const shouldEmitClick = !moved && hasClickCallback;
          if (moved || shouldEmitClick) {
            clickSuppressor.arm();
          }
          teardownActiveDrag({ revert: false, flushPending: !changed });
          if (changed) {
            pendingUpdatePayload = null;
            currentSlotKeys = finalItems;
            if (lastUpdatePayload?.data) {
              applyUpdatePayload({
                data: {
                  ...lastUpdatePayload.data,
                  settings: { ...(lastUpdatePayload.data.settings || {}), topbarCapsuleSlots: finalItems },
                },
              });
            }
            props?.onReorderSlots?.([...finalItems]);
          } else if (shouldEmitClick) {
            props?.onClickSlot?.(startIdx, startKeys[startIdx], capsuleSlots[startIdx].el);
          }
          if (moved && capsuleSlots[targetIdx]?.el) {
            settleAnimator.trigger(capsuleSlots[targetIdx].el, residualX, residualY);
          }
        },
      });

      activeDrag = { isZoneSession: false, startKeys, getWorkingKeys: session.getWorkingItems, session };
    }

    const slotPointerCleanups = [];
    if (isEditable || hasHoverSlotCallback) {
      for (let i = 0; i < capsuleSlots.length; i += 1) {
        const slotEl = capsuleSlots[i].el;
        if (hasReorderCallbacks || hasZoneDragCallback) {
          const onSlotPointerDown = (e) => startSlotDrag(e, i);
          slotEl.addEventListener?.('pointerdown', onSlotPointerDown);
          slotPointerCleanups.push(() => {
            slotEl.removeEventListener?.('pointerdown', onSlotPointerDown);
          });
        }
        if (hasClickCallback) {
          const onSlotClick = (e) => {
            if (clickSuppressor.consume()) return;
            if (i < 0 || i >= currentSlotKeys.length) return;
            e?.stopPropagation?.();
            props?.onClickSlot?.(i, currentSlotKeys[i], slotEl);
          };
          slotEl.addEventListener?.('click', onSlotClick);
          slotPointerCleanups.push(() => {
            slotEl.removeEventListener?.('click', onSlotClick);
          });
        }
        if (hasHoverSlotCallback) {
          const onSlotEnter = () => {
            if (activeDrag || i < 0 || i >= currentSlotKeys.length) return;
            props?.onHoverSlot?.(i, currentSlotKeys[i], slotEl);
          };
          slotEl.addEventListener?.('mouseenter', onSlotEnter);
          slotPointerCleanups.push(() => {
            slotEl.removeEventListener?.('mouseenter', onSlotEnter);
          });
        }
      }
      if (hasZoneDragCallback) {
        const onMultiPointerDown = (e) => {
          const sourceZoneId =
            currentZonesByKey.multi ||
            (currentMountMode === 'composer' ? 'composer_right_start' : 'topbar');
          startCrossZoneDrag(e, {
            itemKind: 'multi',
            itemKey: 'multi',
            sourceZoneId,
            originEl: multiBtn,
          });
        };
        multiBtn.addEventListener?.('pointerdown', onMultiPointerDown);
        slotPointerCleanups.push(() => {
          multiBtn.removeEventListener?.('pointerdown', onMultiPointerDown);
        });

        for (const view of zoneViews.values()) {
          const onGripPointerDown = (e) => {
            const originEls = [
              ...(currentShowMulti && currentZonesByKey.multi === view.zoneId ? [multiBtn] : []),
              ...view.slotIndices.map((idx) => capsuleSlots[idx].el),
            ];
            if (originEls.length === 0) return;
            startCrossZoneDrag(e, {
              itemKind: 'group',
              sourceZoneId: view.zoneId,
              originEl: view.capsuleBtn.hasAttribute('hidden') ? multiBtn : view.capsuleBtn,
              originEls,
            });
          };
          view.groupGrip.addEventListener?.('pointerdown', onGripPointerDown);
          slotPointerCleanups.push(() => {
            view.groupGrip.removeEventListener?.('pointerdown', onGripPointerDown);
          });
          if (hasHoverSlotCallback) {
            const onCapLeave = () => props?.onLeaveCapsule?.();
            view.capsuleBtn.addEventListener?.('mouseleave', onCapLeave);
            slotPointerCleanups.push(() => {
              view.capsuleBtn.removeEventListener?.('mouseleave', onCapLeave);
            });
          }
        }
      } else if (hasHoverSlotCallback) {
        const onCapLeave = () => {
          props?.onLeaveCapsule?.();
        };
        capsuleBtn.addEventListener?.('mouseleave', onCapLeave);
        slotPointerCleanups.push(() => {
          capsuleBtn.removeEventListener?.('mouseleave', onCapLeave);
        });
      }
    }

    function applyUpdatePayload({ data } = {}) {
      lastUpdatePayload = { data };
      const settings = data?.settings || {};
      const mountMode = normalizeClientWindowMountMode(
        settings.windowMountMode,
        settings.enableWindowOverlay
      );
      const multiMode = normalizeClientTopbarMultiSessionMode(
        settings.topbarMultiSessionMode,
        settings.showTopbarMultiSession
      );
      const slotKeys = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);
      currentSlotKeys = [...slotKeys];

      const isComposer = mountMode === 'composer';
      const isSidebar = mountMode === 'sidebar';
      patchAttr(hostBarEl, 'data-mount-mode', mountMode);
      patchAttr(hostBarEl, 'data-preview-layout', previewLayoutMode);
      if (!hasZoneDragCallback) {
        patchClasses(hostBarEl, {
          'is-composer': isComposer,
          'is-sidebar-only': isSidebar,
        });
        patchAttr(titlebarLeftMock, 'hidden', isComposer);
        patchAttr(composerLeftMock, 'hidden', !isComposer);
        patchAttr(composerSendMock, 'hidden', !isComposer);
      } else {
        patchClasses(hostBarEl, {
          'is-sidebar-only': isSidebar,
        });
        patchAttr(topbarRowEl, 'aria-label', t('settings.str.previewRowTopbar'));
        patchAttr(composerRowEl, 'aria-label', t('settings.str.previewRowComposer'));
        patchText(topbarSessionLabelEl, t('settings.str.previewTopbarSession'));
        patchText(topbarOpenIdeLabelEl, t('settings.str.previewTopbarOpenIde'));
        patchText(composerModeLabelEl, t('settings.str.previewComposerMode'));
      }
      patchAttr(sidebarHintEl, 'hidden', !isSidebar);
      patchText(sidebarHintEl, t('settings.str.previewMountSidebarHint'));
      patchText(multiRestoreLabel, t('settings.str.restoreMultiBadge'));

      if (!data) {
        const showMulti = isClientTopbarMultiSessionVisible(multiMode, 0);
        patchAttr(multiBtn, 'hidden', !showMulti);
        patchAttr(multiRestoreChip, 'hidden', !(hasMultiRestoreCallback && !showMulti));
        patchClasses(multiBtn, {
          'is-running': false,
          'is-waiting': false,
          'is-compact-count': false,
          'is-dot-only': false,
        });
        patchCapsuleOdometerText(multiLabel, t('capsule.multiZero'), { resetKey: 'multi' });
        syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, { hasTelemetry: false, settings });
        syncDualStageZoneDom(settings, slotKeys, showMulti, false);
        syncSlotDragAffordances(slotKeys.length);
        return;
      }

      const { agents, scopedConv, ctxAgent, aggregated } = resolveScopedConversation(
        data,
        'all',
        resolveOverlayCtxInspectorAgentId(data, 'auto')
      );
      const slotCtx = buildCapsuleSlotContext(data, { scopedConv, ctxAgent, aggregated });
      const { runningCount, hasWaiting, multiStyle, multiBtnText } = resolveMultiSessionCapsuleState(data, {
        agents,
        aggregated,
        contextUsedPct: slotCtx.usedPct,
      });

      const showMulti = isClientTopbarMultiSessionVisible(multiMode, runningCount);
      patchAttr(multiBtn, 'hidden', !showMulti);
      patchAttr(multiRestoreChip, 'hidden', !(hasMultiRestoreCallback && !showMulti));
      patchClasses(multiBtn, {
        'is-running': runningCount > 0 && !hasWaiting,
        'is-waiting': runningCount > 0 && hasWaiting,
        'is-compact-count': multiStyle === 'compact_count',
        'is-dot-only': multiStyle === 'dot_only',
      });
      if (multiStyle !== 'dot_only') {
        patchCapsuleOdometerText(multiLabel, multiBtnText, { resetKey: `multi:${multiStyle}` });
      }

      patchClasses(capsuleBtn, { 'is-running': slotCtx.isRunning });
      syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx);
      syncDualStageZoneDom(settings, slotKeys, showMulti, slotCtx.isRunning);
      syncSlotDragAffordances(slotKeys.length);
    }

    function setPreviewLayoutMode(nextMode) {
      previewLayoutMode = String(nextMode || 'wide');
      patchAttr(hostBarEl, 'data-preview-layout', previewLayoutMode);
    }

    function update(payload = {}) {
      if (activeDrag) {
        pendingUpdatePayload = payload;
        return;
      }
      applyUpdatePayload(payload);
    }

    onCleanup(() => {
      teardownActiveDrag({ revert: false, flushPending: false });
      settleAnimator.clear();
      clickSuppressor.clear();
      for (const cleanup of slotPointerCleanups) {
        cleanup();
      }
      slotPointerCleanups.length = 0;
    });

    return {
      el: rootEl,
      refs: {
        update,
        setPreviewLayoutMode,
        multiBtn,
        multiRestoreChip,
        capsuleBtn,
        capsuleSlots,
        capsuleSeps,
        hostBarEl,
        topbarRowEl,
        composerRowEl,
        zoneElementsById,
      },
    };
  },
});
