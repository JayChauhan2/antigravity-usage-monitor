/**
 * @fileoverview Multi-zone live overlay host manager (overlayZoneManager.js).
 *
 * Keeps the default single-zone path strictly on the single `#ag-usage-monitor-capsule` host
 * (zero extra DOM nodes), and lazily spawns lightweight satellite Shadow Hosts sharing the
 * same adopted CSSStyleSheet whenever capsule slots or the multi-session trigger are split
 * across the Top Bar and Antigravity composer bottom-bar zones.
 */

import {
  groupCapsuleItemsByZone,
  isComposerMountZone,
  normalizeTopbarCapsuleSlots,
} from '../../../../shared/settings-normalization.mjs';
import { h, isEventInside, patchAttr, patchClasses } from '../../../core/domPatch.js';
import { t } from '../../../i18n/index.js';
import {
  OVERLAY_HOST_ATTR,
  attachShadowStyles,
  isIdeExtensionChatFrame,
} from '../overlayHostAnchors.js';

function attachOverlayHostEventGuards(hostEl) {
  hostEl.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
  hostEl.addEventListener?.('click', (e) => e.stopPropagation?.());
  hostEl.addEventListener?.('keydown', (e) => {
    if (e?.key !== 'Escape') {
      e.stopPropagation?.();
    }
  });
}

function syncOrderedChildren(parent, desiredChildren) {
  if (!parent) return;
  let alreadySynced = true;
  const curChildren = parent.children || parent.childNodes || [];
  if (curChildren.length !== desiredChildren.length) {
    alreadySynced = false;
  } else {
    for (let i = 0; i < desiredChildren.length; i += 1) {
      if (curChildren[i] !== desiredChildren[i]) {
        alreadySynced = false;
        break;
      }
    }
  }
  if (alreadySynced) return;
  for (let i = 0; i < desiredChildren.length; i += 1) {
    const child = desiredChildren[i];
    if (!child) continue;
    const currentAtIdx = (parent.children || parent.childNodes || [])[i] || null;
    if (currentAtIdx === child) continue;
    if (currentAtIdx && typeof parent.insertBefore === 'function') {
      parent.insertBefore(child, currentAtIdx);
    } else {
      parent.appendChild(child);
    }
  }
}

export function createOverlayZoneManager({
  capsuleHost,
  capsuleShadow,
  capsuleBtn,
  multiBtn,
  topbarUpdateBtn,
  updateDot,
  capsuleSlots,
  capsuleSeps,
  stylesCss,
  onCapsuleClick,
  onCapsuleContextmenu,
  onCapsuleMouseenter,
  onCapsuleMouseleave,
  onHostsTopologyChanged = null,
}) {
  patchAttr(capsuleHost, OVERLAY_HOST_ATTR, '1');

  const satellites = new Map();
  let activeEntries = [
    {
      zoneId: 'topbar',
      host: capsuleHost,
      shadow: capsuleShadow,
      capsuleBtn,
      seps: capsuleSeps,
      hasMulti: true,
      slotIndices: [0, 1, 2],
      isPrimary: true,
      isUpdateOwner: true,
    },
  ];
  let activeTriggerBtn = capsuleBtn;
  let lastTopologySig = '';

  function createSatelliteEntry(zoneId) {
    const host = document.createElement('div');
    host.className = 'wm-capsule-host wm-zone-satellite';
    host.setAttribute(OVERLAY_HOST_ATTR, '1');
    host.setAttribute('data-zone-id', zoneId);
    host.setAttribute('data-dock', isComposerMountZone(zoneId) ? 'composer' : 'flow');
    host.setAttribute('data-layout', 'wide');
    attachOverlayHostEventGuards(host);

    const shadow = host.attachShadow({ mode: 'open' });
    attachShadowStyles(shadow, stylesCss, { slimCapsule: true });

    const seps = [
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
    ];

    const satBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-capsule-btn',
        'aria-label': t('capsule.ariaMonitor'),
        'aria-expanded': 'false',
        onClick: (e) => {
          setActiveTriggerButton(satBtn);
          onCapsuleClick?.(e, satBtn);
        },
        onContextmenu: (e) => {
          onCapsuleContextmenu?.(e, satBtn);
        },
        onMouseenter: (e) => {
          setActiveTriggerButton(satBtn);
          onCapsuleMouseenter?.(e, satBtn);
        },
        onMouseleave: (e) => {
          onCapsuleMouseleave?.(e, satBtn);
        },
      },
      []
    );
    shadow.appendChild(satBtn);

    return {
      zoneId,
      host,
      shadow,
      capsuleBtn: satBtn,
      seps,
      isPrimary: false,
    };
  }

  function removeSatellite(zoneId) {
    const sat = satellites.get(zoneId);
    if (!sat) return;
    sat.host.remove?.();
    satellites.delete(zoneId);
  }

  function setActiveTriggerButton(btn) {
    if (btn && activeEntries.some((entry) => entry.capsuleBtn === btn)) {
      activeTriggerBtn = btn;
    }
  }

  function getActiveTriggerEntry() {
    const matched = activeEntries.find(
      (entry) => entry.capsuleBtn === activeTriggerBtn && !entry.capsuleBtn.hasAttribute('hidden')
    );
    if (matched) return matched;
    const firstVisible = activeEntries.find((entry) => !entry.capsuleBtn.hasAttribute('hidden'));
    return firstVisible || activeEntries[0] || null;
  }

  function getActiveTriggerButton() {
    return getActiveTriggerEntry()?.capsuleBtn || capsuleBtn;
  }

  function getActiveTriggerHost() {
    return getActiveTriggerEntry()?.host || capsuleHost;
  }

  function getMultiEntry() {
    return (
      activeEntries.find((entry) => entry.hasMulti) ||
      activeEntries.find((entry) => entry.isPrimary) ||
      activeEntries[0] ||
      null
    );
  }

  function getMultiHost() {
    return getMultiEntry()?.host || capsuleHost;
  }

  function getEntryForSlotEl(slotEl) {
    if (!slotEl) return null;
    for (const entry of activeEntries) {
      if (entry.capsuleBtn === slotEl.parentNode || entry.capsuleBtn?.contains?.(slotEl)) {
        return entry;
      }
    }
    return null;
  }

  function getEntryForButton(btn) {
    if (!btn) return null;
    return activeEntries.find((entry) => entry.capsuleBtn === btn) || null;
  }

  function getAllEntries() {
    return activeEntries;
  }

  function getAllHosts() {
    return activeEntries.map((entry) => entry.host);
  }

  function getAllCapsuleButtons() {
    return activeEntries.map((entry) => entry.capsuleBtn);
  }

  function isEventInsideAnyHost(e) {
    for (const entry of activeEntries) {
      if (isEventInside(e, entry.host)) return true;
    }
    return false;
  }

  function isNodeManagedHost(node) {
    if (!node) return false;
    for (const entry of activeEntries) {
      if (entry.host === node) return true;
    }
    return false;
  }

  function syncPopoverOpenState(popoverOpen) {
    const open = Boolean(popoverOpen);
    const triggerBtn = getActiveTriggerButton();
    for (const entry of activeEntries) {
      const isTrigger = open && entry.capsuleBtn === triggerBtn;
      patchClasses(entry.capsuleBtn, { 'is-open': isTrigger });
      patchAttr(entry.capsuleBtn, 'aria-expanded', isTrigger ? 'true' : 'false');
    }
  }

  function refreshLocale() {
    const ariaMonitor = t('capsule.ariaMonitor');
    for (const entry of activeEntries) {
      patchAttr(entry.capsuleBtn, 'aria-label', ariaMonitor);
    }
  }

  function resolveEffectiveZones(settings, options = undefined) {
    const slotKeys = normalizeTopbarCapsuleSlots(
      options?.slotKeys !== undefined ? options.slotKeys : settings?.topbarCapsuleSlots
    );
    const showMulti = Boolean(options?.showMulti);
    const mountMode = options?.mountMode || settings?.windowMountMode || 'dual';
    const forceZone = options?.forceZone || null;
    const composerAvailable = options?.composerAvailable !== false;
    const inChatFrame = isIdeExtensionChatFrame();

    const grouped = groupCapsuleItemsByZone(settings, {
      mountMode,
      forceZone,
      slots: slotKeys,
      includeMulti: showMulti,
    });

    let orderedZones = grouped.orderedZones;
    if (inChatFrame) {
      orderedZones = orderedZones.filter((z) => isComposerMountZone(z.zoneId));
    } else if (!composerAvailable && orderedZones.some((z) => isComposerMountZone(z.zoneId))) {
      // If composer DOM is temporarily absent on a desktop page, keep items visible on topbar fallback
      orderedZones = [
        {
          zoneId: 'topbar',
          hasMulti: showMulti,
          slots: [...slotKeys],
        },
      ];
    }

    if (orderedZones.length === 0) {
      if (inChatFrame) {
        return { slotKeys, orderedZones: [], grouped, isEmptyForFrame: true };
      }
      orderedZones = [
        {
          zoneId: grouped.fallbackZone,
          hasMulti: showMulti,
          slots: [...slotKeys],
        },
      ];
    }

    return { slotKeys, orderedZones, grouped, isEmptyForFrame: false };
  }

  function syncLayout(settings, options = undefined) {
    const showMulti = Boolean(options?.showMulti);
    const isRunning = Boolean(options?.isRunning);
    const isSlotHoverMode = Boolean(options?.isSlotHoverMode);
    const showUpdatePrompt = Boolean(options?.showUpdatePrompt);
    const popoverOpen = Boolean(options?.popoverOpen);

    const { slotKeys, orderedZones, isEmptyForFrame } = resolveEffectiveZones(settings, options);
    const slotKeyToIndex = new Map();
    for (let i = 0; i < slotKeys.length; i += 1) {
      slotKeyToIndex.set(slotKeys[i], i);
    }

    const primaryBucket =
      orderedZones.find((b) => b.zoneId === 'topbar') ||
      orderedZones[0] || {
        zoneId: isIdeExtensionChatFrame() ? 'composer_right_start' : 'topbar',
        hasMulti: false,
        slots: [],
      };
    const updateOwnerZoneId =
      orderedZones.find((b) => b.zoneId === 'topbar')?.zoneId || primaryBucket.zoneId;

    const neededSatelliteIds = new Set();
    for (const bucket of orderedZones) {
      if (bucket.zoneId !== primaryBucket.zoneId) {
        neededSatelliteIds.add(bucket.zoneId);
      }
    }

    let topologyChanged = false;
    for (const zoneId of Array.from(satellites.keys())) {
      if (!neededSatelliteIds.has(zoneId)) {
        removeSatellite(zoneId);
        topologyChanged = true;
      }
    }
    for (const zoneId of neededSatelliteIds) {
      if (!satellites.has(zoneId)) {
        satellites.set(zoneId, createSatelliteEntry(zoneId));
        topologyChanged = true;
      }
    }

    const nextEntries = [];
    const buildEntryRecord = (bucket) => {
      const isPrimary = bucket.zoneId === primaryBucket.zoneId;
      const base = isPrimary
        ? {
            zoneId: bucket.zoneId,
            host: capsuleHost,
            shadow: capsuleShadow,
            capsuleBtn,
            seps: capsuleSeps,
            isPrimary: true,
          }
        : satellites.get(bucket.zoneId);
      const slotIndices = [];
      for (const key of bucket.slots) {
        const idx = slotKeyToIndex.get(key);
        if (idx !== undefined) slotIndices.push(idx);
      }
      return {
        ...base,
        zoneId: bucket.zoneId,
        hasMulti: Boolean(bucket.hasMulti),
        slotIndices,
        isUpdateOwner: bucket.zoneId === updateOwnerZoneId,
      };
    };

    if (orderedZones.length === 0) {
      nextEntries.push(buildEntryRecord(primaryBucket));
    } else {
      for (const bucket of orderedZones) {
        nextEntries.push(buildEntryRecord(bucket));
      }
    }

    const isSplit = nextEntries.length > 1;
    const assignedSlotSet = new Set();
    for (const entry of nextEntries) {
      for (const idx of entry.slotIndices) assignedSlotSet.add(idx);
    }

    for (const entry of nextEntries) {
      const desiredBtnChildren = [];
      if (!isSplit && entry.isPrimary && !isEmptyForFrame) {
        // Single-zone fast path: preserve exact canonical 5-slot + 4-sep layout inside capsuleBtn
        for (let k = 0; k < entry.slotIndices.length; k += 1) {
          const slotIdx = entry.slotIndices[k];
          patchAttr(capsuleSlots[slotIdx].el, 'data-vis-rank', String(k + 1));
        }
        for (let i = 0; i < capsuleSlots.length; i += 1) {
          if (!assignedSlotSet.has(i)) {
            patchAttr(capsuleSlots[i].el, 'data-vis-rank', '');
          }
          desiredBtnChildren.push(capsuleSlots[i].el);
          if (i < entry.seps.length) {
            desiredBtnChildren.push(entry.seps[i]);
          }
        }
        desiredBtnChildren.push(updateDot);
        for (let k = 0; k < entry.seps.length; k += 1) {
          const isVisSep = k < entry.slotIndices.length - 1;
          patchAttr(entry.seps[k], 'hidden', !isVisSep);
          patchAttr(entry.seps[k], 'data-sep-for-rank', isVisSep ? String(k + 2) : '');
        }
      } else {
        for (let k = 0; k < entry.slotIndices.length; k += 1) {
          const slotIdx = entry.slotIndices[k];
          patchAttr(capsuleSlots[slotIdx].el, 'data-vis-rank', String(k + 1));
          desiredBtnChildren.push(capsuleSlots[slotIdx].el);
          if (k < entry.slotIndices.length - 1 && entry.seps[k]) {
            patchAttr(entry.seps[k], 'hidden', false);
            patchAttr(entry.seps[k], 'data-sep-for-rank', String(k + 2));
            desiredBtnChildren.push(entry.seps[k]);
          }
        }
        for (let k = Math.max(0, entry.slotIndices.length - 1); k < entry.seps.length; k += 1) {
          patchAttr(entry.seps[k], 'hidden', true);
          patchAttr(entry.seps[k], 'data-sep-for-rank', '');
          if (entry.isPrimary) {
            desiredBtnChildren.push(entry.seps[k]);
          }
        }
        if (entry.isPrimary) {
          for (let i = 0; i < capsuleSlots.length; i += 1) {
            if (!assignedSlotSet.has(i)) {
              patchAttr(capsuleSlots[i].el, 'hidden', true);
              patchAttr(capsuleSlots[i].el, 'data-vis-rank', '');
              desiredBtnChildren.push(capsuleSlots[i].el);
            }
          }
        }
        if (entry.isUpdateOwner) {
          desiredBtnChildren.push(updateDot);
        }
      }
      syncOrderedChildren(entry.capsuleBtn, desiredBtnChildren);

      const hasSlots = entry.slotIndices.length > 0;
      const isSingleSlot = entry.slotIndices.length === 1;
      const useSlotHoverMode = isSlotHoverMode && entry.slotIndices.length > 1;
      patchAttr(entry.capsuleBtn, 'hidden', !hasSlots);
      patchAttr(entry.capsuleBtn, 'data-zone-id', entry.zoneId);
      patchAttr(entry.capsuleBtn, 'data-single-slot', isSingleSlot ? '1' : null);
      patchClasses(entry.capsuleBtn, {
        'is-running': isRunning,
        'is-slot-hover-mode': useSlotHoverMode,
      });

      const isSingleGraphic =
        isComposerMountZone(entry.zoneId) &&
        isSingleSlot &&
        Boolean(capsuleSlots[entry.slotIndices[0]]?.el?.classList?.contains?.('is-graphic-only'));
      patchAttr(entry.capsuleBtn, 'data-single-graphic', isSingleGraphic ? '1' : null);

      const desiredShadowChildren = [];
      if (entry.hasMulti || (!showMulti && entry.isPrimary)) {
        desiredShadowChildren.push(multiBtn);
      }
      desiredShadowChildren.push(entry.capsuleBtn);
      if (entry.isUpdateOwner) {
        desiredShadowChildren.push(topbarUpdateBtn);
      }
      syncOrderedChildren(entry.shadow, desiredShadowChildren);

      patchAttr(entry.host, 'data-zone-id', entry.zoneId);
      patchAttr(entry.host, 'data-multi', entry.hasMulti && showMulti ? 'on' : 'off');
      const hasVisibleUi =
        !isEmptyForFrame &&
        ((entry.hasMulti && showMulti) || hasSlots || (entry.isUpdateOwner && showUpdatePrompt));
      patchAttr(entry.host, 'hidden', !hasVisibleUi);
    }

    activeEntries = nextEntries;
    syncPopoverOpenState(popoverOpen);

    const nextSig = activeEntries
      .map(
        (e) =>
          `${e.zoneId}:${e.hasMulti ? 1 : 0}:${e.slotIndices.join(',')}:${e.host.hasAttribute('hidden') ? 0 : 1}`
      )
      .join('|');
    if (topologyChanged || nextSig !== lastTopologySig) {
      lastTopologySig = nextSig;
      onHostsTopologyChanged?.(activeEntries);
    }

    return {
      activeEntries,
      isSplit,
      isEmptyForFrame,
      primaryEntry: activeEntries.find((e) => e.isPrimary) || activeEntries[0],
      hasTopbarEntry: activeEntries.some((e) => e.zoneId === 'topbar'),
      hasComposerEntries: activeEntries.some((e) => isComposerMountZone(e.zoneId)),
    };
  }

  function dispose() {
    for (const zoneId of Array.from(satellites.keys())) {
      removeSatellite(zoneId);
    }
    activeEntries = [];
    activeTriggerBtn = capsuleBtn;
  }

  return {
    syncLayout,
    resolveEffectiveZones,
    getAllEntries,
    getAllHosts,
    getAllCapsuleButtons,
    setActiveTriggerButton,
    getActiveTriggerEntry,
    getActiveTriggerButton,
    getActiveTriggerHost,
    getMultiEntry,
    getMultiHost,
    getEntryForSlotEl,
    getEntryForButton,
    isEventInsideAnyHost,
    isNodeManagedHost,
    syncPopoverOpenState,
    refreshLocale,
    dispose,
  };
}
