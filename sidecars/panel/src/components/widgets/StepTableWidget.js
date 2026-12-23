/**
 * @fileoverview Reusable Decoupled Step Table Widget (`StepTableWidget.js`).
 * Powers both `StepsDetailView` ("按步查看") and `SettingsStructureTab` live preview,
 * dynamically rendering 2..12 columns via `stepColumnRegistry.js`, turn rail + prompt
 * preview tooltips, and independent Main/Sub agent badges.
 */

import { normalizeClientFontScale } from '../../core/appearance.js';
import { buildColumnSizerSpec, createStepColumnSizer } from '../../features/steps/stepColumnSizing.js';
import { buildRowTops, calculateStepVirtualWindow, findRowIndexAtOffset, measureStepRowHeight } from '../../features/steps/stepVirtualWindow.js';
import { createStepTableInteractions } from '../../features/steps/stepTableInteractions.js';
import { BRANCH_LANE_STEP_PX, computeStepBranchRailLayout, computeVisibleMaxRailLanes } from '../../features/steps/stepBranchRail.js';
import { createStepRowRenderer } from '../../features/steps/stepRowRenderer.js';
import { defineComponent } from '../../core/component.js';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  startLinearDragReorder,
} from '../../core/drag.js';
import { findWidthMorphingPopover, getVisualTransformScale } from '../../core/geometry.js';
import { h, patchAttr, patchClasses, patchKeyedList, patchText } from '../../core/domPatch.js';



import { getStepSelectionKey } from '../../core/stepInspector.js';
import { findStepInsertion } from '../../domain/telemetrySelectors.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { DEFAULT_STEP_COLUMN_KEYS, STEP_COLUMN_REGISTRY } from '../../registries/stepColumnRegistry.js';

import {
  buildModelDisplaySettingsSig,
  normalizeStepTokenComboFormat as normalizeClientStepTokenComboFormat,
} from '../../../shared/settings-normalization.mjs';


export function formatTurnPromptText(rawPrompt, { hasMedia = false, mediaOnly = false } = {}) {
  const text = String(rawPrompt || '').trim();
  if (mediaOnly || (!text && hasMedia)) return t('steps.turnMediaOnly');
  if (!text) return '';
  return hasMedia ? `${text} ${t('steps.turnMediaSuffix')}` : text;
}

const VIRTUAL_ROW_THRESHOLD = 80;
const FALLBACK_VIEWPORT_H = 560;
const BASE_SINGLE_ROW_H = 28;
const RAIL_WIDTH_IDLE_MS = 500;
const SIZER_ROW_KEY = '__vsizer__';
const SPACER_TOP_KEY = '__vspacer_top__';
const SPACER_BOTTOM_KEY = '__vspacer_bottom__';

export const StepTableWidget = defineComponent({
  name: 'StepTableWidget',
  setup({ props, onCleanup }) {
    const standalone = Boolean(props.standalone);
    const disableVirtualization = Boolean(props.disableVirtualization);
    const sharedInteractions = props.sharedInteractions || null;
    const interactiveBadges = props.interactiveBadges !== false;
    const onSelectAgentScopes =
      typeof props.onSelectAgentScopes === 'function' ? props.onSelectAgentScopes : null;
    const onVirtualHeightChange =
      typeof props.onVirtualHeightChange === 'function' ? props.onVirtualHeightChange : null;
    const onLayoutChange =
      typeof props.onLayoutChange === 'function' ? props.onLayoutChange : null;
    const onSortChange =
      typeof props.onSortChange === 'function' ? props.onSortChange : null;
    const onPreviewColumns =
      typeof props.onPreviewColumns === 'function' ? props.onPreviewColumns : null;
    const onReorderColumns =
      typeof props.onReorderColumns === 'function' ? props.onReorderColumns : null;
    const onClickColumn =
      typeof props.onClickColumn === 'function' && !onSortChange ? props.onClickColumn : null;
    const onDragStart = typeof props.onDragStart === 'function' ? props.onDragStart : null;
    const hasColReorder = Boolean((onPreviewColumns || onReorderColumns) && !onSortChange);
    const hasColClick = Boolean(onClickColumn);

    let currentHeaderColKeys = [...DEFAULT_STEP_COLUMN_KEYS];
    let lastRenderCallArgs = null;
    let pendingRenderCallArgs = null;
    let activeColDrag = null;
    const colSettleAnimator = createDropSettleAnimator('is-col-settling');
    const clickSuppressor = createClickSuppressor();

    const stepsTheadRow = h('tr');
    const stepsThead = h('thead', {}, [stepsTheadRow]);
    const stepsTbody = h('tbody');

    function syncTableHeaderColumns(colKeys, headerCtx = {}) {
      currentHeaderColKeys = Array.isArray(colKeys) ? [...colKeys] : [...DEFAULT_STEP_COLUMN_KEYS];
      const locale = getEffectiveLocale();
      const fmtKey = normalizeClientStepTokenComboFormat(headerCtx?.stepTokenComboFormat);
      const activeSortKey = String(headerCtx?.sortKey || '');
      const activeSortDir = headerCtx?.sortDir === 'asc' || headerCtx?.sortDir === 'desc'
        ? headerCtx.sortDir
        : '';
      const ctx = { stepTokenComboFormat: fmtKey };
      const canReorderCols = hasColReorder && currentHeaderColKeys.length > 1;
      const colEditHint = canReorderCols
        ? hasColClick
          ? t('settings.str.stepColEditHint')
          : t('settings.str.stepColDragHint')
        : hasColClick
          ? t('settings.str.canvasClickSwitchHint')
          : null;
      patchKeyedList(stepsTheadRow, currentHeaderColKeys, {
        keyFn: (colKey) => colKey,
        sigFn: (colKey) => {
          const isSorted = activeSortKey === colKey && Boolean(activeSortDir);
          return `${locale}:${colKey}:${fmtKey}:${STEP_COLUMN_REGISTRY[colKey].thLabel(ctx)}:${onSortChange ? 1 : 0}:${isSorted ? activeSortDir : ''}:${canReorderCols ? 1 : 0}:${hasColClick ? 1 : 0}`;
        },
        createRow: (colKey) => {
          const labelSpan = h('span', {
            className: 'step-th-label',
            text: STEP_COLUMN_REGISTRY[colKey].thLabel(ctx),
          });
          const sortIcon = createSvgIcon('chevron-down', {
            size: 10,
            className: 'step-sort-icon',
          });
          patchAttr(sortIcon, 'hidden', true);
          const innerWrap = h('span', { className: 'step-th-inner' }, [labelSpan, sortIcon]);
          const th = h(
            'th',
            hasColReorder || hasColClick
              ? {
                  onPointerdown: (e) => {
                    if (!hasColReorder) return;
                    const idx = Array.from(stepsTheadRow.children || []).indexOf(th);
                    if (idx >= 0) startColumnDrag(e, idx);
                  },
                  onClick: (e) => {
                    if (!hasColClick) return;
                    if (clickSuppressor.consume()) return;
                    e?.stopPropagation?.();
                    const idx = Array.from(stepsTheadRow.children || []).indexOf(th);
                    if (idx >= 0) {
                      onClickColumn(idx, currentHeaderColKeys[idx], th);
                    }
                  },
                }
              : {},
            [innerWrap]
          );
          return { el: th, refs: { th, labelSpan, sortIcon } };
        },
        updateRow: (refs, colKey) => {
          const labelText = STEP_COLUMN_REGISTRY[colKey].thLabel(ctx);
          patchText(refs.labelSpan, labelText);
          const sortable = Boolean(
            onSortChange && typeof STEP_COLUMN_REGISTRY[colKey]?.sortValue === 'function'
          );
          const isSorted = sortable && activeSortKey === colKey && Boolean(activeSortDir);
          patchAttr(refs.th, 'data-col-key', colKey);
          patchClasses(refs.th, {
            'is-sortable': sortable,
            'is-sorted': isSorted,
            'is-col-reorderable': canReorderCols,
            'is-col-clickable': hasColClick,
          });
          patchAttr(
            refs.th,
            'aria-sort',
            isSorted ? (activeSortDir === 'asc' ? 'ascending' : 'descending') : sortable ? 'none' : null
          );
          patchAttr(
            refs.th,
            'title',
            sortable ? t('steps.sortClickTip', { col: labelText }) : colEditHint
          );
          patchAttr(refs.sortIcon, 'hidden', !isSorted);
          if (isSorted) {
            patchSvgIcon(refs.sortIcon, activeSortDir === 'asc' ? 'chevron-up' : 'chevron-down');
          }
          if (sortable) {
            refs.th.onclick = () => {
              const defaultDir = STEP_COLUMN_REGISTRY[colKey]?.defaultSortDir || 'desc';
              let nextKey = colKey;
              let nextDir = defaultDir;
              if (activeSortKey === colKey) {
                if (activeSortDir === defaultDir) {
                  nextDir = defaultDir === 'desc' ? 'asc' : 'desc';
                } else {
                  nextKey = '';
                  nextDir = '';
                }
              }
              onSortChange(nextKey, nextDir);
            };
          } else if (onSortChange) {
            refs.th.onclick = null;
          }
        },
      });
      patchClasses(stepsTableEl, {
        'is-col-reorderable': canReorderCols,
        'is-col-clickable': hasColClick,
      });
      if (standaloneHostEl) {
        patchClasses(standaloneHostEl, {
          'is-col-reorderable': canReorderCols,
          'is-col-clickable': hasColClick,
        });
      }
    }

    const stepsTableEl = h('table', { className: 'data-table steps-data-table' }, [
      stepsThead,
      stepsTbody,
    ]);
    const stepsTablePane = h('div', { className: 'table-viewport is-step-table' }, [stepsTableEl]);

    const interactions =
      sharedInteractions ||
      createStepTableInteractions({
        getBoundsEl:
          typeof props.getBoundsEl === 'function'
            ? props.getBoundsEl
            : () => standaloneHostEl || stepsTablePane,
      });
    const { turnTipEl, anomalyTipEl, hideTurnTip, hideAnomalyTip, showAnomalyTip, setBoundsElGetter } = interactions;

    const standaloneHostEl = standalone
      ? h('div', { className: 'step-table-preview-host' }, [
          stepsTablePane,
          turnTipEl,
          anomalyTipEl,
        ])
      : null;

    syncTableHeaderColumns(DEFAULT_STEP_COLUMN_KEYS);

    function collectColumnCells(colCount) {
      const ths = Array.from(stepsTheadRow.children || []);
      const rows = Array.from(stepsTbody.children || []).filter(
        (tr) => !tr.classList?.contains?.('step-vspacer') && !tr.classList?.contains?.('step-vsizer')
      );
      const groups = [];
      for (let c = 0; c < colCount; c += 1) {
        const list = [];
        if (ths[c]) list.push(ths[c]);
        for (const tr of rows) {
          if (tr.children?.[c]) list.push(tr.children[c]);
        }
        groups.push(list);
      }
      return groups;
    }

    function resetColDragVisuals(colCells) {
      patchClasses(stepsTableEl, { 'is-dragging-cols': false });
      if (standaloneHostEl) patchClasses(standaloneHostEl, { 'is-dragging-cols': false });
      for (const cells of colCells || collectColumnCells(stepsTheadRow.children?.length || 0)) {
        for (const cell of cells) {
          patchClasses(cell, { 'is-col-dragging': false, 'is-col-drag-sibling': false });
          if (cell?.style) {
            cell.style.transition = '';
            cell.style.transform = '';
          }
        }
      }
    }

    function teardownActiveColDrag({ revert = false, flushPending = true } = {}) {
      if (!activeColDrag) return;
      const { startKeys, getWorkingKeys, colCells, session } = activeColDrag;
      const moved = session.isMoved();
      activeColDrag = null;
      session.cancel(true);
      resetColDragVisuals(colCells);
      if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
        onPreviewColumns?.([...startKeys]);
      }
      if (flushPending && pendingRenderCallArgs) {
        const queued = pendingRenderCallArgs;
        pendingRenderCallArgs = null;
        renderStepTable(...queued);
      }
    }

    function startColumnDrag(e, startIdx) {
      if (!hasColReorder || (e && e.button != null && e.button !== 0)) return;
      if (currentHeaderColKeys.length <= 1 || startIdx < 0 || startIdx >= currentHeaderColKeys.length) {
        return;
      }
      e?.preventDefault?.();
      e?.stopPropagation?.();
      hideTurnTip();
      hideAnomalyTip();
      if (activeColDrag) teardownActiveColDrag({ revert: false, flushPending: true });
      colSettleAnimator.clear();

      const startKeys = [...currentHeaderColKeys];
      const count = startKeys.length;
      const colCells = collectColumnCells(count);
      if (colCells.length !== count || !colCells[startIdx]?.[0]) return;

      const session = startLinearDragReorder(e, {
        axis: 'x',
        items: startKeys,
        startIdx,
        itemEls: colCells.map((g) => g[0]),
        getTargetEls: (orig) => colCells[orig],
        containerEl: stepsTableEl,
        fallbackSize: 64,
        fallbackGap: 0,
        fixedGap: 0,
        threshold: 4,
        rubberBandMax: 14,
        onStart: () => {
          onDragStart?.();
          patchClasses(stepsTableEl, { 'is-dragging-cols': true });
          if (standaloneHostEl) patchClasses(standaloneHostEl, { 'is-dragging-cols': true });
          for (let c = 0; c < count; c += 1) {
            for (const cell of colCells[c]) {
              patchClasses(cell, { 'is-col-dragging': c === startIdx, 'is-col-drag-sibling': c !== startIdx });
            }
          }
        },
        onPreview: (working) => onPreviewColumns?.(working),
        onCancel: () => teardownActiveColDrag({ revert: true, flushPending: true }),
        onFinish: ({ moved, changed, targetIdx, finalItems, residualX }) => {
          const shouldEmitClick = !moved && hasColClick;
          if (moved || shouldEmitClick) {
            clickSuppressor.arm();
          }
          teardownActiveColDrag({ revert: false, flushPending: !changed });
          if (changed) {
            pendingRenderCallArgs = null;
            if (lastRenderCallArgs) {
              const [stepsArg, cidArg, , locArg, optsArg] = lastRenderCallArgs;
              renderStepTable(stepsArg, cidArg, finalItems, locArg, optsArg);
            }
            onReorderColumns?.([...finalItems]);
          } else if (shouldEmitClick) {
            const targetTh = stepsTheadRow.children?.[startIdx] || colCells[startIdx]?.[0];
            if (targetTh) {
              onClickColumn(startIdx, startKeys[startIdx], targetTh);
            }
          }
          if (moved) {
            const nextGroups = collectColumnCells(currentHeaderColKeys.length);
            if (nextGroups[targetIdx]) colSettleAnimator.trigger(nextGroups[targetIdx], residualX, 0);
          }
        },
      });

      activeColDrag = { startKeys, getWorkingKeys: session.getWorkingItems, colCells, session };
    }

    const rowRenderer = createStepRowRenderer({
      interactiveBadges,
      onSelectAgentScopes,
      interactions,
    });
    let lastRenderedRows = null;
    let lastRenderOptions = '';
    let trackedCascadeId = null;
    let lastAbsorbedAllSteps = null;
    const seenStepKeys = new Set();
    const maxSeenStepByAgent = new Map();

    // Virtualization state (activates transparently only when !standalone && rowCount > 80)
    let activeDataset = null;
    let renderedSliceStart = -1;
    let renderedSliceEnd = -1;
    let renderedTopSpacerH = -1;
    let renderedBottomSpacerH = -1;
    let scrollRafId = 0;
    let calibrateRafId = 0;
    let railWidthTimer = 0;
    let lastAppliedRailExtraPx = 0;
    let lastFontScale = 1;
    let calibratedSingleRowH = 0;

    const columnSizer = createStepColumnSizer({
      tableEl: stepsTableEl, theadRow: stepsTheadRow, paneEl: stepsTablePane,
      getDataset: () => activeDataset, getFontScale: () => lastFontScale,
    });
    const {
      lockColumnWidthsIfNeeded,
      unlockColumnWidths,
      setRailExtraWidth,
      applyRailExtraToLockedCols,
      readUiFontScale,
    } = columnSizer;

    function clearScheduledRailWidthSync() {
      if (railWidthTimer) {
        clearTimeout(railWidthTimer);
        railWidthTimer = 0;
      }
    }

    function computeTargetBranchRailExtra() {
      const ds = activeDataset;
      if (!ds?.isVirtualized || !ds.branchRailLayout || !ds.rowTops || ds.tableSteps.length === 0) {
        return 0;
      }
      const n = ds.tableSteps.length;
      const scrollTop = Math.max(0, Number(stepsTablePane.scrollTop || 0));
      const rawClientH = Number(stepsTablePane.clientHeight || 0);
      const viewportH = rawClientH > 0 ? rawClientH : FALLBACK_VIEWPORT_H;
      const rawTheadH = Number(
        stepsThead.offsetHeight || stepsThead.getBoundingClientRect?.()?.height || 0
      );
      const theadH = rawTheadH > 0 ? rawTheadH : getEstRowHeights().single;
      const viewTop = scrollTop;
      const viewBottom = scrollTop + Math.max(0, viewportH - theadH);
      const firstVis = findRowIndexAtOffset(ds.rowTops, n, viewTop);
      const lastVis = findRowIndexAtOffset(ds.rowTops, n, Math.max(viewTop, viewBottom - 1));
      const visMaxLanes = computeVisibleMaxRailLanes(ds.branchRailLayout, firstVis, lastVis);
      return (visMaxLanes - 1) * BRANCH_LANE_STEP_PX;
    }

    function syncVisibleBranchRailWidth({ notifyLayout = false } = {}) {
      clearScheduledRailWidthSync();
      const targetExtra = computeTargetBranchRailExtra();
      lastAppliedRailExtraPx = targetExtra;
      const deferApply = Boolean(notifyLayout && onLayoutChange);
      const changed = setRailExtraWidth(targetExtra, { deferApply });
      if (changed && deferApply) {
        onLayoutChange({ sync: true });
        applyRailExtraToLockedCols();
      }
    }

    function scheduleScrollBranchRailWidthSync() {
      const targetExtra = computeTargetBranchRailExtra();
      if (Math.abs(targetExtra - lastAppliedRailExtraPx) < 0.01) {
        clearScheduledRailWidthSync();
        return;
      }
      if (railWidthTimer) {
        clearTimeout(railWidthTimer);
        railWidthTimer = 0;
      }
      railWidthTimer = setTimeout(() => {
        railWidthTimer = 0;
        if (!activeDataset?.isVirtualized) return;
        syncVisibleBranchRailWidth({ notifyLayout: true });
      }, RAIL_WIDTH_IDLE_MS);
    }

    function getEstRowHeights() {
      const single =
        calibratedSingleRowH > 0
          ? calibratedSingleRowH
          : Math.round(BASE_SINGLE_ROW_H * lastFontScale);
      return { single };
    }

    function syncFontScaleIfChanged(fallbackScaleKey = '') {
      const nextScale = readUiFontScale(fallbackScaleKey);
      if (Math.abs(nextScale - lastFontScale) < 0.005) return false;
      lastFontScale = nextScale;
      calibratedSingleRowH = 0;
      unlockColumnWidths();
      if (activeDataset?.isVirtualized) {
        const rebuilt = buildRowTops(activeDataset.tableSteps.length, getEstRowHeights().single);
        activeDataset.rowTops = rebuilt.rowTops;
        activeDataset.totalBodyH = rebuilt.totalBodyH;
      }
      return true;
    }

    function getStepRowIdentity(st, fallbackCascadeId) {
      const agentKey = String(
        st?.agentCascadeId || st?.agentId || st?.cascadeId || fallbackCascadeId || 'conv'
      );
      const stepNum = Number(st?.stepIndex);
      const rowKey = getStepSelectionKey(st, fallbackCascadeId);
      return { agentKey, stepNum, rowKey };
    }

    function absorbStepsIntoBaseline(stepList, fallbackCascadeId, added = null) {
      if (!Array.isArray(stepList)) return;
      const end = added ? added.offset + added.count : stepList.length;
      for (let i = added?.offset || 0; i < end; i++) {
        const st = stepList[i];
        if (!st || typeof st !== 'object') continue;
        const { agentKey, stepNum, rowKey } = getStepRowIdentity(st, fallbackCascadeId);
        seenStepKeys.add(rowKey);
        if (Number.isFinite(stepNum)) {
          const prevMax = maxSeenStepByAgent.get(agentKey);
          if (prevMax === undefined || stepNum > prevMax) {
            maxSeenStepByAgent.set(agentKey, stepNum);
          }
        }
      }
    }

    function absorbConversationSteps(steps, cascadeId) {
      absorbStepsIntoBaseline(steps, cascadeId, findStepInsertion(steps, lastAbsorbedAllSteps));
      lastAbsorbedAllSteps = steps;
    }

    function calibrateRowHeights() {
      calibrateRafId = 0;
      if (!activeDataset?.isVirtualized) return;
      if (Number(stepsTablePane.clientHeight || 0) <= 0) return;
      lockColumnWidthsIfNeeded();
      const needSingle = calibratedSingleRowH <= 0;
      if (!needSingle) return;

      const { scaleY } = getVisualTransformScale(stepsTableEl);
      const measuredSingle = measureStepRowHeight(stepsTbody.children || [], scaleY);

      let changed = false;
      if (measuredSingle > 0) {
        const prev = getEstRowHeights().single;
        calibratedSingleRowH = measuredSingle;
        if (Math.abs(measuredSingle - prev) >= 0.25) changed = true;
      }

      if (changed && activeDataset) {
        const prevTops = activeDataset.rowTops;
        const anchorIdx = renderedSliceStart > 0 ? renderedSliceStart : 0;
        const prevAnchorTop = prevTops ? prevTops[anchorIdx] : 0;
        const rebuilt = buildRowTops(activeDataset.tableSteps.length, getEstRowHeights().single);
        activeDataset.rowTops = rebuilt.rowTops;
        activeDataset.totalBodyH = rebuilt.totalBodyH;
        const curScrollTop = Number(stepsTablePane.scrollTop || 0);
        if (anchorIdx > 0 && curScrollTop > 0) {
          const delta = rebuilt.rowTops[anchorIdx] - prevAnchorTop;
          if (Math.abs(delta) >= 0.5) {
            stepsTablePane.scrollTop = Math.max(0, curScrollTop + delta);
          }
        }
        renderCurrentWindow({ force: true, enteringRowKeys: null });
        onVirtualHeightChange?.();
      }
    }

    function scheduleCalibrateRowHeights() {
      if (!activeDataset?.isVirtualized) return;
      const needSingle = calibratedSingleRowH <= 0;
      const needColLock = columnSizer.needsLock();
      if (!needSingle && !needColLock) return;
      if (calibrateRafId) return;
      if (typeof requestAnimationFrame === 'function') {
        let ranSync = false;
        const id = requestAnimationFrame(() => {
          ranSync = true;
          calibrateRowHeights();
        });
        if (!ranSync) {
          calibrateRafId = id;
        }
      } else {
        calibrateRowHeights();
      }
    }

    function renderCurrentWindow({ force = false, enteringRowKeys = null, syncRailWidth = true } = {}) {
      const ds = activeDataset;
      if (!ds) return;
      const {
        tableSteps,
        cascadeId,
        colKeys,
        wantedSet,
        colOrderSig,
        locale,
        cellCtx,
        railActive,
        branchRailLayout,
        branchLaneCount,
        showAgentBadge,
        showStepTurnRail,
        useRootTurn,
        isVirtualized,
        rowTops,
        totalBodyH,
        sizerSpec,
        effectiveScopes,
        formattedPrompts,
      } = ds;

      const n = tableSteps.length;
      let startIdx = 0;
      let endIdx = n;
      let topSpacerH = 0;
      let bottomSpacerH = 0;

      if (isVirtualized) {
        if (syncRailWidth) syncVisibleBranchRailWidth();
        const scrollTop = Math.max(0, Number(stepsTablePane.scrollTop || 0));
        const rawClientH = Number(stepsTablePane.clientHeight || 0);
        const viewportH = rawClientH > 0 ? rawClientH : FALLBACK_VIEWPORT_H;
        const rawTheadH = Number(
          stepsThead.offsetHeight || stepsThead.getBoundingClientRect?.()?.height || 0
        );
        const theadH = rawTheadH > 0 ? rawTheadH : getEstRowHeights().single;
        const nextWindow = calculateStepVirtualWindow({
          rowTops, totalBodyH, scrollTop, viewportH, theadH, force,
          previous: { sliceStart: renderedSliceStart, sliceEnd: renderedSliceEnd, topSpacerH: renderedTopSpacerH, bottomSpacerH: renderedBottomSpacerH },
        });
        if (!nextWindow) return;
        ({ startIdx, endIdx, topSpacerH, bottomSpacerH } = nextWindow);
      }

      const getStepTurnIdx = (st) =>
        useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
      const getStepIsStart = (st) =>
        Boolean(useRootTurn ? (st?.isRootTurnStart ?? st?.isTurnStart) : st?.isTurnStart);
      const getStepIsLatest = (st) =>
        Boolean(useRootTurn ? (st?.isRootLatestTurn ?? st?.isLatestTurn) : st?.isLatestTurn);
      const getStepPrompt = (st) =>
        (useRootTurn
          ? (st?.rootTurnPromptClean ?? st?.rootTurnPrompt ?? st?.turnPromptClean ?? st?.turnPrompt)
          : (st?.turnPromptClean ?? st?.turnPrompt)) || '';
      const getStepHasMedia = (st) =>
        Boolean(useRootTurn ? (st?.rootTurnHasMedia ?? st?.turnHasMedia) : st?.turnHasMedia);
      const getStepMediaOnly = (st) =>
        Boolean(useRootTurn ? (st?.rootTurnMediaOnly ?? st?.turnMediaOnly) : st?.turnMediaOnly);

      function getTurnKeyAt(idx) {
        if (!showStepTurnRail || idx < 0 || idx >= n) return '';
        const st = tableSteps[idx];
        const tIdx = getStepTurnIdx(st);
        if (!Number.isInteger(tIdx) || tIdx <= 0) return '';
        const revPrefix = st?.isReverted ? 'rev:' : '';
        return useRootTurn ? `${revPrefix}root:${tIdx}` : `${revPrefix}${st?.agentId || 'main'}:${tIdx}`;
      }

      function formattedPromptValue(raw, hasMedia, mediaOnly) {
        const cacheKey = `${mediaOnly ? 2 : hasMedia ? 1 : 0}:${raw}`;
        if (!formattedPrompts.has(cacheKey)) {
          formattedPrompts.set(cacheKey, formatTurnPromptText(raw, { hasMedia, mediaOnly }));
        }
        return formattedPrompts.get(cacheKey);
      }

      function formattedTurnPrompt(st) {
        return formattedPromptValue(getStepPrompt(st), getStepHasMedia(st), getStepMediaOnly(st));
      }

      function formattedOwnPrompt(st) {
        const raw = (st?.turnPromptClean ?? st?.turnPrompt) || '';
        return formattedPromptValue(raw, Boolean(st?.turnHasMedia), Boolean(st?.turnMediaOnly));
      }

      const windowItems = [];
      if (isVirtualized && sizerSpec) {
        windowItems.push({
          isSizer: true,
          isSpacer: false,
          rowKey: SIZER_ROW_KEY,
          sizerSpec,
        });
      }
      if (isVirtualized && topSpacerH > 0) {
        windowItems.push({
          isSizer: false,
          isSpacer: true,
          rowKey: SPACER_TOP_KEY,
          height: topSpacerH,
          colSpan: colKeys.length,
        });
      }

      for (let idx = startIdx; idx < endIdx; idx++) {
        const st = tableSteps[idx];
        const tKey = getTurnKeyAt(idx);
        const hasTurn = Boolean(tKey);
        const hasUp = hasTurn && getTurnKeyAt(idx - 1) === tKey;
        const hasDown = hasTurn && getTurnKeyAt(idx + 1) === tKey;
        const branchMeta = branchRailLayout?.rows?.[idx] || null;
        const turnIdx = getStepTurnIdx(st) || 0;
        windowItems.push({
          isSizer: false,
          isSpacer: false,
          st,
          logicalIdx: idx,
          isStripeEven: (idx & 1) === 1,
          rowKey: getStepSelectionKey(st, cascadeId),
          hasTurn,
          hasUp,
          hasDown,
          isStart: Boolean(hasTurn && (getStepIsStart(st) || !hasDown)),
          isLatest: hasTurn && getStepIsLatest(st),
          turnIdx,
          prompt: hasTurn || branchMeta ? formattedTurnPrompt(st) : '',
          ownPrompt: branchMeta ? formattedOwnPrompt(st) : '',
          branchMeta,
          branchLaneCount: branchMeta?.rowLaneSpan || branchLaneCount || 0,
          branchRailWidthPx: branchMeta?.rowRailWidthPx || branchRailLayout?.railWidthPx || 0,
        });
      }

      if (isVirtualized && bottomSpacerH > 0) {
        windowItems.push({
          isSizer: false,
          isSpacer: true,
          rowKey: SPACER_BOTTOM_KEY,
          height: bottomSpacerH,
          colSpan: colKeys.length,
        });
      }

      rowRenderer.patchRows(stepsTbody, windowItems, { ...ds, enteringRowKeys });

      renderedSliceStart = startIdx;
      renderedSliceEnd = endIdx;
      renderedTopSpacerH = topSpacerH;
      renderedBottomSpacerH = bottomSpacerH;

      if (isVirtualized) {
        scheduleCalibrateRowHeights();
      }
    }

    function refreshViewport() {
      if (!activeDataset?.isVirtualized) return;
      const scaleChanged = syncFontScaleIfChanged();
      const paneW = columnSizer.getPaneContentWidth();
      const needRelock = columnSizer.needsLock();
      if (needRelock && paneW <= 0) {
        unlockColumnWidths();
      }
      renderCurrentWindow({
        force: scaleChanged,
        enteringRowKeys: null,
        syncRailWidth: !railWidthTimer && !findWidthMorphingPopover(stepsTablePane),
      });
      if (needRelock && paneW > 0) {
        lockColumnWidthsIfNeeded();
      }
      scheduleCalibrateRowHeights();
    }

    function onPaneScroll() {
      hideTurnTip();
      hideAnomalyTip();
      if (!activeDataset?.isVirtualized) return;
      scheduleScrollBranchRailWidthSync();
      if (typeof requestAnimationFrame === 'function') {
        if (scrollRafId) return;
        scrollRafId = requestAnimationFrame(() => {
          scrollRafId = 0;
          renderCurrentWindow({ force: false, enteringRowKeys: null, syncRailWidth: false });
        });
      } else {
        renderCurrentWindow({ force: false, enteringRowKeys: null, syncRailWidth: false });
      }
    }

    function onTbodyLeave() {
      hideTurnTip();
      hideAnomalyTip();
    }

    stepsTablePane.addEventListener('scroll', onPaneScroll, { passive: true });
    stepsTbody.addEventListener('mouseleave', onTbodyLeave);

    let paneResizeObs = null;
    if (typeof ResizeObserver === 'function') {
      paneResizeObs = new ResizeObserver(() => {
        if (!activeDataset?.isVirtualized || findWidthMorphingPopover(stepsTablePane)) return;
        refreshViewport();
      });
      paneResizeObs.observe(stepsTablePane);
    }

    function renderStepTable(
      tableSteps,
      cascadeId,
      colKeys,
      locale,
      {
        effectiveScopes = ['all'],
        hasSubagents = false,
        isMergedMultiAgents = false,
        showStepTurnRail = false,
        showStepAgentBadge = true,
        showStepSpeedColor = false,
        showStepSafetyReview = false,
        stepTokenComboFormat = undefined,
        displaySettings = {},
        allConversationSteps = null,
        allowNewRowFade = false,
        disableNewRowFadeTracking = false,
        fontScale = '',
        sortKey = '',
        sortDir = '',
        currencyOpts = null,
      } = {}
    ) {
      const skipFadeTracking = Boolean(standalone || disableNewRowFadeTracking);
      const callArgs = [
        tableSteps,
        cascadeId,
        colKeys,
        locale,
        {
          effectiveScopes,
          hasSubagents,
          isMergedMultiAgents,
          showStepTurnRail,
          showStepAgentBadge,
          showStepSpeedColor,
          showStepSafetyReview,
          stepTokenComboFormat,
          displaySettings,
          allConversationSteps: skipFadeTracking ? null : allConversationSteps,
          allowNewRowFade,
          disableNewRowFadeTracking,
          fontScale,
          sortKey,
          sortDir,
          currencyOpts,
        },
      ];
      if (activeColDrag) {
        pendingRenderCallArgs = callArgs;
        return;
      }
      lastRenderCallArgs = callArgs;
      const normCascadeId = String(cascadeId || '');
      const added = normCascadeId && trackedCascadeId === normCascadeId && (skipFadeTracking || seenStepKeys.size)
        ? findStepInsertion(tableSteps, lastRenderedRows) : null;
      let enteringRowKeys = null;
      if (skipFadeTracking) {
        if (seenStepKeys.size > 0) seenStepKeys.clear();
        if (maxSeenStepByAgent.size > 0) maxSeenStepByAgent.clear();
        lastAbsorbedAllSteps = null;
        trackedCascadeId = normCascadeId || null;
      } else if (!normCascadeId || trackedCascadeId === null || normCascadeId !== trackedCascadeId) {
        trackedCascadeId = normCascadeId || null;
        lastAbsorbedAllSteps = null;
        seenStepKeys.clear();
        maxSeenStepByAgent.clear();
        if (allConversationSteps && allConversationSteps !== tableSteps) {
          absorbConversationSteps(allConversationSteps, normCascadeId);
        }
        absorbStepsIntoBaseline(tableSteps, normCascadeId);
      } else if (!allowNewRowFade || standalone) {
        if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
          absorbConversationSteps(allConversationSteps, normCascadeId);
        }
        if (tableSteps !== lastRenderedRows) {
          absorbStepsIntoBaseline(tableSteps, normCascadeId, added);
        }
      } else if (tableSteps !== lastRenderedRows) {
        let pendingMaxByAgent = null;
        const end = added ? added.offset + added.count : tableSteps.length;
        for (let i = added?.offset || 0; i < end; i++) {
          const st = tableSteps[i];
          if (!st || typeof st !== 'object') continue;
          const { agentKey, stepNum, rowKey } = getStepRowIdentity(st, normCascadeId);
          if (!seenStepKeys.has(rowKey)) {
            seenStepKeys.add(rowKey);
            const prevMax = maxSeenStepByAgent.get(agentKey);
            if (
              !st.isReverted &&
              (prevMax === undefined || !Number.isFinite(stepNum) || stepNum > prevMax)
            ) {
              enteringRowKeys ??= new Set();
              enteringRowKeys.add(rowKey);
            }
            if (Number.isFinite(stepNum)) {
              const curPending = pendingMaxByAgent?.get(agentKey);
              if (curPending === undefined || stepNum > curPending) {
                pendingMaxByAgent ??= new Map();
                pendingMaxByAgent.set(agentKey, stepNum);
              }
            }
          }
        }
        if (pendingMaxByAgent) {
          for (const [agentKey, maxStep] of pendingMaxByAgent) {
            const prevMax = maxSeenStepByAgent.get(agentKey);
            if (prevMax === undefined || maxStep > prevMax) {
              maxSeenStepByAgent.set(agentKey, maxStep);
            }
          }
        }
        if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
          absorbConversationSteps(allConversationSteps, normCascadeId);
        }
      } else if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
        absorbConversationSteps(allConversationSteps, normCascadeId);
      }

      const colOrderSig = colKeys.join(',');
      const normTokenFmt = normalizeClientStepTokenComboFormat(stepTokenComboFormat);
      const normSortKey = String(sortKey || '');
      const normSortDir = sortDir === 'asc' || sortDir === 'desc' ? sortDir : '';
      const isCustomSorted = Boolean(normSortKey && normSortDir);
      const effectiveTurnRail = Boolean(showStepTurnRail && !isCustomSorted);
      const normFontScale = fontScale ? normalizeClientFontScale(fontScale) : '';
      const currencySig = currencyOpts
        ? `${currencyOpts.displayCurrency || ''}|${currencyOpts.fxStatus?.source || ''}|${currencyOpts.fxStatus?.date || ''}|${Number(currencyOpts.fxStatus?.fetchedAtMs || 0)}`
        : '';
      const renderOptions = JSON.stringify([
        cascadeId, locale, getEffectiveTokenUnitSig(locale), colOrderSig, effectiveScopes, hasSubagents, isMergedMultiAgents,
        effectiveTurnRail, showStepAgentBadge, showStepSpeedColor, showStepSafetyReview, normTokenFmt,
        buildModelDisplaySettingsSig(displaySettings),
        displaySettings.stepColumnConfigs || null, displaySettings.metricStageRules || null,
        normFontScale, normSortKey, normSortDir, currencySig,
      ]);
      if (
        lastRenderOptions === renderOptions &&
        lastRenderedRows &&
        (lastRenderedRows === tableSteps ||
          (lastRenderedRows.length === tableSteps.length &&
            tableSteps.every((step, i) => step === lastRenderedRows[i])))
      ) {
        if (activeDataset?.isVirtualized) {
          refreshViewport();
        }
        return;
      }

      syncFontScaleIfChanged(normFontScale);
      const wantedSet = new Set(colKeys);
      syncTableHeaderColumns(colKeys, {
        stepTokenComboFormat: normTokenFmt,
        sortKey: normSortKey,
        sortDir: normSortDir,
      });

      const showAgentBadge = Boolean(hasSubagents && showStepAgentBadge);
      const cellCtx = {
        hasSubagents,
        showAgentBadge,
        showStepSpeedColor,
        showStepSafetyReview: showStepSafetyReview === true,
        stepTokenComboFormat: normTokenFmt,
        effectiveScopes,
        scopeSigKey: effectiveScopes.join(','),
        displaySettings,
        currencyOpts,
        currencySig,
        onSelectAgentScopes,
      };

      const useRootTurn = Boolean(hasSubagents && isMergedMultiAgents);
      const reuseCachedRail = Boolean(
        effectiveTurnRail &&
        activeDataset?.showStepTurnRail &&
        activeDataset.useRootTurn === useRootTurn &&
        activeDataset.tableSteps === tableSteps
      );
      const branchRailLayout = reuseCachedRail
        ? activeDataset.branchRailLayout || null
        : effectiveTurnRail && useRootTurn
          ? computeStepBranchRailLayout(tableSteps, { isBranchMode: true, useRootTurn })
          : null;
      const branchLaneCount = branchRailLayout ? branchRailLayout.laneCount : 0;
      let railActive = reuseCachedRail ? Boolean(activeDataset.railActive) : Boolean(branchRailLayout);
      if (effectiveTurnRail && !reuseCachedRail && !railActive) {
        for (let i = 0; i < tableSteps.length; i++) {
          const st = tableSteps[i];
          const tIdx = useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
          if (Number.isInteger(tIdx) && tIdx > 0) {
            railActive = true;
            break;
          }
        }
      }
      if (!railActive) {
        hideTurnTip();
      }

      const isVirtualized = !standalone && !disableVirtualization && tableSteps.length > VIRTUAL_ROW_THRESHOLD;
      patchClasses(stepsTableEl, {
        'has-turn-rail': railActive,
        'has-branch-rail': Boolean(branchRailLayout),
        'is-virtualized': isVirtualized,
      });

      let rowTops = null;
      let totalBodyH = 0;
      let sizerSpec = null;
      if (isVirtualized) {
        const single = getEstRowHeights().single;
        const built = activeDataset?.rowTops?.length === tableSteps.length + 1 &&
          activeDataset.rowTops[1] === single ? activeDataset : buildRowTops(tableSteps.length, single);
        rowTops = built.rowTops;
        totalBodyH = built.totalBodyH;
        sizerSpec = buildColumnSizerSpec(tableSteps, colKeys, wantedSet, cellCtx, lastRenderedRows, added);
      }

      activeDataset = {
        tableSteps,
        cascadeId,
        colKeys,
        wantedSet,
        colOrderSig,
        locale,
        cellCtx,
        railActive,
        branchRailLayout,
        branchLaneCount,
        showAgentBadge,
        showStepTurnRail: effectiveTurnRail,
        useRootTurn,
        isVirtualized,
        rowTops,
        totalBodyH,
        sizerSpec,
        effectiveScopes,
        sortKey: normSortKey,
        sortDir: normSortDir,
        formattedPrompts: new Map(),
      };
      if (!isVirtualized || columnSizer.needsLock()) {
        unlockColumnWidths();
      }
      renderedSliceStart = -1;
      renderedSliceEnd = -1;
      renderedTopSpacerH = -1;
      renderedBottomSpacerH = -1;

      renderCurrentWindow({ force: true, enteringRowKeys });
      lastRenderOptions = renderOptions;
      lastRenderedRows = tableSteps;
    }

    onCleanup(() => {
      teardownActiveColDrag({ revert: false, flushPending: false });
      colSettleAnimator.clear();
      clickSuppressor.clear();
      stepsTablePane.removeEventListener('scroll', onPaneScroll);
      stepsTbody.removeEventListener('mouseleave', onTbodyLeave);
      clearScheduledRailWidthSync();
      if (scrollRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafId);
        scrollRafId = 0;
      }
      if (calibrateRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(calibrateRafId);
        calibrateRafId = 0;
      }
      paneResizeObs?.disconnect();
      paneResizeObs = null;
      rowRenderer.destroy();
      if (!sharedInteractions) interactions.destroy();
    });

    return {
      el: standaloneHostEl || stepsTablePane,
      refs: {
        stepsTablePane,
        stepsTableEl,
        stepsTheadRow,
        stepsTbody,
        turnTipEl,
        anomalyTipEl,
        interactions,
        syncTableHeaderColumns,
        renderStepTable,
        refreshViewport,
        hideTurnTip,
        showAnomalyTip,
        hideAnomalyTip,
        setBoundsElGetter,
      },
    };
  },
});
