/**
 * @fileoverview 手机版「按步查看」（独立窗口 ≤640px）：按轮分组的步骤卡片。
 * 每轮一个小标题（第 N 轮 · 状态 · 本轮提问 · 步数和费用），轮内最新一步和带异常/压缩/失败的步骤常显，
 * 其余收进「其余 N 步」，点开整轮展开。点卡片进入单步详情（由视图复用检查器渲染）。
 */

import { getStepSelectionKey } from '../../core/stepInspector.js';
import { applyStageColorVars, h, patchAttr, patchKeyedList, patchText } from '../../core/domPatch.js';
import {
  formatCachePct,
  formatMetric,
  formatSpeedMetric,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { resolveStepTokenParts } from '../../registries/stepColumnRegistry.js';
import { buildStepInspectorTags, resolveStepAgentBadge } from './StepInspector.js';

const SHOW_ALL_UP_TO = 4;
const COLLAPSED_LIMIT = 3;

function turnOf(st) {
  const n = Number(st?.rootTurnIndex ?? st?.turnIndex);
  return st && (st.rootTurnIndex ?? st.turnIndex) != null && Number.isFinite(n) ? n : null;
}

function byNewest(a, b) {
  return (
    Number(b?.createdAtMs || 0) - Number(a?.createdAtMs || 0) ||
    Number(b?.stepIndex || 0) - Number(a?.stepIndex || 0)
  );
}

/** 分组键：撤销回退掉的旧分支和同轮号的新分支分开（与表格轮次导轨的 rev: 前缀一致） */
function turnGroupKey(st, turn = turnOf(st)) {
  return `${st?.isReverted ? 'rev:' : ''}${turn === null ? 'turn:none' : `turn:${turn}`}`;
}

/** 按轮分组：新的轮在前，轮内新的步骤在前；没有轮次的步骤归进一个不显示轮标题的组 */
export function groupStepCardsByTurn(steps) {
  const groups = new Map();
  for (const st of Array.isArray(steps) ? steps : []) {
    if (!st) continue;
    const turn = turnOf(st);
    const key = turnGroupKey(st, turn);
    let g = groups.get(key);
    if (!g) {
      g = { key, turn, reverted: Boolean(st.isReverted), steps: [] };
      groups.set(key, g);
    }
    g.steps.push(st);
  }
  const list = [...groups.values()];
  for (const g of list) g.steps.sort(byNewest);
  list.sort((a, b) => byNewest(a.steps[0], b.steps[0]));
  return list;
}

function isNotableStep(st) {
  return Boolean(
    (st?.anomaly && Number(st.anomaly.count) > 0) || st?.isCompactionStep || st?.isFailedAttemptStep
  );
}

/** 收起时常显的步骤：最新一步 + 带异常/压缩/失败的步骤，最多 3 张；不超过 4 步的轮全部显示 */
export function pickVisibleTurnSteps(groupSteps, { expanded = false } = {}) {
  if (expanded || groupSteps.length <= SHOW_ALL_UP_TO) {
    return { visible: groupSteps, hiddenCount: 0 };
  }
  const keep = new Set([groupSteps[0]]);
  for (const st of groupSteps) {
    if (keep.size >= COLLAPSED_LIMIT) break;
    if (isNotableStep(st)) keep.add(st);
  }
  const visible = groupSteps.filter((st) => keep.has(st));
  return { visible, hiddenCount: groupSteps.length - visible.length };
}

function createCard(onOpen) {
  const badgeEl = h('span', { className: 'agent-badge' });
  const noEl = h('strong', { className: 'step-card-no text-mono' });
  const modelEl = h('span', { className: 'step-card-model' });
  const inferredEl = h('span', { className: 'step-model-inferred', hidden: true });
  const tagsEl = h('span', { className: 'step-card-tags' });
  const costEl = h('strong', { className: 'step-card-cost text-mono' });
  const speedEl = h('span', { className: 'step-card-speed text-mono' });
  const ttftEl = h('span', { className: 'text-mono' });
  const cacheLabelEl = h('span');
  const cacheValEl = h('span', { className: 'text-mono' });
  const tokEl = h('span', { className: 'step-card-tok text-mono' });
  const el = h(
    'div',
    {
      className: 'step-card',
      role: 'button',
      tabindex: '0',
    },
    [
      h('div', { className: 'step-card-l1' }, [badgeEl, noEl, modelEl, inferredEl, tagsEl, costEl]),
      h('div', { className: 'step-card-l2' }, [
        speedEl,
        h('span', { className: 'step-card-sep', text: '·' }),
        ttftEl,
        h('span', { className: 'step-card-sep step-card-cache-sep', text: '·' }),
        h('span', { className: 'step-card-cache' }, [cacheLabelEl, cacheValEl]),
        tokEl,
      ]),
    ]
  );
  const refs = { el, badgeEl, noEl, modelEl, inferredEl, tagsEl, costEl, speedEl, ttftEl, cacheLabelEl, cacheValEl, tokEl, key: '' };
  el.addEventListener('click', () => onOpen?.(refs.key));
  el.addEventListener('keydown', (ev) => {
    if (ev?.key === 'Enter' || ev?.key === ' ') {
      ev.preventDefault?.();
      onOpen?.(refs.key);
    }
  });
  return refs;
}

function cardSig(st, ctx) {
  const a = st.anomaly;
  return [
    ctx.locale,
    ctx.cascadeId || '',
    ctx.displaySig || '',
    ctx.showAgentBadge ? 1 : 0,
    st.stepIndex,
    st.agentId || '',
    st.agentBadge || '',
    st.modelShort || st.modelLabel || '',
    st.modelSource || '',
    st.tokPerSec ?? '',
    st.ttftSec ?? '',
    st.cacheHitPct ?? '',
    st.costUsd ?? '',
    st.contextTokens ?? '',
    st.outputTokens ?? '',
    st.thinkingTokens ?? '',
    st.responseTokens ?? '',
    st.isFailedAttemptStep ? 'F' : '',
    st.isCompactionStep ? 'C' : '',
    st.isReverted ? 'R' : '',
    a ? `${a.count}:${Object.entries(a.kinds || {}).join(';')}:${a.totalDelaySec || 0}` : '',
  ].join('|');
}

function updateCard(refs, st, ctx) {
  refs.key = getStepSelectionKey(st, ctx.cascadeId);
  const failed = Boolean(st.isFailedAttemptStep);
  const badge = resolveStepAgentBadge(st);
  patchAttr(refs.badgeEl, 'hidden', !ctx.showAgentBadge);
  patchText(refs.badgeEl, badge.text);
  patchAttr(refs.badgeEl, 'class', badge.className);
  patchText(refs.noEl, `#${st.stepIndex ?? '—'}`);
  const model = resolveModelDisplayInfo(st, ctx.displaySettings, { fallback: '—' });
  // 压缩步骤已经有「压缩」标签，模型名不再带「·压缩」尾标
  patchText(refs.modelEl, model.baseText || model.text);
  patchAttr(refs.modelEl, 'title', model.title && model.title !== model.text ? model.title : null);
  const inferred = st?.modelSource === 'inferred_compaction';
  patchAttr(refs.inferredEl, 'hidden', !inferred);
  if (inferred) {
    patchText(refs.inferredEl, t('steps.modelInferred'));
    patchAttr(refs.inferredEl, 'title', t('steps.modelInferredTip'));
  }

  const tags = buildStepInspectorTags(st).filter((tag) => tag.tone);
  while (refs.tagsEl.firstChild) refs.tagsEl.removeChild(refs.tagsEl.firstChild);
  for (const tag of tags.slice(0, 2)) {
    refs.tagsEl.appendChild(
      h('span', { className: `step-insp-tag is-${tag.tone}`, text: tag.text, ...(tag.title ? { title: tag.title } : {}) })
    );
  }
  patchAttr(refs.tagsEl, 'hidden', tags.length === 0);

  const cost = Number(st.costUsd);
  patchText(refs.costEl, st.costUsd != null && Number.isFinite(cost) ? formatUsd(cost, { precise: true }) : '—');

  const speedStage = failed ? null : resolveMetricStageStyle('speed', st.tokPerSec, ctx.displaySettings);
  patchText(
    refs.speedEl,
    failed || !(Number(st.tokPerSec) > 0)
      ? `${t('stepCol.tps.th')} —`
      : formatSpeedMetric(Number(st.tokPerSec))
  );
  patchAttr(refs.speedEl, 'class', `step-card-speed text-mono ${speedStage?.toneClass || ''}`.trim());
  applyStageColorVars(refs.speedEl, speedStage?.customHex);

  const ttft = Number(st.ttftSec);
  patchText(
    refs.ttftEl,
    `${t('steps.metricTtft')} ${!failed && st.ttftSec != null && Number.isFinite(ttft) ? formatMetric(ttft, 's') : '—'}`
  );

  const parts = resolveStepTokenParts(st);
  const cachePct = Number(st.cacheHitPct);
  const hasCache = !failed && st.cacheHitPct != null && Number.isFinite(cachePct);
  const cacheStage = hasCache
    ? resolveMetricStageStyle('cache', cachePct, ctx.displaySettings, { promptTokens: parts.inTok + parts.cacheTok })
    : null;
  patchText(refs.cacheLabelEl, `${t('steps.metricCache')} `);
  patchText(refs.cacheValEl, hasCache ? formatCachePct(cachePct) : '—');
  patchAttr(refs.cacheValEl, 'class', `text-mono ${cacheStage?.toneClass || ''}`.trim());
  applyStageColorVars(refs.cacheValEl, cacheStage?.customHex);

  patchText(
    refs.tokEl,
    failed
      ? 'Token —'
      : `${formatTokens(parts.ctxTok)} / ${formatTokens(parts.thinkTok)} / ${formatTokens(parts.respTok)}`
  );
  patchAttr(refs.el, 'class', `step-card${failed || st.isReverted ? ' is-muted' : ''}`);
  patchAttr(refs.el, 'data-row-key', refs.key);
}

export function createStepCardList({ onOpenStep, onLayoutChange } = {}) {
  const expandedTurns = new Set();
  // 各轮步数和费用：每份步骤数组只遍历一次，组多也不重复扫全会话
  let turnSumSrc = null;
  let turnSums = new Map();
  function getTurnSummaries(allSteps) {
    if (allSteps === turnSumSrc) return turnSums;
    turnSumSrc = allSteps;
    turnSums = new Map();
    for (const s of Array.isArray(allSteps) ? allSteps : []) {
      if (!s) continue;
      const turn = turnOf(s);
      if (turn === null) continue;
      const key = turnGroupKey(s, turn);
      let agg = turnSums.get(key);
      if (!agg) {
        agg = { steps: 0, costUsd: 0 };
        turnSums.set(key, agg);
      }
      agg.steps += 1;
      agg.costUsd += Math.max(0, Number(s.costUsd || 0));
    }
    return turnSums;
  }
  const listEl = h('div', { className: 'step-card-list' });
  const emptyEl = h('div', { className: 'smodel-empty text-muted', hidden: true });
  const el = h('div', { className: 'step-card-pane' }, [listEl, emptyEl]);
  let lastArgs = null;

  function createGroup() {
    const titleEl = h('strong', { className: 'step-card-gtitle' });
    const stateEl = h('span', { className: 'step-insp-tag' });
    const helpEl = h('span', { className: 'step-insp-help' }, [createSvgIcon('help-circle', { size: 13 })]);
    const metaEl = h('span', { className: 'step-card-gmeta text-mono' });
    const headEl = h('div', { className: 'step-card-ghead' }, [titleEl, stateEl, helpEl, metaEl]);
    const itemsEl = h('div', { className: 'step-card-items' });
    const moreLabelEl = h('span');
    const moreIconEl = h('span', { className: 'step-card-more-icon' }, [createSvgIcon('chevron-down', { size: 13 })]);
    const groupRef = { key: '' };
    const moreBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm step-card-more',
        onClick: () => {
          if (expandedTurns.has(groupRef.key)) expandedTurns.delete(groupRef.key);
          else expandedTurns.add(groupRef.key);
          if (lastArgs) render(...lastArgs);
          onLayoutChange?.();
        },
      },
      [moreLabelEl, moreIconEl]
    );
    const el = h('section', { className: 'step-card-group' }, [headEl, itemsEl, moreBtn]);
    return { el, refs: { groupRef, headEl, titleEl, stateEl, helpEl, metaEl, itemsEl, moreBtn, moreLabelEl, moreIconEl } };
  }

  function render(tableSteps, rawCtx = {}) {
    lastArgs = [tableSteps, rawCtx];
    // 显示设置变了（模型名显示方式、配色分档）也要重画卡片
    const ctx = { ...rawCtx, displaySig: JSON.stringify(rawCtx.displaySettings || {}) };
    const groups = groupStepCardsByTurn(tableSteps);
    patchAttr(emptyEl, 'hidden', groups.length > 0);
    patchText(emptyEl, t('steps.modelsEmpty'));
    const sums = getTurnSummaries(ctx.allSteps || tableSteps);
    const items = groups.map((g) => {
      const expanded = expandedTurns.has(g.key);
      const pick = pickVisibleTurnSteps(g.steps, { expanded });
      const summary = g.turn === null ? null : sums.get(g.key) || null;
      // 进行中看步骤自带的最新轮标记（和检查器一致），筛选掉当前轮也不会把旧轮标成进行中
      const head = g.steps[0];
      const isLive = Boolean(
        ctx.isRunning && !g.reverted && g.turn !== null && (head?.isRootLatestTurn ?? head?.isLatestTurn)
      );
      // 按主会话轮次分组，提问也先取主会话的（与表格轮次导轨一致）
      const prompt = String(
        (head?.rootTurnPromptClean ?? head?.rootTurnPrompt ?? head?.turnPromptClean ?? head?.turnPrompt) || ''
      ).trim();
      return { g, expanded, pick, summary, isLive, prompt };
    });
    patchKeyedList(listEl, items, {
      keyFn: (it) => it.g.key,
      sigFn: (it) =>
        [
          ctx.locale,
          ctx.cascadeId || '',
          ctx.displaySig,
          it.g.reverted ? 1 : 0,
          it.expanded ? 1 : 0,
          it.isLive ? 1 : 0,
          it.prompt,
          it.summary ? `${it.summary.steps}:${it.summary.costUsd.toFixed(6)}` : '',
          it.pick.hiddenCount,
          it.g.steps.length,
          it.pick.visible.map((st) => cardSig(st, ctx)).join('~'),
        ].join('#'),
      createRow: createGroup,
      updateRow: (refs, it) => {
        refs.groupRef.key = it.g.key;
        const hasTurn = it.g.turn !== null;
        patchAttr(refs.headEl, 'hidden', !hasTurn);
        if (hasTurn) {
          patchText(refs.titleEl, t('steps.inspTurn', { n: it.g.turn }));
          patchText(
            refs.stateEl,
            it.g.reverted
              ? t('steps.inspTagReverted')
              : it.isLive
                ? t('steps.inspTurnRunning')
                : t('live.done')
          );
          patchAttr(refs.stateEl, 'class', `step-insp-tag${it.isLive ? ' is-accent' : ''}`);
          patchAttr(refs.helpEl, 'hidden', !it.prompt);
          patchAttr(refs.helpEl, 'title', it.prompt || null);
          patchText(
            refs.metaEl,
            it.summary
              ? t('steps.inspTurnSum', { steps: it.summary.steps, cost: formatUsd(it.summary.costUsd) })
              : ''
          );
        }
        patchKeyedList(refs.itemsEl, it.pick.visible, {
          keyFn: (st) => getStepSelectionKey(st, ctx.cascadeId),
          sigFn: (st) => cardSig(st, ctx),
          createRow: () => {
            const card = createCard(onOpenStep);
            return { el: card.el, refs: card };
          },
          updateRow: (cardRefs, st) => updateCard(cardRefs, st, ctx),
        });
        const canToggle = it.expanded || it.pick.hiddenCount > 0;
        patchAttr(refs.moreBtn, 'hidden', !canToggle);
        patchText(
          refs.moreLabelEl,
          it.expanded ? t('ctx.collapse') : t('steps.cardMore', { n: it.pick.hiddenCount })
        );
        patchAttr(refs.moreIconEl, 'class', `step-card-more-icon${it.expanded ? ' is-open' : ''}`);
        patchAttr(refs.moreBtn, 'aria-expanded', it.expanded ? 'true' : 'false');
      },
    });
  }

  /** 换会话时清掉各轮的展开状态 */
  function reset() {
    expandedTurns.clear();
    turnSumSrc = null;
    turnSums = new Map();
  }

  /** 把焦点放回某一步的卡片（从单步详情返回时用）；卡片不在列表里返回 false */
  function focusCard(key) {
    if (!key) return false;
    const card = Array.from(listEl.querySelectorAll('.step-card')).find(
      (c) => c.getAttribute('data-row-key') === key
    );
    if (!card) return false;
    card.focus?.();
    return true;
  }

  return { el, render, reset, focusCard, refs: { listEl, emptyEl } };
}
