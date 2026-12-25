/**
 * @fileoverview Session charts, fit selection and clean tabular model summary presentation.
 */

import { h, patchAttr, patchClasses, patchKeyedList, patchText } from '../../core/domPatch.js';
import { findWidthMorphingPopover } from '../../core/geometry.js';
import { formatMetric, formatPctNumber, formatSpeedMetric, formatTokens, formatTokensPrecise, formatUsd } from '../../core/formatters.js';
import { mergeModelsByDisplayName } from '../../domain/modelPresentation.js';
import { t } from '../../i18n/index.js';
import { getStepModelGroupKey, toChronologicalSteps } from '../../components/charts/stepChartMath.js';
import { canAnimateChartInBrowser } from '../../components/charts/chartMotion.js';
import { createModelFitChart } from '../../components/charts/ModelFitChart.js';
import { createSessionLineChart } from '../../components/charts/SessionLineChart.js';
import { CustomScrollbar } from '../../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { resolveDefaultActiveModelKey, normalizeMultiModelSelection } from './stepsViewModel.js';

function getChartModeOptions() {
  return [
    { value: 'line', label: t('steps.lineTitle') },
    { value: 'fit', label: t('steps.fitTitle') },
  ];
}

function getLineMetricSwitchOptions() {
  return [
    { value: 'totalTokens', label: t('steps.metricTotalTokens') },
    { value: 'context', label: t('steps.metricContext') },
    { value: 'tps', label: t('steps.metricTps') },
    { value: 'ttft', label: t('steps.metricTtft') },
    { value: 'cost', label: t('steps.metricCost') },
  ];
}

function getFitMetricSwitchOptions() {
  return [
    { value: 'tps', label: t('steps.metricTps') },
    { value: 'ttft', label: t('steps.metricTtft') },
    { value: 'cache', label: t('steps.metricCache') },
    { value: 'cost', label: t('steps.metricCost') },
  ];
}

export function createStepsSummaryPanel({ onChange, onLayoutChange }) {
  let selectedChartMode = 'line';
  let selectedLineModels = ['__all__'];
  let selectedLineMetric = 'totalTokens';
  let selectedFitMetric = 'tps';

  let fitLockedCascadeId = null;
  let fitLockedModelKeys = [];
  let fitPinnedWhileVisible = false;
  let fitUserPicked = false;

  let isSummaryVisible = false;
  let lastHasMultipleModels = false;

  const lineSummaryBadge = h('span', {
    className: 'cons-badge sstep-line-badge text-mono',
    text: t('header.convMetaSteps', { count: 0 }),
  });
  const lineModelSelect = CustomSelect({
    multiple: true,
    allValue: '__all__',
    collapseAll: false,
    multiUnit: t('steps.unitModel'),
    modelValue: selectedLineModels,
    placeholder: t('steps.allModels'),
    className: 'steps-inline-model-select sstep-line-model-select',
    options: [{ value: '__all__', label: t('steps.allModels') }],
    onUpdateModelValue: (nextModels) => {
      if (!Array.isArray(nextModels) || nextModels.length === 0) return;
      selectedLineModels = nextModels;
      onChange();
    },
  });
  lineModelSelect.el.setAttribute('hidden', '');

  const lineMetricSwitch = SegmentedControl({
    ariaLabel: t('steps.lineTitle'),
    modelValue: selectedLineMetric,
    options: getLineMetricSwitchOptions(),
    onUpdateModelValue: (nextMetric) => {
      selectedLineMetric = nextMetric;
      onChange();
    },
  });
  const lineControlsEl = h('div', { className: 'sstep-fit-controls sstep-line-controls' }, [
    lineMetricSwitch.el,
  ]);
  const sessionLineChart = createSessionLineChart();
  const sessionLineCard = h('div', { className: 'sstep-chart-pane sstep-line-card' }, [
    sessionLineChart.el,
  ]);

  const fitSummaryBadge = h('span', {
    className: 'cons-badge sstep-fit-badge text-mono',
    text: t('header.convMetaSteps', { count: 0 }),
    hidden: true,
  });
  const fitModelSelect = CustomSelect({
    multiple: true,
    allValue: '__all__',
    collapseAll: false,
    multiUnit: t('steps.unitModel'),
    modelValue: ['__all__'],
    placeholder: t('steps.selectModel'),
    className: 'steps-inline-model-select sstep-fit-model-select',
    options: [{ value: '__all__', label: t('steps.allModels') }],
    onUpdateModelValue: (nextModelKeys) => {
      if (!Array.isArray(nextModelKeys) || nextModelKeys.length === 0) return;
      fitLockedModelKeys = nextModelKeys;
      fitUserPicked = true;
      fitPinnedWhileVisible = true;
      onChange();
    },
  });
  fitModelSelect.el.setAttribute('hidden', '');

  const fitMetricSwitch = SegmentedControl({
    ariaLabel: t('steps.fitTitle'),
    modelValue: selectedFitMetric,
    options: getFitMetricSwitchOptions(),
    onUpdateModelValue: (nextMetric) => {
      selectedFitMetric = nextMetric;
      onChange();
    },
  });
  const fitControlsEl = h(
    'div',
    { className: 'sstep-fit-controls sstep-fit-mode-controls', hidden: true },
    [fitMetricSwitch.el]
  );
  const modelFitChart = createModelFitChart();
  const modelFitCard = h('div', { className: 'sstep-chart-pane sstep-fit-card', hidden: true }, [
    modelFitChart.el,
  ]);

  const MODE_TRANSITION_MS = 230;
  let modeTransitionTimer = 0;
  let transitionLeavingEl = null;

  function clearModeTransitionClasses() {
    const clearPane = {
      'is-entering-right': false,
      'is-entering-left': false,
      'is-leaving-left': false,
      'is-leaving-right': false,
    };
    const clearCtrl = {
      'is-mode-entering-right': false,
      'is-mode-entering-left': false,
    };
    patchClasses(sessionLineCard, clearPane);
    patchClasses(modelFitCard, clearPane);
    patchClasses(lineSummaryBadge, clearCtrl);
    patchClasses(fitSummaryBadge, clearCtrl);
    patchClasses(lineControlsEl, clearCtrl);
    patchClasses(fitControlsEl, clearCtrl);
    patchClasses(lineModelSelect.el, clearCtrl);
    patchClasses(fitModelSelect.el, clearCtrl);
  }

  function syncChartModeVisibility() {
    const isFit = selectedChartMode === 'fit';
    const showLineModel = isSummaryVisible && lastHasMultipleModels && !isFit;
    const showFitModel = isSummaryVisible && lastHasMultipleModels && isFit;
    patchAttr(lineSummaryBadge, 'hidden', isFit);
    patchAttr(fitSummaryBadge, 'hidden', !isFit);
    patchAttr(lineControlsEl, 'hidden', isFit);
    patchAttr(fitControlsEl, 'hidden', !isFit);
    patchAttr(lineModelSelect.el, 'hidden', !showLineModel);
    patchAttr(fitModelSelect.el, 'hidden', !showFitModel);
    patchAttr(sessionLineCard, 'hidden', isFit && transitionLeavingEl !== sessionLineCard);
    patchAttr(modelFitCard, 'hidden', !isFit && transitionLeavingEl !== modelFitCard);
    if (!showLineModel) lineModelSelect.close();
    if (!showFitModel) fitModelSelect.close();
  }

  function setVisible(visible) {
    isSummaryVisible = Boolean(visible);
    if (!isSummaryVisible) {
      finishModeTransition();
    } else {
      syncChartModeVisibility();
    }
  }

  function finishModeTransition() {
    if (modeTransitionTimer) {
      clearTimeout(modeTransitionTimer);
      modeTransitionTimer = 0;
    }
    transitionLeavingEl = null;
    clearModeTransitionClasses();
    syncChartModeVisibility();
  }

  const chartModeSwitch = SegmentedControl({
    ariaLabel: t('steps.tabModels'),
    modelValue: selectedChartMode,
    options: getChartModeOptions(),
    onUpdateModelValue: (nextMode) => {
      if (nextMode !== 'line' && nextMode !== 'fit') return;
      if (nextMode === selectedChartMode) return;
      const isForward = selectedChartMode === 'line' && nextMode === 'fit';
      const leavingCard = isForward ? sessionLineCard : modelFitCard;
      const enteringCard = isForward ? modelFitCard : sessionLineCard;
      const enteringBadge = isForward ? fitSummaryBadge : lineSummaryBadge;
      const enteringControls = isForward ? fitControlsEl : lineControlsEl;
      const enteringModelSelect = isForward ? fitModelSelect : lineModelSelect;
      const enteringSwitch = isForward ? fitMetricSwitch : lineMetricSwitch;

      if (modeTransitionTimer) {
        clearTimeout(modeTransitionTimer);
        modeTransitionTimer = 0;
      }
      clearModeTransitionClasses();
      if (isForward) {
        sessionLineChart.clearHover?.();
      } else {
        modelFitChart.clearHover?.();
      }

      selectedChartMode = nextMode;
      chartModeSwitch.setValue(nextMode);

      if (canAnimateChartInBrowser()) {
        transitionLeavingEl = leavingCard;
        syncChartModeVisibility();
        enteringSwitch.refs.refreshGlider?.();
        onChange({ skipChartMorph: true });
        patchClasses(leavingCard, {
          'is-leaving-left': isForward,
          'is-leaving-right': !isForward,
        });
        patchClasses(enteringCard, {
          'is-entering-right': isForward,
          'is-entering-left': !isForward,
        });
        patchClasses(enteringBadge, {
          'is-mode-entering-right': isForward,
          'is-mode-entering-left': !isForward,
        });
        patchClasses(enteringControls, {
          'is-mode-entering-right': isForward,
          'is-mode-entering-left': !isForward,
        });
        if (!enteringModelSelect.el.hasAttribute('hidden')) {
          patchClasses(enteringModelSelect.el, {
            'is-mode-entering-right': isForward,
            'is-mode-entering-left': !isForward,
          });
        }
        modeTransitionTimer = setTimeout(finishModeTransition, MODE_TRANSITION_MS);
      } else {
        transitionLeavingEl = null;
        syncChartModeVisibility();
        enteringSwitch.refs.refreshGlider?.();
        onChange({ skipChartMorph: true });
      }
    },
  });

  const chartStageEl = h('div', { className: 'sstep-chart-stage' }, [
    sessionLineCard,
    modelFitCard,
  ]);

  const chartPanel = h('div', { className: 'sstep-chart-panel' }, [
    h('div', { className: 'panel-header sstep-chart-panel-head' }, [
      h('div', { className: 'sstep-chart-head-left' }, [
        chartModeSwitch.el,
        lineSummaryBadge,
        fitSummaryBadge,
      ]),
      lineControlsEl,
      fitControlsEl,
    ]),
    chartStageEl,
  ]);

  const modelsSectionTitleEl = h('span', {
    className: 'panel-title',
    text: t('steps.modelsTitle'),
  });
  const modelsSummaryMeta = h('span', {
    className: 'panel-meta text-mono',
    text: t('cons.callsCount', { calls: 0 }),
  });
  const modelsEmptyEl = h('div', {
    className: 'smodel-empty text-muted',
    text: t('steps.modelsEmpty'),
  });

  const thModelEl = h('span', { className: 'smodel-col-model', role: 'columnheader', text: t('stepCol.model.th') });
  const thCallsEl = h('span', { className: 'is-right', role: 'columnheader', text: t('cons.modelsSortCalls') });
  const thTokensEl = h('span', { className: 'is-right', role: 'columnheader', text: t('cons.modelsSortTokens') });
  const thSpeedEl = h('span', { className: 'is-right', role: 'columnheader', text: t('cons.modelsSortSpeed') });
  const thTtftEl = h('span', { className: 'is-right', role: 'columnheader', text: t('stepCol.ttft.th') });
  const thCacheEl = h('span', { className: 'is-right', role: 'columnheader', text: t('stepCol.cache.th') });
  const thCostEl = h('span', { className: 'is-right', role: 'columnheader', text: t('stepCol.cost.th') });

  const modelsListEl = h('div', { className: 'smodel-list', role: 'rowgroup' });
  const modelsTableEl = h('div', { className: 'smodel-table', role: 'table' }, [
    h('div', { className: 'smodel-table-head', role: 'row' }, [
      thModelEl,
      thCallsEl,
      thTokensEl,
      thSpeedEl,
      thTtftEl,
      thCacheEl,
      thCostEl,
    ]),
    modelsListEl,
  ]);
  const modelsTableWrapEl = h('div', { className: 'smodel-table-wrap', hidden: true }, [
    modelsTableEl,
  ]);

  const modelsSummarySection = h('div', { className: 'panel smodel-section' }, [
    h('div', { className: 'panel-header smodel-section-head' }, [
      modelsSectionTitleEl,
      modelsSummaryMeta,
    ]),
    modelsEmptyEl,
    modelsTableWrapEl,
  ]);

  const modelsAnalyticsPane = h('div', { className: 'table-viewport models-analytics-pane' }, [
    modelsSummarySection,
  ]);
  const modelsScroll = CustomScrollbar({
    contentEl: modelsAnalyticsPane,
    className: 'table-scroll-host',
  });
  modelsScroll.el.setAttribute('hidden', '');

  let cachedChronoSrc = null;
  let cachedChronoMerged = false;
  let cachedChronoOut = [];
  let fallbackTtftCache = null;

  function getMemoizedChronoSteps(steps, isMergedMultiAgents) {
    if (cachedChronoSrc === steps && cachedChronoOut.length === steps.length && cachedChronoMerged === isMergedMultiAgents) {
      return cachedChronoOut;
    }
    cachedChronoSrc = steps;
    fallbackTtftCache = null;
    cachedChronoMerged = isMergedMultiAgents;
    cachedChronoOut = toChronologicalSteps(steps, isMergedMultiAgents);
    return cachedChronoOut;
  }

  function getFallbackTtftMap(chronoSteps) {
    if (fallbackTtftCache?.steps === chronoSteps) return fallbackTtftCache.map;
    const map = new Map();
    for (const st of chronoSteps) {
      if (!st.isCompactionStep && !st.isFailedAttemptStep && Number.isFinite(st.ttftSec) && st.ttftSec >= 0) {
        const gk = getStepModelGroupKey(st);
        const prev = map.get(gk) || { sum: 0, count: 0 };
        prev.sum += Number(st.ttftSec);
        prev.count += 1;
        map.set(gk, prev);
      }
    }
    fallbackTtftCache = { steps: chronoSteps, map };
    return map;
  }

  function render({ steps, isMergedMultiAgents, models, activeModelSource, availableModelKeys, hasMultipleModels, modelSelectOptions, modelColorByGroup, showAgentPrefix, displaySettings, locale, skipChartMorph = false, syncLayoutBeforeCharts = false }) {
    const chronoSteps = getMemoizedChronoSteps(steps, isMergedMultiAgents);
    const displayModels = mergeModelsByDisplayName(models, displaySettings, { fallback: '—' });
    const needTtftFallback = models.some((m) => m && m.avgTtftSec == null);
    const stepTtftFallbackMap = needTtftFallback ? getFallbackTtftMap(chronoSteps) : new Map();

    isSummaryVisible = true;
    lastHasMultipleModels = Boolean(hasMultipleModels);
    syncChartModeVisibility();
    const isFitMode = selectedChartMode === 'fit';

    // 1. 会话走势筛选模型归一化
    selectedLineModels = normalizeMultiModelSelection(
      selectedLineModels,
      availableModelKeys
    );

    // 2. 趋势拟合模型锁定随当前会话与代理范围更新
    const defaultActiveModelKey = resolveDefaultActiveModelKey(
      activeModelSource,
      chronoSteps,
      models,
      availableModelKeys
    );
    const sanitizedLocked = fitLockedModelKeys.includes('__all__')
      ? ['__all__']
      : Array.from(new Set(fitLockedModelKeys.filter((k) => availableModelKeys.has(k))));

    if ((!fitPinnedWhileVisible && !fitUserPicked) || sanitizedLocked.length === 0) {
      fitLockedModelKeys = [defaultActiveModelKey];
    } else {
      fitLockedModelKeys = sanitizedLocked;
    }
    if (availableModelKeys.size > 0) fitPinnedWhileVisible = true;

    if (hasMultipleModels) {
      lineModelSelect.setProps({
        modelValue: selectedLineModels,
        options: modelSelectOptions,
        placeholder: t('steps.allModels'),
        multiUnit: t('steps.unitModel'),
      });
    } else {
      lineModelSelect.close();
    }

    const effectiveFitModelKeys =
      availableModelKeys.size === 0
        ? ['__all__']
        : !hasMultipleModels
          ? [Array.from(availableModelKeys)[0]]
          : fitLockedModelKeys.length > 0
            ? fitLockedModelKeys
            : [defaultActiveModelKey];

    if (hasMultipleModels) {
      fitModelSelect.setProps({
        modelValue: effectiveFitModelKeys,
        options: modelSelectOptions,
        placeholder: t('steps.selectModel'),
        multiUnit: t('steps.unitModel'),
      });
    } else {
      fitModelSelect.close();
    }

    // 3. 精简对齐模型汇总表增量对账（先于自动宽度测算，确保自适应悬浮窗能读到真实自然列宽）
    let sumCalls = 0;
    let sumTokens = 0;
    let sumCost = 0;
    let sumUnpriced = 0;
    for (const m of displayModels) {
      sumCalls += Math.max(0, Number(m.calls || 0));
      sumTokens += Math.max(0, Number(m.totalTokens || 0));
      sumUnpriced += Math.max(0, Number(m.unpricedCalls || 0));
      if (Number.isFinite(Number(m.costUsd))) {
        sumCost += Math.max(0, Number(m.costUsd));
      }
    }

    if (displayModels.length === 0) {
      patchText(modelsSummaryMeta, t('cons.callsCount', { calls: 0 }));
    } else {
      const isAllUnpricedSum = sumCalls > 0 && sumUnpriced >= sumCalls && !(sumCost > 0);
      const modelCountPart =
        displayModels.length > 1
          ? t('steps.modelsSummaryPrefix', { count: displayModels.length })
          : '';
      patchText(
        modelsSummaryMeta,
        `${modelCountPart}${t('cons.callsCount', { calls: sumCalls })} · ${formatTokens(sumTokens)} · ${formatUsd(
          isAllUnpricedSum ? null : sumCost,
          {
            precise: sumCost > 0 && sumCost < 0.1,
          }
        )}`
      );
    }
    patchAttr(modelsEmptyEl, 'hidden', displayModels.length > 0);
    patchAttr(modelsTableWrapEl, 'hidden', displayModels.length === 0);

    const activeChartSelection = isFitMode ? effectiveFitModelKeys : selectedLineModels;
    const isActiveChartPooledAll = activeChartSelection.includes('__all__');
    const activeChartKeySet = new Set(isActiveChartPooledAll ? [] : activeChartSelection);

    patchKeyedList(modelsListEl, displayModels, {
      keyFn: (m) => m.displayText || m.label || m.shortName,
      sigFn: (m) => {
        const gk = getStepModelGroupKey(m);
        const fbTtft = stepTtftFallbackMap.get(gk);
        const avgTtft =
          m.avgTtftSec != null
            ? m.avgTtftSec
            : fbTtft && fbTtft.count > 0
              ? +(fbTtft.sum / fbTtft.count).toFixed(1)
              : null;
        const cardGroupKeys =
          Array.isArray(m.sourceLabels) && m.sourceLabels.length > 0
            ? m.sourceLabels.map((lbl) => getStepModelGroupKey({ label: lbl }))
            : [gk];
        const isActiveFocus =
          hasMultipleModels && cardGroupKeys.some((k) => activeChartKeySet.has(k));
        return `${locale}:${selectedChartMode}:${m.displayText}:${m.displayTitle}:${m.calls}:${sumCalls}:${sumTokens}:${displayModels.length}:${m.avgTokPerSec}:${avgTtft}:${m.cacheHitPct}:${m.inputTokens}:${m.cacheReadTokens}:${m.thinkingTokens}:${m.responseTokens}:${m.totalTokens}:${m.costUsd}:${m.unpricedCalls}:${isActiveFocus}:${hasMultipleModels}`;
      },
      createRow: () => {
        const nameEl = h('span', { className: 'smodel-name' });
        const identEl = h('div', { className: 'smodel-ident smodel-col-model', role: 'cell' }, [
          nameEl,
        ]);
        const callsCellEl = h('span', { className: 'is-right smodel-calls text-mono', role: 'cell' });
        const tokCellEl = h('span', { className: 'is-right smodel-tok text-mono', role: 'cell' });
        const speedCellEl = h('span', { className: 'is-right smodel-perf text-mono', role: 'cell' });
        const ttftCellEl = h('span', { className: 'is-right smodel-ttft text-mono', role: 'cell' });
        const cacheCellEl = h('span', { className: 'is-right smodel-cache text-mono', role: 'cell' });
        const costCellEl = h('span', { className: 'is-right smodel-cost text-mono', role: 'cell' });

        const rowEl = h('div', { className: 'smodel-card', role: 'row' }, [
          identEl,
          callsCellEl,
          tokCellEl,
          speedCellEl,
          ttftCellEl,
          cacheCellEl,
          costCellEl,
        ]);

        return {
          el: rowEl,
          refs: {
            nameEl,
            callsCellEl,
            tokCellEl,
            speedCellEl,
            ttftCellEl,
            cacheCellEl,
            costCellEl,
          },
        };
      },
      updateRow: (refs, m, _idx, rowEl) => {
        const gk = getStepModelGroupKey(m);
        const cardGroupKeys =
          Array.isArray(m.sourceLabels) && m.sourceLabels.length > 0
            ? Array.from(
                new Set(m.sourceLabels.map((lbl) => getStepModelGroupKey({ label: lbl })))
              )
            : [gk];
        const dispText = m.displayText || '—';
        const dispTitle = m.displayTitle || dispText;
        patchText(refs.nameEl, dispText);
        patchAttr(refs.nameEl, 'title', dispTitle);

        const calls = Math.max(0, Number(m.calls || 0));

        const inTok = Math.max(0, Number(m.inputTokens || 0));
        const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
        const outTok = Math.max(0, Number(m.outputTokens || 0));
        const thinkTok = Math.max(0, Number(m.thinkingTokens || 0));
        const respTok =
          m.responseTokens != null
            ? Math.max(0, Number(m.responseTokens))
            : Math.max(0, outTok - thinkTok);

        const modelTok = Math.max(0, Number(m.totalTokens || 0));
        const tokSharePct =
          sumTokens > 0 ? (modelTok / sumTokens) * 100 : sumCalls > 0 ? (calls / sumCalls) * 100 : 0;
        const costNum = Number(m.costUsd || 0);
        const isAllUnpriced =
          calls > 0 && Number(m.unpricedCalls || 0) >= calls && !(costNum > 0);

        const fbTtft = stepTtftFallbackMap.get(gk);
        const resolvedAvgTtft =
          m.avgTtftSec != null
            ? Number(m.avgTtftSec)
            : fbTtft && fbTtft.count > 0
              ? fbTtft.sum / fbTtft.count
              : null;
        const promptTok = inTok + cacheTok;
        const resolvedCachePct =
          m.cacheHitPct != null
            ? Number(m.cacheHitPct)
            : promptTok > 0
              ? +((cacheTok / promptTok) * 100).toFixed(1)
              : 0;
        const effCostPer1M =
          !isAllUnpriced && costNum > 0 && modelTok >= 1000
            ? costNum / (modelTok / 1_000_000)
            : null;

        patchText(refs.callsCellEl, String(calls));
        patchText(refs.tokCellEl, formatTokens(modelTok));
        const tokBreakdownTip = [
          hasMultipleModels ? formatPctNumber(tokSharePct, { withSymbol: true }) : '',
          `${t('cons.footInput')}${formatTokensPrecise(inTok)}`,
          `${t('cons.footCache')}${formatTokensPrecise(cacheTok)}`,
          `${t('cons.footThinking')}${formatTokensPrecise(thinkTok)}`,
          `${t('cons.footOutput')}${formatTokensPrecise(respTok)}`,
        ]
          .filter(Boolean)
          .join(' · ');
        patchAttr(refs.tokCellEl, 'title', tokBreakdownTip);

        patchText(refs.speedCellEl, formatSpeedMetric(m.avgTokPerSec, ' tok/s'));
        patchText(refs.ttftCellEl, formatMetric(resolvedAvgTtft, 's'));
        patchText(refs.cacheCellEl, formatPctNumber(resolvedCachePct, { withSymbol: true }));

        patchText(
          refs.costCellEl,
          formatUsd(isAllUnpriced ? null : costNum, { precise: costNum > 0 && costNum < 0.1 })
        );
        patchAttr(
          refs.costCellEl,
          'title',
          effCostPer1M !== null
            ? t('cons.modelUnitCost', {
                cost: formatUsd(effCostPer1M, { precise: effCostPer1M < 0.1 }),
              })
            : null
        );

        const isActiveFocus =
          hasMultipleModels && cardGroupKeys.some((k) => activeChartKeySet.has(k));
        patchClasses(rowEl, {
          'is-fit-active': isActiveFocus,
          'is-interactive': hasMultipleModels,
        });
        const cardTitle = !hasMultipleModels
          ? dispTitle
          : isActiveFocus
            ? t('steps.fitActiveCardTitle', { title: dispTitle })
            : t('steps.fitInactiveCardTitle', { text: dispText });
        patchAttr(rowEl, 'title', cardTitle);
        rowEl.onclick = (e) => {
          if (!hasMultipleModels) return;
          const isModifier = Boolean(e && (e.ctrlKey || e.metaKey || e.shiftKey));
          if (!isFitMode) {
            if (isModifier && !isActiveChartPooledAll) {
              const cardSet = new Set(cardGroupKeys);
              const next = isActiveFocus
                ? selectedLineModels.filter((k) => !cardSet.has(k))
                : Array.from(new Set([...selectedLineModels, ...cardGroupKeys]));
              selectedLineModels = next.length > 0 ? next : ['__all__'];
              onChange();
              return;
            }
            const isAlreadySole =
              !isActiveChartPooledAll &&
              selectedLineModels.length === cardGroupKeys.length &&
              cardGroupKeys.every((k) => activeChartKeySet.has(k));
            selectedLineModels = isAlreadySole ? ['__all__'] : [...cardGroupKeys];
            onChange();
            return;
          }
          if (isModifier && !isActiveChartPooledAll) {
            const cardSet = new Set(cardGroupKeys);
            const next = isActiveFocus
              ? effectiveFitModelKeys.filter((k) => !cardSet.has(k))
              : Array.from(new Set([...effectiveFitModelKeys, ...cardGroupKeys]));
            fitLockedModelKeys = next.length > 0 ? next : [...cardGroupKeys];
            fitUserPicked = true;
            fitPinnedWhileVisible = true;
            onChange();
            return;
          }
          const isAlreadySole =
            !isActiveChartPooledAll &&
            effectiveFitModelKeys.length === cardGroupKeys.length &&
            cardGroupKeys.every((k) => activeChartKeySet.has(k));
          if (!isAlreadySole || !fitUserPicked) {
            fitLockedModelKeys = [...cardGroupKeys];
            fitUserPicked = true;
            fitPinnedWhileVisible = true;
            onChange();
          }
        };
      },
    });

    if (syncLayoutBeforeCharts) {
      onLayoutChange?.({ sync: true });
    }
    const isWidthMorphing = Boolean(findWidthMorphingPopover(modelsScroll.el));

    // 4. 正常态仅更新当前可见图表，悬浮弹窗宽度过渡期同步两张 SVG 的纵横比拉伸标记
    if (!isFitMode || isWidthMorphing) {
      const lineRes = sessionLineChart.update({
        steps: chronoSteps,
        modelGroupKey: selectedLineModels[0] || '__all__',
        modelGroupKeys: selectedLineModels,
        modelColorByGroup,
        metric: selectedLineMetric,
        showAgentPrefix,
        displaySettings,
        _skipMorph: Boolean(skipChartMorph || isWidthMorphing),
      });
      patchText(lineSummaryBadge, lineRes.summaryBadge);
    }
    if (isFitMode || isWidthMorphing) {
      const fitRes = modelFitChart.update({
        steps: chronoSteps,
        modelGroupKey: effectiveFitModelKeys[0] || '__all__',
        modelGroupKeys: effectiveFitModelKeys,
        modelColorByGroup,
        metric: selectedFitMetric,
        showAgentPrefix,
        displaySettings,
        _skipMorph: Boolean(skipChartMorph || isWidthMorphing),
      });
      patchText(fitSummaryBadge, fitRes.summaryBadge);
    }

    if (!isWidthMorphing) {
      modelsScroll.refresh();
      if (!syncLayoutBeforeCharts) {
        onLayoutChange?.();
      }
    }
  }
  function syncConversation(cascadeId) {
    if (cascadeId === fitLockedCascadeId) return false;
    finishModeTransition();
    const hadPrevious = fitLockedCascadeId !== null;
    if (hadPrevious) selectedLineModels = ['__all__'];
    fitLockedCascadeId = cascadeId;
    fitUserPicked = false;
    fitPinnedWhileVisible = false;
    fitLockedModelKeys = [];
    return hadPrevious;
  }
  function refreshLocale() {
    chartModeSwitch.setProps({
      ariaLabel: t('steps.tabModels'),
      modelValue: selectedChartMode,
      options: getChartModeOptions(),
    });
    patchText(modelsSectionTitleEl, t('steps.modelsTitle'));
    patchText(modelsEmptyEl, t('steps.modelsEmpty'));
    patchText(thModelEl, t('stepCol.model.th'));
    patchText(thCallsEl, t('cons.modelsSortCalls'));
    patchText(thTokensEl, t('cons.modelsSortTokens'));
    patchText(thSpeedEl, t('cons.modelsSortSpeed'));
    patchText(thTtftEl, t('stepCol.ttft.th'));
    patchText(thCacheEl, t('stepCol.cache.th'));
    patchText(thCostEl, t('stepCol.cost.th'));
    lineMetricSwitch.setProps({
      modelValue: selectedLineMetric,
      options: getLineMetricSwitchOptions(),
    });
    fitMetricSwitch.setProps({
      modelValue: selectedFitMetric,
      options: getFitMetricSwitchOptions(),
    });
  }
  function releasePin() { fitPinnedWhileVisible = false; }
  function suspendAutomaticPin() { if (!fitUserPicked) releasePin(); }
  function destroy() {
    finishModeTransition();
    chartModeSwitch.destroy();
    sessionLineChart.destroy();
    modelFitChart.destroy();
    lineModelSelect.destroy();
    lineMetricSwitch.destroy();
    fitModelSelect.destroy();
    fitMetricSwitch.destroy();
    modelsScroll.destroy();
  }

  return {
    render,
    setVisible,
    syncConversation,
    refreshLocale,
    releasePin,
    suspendAutomaticPin,
    destroy,
    refs: {
      modelsScroll,
      chartPanel,
      chartModeSwitch,
      modelsListEl,
      modelsTableEl,
      lineModelSelect,
      lineMetricSwitch,
      fitModelSelect,
      fitMetricSwitch,
    },
  };
}
