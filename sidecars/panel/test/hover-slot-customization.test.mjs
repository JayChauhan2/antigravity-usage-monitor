/**
 * @fileoverview Verification suite for Composable Hover Blocks & Per-Slot Hover Customization (v2):
 * 1. Schema normalization: 35 atoms, 6 atomic block types, card_break cleanup, 4 starter presets,
 *    legacy module migration, card grouping, width derivation, & strict lazy consumption gating;
 * 2. Full settings schema (`hoverBlocks`), portable backup round-trip, structure presets, & cross-window equivalence;
 * 3. `HoverComposedCard` & `HoverCanvasHost`: adjacent atomic block merging, `card_break` splitting,
 *    all 4 starter presets rendering real telemetry, ContextSegmentMeter ratio bar, non-overlapping action buttons,
 *    direct click editing, and mixed rich panel (`quotas.poolFamily`) rendering;
 * 4. `HoverSettingsSection`: target selector order, categorized `+` Add menu expanding starter preset into
 *    editable atomic blocks, per-target width/edits/reset;
 * 5. Live `WindowOverlayShell`: 0 consumption calls when unused, `scope=consumption-presets` for scalar history
 *    atoms only, `scope=consumption&range=...` ONLY when `top_models` ratio bar is present + cache reuse,
 *    and empty `blocks: []` suppression.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMockDom } from './mock-dom.mjs';
import {
  DEFAULT_HOVER_MODULES,
  HOVER_ATOM_KEYS,
  HOVER_ATOMIC_BLOCK_TYPES,
  HOVER_BLOCK_PRESET_KEYS,
  OVERVIEW_MODULE_KEYS,
  convertModulesToHoverBlocks,
  createHoverPresetBlocks,
  doesHoverLayoutNeedModelBreakdown,
  getHoverWidthCapacity,
  getRequiredHoverConsumptionRanges,
  groupHoverBlocksForRender,
  mapSlotKeyToDefaultQuotaFamily,
  normalizeHoverBlocks,
  normalizeHoverSlotLayouts,
  normalizeHoverWidthMode,
  normalizeModuleConfigs,
  normalizeOverviewModules,
  normalizeStructurePresetSnapshot,
  packMetricBentoLayout,
  resolveConsumptionComputeFlags,
  resolveEffectiveHoverWidthMode,
  resolveEffectivePanoramaHoverLayout,
  resolveEffectiveSlotHoverLayout,
} from '../shared/settings-normalization.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import { resolveHoverAtom } from '../src/registries/hoverAtomRegistry.js';
import { createHoverCanvasHost } from '../src/components/widgets/HoverCanvasHost.js';
import { SettingsStructureTab } from '../src/views/settings/SettingsStructureTab.js';
import { mountWindowOverlay } from '../src/components/layout/WindowOverlayShell.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { stopAsyncTelemetryLoop } from '../src/store/telemetryActions.js';
import { uiStore } from '../src/store/uiStore.js';
import {
  WINDOW_BRIDGE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
} from '../shared/window-bridge-protocol.mjs';

function setupDomEnv(fetchImpl = null) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const { document, docListeners } = createMockDom();
  const winListeners = new Map();
  const win = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://localhost:3999/', pathname: '/c/mock-cid' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    getComputedStyle() {
      return {
        getPropertyValue: () => '',
        paddingLeft: '0px',
        paddingRight: '0px',
      };
    },
  };
  globalThis.document = document;
  globalThis.window = win;
  globalThis.fetch =
    fetchImpl ||
    (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, settings: {} }),
    }));
  return {
    document,
    window: win,
    docListeners,
    winListeners,
    cleanup() {
      stopAsyncTelemetryLoop();
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
    },
  };
}

test('1. Composable hover block schema: 35 atoms, grouping, card_break cleanup, legacy migration & lazy consumption gating', () => {
  assert.equal(OVERVIEW_MODULE_KEYS.length, 4);
  assert.equal(HOVER_ATOM_KEYS.length, 35);
  assert.equal(HOVER_ATOMIC_BLOCK_TYPES.length, 6);
  assert.equal(HOVER_BLOCK_PRESET_KEYS.length, 4);

  // Overview strictly rejects non-overview modules
  assert.deepEqual(normalizeOverviewModules(['metrics', 'kv_list', 'speed_detail', 'context']), [
    'metrics',
    'context',
  ]);

  // Leading, trailing, and consecutive card_breaks are stripped; meaningful break between atomics is kept
  const cleaned = normalizeHoverBlocks([
    { id: 'b0', type: 'card_break' },
    { id: 'h1', type: 'hero', metric: 'tps', accessory: 'sparkline' },
    { id: 'b1', type: 'card_break' },
    { id: 'b2', type: 'card_break' },
    { id: 's1', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps', 'today_tokens', 'extra_dropped'] },
    { id: 'q1', type: 'quotas' },
    { id: 'q2', type: 'quotas' }, // duplicate singleton panel dropped
    { id: 'b3', type: 'card_break' },
  ]);
  assert.deepEqual(
    cleaned.map((b) => b.type),
    ['hero', 'card_break', 'stat_row', 'quotas']
  );
  assert.deepEqual(cleaned[2].items, ['avg_tps', 'ttft', 'peak_tps', 'today_tokens']);

  // Grouping merges adjacent atomics into 1 composed card and splits at card_break / rich panels
  const mergedGroups = groupHoverBlocksForRender([
    { id: 'hdr', type: 'card_header', icon: 'bolt' },
    { id: 'h1', type: 'hero', metric: 'tps', accessory: 'sparkline' },
    { id: 's1', type: 'stat_row', items: ['avg_tps', 'ttft'] },
  ]);
  assert.equal(mergedGroups.length, 1);
  assert.equal(mergedGroups[0].kind, 'composed');
  assert.equal(mergedGroups[0].blocks.length, 3);

  const splitGroups = groupHoverBlocksForRender(cleaned);
  assert.deepEqual(
    splitGroups.map((g) => g.kind),
    ['composed', 'break', 'composed']
  );
  assert.deepEqual(
    splitGroups[2].blocks.map((b) => b.type),
    ['stat_row', 'quotas'],
    'atomic blocks and rich panels freely merge into ONE unified card unless split by card_break'
  );

  // Legacy v1 module list seamlessly converts into separate cards with card_breaks between them
  const migrated = convertModulesToHoverBlocks(['speed_detail', 'token_summary', 'quotas']);
  assert.ok(migrated.some((b) => b.type === 'hero' && b.metric === 'tps'));
  assert.equal(migrated.filter((b) => b.type === 'card_break').length, 2);
  assert.ok(migrated.some((b) => b.type === 'ratio_bar' && b.source === 'token_session'));
  assert.ok(migrated.some((b) => b.type === 'quotas'));

  // Width mode derivation from grouped cards
  assert.equal(normalizeHoverWidthMode('MEDIUM'), 'medium');
  assert.equal(normalizeHoverWidthMode('invalid'), 'auto');
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: createHoverPresetBlocks('kv_list', 'k'),
      widthMode: 'auto',
    }),
    'narrow'
  );
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: createHoverPresetBlocks('speed_detail', 's'),
      widthMode: 'auto',
    }),
    'medium'
  );
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: [
        ...createHoverPresetBlocks('speed_detail', 's'),
        { id: 'brk_w', type: 'card_break' },
        { id: 'q', type: 'quotas' },
      ],
      widthMode: 'auto',
    }),
    'medium',
    'vertically stacked medium cards stay medium instead of forcing wide'
  );
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: [
        { id: 'h1', type: 'card_header', title: 'A' },
        { id: 'hr1', type: 'hero', metric: 'tps' },
        { id: 'brk_n', type: 'card_break' },
        ...createHoverPresetBlocks('kv_list', 'k'),
      ],
      widthMode: 'auto',
    }),
    'narrow',
    'vertically stacked narrow cards stay narrow'
  );
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: [
        { id: 'metrics', type: 'metrics' },
        { id: 'brk_m', type: 'card_break' },
        { id: 'context', type: 'context' },
      ],
      metrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
      metricRows: 2,
      metricSizes: {},
      widthMode: 'auto',
    }),
    'medium',
    '2-row 4-small metrics fits inside 6 cols so stacked with context stays medium'
  );
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: [
        { id: 's4', type: 'stat_row', items: ['tps', 'ttft', 'avg_tps', 'peak_tps'] },
      ],
      widthMode: 'auto',
    }),
    'wide',
    '4-column stat_row still resolves to wide'
  );

  // card_header normalization pins header to top of each card and deduplicates extra headers within one card
  const normalizedHeaders = normalizeHoverBlocks([
    { id: 'hero_a', type: 'hero', metric: 'tps' },
    { id: 'hdr_a1', type: 'card_header', title: 'Top A' },
    { id: 'hdr_a2', type: 'card_header', title: 'Dup A' },
    { id: 'brk_ab', type: 'card_break' },
    { id: 'stat_b', type: 'stat_row', items: ['tps', 'ttft'] },
    { id: 'hdr_b', type: 'card_header', title: 'Top B' },
  ]);
  assert.deepEqual(
    normalizedHeaders.map((b) => b.id),
    ['hdr_a1', 'hero_a', 'brk_ab', 'hdr_b', 'stat_b'],
    'each card pins its single card_header to index 0'
  );

  // Width-tier capacity limits (narrow 3 stats / 6 metric cols, medium 3 stats / 9 metric cols, wide 4 stats / 12 metric cols) & non-destructive Bento overflow
  assert.deepEqual(getHoverWidthCapacity('narrow'), { maxMetricCols: 6, maxStatCols: 3 });
  assert.deepEqual(getHoverWidthCapacity('medium'), { maxMetricCols: 9, maxStatCols: 3 });
  assert.deepEqual(getHoverWidthCapacity('wide'), { maxMetricCols: 12, maxStatCols: 4 });
  const narrowBento = packMetricBentoLayout({
    rows: 1,
    metrics: ['tps', 'ttft', 'avg_tps'],
    sizes: { tps: 'wide' },
    maxCols: 6,
  });
  assert.deepEqual(narrowBento.placements.map((p) => p.key), ['tps']);
  assert.deepEqual(narrowBento.overflowKeys, ['ttft', 'avg_tps']);
  const mediumBento = packMetricBentoLayout({
    rows: 1,
    metrics: ['tps', 'ttft', 'avg_tps'],
    sizes: { tps: 'wide' },
    maxCols: 9,
  });
  assert.deepEqual(mediumBento.placements.map((p) => p.key), ['tps', 'ttft']);
  assert.deepEqual(mediumBento.overflowKeys, ['avg_tps']);
  const narrowTwoRowBento = packMetricBentoLayout({
    rows: 2,
    metrics: ['tps', 'ttft', 'avg_tps'],
    sizes: { tps: 'wide' },
    maxCols: 6,
  });
  assert.deepEqual(narrowTwoRowBento.placements.map((p) => p.key), ['tps', 'ttft', 'avg_tps']);
  assert.deepEqual(narrowTwoRowBento.overflowKeys, []);
  // Auto width picks 'wide' when 2 wide Bento tiles need 12 tracks
  assert.equal(
    resolveEffectiveHoverWidthMode({
      blocks: [{ id: 'metrics', type: 'metrics' }],
      metrics: ['tps', 'ttft'],
      metricSizes: { tps: 'wide', ttft: 'wide' },
      widthMode: 'auto',
    }),
    'wide'
  );

  // Strict on-demand consumption range & modelBreakdown gating
  const speedLayout = { blocks: createHoverPresetBlocks('speed_detail', 's') };
  assert.deepEqual(getRequiredHoverConsumptionRanges(speedLayout), []);
  assert.equal(doesHoverLayoutNeedModelBreakdown(speedLayout), false);

  const scalarHistoryLayout = {
    blocks: [{ id: 's1', type: 'stat_row', items: ['today_tokens', 'month_cost'] }],
  };
  assert.deepEqual(getRequiredHoverConsumptionRanges(scalarHistoryLayout), ['today', '30d']);
  assert.equal(doesHoverLayoutNeedModelBreakdown(scalarHistoryLayout), false);

  const topModelsLayout = {
    blocks: [{ id: 'r1', type: 'ratio_bar', source: 'top_models', range: '7d' }],
  };
  assert.deepEqual(getRequiredHoverConsumptionRanges(topModelsLayout), ['7d']);
  assert.equal(doesHoverLayoutNeedModelBreakdown(topModelsLayout), true);

  // Uncustomized context slot keeps decoupled hoverLegendMode
  const uncustomizedCtx = resolveEffectiveSlotHoverLayout('context', {
    capsuleSlotConfigs: { context: { hoverLegendMode: 'hidden' } },
    hoverModuleConfigs: { context: { legendMode: 'detailed' } },
  });
  assert.equal(uncustomizedCtx.isCustom, false);
  assert.equal(uncustomizedCtx.moduleConfigs.context.legendMode, 'hidden');
});

test('2. Full settings schema (`hoverBlocks`), portable backup round-trip, structure presets & cross-window equivalence', () => {
  const customBlocks = [
    { id: 'hdr1', type: 'card_header', icon: 'bolt', title: '我的速度卡', badgeMetric: 'active_model' },
    { id: 'hero1', type: 'hero', metric: 'stream_tps', accessory: 'sparkline' },
    { id: 'row1', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps', 'cache_hit'] },
    { id: 'brk1', type: 'card_break' },
    { id: 'row2', type: 'stat_row', items: ['today_tokens', 'month_tokens'] },
  ];
  const raw = {
    hoverBlocks: customBlocks,
    hoverWidthMode: 'medium',
    hoverSlotLayouts: {
      tps: {
        blocks: createHoverPresetBlocks('speed_detail', 'tps'),
        widthMode: 'wide',
      },
      quota_current: {
        blocks: [{ id: 'quotas', type: 'quotas' }],
        moduleConfigs: { quotas: { poolFamily: 'gemini' } },
      },
      context: {
        blocks: [],
      },
    },
  };
  const full = normalizeFullSettings(raw);
  assert.equal(full.hoverBlocks.length, 5);
  assert.equal(full.hoverBlocks[0].title, '我的速度卡');
  assert.equal(full.hoverBlocks[0].badgeMetric, 'active_model');
  assert.equal(full.hoverSlotLayouts.tps.widthMode, 'wide');
  assert.deepEqual(full.hoverSlotLayouts.context.blocks, []);
  assert.equal(full.hoverSlotLayouts.quota_current.moduleConfigs.quotas.poolFamily, 'gemini');

  // Portable backup round-trip preserves hoverBlocks and hoverSlotLayouts
  const exportedJson = buildExportableSettingsJson(full);
  const imported = parseImportedSettingsJson(exportedJson);
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.patch.hoverBlocks, full.hoverBlocks);
  assert.deepEqual(imported.patch.hoverSlotLayouts, full.hoverSlotLayouts);

  // Structure preset snapshot includes hoverBlocks & hoverSlotLayouts
  const snap = normalizeStructurePresetSnapshot(full);
  assert.deepEqual(snap.hoverBlocks, full.hoverBlocks);
  assert.deepEqual(snap.hoverSlotLayouts, full.hoverSlotLayouts);

  // Cross-window reconciliation detects hoverBlocks changes
  const baseTel = { settings: normalizeFullSettings({}) };
  const changedBlocksTel = { settings: { ...baseTel.settings, hoverBlocks: full.hoverBlocks } };
  assert.equal(isEquivalentTelemetry(baseTel, changedBlocksTel), false);
  assert.equal(
    isEquivalentTelemetry(changedBlocksTel, {
      settings: { ...baseTel.settings, hoverBlocks: structuredClone(full.hoverBlocks) },
    }),
    true
  );

  // Panorama resolver uses hoverBlocks when present, falls back to hoverModules (3 cards separated by card_break) when null
  const panCustom = resolveEffectivePanoramaHoverLayout(full);
  assert.equal(panCustom.blocks.length, 5);
  const panDefault = resolveEffectivePanoramaHoverLayout(normalizeFullSettings({}));
  assert.deepEqual(
    panDefault.blocks.filter((b) => b.type !== 'card_break').map((b) => b.type),
    [...DEFAULT_HOVER_MODULES]
  );
  assert.equal(
    groupHoverBlocksForRender(panDefault.blocks).filter((g) => g.kind === 'composed').length,
    3
  );
});

test('3. HoverCanvasHost & HoverComposedCard: merge atomics, split on card_break, render all 4 presets + context bar + quotas poolFamily', () => {
  const env = setupDomEnv();
  try {
    setI18nLanguage('zh-CN');
    const mockData = buildStructurePreviewTelemetry({}, {});
    const container = env.document.createElement('div');
    const editedParts = [];
    const openedMenus = [];
    let removedBreakId = '';

    const host = createHoverCanvasHost({
      containerEl: container,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onEditBlockPart: (blockId, partKey, _el, extra) => {
        editedParts.push({ blockId, partKey, extra });
      },
      onClickBlockMenu: (blockId) => {
        openedMenus.push(blockId);
      },
      onAddBlockIntoCard: () => {},
      onReorderBlocks: () => {},
      onRemoveCardBreak: (blockId) => {
        removedBreakId = blockId;
      },
    });

    // Combine Speed preset + card_break + Token preset + Consumption preset + Context ratio bar + Quotas panel
    const blocks = normalizeHoverBlocks([
      ...createHoverPresetBlocks('speed_detail', 'spd'),
      { id: 'brk_mid', type: 'card_break' },
      ...createHoverPresetBlocks('token_summary', 'tok'),
      { id: 'bar_ctx', type: 'ratio_bar', source: 'context' },
      { id: 'bar_top', type: 'ratio_bar', source: 'top_models', range: '7d' },
      ...createHoverPresetBlocks('kv_list', 'kv'),
      { id: 'quotas', type: 'quotas' },
    ]);

    const scopedData = {
      ...mockData,
      settings: {
        ...mockData.settings,
        hoverSyncOverviewMetrics: false,
        hoverModuleConfigs: normalizeModuleConfigs({
          quotas: { poolFamily: 'claude' },
        }),
      },
    };
    host.update({ blocks, data: scopedData, filterPoolFamily: 'gemini' });

    // Exactly 2 unified cards (Card 1 = speed_detail; Card 2 = token_summary + context bar + top_models + kv_list + quotas all merged!)
    const composedCards = container.querySelectorAll('.hover-composed-card');
    assert.equal(composedCards.length, 2);
    assert.equal(container.children.length, 2, 'container only mounts card nodes');
    const visibleMergeBtns = Array.from(container.querySelectorAll('.hover-card-merge-btn')).filter(
      (btn) => !btn.parentNode?.hasAttribute?.('hidden')
    );
    assert.equal(visibleMergeBtns.length, 1);

    // Card 1: speed_detail renders sparkline polyline + 3 stat cells + dual meta line + whole-row drag (no 6-dot grip) + in-card + row button
    assert.ok(composedCards[0].querySelector('.hover-speed-spark-line').getAttribute('points'));
    assert.equal(composedCards[0].querySelectorAll('.hover-stat-cell').length, 3);
    assert.ok(composedCards[0].querySelector('.hover-meta-line'));
    assert.equal(composedCards[0].querySelectorAll('.hover-block-drag-grip').length, 0);
    assert.equal(composedCards[0].querySelectorAll('.hover-block-row.is-row-draggable').length, 4);
    assert.ok(composedCards[0].querySelector('.hover-card-inline-add-btn'));

    // Non-overlapping flex action button exists inside .hover-block-actions for every atomic row
    const firstMenuBtn = composedCards[0].querySelector('.hover-block-actions .hover-block-menu-btn');
    assert.ok(firstMenuBtn);
    firstMenuBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(openedMenus.length, 1);

    // Direct click on a stat_row cell reports (blockId, 'stat_item', { itemIndex, atomKey })
    const secondStatCell = composedCards[0].querySelectorAll('.hover-stat-cell')[1];
    secondStatCell.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(editedParts[0].partKey, 'stat_item');
    assert.equal(editedParts[0].extra.atomKey, 'ttft');

    // Card 2: token_summary + context 10-channel meter + top 3 models + kv rows + quotas panel ALL merged into Card 2!
    assert.match(composedCards[1].querySelector('.hover-speed-hero-num').textContent, /1,754,800/);
    assert.match(composedCards[1].querySelector('.hover-token-cache-badge').textContent, /94\.5%/);
    assert.ok(composedCards[1].querySelector('.ctx-segment-meter'));
    const topModelRows = composedCards[1].querySelectorAll('.hover-cons-model-row');
    assert.equal(topModelRows.length, 3);
    assert.equal(
      topModelRows[0].querySelector('.hover-cons-model-name').textContent.includes('MODEL_PLACEHOLDER_'),
      false,
      'top_models renders formatted displayText rather than raw placeholder IDs'
    );
    assert.ok(composedCards[1].querySelectorAll('.hover-kv-row').length >= 5);
    const poolRows = composedCards[1].querySelectorAll('.quota-pool-row');
    assert.equal(poolRows.length, 1, 'quotas panel is merged inside Card 2');
    assert.match(poolRows[0].textContent, /Claude/);

    // Scalar history hero (`month_tokens`) with stale accessory:'sparkline' must NOT draw a fake TPS sparkline
    const noSparkContainer = env.document.createElement('div');
    const noSparkHost = createHoverCanvasHost({
      containerEl: noSparkContainer,
      mode: 'hover',
      preview: true,
      previewEditable: false,
    });
    noSparkHost.update({
      blocks: normalizeHoverBlocks([
        { id: 'hdr_def', type: 'card_header', titleKey: 'hoverBlock.card_header' },
        { id: 'hero_m', type: 'hero', metric: 'month_tokens', accessory: 'sparkline' },
      ]),
      data: scopedData,
    });
    assert.equal(
      noSparkContainer.querySelector('.hover-speed-spark-wrap').hasAttribute('hidden'),
      true,
      'non-series atom suppresses fake TPS sparkline'
    );
    assert.notEqual(
      noSparkContainer.querySelector('.hover-comp-header-text').textContent,
      '卡片标题行',
      'legacy hoverBlock.card_header titleKey migrates to live default title'
    );
    noSparkHost.destroy();

    // Editable hero with accessory:'none' on sparkline-capable metric exposes 1-click '+ sparkline' affordance
    const editHeroParts = [];
    const editHeroContainer = env.document.createElement('div');
    const editHeroHost = createHoverCanvasHost({
      containerEl: editHeroContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onEditBlockPart: (blockId, partKey) => editHeroParts.push({ blockId, partKey }),
    });
    editHeroHost.update({
      blocks: normalizeHoverBlocks([{ id: 'hero_tps', type: 'hero', metric: 'tps', accessory: 'none' }]),
      data: scopedData,
    });
    const addAccBtn = editHeroContainer.querySelector('.hover-hero-add-acc-btn');
    assert.ok(addAccBtn && !addAccBtn.hasAttribute('hidden'), 'editable hero shows 1-click + sparkline button when accessory is none');
    addAccBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(editHeroParts, [{ blockId: 'hero_tps', partKey: 'hero_add_sparkline' }]);
    editHeroHost.destroy();

    // Width-tier capacity enforcement inside HoverCanvasHost (narrow=3 stats/6 metric cols, medium=3 stats/9 metric cols, wide=4 stats/12 metric cols)
    const capContainer = env.document.createElement('div');
    const capHost = createHoverCanvasHost({
      containerEl: capContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
    });
    const capBlocks = normalizeHoverBlocks([
      { id: 'metrics', type: 'metrics' },
      { id: 'st_cap', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps', 'stream_tps'] },
    ]);
    const capData = {
      ...scopedData,
      settings: {
        ...scopedData.settings,
        hoverSyncOverviewMetrics: false,
        hoverMetrics: ['tps', 'ttft', 'avg_tps'],
        hoverMetricRows: 1,
        hoverMetricSizes: { tps: 'wide' },
      },
    };
    capHost.update({ blocks: capBlocks, data: capData, widthMode: 'narrow' });
    assert.equal(capContainer.querySelectorAll('.matrix-cell').length, 1, 'narrow caps 1-row wide metric to 1 tile');
    assert.equal(capContainer.querySelector('.hover-stat-grid').getAttribute('data-cols'), '3', 'narrow fits 3 stat columns');
    assert.equal(capContainer.querySelectorAll('.hover-stat-cell').length, 3, 'narrow renders 3 stat cells cleanly');
    assert.equal(capContainer.querySelector('.hover-stat-overflow-pill').textContent, '+1', 'edit preview shows +1 overflow pill for 4th stat');
    assert.equal(capContainer.querySelector('.hover-stat-add-btn').hasAttribute('hidden'), true, 'narrow hides stat + once >= 3 items');

    capHost.update({ blocks: capBlocks, data: capData, widthMode: 'medium' });
    assert.equal(capContainer.querySelectorAll('.matrix-cell').length, 2, 'medium fits wide + sm (9 tracks)');
    assert.equal(capContainer.querySelector('.hover-stat-grid').getAttribute('data-cols'), '3', 'medium fits 3 stat columns');
    assert.equal(capContainer.querySelectorAll('.hover-stat-cell').length, 3, 'medium keeps 3 spacious stat cells');
    assert.equal(capContainer.querySelector('.hover-stat-overflow-pill').textContent, '+1');
    assert.equal(capContainer.querySelector('.hover-stat-add-btn').hasAttribute('hidden'), true, 'medium hides stat + at 3 items');

    capHost.update({ blocks: capBlocks, data: capData, widthMode: 'wide' });
    assert.equal(capContainer.querySelectorAll('.matrix-cell').length, 3, 'wide restores all 3 metric tiles (12 tracks)');
    assert.equal(capContainer.querySelectorAll('.hover-stat-cell').length, 4, 'wide restores all 4 stat cells non-destructively');
    assert.equal(capContainer.querySelector('.hover-stat-overflow-pill').hasAttribute('hidden'), true);

    // When editable stat_row has room (< colCap), add slot renders as a full in-grid ghost module column
    capHost.update({
      blocks: normalizeHoverBlocks([{ id: 'st_room', type: 'stat_row', items: ['avg_tps', 'ttft'] }]),
      data: capData,
      widthMode: 'narrow',
    });
    const roomGrid = capContainer.querySelector('.hover-stat-grid');
    const roomAddSlot = roomGrid?.querySelector('.hover-stat-add-btn');
    assert.ok(roomAddSlot && !roomAddSlot.hasAttribute('hidden'), 'add ghost module sits inside .hover-stat-grid');
    assert.equal(roomGrid.getAttribute('data-cols'), '3', '2 stats + 1 ghost module occupy 3 equal grid columns');
    capHost.destroy();

    // Clicking top merge button on Card 2 triggers onRemoveCardBreak('brk_mid')
    visibleMergeBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(removedBreakId, 'brk_mid');

    // Cross-card drag: dragging a rich panel (`metrics`) into an atomic card merges them into ONE card!
    let draggedResultBlocks = null;
    const dragContainer = env.document.createElement('div');
    env.document.body.appendChild(dragContainer);
    const dragHost = createHoverCanvasHost({
      containerEl: dragContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onReorderBlocks: (next) => {
        draggedResultBlocks = next;
      },
    });
    const dragInitial = normalizeHoverBlocks([
      { id: 'metrics', type: 'metrics' },
      { id: 'brk_1', type: 'card_break' },
      { id: 'hdr_1', type: 'card_header', title: 'Speed' },
      { id: 'hero_1', type: 'hero', atom: 'tps' },
    ]);
    dragHost.update({ blocks: dragInitial, data: scopedData });
    assert.equal(dragContainer.children.length, 2);
    dragContainer.children[0].getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 90, width: 320, height: 90 });
    dragContainer.children[1].getBoundingClientRect = () => ({ left: 0, top: 100, right: 320, bottom: 260, width: 320, height: 160 });
    const metricsRow = dragContainer.children[0].querySelector('.hover-block-row[data-block-id="metrics"]');
    assert.ok(metricsRow);
    assert.equal(dragContainer.querySelectorAll('.hover-block-drag-grip').length, 0);
    metricsRow.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 20, clientY: 40, preventDefault() {}, stopPropagation() {} });
    // Even if dropped at the very top (clientY=105) of Card 2 which starts with card_header, metrics clamps below hdr_1
    env.document.dispatchEvent({ type: 'pointermove', clientX: 20, clientY: 105, preventDefault() {} });
    assert.equal(dragContainer.classList.contains('is-dragging-blocks'), true);
    assert.equal(dragContainer.children.length, 1, 'live re-grouping merges metrics into Card 2 while dragging');
    env.document.dispatchEvent({ type: 'pointerup', clientX: 20, clientY: 105, preventDefault() {} });
    assert.ok(Array.isArray(draggedResultBlocks));
    assert.equal(draggedResultBlocks.some((b) => b.type === 'card_break'), false, 'merged into single card with no card_break');
    assert.deepEqual(
      draggedResultBlocks.map((b) => b.id),
      ['hdr_1', 'metrics', 'hero_1']
    );
    dragHost.destroy();
    dragContainer.remove();

    // Verify offsetParent mismatch never double-counts Card 2 row offsetTop when dragging down
    let offsetDraggedResult = null;
    const offsetContainer = env.document.createElement('div');
    env.document.body.appendChild(offsetContainer);
    const offsetHost = createHoverCanvasHost({
      containerEl: offsetContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onReorderBlocks: (next) => {
        offsetDraggedResult = next;
      },
    });
    offsetHost.update({
      blocks: normalizeHoverBlocks([
        { id: 'c1_hero', type: 'hero', metric: 'tps' },
        { id: 'brk_off', type: 'card_break' },
        { id: 'c2_hdr', type: 'card_header', title: 'Card 2' },
        { id: 'c2_bar', type: 'ratio_bar', source: 'top_models', range: 'today' },
        { id: 'c2_kv', type: 'kv_list', items: ['quota_tightest', 'tps'] },
        { id: 'c2_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
      ]),
      data: scopedData,
    });
    const fakeWrongOffsetParent = env.document.createElement('div');
    offsetContainer.children[0].getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 200, width: 320, height: 200 });
    offsetContainer.children[1].getBoundingClientRect = () => ({ left: 0, top: 210, right: 320, bottom: 520, width: 320, height: 310 });
    const c2RowsHost = offsetContainer.children[1].querySelector('.hover-composed-rows');
    c2RowsHost.getBoundingClientRect = () => ({ left: 10, top: 220, right: 310, bottom: 500, width: 300, height: 280 });
    const c2RowRects = {
      c2_hdr: { top: 220, height: 24, badOffsetTop: 230 },
      c2_bar: { top: 254, height: 80, badOffsetTop: 264 },
      c2_kv: { top: 344, height: 90, badOffsetTop: 354 },
      c2_meta: { top: 444, height: 24, badOffsetTop: 454 },
    };
    for (const [bid, geom] of Object.entries(c2RowRects)) {
      const rowEl = offsetContainer.children[1].querySelector(`[data-block-id="${bid}"]`);
      rowEl.offsetParent = fakeWrongOffsetParent;
      rowEl.offsetTop = geom.badOffsetTop;
      rowEl.offsetHeight = geom.height;
      rowEl.getBoundingClientRect = () => ({
        left: 10,
        top: geom.top,
        right: 310,
        bottom: geom.top + geom.height,
        width: 300,
        height: geom.height,
      });
    }
    const c2BarRow = offsetContainer.children[1].querySelector('[data-block-id="c2_bar"]');
    c2BarRow.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 60, clientY: 280, preventDefault() {}, stopPropagation() {} });
    env.document.dispatchEvent({ type: 'pointermove', clientX: 60, clientY: 465, preventDefault() {} });
    env.document.dispatchEvent({ type: 'pointerup', clientX: 60, clientY: 465, preventDefault() {} });
    assert.ok(Array.isArray(offsetDraggedResult));
    assert.deepEqual(
      offsetDraggedResult.filter((b) => b.id.startsWith('c2_')).map((b) => b.id),
      ['c2_hdr', 'c2_kv', 'c2_meta', 'c2_bar'],
      'dragging c2_bar down past c2_kv and c2_meta drops at bottom even if offsetParent differs'
    );
    offsetHost.destroy();
    offsetContainer.remove();

    host.destroy();

    // Verify live mode (`previewEditable: false`) renders NO merge pill & NO block menu buttons
    const liveContainer = env.document.createElement('div');
    const liveHost = createHoverCanvasHost({
      containerEl: liveContainer,
      mode: 'hover',
      previewEditable: false,
    });
    liveHost.update({ blocks, data: scopedData, filterPoolFamily: 'gemini' });
    assert.equal(liveContainer.querySelectorAll('.hover-composed-card').length, 2);
    assert.equal(liveContainer.querySelectorAll('.hover-card-merge-btn').length, 0);
    assert.equal(liveContainer.querySelectorAll('.hover-block-menu-btn').length, 0);
    liveHost.destroy();
  } finally {
    env.cleanup();
  }
});

test('4. SettingsStructureTab Hover editor: target ordering, categorized + Add menu expands starter preset into editable blocks', async () => {
  const savedPatches = [];
  const env = setupDomEnv(async (url, opts) => {
    if (String(url).includes('/api/settings') && opts?.method === 'POST') {
      const body = JSON.parse(opts.body);
      savedPatches.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, settings: body }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
  });
  try {
    setI18nLanguage('zh-CN');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'hover',
      monitorVisible: true,
    });
    const tab = SettingsStructureTab({});
    const initialSettings = normalizeFullSettings({
      topbarCapsuleSlots: ['context', 'tps', 'gemini_5h'],
      hoverModules: [...DEFAULT_HOVER_MODULES],
      hoverSlotLayouts: {
        tps: {
          blocks: createHoverPresetBlocks('speed_detail', 'tps'),
          widthMode: 'medium',
        },
      },
    });
    tab.refs.renderSettings(initialSettings);

    const { hoverTargetSelect, hoverWidthSwitch, hoverSyncOverviewToggle, hoverPreviewHost, hoverModuleAddSlot } =
      tab.refs;

    // Verify dropdown order: Panorama #1 -> mounted slots -> divider -> unmounted
    hoverTargetSelect.el.querySelector('.select-trigger').dispatchEvent({
      type: 'click',
      stopPropagation() {},
    });
    const optBtns = hoverTargetSelect.el.querySelectorAll('.select-option');
    assert.ok(optBtns.length > 4);
    assert.match(optBtns[0].textContent, /悬浮窗全景/);
    assert.equal(optBtns[0].classList.contains('has-divider-after'), true);
    assert.match(optBtns[1].textContent, /上下文/);
    assert.match(optBtns[2].textContent, /速度|tok\/s/i);
    assert.match(optBtns[3].textContent, /Gemini 5h/);
    assert.equal(optBtns[3].classList.contains('has-divider-after'), true);

    // Switch to uncustomized 'ttft' slot -> starts directly as composable [card_header, hero] in 1 card
    const ttftDefault = resolveEffectiveSlotHoverLayout('ttft', {});
    assert.deepEqual(
      ttftDefault.blocks.map((b) => b.type),
      ['card_header', 'hero']
    );
    assert.equal(resolveEffectiveHoverWidthMode(ttftDefault), 'narrow');

    // Switch to 'tps' slot -> renders 4 expanded speed_detail atomic blocks inside 1 composed card
    optBtns[2].dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(hoverPreviewHost.getActiveKeys(), ['card_header', 'hero', 'stat_row', 'meta_line']);
    assert.equal(hoverWidthSwitch.el.querySelectorAll('.seg-btn')[2].classList.contains('is-active'), true);
    assert.equal(hoverSyncOverviewToggle.el.parentNode.hasAttribute('hidden'), true);

    // Click in-card `+ 往此卡片加一行` -> offers 6 atomic rows + 4 rich panels (10 items) and appends directly INTO Card 1!
    const inCardAddBtn = tab.el.querySelector('.hover-card-inline-add-btn');
    assert.ok(inCardAddBtn, 'composed card exposes inline add-row button');
    inCardAddBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    const rowMenuItems = tab.el.querySelectorAll('.hover-add-menu-item');
    assert.equal(rowMenuItems.length, 10, 'in-card add menu offers all 6 atomic rows + 4 rich panels');
    // Pick rich panel 'quotas' (index 8: 6 atomic + metrics(6), context(7), quotas(8)) right into Card 1!
    rowMenuItems[8].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      hoverPreviewHost.getActiveBlocks().some((b) => b.type === 'card_break'),
      false,
      'in-card add merges rich panel directly inside the same unified card'
    );
    assert.equal(hoverPreviewHost.getActiveBlocks().length, 5);
    assert.equal(hoverPreviewHost.getActiveBlocks()[4].type, 'quotas');

    // Open bottom `+ 添加内容` menu and click 2nd starter kit ("Token 缓存组合")
    const addBtn = hoverModuleAddSlot.el.querySelector('button') || hoverModuleAddSlot.el;
    assert.match(addBtn.textContent, /添加内容/);
    addBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    const addMenuItems = tab.el.querySelectorAll('.hover-add-menu-item');
    assert.ok(addMenuItems.length >= 10, 'add menu should show templates, full modules, and single rows');
    assert.ok(
      tab.el.querySelectorAll('.hover-add-menu-desc').length >= 10,
      'add menu items include plain 1-line descriptions for beginners'
    );
    // 2nd item is token_summary preset -> auto-prepends card_break because previous block is atomic!
    addMenuItems[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));

    const updatedBlocks = hoverPreviewHost.getActiveBlocks();
    assert.ok(updatedBlocks.some((b) => b.type === 'card_break'), 'adding 2nd starter kit inserts card_break');
    assert.ok(updatedBlocks.some((b) => b.type === 'ratio_bar' && b.source === 'token_session'));
    const persisted = savedPatches.find((p) => Array.isArray(p.hoverSlotLayouts?.tps?.blocks));
    assert.ok(persisted, 'expanding preset should persist hoverSlotLayouts[tps].blocks');

    tab.destroy();
  } finally {
    env.cleanup();
  }
});

test('5. Live WindowOverlayShell: 0 fetch when unused, consumption-presets for scalar history atoms, consumption&range ONLY for top_models, and empty suppression', async () => {
  const consumptionCalls = [];
  const mockConsResp = {
    consumption: {
      selectedRange: { key: '7d' },
      account: {
        totalTokens: 99500000,
        inputTokens: 10000000,
        cacheReadTokens: 86000000,
        outputTokens: 3500000,
        costUsd: 16.25,
        calls: 210,
        cacheHitPct: 89.6,
      },
      presets: {
        today: { account: { totalTokens: 12300000, costUsd: 2.1, calls: 24 } },
        '7d': { account: { totalTokens: 99500000, costUsd: 16.25, calls: 210 } },
        '30d': { account: { totalTokens: 420000000, costUsd: 68.4, calls: 920 } },
      },
    },
    modelBreakdown: [
      {
        modelKey: 'MODEL_PLACEHOLDER_M37',
        modelLabel: 'Gemini 4 Carbon (High)',
        totalTokens: 70000000,
        costUsd: 11.4,
        calls: 140,
      },
    ],
  };

  let liveBaseTel = null;
  const env = setupDomEnv(async (url) => {
    const u = String(url || '');
    if (u.includes('scope=consumption')) {
      consumptionCalls.push(u);
      return { ok: true, status: 200, json: async () => mockConsResp };
    }
    return { ok: true, status: 200, json: async () => liveBaseTel || { ok: true } };
  });

  let ov = null;
  try {
    setI18nLanguage('zh-CN');
    const baseTel = buildStructurePreviewTelemetry({}, {
      capsuleHoverMode: 'slot',
      hoverInteractive: true,
      topbarCapsuleSlots: ['tps', 'context', 'ttft', 'cost'],
      hoverSlotLayouts: {
        // Scalar history atoms ONLY -> must trigger lightweight scope=consumption-presets
        context: {
          blocks: [
            { id: 's1', type: 'stat_row', items: ['today_tokens', 'month_cost'] },
          ],
          widthMode: 'medium',
        },
        // top_models ratio_bar -> must trigger scope=consumption&range=7d
        ttft: {
          blocks: [
            { id: 'r1', type: 'ratio_bar', source: 'top_models', range: '7d' },
          ],
        },
        // Empty blocks -> suppresses hover tooltip
        cost: {
          blocks: [],
        },
      },
    });
    delete baseTel.hoverConsumptionByRange;
    delete baseTel.consumption;
    baseTel.usageRevision = 42;
    baseTel.endpoint = { id: 'local' };
    liveBaseTel = baseTel;

    env.window[WINDOW_BRIDGE_KEY] = { baseUrl: 'http://127.0.0.1:3999', mode: 'window-overlay' };
    telemetryStore.setState({ telemetry: baseTel, isLoading: false, minuteTick: 1 });
    ov = mountWindowOverlay();
    assert.ok(globalThis.window[WINDOW_OVERLAY_KEY]);

    const portalHost = env.document.getElementById('ag-usage-monitor-portal');
    const capsuleHost = env.document.getElementById('ag-usage-monitor-capsule');
    assert.ok(portalHost && capsuleHost);
    const hoverTip = portalHost.shadowRoot.querySelector('.wm-hover-tip');
    const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
    const slotEls = Array.from(capsuleHost.shadowRoot.querySelectorAll('.wm-cap-slot')).filter(
      (el) => !el.hasAttribute('hidden')
    );
    assert.equal(slotEls.length, 4);

    // 5a. Hover default uncustomized 'tps' slot -> 0 consumption requests
    slotEls[0].dispatchEvent({ type: 'mouseenter', clientX: 100, clientY: 16 });
    capsuleBtn?.dispatchEvent({ type: 'mouseenter', clientX: 100, clientY: 16 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hoverTip.hasAttribute('hidden'), false);
    assert.equal(consumptionCalls.length, 0, 'non-consumption slot makes zero consumption fetches');

    // 5b. Hover 'context' slot (scalar today_tokens + month_cost) -> 1 lightweight consumption-presets fetch
    slotEls[1].dispatchEvent({ type: 'mouseenter', clientX: 150, clientY: 16 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(consumptionCalls.length, 1);
    assert.match(consumptionCalls[0], /scope=consumption-presets/);
    assert.match(hoverTip.textContent, /12\.30M/);
    assert.match(hoverTip.textContent, /\$68\.40/);

    // 5c. Hover 'ttft' slot (top_models range='7d') -> fetches scope=consumption&range=7d
    slotEls[2].dispatchEvent({ type: 'mouseenter', clientX: 200, clientY: 16 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(consumptionCalls.length, 2);
    assert.match(consumptionCalls[1], /scope=consumption&range=7d/);
    assert.match(hoverTip.textContent, /Carbon/);

    // 5d. Re-hovering 'ttft' under same usageRevision reuses cache with 0 new fetches
    slotEls[0].dispatchEvent({ type: 'mouseenter', clientX: 100, clientY: 16 });
    slotEls[2].dispatchEvent({ type: 'mouseenter', clientX: 200, clientY: 16 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(consumptionCalls.length, 2, 'cached 7d slice should not re-fetch');

    // 5e. Hovering empty 'cost' slot (blocks: []) hides tooltip
    slotEls[3].dispatchEvent({ type: 'mouseenter', clientX: 250, clientY: 16 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hoverTip.hasAttribute('hidden'), true);
  } finally {
    ov?.dispose?.();
    ov?.[WINDOW_OVERLAY_METHODS.dispose]?.();
    env.cleanup();
  }
});

test('6. v1.6.5 compatibility & polish: quota_current active pool filter, tokenUnitMode CJK reactivity, clean dividers & narrow stat_row UX', async () => {
  const env = setupDomEnv();
  try {
    setI18nLanguage('zh-CN');
    assert.equal(mapSlotKeyToDefaultQuotaFamily('quota_current'), 'current');

    // Preset & meta_line default to clean spacing (no hairline divider unless opted in)
    const speedPreset = createHoverPresetBlocks('speed_detail', 'clean');
    assert.equal(speedPreset.some((b) => b.dividerTop === true), false);

    // hoverAtomRegistry honors quotas.activePool and settings.tokenUnitMode ('cjk' -> 万/亿)
    const mockData = buildStructurePreviewTelemetry({}, { tokenUnitMode: 'cjk' });
    mockData.quotas.activePool = {
      poolKey: 'claude',
      family: 'Claude',
      poolLabel: 'Claude',
      isActive: true,
      has5h: true,
      hasWeekly: true,
      usedPct: 72,
      remainingPct: 28,
      weeklyUsedPct: 44,
      weeklyRemainingPct: 56,
    };
    const cur5h = resolveHoverAtom('quota_current_5h', {
      data: mockData,
      settings: mockData.settings,
    });
    assert.match(cur5h.text, /72|28/);
    const tokAtom = resolveHoverAtom('today_tokens', {
      data: mockData,
      settings: { ...mockData.settings, tokenUnitMode: 'cjk' },
    });
    assert.match(tokAtom.text, /万|亿/, 'today_tokens formats with CJK units when tokenUnitMode is cjk');

    // QuotaPoolsWidget filters to ONLY active pool for filterPoolFamily:'current' and falls back cleanly when idle
    const qContainer = env.document.createElement('div');
    const qHost = createHoverCanvasHost({
      containerEl: qContainer,
      mode: 'hover',
      preview: true,
      previewEditable: false,
    });
    qHost.update({
      blocks: normalizeHoverBlocks([
        { id: 'bar_top', type: 'ratio_bar', source: 'top_models', range: 'today' },
        { id: 'quotas', type: 'quotas' },
      ]),
      data: mockData,
      filterPoolFamily: 'current',
    });
    const topValText = qContainer.querySelector('.hover-cons-model-val')?.textContent || '';
    assert.match(topValText, /万|亿/, 'top_models ratio_bar reflects tokenUnitMode: cjk');
    assert.equal(
      qContainer.querySelectorAll('.quota-pool-row').length,
      1,
      'quota_current default filter shows only the active model pool'
    );

    // When no pool is marked active, filterPoolFamily:'current' falls back to all pools instead of blank card
    const idleData = structuredClone(mockData);
    delete idleData.quotas.activePool;
    idleData.quotas.pools = idleData.quotas.pools.map((p) => ({ ...p, isActive: false }));
    qHost.update({
      blocks: normalizeHoverBlocks([{ id: 'quotas', type: 'quotas' }]),
      data: idleData,
      filterPoolFamily: 'current',
    });
    assert.ok(
      qContainer.querySelectorAll('.quota-pool-row').length >= 2,
      'idle current-pool filter falls back to all pools instead of empty card'
    );
    qHost.destroy();

    // Clicking +1 overflow pill in narrow mode (4 items > 3 col cap) opens dedicated stat_overflow menu with hidden items
    const overflowEvents = [];
    const ovContainer = env.document.createElement('div');
    const ovHost = createHoverCanvasHost({
      containerEl: ovContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onEditBlockPart: (blockId, partKey, _el, extra) => overflowEvents.push({ blockId, partKey, extra }),
    });
    ovHost.update({
      blocks: normalizeHoverBlocks([
        { id: 'st1', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps', 'stream_tps'] },
      ]),
      data: mockData,
      widthMode: 'narrow',
    });
    assert.equal(ovContainer.querySelectorAll('.hover-stat-cell').length, 3, 'narrow mode fits 3 stat cells cleanly');
    const pill = ovContainer.querySelector('.hover-stat-overflow-pill');
    assert.ok(pill && !pill.hasAttribute('hidden'));
    pill.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(overflowEvents, [
      { blockId: 'st1', partKey: 'stat_overflow', extra: { overflowItems: ['stream_tps'] } },
    ]);
    ovHost.destroy();
  } finally {
    env.cleanup();
  }
});

test('7. Live stepsOmitted slim payload, activePool/weekly fallbacks, real consumption-presets ranges shape & hover-aware compute flags', async () => {
  const env = setupDomEnv();
  try {
    setI18nLanguage('zh-CN');

    // 7a. Real live overlay payload has stepsOmitted:true, recentSteps:undefined, and numeric-only sparklineSteps
    const slimData = buildStructurePreviewTelemetry({}, {});
    slimData.stepsOmitted = true;
    slimData.activeConversation.recentSteps = undefined;
    slimData.activeConversation.turnCount = 6;
    slimData.activeConversation.latestDurationSec = 14.2;
    slimData.activeConversation.latestStreamSec = null;
    slimData.activeConversation.activeModelKey = 'MODEL_PLACEHOLDER_M429';
    slimData.activeConversation.activeModelLabel = 'Gemini 4 Carbon (High)';
    slimData.activeConversation.activeModelShort = 'carbon-4-high';
    slimData.activeConversation.hasKnownModel = true;
    slimData.activeConversation.latestTokPerSec = 79.2;
    slimData.activeConversation.latestOutputTokens = 1420;
    slimData.activeConversation.latestThinkingTokens = 860;
    slimData.activeConversation.latestPromptTokens = 141380;
    slimData.activeConversation.latestCacheHitPct = 94.5;
    slimData.activeConversation.agents = (slimData.activeConversation.agents || []).map((ag) => ({
      ...ag,
      recentSteps: undefined,
      turnCount: 6,
      latestDurationSec: 14.2,
      latestStreamSec: null,
      activeModelKey: 'MODEL_PLACEHOLDER_M429',
      activeModelLabel: 'Gemini 4 Carbon (High)',
      activeModelShort: 'carbon-4-high',
      hasKnownModel: true,
    }));
    if (slimData.activeConversation.aggregated) {
      slimData.activeConversation.aggregated = {
        ...slimData.activeConversation.aggregated,
        recentSteps: undefined,
        turnCount: 6,
        latestDurationSec: 14.2,
        latestStreamSec: null,
        activeModelKey: 'MODEL_PLACEHOLDER_M429',
        activeModelLabel: 'Gemini 4 Carbon (High)',
        activeModelShort: 'carbon-4-high',
        hasKnownModel: true,
        latestTokPerSec: 79.2,
        latestOutputTokens: 1420,
        latestThinkingTokens: 860,
        latestPromptTokens: 141380,
        latestCacheHitPct: 94.5,
      };
    }
    // Exact numeric-only sparklineSteps produced by projectSparklineStep (NO modelLabel/totalDurationSec/rootTurnIndex)
    slimData.activeConversation.sparklineSteps = [
      { tokPerSec: 79.2, streamTokPerSec: 120.5, ttftSec: 1.3, contextTokens: 142800 },
      { tokPerSec: 65.4, streamTokPerSec: 108.0, ttftSec: 1.6, contextTokens: 138000 },
      { tokPerSec: 72.1, streamTokPerSec: 112.0, ttftSec: 1.1, contextTokens: 131000 },
    ];

    // Default 'tps' single-metric hover card must show real model name in badge pill (never '—')
    const defaultTpsLayout = resolveEffectiveSlotHoverLayout('tps', slimData.settings);
    const tpsContainer = env.document.createElement('div');
    const tpsHost = createHoverCanvasHost({
      containerEl: tpsContainer,
      mode: 'hover',
      preview: false,
      previewEditable: false,
    });
    tpsHost.update({ blocks: defaultTpsLayout.blocks, data: slimData });
    const badgeText = tpsContainer.querySelector('.hover-card-badge')?.textContent || '';
    assert.match(badgeText, /Carbon/, 'default tps hover badge must resolve active model under stepsOmitted');
    assert.notEqual(badgeText.trim(), '—');
    assert.match(tpsContainer.querySelector('.hover-speed-hero-num')?.textContent || '', /79\.2/);
    assert.ok(tpsContainer.querySelector('.hover-speed-spark-line')?.getAttribute('points'));
    tpsHost.destroy();

    // speed_detail + step_tokens + response_tps + token_step ratio_bar all resolve cleanly under slim steps
    const detailContainer = env.document.createElement('div');
    const detailHost = createHoverCanvasHost({
      containerEl: detailContainer,
      mode: 'hover',
      preview: false,
      previewEditable: false,
    });
    detailHost.update({
      blocks: normalizeHoverBlocks([
        ...createHoverPresetBlocks('speed_detail', 'slim'),
        { id: 'st_extra', type: 'stat_row', items: ['response_tps', 'step_tokens'] },
        { id: 'rb_step', type: 'ratio_bar', source: 'token_step' },
      ]),
      data: slimData,
    });
    const detailText = detailContainer.textContent || '';
    assert.match(detailText, /14s/, 'latest_duration_output uses active.latestDurationSec under omitSteps');
    assert.match(detailText, /6\s*轮/, 'session_turns_steps uses active.turnCount under omitSteps');
    assert.match(detailText, /31\.2\s*tok\/s/, 'response_tps computes cleanly from active output/thinking split');
    assert.match(detailText, /142\.8k\s*toks/i, 'step_tokens falls back to active.latestPromptTokens + latestOutputTokens');
    const segCached = detailContainer.querySelector('.progress-seg.seg-cached');
    assert.notEqual(
      segCached?.style?.getPropertyValue?.('--seg-w') || segCached?.style?.['--seg-w'] || '0%',
      '0%',
      'token_step ratio_bar falls back to active prompt/cache/output scalars when slim step lacks token fields'
    );
    detailHost.destroy();

    // 7b. Unknown/unavailable activePool stub falls back to available pool; custom weekly uses quotas.weekly
    const fallbackQuotaData = structuredClone(slimData);
    fallbackQuotaData.quotas = {
      activePool: {
        poolKey: 'Unknown',
        family: 'Unknown',
        isAvailable: false,
        has5h: false,
        hasWeekly: false,
        usedPct: null,
        remainingPct: null,
        weeklyUsedPct: null,
        weeklyRemainingPct: null,
      },
      pools: [
        {
          poolKey: 'Gemini',
          family: 'Gemini',
          poolLabel: 'Gemini',
          has5h: true,
          hasWeekly: true,
          usedPct: 38.5,
          remainingPct: 61.5,
          weeklyUsedPct: 22,
          weeklyRemainingPct: 78,
        },
      ],
      weekly: {
        isOfficial: false,
        usedPct: 64.2,
        remainingPct: 35.8,
        resetTime: new Date(Date.now() + 7200_000).toISOString(),
      },
    };
    const q5h = resolveHoverAtom('quota_current_5h', {
      data: fallbackQuotaData,
      settings: fallbackQuotaData.settings,
    });
    assert.match(q5h.text, /38\.5%/, 'unavailable Unknown activePool falls back to first available pool');
    const qWk = resolveHoverAtom('quota_current_weekly', {
      data: fallbackQuotaData,
      settings: fallbackQuotaData.settings,
    });
    assert.match(qWk.text, /64\.2%/, 'custom weekly mode resolves from quotas.weekly');

    // 7c. resolveConsumptionComputeFlags stays zero-overhead for default hover, and preserves hover consumption demand when Consumption tab is hidden
    const emptyConsDefaultHover = resolveConsumptionComputeFlags({
      consumptionModules: [],
      capsuleHoverMode: 'slot',
    });
    assert.equal(emptyConsDefaultHover.any, false);
    assert.equal(emptyConsDefaultHover.modelBreakdown, false);

    const emptyConsCustomHover = resolveConsumptionComputeFlags({
      consumptionModules: [],
      capsuleHoverMode: 'slot',
      hoverSlotLayouts: {
        tps: {
          blocks: [
            { id: 's1', type: 'stat_row', items: ['today_tokens'] },
            { id: 'r1', type: 'ratio_bar', source: 'top_models', range: '7d' },
          ],
        },
      },
    });
    assert.equal(emptyConsCustomHover.any, true);
    assert.equal(emptyConsCustomHover.modelBreakdown, true);
    assert.ok(emptyConsCustomHover.presetRanges.includes('today'));
    assert.ok(emptyConsCustomHover.presetRanges.includes('7d'));

    const disabledHoverFlags = resolveConsumptionComputeFlags({
      consumptionModules: [],
      capsuleHoverMode: 'off',
      hoverSlotLayouts: {
        tps: {
          blocks: [{ id: 'r1', type: 'ratio_bar', source: 'top_models', range: '7d' }],
        },
      },
    });
    assert.equal(disabledHoverFlags.any, false);
  } finally {
    env.cleanup();
  }

  // 7d. Live WindowOverlayShell parses real scope=consumption-presets `{ ranges }` payload and invalidates cache on `consumption.revision` bump
  let revisionCounter = 101;
  const presetCalls = [];
  let liveTel = null;
  const ovEnv = setupDomEnv(async (url) => {
    const u = String(url || '');
    if (u.includes('scope=consumption-presets')) {
      presetCalls.push(u);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          scope: 'consumption-presets',
          usageRevision: revisionCounter,
          ranges: {
            today: {
              account: {
                totalTokens: revisionCounter === 101 ? 8_400_000 : 9_600_000,
                costUsd: 1.5,
                calls: 18,
              },
              modelBreakdown: [
                {
                  modelKey: 'MODEL_PLACEHOLDER_M429',
                  modelLabel: 'Gemini 4 Carbon (High)',
                  totalTokens: 8_400_000,
                  calls: 18,
                },
              ],
            },
            '30d': {
              account: { totalTokens: 120_000_000, costUsd: 24.5, calls: 300 },
              modelBreakdown: [],
            },
            'cycle:Carbon': {
              account: { totalTokens: 1, costUsd: 0.01, calls: 1 },
              modelBreakdown: [],
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => liveTel || { ok: true } };
  });

  let ov = null;
  try {
    setI18nLanguage('zh-CN');
    const tel = buildStructurePreviewTelemetry({}, {
      capsuleHoverMode: 'slot',
      hoverInteractive: true,
      topbarCapsuleSlots: ['tps'],
      hoverSlotLayouts: {
        tps: {
          blocks: [{ id: 's1', type: 'stat_row', items: ['today_tokens', 'month_cost'] }],
        },
      },
    });
    delete tel.hoverConsumptionByRange;
    delete tel.usageRevision;
    tel.consumption = { revision: 101 };
    tel.endpoint = { id: 'local' };
    liveTel = tel;

    ovEnv.window[WINDOW_BRIDGE_KEY] = { baseUrl: 'http://127.0.0.1:3999', mode: 'window-overlay' };
    telemetryStore.setState({ telemetry: tel, isLoading: false, minuteTick: 1 });
    ov = mountWindowOverlay();

    const portalHost = ovEnv.document.getElementById('ag-usage-monitor-portal');
    const capsuleHost = ovEnv.document.getElementById('ag-usage-monitor-capsule');
    const hoverTip = portalHost.shadowRoot.querySelector('.wm-hover-tip');
    const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
    const slotEl = capsuleHost.shadowRoot.querySelector('.wm-cap-slot');

    slotEl.dispatchEvent({ type: 'mouseenter', clientX: 80, clientY: 16 });
    capsuleBtn?.dispatchEvent({ type: 'mouseenter', clientX: 80, clientY: 16 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(presetCalls.length, 1);
    assert.match(hoverTip.textContent, /8\.40M/, 'real ranges.today payload populates today_tokens');
    assert.match(hoverTip.textContent, /\$24\.50/, 'real ranges.30d payload populates month_cost');

    // Bumping consumption.revision invalidates cache and refreshes value
    revisionCounter = 102;
    const nextTel = { ...tel, consumption: { revision: 102 } };
    liveTel = nextTel;
    telemetryStore.setState({ telemetry: nextTel, isLoading: false, minuteTick: 2 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(presetCalls.length, 2, 'consumption.revision change invalidates hover consumption cache');
    assert.match(hoverTip.textContent, /9\.60M/);
  } finally {
    ov?.dispose?.();
    ov?.[WINDOW_OVERLAY_METHODS.dispose]?.();
    ovEnv.cleanup();
  }
});

test('8. Structure preview cards keep authentic top-level surface tokens (no .panel .panel gray inversion)', () => {
  const env = setupDomEnv();
  try {
    setI18nLanguage('zh-CN');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'hover',
      monitorVisible: true,
    });
    const tab = SettingsStructureTab({});
    tab.refs.renderSettings(normalizeFullSettings({}));

    const { mountSection, hoverSection, overviewSection, consumptionSection, stepsSection } =
      tab.refs;

    assert.equal(mountSection.el.classList.contains('panel'), true, 'Mount section retains panel surface');
    assert.equal(mountSection.el.classList.contains('is-canvas-pane'), false);

    const hoverHeaderRow = hoverSection.el.querySelector('.collapsible-header-row');
    assert.equal(
      hoverHeaderRow.querySelector('.collapsible-title-text'),
      null,
      'Hover pane omits redundant section title'
    );
    assert.ok(
      hoverHeaderRow.querySelector('.hover-target-width-wrap .segmented'),
      'Width switch sits directly in the top header row left slot'
    );
    const hoverTargetToolbar = hoverSection.el.querySelector('.hover-target-toolbar');
    assert.ok(hoverTargetToolbar.querySelector('.hover-target-select-wrap'));
    assert.equal(
      hoverTargetToolbar.querySelector('.hover-target-width-wrap'),
      null,
      'Target select bar owns the entire toolbar row'
    );

    for (const [label, sec] of [
      ['hover', hoverSection],
      ['overview', overviewSection],
      ['consumption', consumptionSection],
      ['steps', stepsSection],
    ]) {
      assert.equal(
        sec.el.classList.contains('collapsible-section'),
        true,
        `${label} keeps collapsible-section contract`
      );
      assert.equal(
        sec.el.classList.contains('is-canvas-pane'),
        true,
        `${label} mounts directly on canvas surface`
      );
      assert.equal(
        sec.el.classList.contains('panel'),
        false,
        `${label} must not wrap real preview cards inside an outer .panel`
      );
      assert.ok(
        sec.el.querySelector('.panel.structure-options-panel'),
        `${label} groups bottom options in a clean top-level .panel`
      );
    }

    const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const stylesCss = fs.readFileSync(path.join(panelDir, 'styles.css'), 'utf8');
    assert.doesNotMatch(
      stylesCss,
      /\.structure-preview-canvas\s+\.matrix-cell[\s\S]*?--modern-surface-subtle/,
      'Preview .matrix-cell must not be downgraded to --modern-surface-subtle'
    );
    assert.match(
      stylesCss,
      /\.step-table-preview-host\s*\{[^}]*background:\s*var\(--modern-surface-card\);/,
      'Step table preview host uses authentic card surface'
    );
    assert.match(
      stylesCss,
      /\.mount-live-hover-card\s*\{[^}]*background:\s*var\(--modern-canvas-bg\);/,
      'Mount live hover preview popup matches live .wm-hover-tip canvas background'
    );
    assert.match(
      stylesCss,
      /\.mount-live-hover-card\s+\.wm-hover-widgets\s*>\s*\.hover-composed-card:not\(\.is-bare-matrix\)\s*\{[^}]*background:\s*var\(--panel-bg\);/,
      'Mount live hover cards restore top-level --panel-bg surface'
    );

    tab.destroy();
  } finally {
    env.cleanup();
  }
});

test('9. Hover editor add/edit/delete/width/target motion triggers cleanly and suppresses passive ticks & reduced motion', () => {
  const env = setupDomEnv();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevMatchMedia = env.window.matchMedia;
  let reducedMotion = false;
  const rafQueue = [];
  let rafSeq = 0;

  try {
    globalThis.requestAnimationFrame = (fn) => {
      rafSeq += 1;
      rafQueue.push({ id: rafSeq, fn });
      return rafSeq;
    };
    globalThis.cancelAnimationFrame = (id) => {
      const idx = rafQueue.findIndex((r) => r.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    };
    env.window.requestAnimationFrame = globalThis.requestAnimationFrame;
    env.window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
    env.window.matchMedia = (q) => ({
      matches: String(q).includes('prefers-reduced-motion') ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    });

    setI18nLanguage('zh-CN');
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);
    const data = buildStructurePreviewTelemetry({}, {});
    const host = createHoverCanvasHost({
      containerEl: container,
      mode: 'hover',
      preview: true,
      previewEditable: true,
    });

    const initialBlocks = normalizeHoverBlocks([
      { id: 'h1', type: 'card_header', icon: 'bolt', title: '速度' },
      { id: 'hero1', type: 'hero', metric: 'tps', accessory: 'none' },
      { id: 'stat1', type: 'stat_row', items: ['avg_tps', 'ttft'] },
    ]);

    // Initial render must NOT trigger enter/edit animations
    host.update({ blocks: initialBlocks, data, widthMode: 'medium' });
    assert.equal(container.querySelectorAll('.is-hover-card-entering, .is-hover-row-entering, .is-hover-edited').length, 0);

    // Passive telemetry tick (unchanged blocks) must NOT trigger motion
    host.update({ blocks: initialBlocks, data: { ...data }, minuteTick: 2, widthMode: 'medium' });
    assert.equal(container.querySelectorAll('.is-hover-card-entering, .is-hover-row-entering, .is-hover-edited').length, 0);

    // 1. Add a new row into existing card -> row gets .is-hover-row-entering
    const withAddedRow = normalizeHoverBlocks([
      ...initialBlocks,
      { id: 'kv1', type: 'kv_list', items: ['quota_current_5h'] },
    ]);
    host.update({ blocks: withAddedRow, data, widthMode: 'medium' });
    const kvRowWrap = container.querySelector('[data-block-id="kv1"]');
    assert.equal(kvRowWrap.classList.contains('is-hover-row-entering'), true, 'added row plays enter animation');

    // 2. Add a brand-new card -> new card gets .is-hover-card-entering
    const withNewCard = normalizeHoverBlocks([
      ...withAddedRow,
      { id: 'brk_m', type: 'card_break' },
      { id: 'meta2', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    host.update({ blocks: withNewCard, data, widthMode: 'medium' });
    const cards = container.querySelectorAll('.hover-composed-card');
    assert.equal(cards.length, 2);
    assert.equal(cards[1].classList.contains('is-hover-card-entering'), true, 'new card plays card enter animation');

    // 3. Edit hero metric + add sparkline + add stat_row cell + replace kv item
    const editedBlocks = normalizeHoverBlocks([
      { id: 'h1', type: 'card_header', icon: 'bolt', title: '实时速率' },
      { id: 'hero1', type: 'hero', metric: 'stream_tps', accessory: 'sparkline' },
      { id: 'stat1', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps'] },
      { id: 'kv1', type: 'kv_list', items: ['quota_current_weekly'] },
      { id: 'brk_m', type: 'card_break' },
      { id: 'meta2', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    host.update({ blocks: editedBlocks, data, widthMode: 'medium' });
    assert.equal(
      container.querySelector('.hover-comp-title').classList.contains('is-hover-edited'),
      true,
      'edited header title pulses'
    );
    assert.equal(
      container.querySelector('.hover-speed-hero-readout').classList.contains('is-hover-edited'),
      true,
      'edited hero metric pulses'
    );
    assert.equal(
      container.querySelector('.hover-speed-spark-wrap').classList.contains('is-hover-item-entering'),
      true,
      'newly added hero sparkline enters'
    );
    assert.equal(
      container.querySelector('.hover-stat-cell[data-atom-key="peak_tps"]').classList.contains('is-hover-item-entering'),
      true,
      'newly added stat cell enters'
    );
    assert.equal(
      container.querySelector('.hover-kv-row[data-kv-key="quota_current_weekly"]').classList.contains('is-hover-edited'),
      true,
      'replaced kv row pulses'
    );

    // 4. Editing inside Card 1 must NEVER replay whole-card enter or mutate card height/overflow
    const card1 = container.querySelectorAll('.hover-composed-card')[0];
    assert.equal(card1.classList.contains('is-hover-card-entering'), false, 'editing inside card keeps card shell calm');
    assert.equal(card1.style.height || '', '', 'card height is never pinned inline');

    // 5. Deleting a row inside a card FLIPs remaining rows cleanly without spawning overlapping exit ghosts
    const kvRowEl = container.querySelector('[data-block-id="kv1"]');
    kvRowEl.getBoundingClientRect = () => {
      const top = container.querySelector('[data-block-id="stat1"]') ? 120 : 76;
      return { left: 20, top, width: 300, height: 28, right: 320, bottom: top + 28 };
    };
    const afterDeleteStat = editedBlocks.filter((b) => b.id !== 'stat1');
    host.update({ blocks: afterDeleteStat, data, widthMode: 'medium' });
    assert.equal(env.document.body.querySelectorAll('.hover-exit-ghost').length, 0, 'no overlapping floating exit ghosts');
    assert.equal(kvRowEl.classList.contains('is-block-flipping'), true, 'surviving row below deleted row FLIPs smoothly');
    while (rafQueue.length > 0) rafQueue.shift().fn(16);

    // resetMotion clears any active FLIP state cleanly
    host.update({ blocks: initialBlocks, data, widthMode: 'medium', resetMotion: true });
    assert.equal(container.querySelectorAll('.is-block-flipping, .is-hover-flipping').length, 0);

    // 6. Reduced motion suppresses all animation classes
    reducedMotion = true;
    host.update({ blocks: withAddedRow, data, widthMode: 'medium' });
    assert.equal(
      container.querySelector('[data-block-id="kv1"]').classList.contains('is-hover-row-entering'),
      false,
      'prefers-reduced-motion disables row enter animation'
    );
    reducedMotion = false;

    // 7. HoverSettingsSection plays clean opacity width-swap ONLY on explicit width click (NOT auto-width block add)
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'hover',
      monitorVisible: true,
    });
    const tab = SettingsStructureTab({});
    env.document.body.appendChild(tab.el);
    tab.refs.renderSettings(normalizeFullSettings({ topbarCapsuleSlots: ['context', 'tps', 'ttft'] }));
    const tipEl = tab.refs.hoverSection.el.querySelector('.wm-hover-tip.is-preview');
    const widthBtns = tab.refs.hoverWidthSwitch.el.querySelectorAll('.seg-btn');
    widthBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(tipEl.classList.contains('is-hover-width-swapping'), true, 'explicit width switch plays calm opacity settle');
    assert.equal(tipEl.style.width || '', '', 'width switch does not force inline layout width animation');

    // Switch target to 'ttft' (auto width, default [card_header, hero] -> narrow) -> stage swap applied
    tab.refs.hoverTargetSelect.el.querySelector('.select-trigger').dispatchEvent({
      type: 'click',
      stopPropagation() {},
    });
    const optBtns = tab.refs.hoverTargetSelect.el.querySelectorAll('.select-option');
    const ttftOpt = Array.from(optBtns).find((b) => /首字|TTFT/i.test(b.textContent || ''));
    assert.ok(ttftOpt, 'ttft target option available');
    ttftOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(tipEl.classList.contains('is-hover-stage-swapping'), true, 'target switch plays stage swap animation');

    // Add a stat_row into ttft card -> auto-width flips narrow -> medium, MUST NOT pulse is-hover-width-swapping on whole card
    const inlineAddBtn = tab.refs.hoverSection.el.querySelector('.hover-card-inline-add-btn');
    assert.ok(inlineAddBtn, 'ttft composed card exposes inline add button');
    inlineAddBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    const statOptBtn = tab.el.querySelectorAll('.hover-add-menu-item')[0];
    statOptBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(tipEl.classList.contains('is-hover-medium'), true, 'auto width widens to medium');
    assert.equal(
      tipEl.classList.contains('is-hover-width-swapping'),
      false,
      'auto-width change during block add must NOT flash whole hover preview'
    );

    // 8. Strict sibling isolation: [a1, a2] | [b1, b2] + a3 must NEVER disturb a1, a2, b1, b2 or double-subtract on delete
    const isoContainer = env.document.createElement('div');
    env.document.body.appendChild(isoContainer);
    const isoHost = createHoverCanvasHost({
      containerEl: isoContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
    });
    const twoCardBlocks = normalizeHoverBlocks([
      { id: 'a1', type: 'card_header', icon: 'bolt', title: 'A' },
      { id: 'a2', type: 'stat_row', items: ['avg_tps', 'ttft'] },
      { id: 'brk_ab', type: 'card_break' },
      { id: 'b1', type: 'card_header', icon: 'database', title: 'B' },
      { id: 'b2', type: 'kv_list', items: ['quota_current_5h', 'quota_current_weekly'] },
    ]);
    isoHost.update({ blocks: twoCardBlocks, data, widthMode: 'wide' });

    const parseTranslateY = (el) => {
      const m = String(el?.style?.transform || '').match(/translate3d\(\s*[^,]+,\s*([-\d.]+)px/);
      return m ? Number(m[1]) : 0;
    };
    const attachBrowserLikeRects = () => {
      const cardEls = isoContainer.querySelectorAll('.hover-composed-card');
      let cursorY = 10;
      for (const cardEl of cardEls) {
        const cardTop = cursorY;
        const rows = cardEl.querySelectorAll('.hover-block-row');
        const cardH = Math.max(40, rows.length * 40 + 16);
        cardEl.getBoundingClientRect = () => {
          const ty = parseTranslateY(cardEl);
          return { left: 20, top: cardTop + ty, width: 380, height: cardH, right: 400, bottom: cardTop + cardH + ty };
        };
        let rowY = cardTop + 8;
        for (const rEl of rows) {
          const rTop = rowY;
          rEl.getBoundingClientRect = () => {
            const ty = parseTranslateY(cardEl) + parseTranslateY(rEl);
            return { left: 28, top: rTop + ty, width: 364, height: 32, right: 392, bottom: rTop + 32 + ty };
          };
          rowY += 40;
        }
        // Mock stat_row cells shifting horizontally when a3 is added to a2
        const statCells = cardEl.querySelectorAll('.hover-stat-cell');
        statCells.forEach((cellEl, idx) => {
          const colW = Math.round(320 / Math.max(1, statCells.length + 1));
          cellEl.getBoundingClientRect = () => ({
            left: 28 + idx * colW,
            top: cardTop + 48,
            width: colW - 6,
            height: 28,
            right: 28 + (idx + 1) * colW - 6,
            bottom: cardTop + 76,
          });
        });
        cursorY += cardH + 12;
      }
    };
    attachBrowserLikeRects();

    // 8a. Add block a3 into Card A ([a1, a2] -> [a1, a2, a3]): a1, a2, Card B, b1, b2 must remain 100% untouched
    const withA3Block = normalizeHoverBlocks([
      { id: 'a1', type: 'card_header', icon: 'bolt', title: 'A' },
      { id: 'a2', type: 'stat_row', items: ['avg_tps', 'ttft'] },
      { id: 'a3', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
      { id: 'brk_ab', type: 'card_break' },
      { id: 'b1', type: 'card_header', icon: 'database', title: 'B' },
      { id: 'b2', type: 'kv_list', items: ['quota_current_5h', 'quota_current_weekly'] },
    ]);
    isoHost.update({ blocks: withA3Block, data, widthMode: 'wide' });
    attachBrowserLikeRects();
    const rowA1 = isoContainer.querySelector('[data-block-id="a1"]');
    const rowA2 = isoContainer.querySelector('[data-block-id="a2"]');
    const rowA3 = isoContainer.querySelector('[data-block-id="a3"]');
    const rowB1 = isoContainer.querySelector('[data-block-id="b1"]');
    const rowB2 = isoContainer.querySelector('[data-block-id="b2"]');
    const isoCards = isoContainer.querySelectorAll('.hover-composed-card');
    assert.equal(rowA3.classList.contains('is-hover-row-entering'), true, 'only newly added a3 enters');
    for (const [name, el] of [
      ['Card A', isoCards[0]],
      ['Card B', isoCards[1]],
      ['a1', rowA1],
      ['a2', rowA2],
      ['b1', rowB1],
      ['b2', rowB2],
    ]) {
      assert.equal(
        el.classList.contains('is-hover-card-entering') ||
          el.classList.contains('is-hover-row-entering') ||
          el.classList.contains('is-hover-flipping') ||
          el.classList.contains('is-block-flipping'),
        false,
        `${name} must NOT receive any motion class when a3 is added`
      );
      assert.equal(el.style.transform || '', '', `${name} must NOT receive any inline transform when a3 is added`);
    }

    // 8b. Add cell s3 to stat_row a2 ([avg_tps, ttft] -> [avg_tps, ttft, peak_tps]): existing cells must NOT FLIP
    const withStatA3 = normalizeHoverBlocks([
      { id: 'a1', type: 'card_header', icon: 'bolt', title: 'A' },
      { id: 'a2', type: 'stat_row', items: ['avg_tps', 'ttft', 'peak_tps'] },
      { id: 'a3', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
      { id: 'brk_ab', type: 'card_break' },
      { id: 'b1', type: 'card_header', icon: 'database', title: 'B' },
      { id: 'b2', type: 'kv_list', items: ['quota_current_5h', 'quota_current_weekly'] },
    ]);
    isoHost.update({ blocks: withStatA3, data, widthMode: 'wide' });
    const cellAvg = isoContainer.querySelector('.hover-stat-cell[data-atom-key="avg_tps"]');
    const cellTtft = isoContainer.querySelector('.hover-stat-cell[data-atom-key="ttft"]');
    const cellPeak = isoContainer.querySelector('.hover-stat-cell[data-atom-key="peak_tps"]');
    assert.equal(cellPeak.classList.contains('is-hover-item-entering'), true, 'new stat cell enters');
    assert.equal(cellAvg.classList.contains('is-hover-item-flipping'), false, 'existing stat cell 1 stays still');
    assert.equal(cellTtft.classList.contains('is-hover-item-flipping'), false, 'existing stat cell 2 stays still');
    assert.equal(cellTtft.style.transform || '', '', 'existing stat cell 2 gets no horizontal FLIP');

    // 8c. Delete block a2 -> Card B glides UP smoothly and b1/b2 MUST NOT get double-subtracted transforms!
    attachBrowserLikeRects();
    const afterDeleteA2 = withStatA3.filter((b) => b.id !== 'a2');
    // Re-mock post-delete layout geometry dynamically as DOM mutates (simulating live browser layout)
    const origGetRectCardB = isoCards[1].getBoundingClientRect;
    isoCards[1].getBoundingClientRect = () => {
      const cardARows = isoCards[0].querySelectorAll('.hover-block-row').length;
      const top = 10 + (cardARows * 40 + 16) + 12 + parseTranslateY(isoCards[1]);
      return { left: 20, top, width: 380, height: 96, right: 400, bottom: top + 96 };
    };
    rowB1.getBoundingClientRect = () => {
      const cardARows = isoCards[0].querySelectorAll('.hover-block-row').length;
      const top = 10 + (cardARows * 40 + 16) + 12 + 8 + parseTranslateY(isoCards[1]) + parseTranslateY(rowB1);
      return { left: 28, top, width: 364, height: 32, right: 392, bottom: top + 32 };
    };
    rowB2.getBoundingClientRect = () => {
      const cardARows = isoCards[0].querySelectorAll('.hover-block-row').length;
      const top = 10 + (cardARows * 40 + 16) + 12 + 48 + parseTranslateY(isoCards[1]) + parseTranslateY(rowB2);
      return { left: 28, top, width: 364, height: 32, right: 392, bottom: top + 32 };
    };
    rowA3.getBoundingClientRect = () => {
      const hasA2 = Boolean(isoCards[0].querySelector('[data-block-id="a2"]'));
      const top = (hasA2 ? 98 : 58) + parseTranslateY(rowA3);
      return { left: 28, top, width: 364, height: 32, right: 392, bottom: top + 32 };
    };
    isoHost.update({ blocks: afterDeleteA2, data, widthMode: 'wide' });
    assert.equal(rowA1.classList.contains('is-block-flipping'), false, 'row a1 above deleted a2 stays still');
    assert.equal(rowA3.classList.contains('is-block-flipping'), true, 'row a3 below deleted a2 glides UP');
    assert.equal(isoCards[1].classList.contains('is-hover-flipping'), true, 'Card B glides UP cleanly');
    assert.equal(
      rowB1.classList.contains('is-block-flipping'),
      false,
      'b1 inside gliding Card B must NOT get double-subtracted FLIP'
    );
    assert.equal(
      rowB2.classList.contains('is-block-flipping'),
      false,
      'b2 inside gliding Card B must NOT get double-subtracted FLIP'
    );
    assert.equal(rowB1.style.transform || '', '', 'b1 keeps zero inline transform while riding inside Card B');
    assert.equal(rowB2.style.transform || '', '', 'b2 keeps zero inline transform while riding inside Card B');
    isoCards[1].getBoundingClientRect = origGetRectCardB;
    while (rafQueue.length > 0) rafQueue.shift().fn(16);

    // 8d. Hover Bento metrics [a1, a2] + add a3 -> ONLY a3 enters; a1 and a2 must NOT scale-FLIP!
    const metricContainer = env.document.createElement('div');
    env.document.body.appendChild(metricContainer);
    const metricHost = createHoverCanvasHost({
      containerEl: metricContainer,
      mode: 'hover',
      preview: true,
      previewEditable: true,
      onReorderMetrics: () => {},
      onResizeMetricSizes: () => {},
    });
    const mData2 = buildStructurePreviewTelemetry({}, {
      hoverSyncOverviewMetrics: false,
      hoverMetricRows: 1,
      hoverMetrics: ['tps', 'ttft'],
      hoverMetricSizes: {},
    });
    metricHost.update({ blocks: [{ id: 'metrics', type: 'metrics' }], data: mData2, widthMode: 'wide' });
    const mockMetricRects = () => {
      const cells = metricContainer.querySelectorAll('.matrix-cell');
      const colW = Math.round(380 / Math.max(1, cells.length));
      cells.forEach((el, idx) => {
        el.getBoundingClientRect = () => ({
          left: 20 + idx * colW,
          top: 20,
          width: colW - 8,
          height: 70,
          right: 20 + (idx + 1) * colW - 8,
          bottom: 90,
        });
      });
    };
    mockMetricRects();
    const mData3 = buildStructurePreviewTelemetry({}, {
      hoverSyncOverviewMetrics: false,
      hoverMetricRows: 1,
      hoverMetrics: ['tps', 'ttft', 'avg_tps'],
      hoverMetricSizes: {},
    });
    metricHost.update({ blocks: [{ id: 'metrics', type: 'metrics' }], data: mData3, widthMode: 'wide' });
    const mTps = metricContainer.querySelector('.matrix-cell[data-metric-key="tps"]');
    const mTtft = metricContainer.querySelector('.matrix-cell[data-metric-key="ttft"]');
    const mAvg = metricContainer.querySelector('.matrix-cell[data-metric-key="avg_tps"]');
    assert.equal(mAvg.classList.contains('is-hover-card-entering'), true, 'newly added metric card enters');
    assert.equal(mTps.classList.contains('is-bento-flipping'), false, 'existing metric a1 does NOT scale-FLIP');
    assert.equal(mTtft.classList.contains('is-bento-flipping'), false, 'existing metric a2 does NOT scale-FLIP');
    assert.equal(mTps.style.transform || '', '', 'existing metric a1 keeps zero scale transform');
    assert.equal(mTtft.style.transform || '', '', 'existing metric a2 keeps zero scale transform');

    // 8e. ratio_bar incremental switching & bidirectional sibling reflow + split/merge card choreography
    const ratioBlocks1 = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'token_session', range: 'today' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocks1, data, widthMode: 'medium', resetMotion: true });
    const getDynamicBarH = () => {
      const ml = isoContainer.querySelector('.hover-cons-models');
      return ml && !ml.hasAttribute('hidden') ? 110 : 12;
    };
    const patchRatioRects = () => {
      const card = isoContainer.querySelector('.hover-composed-card');
      const hdr = isoContainer.querySelector('[data-block-id="r_hdr"]');
      const bar = isoContainer.querySelector('[data-block-id="r_bar"]');
      const meta = isoContainer.querySelector('[data-block-id="r_meta"]');
      if (card) {
        card.getBoundingClientRect = () => {
          const barH = getDynamicBarH();
          return { left: 0, top: 0, right: 320, bottom: 80 + barH, width: 320, height: 80 + barH };
        };
      }
      if (hdr) hdr.getBoundingClientRect = () => ({ left: 10, top: 10, right: 310, bottom: 32, width: 300, height: 22 });
      if (bar) {
        bar.getBoundingClientRect = () => {
          const barH = getDynamicBarH();
          return { left: 10, top: 40, right: 310, bottom: 40 + barH, width: 300, height: barH };
        };
      }
      if (meta) {
        meta.getBoundingClientRect = () => {
          const barH = getDynamicBarH();
          return { left: 10, top: 48 + barH, right: 310, bottom: 68 + barH, width: 300, height: 20 };
        };
      }
    };
    patchRatioRects();

    // token_session -> token_step is pure incremental (no opacity flash pulse)
    const ratioBlocksStep = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'token_step', range: 'today' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocksStep, data, widthMode: 'medium' });
    assert.equal(
      isoContainer.querySelector('.hover-comp-ratio-bar').classList.contains('is-hover-edited'),
      false,
      'token_session -> token_step updates segments incrementally without container flash'
    );

    // token_step -> context uses gentle swap rather than scaleX(0) collapse
    const ratioBlocksCtx1 = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'context', range: 'today' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocksCtx1, data, widthMode: 'medium' });
    assert.equal(
      isoContainer.querySelector('.hover-comp-ctx-bar').classList.contains('is-hover-ratio-swapping'),
      true,
      'switching 6px token bar -> 6px context bar uses gentle swap instead of scaleX(0) wipe'
    );

    // context -> top_models expands height: triggers staggered reveal AND downward FLIP on r_meta below while r_hdr stays untouched
    const ratioBlocksTop = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'top_models', range: 'today' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocksTop, data, widthMode: 'medium' });
    const modelsListEl = isoContainer.querySelector('.hover-cons-models');
    assert.equal(
      modelsListEl.classList.contains('is-hover-ratio-entering'),
      true,
      'switching context -> top_models triggers staggered row & bar grow reveal'
    );
    assert.equal(
      isoContainer.querySelector('[data-block-id="r_hdr"]').classList.contains('is-hover-row-entering'),
      false,
      'ratio_bar mode switch keeps sibling header untouched'
    );
    const metaElAfterExpand = isoContainer.querySelector('[data-block-id="r_meta"]');
    assert.equal(
      metaElAfterExpand.classList.contains('is-block-flipping'),
      true,
      'expanding ratio_bar to top_models smoothly FLIPs sibling row below downward'
    );

    // top_models range switch today -> 7d is purely incremental: keeps existing row nodes & does NOT replay full list wipe
    const firstModelRowBefore = modelsListEl.querySelector('.hover-cons-model-row');
    modelsListEl.classList.remove('is-hover-ratio-entering');
    const ratioBlocksTop7d = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'top_models', range: '7d' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocksTop7d, data, widthMode: 'medium' });
    assert.equal(
      modelsListEl.classList.contains('is-hover-ratio-entering'),
      false,
      'switching top_models range updates incrementally without wiping whole list'
    );
    assert.equal(
      modelsListEl.querySelector('.hover-cons-model-row'),
      firstModelRowBefore,
      'existing model row DOM node is preserved in place across range switches'
    );

    // top_models -> context plays bar grow reveal
    const ratioBlocksCtx = normalizeHoverBlocks([
      { id: 'r_hdr', type: 'card_header', icon: 'chart-bar', title: '占比' },
      { id: 'r_bar', type: 'ratio_bar', source: 'context', range: 'today' },
      { id: 'r_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: ratioBlocksCtx, data, widthMode: 'medium' });
    assert.equal(
      isoContainer.querySelector('.hover-comp-ctx-bar').classList.contains('is-hover-ratio-entering'),
      true,
      'switching top_models -> context plays bar grow reveal'
    );

    // 8f. Card split & merge choreography: dedicated peel-out on split, merge-absorb highlight on merge
    const splitBefore = normalizeHoverBlocks([
      { id: 'sp_hdr', type: 'card_header', title: 'A' },
      { id: 'sp_hero', type: 'hero', metric: 'tps' },
      { id: 'sp_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: splitBefore, data, widthMode: 'medium', resetMotion: true });
    const splitAfter = normalizeHoverBlocks([
      { id: 'sp_hdr', type: 'card_header', title: 'A' },
      { id: 'sp_hero', type: 'hero', metric: 'tps' },
      { id: 'brk_split', type: 'card_break' },
      { id: 'sp_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: splitAfter, data, widthMode: 'medium' });
    const splitCards = isoContainer.querySelectorAll('.hover-composed-card');
    assert.equal(splitCards.length, 2);
    assert.equal(
      splitCards[0].classList.contains('is-hover-card-split-source'),
      true,
      'upper card receives split-source seam highlight'
    );
    assert.equal(
      splitCards[1].classList.contains('is-hover-card-splitting-out'),
      true,
      'newly split card plays peel-out animation'
    );

    // Merge Card 2 back into Card 1 -> receiving card plays merge-absorb pulse
    const mergedBack = normalizeHoverBlocks([
      { id: 'sp_hdr', type: 'card_header', title: 'A' },
      { id: 'sp_hero', type: 'hero', metric: 'tps' },
      { id: 'sp_meta', type: 'meta_line', left: 'latest_duration_output', right: 'session_turns_steps' },
    ]);
    isoHost.update({ blocks: mergedBack, data, widthMode: 'medium' });
    const mergedCards = isoContainer.querySelectorAll('.hover-composed-card');
    assert.equal(mergedCards.length, 1);
    assert.equal(
      mergedCards[0].classList.contains('is-hover-card-merging'),
      true,
      'receiving card plays merge-absorb animation when lower card merges up'
    );

    metricHost.destroy();
    metricContainer.remove();
    isoHost.destroy();
    isoContainer.remove();
    tab.destroy();
    host.destroy();
    container.remove();
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    env.window.matchMedia = prevMatchMedia;
    env.cleanup();
  }
});

test('10. Beginner-friendly UX: mode-mismatch 1-click switch, per-target Undo (including after Reset), and plain add-menu descriptions', async () => {
  const savedPatches = [];
  const env = setupDomEnv(async (url, opts) => {
    if (String(url).includes('/api/settings') && opts?.method === 'POST') {
      const body = JSON.parse(opts.body);
      savedPatches.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, settings: body }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
  });
  try {
    setI18nLanguage('zh-CN');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'hover',
      monitorVisible: true,
    });
    const tab = SettingsStructureTab({});
    env.document.body.appendChild(tab.el);
    const initialSettings = normalizeFullSettings({
      capsuleHoverMode: 'overview',
      topbarCapsuleSlots: ['context', 'tps'],
    });
    telemetryStore.setState({ telemetry: { settings: initialSettings } });
    tab.refs.renderSettings(initialSettings);

    const { hoverSection, hoverTargetSelect, hoverPreviewHost } = tab.refs;
    const mismatchBar = hoverSection.el.querySelector('.hover-mode-mismatch-bar');
    const mismatchBtn = hoverSection.el.querySelector('.hover-mode-mismatch-btn');
    const guideHint = hoverSection.el.querySelector('.hover-canvas-guide-hint');
    const undoBtn = hoverSection.el.querySelector('.hover-undo-btn');

    // Editing Panorama while capsuleHoverMode='overview' -> mismatch bar hidden, guide hint removed, undo hidden
    assert.equal(mismatchBar.hasAttribute('hidden'), true, 'matched mode hides mismatch bar');
    assert.equal(guideHint, null, 'redundant canvas guide hint is removed');
    assert.equal(undoBtn.hasAttribute('hidden'), true, 'undo button stays hidden before edits');

    // Switch target to 'tps' while capsuleHoverMode='overview' -> mismatch bar surfaces with 1-click switch
    hoverTargetSelect.el.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    const tpsOpt = Array.from(hoverTargetSelect.el.querySelectorAll('.select-option')).find((b) =>
      /速度|TPS/i.test(b.textContent || '')
    );
    assert.ok(tpsOpt);
    tpsOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(mismatchBar.hasAttribute('hidden'), false, 'editing slot in overview mode surfaces mismatch hint');
    mismatchBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mismatchBar.hasAttribute('hidden'), true, '1-click switch aligns mode and clears notice');
    assert.equal(
      savedPatches.some((p) => p.capsuleHoverMode === 'slot'),
      true,
      '1-click switch persists capsuleHoverMode=slot'
    );

    // Add a row to 'tps' -> card already has card_header so 标题栏 option is disabled in in-card add menu
    const beforeCount = hoverPreviewHost.getActiveBlocks().length;
    const inCardAdd = hoverSection.el.querySelector('.hover-card-inline-add-btn');
    inCardAdd.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.ok(
      tab.el.querySelectorAll('.hover-add-menu-desc').length >= 10,
      'in-card add menu displays plain 1-line descriptions'
    );
    const headerAddOpt = Array.from(tab.el.querySelectorAll('.hover-add-menu-item')).find((b) =>
      /标题栏/.test(b.textContent || '')
    );
    assert.ok(headerAddOpt);
    assert.equal(headerAddOpt.hasAttribute('disabled'), true, 'card_header option is disabled when card already has one');
    tab.el.querySelectorAll('.hover-add-menu-item')[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks().length, beforeCount + 1);
    assert.equal(undoBtn.hasAttribute('hidden'), false, 'undo button appears after edit');

    // Remove the existing card_header, then re-add 标题栏 from in-card add menu -> inserts at top (index 0)
    const firstHeaderId = hoverPreviewHost.getActiveBlocks()[0].id;
    hoverSection.el
      .querySelector(`[data-block-menu-btn="${firstHeaderId}"]`)
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    tab.el.querySelector('.canvas-menu-remove-btn').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.notEqual(hoverPreviewHost.getActiveBlocks()[0].type, 'card_header');
    inCardAdd.dispatchEvent({ type: 'click', stopPropagation() {} });
    const headerAddEnabled = Array.from(tab.el.querySelectorAll('.hover-add-menu-item')).find((b) =>
      /标题栏/.test(b.textContent || '')
    );
    assert.ok(headerAddEnabled);
    assert.equal(headerAddEnabled.hasAttribute('disabled'), false, 'card_header option unlocks when card has no header');
    headerAddEnabled.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks()[0].type, 'card_header', 'adding card_header inserts it at top of card');
    // Undo back to the single-added-row state before checking Reset + Undo
    undoBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    undoBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks().length, beforeCount + 1);

    // Accidental Reset can also be undone cleanly!
    hoverSection.refs.resetBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks().length, beforeCount, 'reset restores slot default');
    assert.equal(undoBtn.hasAttribute('hidden'), false, 'undo remains available right after accidental reset');
    undoBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks().length, beforeCount + 1, 'undo restores pre-reset custom layout');
    undoBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(hoverPreviewHost.getActiveBlocks().length, beforeCount, 'second undo returns to initial state');
    assert.equal(undoBtn.hasAttribute('hidden'), true, 'undo button hides again once history stack is empty');

    tab.destroy();
  } finally {
    env.cleanup();
  }
});
