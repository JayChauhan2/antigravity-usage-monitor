/**
 * @fileoverview 2D cross-bar drag-and-drop engine for the Mount & Bar dual-row preview
 * (`capsuleBarZoneDrag.js`). Supports dragging individual metric slots, the multi-session
 * badge, or an entire zone capsule group across Top Bar and all 7 Antigravity 2.39.0
 * composer bottom-bar drop gaps, with live intra-zone permutation animations, cross-zone
 * insertion parting, horizontal edge auto-scroll, and canonical mount settings derivation.
 */

import {
  COMPOSER_MOUNT_ZONES,
  deriveMountSettingsFromItemZones,
  isComposerMountZone,
  normalizeTopbarCapsuleSlots,
} from '../../../shared/settings-normalization.mjs';
import {
  areSlotListsEqual,
  computeLinearPermutationLayout,
  hitTestLinearCenter,
  measureLinearMetrics,
  setTranslate3d,
} from '../../core/drag.js';
import { h, patchClasses } from '../../core/domPatch.js';

function areZoneMapsEqual(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Pure transition calculator: moves a single metric slot, the `multi` badge, or a whole zone
 * group into `targetZoneId` (at optional `insertIndexInZone`), returning the next canonical
 * `{ topbarCapsuleSlots, capsuleItemZones, windowMountMode, enableWindowOverlay }` payload.
 */
export function computeNextZoneLayout({
  itemKind,
  itemKey = '',
  sourceZoneId = 'topbar',
  targetZoneId = 'topbar',
  insertIndexInZone = null,
  currentSlots = [],
  currentZonesByKey = {},
  currentMountMode = 'dual',
  currentPersistedZones = {},
  includeMulti = true,
  fallbackZone = 'topbar',
}) {
  const normalizedSlots = normalizeTopbarCapsuleSlots(currentSlots);
  const nextZonesByKey = { ...currentZonesByKey };
  let nextSlots = [...normalizedSlots];

  if (itemKind === 'multi') {
    nextZonesByKey.multi = targetZoneId;
  } else if (itemKind === 'slot' && itemKey && normalizedSlots.includes(itemKey)) {
    nextZonesByKey[itemKey] = targetZoneId;
    const otherInTarget = normalizedSlots.filter(
      (k) => k !== itemKey && (nextZonesByKey[k] || fallbackZone) === targetZoneId
    );
    if (otherInTarget.length > 0) {
      const clampedIdx = Math.max(
        0,
        Math.min(
          otherInTarget.length,
          insertIndexInZone == null ? otherInTarget.length : Number(insertIndexInZone)
        )
      );
      const withoutMoved = normalizedSlots.filter((k) => k !== itemKey);
      if (clampedIdx < otherInTarget.length) {
        const beforeKey = otherInTarget[clampedIdx];
        const anchorIdx = withoutMoved.indexOf(beforeKey);
        if (anchorIdx >= 0) {
          withoutMoved.splice(anchorIdx, 0, itemKey);
        } else {
          withoutMoved.push(itemKey);
        }
      } else {
        const afterKey = otherInTarget[otherInTarget.length - 1];
        const anchorIdx = withoutMoved.indexOf(afterKey);
        if (anchorIdx >= 0) {
          withoutMoved.splice(anchorIdx + 1, 0, itemKey);
        } else {
          withoutMoved.push(itemKey);
        }
      }
      nextSlots = withoutMoved;
    }
  } else if (itemKind === 'group') {
    if (includeMulti && (nextZonesByKey.multi || fallbackZone) === sourceZoneId) {
      nextZonesByKey.multi = targetZoneId;
    }
    for (const slotKey of normalizedSlots) {
      if ((nextZonesByKey[slotKey] || fallbackZone) === sourceZoneId) {
        nextZonesByKey[slotKey] = targetZoneId;
      }
    }
  }

  const derived = deriveMountSettingsFromItemZones(nextZonesByKey, nextSlots, {
    includeMulti,
    fallbackZone,
  });

  const changed =
    !areSlotListsEqual(normalizedSlots, nextSlots) ||
    derived.windowMountMode !== currentMountMode ||
    !areZoneMapsEqual(currentPersistedZones || {}, derived.capsuleItemZones);

  return {
    changed,
    topbarCapsuleSlots: nextSlots,
    windowMountMode: derived.windowMountMode,
    enableWindowOverlay: derived.enableWindowOverlay,
    capsuleItemZones: derived.capsuleItemZones,
    nextZonesByKey,
  };
}

function resolveZoneContainerShift(baseline) {
  if (!baseline?.hasContainerRect) return 0;
  const cr = baseline.containerEl?.getBoundingClientRect?.();
  if (!cr || !Number.isFinite(cr.left) || !(cr.width > 0)) return 0;
  return cr.left - baseline.containerStartLeft;
}

/**
 * Hit-test pointer `(clientX, clientY)` against the stacked Top Bar & Composer Bottom Bar
 * preview rows and all 7 composer drop gaps. Uses frozen untransformed slot baselines when
 * available so live `translate3d` slot animations never cause hit-test oscillation.
 */
export function hitTestZoneDropTarget(
  clientX,
  clientY,
  {
    topbarRowEl,
    composerRowEl,
    zoneElementsById,
    getZoneSlotEls,
    excludeSlotEl = null,
    initialZoneId = 'topbar',
    baselinesByZone = null,
    startX = null,
    grabOffsetX = 0,
  }
) {
  const topRect = topbarRowEl?.getBoundingClientRect?.() || null;
  const compRect = composerRowEl?.getBoundingClientRect?.() || null;
  const hasTop = Boolean(topRect && topRect.height > 0);
  const hasComp = Boolean(compRect && compRect.height > 0);
  const hasStackedGeometry = Boolean(hasTop && hasComp && compRect.top >= topRect.bottom - 4);

  let inComposerRow = isComposerMountZone(initialZoneId);
  if (hasStackedGeometry) {
    const midY = (topRect.bottom + compRect.top) * 0.5;
    inComposerRow = clientY >= midY;
  } else if (hasComp && !hasTop) {
    inComposerRow = true;
  } else if (hasTop && !hasComp) {
    inComposerRow = false;
  }

  let bestZoneId = 'topbar';
  if (inComposerRow) {
    let bestDist = Infinity;
    let bestCenterDist = Infinity;
    bestZoneId = isComposerMountZone(initialZoneId) ? initialZoneId : 'composer_right_start';

    if (hasStackedGeometry || !hasTop) {
      for (const zoneId of COMPOSER_MOUNT_ZONES) {
        const el = zoneElementsById.get(zoneId);
        const r = el?.getBoundingClientRect?.();
        if (!r || (r.width === 0 && r.height === 0 && r.left === 0 && r.right === 0)) continue;
        const expandedLeft = r.left - 6;
        const expandedRight = r.right + 6;
        const dist =
          clientX < expandedLeft
            ? expandedLeft - clientX
            : clientX > expandedRight
              ? clientX - expandedRight
              : 0;
        const centerX = (r.left + r.right) * 0.5;
        const centerDist = Math.abs(clientX - centerX);
        if (dist < bestDist - 0.5 || (Math.abs(dist - bestDist) <= 0.5 && centerDist < bestCenterDist)) {
          bestDist = dist;
          bestCenterDist = centerDist;
          bestZoneId = zoneId;
        }
      }
    }
  }

  const baseline = baselinesByZone?.get?.(bestZoneId) || null;
  if (baseline && baseline.hasRealGeometry) {
    const containerShift = resolveZoneContainerShift(baseline);
    if (bestZoneId === initialZoneId && baseline.startLocalIdx >= 0) {
      const effectiveStartX = Number.isFinite(startX)
        ? startX
        : baseline.metrics[baseline.startLocalIdx].center;
      const rawDelta = clientX - effectiveStartX - containerShift;
      const insertIndex = hitTestLinearCenter(
        baseline.metrics,
        baseline.startLocalIdx,
        rawDelta
      );
      return {
        zoneId: bestZoneId,
        insertIndex,
        isComposer: isComposerMountZone(bestZoneId),
      };
    }

    if (bestZoneId !== initialZoneId && baseline.metrics.length > 0) {
      const probeX = clientX - grabOffsetX;
      let insertIndex = baseline.metrics.length;
      for (let i = 0; i < baseline.metrics.length; i += 1) {
        if (probeX < baseline.metrics[i].center + containerShift) {
          insertIndex = i;
          break;
        }
      }
      return {
        zoneId: bestZoneId,
        insertIndex,
        isComposer: isComposerMountZone(bestZoneId),
      };
    }
  }

  const slotEls = (typeof getZoneSlotEls === 'function' ? getZoneSlotEls(bestZoneId) : []) || [];
  const siblingEls = slotEls.filter((el) => el && el !== excludeSlotEl && !el.hasAttribute?.('hidden'));
  let insertIndex = siblingEls.length;
  let measuredAny = false;
  for (let i = 0; i < siblingEls.length; i += 1) {
    const r = siblingEls[i].getBoundingClientRect?.();
    if (!r || !(r.width > 0)) continue;
    measuredAny = true;
    const centerX = r.left + r.width * 0.5;
    if (clientX < centerX) {
      insertIndex = i;
      break;
    }
  }
  if (!measuredAny && bestZoneId === initialZoneId && excludeSlotEl) {
    const origIdx = slotEls.indexOf(excludeSlotEl);
    if (origIdx >= 0) {
      insertIndex = origIdx;
    }
  }

  return {
    zoneId: bestZoneId,
    insertIndex,
    isComposer: isComposerMountZone(bestZoneId),
  };
}

function buildDragGhostNode(originEl, ghostLabelText = '') {
  const ghost = h('div', { className: 'preview-zone-drag-ghost', 'aria-hidden': 'true' });
  if (ghostLabelText) {
    ghost.appendChild(h('span', { className: 'preview-zone-ghost-text', text: ghostLabelText }));
    return ghost;
  }
  if (originEl && typeof originEl.cloneNode === 'function') {
    const clone = originEl.cloneNode(true);
    if (clone?.classList) {
      clone.classList.remove(
        'is-drag-origin',
        'is-drag-placeholder',
        'is-drag-sibling',
        'is-dragging',
        'is-settling',
        'is-canvas-menu-open'
      );
    }
    if (clone?.style) {
      clone.style.transform = '';
      clone.style.transition = '';
    }
    ghost.appendChild(clone);
    return ghost;
  }
  const text = String(originEl?.textContent || '').trim();
  ghost.appendChild(h('span', { className: 'preview-zone-ghost-text', text }));
  return ghost;
}

const CROSS_ZONE_PART_PX = 5;
const AUTO_SCROLL_EDGE_PX = 26;

/**
 * Starts a pointer-driven 2D cross-bar drag session. Distinguishes a click/tap (< threshold)
 * from a real drag so existing click-to-edit slot & multi-badge menus keep working cleanly,
 * while driving real-time intra-zone slot permutation and cross-zone parting animations.
 */
export function startCapsuleZoneDrag(
  pointerDownEvent,
  {
    hostBarEl,
    topbarRowEl,
    composerRowEl,
    topbarScrollEl = null,
    composerScrollEl = null,
    zoneElementsById,
    getZoneSlotEls,
    getZoneLayout = null,
    itemKind = 'slot',
    originEl,
    originEls = null,
    excludeSlotEl = null,
    ghostLabelText = '',
    initialZoneId = 'topbar',
    threshold = 4,
    onDragStart = null,
    onTargetChange = null,
    onTap = null,
    onDrop = null,
    onCancel = null,
  }
) {
  const startX = Number(pointerDownEvent?.clientX || 0);
  const startY = Number(pointerDownEvent?.clientY || 0);
  const markedOriginEls =
    Array.isArray(originEls) && originEls.length > 0
      ? originEls.filter(Boolean)
      : originEl
        ? [originEl]
        : [];
  const sourceZoneEl = zoneElementsById?.get?.(initialZoneId) || null;
  const preActivateOriginRect = originEl?.getBoundingClientRect?.() || null;

  let moved = false;
  let active = true;
  let ghostEl = null;
  let ghostAnchorX = 28;
  let ghostAnchorY = 14;
  let grabOffsetX = 0;
  let lastClientX = startX;
  let lastClientY = startY;
  let autoScrollRaf = null;
  let activeTargetEl = null;
  const baselinesByZone = new Map();
  let currentTarget = {
    zoneId: initialZoneId,
    insertIndex: null,
    isComposer: isComposerMountZone(initialZoneId),
  };

  function stopAutoScroll() {
    if (autoScrollRaf != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(autoScrollRaf);
    }
    autoScrollRaf = null;
  }

  function clearActiveHighlight() {
    if (activeTargetEl) {
      patchClasses(activeTargetEl, { 'is-drop-active': false });
      activeTargetEl = null;
    }
  }

  function captureZoneSlotBaselines() {
    baselinesByZone.clear();
    if (itemKind !== 'slot') return;
    const zoneIds = zoneElementsById ? Array.from(zoneElementsById.keys()) : [];
    for (const zoneId of zoneIds) {
      const desc =
        typeof getZoneLayout === 'function'
          ? getZoneLayout(zoneId)
          : {
              containerEl: zoneElementsById.get(zoneId) || null,
              slotEls: (typeof getZoneSlotEls === 'function' ? getZoneSlotEls(zoneId) : []) || [],
              sepEls: [],
            };
      const slotEls = (desc?.slotEls || []).filter((el) => el && !el.hasAttribute?.('hidden'));
      if (slotEls.length === 0) continue;
      const sepEls = (desc?.sepEls || []).filter((el) => el && !el.hasAttribute?.('hidden'));
      const hasRealGeometry = slotEls.some((el) => {
        const r = el?.getBoundingClientRect?.();
        return Boolean(r && Number.isFinite(r.width) && r.width > 0);
      });
      const { metrics, gap } = measureLinearMetrics(slotEls, 'x', 54, 15);
      const sepMetrics = sepEls.map((sepEl, idx) => {
        const sr = sepEl?.getBoundingClientRect?.();
        const ok = Boolean(sr && Number.isFinite(sr.width) && sr.width > 0);
        const fallbackLeft = metrics[idx] ? metrics[idx].end + gap * 0.5 : 0;
        return {
          left: ok ? sr.left : fallbackLeft,
          width: ok ? sr.width : 1,
        };
      });
      const cr = desc?.containerEl?.getBoundingClientRect?.();
      const hasContainerRect = Boolean(cr && Number.isFinite(cr.width) && cr.width > 0);
      const startLocalIdx =
        zoneId === initialZoneId && excludeSlotEl ? slotEls.indexOf(excludeSlotEl) : -1;

      if (zoneId === initialZoneId && startLocalIdx >= 0 && hasRealGeometry) {
        grabOffsetX = startX - metrics[startLocalIdx].center;
      }

      for (let i = 0; i < slotEls.length; i += 1) {
        const isOrigin = slotEls[i] === excludeSlotEl;
        patchClasses(slotEls[i], {
          'is-drag-sibling': !isOrigin,
          'is-drag-placeholder': isOrigin,
        });
      }
      for (const sepEl of sepEls) {
        patchClasses(sepEl, { 'is-drag-sep': true });
      }

      baselinesByZone.set(zoneId, {
        zoneId,
        containerEl: desc?.containerEl || null,
        hasContainerRect,
        containerStartLeft: hasContainerRect ? cr.left : 0,
        slotEls,
        sepEls,
        metrics,
        gap,
        sepMetrics,
        hasRealGeometry,
        startLocalIdx,
      });
    }
  }

  function applyLiveSlotDisplacements(nextTarget) {
    if (itemKind !== 'slot' || baselinesByZone.size === 0) return;

    for (const [zoneId, baseline] of baselinesByZone.entries()) {
      const { slotEls, sepEls, metrics, gap, sepMetrics, hasRealGeometry, startLocalIdx } = baseline;

      if (
        zoneId === nextTarget.zoneId &&
        zoneId === initialZoneId &&
        hasRealGeometry &&
        slotEls.length >= 2 &&
        startLocalIdx >= 0
      ) {
        const targetIdx = Math.max(
          0,
          Math.min(
            slotEls.length - 1,
            nextTarget.insertIndex == null ? startLocalIdx : Number(nextTarget.insertIndex)
          )
        );
        const layout = computeLinearPermutationLayout(metrics, gap, startLocalIdx, targetIdx);
        for (let orig = 0; orig < slotEls.length; orig += 1) {
          setTranslate3d(slotEls[orig], layout.targetStartByOrig[orig] - metrics[orig].start, 0);
        }
        for (let s = 0; s < sepEls.length; s += 1) {
          if (!sepMetrics[s]) continue;
          const leftOrig = layout.perm[s];
          const desiredSepLeft =
            layout.targetStartByOrig[leftOrig] +
            metrics[leftOrig].size +
            (gap - (sepMetrics[s].width || 1)) * 0.5;
          setTranslate3d(sepEls[s], desiredSepLeft - sepMetrics[s].left, 0);
        }
        if (excludeSlotEl) {
          patchClasses(excludeSlotEl, { 'is-placeholder-active': true });
        }
        continue;
      }

      if (
        zoneId === nextTarget.zoneId &&
        zoneId !== initialZoneId &&
        hasRealGeometry &&
        slotEls.length >= 1
      ) {
        const count = slotEls.length;
        const ins = Math.max(
          0,
          Math.min(count, nextTarget.insertIndex == null ? count : Number(nextTarget.insertIndex))
        );
        for (let i = 0; i < count; i += 1) {
          const shift =
            ins <= 0
              ? CROSS_ZONE_PART_PX
              : ins >= count
                ? -CROSS_ZONE_PART_PX
                : i < ins
                  ? -CROSS_ZONE_PART_PX
                  : CROSS_ZONE_PART_PX;
          setTranslate3d(slotEls[i], shift, 0);
        }
        for (let s = 0; s < sepEls.length; s += 1) {
          const sepShift =
            ins <= 0
              ? CROSS_ZONE_PART_PX
              : ins >= count
                ? -CROSS_ZONE_PART_PX
                : s < ins - 1
                  ? -CROSS_ZONE_PART_PX
                  : s >= ins
                    ? CROSS_ZONE_PART_PX
                    : 0;
          setTranslate3d(sepEls[s], sepShift, 0);
        }
        continue;
      }

      for (const slotEl of slotEls) {
        setTranslate3d(slotEl, 0, 0);
      }
      for (const sepEl of sepEls) {
        setTranslate3d(sepEl, 0, 0);
      }
      if (zoneId === initialZoneId && excludeSlotEl) {
        patchClasses(excludeSlotEl, { 'is-placeholder-active': false });
      }
    }
  }

  function applyTargetVisuals(nextTarget) {
    const targetEl = zoneElementsById.get(nextTarget.zoneId) || null;
    if (activeTargetEl !== targetEl) {
      clearActiveHighlight();
      activeTargetEl = targetEl;
      if (activeTargetEl) {
        patchClasses(activeTargetEl, { 'is-drop-active': true });
      }
    }
    if (ghostEl) {
      patchClasses(ghostEl, { 'is-composer-ghost': Boolean(nextTarget.isComposer) });
    }
    patchClasses(hostBarEl, {
      'is-drop-hover-composer': Boolean(nextTarget.isComposer),
      'is-drop-hover-topbar': !nextTarget.isComposer,
    });
    applyLiveSlotDisplacements(nextTarget);
  }

  function clearBaselineTransforms() {
    for (const baseline of baselinesByZone.values()) {
      for (const slotEl of baseline.slotEls) {
        patchClasses(slotEl, {
          'is-drag-sibling': false,
          'is-drag-placeholder': false,
          'is-placeholder-active': false,
        });
        if (slotEl?.style) {
          slotEl.style.transition = '';
          slotEl.style.transform = '';
        }
      }
      for (const sepEl of baseline.sepEls) {
        patchClasses(sepEl, { 'is-drag-sep': false });
        if (sepEl?.style) {
          sepEl.style.transition = '';
          sepEl.style.transform = '';
        }
      }
    }
    baselinesByZone.clear();
  }

  function cleanupDom() {
    stopAutoScroll();
    document.removeEventListener?.('pointermove', onPointerMove);
    document.removeEventListener?.('pointerup', onPointerUp);
    document.removeEventListener?.('pointercancel', onPointerCancel);
    document.removeEventListener?.('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('blur', onWindowBlur);
    }
    clearActiveHighlight();
    clearBaselineTransforms();
    if (sourceZoneEl) {
      patchClasses(sourceZoneEl, { 'is-drag-source-zone': false });
    }
    if (ghostEl) {
      ghostEl.remove?.();
      ghostEl = null;
    }
    patchClasses(hostBarEl, {
      'is-dragging-capsule': false,
      'is-zone-dragging': false,
      'is-drop-hover-composer': false,
      'is-drop-hover-topbar': false,
    });
    for (const el of markedOriginEls) {
      patchClasses(el, { 'is-drag-origin': false });
    }
  }

  function cancel(silent = false) {
    if (!active) return;
    active = false;
    cleanupDom();
    if (!silent) {
      onCancel?.();
    }
  }

  function updateDropTargetAt(cx, cy) {
    const nextTarget = hitTestZoneDropTarget(cx, cy, {
      topbarRowEl,
      composerRowEl,
      zoneElementsById,
      getZoneSlotEls,
      excludeSlotEl,
      initialZoneId,
      baselinesByZone,
      startX,
      grabOffsetX,
    });
    const changed =
      nextTarget.zoneId !== currentTarget.zoneId ||
      nextTarget.insertIndex !== currentTarget.insertIndex;
    currentTarget = nextTarget;
    applyTargetVisuals(nextTarget);
    if (changed) {
      onTargetChange?.(nextTarget);
    }
  }

  function resolveActiveScrollContainer() {
    const candidate = currentTarget.isComposer ? composerScrollEl : topbarScrollEl;
    if (
      candidate &&
      typeof candidate.scrollWidth === 'number' &&
      typeof candidate.clientWidth === 'number' &&
      candidate.scrollWidth > candidate.clientWidth + 2
    ) {
      return candidate;
    }
    return null;
  }

  function tickAutoScroll() {
    autoScrollRaf = null;
    if (!active || !moved) return;
    const sc = resolveActiveScrollContainer();
    const r = sc?.getBoundingClientRect?.();
    if (!r || !(r.width > 0)) return;
    let step = 0;
    if (lastClientX < r.left + AUTO_SCROLL_EDGE_PX) {
      const ratio = Math.min(1, (r.left + AUTO_SCROLL_EDGE_PX - lastClientX) / AUTO_SCROLL_EDGE_PX);
      step = -Math.ceil(3 + ratio * 7);
    } else if (lastClientX > r.right - AUTO_SCROLL_EDGE_PX) {
      const ratio = Math.min(1, (lastClientX - (r.right - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
      step = Math.ceil(3 + ratio * 7);
    }
    if (step !== 0) {
      const prev = sc.scrollLeft;
      sc.scrollLeft = prev + step;
      if (sc.scrollLeft !== prev) {
        updateDropTargetAt(lastClientX, lastClientY);
        if (typeof requestAnimationFrame === 'function') {
          autoScrollRaf = requestAnimationFrame(tickAutoScroll);
        }
      }
    }
  }

  function scheduleAutoScrollCheck() {
    if (!active || !moved || autoScrollRaf != null || typeof requestAnimationFrame !== 'function') {
      return;
    }
    const sc = resolveActiveScrollContainer();
    const r = sc?.getBoundingClientRect?.();
    if (!r || !(r.width > 0)) return;
    if (lastClientX < r.left + AUTO_SCROLL_EDGE_PX || lastClientX > r.right - AUTO_SCROLL_EDGE_PX) {
      autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    }
  }

  function activateDrag(clientX, clientY) {
    moved = true;
    onDragStart?.();
    patchClasses(hostBarEl, {
      'is-dragging-capsule': true,
      'is-zone-dragging': true,
    });
    if (sourceZoneEl) {
      patchClasses(sourceZoneEl, { 'is-drag-source-zone': true });
    }
    for (const el of markedOriginEls) {
      patchClasses(el, { 'is-drag-origin': true });
    }
    captureZoneSlotBaselines();

    const ghostParent = hostBarEl?.getRootNode?.() || document.body;
    const mountParent =
      ghostParent && ghostParent !== document && typeof ghostParent.appendChild === 'function'
        ? ghostParent
        : document.body || hostBarEl;
    if (mountParent && typeof mountParent.appendChild === 'function') {
      ghostEl = buildDragGhostNode(originEl, ghostLabelText);
      mountParent.appendChild(ghostEl);
      const gr = ghostEl.getBoundingClientRect?.();
      if (gr && gr.width > 0 && gr.height > 0) {
        ghostAnchorX = gr.width * 0.5;
        ghostAnchorY = gr.height * 0.5;
        if (
          itemKind !== 'group' &&
          preActivateOriginRect &&
          preActivateOriginRect.width > 0 &&
          preActivateOriginRect.height > 0
        ) {
          const naturalGhostLeft =
            preActivateOriginRect.left - (gr.width - preActivateOriginRect.width) * 0.5;
          const naturalGhostTop =
            preActivateOriginRect.top - (gr.height - preActivateOriginRect.height) * 0.5;
          ghostAnchorX = Math.max(6, Math.min(gr.width - 6, startX - naturalGhostLeft));
          ghostAnchorY = Math.max(4, Math.min(gr.height - 4, startY - naturalGhostTop));
        }
      }
      setTranslate3d(ghostEl, clientX - ghostAnchorX, clientY - ghostAnchorY, ' scale(1.03)');
    }
  }

  function onPointerMove(e) {
    if (!active) return;
    const cx = Number(e?.clientX ?? startX);
    const cy = Number(e?.clientY ?? startY);
    lastClientX = cx;
    lastClientY = cy;
    if (!moved) {
      const dist = Math.hypot(cx - startX, cy - startY);
      if (dist < threshold) return;
      activateDrag(cx, cy);
    }
    e?.preventDefault?.();
    if (ghostEl) {
      setTranslate3d(ghostEl, cx - ghostAnchorX, cy - ghostAnchorY, ' scale(1.03)');
    }
    updateDropTargetAt(cx, cy);
    scheduleAutoScrollCheck();
  }

  function onPointerUp(e) {
    if (!active) return;
    const wasMoved = moved;
    if (wasMoved && e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      lastClientX = Number(e.clientX);
      lastClientY = Number(e.clientY);
      currentTarget = hitTestZoneDropTarget(lastClientX, lastClientY, {
        topbarRowEl,
        composerRowEl,
        zoneElementsById,
        getZoneSlotEls,
        excludeSlotEl,
        initialZoneId,
        baselinesByZone,
        startX,
        grabOffsetX,
      });
    }
    let ghostCenter = null;
    if (wasMoved && ghostEl) {
      const gr = ghostEl.getBoundingClientRect?.();
      if (gr && gr.width > 0 && gr.height > 0) {
        ghostCenter = {
          x: gr.left + gr.width * 0.5,
          y: gr.top + gr.height * 0.5,
        };
      }
    }
    const finalTarget = { ...currentTarget, ghostCenter };
    active = false;
    cleanupDom();
    if (!wasMoved) {
      onTap?.();
    } else {
      onDrop?.(finalTarget);
    }
  }

  function onPointerCancel() {
    cancel(false);
  }

  function onKeyDown(e) {
    if (e?.key === 'Escape') {
      e?.preventDefault?.();
      cancel(false);
    }
  }

  function onWindowBlur() {
    cancel(false);
  }

  document.addEventListener?.('pointermove', onPointerMove);
  document.addEventListener?.('pointerup', onPointerUp);
  document.addEventListener?.('pointercancel', onPointerCancel);
  document.addEventListener?.('keydown', onKeyDown);
  if (typeof window !== 'undefined') {
    window.addEventListener?.('blur', onWindowBlur);
  }

  return {
    cancel,
    isMoved: () => moved,
    getTarget: () => currentTarget,
  };
}
