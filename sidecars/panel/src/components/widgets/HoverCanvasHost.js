/**
 * @fileoverview Unified Composable Hover Canvas Host (`HoverCanvasHost.js`).
 * Drives all three hover rendering surfaces (live WindowOverlayShell hover tooltip,
 * Settings -> Hover preview canvas, and Settings -> Mount live hover preview) from
 * a single unified `blocks[]` model where EVERY block type — both atomic blocks
 * (`card_header`, `hero`, `stat_row`, `ratio_bar`, `kv_list`, `meta_line`) and rich
 * panels (`metrics`, `context`, `quotas`, `live_tasks`) — can freely share ONE card
 * or split into multiple cards via `card_break`, with real-time cross-card drag!
 */

import {
  MAX_HOVER_BLOCKS,
  convertModulesToHoverBlocks,
  getHoverWidthCapacity,
  groupHoverBlocksForRender,
  isHoverPanelBlockType,
  normalizeHoverBlocks,
} from '../../../shared/settings-normalization.mjs';
import {
  applyRubberBand,
  createClickSuppressor,
  createDropSettleAnimator,
  findScrollableAncestor,
  setTranslate3d,
  startPointerDragSession,
} from '../../core/drag.js';
import { h, patchClasses } from '../../core/domPatch.js';
import { resolveScopedConversation } from '../../domain/telemetrySelectors.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { OVERVIEW_WIDGET_REGISTRY } from '../../registries/widgetRegistry.js';
import { uiStore } from '../../store/uiStore.js';
import { HoverComposedCard } from './HoverComposedCard.js';
import {
  createHoverEditMotionController,
  prefersReducedHoverMotion,
} from './hoverEditMotion.js';

const HOVER_DRAG_ICON_MAP = Object.freeze({
  card_header: 'file-text',
  hero: 'bolt',
  stat_row: 'sliders',
  ratio_bar: 'chart-bar',
  kv_list: 'table',
  meta_line: 'clock',
  metrics: 'pulse',
  context: 'layers',
  quotas: 'shield',
  live_tasks: 'terminal',
});

let hoverCanvasBrkSeq = 0;

function hoverCanvasReleaseInst(inst) {
  try {
    inst?.destroy?.();
  } catch (error) {
    console.error('HoverCanvasHost widget cleanup failed', error);
  }
}

function hoverCanvasGetBlockLabel(block) {
  if (!block) return '';
  if (isHoverPanelBlockType(block.type)) return t(`module.${block.type}`);
  if (block.type === 'card_header' && block.title) return block.title;
  return t(`hoverBlock.${block.type}`);
}

function hoverCanvasPrefersReducedMotion() {
  return prefersReducedHoverMotion();
}

function hoverCanvasSameBlockSequence(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id || a[i]?.type !== b[i]?.type) return false;
  }
  return true;
}

function hoverCanvasSameBlocksDeep(a, b) {
  if (!hoverCanvasSameBlockSequence(a, b)) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

export function createHoverCanvasHost({
  containerEl,
  mode = 'hover',
  preview = false,
  previewEditable = false,
  hoverInteractive = false,
  isVisibleFn = () => true,
  initialBlocks = undefined,
  initialModuleKeys = undefined,
  getCtxAgentId: customGetCtxAgentId = undefined,
  setCtxAgentId: customSetCtxAgentId = undefined,
  onLayoutChange = undefined,
  onClickSubElement = undefined,
  onRestoreSubElement = undefined,
  onPreviewMetrics = undefined,
  onReorderMetrics = undefined,
  onPreviewMetricSizes = undefined,
  onResizeMetricSizes = undefined,
  onClickMetric = undefined,
  onClickAddMetric = undefined,
  onClickBlockMenu = undefined,
  onEditBlockPart = undefined,
  onReorderBlockItems = undefined,
  onAddBlockIntoCard = undefined,
  onRemoveCardBreak = undefined,
  onReorderBlocks = undefined,
  filterPoolFamily: initialFilterPoolFamily = '',
  onDragStart = undefined,
}) {
  let currentFilterPoolFamily = String(initialFilterPoolFamily || '').toLowerCase();
  let currentWidthMode = 'wide';
  /** @type {Map<string, any>} */
  const panelInstances = new Map();
  /** @type {Array<any>} */
  const composedCards = [];

  let currentBlocks = [];
  let activeCardCount = 0;
  let previewCtxAgentId = 'main';
  let latestUpdateArgs = null;
  let pendingUpdateArgs = null;
  let activeBlockDrag = null;
  let cachedAtomCtx = null;
  let flipRafId = 0;
  let flipCleanupTimer = null;
  let activeFlipEls = [];
  let hasRenderedOnce = false;
  const clickSuppressor = createClickSuppressor();
  const settleAnimator = createDropSettleAnimator('is-block-settling', ' scale(1.015)');
  const editMotion = previewEditable ? createHoverEditMotionController() : null;

  const hasBlockReorder = previewEditable && typeof onReorderBlocks === 'function';
  const hasBlockMenu = previewEditable && typeof onClickBlockMenu === 'function';
  const canDragParentModule = () =>
    hasBlockReorder && currentBlocks.filter((b) => b.type !== 'card_break').length > 1;

  const getCtxAgentId =
    typeof customGetCtxAgentId === 'function'
      ? customGetCtxAgentId
      : preview
        ? () => previewCtxAgentId
        : () => uiStore.getState().ctxInspectorAgentId;
  const setCtxAgentId =
    typeof customSetCtxAgentId === 'function'
      ? customSetCtxAgentId
      : preview
        ? (nextId) => {
            previewCtxAgentId = String(nextId || 'main');
            if (latestUpdateArgs) {
              applyUpdate(latestUpdateArgs);
            }
          }
        : (nextId) => uiStore.setState({ ctxInspectorAgentId: nextId });

  function getGhostMountRoot() {
    let cur = containerEl?.parentNode || null;
    while (cur) {
      if (cur.classList?.contains?.('app-shell')) return cur;
      cur = cur.parentNode || null;
    }
    const root = containerEl?.getRootNode?.();
    if (root && root !== document && typeof root.appendChild === 'function') {
      return root;
    }
    return (typeof document !== 'undefined' && document.body) || containerEl?.parentNode || null;
  }

  function clearFlipAnimation() {
    if (flipRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flipRafId);
      flipRafId = 0;
    }
    if (flipCleanupTimer) {
      clearTimeout(flipCleanupTimer);
      flipCleanupTimer = null;
    }
    if (activeFlipEls.length > 0) {
      for (const el of activeFlipEls) {
        patchClasses(el, { 'is-block-flipping': false });
        if (el?.style) {
          el.style.transition = '';
          el.style.transform = '';
        }
      }
      activeFlipEls = [];
    }
  }

  function captureBlockFlipRects(excludeBlockId = '') {
    clearFlipAnimation();
    const map = new Map();
    if (hoverCanvasPrefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      return map;
    }
    for (let c = 0; c < activeCardCount; c += 1) {
      const rows = composedCards[c]?.refs?.getOrderedRowElements?.() || [];
      for (let i = 0; i < rows.length; i += 1) {
        const { id, el } = rows[i];
        if (!id || id === excludeBlockId || !el) continue;
        const r = el.getBoundingClientRect?.();
        if (r && Number.isFinite(r.height) && r.height > 0 && Number.isFinite(r.top)) {
          map.set(id, { left: r.left, top: r.top });
        }
      }
    }
    return map;
  }

  function playBlockFlipFrom(beforeRects, excludeBlockId = '') {
    if (!beforeRects || beforeRects.size === 0) return;
    if (hoverCanvasPrefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const animated = [];
    for (let c = 0; c < activeCardCount; c += 1) {
      const rows = composedCards[c]?.refs?.getOrderedRowElements?.() || [];
      for (let i = 0; i < rows.length; i += 1) {
        const { id, el } = rows[i];
        if (!id || id === excludeBlockId || !el || !beforeRects.has(id)) continue;
        const prev = beforeRects.get(id);
        const next = el.getBoundingClientRect?.();
        if (!next || !Number.isFinite(next.height) || next.height <= 0) continue;
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          animated.push({ el, dx, dy });
        }
      }
    }
    if (animated.length === 0) return;
    clearFlipAnimation();
    activeFlipEls = animated.map((item) => item.el);
    for (const item of animated) {
      if (!item.el?.style) continue;
      item.el.style.transition = 'none';
      item.el.style.transform = `translate3d(${item.dx.toFixed(2)}px, ${item.dy.toFixed(2)}px, 0)`;
      patchClasses(item.el, { 'is-block-flipping': true });
    }
    void containerEl.offsetWidth;
    const batchEls = activeFlipEls;
    flipRafId = requestAnimationFrame(() => {
      flipRafId = 0;
      if (activeFlipEls !== batchEls) return;
      for (const item of animated) {
        if (!item.el?.style) continue;
        item.el.style.transition = '';
        item.el.style.transform = 'translate3d(0px, 0px, 0)';
      }
    });
    flipCleanupTimer = setTimeout(() => {
      if (activeFlipEls === batchEls) {
        clearFlipAnimation();
      }
    }, 240);
  }

  function findRowElementByBlockId(blockId) {
    for (let c = 0; c < activeCardCount; c += 1) {
      const el = composedCards[c]?.refs?.getBlockElement?.(blockId);
      if (el) return el;
    }
    return null;
  }

  function createFloatingRowGhost(block, sourceRowEl, cx, cy) {
    const srcRect = sourceRowEl?.getBoundingClientRect?.();
    const hasRealRect = Boolean(
      srcRect &&
        Number.isFinite(srcRect.width) &&
        srcRect.width > 40 &&
        Number.isFinite(srcRect.height) &&
        srcRect.height > 12
    );
    if (hasRealRect && typeof sourceRowEl?.cloneNode === 'function') {
      const clone = sourceRowEl.cloneNode(true);
      clone.classList?.remove?.(
        'is-block-drag-placeholder',
        'is-block-flipping',
        'is-block-settling',
        'has-section-gap'
      );
      if (clone.style) {
        clone.style.transition = '';
        clone.style.transform = '';
      }
      const ghostWidth = Math.round(srcRect.width + 16);
      const ghostEl = h('div', { className: 'hover-drag-ghost is-row-clone' }, [clone]);
      if (ghostEl.style) {
        ghostEl.style.width = `${ghostWidth}px`;
      }
      const grabOffsetX = Math.max(16, Math.min(srcRect.width - 16, cx - srcRect.left)) + 8;
      const grabOffsetY = Math.max(10, Math.min(srcRect.height - 10, cy - srcRect.top)) + 6;
      return {
        ghostEl,
        grabOffsetX,
        grabOffsetY,
        originGhostX: srcRect.left - 8,
        ghostWidth,
        isRowClone: true,
      };
    }
    const ghostEl = h('div', { className: 'hover-drag-ghost' }, [
      createSvgIcon(HOVER_DRAG_ICON_MAP[block.type] || 'layers', { size: 12 }),
      h('span', { text: hoverCanvasGetBlockLabel(block) }),
    ]);
    return {
      ghostEl,
      grabOffsetX: -12,
      grabOffsetY: 16,
      originGhostX: cx + 12,
      ghostWidth: 0,
      isRowClone: false,
    };
  }

  function ensurePanelInstance(panelKey) {
    if (panelInstances.has(panelKey)) return panelInstances.get(panelKey);
    const reg = OVERVIEW_WIDGET_REGISTRY[panelKey];
    if (!reg) return null;
    const inst = reg.create({
      mode,
      preview,
      previewEditable,
      hoverInteractive,
      filterPoolFamily: currentFilterPoolFamily,
      isVisibleFn,
      getCtxAgentId,
      setCtxAgentId,
      onLayoutChange,
      onClickSubElement:
        typeof onClickSubElement === 'function'
          ? (...args) => {
              if (clickSuppressor.consume()) return;
              onClickSubElement(...args);
            }
          : undefined,
      onRestoreSubElement,
      onPreviewMetrics,
      onReorderMetrics,
      onPreviewMetricSizes,
      onResizeMetricSizes,
      onClickMetric:
        typeof onClickMetric === 'function'
          ? (...args) => {
              if (clickSuppressor.consume()) return;
              onClickMetric(...args);
            }
          : undefined,
      onClickAddMetric,
      onDragStart,
      onRequestVerticalDrag: hasBlockReorder
        ? (downEv, cx, cy) =>
            startBlockDrag(downEv, 'metrics', {
              immediate: true,
              clientX: cx,
              clientY: cy,
            })
        : undefined,
      canDragParentModule,
    });
    panelInstances.set(panelKey, inst);
    return inst;
  }

  function ensureComposedCard(slotIdx) {
    while (composedCards.length <= slotIdx) {
      composedCards.push(
        HoverComposedCard({
          previewEditable,
          editMotion,
          onEditBlockPart,
          onReorderBlockItems,
          onClickBlockMenu,
          onAddBlockIntoCard,
          onRemoveCardBreak,
          getPanelElement: (panelKey) => panelInstances.get(panelKey)?.el || null,
          shouldSuppressClick: () => clickSuppressor.consume(),
          onBlockPointerDown: hasBlockReorder
            ? (ev, blockId, _rowEl, dragOpts) => {
                if (currentBlocks.filter((b) => b.type !== 'card_break').length <= 1) return;
                startBlockDrag(ev, blockId, dragOpts);
              }
            : undefined,
        })
      );
    }
    return composedCards[slotIdx];
  }

  function renderCardGroups(
    resolvedBlocks,
    {
      data = null,
      minuteTick = undefined,
      filterPoolFamily = undefined,
      draggingBlockId = '',
      animateEdits = false,
      resetMotion = false,
      suppressMetricFlip = false,
    } = {}
  ) {
    const groups = groupHoverBlocksForRender(resolvedBlocks).filter((g) => g.kind === 'composed');
    const activePanelKeys = new Set();
    let hasAnyAtomic = false;

    for (const grp of groups) {
      for (const blk of grp.blocks) {
        if (isHoverPanelBlockType(blk.type)) activePanelKeys.add(blk.type);
        else hasAnyAtomic = true;
      }
    }

    const { maxMetricCols, maxStatCols } = getHoverWidthCapacity(currentWidthMode);

    // Update or create all active panel widgets BEFORE composedCards mount their elements
    for (const panelKey of activePanelKeys) {
      const inst = ensurePanelInstance(panelKey);
      if (!inst) continue;
      if (panelKey === 'quotas' && filterPoolFamily !== undefined) {
        inst.refs?.setFilterPoolFamily?.(currentFilterPoolFamily);
      }
      if (!draggingBlockId) {
        inst.refs?.update?.(
          panelKey === 'metrics'
            ? { data, minuteTick, maxCols: maxMetricCols, resetMotion, suppressFlip: suppressMetricFlip }
            : { data, minuteTick }
        );
      }
    }

    // Build shared atom context only when at least one atomic block exists (reuse cached ctx during drag!)
    let sharedAtomCtx = cachedAtomCtx;
    if (hasAnyAtomic && (!draggingBlockId || !sharedAtomCtx)) {
      const { scopedConv, ctxAgent } = resolveScopedConversation(data, 'all', getCtxAgentId(), true);
      const active = scopedConv || data?.activeConversation || {};
      const ctx = ctxAgent?.context || active?.context || data?.activeConversation?.context || {};
      const fullSteps =
        (Array.isArray(active?.recentSteps) && active.recentSteps.length > 0 && active.recentSteps) ||
        (Array.isArray(data?.activeConversation?.recentSteps) &&
          data.activeConversation.recentSteps.length > 0 &&
          data.activeConversation.recentSteps) ||
        null;
      const slimSteps =
        (Array.isArray(active?.sparklineSteps) &&
          active.sparklineSteps.length > 0 &&
          active.sparklineSteps) ||
        (Array.isArray(data?.activeConversation?.sparklineSteps) &&
          data.activeConversation.sparklineSteps.length > 0 &&
          data.activeConversation.sparklineSteps) ||
        null;
      const steps = fullSteps || slimSteps || [];
      const latestStep = (fullSteps && fullSteps[0]) || (slimSteps && slimSteps[0]) || null;
      sharedAtomCtx = {
        data,
        active,
        ctx,
        latestStep,
        steps,
        settings: data?.settings || {},
        showResetTime: true,
        nowMs: Date.now(),
      };
      cachedAtomCtx = sharedAtomCtx;
    }

    const totalNonBreak = resolvedBlocks.filter((b) => b.type !== 'card_break').length;
    const canAddRow = resolvedBlocks.length < MAX_HOVER_BLOCKS;
    const canDragRow = hasBlockReorder && totalNonBreak > 1;

    const desiredEls = [];
    for (let i = 0; i < groups.length; i += 1) {
      const grp = groups[i];
      const card = ensureComposedCard(i);
      card.refs.update({
        blocks: grp.blocks,
        atomCtx: sharedAtomCtx || {},
        canAddRow,
        canDragRow,
        maxStatCols,
        breakBeforeId: grp.breakBeforeId || '',
        draggingBlockId,
        animateEdits,
      });
      desiredEls.push(card.el);
    }
    activeCardCount = groups.length;

    // Dispose unused panel widgets ONLY when not mid-drag
    if (!draggingBlockId) {
      for (const [key, inst] of [...panelInstances.entries()]) {
        if (!activePanelKeys.has(key)) {
          inst?.el?.remove?.();
          hoverCanvasReleaseInst(inst);
          panelInstances.delete(key);
        }
      }
    }

    // Dispose excess composed cards
    while (composedCards.length > activeCardCount) {
      const removed = composedCards.pop();
      removed?.el?.remove?.();
      hoverCanvasReleaseInst(removed);
    }

    // Reconcile card DOM order inside containerEl cleanly
    for (let i = 0; i < desiredEls.length; i += 1) {
      const targetEl = desiredEls[i];
      const curChild = containerEl.children ? containerEl.children[i] : null;
      if (curChild !== targetEl) {
        if (curChild && typeof containerEl.insertBefore === 'function') {
          containerEl.insertBefore(targetEl, curChild);
        } else {
          containerEl.appendChild(targetEl);
        }
      }
    }
    while (containerEl.children && containerEl.children.length > desiredEls.length) {
      containerEl.children[containerEl.children.length - 1]?.remove?.();
    }

    patchClasses(containerEl, {
      'is-modules-reorderable': canDragRow,
      'is-modules-clickable': hasBlockMenu,
    });
  }

  function cleanupDragOverlay(drag) {
    if (!drag) return;
    drag.ghostEl?.remove?.();
    drag.newCardDropEl?.remove?.();
    patchClasses(containerEl, { 'is-dragging-modules': false, 'is-dragging-blocks': false });
  }

  function teardownActiveBlockDrag({ revert = false, flushPending = true } = {}) {
    if (!activeBlockDrag) return;
    const drag = activeBlockDrag;
    activeBlockDrag = null;
    drag.session.cancel(true);
    cleanupDragOverlay(drag);
    if (revert) {
      currentBlocks = [...drag.startBlocks];
      renderCardGroups(currentBlocks, {
        data: latestUpdateArgs?.data || null,
        minuteTick: latestUpdateArgs?.minuteTick,
      });
    }
    if (flushPending && pendingUpdateArgs) {
      const queued = pendingUpdateArgs;
      pendingUpdateArgs = null;
      applyUpdate(queued);
    }
  }

  function computeNextWorkingBlocksForPointer(workingBlocks, draggedBlock, clientY) {
    if (activeCardCount <= 0) return null;

    // 1. Identify which card cardIdx the pointer Y targets
    let targetCardIdx = 0;
    const cardRects = [];
    for (let c = 0; c < activeCardCount; c += 1) {
      const r = composedCards[c]?.el?.getBoundingClientRect?.();
      cardRects.push(r || null);
    }
    if (cardRects.some((r) => !r || !(r.height > 0))) return null;

    if (clientY <= cardRects[0].bottom) {
      targetCardIdx = 0;
    } else if (clientY >= cardRects[activeCardCount - 1].top) {
      targetCardIdx = activeCardCount - 1;
    } else {
      let bestDist = Infinity;
      for (let c = 0; c < activeCardCount; c += 1) {
        const r = cardRects[c];
        if (clientY >= r.top && clientY <= r.bottom) {
          targetCardIdx = c;
          break;
        }
        const center = (r.top + r.bottom) * 0.5;
        const dist = Math.abs(clientY - center);
        if (dist < bestDist) {
          bestDist = dist;
          targetCardIdx = c;
        }
      }
    }

    // 2. Measure non-dragged rows inside targetCardIdx (transform-immune via offsetTop when available)
    const targetCardRect = cardRects[targetCardIdx];
    const targetCardRefs = composedCards[targetCardIdx]?.refs;
    const rowsHostEl = targetCardRefs?.getRowsHostEl?.() || null;
    const rowsHostRect = rowsHostEl?.getBoundingClientRect?.() || null;
    const canUseLayoutOffset = Boolean(
      rowsHostRect && Number.isFinite(rowsHostRect.height) && rowsHostRect.height > 0
    );
    const cardRows = targetCardRefs?.getOrderedRowElements?.() || [];
    const blockTypeById = new Map(workingBlocks.map((b) => [b.id, b.type]));
    const otherRows = [];
    for (let i = 0; i < cardRows.length; i += 1) {
      if (cardRows[i].id === draggedBlock.id) continue;
      const rowEl = cardRows[i].el;
      let centerY;
      const offsetMatchesRowsHost = Boolean(
        canUseLayoutOffset &&
          rowEl &&
          Number(rowEl.offsetHeight || 0) > 0 &&
          (!rowEl.offsetParent || rowEl.offsetParent === rowsHostEl)
      );
      if (offsetMatchesRowsHost) {
        centerY = rowsHostRect.top + Number(rowEl.offsetTop || 0) + Number(rowEl.offsetHeight) * 0.5;
      } else {
        const rr = rowEl?.getBoundingClientRect?.();
        const rowInsideCard = Boolean(
          rr &&
            Number.isFinite(rr.height) &&
            rr.height > 0 &&
            rr.top >= targetCardRect.top - 4 &&
            rr.bottom <= targetCardRect.bottom + 4 &&
            rr.left >= targetCardRect.left - 4 &&
            rr.right <= targetCardRect.right + 4
        );
        centerY = rowInsideCard
          ? (rr.top + rr.bottom) * 0.5
          : targetCardRect.top + ((i + 0.5) / Math.max(1, cardRows.length)) * targetCardRect.height;
      }
      otherRows.push({
        id: cardRows[i].id,
        type: blockTypeById.get(cardRows[i].id) || '',
        centerY,
      });
    }

    if (otherRows.length === 0) {
      // draggedBlock is the sole row in targetCardIdx already -> no change
      return null;
    }

    let slotPos = 0;
    if (draggedBlock.type === 'card_header') {
      // card_header is restricted to the top of a card and cannot duplicate an existing card_header
      if (otherRows.some((r) => r.type === 'card_header')) {
        return null;
      }
      slotPos = 0;
    } else {
      while (slotPos < otherRows.length && clientY > otherRows[slotPos].centerY) {
        slotPos += 1;
      }
      if (otherRows[0]?.type === 'card_header' && slotPos === 0) {
        slotPos = 1;
      }
    }

    // 3. Splice draggedBlock into workingBlocks without disturbing card boundaries around other cards
    const withoutDragged = workingBlocks.filter((b) => b.id !== draggedBlock.id);
    const rawNext = [...withoutDragged];
    if (slotPos < otherRows.length) {
      const beforeId = otherRows[slotPos].id;
      const idx = rawNext.findIndex((b) => b.id === beforeId);
      if (idx < 0) return null;
      rawNext.splice(idx, 0, draggedBlock);
    } else {
      const afterId = otherRows[otherRows.length - 1].id;
      const idx = rawNext.findIndex((b) => b.id === afterId);
      if (idx < 0) return null;
      rawNext.splice(idx + 1, 0, draggedBlock);
    }
    return normalizeHoverBlocks(rawNext) || [];
  }

  function startBlockDrag(e, blockId, { immediate = false, clientX = null, clientY = null } = {}) {
    if (!hasBlockReorder || (e && e.button != null && e.button !== 0)) return false;
    const draggedBlock = currentBlocks.find((b) => b.id === blockId && b.type !== 'card_break');
    if (!draggedBlock) return false;
    if (currentBlocks.filter((b) => b.type !== 'card_break').length <= 1) return false;
    if (activeBlockDrag) teardownActiveBlockDrag({ revert: false, flushPending: true });

    const startBlocks = [...currentBlocks];
    let workingBlocks = [...startBlocks];
    let dropAsNewCard = false;
    let ghostEl = null;
    let grabOffsetX = 0;
    let grabOffsetY = 0;
    let originGhostX = 0;
    let ghostStartPointerX = 0;
    let ghostWidth = 0;
    let ghostIsRowClone = false;
    let lastGhostX = 0;
    let lastGhostY = 0;
    let newCardDropEl = null;
    clearFlipAnimation();
    editMotion?.clear();
    settleAnimator.clear();

    const dragObj = {
      startBlocks,
      ghostEl: null,
      newCardDropEl: null,
      session: null,
    };

    const session = startPointerDragSession(e, {
      threshold: 4,
      immediate,
      initialClientX: clientX,
      initialClientY: clientY,
      getAutoScrollContainer: () => findScrollableAncestor(containerEl),
      edgeZone: 38,
      onStart: ({ clientX: cx, clientY: cy }) => {
        onDragStart?.();
        patchClasses(containerEl, { 'is-dragging-modules': true, 'is-dragging-blocks': true });

        // Floating cloned row (or compact pill fallback) following pointer 1:1
        const ghostHost = getGhostMountRoot();
        if (ghostHost) {
          const sourceRowEl = findRowElementByBlockId(blockId);
          const created = createFloatingRowGhost(draggedBlock, sourceRowEl, cx, cy);
          ghostEl = created.ghostEl;
          grabOffsetX = created.grabOffsetX;
          grabOffsetY = created.grabOffsetY;
          originGhostX = created.originGhostX;
          ghostStartPointerX = cx;
          ghostWidth = created.ghostWidth;
          ghostIsRowClone = created.isRowClone;
          lastGhostX = ghostIsRowClone ? originGhostX : cx - grabOffsetX;
          if (ghostIsRowClone && typeof window !== 'undefined' && window.innerWidth > 0 && ghostWidth > 0) {
            const maxX = Math.max(4, window.innerWidth - ghostWidth - 4);
            lastGhostX = Math.max(4, Math.min(maxX, lastGhostX));
          }
          lastGhostY = cy - grabOffsetY;
          setTranslate3d(ghostEl, lastGhostX, lastGhostY, ' scale(1.015)');
          ghostHost.appendChild(ghostEl);
          dragObj.ghostEl = ghostEl;
        }

        // Bottom "split into new card" drop target (sibling after containerEl so card count stays exact)
        if (containerEl.parentNode && workingBlocks.length < MAX_HOVER_BLOCKS) {
          newCardDropEl = h('div', { className: 'hover-new-card-drop-zone' }, [
            createSvgIcon('plus', { size: 11 }),
            h('span', { text: t('hoverBlock.dropNewCardHint') }),
          ]);
          if (containerEl.nextSibling && typeof containerEl.parentNode.insertBefore === 'function') {
            containerEl.parentNode.insertBefore(newCardDropEl, containerEl.nextSibling);
          } else {
            containerEl.parentNode.appendChild(newCardDropEl);
          }
          dragObj.newCardDropEl = newCardDropEl;
        }

        renderCardGroups(workingBlocks, {
          data: latestUpdateArgs?.data || null,
          minuteTick: latestUpdateArgs?.minuteTick,
          draggingBlockId: blockId,
        });
      },
      onMove: ({ clientX: cx, clientY: cy }) => {
        if (ghostEl) {
          if (ghostIsRowClone) {
            const swayX = applyRubberBand(cx - ghostStartPointerX, 0, 0, 10, 0.2);
            let nextX = originGhostX + swayX;
            if (typeof window !== 'undefined' && window.innerWidth > 0 && ghostWidth > 0) {
              const maxX = Math.max(4, window.innerWidth - ghostWidth - 4);
              nextX = Math.max(4, Math.min(maxX, nextX));
            }
            lastGhostX = nextX;
          } else {
            lastGhostX = cx - grabOffsetX;
          }
          lastGhostY = cy - grabOffsetY;
          setTranslate3d(ghostEl, lastGhostX, lastGhostY, ' scale(1.015)');
        }

        // Check bottom "new card" drop zone first (only valid when positioned below the last card)
        if (newCardDropEl) {
          const zr = newCardDropEl.getBoundingClientRect?.();
          const lastRect =
            activeCardCount > 0
              ? composedCards[activeCardCount - 1]?.el?.getBoundingClientRect?.()
              : null;
          const zoneBelowCards =
            !lastRect || !(lastRect.height > 0) || (zr && zr.top >= lastRect.bottom - 12);
          const overZone = Boolean(
            zr && zr.height > 0 && zoneBelowCards && cy >= zr.top - 8 && cy <= zr.bottom + 28
          );
          if (overZone !== dropAsNewCard) {
            dropAsNewCard = overZone;
            patchClasses(newCardDropEl, { 'is-drop-active': dropAsNewCard });
          }
          if (dropAsNewCard) return;
        }

        const nextBlocks = computeNextWorkingBlocksForPointer(workingBlocks, draggedBlock, cy);
        if (nextBlocks && !hoverCanvasSameBlockSequence(nextBlocks, workingBlocks)) {
          const beforeRects = captureBlockFlipRects(blockId);
          workingBlocks = nextBlocks;
          renderCardGroups(workingBlocks, {
            data: latestUpdateArgs?.data || null,
            minuteTick: latestUpdateArgs?.minuteTick,
            draggingBlockId: blockId,
          });
          playBlockFlipFrom(beforeRects, blockId);
        }
      },
      onEnd: ({ moved, cancelled }) => {
        if (!activeBlockDrag) return;
        activeBlockDrag = null;
        const hadRowGhost = Boolean(ghostEl?.classList?.contains?.('is-row-clone'));
        const releaseX = lastGhostX + 8;
        const releaseY = lastGhostY + 6;
        cleanupDragOverlay(dragObj);

        if (cancelled) {
          const beforeRects = captureBlockFlipRects();
          currentBlocks = [...startBlocks];
          renderCardGroups(currentBlocks, {
            data: latestUpdateArgs?.data || null,
            minuteTick: latestUpdateArgs?.minuteTick,
          });
          playBlockFlipFrom(beforeRects);
          if (pendingUpdateArgs) {
            const q = pendingUpdateArgs;
            pendingUpdateArgs = null;
            applyUpdate(q);
          }
          return;
        }

        if (moved) {
          clickSuppressor.arm();
        }

        let finalBlocks = workingBlocks;
        if (moved && dropAsNewCard) {
          hoverCanvasBrkSeq += 1;
          const rest = workingBlocks.filter((b) => b.id !== draggedBlock.id);
          finalBlocks =
            normalizeHoverBlocks([
              ...rest,
              { id: `brk_d${hoverCanvasBrkSeq}`, type: 'card_break' },
              draggedBlock,
            ]) || workingBlocks;
        }

        const changed = moved && !hoverCanvasSameBlockSequence(startBlocks, finalBlocks);
        const beforeDropRects = moved ? captureBlockFlipRects(blockId) : null;
        currentBlocks = [...(changed ? finalBlocks : startBlocks)];
        renderCardGroups(currentBlocks, {
          data: latestUpdateArgs?.data || null,
          minuteTick: latestUpdateArgs?.minuteTick,
        });
        if (beforeDropRects) {
          playBlockFlipFrom(beforeDropRects, blockId);
        }
        if (moved && hadRowGhost && !hoverCanvasPrefersReducedMotion()) {
          const landedEl = findRowElementByBlockId(blockId);
          const lr = landedEl?.getBoundingClientRect?.();
          if (lr && Number.isFinite(lr.height) && lr.height > 0) {
            settleAnimator.trigger(landedEl, releaseX - lr.left, releaseY - lr.top);
          }
        }

        if (changed) {
          pendingUpdateArgs = null;
          onReorderBlocks?.([...finalBlocks]);
        } else if (pendingUpdateArgs) {
          const q = pendingUpdateArgs;
          pendingUpdateArgs = null;
          applyUpdate(q);
        }
      },
    });

    dragObj.session = session;
    activeBlockDrag = dragObj;
    return true;
  }

  function applyUpdate({
    blocks = undefined,
    moduleKeys = undefined,
    data = null,
    minuteTick = undefined,
    filterPoolFamily = undefined,
    widthMode = undefined,
    resetMotion = false,
    widthChanged = false,
  } = {}) {
    if (filterPoolFamily !== undefined) {
      currentFilterPoolFamily = String(filterPoolFamily || '').toLowerCase();
    }
    if (widthMode !== undefined) {
      currentWidthMode =
        widthMode === 'narrow' || widthMode === 'medium' || widthMode === 'wide' ? widthMode : 'wide';
    }
    latestUpdateArgs = {
      blocks,
      moduleKeys,
      data,
      minuteTick,
      filterPoolFamily,
      widthMode: currentWidthMode,
    };

    const resolvedBlocks = Array.isArray(blocks)
      ? blocks
      : Array.isArray(moduleKeys)
        ? convertModulesToHoverBlocks(moduleKeys, data?.settings?.hoverModuleConfigs)
        : [];
    const prevBlocks = currentBlocks;
    if (resetMotion) {
      clearFlipAnimation();
      editMotion?.clear();
    }

    const canAnimateEdit = Boolean(
      previewEditable &&
        editMotion &&
        hasRenderedOnce &&
        !resetMotion &&
        !hoverCanvasPrefersReducedMotion()
    );
    const blocksChanged = canAnimateEdit && !hoverCanvasSameBlocksDeep(prevBlocks, resolvedBlocks);
    const sequenceChanged =
      blocksChanged && !hoverCanvasSameBlockSequence(prevBlocks, resolvedBlocks);

    let addedBlockIds = null;
    let removedBlockIds = null;
    let prevBreakIds = null;
    let beforeRowRects = null;
    let prevCardByBlockId = null;

    if (blocksChanged) {
      prevBreakIds = new Set(
        prevBlocks.filter((b) => b.type === 'card_break').map((b) => b.id)
      );
      const prevNonBreakIds = new Set(
        prevBlocks.filter((b) => b.type !== 'card_break').map((b) => b.id)
      );
      const nextNonBreakIds = new Set(
        resolvedBlocks.filter((b) => b.type !== 'card_break').map((b) => b.id)
      );
      removedBlockIds = new Set(
        [...prevNonBreakIds].filter((id) => !nextNonBreakIds.has(id))
      );
      addedBlockIds = new Set([...nextNonBreakIds].filter((id) => !prevNonBreakIds.has(id)));

      const prevCardRects = editMotion.captureRects(
        Array.from({ length: activeCardCount }, (_, idx) => ({
          key: `card_${idx}`,
          el: composedCards[idx]?.el || null,
        }))
      );
      prevCardByBlockId = new Map();
      const survivingRowEntries = [];

      for (let c = 0; c < activeCardCount; c += 1) {
        const card = composedCards[c];
        if (!card) continue;
        const rows = card.refs?.getOrderedRowElements?.() || [];
        const cardRect = prevCardRects.get(`card_${c}`) || null;
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (removedBlockIds.has(row.id)) continue;
          survivingRowEntries.push({ key: row.id, el: row.el });
          if (cardRect) {
            prevCardByBlockId.set(row.id, {
              cardIdx: c,
              rect: cardRect,
            });
          }
        }
      }
      beforeRowRects = editMotion.captureRects(survivingRowEntries);
    }

    currentBlocks = [...resolvedBlocks];
    renderCardGroups(resolvedBlocks, {
      data,
      minuteTick,
      filterPoolFamily,
      animateEdits: blocksChanged,
      resetMotion,
      suppressMetricFlip: Boolean(widthChanged),
    });
    hasRenderedOnce = true;

    if (blocksChanged) {
      const nextBreakIds = new Set(
        resolvedBlocks.filter((b) => b.type === 'card_break').map((b) => b.id)
      );
      const nextGroups = groupHoverBlocksForRender(resolvedBlocks).filter(
        (g) => g.kind === 'composed'
      );
      const hasAdded = addedBlockIds && addedBlockIds.size > 0;
      const hasRemoved = removedBlockIds && removedBlockIds.size > 0;
      const isPureAdd = Boolean(hasAdded && !hasRemoved);
      const isPureSplit = Boolean(
        !hasAdded && !hasRemoved && prevBreakIds && nextBreakIds.size > prevBreakIds.size
      );
      const isCardMerge = Boolean(
        !hasAdded && prevBreakIds && nextBreakIds.size < prevBreakIds.size
      );
      const isPureReorder = Boolean(
        !hasAdded && !hasRemoved && !isPureSplit && !isCardMerge && sequenceChanged
      );
      const isInPlaceEdit = Boolean(!hasAdded && !hasRemoved && !sequenceChanged);
      const allowReflowFlip = Boolean(!widthChanged && !isPureAdd);
      const collapseUpOnly = Boolean(
        !isPureReorder && !isPureSplit && !isCardMerge && !isInPlaceEdit
      );
      const flipDurationMs = isPureSplit || isCardMerge ? 250 : 195;

      const claimedPrevCards = new Set();
      const cardBeforeMap = new Map();
      const cardAfterMap = new Map();
      const cardFlipEntries = [];
      const cardDeltaByNextIdx = new Map();
      const survivingRowEntries = [];
      const enterCardEls = [];
      const splitOutCards = [];
      const splitSourceCardEls = [];
      const mergeTargetCardEls = [];
      const enterRowEls = [];

      // Pass 1: Read ALL post-render card & row rects BEFORE writing any transform or animation class.
      for (let c = 0; c < nextGroups.length; c += 1) {
        const grp = nextGroups[c];
        const card = composedCards[c];
        if (!card) continue;
        const allNew = grp.blocks.length > 0 && grp.blocks.every((b) => addedBlockIds.has(b.id));
        if (allNew) {
          enterCardEls.push(card.el);
          continue;
        }

        let matchedPrev = null;
        for (let i = 0; i < grp.blocks.length; i += 1) {
          const cand = prevCardByBlockId.get(grp.blocks[i].id);
          if (cand && !claimedPrevCards.has(cand.cardIdx)) {
            matchedPrev = cand;
            claimedPrevCards.add(cand.cardIdx);
            break;
          }
        }

        const isSplitOutCard = Boolean(
          isPureSplit && !matchedPrev && grp.breakBeforeId && !prevBreakIds.has(grp.breakBeforeId)
        );
        if (isSplitOutCard) {
          let peelDy = -22;
          const firstBlk = grp.blocks[0];
          const firstBefore = firstBlk ? beforeRowRects?.get(firstBlk.id) : null;
          const firstEl = firstBlk ? card.refs?.getBlockElement?.(firstBlk.id) : null;
          const firstAfter = firstEl?.getBoundingClientRect?.();
          if (
            firstBefore &&
            firstAfter &&
            Number.isFinite(firstAfter.top) &&
            firstAfter.height > 0
          ) {
            const rawDy = firstBefore.top - firstAfter.top;
            if (rawDy < -2) {
              peelDy = Math.max(-64, Math.min(-10, rawDy));
            }
          }
          splitOutCards.push({ el: card.el, peelDy });
          if (c > 0 && composedCards[c - 1]?.el) {
            splitSourceCardEls.push(composedCards[c - 1].el);
          }
          // Skip child-row FLIP inside the split-out card so the whole card peels cleanly as one unit.
          continue;
        }

        if (isCardMerge && matchedPrev) {
          const absorbedFromOtherCard = grp.blocks.some((blk) => {
            const prevInfo = prevCardByBlockId.get(blk.id);
            return prevInfo && prevInfo.cardIdx !== matchedPrev.cardIdx;
          });
          if (absorbedFromOtherCard) {
            mergeTargetCardEls.push(card.el);
          }
        }

        if (matchedPrev && allowReflowFlip) {
          const nextRect = card.el?.getBoundingClientRect?.();
          if (nextRect && Number.isFinite(nextRect.top) && nextRect.height > 0) {
            const dy = matchedPrev.rect.top - nextRect.top;
            const cardWillFlip = collapseUpOnly ? dy > 0.75 : Math.abs(dy) > 0.75;
            if (cardWillFlip) {
              cardDeltaByNextIdx.set(c, { dx: 0, dy });
              cardBeforeMap.set(`next_card_${c}`, matchedPrev.rect);
              cardAfterMap.set(`next_card_${c}`, {
                left: nextRect.left,
                top: nextRect.top,
                width: nextRect.width,
                height: nextRect.height,
              });
              cardFlipEntries.push({ key: `next_card_${c}`, el: card.el });
            }
          }
        } else if (!matchedPrev && grp.breakBeforeId && !prevBreakIds.has(grp.breakBeforeId)) {
          enterCardEls.push(card.el);
        }

        for (let i = 0; i < grp.blocks.length; i += 1) {
          const blk = grp.blocks[i];
          const rowEl = card.refs?.getBlockElement?.(blk.id);
          if (!rowEl) continue;
          if (addedBlockIds.has(blk.id)) {
            enterRowEls.push(rowEl);
          } else if (allowReflowFlip) {
            survivingRowEntries.push({ key: blk.id, el: rowEl, cardIdx: c });
          }
        }
      }

      const afterRowRects =
        allowReflowFlip && beforeRowRects && beforeRowRects.size > 0 && survivingRowEntries.length > 0
          ? editMotion.captureRects(survivingRowEntries)
          : null;

      // Pass 2: Apply local enter/split/merge pulses & pre-measured vertical-only FLIPs.
      for (let i = 0; i < splitSourceCardEls.length; i += 1) {
        editMotion.pulseClass(splitSourceCardEls[i], 'is-hover-card-split-source', 260);
      }
      for (let i = 0; i < splitOutCards.length; i += 1) {
        const { el, peelDy } = splitOutCards[i];
        el?.style?.setProperty?.('--split-peel-y', `${peelDy.toFixed(1)}px`);
        editMotion.pulseClass(el, 'is-hover-card-splitting-out', 280);
      }
      for (let i = 0; i < mergeTargetCardEls.length; i += 1) {
        editMotion.pulseClass(mergeTargetCardEls[i], 'is-hover-card-merging', 300);
      }
      for (let i = 0; i < enterCardEls.length; i += 1) {
        editMotion.pulseClass(enterCardEls[i], 'is-hover-card-entering', 190);
      }
      for (let i = 0; i < enterRowEls.length; i += 1) {
        editMotion.pulseClass(enterRowEls[i], 'is-hover-row-entering', 180);
      }
      if (allowReflowFlip && cardFlipEntries.length > 0) {
        editMotion.playFlip(cardBeforeMap, cardFlipEntries, {
          afterMap: cardAfterMap,
          durationMs: flipDurationMs,
          flipClass: 'is-hover-flipping',
          lockX: true,
          onlyPositiveY: collapseUpOnly,
        });
      }
      if (allowReflowFlip && beforeRowRects && afterRowRects && afterRowRects.size > 0) {
        editMotion.playFlip(beforeRowRects, survivingRowEntries, {
          afterMap: afterRowRects,
          durationMs: flipDurationMs,
          flipClass: 'is-block-flipping',
          lockX: true,
          onlyPositiveY: collapseUpOnly,
          getParentDelta: (item) => cardDeltaByNextIdx.get(item.cardIdx) || null,
        });
      }
    }
  }

  function update(args = {}) {
    if (activeBlockDrag) {
      pendingUpdateArgs = args;
      return;
    }
    applyUpdate(args);
  }

  function pauseTickers() {
    for (const inst of panelInstances.values()) {
      inst?.refs?.pauseTicker?.();
    }
  }

  function resumeTickers() {
    for (const inst of panelInstances.values()) {
      inst?.refs?.resumeTicker?.();
    }
  }

  function getInstance(key) {
    return panelInstances.get(key) || null;
  }

  function destroy() {
    teardownActiveBlockDrag({ revert: false, flushPending: false });
    clearFlipAnimation();
    editMotion?.clear();
    settleAnimator.clear();
    clickSuppressor.clear();
    for (const inst of panelInstances.values()) {
      inst?.el?.remove?.();
      hoverCanvasReleaseInst(inst);
    }
    panelInstances.clear();
    while (composedCards.length > 0) {
      const card = composedCards.pop();
      card?.el?.remove?.();
      hoverCanvasReleaseInst(card);
    }
    activeCardCount = 0;
    currentBlocks = [];
    cachedAtomCtx = null;
  }

  if (Array.isArray(initialBlocks) && initialBlocks.length > 0) {
    applyUpdate({ blocks: initialBlocks, data: null });
  } else if (Array.isArray(initialModuleKeys) && initialModuleKeys.length > 0) {
    applyUpdate({ moduleKeys: initialModuleKeys, data: null });
  }

  return {
    update,
    pauseTickers,
    resumeTickers,
    getInstance,
    getActiveKeys: () => currentBlocks.filter((b) => b.type !== 'card_break').map((b) => b.type),
    getActiveBlocks: () => [...currentBlocks],
    destroy,
  };
}
