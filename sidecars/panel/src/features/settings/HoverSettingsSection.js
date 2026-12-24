/**
 * @fileoverview Hover panorama & per-slot hover customization with live pure-canvas
 * composable block preview (`HoverSettingsSection.js`).
 */
import {
  getMetricRowsOptions,
  getMetricTextModeOptions,
  isSameList,
  isSameSizeMap,
  createCanvasAddSlot,
  createMetricOverflowStrip,
} from './structurePreviewControls.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import {
  getCapsuleMetricOptions,
  getOverviewMetricOptions,
} from '../../registries/metricRegistry.js';
import { getOverviewModuleOptions } from '../../registries/widgetRegistry.js';
import { createHoverCanvasHost } from '../../components/widgets/HoverCanvasHost.js';
import { createHoverEditMotionController } from '../../components/widgets/hoverEditMotion.js';
import {
  DEFAULT_HOVER_BLOCKS,
  DEFAULT_HOVER_METRICS as DEFAULT_CLIENT_HOVER_METRICS,
  DEFAULT_HOVER_METRIC_ROWS as DEFAULT_CLIENT_HOVER_METRIC_ROWS,
  DEFAULT_HOVER_METRIC_SIZES as DEFAULT_CLIENT_HOVER_METRIC_SIZES,
  DEFAULT_HOVER_METRIC_TEXT_MODE as DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE,
  DEFAULT_HOVER_MODULES as DEFAULT_CLIENT_HOVER_MODULES,
  DEFAULT_HOVER_MODULE_CONFIGS as DEFAULT_CLIENT_HOVER_MODULE_CONFIGS,
  DEFAULT_HOVER_SLOT_LAYOUTS,
  DEFAULT_HOVER_SYNC_OVERVIEW_METRICS as DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS,
  DEFAULT_HOVER_WIDTH_MODE,
  MAX_HOVER_BLOCKS,
  MAX_OVERVIEW_METRICS as MAX_CLIENT_OVERVIEW_METRICS,
  buildScopedHoverSettings,
  cloneDefaultHoverModuleConfigs,
  deriveMetricCardStyleFromLayout as deriveClientMetricCardStyle,
  extractPanelModulesFromHoverBlocks,
  getHoverWidthCapacity,
  isHoverPanelBlockType,
  mapSlotKeyToDefaultQuotaFamily,
  normalizeHoverBlocks,
  normalizeHoverMetricRows as normalizeClientHoverMetricRows,
  normalizeHoverMetricSizes as normalizeClientHoverMetricSizes,
  normalizeHoverMetricTextMode as normalizeClientHoverMetricTextMode,
  normalizeHoverMetrics as normalizeClientHoverMetrics,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizeHoverModuleConfigs,
  normalizeHoverSlotLayouts,
  normalizeHoverSyncOverviewMetrics as normalizeClientHoverSyncOverviewMetrics,
  normalizeHoverWidthMode,
  normalizeModuleConfigs,
  normalizeSingleSlotHoverLayout,
  packMetricBentoLayout as packClientMetricBentoLayout,
  resolveEffectiveHoverWidthMode,
  resolveEffectiveModuleConfigs,
  resolveEffectivePanoramaHoverLayout,
  resolveEffectiveSlotHoverLayout,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { resolveOverlayCtxInspectorAgentId } from '../../domain/telemetrySelectors.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { createHoverBlockEditor } from './hoverBlockEditor.js';
import { createModuleSubEditor } from './moduleSubEditor.js';

const PANORAMA_TARGET_KEY = 'panorama';

function getHoverWidthModeOptions() {
  return [
    { value: 'auto', label: t('settings.str.hoverWidthAuto') },
    { value: 'narrow', label: t('settings.str.hoverWidthNarrow') },
    { value: 'medium', label: t('settings.str.hoverWidthMedium') },
    { value: 'wide', label: t('settings.str.hoverWidthWide') },
  ];
}

export function HoverSettingsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  overviewSettings,
  getContextAgentMode,
  getMountedCapsuleSlots = () => [],
  getQuotas = () => null,
  getPromptCacheAlertEnabled = () => false,
  sharedStyleBus = null,
}) {
  let visible = false;
  let selectedTarget = PANORAMA_TARGET_KEY;
  let draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
  let draftHoverBlocks = DEFAULT_HOVER_BLOCKS;
  let draftHoverWidthMode = DEFAULT_HOVER_WIDTH_MODE;
  let draftHoverSlotLayouts = { ...DEFAULT_HOVER_SLOT_LAYOUTS };
  let draftHoverSyncOverview = DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS;
  let draftHoverMetricRows = DEFAULT_CLIENT_HOVER_METRIC_ROWS;
  let draftHoverMetricSizes = { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES };
  let draftHoverMetricTextMode = DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE;
  let draftHoverMetrics = [...DEFAULT_CLIENT_HOVER_METRICS];
  let draftHoverModuleConfigs = cloneDefaultHoverModuleConfigs();

  const hoverWidgetsContainerEl = h('div', { className: 'wm-hover-widgets' });
  const hoverPreviewTipEl = h('div', { className: 'wm-hover-tip is-preview' }, [
    hoverWidgetsContainerEl,
  ]);
  const stageMotion = createHoverEditMotionController();
  let lastRenderedTarget = '';
  let lastRenderedWidthMode = '';
  let pendingResetMotion = false;
  let pendingWidthSwapMotion = false;

  function isEditingPanorama() {
    return selectedTarget === PANORAMA_TARGET_KEY;
  }

  function getCombinedSettingsSnapshot() {
    const ovMetric = overviewSettings.getMetricDraft();
    return {
      hoverModules: draftHoverModules,
      hoverBlocks: draftHoverBlocks,
      hoverWidthMode: draftHoverWidthMode,
      hoverSlotLayouts: draftHoverSlotLayouts,
      hoverSyncOverviewMetrics: draftHoverSyncOverview,
      hoverMetricRows: draftHoverMetricRows,
      hoverMetricSizes: draftHoverMetricSizes,
      hoverMetricTextMode: draftHoverMetricTextMode,
      hoverMetrics: draftHoverMetrics,
      hoverModuleConfigs: draftHoverModuleConfigs,
      overviewMetricRows: ovMetric.overviewMetricRows,
      overviewMetricSizes: ovMetric.overviewMetricSizes,
      overviewMetricTextMode: ovMetric.overviewMetricTextMode,
      overviewMetrics: ovMetric.overviewMetrics,
      overviewModuleConfigs: overviewSettings.getModuleConfigsDraft(),
    };
  }

  function getActiveTargetLayout() {
    const snap = getCombinedSettingsSnapshot();
    if (isEditingPanorama()) {
      const resolved = resolveEffectivePanoramaHoverLayout(snap);
      return {
        ...resolved,
        isPanorama: true,
        isCustom: draftHoverBlocks !== null,
      };
    }
    const resolved = resolveEffectiveSlotHoverLayout(selectedTarget, snap);
    return {
      ...resolved,
      isPanorama: false,
    };
  }

  function getActiveMetricRows() {
    return getActiveTargetLayout().metricRows;
  }

  function getActiveMetricSizes() {
    return getActiveTargetLayout().metricSizes;
  }

  function getActiveMetricTextMode() {
    return getActiveTargetLayout().metricTextMode;
  }

  function getActiveMetrics() {
    return getActiveTargetLayout().metrics;
  }

  function getActiveBentoLayout() {
    const active = getActiveTargetLayout();
    const { maxMetricCols } = getHoverWidthCapacity(resolveEffectiveHoverWidthMode(active));
    return packClientMetricBentoLayout({
      rows: active.metricRows,
      metrics: active.metrics,
      sizes: active.metricSizes,
      maxCols: maxMetricCols,
    });
  }

  function mutateActiveSlotLayout(updater, { previewOnly = false } = {}) {
    const slotKey = selectedTarget;
    const current = resolveEffectiveSlotHoverLayout(slotKey, getCombinedSettingsSnapshot());
    const baseEntry = {
      blocks: [...current.blocks],
      widthMode: current.widthMode,
      metrics: [...current.metrics],
      metricRows: current.metricRows,
      metricSizes: { ...current.metricSizes },
      metricTextMode: current.metricTextMode,
      moduleConfigs: normalizeModuleConfigs(current.moduleConfigs),
    };
    const rawNext = typeof updater === 'function' ? updater(baseEntry) : { ...baseEntry, ...updater };
    const normalized = normalizeSingleSlotHoverLayout(slotKey, rawNext);
    if (!normalized) return;
    draftHoverSlotLayouts = {
      ...draftHoverSlotLayouts,
      [slotKey]: normalized,
    };
    if (previewOnly) {
      return;
    }
    sharedStyleBus?.markCustomMutated?.();
    syncHoverSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(hoverSection, {
      hoverSlotLayouts: { ...draftHoverSlotLayouts },
    });
  }

  function commitActiveBlocks(nextBlocks) {
    const normalized = normalizeHoverBlocks(nextBlocks) || [];
    if (!isEditingPanorama()) {
      mutateActiveSlotLayout((entry) => ({ ...entry, blocks: normalized }));
      return;
    }
    draftHoverBlocks = normalized;
    draftHoverModules = extractPanelModulesFromHoverBlocks(normalized);
    sharedStyleBus?.markCustomMutated?.();
    syncHoverSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(hoverSection, {
      hoverBlocks: draftHoverBlocks,
      hoverModules: draftHoverModules,
    });
  }

  const commitActiveMetricSizes = (nextSizes) => {
    const normalized = normalizeClientHoverMetricSizes(nextSizes);
    if (!isEditingPanorama()) {
      mutateActiveSlotLayout((entry) => ({ ...entry, metricSizes: normalized }));
      return;
    }
    if (draftHoverSyncOverview) {
      overviewSettings.applyMetricDraftPatch({ sizes: normalized });
      syncHoverSectionMeta();
      onLayoutChange?.();
      const ov = overviewSettings.getMetricDraft();
      void persistStructurePatch(hoverSection, {
        overviewMetricRows: ov.overviewMetricRows,
        overviewMetricSizes: { ...ov.overviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          ov.overviewMetricRows,
          ov.overviewMetrics,
          ov.overviewMetricSizes
        ),
      });
    } else {
      draftHoverMetricSizes = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, {
        hoverMetricRows: draftHoverMetricRows,
        hoverMetricSizes: { ...draftHoverMetricSizes },
        hoverMetricStyle: deriveClientMetricCardStyle(
          draftHoverMetricRows,
          draftHoverMetrics,
          draftHoverMetricSizes
        ),
      });
    }
  };

  const commitActiveMetricsOrder = (nextMetrics) => {
    const normalized = normalizeClientHoverMetrics(nextMetrics);
    if (!isEditingPanorama()) {
      mutateActiveSlotLayout((entry) => ({
        ...entry,
        metrics: normalized,
        metricSizes: normalizeClientHoverMetricSizes(entry.metricSizes, normalized),
      }));
      return;
    }
    if (draftHoverSyncOverview) {
      overviewSettings.applyMetricDraftPatch({ metrics: normalized });
      syncHoverSectionMeta();
      onLayoutChange?.();
      const ov = overviewSettings.getMetricDraft();
      void persistStructurePatch(hoverSection, {
        overviewMetrics: ov.overviewMetrics,
        overviewMetricRows: ov.overviewMetricRows,
        overviewMetricSizes: { ...ov.overviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          ov.overviewMetricRows,
          ov.overviewMetrics,
          ov.overviewMetricSizes
        ),
      });
    } else {
      draftHoverMetrics = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, {
        hoverMetrics: draftHoverMetrics,
        hoverMetricRows: draftHoverMetricRows,
        hoverMetricSizes: { ...draftHoverMetricSizes },
        hoverMetricStyle: deriveClientMetricCardStyle(
          draftHoverMetricRows,
          draftHoverMetrics,
          draftHoverMetricSizes
        ),
      });
    }
  };

  function commitActiveModuleConfigs(nextConfigs) {
    const normalized = normalizeModuleConfigs(nextConfigs);
    if (!isEditingPanorama()) {
      mutateActiveSlotLayout((entry) => ({ ...entry, moduleConfigs: normalized }));
      return;
    }
    sharedStyleBus?.markCustomMutated?.();
    if (draftHoverSyncOverview) {
      overviewSettings.applyModuleConfigsDraft(normalized);
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, { overviewModuleConfigs: normalized });
    } else {
      draftHoverModuleConfigs = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, { hoverModuleConfigs: draftHoverModuleConfigs });
    }
  }

  function getEffectiveActiveModuleConfigs() {
    const active = getActiveTargetLayout();
    return resolveEffectiveModuleConfigs('hover', {
      hoverSyncOverviewMetrics: false,
      hoverModuleConfigs: active.moduleConfigs,
    });
  }

  function commitActiveMetricCardOverride(metricKey, partial) {
    const eff = getEffectiveActiveModuleConfigs();
    const prevCard = eff.metrics?.cardOverrides?.[metricKey] || {};
    const nextCard = { ...prevCard, ...partial };
    if (!nextCard.textMode || nextCard.textMode === 'default') delete nextCard.textMode;
    if (nextCard.unitMode !== 'compact') delete nextCard.unitMode;
    const nextOverrides = { ...(eff.metrics?.cardOverrides || {}) };
    if (Object.keys(nextCard).length === 0) delete nextOverrides[metricKey];
    else nextOverrides[metricKey] = nextCard;
    commitActiveModuleConfigs({
      ...eff,
      metrics: { cardOverrides: nextOverrides },
    });
  }

  const subEditor = createModuleSubEditor({
    mode: 'hover',
    getDraft: () => {
      const active = getActiveTargetLayout();
      return {
        hoverSyncOverviewMetrics: false,
        hoverModuleConfigs: active.moduleConfigs,
        metricStageRules: sharedStyleBus?.getMetricStageRules?.() || {},
        contextChannelColors: sharedStyleBus?.getContextChannelColors?.() || {},
      };
    },
    commitModuleConfigs: commitActiveModuleConfigs,
    previewStageRule: (rules) => sharedStyleBus?.previewMetricStageRules?.(rules),
    commitStageRule: (rules) => sharedStyleBus?.commitMetricStageRules?.(hoverSection, rules),
    previewChannelColor: (colors) => sharedStyleBus?.previewContextChannelColors?.(colors),
    commitChannelColor: (colors) =>
      sharedStyleBus?.commitContextChannelColors?.(hoverSection, colors),
    slotMenu: canvasMenu,
  });

  function openHoverMetricMenu(metricKey, anchorEl) {
    const metrics = getActiveMetrics();
    const fullIdx = metrics.indexOf(metricKey);
    if (fullIdx < 0) return;
    const disposers = [];
    const afterContent = [];
    const eff = getEffectiveActiveModuleConfigs();
    const cardCfg = eff.metrics?.cardOverrides?.[metricKey] || {};

    const cardTextSeg = SegmentedControl({
      ariaLabel: t('settings.str.metricTextModeLabel'),
      modelValue: cardCfg.textMode || 'default',
      options: [
        { value: 'default', label: t('settings.str.cardTextFollow') },
        ...getMetricTextModeOptions(),
      ],
      onUpdateModelValue: (val) => commitActiveMetricCardOverride(metricKey, { textMode: val }),
    });
    const cardUnitSeg = SegmentedControl({
      ariaLabel: t('settings.str.cardUnitModeLabel'),
      modelValue: cardCfg.unitMode === 'compact' ? 'compact' : 'full',
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onUpdateModelValue: (val) => commitActiveMetricCardOverride(metricKey, { unitMode: val }),
    });
    disposers.push(() => cardTextSeg.destroy(), () => cardUnitSeg.destroy());

    afterContent.push(
      h('div', { className: 'canvas-menu-section' }, [
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', {
            className: 'canvas-menu-section-label',
            text: t('settings.str.metricTextModeLabel'),
          }),
          cardTextSeg.el,
        ]),
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', {
            className: 'canvas-menu-section-label',
            text: t('settings.str.cardUnitModeLabel'),
          }),
          cardUnitSeg.el,
        ]),
      ])
    );

    const stageFamily = resolveMetricStageFamilyForKey(metricKey);
    if (stageFamily && sharedStyleBus) {
      const stageEd = StageRuleEditor({
        family: stageFamily,
        metricStageRules: sharedStyleBus.getMetricStageRules(),
        onPreview: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.previewMetricStageRules?.(nextMap);
        },
        onChange: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.commitMetricStageRules(hoverSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    canvasMenu.open({
      anchorEl,
      mode: 'replace',
      wide: true,
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: metricKey,
      items: metrics,
      options: getOverviewMetricOptions(),
      afterContent,
      canRemove: metrics.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onSelect: (nextVal) => {
        const next = applyCanvasSlotSelection(metrics, fullIdx, nextVal);
        if (next) commitActiveMetricsOrder(next);
      },
      onRemove: () => {
        if (metrics.length <= 1) return;
        commitActiveMetricsOrder(metrics.filter((_, idx) => idx !== fullIdx));
      },
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function openHoverAddMetricMenu(anchorEl) {
    const metrics = getActiveMetrics();
    if (metrics.length >= MAX_CLIENT_OVERVIEW_METRICS) return;
    canvasMenu.open({
      anchorEl,
      mode: 'add',
      align: 'center',
      title: t('settings.str.canvasAddMetricTitle'),
      items: metrics,
      options: getOverviewMetricOptions(),
      onSelect: (nextVal) => {
        if (metrics.length >= MAX_CLIENT_OVERVIEW_METRICS || metrics.includes(nextVal)) return;
        commitActiveMetricsOrder([...metrics, nextVal]);
      },
    });
  }

  let blockEditor = null;

  function openHoverBlockMenu(blockId, anchorEl) {
    const active = getActiveTargetLayout();
    const blocks = active.blocks;
    const blockIdx = blocks.findIndex((b) => b.id === blockId);
    if (blockIdx < 0) return;
    const blk = blocks[blockIdx];

    if (isHoverPanelBlockType(blk.type)) {
      const panelKeys = extractPanelModulesFromHoverBlocks(blocks);
      const panelIdx = panelKeys.indexOf(blk.type);
      subEditor.openModuleMenu({
        moduleKey: blk.type,
        anchorEl,
        modules: panelKeys,
        minModules: 0,
        allModuleOptions: getOverviewModuleOptions(),
        onSelectModule: (nextVal) => {
          if (!nextVal || nextVal === blk.type) return;
          const nextBlocks = [...blocks];
          const existingIdx = nextBlocks.findIndex((b) => b.type === nextVal);
          if (existingIdx >= 0) {
            const temp = nextBlocks[blockIdx];
            nextBlocks[blockIdx] = nextBlocks[existingIdx];
            nextBlocks[existingIdx] = temp;
          } else {
            nextBlocks[blockIdx] = { id: nextVal, type: nextVal };
          }
          commitActiveBlocks(nextBlocks);
        },
        onRemoveModule: () => {
          if (panelIdx < 0) return;
          commitActiveBlocks(blocks.filter((b) => b.id !== blockId));
        },
      });
      return;
    }

    blockEditor?.openAtomicBlockMenu(blockId, anchorEl);
  }

  const hoverPreviewHost = createHoverCanvasHost({
    containerEl: hoverWidgetsContainerEl,
    mode: 'hover',
    preview: true,
    previewEditable: true,
    hoverInteractive: true,
    isVisibleFn: () => isStructureVisible() && visible,
    getCtxAgentId: () =>
      resolveOverlayCtxInspectorAgentId(
        { settings: { contextAgentMode: getContextAgentMode() } },
        'auto'
      ),
    onDragStart: closeCanvasMenu,
    onClickBlockMenu: openHoverBlockMenu,
    onEditBlockPart: (blockId, partKey, anchorEl, extra) =>
      blockEditor?.openBlockPartMenu(blockId, partKey, anchorEl, extra),
    onReorderBlockItems: (blockId, nextItems) =>
      blockEditor?.patchBlock(blockId, { items: nextItems }),
    onAddBlockIntoCard: (afterBlockId, anchorEl) =>
      blockEditor?.openAddBlockIntoCardMenu(afterBlockId, anchorEl),
    onRemoveCardBreak: (blockId) => blockEditor?.removeBlock(blockId),
    onReorderBlocks: commitActiveBlocks,
    onClickSubElement: (modKey, partKey, el, extra) =>
      subEditor.openSubElementMenu(modKey, partKey, el, extra),
    onRestoreSubElement: (modKey, restoreKey, extra) =>
      subEditor.restoreSubElement(modKey, restoreKey, extra),
    onClickMetric: (_, metricKey, cellEl) => openHoverMetricMenu(metricKey, cellEl),
    onClickAddMetric: openHoverAddMetricMenu,
    onPreviewMetrics: (previewMetrics) => {
      const normalized = normalizeClientHoverMetrics(previewMetrics);
      if (!isEditingPanorama()) {
        mutateActiveSlotLayout((entry) => ({ ...entry, metrics: normalized }), {
          previewOnly: true,
        });
      } else if (draftHoverSyncOverview) {
        overviewSettings.applyMetricDraftPatch({ metrics: normalized }, { previewOnly: true });
      } else {
        draftHoverMetrics = normalized;
      }
      syncHoverOverflowStrip();
    },
    onReorderMetrics: commitActiveMetricsOrder,
    onPreviewMetricSizes: (previewSizes) => {
      const normalized = normalizeClientHoverMetricSizes(previewSizes);
      if (!isEditingPanorama()) {
        mutateActiveSlotLayout((entry) => ({ ...entry, metricSizes: normalized }), {
          previewOnly: true,
        });
      } else if (draftHoverSyncOverview) {
        overviewSettings.applyMetricDraftPatch({ sizes: normalized }, { previewOnly: true });
      } else {
        draftHoverMetricSizes = normalized;
      }
      syncHoverOverflowStrip();
    },
    onResizeMetricSizes: commitActiveMetricSizes,
  });

  const hoverMetricOverflowStrip = createMetricOverflowStrip({
    dataTarget: 'hover',
    onClickChip: (metricKey, chipEl) => openHoverMetricMenu(metricKey, chipEl),
  });

  const hoverModuleAddSlot = createCanvasAddSlot({
    dataTarget: 'hover-module',
    onClick: (btnEl) => {
      blockEditor?.openAddBlockMenu(btnEl);
    },
  });

  function buildTargetSelectOptions() {
    const mountedSlots = Array.isArray(getMountedCapsuleSlots()) ? getMountedCapsuleSlots() : [];
    const mountedSet = new Set(mountedSlots);
    const quotas = getQuotas();
    const allSlotOpts = getCapsuleMetricOptions({
      quotas,
      selectedSlots: [...mountedSlots, ...Object.keys(draftHoverSlotLayouts)],
      settings: { promptCacheAlertEnabled: Boolean(getPromptCacheAlertEnabled()) },
      includeCacheTtl: true,
    });
    const labelByKey = new Map(allSlotOpts.map((o) => [o.value, o.label]));

    const mountedOrdered = [];
    for (const slotKey of mountedSlots) {
      if (!labelByKey.has(slotKey)) continue;
      mountedOrdered.push({
        value: slotKey,
        label: labelByKey.get(slotKey),
        meta: draftHoverSlotLayouts[slotKey]
          ? t('settings.str.hoverTargetCustomMeta')
          : t('settings.str.hoverTargetMountedMeta'),
        dimMeta: !draftHoverSlotLayouts[slotKey],
      });
    }

    const unmountedOrdered = [];
    for (const opt of allSlotOpts) {
      if (mountedSet.has(opt.value)) continue;
      const isCustom = Boolean(draftHoverSlotLayouts[opt.value]);
      unmountedOrdered.push({
        value: opt.value,
        label: opt.label,
        meta: isCustom
          ? t('settings.str.hoverTargetCustomMeta')
          : t('settings.str.hoverTargetUnmountedMeta'),
        dimMeta: !isCustom,
      });
    }

    if (mountedOrdered.length > 0 && unmountedOrdered.length > 0) {
      mountedOrdered[mountedOrdered.length - 1].dividerAfter = true;
    }

    const panoramaOpt = {
      value: PANORAMA_TARGET_KEY,
      label: t('settings.str.hoverTargetPanorama'),
      meta: t('settings.str.hoverTargetPanoramaMeta'),
      dividerAfter: mountedOrdered.length > 0 || unmountedOrdered.length > 0,
    };

    return [panoramaOpt, ...mountedOrdered, ...unmountedOrdered];
  }

  const hoverTargetSelect = CustomSelect({
    icon: 'layers',
    ariaLabel: t('settings.str.hoverTargetAria'),
    modelValue: selectedTarget,
    options: buildTargetSelectOptions(),
    onUpdateModelValue: (nextVal) => {
      const clean = String(nextVal || PANORAMA_TARGET_KEY);
      if (clean === selectedTarget) return;
      closeCanvasMenu();
      selectedTarget = clean;
      syncHoverSectionMeta();
      onLayoutChange?.();
    },
  });

  const hoverWidthSwitch = SegmentedControl({
    ariaLabel: t('settings.str.hoverWidthLabel'),
    modelValue: DEFAULT_HOVER_WIDTH_MODE,
    options: getHoverWidthModeOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextWidth = normalizeHoverWidthMode(val);
      if (isEditingPanorama()) {
        if (nextWidth === draftHoverWidthMode) return;
        draftHoverWidthMode = nextWidth;
        pendingWidthSwapMotion = true;
        sharedStyleBus?.markCustomMutated?.();
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, { hoverWidthMode: draftHoverWidthMode });
      } else {
        if (nextWidth === getActiveTargetLayout().widthMode) return;
        pendingWidthSwapMotion = true;
        mutateActiveSlotLayout((entry) => ({ ...entry, widthMode: nextWidth }));
      }
    },
  });

  const hoverWidthWrapEl = h('div', { className: 'hover-target-width-wrap' }, [
    hoverWidthSwitch.el,
  ]);
  const hoverTargetToolbarEl = h('div', { className: 'hover-target-toolbar' }, [
    h('div', { className: 'hover-target-select-wrap' }, [hoverTargetSelect.el]),
  ]);

  const hoverPreviewCanvas = h('div', { className: 'structure-preview-canvas is-hover-preview-stage' }, [
    hoverPreviewTipEl,
    hoverMetricOverflowStrip.el,
    hoverModuleAddSlot.el,
  ]);

  const hoverMetricRowsLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.metricHeightLabel'),
  });
  const hoverMetricTextModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.metricTextModeLabel'),
  });
  const hoverSyncOverviewLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.hoverSyncOverviewLabel'),
  });
  const hoverMetricsInactiveHintEl = h('span', {
    className: 'settings-hint-text',
    hidden: true,
    text: t('settings.str.hoverMetricsInactiveHint'),
  });

  const hoverMetricRowsSwitch = SegmentedControl({
    ariaLabel: t('settings.str.metricHeightLabel'),
    modelValue: String(getActiveMetricRows()),
    options: getMetricRowsOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextRows = normalizeClientHoverMetricRows(val);
      if (nextRows === getActiveMetricRows()) return;
      if (!isEditingPanorama()) {
        mutateActiveSlotLayout((entry) => ({ ...entry, metricRows: nextRows }));
        return;
      }
      if (draftHoverSyncOverview) {
        overviewSettings.applyMetricDraftPatch({ rows: nextRows });
        syncHoverSectionMeta();
        onLayoutChange?.();
        const ov = overviewSettings.getMetricDraft();
        void persistStructurePatch(hoverSection, {
          overviewMetricRows: ov.overviewMetricRows,
          overviewMetricSizes: { ...ov.overviewMetricSizes },
          overviewMetricStyle: deriveClientMetricCardStyle(
            ov.overviewMetricRows,
            ov.overviewMetrics,
            ov.overviewMetricSizes
          ),
        });
      } else {
        draftHoverMetricRows = nextRows;
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverMetricRows: draftHoverMetricRows,
          hoverMetricSizes: { ...draftHoverMetricSizes },
          hoverMetricStyle: deriveClientMetricCardStyle(
            draftHoverMetricRows,
            draftHoverMetrics,
            draftHoverMetricSizes
          ),
        });
      }
    },
  });

  const hoverMetricTextModeSwitch = SegmentedControl({
    ariaLabel: t('settings.str.metricTextModeLabel'),
    modelValue: getActiveMetricTextMode(),
    options: getMetricTextModeOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextMode = normalizeClientHoverMetricTextMode(val);
      if (nextMode === getActiveMetricTextMode()) return;
      if (!isEditingPanorama()) {
        mutateActiveSlotLayout((entry) => ({ ...entry, metricTextMode: nextMode }));
        return;
      }
      if (draftHoverSyncOverview) {
        overviewSettings.applyMetricDraftPatch({ textMode: nextMode });
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          overviewMetricTextMode: overviewSettings.getMetricDraft().overviewMetricTextMode,
        });
      } else {
        draftHoverMetricTextMode = nextMode;
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverMetricTextMode: draftHoverMetricTextMode,
        });
      }
    },
  });

  const hoverSyncOverviewToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.hoverSyncOverviewLabel',
    preset: 'enable',
    modelValue: draftHoverSyncOverview ? 'on' : 'off',
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextSync = val !== 'off';
      if (nextSync === draftHoverSyncOverview) return;
      if (!nextSync) {
        const ov = overviewSettings.getMetricDraft();
        draftHoverMetricRows = ov.overviewMetricRows;
        draftHoverMetricSizes = { ...ov.overviewMetricSizes };
        draftHoverMetricTextMode = ov.overviewMetricTextMode;
        draftHoverMetrics = [...ov.overviewMetrics];
        draftHoverModuleConfigs = normalizeModuleConfigs(overviewSettings.getModuleConfigsDraft());
        draftHoverSyncOverview = false;
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverSyncOverviewMetrics: false,
          hoverMetricRows: draftHoverMetricRows,
          hoverMetricSizes: { ...draftHoverMetricSizes },
          hoverMetricTextMode: draftHoverMetricTextMode,
          hoverMetricStyle: deriveClientMetricCardStyle(
            draftHoverMetricRows,
            draftHoverMetrics,
            draftHoverMetricSizes
          ),
          hoverMetrics: draftHoverMetrics,
          hoverModuleConfigs: draftHoverModuleConfigs,
        });
      } else {
        draftHoverSyncOverview = true;
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverSyncOverviewMetrics: true,
        });
      }
    },
  });

  const hoverMetricRowsRowEl = h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
    hoverMetricRowsLabelEl,
    hoverMetricRowsSwitch.el,
  ]);
  const hoverMetricTextModeRowEl = h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
    hoverMetricTextModeLabelEl,
    hoverMetricTextModeSwitch.el,
  ]);
  const hoverSyncOverviewRowEl = h('div', { className: 'settings-inline-row' }, [
    hoverSyncOverviewLabelEl,
    hoverSyncOverviewToggle.el,
  ]);
  const hoverBottomFormEl = h('div', { className: 'form-row' }, [
    hoverMetricRowsRowEl,
    hoverMetricTextModeRowEl,
    hoverSyncOverviewRowEl,
    hoverMetricsInactiveHintEl,
  ]);
  const hoverBottomCardEl = h('section', { className: 'panel structure-options-panel' }, [
    hoverBottomFormEl,
  ]);

  const hoverSection = CollapsibleSection({
    collapsible: false,
    surface: 'canvas',
    headerLeft: hoverWidthWrapEl,
    badgeText: t('settings.str.hoverBadgeCount', { count: draftHoverModules.length }),
    resetLabel: t('settings.str.hoverResetTargetBtn'),
    onReset: () => {
      closeCanvasMenu();
      if (!isEditingPanorama()) {
        if (!draftHoverSlotLayouts[selectedTarget]) return;
        const nextLayouts = { ...draftHoverSlotLayouts };
        delete nextLayouts[selectedTarget];
        draftHoverSlotLayouts = nextLayouts;
        pendingResetMotion = true;
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(
          hoverSection,
          { hoverSlotLayouts: { ...draftHoverSlotLayouts } },
          'settings.resetDone'
        );
        return;
      }
      draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
      draftHoverBlocks = DEFAULT_HOVER_BLOCKS;
      draftHoverWidthMode = DEFAULT_HOVER_WIDTH_MODE;
      draftHoverSyncOverview = DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS;
      draftHoverMetricRows = DEFAULT_CLIENT_HOVER_METRIC_ROWS;
      draftHoverMetricSizes = { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES };
      draftHoverMetricTextMode = DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE;
      draftHoverMetrics = [...DEFAULT_CLIENT_HOVER_METRICS];
      draftHoverModuleConfigs = cloneDefaultHoverModuleConfigs();
      pendingResetMotion = true;
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        hoverSection,
        {
          hoverModules: [...DEFAULT_CLIENT_HOVER_MODULES],
          hoverBlocks: DEFAULT_HOVER_BLOCKS,
          hoverWidthMode: DEFAULT_HOVER_WIDTH_MODE,
          hoverSyncOverviewMetrics: DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS,
          hoverMetricRows: DEFAULT_CLIENT_HOVER_METRIC_ROWS,
          hoverMetricSizes: { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES },
          hoverMetricTextMode: DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE,
          hoverMetricStyle: deriveClientMetricCardStyle(
            DEFAULT_CLIENT_HOVER_METRIC_ROWS,
            DEFAULT_CLIENT_HOVER_METRICS,
            DEFAULT_CLIENT_HOVER_METRIC_SIZES
          ),
          hoverMetrics: [...DEFAULT_CLIENT_HOVER_METRICS],
          hoverModuleConfigs: cloneDefaultHoverModuleConfigs(),
        },
        'settings.resetDone'
      );
    },
    children: [
      hoverTargetToolbarEl,
      hoverPreviewCanvas,
      hoverBottomCardEl,
    ],
  });

  blockEditor = createHoverBlockEditor({
    canvasMenu,
    getBlocks: () => getActiveTargetLayout().blocks,
    commitBlocks: commitActiveBlocks,
    getMaxStatCols: () =>
      getHoverWidthCapacity(resolveEffectiveHoverWidthMode(getActiveTargetLayout())).maxStatCols,
    sharedStyleBus,
    hostSection: hoverSection,
  });

  function syncHoverOverflowStrip() {
    const active = getActiveTargetLayout();
    const metricsEnabled = active.modules.includes('metrics');
    const layout = getActiveBentoLayout();
    hoverMetricOverflowStrip.update({
      visible: metricsEnabled,
      overflowKeys: layout.overflowKeys,
      options: getOverviewMetricOptions(),
    });
  }

  function refreshHoverPreview() {
    if (!isStructureVisible() || !visible) return;
    const active = getActiveTargetLayout();
    const hasBlocks = active.blocks.length > 0;
    const effectiveWidth = resolveEffectiveHoverWidthMode(active);
    const targetChanged = Boolean(lastRenderedTarget && lastRenderedTarget !== selectedTarget);
    const resetMotion = Boolean(pendingResetMotion || targetChanged);
    pendingResetMotion = false;
    const explicitWidthSwap = Boolean(pendingWidthSwapMotion);
    pendingWidthSwapMotion = false;
    const widthChanged = Boolean(
      !resetMotion && lastRenderedWidthMode && lastRenderedWidthMode !== effectiveWidth
    );

    patchAttr(hoverPreviewTipEl, 'hidden', !hasBlocks);
    patchClasses(hoverPreviewTipEl, {
      'is-hover-narrow': effectiveWidth === 'narrow',
      'is-hover-medium': effectiveWidth === 'medium',
      'is-hover-wide': effectiveWidth === 'wide',
    });

    const baseData = buildDraftTelemetry();
    const scopedSettings = buildScopedHoverSettings(baseData.settings, active, {
      isSlot: !active.isPanorama,
    });
    const scopedData = { ...baseData, settings: scopedSettings };
    const filterPoolFamily = active.isPanorama
      ? ''
      : mapSlotKeyToDefaultQuotaFamily(selectedTarget);

    hoverPreviewHost.update({
      blocks: active.blocks,
      data: scopedData,
      filterPoolFamily,
      widthMode: effectiveWidth,
      resetMotion,
      widthChanged,
    });

    if (resetMotion && hasBlocks) {
      stageMotion.pulseClass(hoverPreviewTipEl, 'is-hover-stage-swapping', 180);
    } else if (explicitWidthSwap && widthChanged && hasBlocks) {
      stageMotion.pulseClass(hoverPreviewTipEl, 'is-hover-width-swapping', 165);
    }
    lastRenderedTarget = selectedTarget;
    lastRenderedWidthMode = effectiveWidth;
  }

  function syncHoverSectionMeta() {
    const targetOpts = buildTargetSelectOptions();
    if (!targetOpts.some((o) => o.value === selectedTarget)) {
      selectedTarget = PANORAMA_TARGET_KEY;
    }
    const active = getActiveTargetLayout();
    const isPanorama = active.isPanorama;
    const metricsEnabled = active.modules.includes('metrics');
    const visibleBlockCount = active.blocks.filter((b) => b.type !== 'card_break').length;
    const isEmptyHover = visibleBlockCount === 0;

    hoverTargetSelect.setProps({
      modelValue: selectedTarget,
      options: targetOpts,
      ariaLabel: t('settings.str.hoverTargetAria'),
    });
    hoverWidthSwitch.setProps({
      modelValue: active.widthMode,
      options: getHoverWidthModeOptions(),
      ariaLabel: t('settings.str.hoverWidthLabel'),
    });

    hoverMetricRowsSwitch.setProps({
      modelValue: String(active.metricRows),
      options: getMetricRowsOptions(),
      ariaLabel: t('settings.str.metricHeightLabel'),
    });
    hoverMetricTextModeSwitch.setProps({
      modelValue: active.metricTextMode,
      options: getMetricTextModeOptions(),
      ariaLabel: t('settings.str.metricTextModeLabel'),
    });
    hoverSyncOverviewToggle.setProps({
      modelValue: draftHoverSyncOverview ? 'on' : 'off',
    });

    patchAttr(hoverMetricRowsRowEl, 'hidden', !metricsEnabled);
    patchAttr(hoverMetricTextModeRowEl, 'hidden', !metricsEnabled);
    patchAttr(hoverSyncOverviewRowEl, 'hidden', !isPanorama);
    patchAttr(hoverMetricsInactiveHintEl, 'hidden', !isPanorama || metricsEnabled);
    patchText(hoverMetricsInactiveHintEl, t('settings.str.hoverMetricsInactiveHint'));
    const hasBottomControls = isPanorama || metricsEnabled;
    patchAttr(hoverBottomCardEl, 'hidden', !hasBottomControls);

    syncHoverOverflowStrip();
    hoverModuleAddSlot.setState({
      visible: active.blocks.length < MAX_HOVER_BLOCKS,
      ariaLabel: t('settings.str.addHoverModule', {
        count: visibleBlockCount,
        max: MAX_HOVER_BLOCKS,
      }),
      label: isEmptyHover ? t('settings.str.hoverEmptyHint') : t('hoverBlock.addCardBtn'),
      emptyState: isEmptyHover,
    });
    hoverSection.refs.setBadge(
      isEmptyHover
        ? t('settings.str.hoverBadgeOff')
        : t('settings.str.hoverBadgeCount', { count: visibleBlockCount })
    );

    const isDefault = isPanorama
      ? draftHoverBlocks === null &&
        isSameList(draftHoverModules, DEFAULT_CLIENT_HOVER_MODULES) &&
        draftHoverWidthMode === DEFAULT_HOVER_WIDTH_MODE &&
        draftHoverSyncOverview === DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS &&
        draftHoverMetricRows === DEFAULT_CLIENT_HOVER_METRIC_ROWS &&
        isSameSizeMap(draftHoverMetricSizes, DEFAULT_CLIENT_HOVER_METRIC_SIZES) &&
        draftHoverMetricTextMode === DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE &&
        isSameList(draftHoverMetrics, DEFAULT_CLIENT_HOVER_METRICS) &&
        JSON.stringify(draftHoverModuleConfigs) ===
          JSON.stringify(DEFAULT_CLIENT_HOVER_MODULE_CONFIGS)
      : !draftHoverSlotLayouts[selectedTarget];

    hoverSection.refs.setResetDisabled(isDefault);
    refreshHoverPreview();
  }

  function getDraftSettings() {
    return {
      hoverModules: draftHoverModules,
      hoverBlocks: draftHoverBlocks,
      hoverWidthMode: draftHoverWidthMode,
      hoverSlotLayouts: { ...draftHoverSlotLayouts },
      hoverSyncOverviewMetrics: draftHoverSyncOverview,
      hoverMetricRows: draftHoverMetricRows,
      hoverMetricSizes: { ...draftHoverMetricSizes },
      hoverMetricTextMode: draftHoverMetricTextMode,
      hoverMetrics: draftHoverMetrics,
      hoverModuleConfigs: draftHoverModuleConfigs,
      hoverMetricStyle: deriveClientMetricCardStyle(
        draftHoverMetricRows,
        draftHoverMetrics,
        draftHoverMetricSizes
      ),
    };
  }

  function renderSettings(settings) {
    draftHoverModules = normalizeClientHoverModules(settings.hoverModules);
    draftHoverBlocks = normalizeHoverBlocks(settings.hoverBlocks);
    draftHoverWidthMode = normalizeHoverWidthMode(settings.hoverWidthMode);
    draftHoverSlotLayouts = normalizeHoverSlotLayouts(settings.hoverSlotLayouts);
    draftHoverSyncOverview = normalizeClientHoverSyncOverviewMetrics(
      settings.hoverSyncOverviewMetrics
    );
    const hasHoverBento =
      settings.hoverMetricRows !== undefined || settings.hoverMetricSizes !== undefined;
    draftHoverMetrics = normalizeClientHoverMetrics(settings.hoverMetrics);
    draftHoverMetricRows = normalizeClientHoverMetricRows(
      settings.hoverMetricRows,
      hasHoverBento ? undefined : settings.hoverMetricStyle
    );
    draftHoverMetricSizes = normalizeClientHoverMetricSizes(
      settings.hoverMetricSizes,
      draftHoverMetrics,
      hasHoverBento ? undefined : settings.hoverMetricStyle
    );
    draftHoverMetricTextMode = normalizeClientHoverMetricTextMode(settings.hoverMetricTextMode);
    draftHoverModuleConfigs = normalizeHoverModuleConfigs(settings.hoverModuleConfigs);
  }

  function refreshLabels() {
    hoverSection.refs.setResetLabel(t('settings.str.hoverResetTargetBtn'));
    patchText(hoverMetricRowsLabelEl, t('settings.str.metricHeightLabel'));
    patchText(hoverMetricTextModeLabelEl, t('settings.str.metricTextModeLabel'));
    patchText(hoverSyncOverviewLabelEl, t('settings.str.hoverSyncOverviewLabel'));
  }

  function setVisible(next) {
    visible = next;
    patchAttr(hoverSection.el, 'hidden', !next);
  }

  function syncTickers(active) {
    if (active) hoverPreviewHost.resumeTickers();
    else hoverPreviewHost.pauseTickers();
  }

  function setSelectedTarget(nextTarget) {
    const clean = String(nextTarget || PANORAMA_TARGET_KEY);
    if (clean === selectedTarget) return;
    closeCanvasMenu();
    selectedTarget = clean;
    syncHoverSectionMeta();
  }

  function destroy() {
    stageMotion.clear();
    hoverPreviewHost.destroy();
    hoverTargetSelect.destroy();
    hoverWidthSwitch.destroy();
    hoverMetricRowsSwitch.destroy();
    hoverMetricTextModeSwitch.destroy();
    hoverSyncOverviewToggle.destroy();
    hoverSection.destroy();
  }

  return {
    el: hoverSection.el,
    section: hoverSection,
    renderSettings,
    refreshLabels,
    getDraftSettings,
    setVisible,
    syncTickers,
    setSelectedTarget,
    getSelectedTarget: () => selectedTarget,
    destroy,
    isFollowing: () => isEditingPanorama() && draftHoverSyncOverview,
    sync: syncHoverSectionMeta,
    syncOverflow: syncHoverOverflowStrip,
    refreshPreview: refreshHoverPreview,
    refs: {
      hoverPreviewHost,
      hoverTargetSelect,
      hoverWidthSwitch,
      hoverMetricOverflowStrip,
      hoverModuleAddSlot,
      hoverMetricRowsSwitch,
      hoverMetricTextModeSwitch,
      hoverSyncOverviewToggle,
    },
  };
}
