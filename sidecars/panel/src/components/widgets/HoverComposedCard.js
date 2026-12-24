/**
 * @fileoverview Unified Composable Hover Card (`HoverComposedCard.js`).
 * Renders a contiguous group of atomic hover blocks (`card_header`, `hero`,
 * `stat_row`, `ratio_bar`, `kv_list`, `meta_line`) inside ONE sleek `.panel`
 * card. Supports in-place DOM patching on every telemetry tick and direct
 * pure-canvas editing (click any sub-piece, inline `+`, drag-reorder cells/rows,
 * and non-overlapping flex `⋮` block menu) when `previewEditable` is enabled.
 */

import { defineComponent } from '../../core/component.js';
import {
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  startLinearDragReorder,
} from '../../core/drag.js';
import { mergeModelsByDisplayName } from '../../domain/modelPresentation.js';
import { resolveHoverAtom, resolveHoverConsumptionSlice } from '../../registries/hoverAtomRegistry.js';
import { formatTokensPrecise } from '../../core/formatters.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, SVG_NS } from '../../icons/SvgIcon.js';
import {
  buildSparklineGeometry,
  extractOverviewMetricSeries,
} from '../../registries/metricRegistry.js';
import { ContextSegmentMeter } from './ContextSegmentMeter.js';
import {
  HOVER_CONSUMPTION_RANGES,
  MAX_HOVER_KV_ITEMS,
  MAX_HOVER_STAT_ROW_ITEMS,
  isHoverPanelBlockType,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
} from '../../../shared/settings-normalization.mjs';

let hoverCompSparkGradSeq = 0;

function hoverCompCreateSparklineSvg(gradId) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'hover-speed-spark-svg');
  svg.setAttribute('viewBox', '0 0 120 36');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '1');
  const stopTop = document.createElementNS(SVG_NS, 'stop');
  stopTop.setAttribute('offset', '0%');
  stopTop.setAttribute('stop-color', 'currentColor');
  stopTop.setAttribute('stop-opacity', '0.24');
  const stopBot = document.createElementNS(SVG_NS, 'stop');
  stopBot.setAttribute('offset', '100%');
  stopBot.setAttribute('stop-color', 'currentColor');
  stopBot.setAttribute('stop-opacity', '0');
  grad.appendChild(stopTop);
  grad.appendChild(stopBot);
  defs.appendChild(grad);

  const areaPath = document.createElementNS(SVG_NS, 'path');
  areaPath.setAttribute('class', 'hover-speed-spark-area');
  areaPath.setAttribute('fill', `url(#${gradId})`);

  const polyline = document.createElementNS(SVG_NS, 'polyline');
  polyline.setAttribute('class', 'hover-speed-spark-line');
  polyline.setAttribute('fill', 'none');
  polyline.setAttribute('stroke', 'currentColor');
  polyline.setAttribute('stroke-width', '1.7');
  polyline.setAttribute('stroke-linecap', 'round');
  polyline.setAttribute('stroke-linejoin', 'round');

  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('class', 'hover-speed-spark-dot');
  dot.setAttribute('r', '2.5');
  dot.setAttribute('fill', 'currentColor');

  svg.appendChild(defs);
  svg.appendChild(areaPath);
  svg.appendChild(polyline);
  svg.appendChild(dot);

  return { svg, areaPath, polyline, dot };
}

function hoverCompHasAncestorClass(target, boundaryEl, classes) {
  let cur = target;
  while (cur && cur !== boundaryEl) {
    for (let i = 0; i < classes.length; i += 1) {
      if (cur.classList?.contains?.(classes[i])) return true;
    }
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

function hoverCompShouldSpaceSection(prevBlk, blk) {
  if (!prevBlk || !blk) return false;
  if (prevBlk.type === 'card_header') return false;
  if (prevBlk.type === 'hero' && blk.type === 'ratio_bar' && blk.source !== 'top_models') {
    return false;
  }
  if (prevBlk.type === 'ratio_bar' && prevBlk.source !== 'top_models' && blk.type === 'stat_row') {
    return false;
  }
  if ((prevBlk.type === 'hero' || prevBlk.type === 'stat_row') && blk.type === 'stat_row') {
    return false;
  }
  return true;
}

function hoverCompBindSubClick(el, enabled, onActivate, shouldSuppressClick) {
  if (!enabled || !el || typeof onActivate !== 'function') return;
  patchClasses(el, { 'is-canvas-sub-editable': true });
  patchAttr(el, 'tabindex', '0');
  patchAttr(el, 'role', 'button');
  el.addEventListener?.('click', (e) => {
    if (shouldSuppressClick?.()) {
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    onActivate(el, e);
  });
  el.addEventListener?.('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      onActivate(el, e);
    }
  });
}

function hoverCompCreateHeaderBlock(
  blockId,
  { previewEditable, onEditBlockPart, shouldSuppressClick, editMotion }
) {
  const iconSlotEl = h('span', { className: 'hover-comp-header-icon' });
  const titleTextEl = h('span', { className: 'hover-comp-header-text' });
  const titleWrapEl = h('span', { className: 'panel-title hover-comp-title' }, [
    iconSlotEl,
    titleTextEl,
  ]);
  const badgeEl = h('span', { className: 'hover-card-badge text-mono', hidden: true });
  const bodyEl = h('div', { className: 'panel-header hover-card-header hover-comp-header' }, [
    titleWrapEl,
    badgeEl,
  ]);

  let currentIcon = '';
  let initialized = false;
  let prevTitleSig = '';
  let prevBadgeMetric = '';

  if (previewEditable && onEditBlockPart) {
    hoverCompBindSubClick(
      titleWrapEl,
      true,
      () => onEditBlockPart(blockId, 'header_title', titleWrapEl),
      shouldSuppressClick
    );
    hoverCompBindSubClick(
      badgeEl,
      true,
      () => onEditBlockPart(blockId, 'header_badge', badgeEl),
      shouldSuppressClick
    );
  }

  return {
    bodyEl,
    update(block, atomCtx, { animateEdits = false } = {}) {
      const iconName = String(block.icon || 'bolt');
      if (iconName !== currentIcon) {
        currentIcon = iconName;
        iconSlotEl.innerHTML = '';
        if (iconName && iconName !== 'none') {
          iconSlotEl.appendChild(createSvgIcon(iconName, { size: 13 }));
          patchAttr(iconSlotEl, 'hidden', false);
        } else {
          patchAttr(iconSlotEl, 'hidden', true);
        }
      }
      const rawTitleKey = String(block.titleKey || '');
      const safeTitleKey =
        rawTitleKey && rawTitleKey !== 'hoverBlock.card_header' ? rawTitleKey : '';
      const titleText = block.title
        ? block.title
        : safeTitleKey
          ? t(safeTitleKey)
          : t('hoverCard.defaultTitle');
      patchText(titleTextEl, titleText);

      const nextTitleSig = `${iconName}|${titleText}`;
      const nextBadgeMetric = String(block.badgeMetric || '');
      if (block.badgeMetric) {
        const atom = resolveHoverAtom(block.badgeMetric, atomCtx);
        patchText(badgeEl, atom.text);
        patchAttr(badgeEl, 'title', atom.title || atom.label);
        const tone = atom.stage?.toneClass || '';
        patchAttr(
          badgeEl,
          'class',
          tone
            ? `hover-card-badge text-mono ${tone}${previewEditable ? ' is-canvas-sub-editable' : ''}`
            : `hover-card-badge text-mono${previewEditable ? ' is-canvas-sub-editable' : ''}`
        );
        applyStageColorVars(badgeEl, atom.stage);
        patchAttr(badgeEl, 'hidden', false);
      } else {
        patchAttr(badgeEl, 'hidden', true);
      }

      if (initialized && animateEdits && editMotion) {
        if (prevTitleSig !== nextTitleSig) {
          editMotion.pulseClass(titleWrapEl, 'is-hover-edited', 210);
        }
        if (!prevBadgeMetric && nextBadgeMetric) {
          editMotion.pulseClass(badgeEl, 'is-hover-item-entering', 175);
        } else if (prevBadgeMetric !== nextBadgeMetric && nextBadgeMetric) {
          editMotion.pulseClass(badgeEl, 'is-hover-edited', 210);
        }
      }
      prevTitleSig = nextTitleSig;
      prevBadgeMetric = nextBadgeMetric;
      initialized = true;
    },
    destroy() {},
  };
}

function hoverCompCreateHeroBlock(
  blockId,
  { previewEditable, onEditBlockPart, shouldSuppressClick, editMotion }
) {
  const numEl = h('span', { className: 'hover-speed-hero-num text-mono', text: '—' });
  const unitEl = h('span', { className: 'hover-speed-hero-unit text-muted', text: '' });
  const readoutEl = h('div', { className: 'hover-speed-hero-readout' }, [numEl, unitEl]);

  hoverCompSparkGradSeq += 1;
  const spark = hoverCompCreateSparklineSvg(`hover-comp-spark-${hoverCompSparkGradSeq}`);
  const sparkWrapEl = h('div', { className: 'hover-speed-spark-wrap', hidden: true }, [spark.svg]);
  const accBadgeEl = h('span', { className: 'hover-token-cache-badge text-mono', hidden: true });
  const addAccLabelEl = h('span', { text: t('hoverBlock.accSparkline') });
  let lastCanSpark = false;
  let initialized = false;
  let prevMetric = '';
  let prevAccMode = '';
  let prevBadgeMetric = '';
  const addAccBtn =
    previewEditable && onEditBlockPart
      ? h(
          'button',
          {
            type: 'button',
            className: 'hover-hero-add-acc-btn',
            hidden: true,
            onPointerdown: (e) => e?.stopPropagation?.(),
            onClick: (e) => {
              if (shouldSuppressClick?.()) {
                e.stopPropagation();
                return;
              }
              e.stopPropagation();
              onEditBlockPart(
                blockId,
                lastCanSpark ? 'hero_add_sparkline' : 'hero_accessory',
                addAccBtn
              );
            },
          },
          [createSvgIcon('plus', { size: 11 }), addAccLabelEl]
        )
      : null;
  const bodyEl = h(
    'div',
    { className: 'hover-comp-hero' },
    addAccBtn ? [readoutEl, sparkWrapEl, accBadgeEl, addAccBtn] : [readoutEl, sparkWrapEl, accBadgeEl]
  );

  let lastSparkSig = '';

  if (previewEditable && onEditBlockPart) {
    hoverCompBindSubClick(
      readoutEl,
      true,
      () => onEditBlockPart(blockId, 'hero_metric', readoutEl),
      shouldSuppressClick
    );
    hoverCompBindSubClick(
      sparkWrapEl,
      true,
      () => onEditBlockPart(blockId, 'hero_accessory', sparkWrapEl),
      shouldSuppressClick
    );
    hoverCompBindSubClick(
      accBadgeEl,
      true,
      () => onEditBlockPart(blockId, 'hero_accessory', accBadgeEl),
      shouldSuppressClick
    );
  }

  return {
    bodyEl,
    update(block, atomCtx, { animateEdits = false } = {}) {
      const nextMetric = String(block.metric || 'tps');
      const atom = resolveHoverAtom(nextMetric, atomCtx);
      patchText(numEl, atom.heroMain);
      patchText(unitEl, atom.heroUnit);
      patchAttr(unitEl, 'hidden', !atom.heroUnit);
      patchAttr(readoutEl, 'title', atom.title || atom.label);
      const toneClass = atom.stage?.toneClass || '';
      patchAttr(
        numEl,
        'class',
        toneClass ? `hover-speed-hero-num text-mono ${toneClass}` : 'hover-speed-hero-num text-mono'
      );
      applyStageColorVars(numEl, atom.stage);

      const acc = block.accessory || 'none';
      const canSpark = Boolean(atom.sparklineKey);
      lastCanSpark = canSpark;
      const showSpark = acc === 'sparkline' && canSpark;
      const showBadge = acc === 'badge';
      patchAttr(sparkWrapEl, 'hidden', !showSpark);
      patchAttr(accBadgeEl, 'hidden', !showBadge);
      if (addAccBtn) {
        const showAddAcc = !showSpark && !showBadge;
        patchAttr(addAccBtn, 'hidden', !showAddAcc);
        if (showAddAcc) {
          patchText(
            addAccLabelEl,
            canSpark ? t('hoverBlock.accSparkline') : t('hoverBlock.accBadge')
          );
          patchAttr(addAccBtn, 'title', t('hoverBlock.heroAccessoryLabel'));
        }
      }

      if (showSpark) {
        const seriesKey = atom.sparklineKey;
        const limitTokens = Number(atomCtx.ctx?.compactionLimitTokens || atomCtx.ctx?.limitTokens || 256000);
        const series = extractOverviewMetricSeries(seriesKey, atomCtx.steps, {
          maxPoints: 18,
          limitTokens,
        });
        const sparkSig = `${series.join(',')}|${toneClass}|${atom.stage?.customColor || ''}`;
        if (sparkSig !== lastSparkSig) {
          lastSparkSig = sparkSig;
          const geom = buildSparklineGeometry(series, {
            width: 120,
            height: 36,
            padTop: 4,
            padBottom: 3,
            padX: 3,
          });
          if (geom && geom.linePoints) {
            patchAttr(spark.polyline, 'points', geom.linePoints);
            patchAttr(spark.areaPath, 'd', geom.areaPath || '');
            patchAttr(spark.dot, 'cx', String(geom.lastX));
            patchAttr(spark.dot, 'cy', String(geom.lastY));
            patchAttr(spark.svg, 'hidden', false);
          } else {
            patchAttr(spark.svg, 'hidden', true);
          }
          patchAttr(
            sparkWrapEl,
            'class',
            `hover-speed-spark-wrap${toneClass ? ` ${toneClass}` : ''}${previewEditable ? ' is-canvas-sub-editable' : ''}`
          );
          applyStageColorVars(sparkWrapEl, atom.stage);
        }
      }

      if (showBadge) {
        const badgeAtom = resolveHoverAtom(block.badgeMetric || 'cache_hit', atomCtx);
        patchText(accBadgeEl, badgeAtom.text);
        patchAttr(accBadgeEl, 'title', badgeAtom.title || badgeAtom.label);
        const bTone = badgeAtom.stage?.toneClass || '';
        patchAttr(
          accBadgeEl,
          'class',
          `hover-token-cache-badge text-mono${bTone ? ` ${bTone}` : ''}${previewEditable ? ' is-canvas-sub-editable' : ''}`
        );
        applyStageColorVars(accBadgeEl, badgeAtom.stage);
      }

      const nextAccMode = showSpark ? 'spark' : showBadge ? 'badge' : 'none';
      const nextBadgeMetric = String(block.badgeMetric || 'cache_hit');
      if (initialized && animateEdits && editMotion) {
        if (prevMetric !== nextMetric) {
          editMotion.pulseClass(readoutEl, 'is-hover-edited', 210);
        }
        if (prevAccMode !== nextAccMode) {
          if (nextAccMode === 'spark') {
            editMotion.pulseClass(sparkWrapEl, 'is-hover-item-entering', 175);
          } else if (nextAccMode === 'badge') {
            editMotion.pulseClass(accBadgeEl, 'is-hover-item-entering', 175);
          }
        } else if (nextAccMode === 'badge' && prevBadgeMetric !== nextBadgeMetric) {
          editMotion.pulseClass(accBadgeEl, 'is-hover-edited', 210);
        }
      }
      prevMetric = nextMetric;
      prevAccMode = nextAccMode;
      prevBadgeMetric = nextBadgeMetric;
      initialized = true;
    },
    destroy() {},
  };
}

function hoverCompCreateStatRowBlock(
  blockId,
  { previewEditable, onEditBlockPart, onReorderBlockItems, onRequestRowDrag, editMotion }
) {
  const cellsEl = h('div', { className: 'hover-stat-cells' });
  const addCellBtn = previewEditable
    ? h(
        'button',
        {
          type: 'button',
          className: 'hover-stat-add-btn',
          title: t('hoverBlock.addStatCell'),
          'aria-label': t('hoverBlock.addStatCell'),
          onPointerdown: (e) => e?.stopPropagation?.(),
          onClick: (e) => {
            e.stopPropagation();
            onEditBlockPart?.(blockId, 'stat_add', addCellBtn);
          },
        },
        [createSvgIcon('plus', { size: 13 })]
      )
    : null;
  const gridEl = h(
    'div',
    { className: 'hover-stat-grid' },
    addCellBtn ? [cellsEl, addCellBtn] : [cellsEl]
  );
  const overflowBtn = previewEditable
    ? h('button', {
        type: 'button',
        className: 'hover-stat-overflow-pill text-mono',
        hidden: true,
        onPointerdown: (e) => e?.stopPropagation?.(),
        onClick: (e) => {
          e.stopPropagation();
          if (currentOverflowItems.length > 0) {
            onEditBlockPart?.(blockId, 'stat_overflow', overflowBtn, {
              overflowItems: [...currentOverflowItems],
            });
          }
        },
      })
    : null;
  const bodyEl = h(
    'div',
    { className: 'hover-stat-row' },
    overflowBtn ? [gridEl, overflowBtn] : [gridEl]
  );

  const settleAnimator = createDropSettleAnimator('is-stat-settling', ' scale(1.02)');
  const clickSuppressor = createClickSuppressor();
  let currentItems = [];
  let currentVisibleItems = [];
  let currentOverflowItems = [];
  let activeDrag = null;
  let initialized = false;
  let prevVisibleItems = [];
  let prevDividerTop = false;
  let skipNextMotionOnce = false;
  const cellElsByKey = new Map();

  function resetDragVisuals() {
    patchClasses(gridEl, { 'is-dragging-stat': false });
    for (const el of cellElsByKey.values()) {
      patchClasses(el, { 'is-stat-dragging': false, 'is-stat-sibling': false });
      if (el?.style) {
        el.style.transition = '';
        el.style.transform = '';
      }
    }
  }

  function startCellDrag(e, atomKey) {
    if (!previewEditable || !onReorderBlockItems || currentVisibleItems.length <= 1) return;
    if (e && e.button != null && e.button !== 0) return;
    const startIdx = currentVisibleItems.indexOf(atomKey);
    if (startIdx < 0) return;
    const itemEls = currentVisibleItems.map((k) => cellElsByKey.get(k) || null);
    if (itemEls.some((el) => !el)) return;
    e?.stopPropagation?.();
    e?.preventDefault?.();
    settleAnimator.clear();

    const startItems = [...currentVisibleItems];
    const overflowTail = [...currentOverflowItems];
    activeDrag = startLinearDragReorder(e, {
      axis: 'x',
      items: startItems,
      startIdx,
      itemEls,
      containerEl: gridEl,
      fallbackSize: 72,
      fallbackGap: 8,
      threshold: 4,
      dragScale: ' scale(1.02)',
      shouldEscape: onRequestRowDrag
        ? ({ rawMain, rawCross }) =>
            Math.abs(rawCross) >= 14 && Math.abs(rawCross) > Math.abs(rawMain) * 1.25
        : null,
      onEscape: onRequestRowDrag
        ? ({ clientX, clientY }) => {
            onRequestRowDrag(e, { immediate: true, clientX, clientY });
          }
        : null,
      onStart: () => {
        patchClasses(gridEl, { 'is-dragging-stat': true });
        for (let i = 0; i < itemEls.length; i += 1) {
          patchClasses(itemEls[i], {
            'is-stat-dragging': i === startIdx,
            'is-stat-sibling': i !== startIdx,
          });
        }
      },
      onCancel: () => {
        activeDrag = null;
        resetDragVisuals();
      },
      onFinish: ({ moved, changed, finalItems, residualX, residualY }) => {
        activeDrag = null;
        resetDragVisuals();
        if (moved) clickSuppressor.arm();
        if (changed) {
          const merged = [...finalItems, ...overflowTail];
          currentVisibleItems = [...finalItems];
          currentItems = merged;
          skipNextMotionOnce = true;
          onReorderBlockItems(blockId, merged);
          const landedEl = cellElsByKey.get(atomKey);
          if (landedEl) settleAnimator.trigger(landedEl, residualX, residualY);
        } else if (!moved && onEditBlockPart) {
          clickSuppressor.arm();
          const idx = currentItems.indexOf(atomKey);
          const el = cellElsByKey.get(atomKey);
          if (idx >= 0 && el) {
            onEditBlockPart(blockId, 'stat_item', el, { itemIndex: idx, atomKey });
          }
        }
      },
    });
  }

  function createCell(row) {
    const dotEl = h('span', { className: 'hover-token-dot', hidden: true });
    const labelEl = h('span', { className: 'hover-stat-label text-muted' });
    const headEl = h('span', { className: 'hover-stat-head' }, [dotEl, labelEl]);
    const valEl = h('span', { className: 'hover-stat-val text-mono' });
    const cellEl = h(
      'div',
      {
        className: `hover-stat-cell${previewEditable ? ' is-canvas-sub-editable' : ''}`,
        'data-atom-key': row.key,
      },
      [headEl, valEl]
    );
    const state = { key: row.key };
    cellElsByKey.set(row.key, cellEl);

    if (previewEditable) {
      patchAttr(cellEl, 'tabindex', '0');
      patchAttr(cellEl, 'role', 'button');
      cellEl.addEventListener?.('pointerdown', (e) => {
        if (currentVisibleItems.length > 1 && onReorderBlockItems) {
          startCellDrag(e, state.key);
        } else if (onRequestRowDrag) {
          e?.stopPropagation?.();
          onRequestRowDrag(e);
        } else {
          e?.stopPropagation?.();
        }
      });
      cellEl.addEventListener?.('click', (e) => {
        if (clickSuppressor.consume()) return;
        e.stopPropagation();
        const idx = currentItems.indexOf(state.key);
        if (idx >= 0) {
          onEditBlockPart?.(blockId, 'stat_item', cellEl, {
            itemIndex: idx,
            atomKey: state.key,
          });
        }
      });
      cellEl.addEventListener?.('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          const idx = currentItems.indexOf(state.key);
          if (idx >= 0) {
            onEditBlockPart?.(blockId, 'stat_item', cellEl, {
              itemIndex: idx,
              atomKey: state.key,
            });
          }
        }
      });
    }

    return { el: cellEl, refs: { dotEl, labelEl, valEl, cellEl, state } };
  }

  function updateCell(refs, row) {
    refs.state.key = row.key;
    cellElsByKey.set(row.key, refs.cellEl);
    patchAttr(refs.cellEl, 'data-atom-key', row.key);
    patchText(refs.labelEl, row.atom.label);
    patchText(refs.valEl, row.atom.text);
    patchAttr(refs.cellEl, 'title', row.atom.title || row.atom.label);
    if (row.atom.dotClass) {
      patchAttr(refs.dotEl, 'class', `hover-token-dot ${row.atom.dotClass}`);
      patchAttr(refs.dotEl, 'hidden', false);
    } else {
      patchAttr(refs.dotEl, 'hidden', true);
    }
    const tone = row.atom.stage?.toneClass || '';
    patchAttr(
      refs.valEl,
      'class',
      tone ? `hover-stat-val text-mono ${tone}` : 'hover-stat-val text-mono'
    );
    applyStageColorVars(refs.valEl, row.atom.stage);
  }

  return {
    bodyEl,
    update(block, atomCtx, { maxStatCols = MAX_HOVER_STAT_ROW_ITEMS, animateEdits = false } = {}) {
      if (activeDrag) return;
      const items = Array.isArray(block.items) && block.items.length > 0 ? block.items : ['avg_tps'];
      currentItems = [...items];
      const colCap = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, Number(maxStatCols) || MAX_HOVER_STAT_ROW_ITEMS)
      );
      const visibleItems = items.slice(0, colCap);
      const overflowItems = items.slice(colCap);
      currentVisibleItems = [...visibleItems];
      currentOverflowItems = [...overflowItems];
      const showAddSlot = Boolean(addCellBtn && items.length < colCap);
      const gridCols = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, visibleItems.length + (showAddSlot ? 1 : 0))
      );
      const nextDividerTop = block.dividerTop === true;
      const shouldMotion = Boolean(initialized && animateEdits && editMotion && !skipNextMotionOnce);
      skipNextMotionOnce = false;
      const itemsChanged = shouldMotion && !areSlotListsEqual(prevVisibleItems, visibleItems);
      let beforeCellRects = null;
      let addedKeys = [];
      let shiftedKeys = [];
      const prevLen = prevVisibleItems.length;
      if (itemsChanged) {
        const prevIndexMap = new Map(prevVisibleItems.map((k, idx) => [k, idx]));
        addedKeys = visibleItems.filter((k) => !prevIndexMap.has(k));
        // Only FLIP surviving items that actually shifted index on remove or pure reorder;
        // never disturb untouched siblings (a1, a2) when adding or replacing a cell.
        const shouldFlipShifted = addedKeys.length === 0;
        if (shouldFlipShifted) {
          shiftedKeys = visibleItems.filter((k, idx) => {
            const oldIdx = prevIndexMap.get(k);
            return oldIdx !== undefined && oldIdx !== idx;
          });
          if (shiftedKeys.length > 0) {
            const shiftedEntries = shiftedKeys
              .map((k) => ({ key: k, el: cellElsByKey.get(k) }))
              .filter((e) => Boolean(e.el));
            beforeCellRects = editMotion.captureRects(shiftedEntries);
          }
        }
      }

      patchClasses(bodyEl, { 'has-divider-top': nextDividerTop });
      patchAttr(gridEl, 'data-cols', String(gridCols));
      if (overflowBtn) {
        const hasOverflow = overflowItems.length > 0;
        patchAttr(overflowBtn, 'hidden', !hasOverflow);
        if (hasOverflow) {
          patchText(overflowBtn, `+${overflowItems.length}`);
          const hiddenLabels = overflowItems.map((k) => resolveHoverAtom(k, atomCtx).label).join(' / ');
          patchAttr(overflowBtn, 'title', hiddenLabels);
        }
      }
      if (addCellBtn) {
        patchAttr(addCellBtn, 'hidden', !showAddSlot);
        patchAttr(addCellBtn, 'title', t('hoverBlock.addStatCell'));
      }
      const rows = visibleItems.map((key) => ({
        key,
        atom: resolveHoverAtom(key, atomCtx),
      }));
      const activeKeySet = new Set(visibleItems);
      for (const k of [...cellElsByKey.keys()]) {
        if (!activeKeySet.has(k)) cellElsByKey.delete(k);
      }
      patchKeyedList(cellsEl, rows, {
        keyFn: (r) => r.key,
        sigFn: (r) =>
          `${r.key}|${r.atom.label}|${r.atom.text}|${r.atom.dotClass}|${r.atom.stage?.toneClass || ''}|${r.atom.stage?.customColor || ''}`,
        createRow: createCell,
        updateRow: updateCell,
      });

      if (itemsChanged) {
        if (beforeCellRects && beforeCellRects.size > 0 && shiftedKeys.length > 0) {
          const shiftedEntries = shiftedKeys
            .filter((k) => beforeCellRects.has(k))
            .map((k) => ({ key: k, el: cellElsByKey.get(k) }))
            .filter((e) => Boolean(e.el));
          editMotion.playFlip(beforeCellRects, shiftedEntries, {
            durationMs: 180,
            flipClass: 'is-hover-item-flipping',
            lockY: true,
          });
        }
        const isAdd = visibleItems.length > prevLen;
        for (const ak of addedKeys) {
          const el = cellElsByKey.get(ak);
          if (el) {
            editMotion.pulseClass(
              el,
              isAdd ? 'is-hover-item-entering' : 'is-hover-edited',
              isAdd ? 175 : 210
            );
          }
        }
      } else if (shouldMotion && prevDividerTop !== nextDividerTop) {
        editMotion.pulseClass(bodyEl, 'is-hover-edited', 210);
      }
      prevVisibleItems = [...visibleItems];
      prevDividerTop = nextDividerTop;
      initialized = true;
    },
    destroy() {
      activeDrag?.cancel?.(true);
      activeDrag = null;
      settleAnimator.clear();
      clickSuppressor.clear();
      cellElsByKey.clear();
    },
  };
}

function hoverCompCreateRatioBarBlock(
  blockId,
  { previewEditable, onEditBlockPart, shouldSuppressClick, editMotion }
) {
  const segCachedEl = h('div', { className: 'progress-seg seg-cached' });
  const segInputEl = h('div', { className: 'progress-seg seg-input' });
  const segOutputEl = h('div', { className: 'progress-seg seg-output' });
  const tokenTrackEl = h('div', { className: 'progress-track hover-token-bar', hidden: true }, [
    segCachedEl,
    segInputEl,
    segOutputEl,
  ]);

  let ctxMeter = null;
  const ctxWrapEl = h('div', { className: 'hover-comp-ctx-bar', hidden: true });

  const modelsListEl = h('div', { className: 'hover-cons-models', hidden: true });
  const emptyHintEl = h('div', { className: 'hover-cons-empty text-muted', hidden: true });

  const bodyEl = h('div', { className: 'hover-comp-ratio-bar' }, [
    tokenTrackEl,
    ctxWrapEl,
    modelsListEl,
    emptyHintEl,
  ]);

  if (previewEditable && onEditBlockPart) {
    hoverCompBindSubClick(
      bodyEl,
      true,
      () => onEditBlockPart(blockId, 'ratio_source', bodyEl),
      shouldSuppressClick
    );
  }

  const modelRowElsByKey = new Map();

  function createModelRow(item) {
    const nameEl = h('span', { className: 'hover-cons-model-name' });
    const valEl = h('span', { className: 'hover-cons-model-val text-mono text-muted' });
    const barFillEl = h('div', { className: 'hover-cons-model-fill' });
    const rowEl = h('div', { className: 'hover-cons-model-row' }, [
      h('div', { className: 'hover-cons-model-top' }, [nameEl, valEl]),
      h('div', { className: 'hover-cons-model-track' }, [barFillEl]),
    ]);
    if (item?.key) modelRowElsByKey.set(item.key, rowEl);
    return { el: rowEl, refs: { nameEl, valEl, barFillEl, rowEl } };
  }

  function updateModelRow(refs, item) {
    if (item?.key) modelRowElsByKey.set(item.key, refs.rowEl);
    patchText(refs.nameEl, item.label);
    patchAttr(refs.nameEl, 'title', item.label);
    patchText(refs.valEl, item.valText);
    patchStyleVar(refs.barFillEl, '--bar-w', `${item.pct.toFixed(1)}%`);
  }

  let initialized = false;
  let prevSource = '';
  let prevRange = '';
  let prevModelKeys = new Set();

  return {
    bodyEl,
    update(block, atomCtx, { animateEdits = false } = {}) {
      const source = block.source || 'token_session';
      const range = HOVER_CONSUMPTION_RANGES.includes(block.range) ? block.range : 'today';
      const isTokenBar = source === 'token_session' || source === 'token_step';
      const isCtxBar = source === 'context';
      const isTopModels = source === 'top_models';
      const prevWasTokenBar = prevSource === 'token_session' || prevSource === 'token_step';
      const prevWasCtxBar = prevSource === 'context';
      const sourceChanged = Boolean(initialized && animateEdits && editMotion && prevSource !== source);
      const rangeChanged = Boolean(
        initialized && animateEdits && editMotion && !sourceChanged && isTopModels && prevRange !== range
      );
      prevSource = source;
      prevRange = range;
      initialized = true;

      patchAttr(tokenTrackEl, 'hidden', !isTokenBar);
      patchAttr(ctxWrapEl, 'hidden', !isCtxBar);
      if (!isTopModels) {
        patchAttr(modelsListEl, 'hidden', true);
        patchAttr(emptyHintEl, 'hidden', true);
        prevModelKeys.clear();
      }

      if (isTokenBar) {
        const useStep = source === 'token_step';
        const srcObj = useStep ? atomCtx.latestStep : atomCtx.active;
        let cacheTok = Math.max(0, Number(srcObj?.cacheReadTokens || 0));
        let inputTok = Math.max(0, Number(srcObj?.inputTokens || 0));
        let outputTok = Math.max(0, Number(srcObj?.outputTokens || 0));
        let sum = cacheTok + inputTok + outputTok;
        if (useStep && sum <= 0 && atomCtx.active) {
          const promptTok = Math.max(0, Number(atomCtx.active.latestPromptTokens || 0));
          const hitPct = Math.max(0, Math.min(100, Number(atomCtx.active.latestCacheHitPct || 0)));
          cacheTok = Math.round((promptTok * hitPct) / 100);
          inputTok = Math.max(0, promptTok - cacheTok);
          outputTok = Math.max(0, Number(atomCtx.active.latestOutputTokens || 0));
          sum = cacheTok + inputTok + outputTok;
        }
        if (sum > 0) {
          patchStyleVar(segCachedEl, '--seg-w', `${((cacheTok / sum) * 100).toFixed(2)}%`);
          patchStyleVar(segInputEl, '--seg-w', `${((inputTok / sum) * 100).toFixed(2)}%`);
          patchStyleVar(segOutputEl, '--seg-w', `${((outputTok / sum) * 100).toFixed(2)}%`);
        } else {
          patchStyleVar(segCachedEl, '--seg-w', '0%');
          patchStyleVar(segInputEl, '--seg-w', '0%');
          patchStyleVar(segOutputEl, '--seg-w', '0%');
        }
        if (sourceChanged) {
          if (prevWasTokenBar) {
            // Pure incremental morph: CSS .progress-seg width transition handles token_session <-> token_step.
          } else if (prevWasCtxBar) {
            editMotion.pulseClass(tokenTrackEl, 'is-hover-ratio-swapping', 165);
          } else {
            editMotion.pulseClass(tokenTrackEl, 'is-hover-ratio-entering', 210);
          }
        }
        return;
      }

      if (isCtxBar) {
        if (!ctxMeter) {
          ctxMeter = ContextSegmentMeter({
            context: atomCtx.ctx || {},
            channelColors: atomCtx.settings?.contextChannelColors || {},
          });
          ctxWrapEl.appendChild(ctxMeter.el);
        } else {
          ctxMeter.setProps({
            context: atomCtx.ctx || {},
            channelColors: atomCtx.settings?.contextChannelColors || {},
          });
        }
        if (sourceChanged) {
          if (prevWasTokenBar) {
            editMotion.pulseClass(ctxWrapEl, 'is-hover-ratio-swapping', 165);
          } else {
            editMotion.pulseClass(ctxWrapEl, 'is-hover-ratio-entering', 210);
          }
        }
        return;
      }

      if (isTopModels) {
        const slice = resolveHoverConsumptionSlice(atomCtx.data, range);
        const isLoading = Boolean(atomCtx.data?.hoverConsumptionLoading?.[range]) && !slice.ready;
        const settings = atomCtx.settings || {};
        const displaySettings = {
          modelDisplayMode: normalizeModelDisplayMode(
            settings.modelDisplayMode,
            settings.showUpstreamModel
          ),
          showUpstreamModel: Boolean(settings.showUpstreamModel),
          modelHideVendorPrefix: normalizeModelHideVendorPrefix(
            settings.modelHideVendorPrefix,
            settings.modelDisplayMode
          ),
          modelPlaceholderCodeMode: normalizeModelPlaceholderCodeMode(
            settings.modelPlaceholderCodeMode
          ),
          modelHideEffortSuffix: normalizeModelHideEffortSuffix(settings.modelHideEffortSuffix),
        };
        const merged = mergeModelsByDisplayName(slice.modelBreakdown || [], displaySettings, {
          preferLabelInShort: true,
        })
          .filter((m) => Number(m.totalTokens || 0) > 0 || Number(m.calls || 0) > 0)
          .sort(
            (a, b) =>
              Number(b.totalTokens || 0) - Number(a.totalTokens || 0) ||
              Number(b.calls || 0) - Number(a.calls || 0)
          )
          .slice(0, 3);

        const maxTok = merged.reduce((mx, m) => Math.max(mx, Number(m.totalTokens || 0)), 0);
        const tokenUnitOpts =
          settings?.tokenUnitMode !== undefined ? { tokenUnitMode: settings.tokenUnitMode } : undefined;
        const rows = merged.map((m) => {
          const tok = Number(m.totalTokens || 0);
          const pct = maxTok > 0 ? Math.max(4, Math.min(100, (tok / maxTok) * 100)) : 0;
          const label = String(
            m.displayText ||
              m.coreDisplayText ||
              m.displayName ||
              m.label ||
              m.modelLabel ||
              m.modelShort ||
              m.modelKey ||
              '—'
          );
          return { key: label, label, valText: formatTokensPrecise(tok, tokenUnitOpts), pct };
        });

        const nextKeySet = new Set(rows.map((r) => r.key));
        for (const k of [...modelRowElsByKey.keys()]) {
          if (!nextKeySet.has(k)) modelRowElsByKey.delete(k);
        }
        patchAttr(modelsListEl, 'hidden', rows.length === 0);
        patchAttr(emptyHintEl, 'hidden', rows.length > 0);
        if (rows.length === 0) {
          patchText(emptyHintEl, t(isLoading ? 'hoverCard.consLoading' : 'hoverCard.consEmpty'));
        }
        patchKeyedList(modelsListEl, rows, {
          keyFn: (r) => r.key,
          sigFn: (r) => `${r.key}|${r.valText}|${r.pct.toFixed(1)}`,
          createRow: createModelRow,
          updateRow: updateModelRow,
        });
        if (sourceChanged) {
          const targetEl = rows.length > 0 ? modelsListEl : emptyHintEl;
          editMotion.pulseClass(targetEl, 'is-hover-ratio-entering', 280);
        } else if (rangeChanged) {
          if (rows.length === 0) {
            editMotion.pulseClass(emptyHintEl, 'is-hover-ratio-entering', 175);
          } else {
            // Incremental range update: existing rows smoothly morph --bar-w & text in place;
            // only newly appearing model keys get a local item enter reveal.
            for (const r of rows) {
              if (!prevModelKeys.has(r.key)) {
                const rowEl = modelRowElsByKey.get(r.key);
                if (rowEl) editMotion.pulseClass(rowEl, 'is-hover-item-entering', 175);
              }
            }
          }
        }
        prevModelKeys = nextKeySet;
      }
    },
    destroy() {
      ctxMeter?.destroy?.();
      ctxMeter = null;
      modelRowElsByKey.clear();
      prevModelKeys.clear();
    },
  };
}

function hoverCompCreateKvListBlock(
  blockId,
  { previewEditable, onEditBlockPart, onReorderBlockItems, onRequestRowDrag, editMotion }
) {
  const rowsEl = h('div', { className: 'hover-kv-rows' });
  const addTextEl = h('span', { text: t('hoverCard.kvAddRow') });
  const addBtn = previewEditable
    ? h(
        'button',
        {
          type: 'button',
          className: 'hover-kv-add-btn',
          onPointerdown: (e) => e?.stopPropagation?.(),
          onClick: (e) => {
            e.stopPropagation();
            onEditBlockPart?.(blockId, 'kv_add', addBtn);
          },
        },
        [createSvgIcon('plus', { size: 11 }), addTextEl]
      )
    : null;
  const bodyEl = h('div', { className: 'hover-comp-kv' }, addBtn ? [rowsEl, addBtn] : [rowsEl]);

  const settleAnimator = createDropSettleAnimator('is-kv-settling', ' scale(1.012)');
  const clickSuppressor = createClickSuppressor();
  let currentItems = [];
  let activeDrag = null;
  let initialized = false;
  let prevItems = [];
  let prevShowResetTime = true;
  let skipNextMotionOnce = false;
  const rowElsByKey = new Map();

  function resetDragVisuals() {
    patchClasses(rowsEl, { 'is-dragging-kv': false });
    for (const el of rowElsByKey.values()) {
      patchClasses(el, { 'is-kv-dragging': false, 'is-kv-drag-sibling': false });
      if (el?.style) {
        el.style.transition = '';
        el.style.transform = '';
      }
    }
  }

  function startRowDrag(e, itemKey) {
    if (!previewEditable || !onReorderBlockItems || currentItems.length <= 1) return;
    if (e && e.button != null && e.button !== 0) return;
    const startIdx = currentItems.indexOf(itemKey);
    if (startIdx < 0) return;
    const itemEls = currentItems.map((k) => rowElsByKey.get(k) || null);
    if (itemEls.some((el) => !el)) return;
    e?.stopPropagation?.();
    e?.preventDefault?.();
    settleAnimator.clear();

    const startItems = [...currentItems];
    activeDrag = startLinearDragReorder(e, {
      axis: 'y',
      items: startItems,
      startIdx,
      itemEls,
      containerEl: rowsEl,
      fallbackSize: 26,
      fallbackGap: 2,
      threshold: 4,
      dragScale: ' scale(1.012)',
      shouldEscape: onRequestRowDrag
        ? ({ clientY }) => {
            const cr = rowsEl?.getBoundingClientRect?.();
            return Boolean(
              cr &&
                Number.isFinite(cr.height) &&
                cr.height > 0 &&
                (clientY < cr.top - 22 || clientY > cr.bottom + 22)
            );
          }
        : null,
      onEscape: onRequestRowDrag
        ? ({ clientX, clientY }) => {
            onRequestRowDrag(e, { immediate: true, clientX, clientY });
          }
        : null,
      onStart: () => {
        patchClasses(rowsEl, { 'is-dragging-kv': true });
        for (let i = 0; i < itemEls.length; i += 1) {
          patchClasses(itemEls[i], {
            'is-kv-dragging': i === startIdx,
            'is-kv-drag-sibling': i !== startIdx,
          });
        }
      },
      onCancel: () => {
        activeDrag = null;
        resetDragVisuals();
      },
      onFinish: ({ moved, changed, finalItems, residualX, residualY }) => {
        activeDrag = null;
        resetDragVisuals();
        if (moved) clickSuppressor.arm();
        if (changed) {
          currentItems = [...finalItems];
          skipNextMotionOnce = true;
          onReorderBlockItems(blockId, [...finalItems]);
          const landedEl = rowElsByKey.get(itemKey);
          if (landedEl) settleAnimator.trigger(landedEl, residualX, residualY);
        } else if (!moved && onEditBlockPart) {
          clickSuppressor.arm();
          const idx = currentItems.indexOf(itemKey);
          const el = rowElsByKey.get(itemKey);
          if (idx >= 0 && el) {
            onEditBlockPart(blockId, 'kv_item', el, { itemIndex: idx, atomKey: itemKey });
          }
        }
      },
    });
  }

  function createRow(item) {
    const labelEl = h('span', { className: 'hover-kv-label text-muted' });
    const mainValEl = h('span', { className: 'hover-kv-val-main text-mono' });
    const suffixEl = h('span', { className: 'hover-kv-val-suffix text-muted text-mono' });
    const valWrapEl = h('span', { className: 'hover-kv-val' }, [mainValEl, suffixEl]);
    const rowEl = h(
      'div',
      {
        className: `hover-kv-row${previewEditable ? ' is-kv-editable' : ''}`,
        'data-kv-key': item.key,
      },
      [labelEl, valWrapEl]
    );
    const state = { key: item.key };
    rowElsByKey.set(item.key, rowEl);

    if (previewEditable) {
      patchAttr(rowEl, 'tabindex', '0');
      patchAttr(rowEl, 'role', 'button');
      rowEl.addEventListener?.('pointerdown', (e) => {
        if (currentItems.length > 1 && onReorderBlockItems) {
          startRowDrag(e, state.key);
        } else if (onRequestRowDrag) {
          e?.stopPropagation?.();
          onRequestRowDrag(e);
        } else {
          e?.stopPropagation?.();
        }
      });
      rowEl.addEventListener?.('click', (e) => {
        if (clickSuppressor.consume()) return;
        e.stopPropagation();
        const idx = currentItems.indexOf(state.key);
        if (idx >= 0) {
          onEditBlockPart?.(blockId, 'kv_item', rowEl, { itemIndex: idx, atomKey: state.key });
        }
      });
      rowEl.addEventListener?.('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          const idx = currentItems.indexOf(state.key);
          if (idx >= 0) {
            onEditBlockPart?.(blockId, 'kv_item', rowEl, { itemIndex: idx, atomKey: state.key });
          }
        }
      });
    }

    return { el: rowEl, refs: { labelEl, mainValEl, suffixEl, rowEl, state } };
  }

  function updateRow(refs, item) {
    refs.state.key = item.key;
    rowElsByKey.set(item.key, refs.rowEl);
    patchAttr(refs.rowEl, 'data-kv-key', item.key);
    patchText(refs.labelEl, item.atom.label);
    patchText(refs.mainValEl, item.atom.text);
    patchText(refs.suffixEl, item.atom.suffix);
    patchAttr(refs.suffixEl, 'hidden', !item.atom.suffix);
    const tone = item.atom.stage?.toneClass || '';
    patchAttr(
      refs.mainValEl,
      'class',
      tone ? `hover-kv-val-main text-mono ${tone}` : 'hover-kv-val-main text-mono'
    );
    applyStageColorVars(refs.mainValEl, item.atom.stage);
  }

  return {
    bodyEl,
    update(block, atomCtx, { animateEdits = false } = {}) {
      if (activeDrag) return;
      const items = Array.isArray(block.items) && block.items.length > 0 ? block.items : [];
      currentItems = [...items];
      const showResetTime = block.showResetTime !== false;
      const shouldMotion = Boolean(initialized && animateEdits && editMotion && !skipNextMotionOnce);
      skipNextMotionOnce = false;
      const itemsChanged = shouldMotion && !areSlotListsEqual(prevItems, items);
      let beforeRowRects = null;
      let addedKeys = [];
      let shiftedKeys = [];
      const prevLen = prevItems.length;
      if (itemsChanged) {
        const prevIndexMap = new Map(prevItems.map((k, idx) => [k, idx]));
        addedKeys = items.filter((k) => !prevIndexMap.has(k));
        // Only FLIP surviving rows that shifted index on remove or pure reorder;
        // never disturb untouched rows (a1, a2) when adding or replacing an item.
        const shouldFlipShifted = addedKeys.length === 0;
        if (shouldFlipShifted) {
          shiftedKeys = items.filter((k, idx) => {
            const oldIdx = prevIndexMap.get(k);
            return oldIdx !== undefined && oldIdx !== idx;
          });
          if (shiftedKeys.length > 0) {
            const shiftedEntries = shiftedKeys
              .map((k) => ({ key: k, el: rowElsByKey.get(k) }))
              .filter((e) => Boolean(e.el));
            beforeRowRects = editMotion.captureRects(shiftedEntries);
          }
        }
      }

      const kvCtx = showResetTime === atomCtx.showResetTime ? atomCtx : { ...atomCtx, showResetTime };
      const rows = items.map((key) => ({
        key,
        atom: resolveHoverAtom(key, kvCtx),
      }));
      const activeKeySet = new Set(items);
      for (const k of [...rowElsByKey.keys()]) {
        if (!activeKeySet.has(k)) rowElsByKey.delete(k);
      }
      patchKeyedList(rowsEl, rows, {
        keyFn: (r) => r.key,
        sigFn: (r) =>
          `${r.key}|${r.atom.label}|${r.atom.text}|${r.atom.suffix}|${r.atom.stage?.toneClass || ''}|${r.atom.stage?.customColor || ''}`,
        createRow,
        updateRow,
      });
      if (addBtn) {
        patchText(addTextEl, t('hoverCard.kvAddRow'));
        patchAttr(addBtn, 'hidden', items.length >= MAX_HOVER_KV_ITEMS);
      }

      if (itemsChanged) {
        if (beforeRowRects && beforeRowRects.size > 0 && shiftedKeys.length > 0) {
          const shiftedEntries = shiftedKeys
            .filter((k) => beforeRowRects.has(k))
            .map((k) => ({ key: k, el: rowElsByKey.get(k) }))
            .filter((e) => Boolean(e.el));
          editMotion.playFlip(beforeRowRects, shiftedEntries, {
            durationMs: 180,
            flipClass: 'is-hover-item-flipping',
            lockX: true,
          });
        }
        const isAdd = items.length > prevLen;
        for (const ak of addedKeys) {
          const el = rowElsByKey.get(ak);
          if (el) {
            editMotion.pulseClass(
              el,
              isAdd ? 'is-hover-item-entering' : 'is-hover-edited',
              isAdd ? 175 : 210
            );
          }
        }
      } else if (shouldMotion && prevShowResetTime !== showResetTime) {
        editMotion.pulseClass(rowsEl, 'is-hover-edited', 210);
      }
      prevItems = [...items];
      prevShowResetTime = showResetTime;
      initialized = true;
    },
    destroy() {
      activeDrag?.cancel?.(true);
      activeDrag = null;
      settleAnimator.clear();
      clickSuppressor.clear();
      rowElsByKey.clear();
    },
  };
}

function hoverCompCreateMetaLineBlock(
  blockId,
  { previewEditable, onEditBlockPart, shouldSuppressClick, editMotion }
) {
  const leftEl = h('span', { className: 'hover-speed-footer-left text-mono text-muted' });
  const rightEl = h('span', { className: 'hover-speed-footer-right text-mono text-muted' });
  const bodyEl = h('div', { className: 'hover-meta-line' }, [leftEl, rightEl]);
  let initialized = false;
  let prevLeft = '';
  let prevRight = '';
  let prevDividerTop = false;

  if (previewEditable && onEditBlockPart) {
    hoverCompBindSubClick(
      leftEl,
      true,
      () => onEditBlockPart(blockId, 'meta_left', leftEl),
      shouldSuppressClick
    );
    hoverCompBindSubClick(
      rightEl,
      true,
      () => onEditBlockPart(blockId, 'meta_right', rightEl),
      shouldSuppressClick
    );
  }

  return {
    bodyEl,
    update(block, atomCtx, { animateEdits = false } = {}) {
      const nextDividerTop = block.dividerTop === true;
      const nextLeft = String(block.left || 'latest_duration_output');
      const nextRight = String(block.right || 'session_turns_steps');
      patchClasses(bodyEl, { 'has-divider-top': nextDividerTop });
      const leftAtom = resolveHoverAtom(nextLeft, atomCtx);
      const rightAtom = resolveHoverAtom(nextRight, atomCtx);
      patchText(leftEl, leftAtom.text);
      patchAttr(leftEl, 'title', leftAtom.title || leftAtom.label);
      patchText(rightEl, rightAtom.text);
      patchAttr(rightEl, 'title', rightAtom.title || rightAtom.label);

      if (initialized && animateEdits && editMotion) {
        if (prevLeft !== nextLeft) editMotion.pulseClass(leftEl, 'is-hover-edited', 210);
        if (prevRight !== nextRight) editMotion.pulseClass(rightEl, 'is-hover-edited', 210);
        if (prevDividerTop !== nextDividerTop) editMotion.pulseClass(bodyEl, 'is-hover-edited', 210);
      }
      prevLeft = nextLeft;
      prevRight = nextRight;
      prevDividerTop = nextDividerTop;
      initialized = true;
    },
    destroy() {},
  };
}

function hoverCompCreatePanelBlock(blockType, { getPanelElement }) {
  const bodyEl = h('div', {
    className: `hover-block-panel-body hover-panel-type-${blockType}`,
    'data-module-key': blockType,
  });

  function syncMount() {
    const panelEl = getPanelElement?.(blockType);
    if (panelEl && panelEl.parentNode !== bodyEl) {
      bodyEl.appendChild(panelEl);
    }
  }

  syncMount();

  return {
    bodyEl,
    update() {
      syncMount();
    },
    destroy() {
      // Panel lifecycle is owned by HoverCanvasHost so moving a panel across cards never tears it down
    },
  };
}

function hoverCompCreateBlockInner(block, opts) {
  if (isHoverPanelBlockType(block.type)) return hoverCompCreatePanelBlock(block.type, opts);
  if (block.type === 'card_header') return hoverCompCreateHeaderBlock(block.id, opts);
  if (block.type === 'hero') return hoverCompCreateHeroBlock(block.id, opts);
  if (block.type === 'stat_row') return hoverCompCreateStatRowBlock(block.id, opts);
  if (block.type === 'ratio_bar') return hoverCompCreateRatioBarBlock(block.id, opts);
  if (block.type === 'kv_list') return hoverCompCreateKvListBlock(block.id, opts);
  if (block.type === 'meta_line') return hoverCompCreateMetaLineBlock(block.id, opts);
  return null;
}

export const HoverComposedCard = defineComponent({
  name: 'HoverComposedCard',
  setup({ props, onCleanup }) {
    const previewEditable = Boolean(props?.previewEditable);
    const onEditBlockPart =
      typeof props?.onEditBlockPart === 'function' ? props.onEditBlockPart : null;
    const onReorderBlockItems =
      typeof props?.onReorderBlockItems === 'function' ? props.onReorderBlockItems : null;
    const onClickBlockMenu =
      typeof props?.onClickBlockMenu === 'function' ? props.onClickBlockMenu : null;
    const onBlockPointerDown =
      typeof props?.onBlockPointerDown === 'function' ? props.onBlockPointerDown : null;
    const onAddBlockIntoCard =
      typeof props?.onAddBlockIntoCard === 'function' ? props.onAddBlockIntoCard : null;
    const onRemoveCardBreak =
      typeof props?.onRemoveCardBreak === 'function' ? props.onRemoveCardBreak : null;
    const getPanelElement =
      typeof props?.getPanelElement === 'function' ? props.getPanelElement : null;
    const shouldSuppressClick =
      typeof props?.shouldSuppressClick === 'function' ? props.shouldSuppressClick : null;
    const editMotion = props?.editMotion || null;

    let currentBreakBeforeId = '';
    const mergeLabelEl = h('span', { text: t('hoverBlock.mergeWithAbove') });
    const mergeBarEl =
      previewEditable && onRemoveCardBreak
        ? h('div', { className: 'hover-card-merge-bar', hidden: true }, [
            h(
              'button',
              {
                type: 'button',
                className: 'hover-card-merge-btn',
                title: t('hoverBlock.cardBreakRemoveHint'),
                onPointerdown: (e) => e?.stopPropagation?.(),
                onClick: (e) => {
                  e.stopPropagation();
                  if (currentBreakBeforeId) onRemoveCardBreak(currentBreakBeforeId);
                },
              },
              [createSvgIcon('arrow-up', { size: 10 }), mergeLabelEl]
            ),
          ])
        : null;

    const rowsHostEl = h('div', { className: 'hover-composed-rows' });
    const inlineAddLabelEl = h('span', { text: t('hoverBlock.addRowIntoCard') });
    const inlineAddBtn =
      previewEditable && onAddBlockIntoCard
        ? h(
            'button',
            {
              type: 'button',
              className: 'hover-card-inline-add-btn',
              'data-card-inline-add': '1',
              onPointerdown: (e) => e?.stopPropagation?.(),
              onClick: (e) => {
                e.stopPropagation();
                const lastId = orderedIds.length > 0 ? orderedIds[orderedIds.length - 1] : '';
                if (lastId) onAddBlockIntoCard(lastId, inlineAddBtn);
              },
            },
            [createSvgIcon('plus', { size: 11 }), inlineAddLabelEl]
          )
        : null;

    const rootChildren = [];
    if (mergeBarEl) rootChildren.push(mergeBarEl);
    rootChildren.push(rowsHostEl);
    if (inlineAddBtn) rootChildren.push(inlineAddBtn);

    const rootEl = h(
      'section',
      {
        className: `panel hover-card hover-composed-card${previewEditable ? ' is-editable-composed' : ''}`,
      },
      rootChildren
    );

    if (previewEditable && onBlockPointerDown) {
      rootEl.addEventListener?.('pointerdown', (e) => {
        if (e && e.button != null && e.button !== 0) return;
        if (orderedIds.length !== 1) return;
        const target = e?.target;
        if (target && target !== rootEl && target !== rowsHostEl) return;
        onBlockPointerDown(e, orderedIds[0], rootEl);
      });
    }

    /** @type {Map<string, { id: string, type: string, rowEl: HTMLElement, menuBtn: HTMLElement|null, inner: any }>} */
    const records = new Map();
    let orderedIds = [];

    function removeRecord(id) {
      const rec = records.get(id);
      if (!rec) return;
      rec.inner?.destroy?.();
      rec.rowEl?.remove?.();
      records.delete(id);
    }

    function createRecord(block) {
      const isPanel = isHoverPanelBlockType(block.type);
      let rowEl = null;
      const inner = hoverCompCreateBlockInner(block, {
        previewEditable,
        onEditBlockPart,
        onReorderBlockItems,
        onRequestRowDrag:
          previewEditable && onBlockPointerDown
            ? (ev, dragOpts) => onBlockPointerDown(ev, block.id, rowEl, dragOpts)
            : null,
        getPanelElement,
        shouldSuppressClick,
        editMotion,
      });
      if (!inner) return null;

      const bodyWrap = h('div', { className: 'hover-block-body' }, [inner.bodyEl]);
      let menuBtn = null;
      const children = [bodyWrap];

      if (previewEditable && onClickBlockMenu) {
        menuBtn = h(
          'button',
          {
            type: 'button',
            className: isPanel
              ? 'hover-block-menu-btn preview-module-menu-btn'
              : 'hover-block-menu-btn',
            'data-block-menu-btn': block.id,
            ...(isPanel ? { 'data-module-menu-btn': block.type } : {}),
            'aria-label': t(isPanel ? 'settings.str.canvasModuleMenuAria' : 'hoverBlock.menuAria'),
            title: t(isPanel ? 'settings.str.canvasModuleMenuAria' : 'hoverBlock.menuAria'),
            onPointerdown: (e) => e?.stopPropagation?.(),
            onClick: (e) => {
              e.stopPropagation();
              onClickBlockMenu(block.id, menuBtn);
            },
          },
          [createSvgIcon('more-vertical', { size: 12 })]
        );
        children.push(h('div', { className: 'hover-block-actions' }, [menuBtn]));
      }

      rowEl = h(
        'div',
        {
          className: `hover-block-row hover-block-type-${block.type}${isPanel ? ' is-panel-block-row' : ''}${previewEditable ? ' is-editable-block-row' : ''}`,
          'data-block-id': block.id,
          'data-block-type': block.type,
        },
        children
      );

      if (previewEditable && onBlockPointerDown) {
        rowEl.addEventListener?.('pointerdown', (e) => {
          if (e && e.button != null && e.button !== 0) return;
          if (
            hoverCompHasAncestorClass(e?.target, rowEl, [
              'hover-stat-cell',
              'hover-kv-row',
              'hover-block-menu-btn',
              'hover-stat-add-btn',
              'hover-kv-add-btn',
              'canvas-sub-restore-bar',
              'matrix-cell-resize-handle',
              'matrix-ghost-cell',
              'canvas-add-slot',
            ])
          ) {
            return;
          }
          // For rich panels (context/quotas/live_tasks), don't hijack inner sub-editable elements
          if (isPanel && hoverCompHasAncestorClass(e?.target, rowEl, ['is-canvas-sub-editable'])) {
            return;
          }
          let cur = e?.target;
          while (cur && cur !== rowEl) {
            const tag = String(cur.tagName || '').toUpperCase();
            if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
              return;
            }
            cur = cur.parentElement || cur.parentNode || null;
          }
          onBlockPointerDown(e, block.id, rowEl);
        });
      }

      if (previewEditable && isPanel && block.type !== 'metrics' && onClickBlockMenu) {
        rowEl.addEventListener?.('click', (e) => {
          if (shouldSuppressClick?.()) return;
          if (
            hoverCompHasAncestorClass(e?.target, rowEl, [
              'is-canvas-sub-editable',
              'canvas-sub-restore-bar',
              'hover-block-menu-btn',
            ])
          ) {
            return;
          }
          let cur = e?.target;
          while (cur && cur !== rowEl) {
            const tag = String(cur.tagName || '').toUpperCase();
            if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
              return;
            }
            cur = cur.parentElement || cur.parentNode || null;
          }
          e?.stopPropagation?.();
          onClickBlockMenu(block.id, rowEl);
        });
      }

      return { id: block.id, type: block.type, rowEl, menuBtn, inner };
    }

    function update({
      blocks = [],
      atomCtx = {},
      canAddRow = true,
      canDragRow = true,
      maxStatCols = MAX_HOVER_STAT_ROW_ITEMS,
      breakBeforeId = '',
      draggingBlockId = '',
      animateEdits = false,
    } = {}) {
      const safeBlocks = Array.isArray(blocks) ? blocks : [];
      currentBreakBeforeId = String(breakBeforeId || '');

      const nextIds = [];
      const nextIdSet = new Set();

      for (const blk of safeBlocks) {
        if (!blk || !blk.id || !blk.type) continue;
        nextIds.push(blk.id);
        nextIdSet.add(blk.id);
        const existing = records.get(blk.id);
        if (existing && existing.type !== blk.type) {
          removeRecord(blk.id);
        }
        if (!records.has(blk.id)) {
          const rec = createRecord(blk);
          if (rec) records.set(blk.id, rec);
        }
      }

      for (const existingId of [...records.keys()]) {
        if (!nextIdSet.has(existingId)) {
          removeRecord(existingId);
        }
      }

      const orderChanged =
        !areSlotListsEqual(orderedIds, nextIds) ||
        (rowsHostEl.children && rowsHostEl.children.length !== nextIds.length);
      if (orderChanged) {
        for (let i = 0; i < nextIds.length; i += 1) {
          const rec = records.get(nextIds[i]);
          if (!rec) continue;
          const curChild = rowsHostEl.children ? rowsHostEl.children[i] : null;
          if (curChild !== rec.rowEl) {
            if (curChild && typeof rowsHostEl.insertBefore === 'function') {
              rowsHostEl.insertBefore(rec.rowEl, curChild);
            } else {
              rowsHostEl.appendChild(rec.rowEl);
            }
          }
        }
        orderedIds = [...nextIds];
      }

      const menuAria = t('hoverBlock.menuAria');
      const modMenuAria = t('settings.str.canvasModuleMenuAria');
      for (let i = 0; i < safeBlocks.length; i += 1) {
        const blk = safeBlocks[i];
        const prevBlk = i > 0 ? safeBlocks[i - 1] : null;
        const rec = records.get(blk.id);
        if (!rec) continue;
        const isPanel = isHoverPanelBlockType(blk.type);
        const needSectionGap = hoverCompShouldSpaceSection(prevBlk, blk);
        if (rec.menuBtn) {
          const aria = isPanel ? modMenuAria : menuAria;
          patchAttr(rec.menuBtn, 'aria-label', aria);
          patchAttr(rec.menuBtn, 'title', aria);
        }
        patchClasses(rec.rowEl, {
          'is-row-draggable': previewEditable && canDragRow,
          'is-block-drag-placeholder': Boolean(draggingBlockId && blk.id === draggingBlockId),
          'has-section-gap': needSectionGap,
        });
        rec.inner.update(blk, atomCtx, {
          maxStatCols,
          animateEdits: Boolean(animateEdits && !draggingBlockId),
        });
      }

      if (mergeBarEl) {
        patchText(mergeLabelEl, t('hoverBlock.mergeWithAbove'));
        patchAttr(mergeBarEl, 'hidden', !currentBreakBeforeId);
      }

      if (inlineAddBtn) {
        patchText(inlineAddLabelEl, t('hoverBlock.addRowIntoCard'));
        patchAttr(inlineAddBtn, 'hidden', !canAddRow);
      }

      const isBareMatrix = safeBlocks.length === 1 && safeBlocks[0]?.type === 'metrics';
      const hasHeader = safeBlocks.length > 0 && safeBlocks[0]?.type === 'card_header';
      patchClasses(rootEl, {
        'is-headerless': !hasHeader,
        'is-bare-matrix': isBareMatrix,
        'has-merge-bar': Boolean(mergeBarEl && currentBreakBeforeId),
      });
    }

    function getOrderedRowElements() {
      const out = [];
      for (let i = 0; i < orderedIds.length; i += 1) {
        const rec = records.get(orderedIds[i]);
        if (rec) out.push({ id: rec.id, el: rec.rowEl });
      }
      return out;
    }

    function getBlockElement(blockId) {
      return records.get(blockId)?.rowEl || null;
    }

    onCleanup(() => {
      for (const id of [...records.keys()]) {
        removeRecord(id);
      }
      orderedIds = [];
    });

    return {
      el: rootEl,
      refs: { update, getBlockElement, getOrderedRowElements, getRowsHostEl: () => rowsHostEl },
    };
  },
});
