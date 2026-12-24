/**
 * @fileoverview Composable Hover Block & Preset Popover Editor (`hoverBlockEditor.js`).
 * Drives the categorized `+` Add menu (starter presets / atomic blocks / rich panels),
 * direct pure-canvas click pickers for every atomic block sub-piece (35 telemetry atoms),
 * and per-block `⋮` action menus (icon/title/accessory/ratio source/divider/card split/move/remove).
 */

import { h, patchAttr, patchClasses } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  HOVER_ATOM_GROUP_DEFS,
  getHoverAtomLabel,
  getHoverAtomSparklineKey,
} from '../../registries/hoverAtomRegistry.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import {
  HOVER_ATOMIC_BLOCK_TYPES,
  HOVER_BLOCK_PRESET_KEYS,
  HOVER_HEADER_ICONS,
  HOVER_PANEL_BLOCK_TYPES,
  MAX_HOVER_BLOCKS,
  MAX_HOVER_KV_ITEMS,
  MAX_HOVER_STAT_ROW_ITEMS,
  createDefaultHoverBlock,
  createHoverPresetBlocks,
} from '../../../shared/settings-normalization.mjs';

const HOVER_ATOM_NONE_SENTINEL = '__none__';

let hoverBlockIdSeq = 0;

function hoverBlkNextId(prefix) {
  hoverBlockIdSeq += 1;
  return `${prefix}_${Date.now().toString(36).slice(-4)}${hoverBlockIdSeq}`;
}

function hoverBlkResolveAtomStageFamily(atomKey) {
  if (
    atomKey === 'tps' ||
    atomKey === 'response_tps' ||
    atomKey === 'stream_tps' ||
    atomKey === 'avg_tps' ||
    atomKey === 'peak_tps'
  ) {
    return 'speed';
  }
  if (atomKey === 'ttft') return 'ttft';
  if (atomKey === 'cache_hit') return 'cache';
  if (atomKey === 'context_exact' || atomKey === 'context_pct') return 'context';
  if (atomKey === 'step_cost') return 'cost';
  if (String(atomKey || '').startsWith('quota_')) return 'quota';
  return '';
}

function hoverBlkBuildAtomOptions({ allowNone = false, noneLabel = '' } = {}) {
  const opts = [];
  if (allowNone) {
    opts.push({
      value: HOVER_ATOM_NONE_SENTINEL,
      label: noneLabel || t('hoverBlock.noneOption'),
      dimMeta: true,
    });
  }
  for (const grp of HOVER_ATOM_GROUP_DEFS) {
    const meta = t(grp.labelKey);
    for (const key of grp.keys) {
      opts.push({
        value: key,
        label: getHoverAtomLabel(key),
        meta,
        dimMeta: true,
      });
    }
  }
  return opts;
}

function hoverBlkBuildChipRow(labelText, activeValue, options, onSelect) {
  let current = String(activeValue ?? '');
  const btns = [];
  for (const opt of options) {
    const children = [];
    if (opt.icon && opt.icon !== 'none') {
      children.push(createSvgIcon(opt.icon, { size: 12 }));
    }
    if (opt.label) {
      children.push(h('span', { text: opt.label }));
    }
    const btn = h(
      'button',
      {
        type: 'button',
        className:
          opt.value === current ? 'canvas-menu-choice-chip is-active' : 'canvas-menu-choice-chip',
        title: opt.title || opt.label || opt.value,
        onClick: (e) => {
          e.stopPropagation();
          if (opt.value === current) return;
          current = opt.value;
          for (const item of btns) {
            patchClasses(item.el, { 'is-active': item.value === current });
          }
          onSelect(opt.value);
        },
      },
      children
    );
    btns.push({ value: opt.value, el: btn });
  }
  return h('div', { className: 'canvas-menu-choice-group' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    h(
      'div',
      { className: 'canvas-menu-chip-row' },
      btns.map((b) => b.el)
    ),
  ]);
}

function hoverBlkBuildToggleRow(labelText, isOn, onToggle, disposers, preset = 'enable') {
  const sw = ToggleSwitch({
    preset,
    ariaLabel: labelText,
    modelValue: isOn
      ? preset === 'visibility'
        ? 'show'
        : 'on'
      : preset === 'visibility'
        ? 'hide'
        : 'off',
    onUpdateModelValue: (val) => onToggle(val === 'show' || val === 'on'),
  });
  disposers.push(() => sw.destroy());
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    sw.el,
  ]);
}

function hoverBlkBuildSegRow(labelText, modelValue, options, onChange, disposers) {
  const seg = SegmentedControl({
    ariaLabel: labelText,
    modelValue,
    options,
    onUpdateModelValue: (val) => onChange(val),
  });
  disposers.push(() => seg.destroy());
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    seg.el,
  ]);
}

function hoverBlkGetRangeOptions() {
  return [
    { value: 'today', label: t('cons.rangeToday') },
    { value: '7d', label: t('cons.range7d') },
    { value: '30d', label: t('cons.range30d') },
    { value: 'cycle', label: t('cons.rangeCycle') },
  ];
}

function hoverBlkGetRatioSourceOptions() {
  return [
    { value: 'token_session', label: t('hoverBlock.ratioTokenSession') },
    { value: 'token_step', label: t('hoverBlock.ratioTokenStep') },
    { value: 'context', label: t('hoverBlock.ratioContext') },
    { value: 'top_models', label: t('hoverBlock.ratioTopModels') },
  ];
}

function hoverBlkGetAccessoryOptions(metricKey) {
  const opts = [{ value: 'none', label: t('hoverBlock.accNone') }];
  if (!metricKey || getHoverAtomSparklineKey(metricKey)) {
    opts.push({ value: 'sparkline', label: t('hoverBlock.accSparkline') });
  }
  opts.push({ value: 'badge', label: t('hoverBlock.accBadge') });
  return opts;
}

const HOVER_PRESET_ICON_MAP = Object.freeze({
  speed_detail: 'bolt',
  token_summary: 'database',
  consumption_mini: 'chart-bar',
  kv_list: 'table',
});

const HOVER_ATOMIC_ICON_MAP = Object.freeze({
  card_header: 'file-text',
  hero: 'bolt',
  stat_row: 'sliders',
  ratio_bar: 'chart-bar',
  kv_list: 'table',
  meta_line: 'clock',
});

const HOVER_PANEL_ICON_MAP = Object.freeze({
  metrics: 'pulse',
  context: 'layers',
  quotas: 'shield',
  live_tasks: 'terminal',
});

export function createHoverBlockEditor({
  canvasMenu,
  getBlocks,
  commitBlocks,
  getMaxStatCols = () => MAX_HOVER_STAT_ROW_ITEMS,
  sharedStyleBus = null,
  hostSection = null,
}) {
  function findBlockIndex(blockId) {
    const blocks = getBlocks() || [];
    return blocks.findIndex((b) => b.id === blockId);
  }

  function patchBlock(blockId, updater) {
    const blocks = [...(getBlocks() || [])];
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx < 0) return;
    const prev = blocks[idx];
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    if (!next) return;
    blocks[idx] = next;
    commitBlocks(blocks);
  }

  function removeBlock(blockId) {
    const blocks = (getBlocks() || []).filter((b) => b.id !== blockId);
    commitBlocks(blocks);
  }

  function getCardBoundsForIndex(blocks, idx) {
    let start = idx;
    while (start > 0 && blocks[start - 1]?.type !== 'card_break') {
      start -= 1;
    }
    let end = idx;
    while (end < blocks.length - 1 && blocks[end + 1]?.type !== 'card_break') {
      end += 1;
    }
    return { start, end };
  }

  function cardRangeHasHeader(blocks, start, end) {
    for (let i = start; i <= end; i += 1) {
      if (blocks[i]?.type === 'card_header') return true;
    }
    return false;
  }

  function moveBlock(blockId, delta) {
    const blocks = [...(getBlocks() || [])];
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx < 0 || !delta) return;
    const block = blocks[idx];

    if (block.type === 'card_header') {
      const { start, end } = getCardBoundsForIndex(blocks, idx);
      if (delta < 0) {
        if (start < 2) return;
        const prevBounds = getCardBoundsForIndex(blocks, start - 2);
        if (cardRangeHasHeader(blocks, prevBounds.start, prevBounds.end)) return;
        const [moved] = blocks.splice(idx, 1);
        blocks.splice(prevBounds.start, 0, moved);
        commitBlocks(blocks);
        return;
      }
      if (end + 2 >= blocks.length) return;
      const nextBounds = getCardBoundsForIndex(blocks, end + 2);
      if (cardRangeHasHeader(blocks, nextBounds.start, nextBounds.end)) return;
      const [moved] = blocks.splice(idx, 1);
      // Removing idx shifts indices after idx left by 1
      blocks.splice(nextBounds.start - 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= blocks.length) return;

    if (delta < 0 && blocks[nextIdx]?.type === 'card_header') {
      if (nextIdx < 2 || blocks[nextIdx - 1]?.type !== 'card_break') return;
      const [moved] = blocks.splice(idx, 1);
      blocks.splice(nextIdx - 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    if (
      delta > 0 &&
      blocks[nextIdx]?.type === 'card_break' &&
      blocks[nextIdx + 1]?.type === 'card_header'
    ) {
      const [moved] = blocks.splice(idx, 1);
      // Removing idx shifts indices after idx left by 1, so insert right after card_header
      blocks.splice(nextIdx + 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    const [moved] = blocks.splice(idx, 1);
    blocks.splice(nextIdx, 0, moved);
    commitBlocks(blocks);
  }

  function insertCardBreakAround(blockId, position) {
    const blocks = [...(getBlocks() || [])];
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx < 0 || blocks.length >= MAX_HOVER_BLOCKS) return;
    if (position === 'before' && blocks[idx - 1]?.type === 'card_header') return;
    if (position === 'after' && blocks[idx]?.type === 'card_header') return;
    const insertIdx = position === 'before' ? idx : idx + 1;
    blocks.splice(insertIdx, 0, { id: hoverBlkNextId('brk'), type: 'card_break' });
    commitBlocks(blocks);
  }

  function insertBlockAfter(afterBlockId, newBlock) {
    const blocks = [...(getBlocks() || [])];
    if (!newBlock || blocks.length >= MAX_HOVER_BLOCKS) return;
    const idx = blocks.findIndex((b) => b.id === afterBlockId);
    if (idx < 0) {
      blocks.push(newBlock);
    } else {
      blocks.splice(idx + 1, 0, newBlock);
    }
    commitBlocks(blocks);
  }

  function insertBlockAtCardTop(targetBlockId, newBlock) {
    const blocks = [...(getBlocks() || [])];
    if (!newBlock || blocks.length >= MAX_HOVER_BLOCKS) return;
    const idx = blocks.findIndex((b) => b.id === targetBlockId);
    if (idx < 0) {
      blocks.unshift(newBlock);
      commitBlocks(blocks);
      return;
    }
    const { start, end } = getCardBoundsForIndex(blocks, idx);
    if (newBlock.type === 'card_header' && cardRangeHasHeader(blocks, start, end)) {
      return;
    }
    blocks.splice(start, 0, newBlock);
    commitBlocks(blocks);
  }

  function appendBlocks(newBlocks, { startNewCard = false } = {}) {
    const blocks = [...(getBlocks() || [])];
    if (blocks.length >= MAX_HOVER_BLOCKS) return;
    const toAdd = Array.isArray(newBlocks) ? newBlocks : [newBlocks];
    if (
      startNewCard &&
      blocks.length > 0 &&
      blocks[blocks.length - 1].type !== 'card_break' &&
      toAdd.length > 0 &&
      toAdd[0].type !== 'card_break'
    ) {
      blocks.push({ id: hoverBlkNextId('brk'), type: 'card_break' });
    }
    for (const blk of toAdd) {
      if (blocks.length >= MAX_HOVER_BLOCKS) break;
      blocks.push(blk);
    }
    commitBlocks(blocks);
  }

  function buildStageEditorIfApplicable(atomKey, disposers) {
    const family = hoverBlkResolveAtomStageFamily(atomKey);
    if (!family || !sharedStyleBus) return null;
    const ed = StageRuleEditor({
      family,
      standalone: true,
      metricStageRules: sharedStyleBus.getMetricStageRules?.(),
      onPreview: (nextRule) => {
        const nextMap = { ...(sharedStyleBus.getMetricStageRules?.() || {}) };
        if (!nextRule) delete nextMap[family];
        else nextMap[family] = nextRule;
        sharedStyleBus.previewMetricStageRules?.(nextMap);
      },
      onChange: (nextRule) => {
        const nextMap = { ...(sharedStyleBus.getMetricStageRules?.() || {}) };
        if (!nextRule) delete nextMap[family];
        else nextMap[family] = nextRule;
        sharedStyleBus.commitMetricStageRules?.(hostSection, nextMap);
      },
      onResize: () => canvasMenu.refreshLayout?.(),
    });
    disposers.push(() => ed.destroy());
    return ed.el;
  }

  function buildHeaderControls(block, disposers, anchorEl) {
    const iconOpts = HOVER_HEADER_ICONS.map((ic) => ({
      value: ic,
      icon: ic,
      label: ic === 'none' ? t('hoverBlock.noneOption') : '',
      title: ic === 'none' ? t('hoverBlock.noneOption') : ic,
    }));

    const titleInput = h('input', {
      type: 'text',
      className: 'settings-text-input hover-block-title-input',
      maxlength: '32',
      spellcheck: 'false',
      autocomplete: 'off',
      value: block.title || '',
      placeholder: block.titleKey ? t(block.titleKey) : t('hoverBlock.titlePlaceholder'),
      onInput: (e) => {
        const val = String(e?.target?.value ?? '').trim().slice(0, 32);
        patchBlock(block.id, (prev) => {
          const next = { ...prev };
          if (val) {
            next.title = val;
          } else {
            delete next.title;
          }
          return next;
        });
      },
    });

    const badgeBtn = h(
      'button',
      {
        type: 'button',
        className: 'canvas-menu-check-btn',
        onClick: (e) => {
          e.stopPropagation();
          canvasMenu.close?.();
          openBlockPartMenu(block.id, 'header_badge', anchorEl);
        },
      },
      [
        h('span', { text: t('hoverBlock.headerBadgeLabel') }),
        h('span', {
          className: 'canvas-menu-check-state',
          text: block.badgeMetric ? getHoverAtomLabel(block.badgeMetric) : t('hoverBlock.noneOption'),
        }),
      ]
    );

    return h('div', { className: 'canvas-menu-section' }, [
      hoverBlkBuildChipRow(t('hoverBlock.headerIconLabel'), block.icon || 'bolt', iconOpts, (val) =>
        patchBlock(block.id, { icon: val })
      ),
      h('div', { className: 'canvas-menu-choice-group' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.headerTitleLabel') }),
        titleInput,
      ]),
      badgeBtn,
    ]);
  }

  function buildRatioControls(block, disposers) {
    let activeRange = block.range || 'today';
    const rangeSeg = SegmentedControl({
      ariaLabel: t('hoverCard.consRangeLabel'),
      modelValue: activeRange,
      options: hoverBlkGetRangeOptions(),
      onUpdateModelValue: (val) => {
        activeRange = val;
        patchBlock(block.id, { range: val });
      },
    });
    disposers.push(() => rangeSeg.destroy());
    const rangeRow = h('div', { className: 'canvas-menu-section-row' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverCard.consRangeLabel') }),
      rangeSeg.el,
    ]);
    patchAttr(rangeRow, 'hidden', block.source !== 'top_models');

    return h('div', { className: 'canvas-menu-section' }, [
      hoverBlkBuildChipRow(
        t('hoverBlock.ratioSourceLabel'),
        block.source || 'token_session',
        hoverBlkGetRatioSourceOptions(),
        (val) => {
          const showRange = val === 'top_models';
          patchAttr(rangeRow, 'hidden', !showRange);
          if (showRange) {
            rangeSeg.setProps({ modelValue: activeRange });
          }
          patchBlock(block.id, (prev) => ({
            ...prev,
            source: val,
            ...(showRange ? { range: activeRange } : {}),
          }));
          if (showRange) {
            rangeSeg.refs?.refreshGlider?.();
          }
          canvasMenu.refreshLayout?.();
        }
      ),
      rangeRow,
    ]);
  }

  function createWidthAwareHoverBlock(blkType) {
    const blk = createDefaultHoverBlock(blkType, hoverBlkNextId(blkType.slice(0, 3)));
    if (blk && blk.type === 'stat_row' && Array.isArray(blk.items)) {
      const colCap = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, Number(getMaxStatCols?.()) || MAX_HOVER_STAT_ROW_ITEMS)
      );
      if (blk.items.length > colCap) {
        blk.items = blk.items.slice(0, colCap);
      }
    }
    return blk;
  }

  function createAddMenuOptionBtn({ icon, label, desc = '', meta = '', disabled = false, onClick }) {
    const bodyChildren = [h('span', { className: 'select-option-text', text: label })];
    if (desc) {
      bodyChildren.push(h('span', { className: 'hover-add-menu-desc', text: desc }));
    }
    return h(
      'button',
      {
        type: 'button',
        className: `select-option hover-add-menu-item${disabled ? ' is-disabled' : ''}`,
        disabled,
        onClick: (e) => {
          e.stopPropagation();
          if (disabled) return;
          canvasMenu.close?.();
          onClick();
        },
      },
      [
        createSvgIcon(icon, { size: 13, className: 'hover-add-menu-icon' }),
        h('span', { className: 'select-option-body hover-add-menu-body' }, bodyChildren),
        ...(meta
          ? [h('span', { className: 'text-muted select-option-meta is-dim', text: meta })]
          : []),
      ]
    );
  }

  function openAddBlockIntoCardMenu(afterBlockId, anchorEl) {
    const blocks = getBlocks() || [];
    if (blocks.length >= MAX_HOVER_BLOCKS || !anchorEl) return;
    const existingPanels = new Set(blocks.map((b) => b.type));
    const afterIdx = blocks.findIndex((b) => b.id === afterBlockId);
    const cardBounds = afterIdx >= 0 ? getCardBoundsForIndex(blocks, afterIdx) : null;
    const cardHasHeader = cardBounds
      ? cardRangeHasHeader(blocks, cardBounds.start, cardBounds.end)
      : false;
    const preferredOrder = ['stat_row', 'ratio_bar', 'kv_list', 'meta_line', 'hero', 'card_header'];
    const atomicItems = preferredOrder.map((blkType) => {
      const isHeader = blkType === 'card_header';
      const disabled = isHeader && cardHasHeader;
      return createAddMenuOptionBtn({
        icon: HOVER_ATOMIC_ICON_MAP[blkType] || 'layers',
        label: t(`hoverBlock.${blkType}`),
        desc: t(`hoverBlock.desc_${blkType}`),
        meta: disabled ? t('hoverBlock.addedTag') : '',
        disabled,
        onClick: () => {
          const blk = createWidthAwareHoverBlock(blkType);
          if (!blk) return;
          if (isHeader) {
            insertBlockAtCardTop(afterBlockId, blk);
          } else {
            insertBlockAfter(afterBlockId, blk);
          }
        },
      });
    });
    const panelItems = HOVER_PANEL_BLOCK_TYPES.map((panelKey) => {
      const added = existingPanels.has(panelKey);
      return createAddMenuOptionBtn({
        icon: HOVER_PANEL_ICON_MAP[panelKey] || 'layers',
        label: t(`module.${panelKey}`),
        desc: t(`hoverBlock.desc_panel_${panelKey}`),
        meta: added ? t('hoverBlock.addedTag') : '',
        disabled: added,
        onClick: () => insertBlockAfter(afterBlockId, { id: panelKey, type: panelKey }),
      });
    });
    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'center',
      wide: true,
      title: t('hoverBlock.addRowMenuTitle'),
      beforeContent: [
        h('div', { className: 'hover-add-menu-group' }, atomicItems),
        h('div', { className: 'hover-add-menu-group is-last' }, [
          h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPanels') }),
          ...panelItems,
        ]),
      ],
    });
  }

  function openAddBlockMenu(anchorEl) {
    const blocks = getBlocks() || [];
    if (blocks.length >= MAX_HOVER_BLOCKS) return;

    const existingPanels = new Set(blocks.map((b) => b.type));

    const presetGroup = h('div', { className: 'hover-add-menu-group' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPresets') }),
      ...HOVER_BLOCK_PRESET_KEYS.map((presetKey) =>
        createAddMenuOptionBtn({
          icon: HOVER_PRESET_ICON_MAP[presetKey] || 'layers',
          label: t(`hoverPreset.${presetKey}`),
          desc: t(`hoverPreset.desc_${presetKey}`),
          meta: t('hoverBlock.presetTag'),
          onClick: () => {
            const prefix = hoverBlkNextId(presetKey.slice(0, 3));
            const presetBlocks = createHoverPresetBlocks(presetKey, prefix);
            appendBlocks(presetBlocks, { startNewCard: true });
          },
        })
      ),
    ]);

    const panelGroup = h('div', { className: 'hover-add-menu-group' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPanels') }),
      ...HOVER_PANEL_BLOCK_TYPES.map((panelKey) => {
        const added = existingPanels.has(panelKey);
        return createAddMenuOptionBtn({
          icon: HOVER_PANEL_ICON_MAP[panelKey] || 'layers',
          label: t(`module.${panelKey}`),
          desc: t(`hoverBlock.desc_panel_${panelKey}`),
          meta: added ? t('hoverBlock.addedTag') : '',
          disabled: added,
          onClick: () => appendBlocks([{ id: panelKey, type: panelKey }], { startNewCard: true }),
        });
      }),
    ]);

    const atomicItems = HOVER_ATOMIC_BLOCK_TYPES.map((blkType) =>
      createAddMenuOptionBtn({
        icon: HOVER_ATOMIC_ICON_MAP[blkType] || 'layers',
        label: t(`hoverBlock.${blkType}`),
        desc: t(`hoverBlock.desc_${blkType}`),
        onClick: () => {
          const blk = createWidthAwareHoverBlock(blkType);
          if (blk) appendBlocks([blk], { startNewCard: true });
        },
      })
    );
    const atomicGroup = h('div', { className: 'hover-add-menu-group is-last' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupAtomic') }),
      ...atomicItems,
    ]);

    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'center',
      wide: true,
      title: t('hoverBlock.addMenuTitle'),
      beforeContent: [presetGroup, panelGroup, atomicGroup],
    });
  }

  function openBlockPartMenu(blockId, partKey, anchorEl, extra = {}) {
    const blocks = getBlocks() || [];
    const block = blocks.find((b) => b.id === blockId);
    if (!block || !anchorEl) return;

    const disposers = [];

    if (partKey === 'header_title') {
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'left',
        wide: true,
        title: t('hoverBlock.card_header'),
        beforeContent: [buildHeaderControls(block, disposers, anchorEl)],
        canRemove: true,
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: () => {
          for (const fn of disposers) fn();
        },
      });
      return;
    }

    if (partKey === 'header_badge') {
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'right',
        wide: true,
        title: t('hoverBlock.headerBadgeLabel'),
        currentValue: block.badgeMetric || HOVER_ATOM_NONE_SENTINEL,
        options: hoverBlkBuildAtomOptions({
          allowNone: true,
          noneLabel: t('hoverBlock.noneOption'),
        }),
        onSelect: (val) => {
          const nextMetric = val === HOVER_ATOM_NONE_SENTINEL ? '' : val;
          patchBlock(block.id, (prev) => {
            const next = { ...prev };
            if (nextMetric) next.badgeMetric = nextMetric;
            else delete next.badgeMetric;
            return next;
          });
        },
      });
      return;
    }

    if (partKey === 'hero_add_sparkline') {
      patchBlock(block.id, { accessory: 'sparkline' });
      return;
    }

    if (partKey === 'hero_metric') {
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(block.metric || 'tps')
          ? 'none'
          : block.accessory || 'none';
      const beforeContent = [
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildSegRow(
            t('hoverBlock.heroAccessoryLabel'),
            effectiveAcc,
            hoverBlkGetAccessoryOptions(block.metric || 'tps'),
            (val) => {
              patchBlock(block.id, (prev) => ({
                ...prev,
                accessory: val,
                ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
              }));
            },
            disposers
          ),
        ]),
      ];
      const afterContent = [];
      const stageEl = buildStageEditorIfApplicable(block.metric, disposers);
      if (stageEl) afterContent.push(stageEl);

      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        wide: true,
        title: t('hoverBlock.pickHeroMetric'),
        currentValue: block.metric || 'tps',
        options: hoverBlkBuildAtomOptions(),
        beforeContent,
        afterContent: afterContent.length > 0 ? afterContent : undefined,
        canRemove: true,
        onSelect: (val) => patchBlock(block.id, { metric: val }),
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: () => {
          for (const fn of disposers) fn();
        },
      });
      return;
    }

    if (partKey === 'hero_accessory') {
      const wasBadge = block.accessory === 'badge';
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(block.metric || 'tps')
          ? 'none'
          : block.accessory || 'none';
      const accSec = h('div', { className: 'canvas-menu-section' }, [
        hoverBlkBuildSegRow(
          t('hoverBlock.heroAccessoryLabel'),
          effectiveAcc,
          hoverBlkGetAccessoryOptions(block.metric || 'tps'),
          (val) => {
            patchBlock(block.id, (prev) => ({
              ...prev,
              accessory: val,
              ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
            }));
            const nowBadge = val === 'badge';
            if (nowBadge !== wasBadge) {
              canvasMenu.close?.();
              openBlockPartMenu(block.id, 'hero_accessory', anchorEl);
            }
          },
          disposers
        ),
      ]);
      canvasMenu.open({
        anchorEl,
        mode: wasBadge ? 'replace' : 'inspect',
        align: 'right',
        wide: true,
        title: t('hoverBlock.heroAccessoryLabel'),
        beforeContent: [accSec],
        currentValue: wasBadge ? block.badgeMetric || 'cache_hit' : null,
        options: wasBadge ? hoverBlkBuildAtomOptions() : [],
        onSelect: wasBadge
          ? (val) => patchBlock(block.id, { accessory: 'badge', badgeMetric: val })
          : undefined,
        onCloseCleanup: () => {
          for (const fn of disposers) fn();
        },
      });
      return;
    }

    if (partKey === 'stat_overflow') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const overflowKeys = Array.isArray(extra.overflowItems) ? extra.overflowItems : [];
      if (overflowKeys.length === 0) return;
      const hintEl = h('div', {
        className: 'settings-hint-text hover-overflow-menu-hint',
        text: t('hoverBlock.overflowStatHint'),
      });
      const rows = overflowKeys.map((atomKey) => {
        const idx = items.indexOf(atomKey);
        return h(
          'button',
          {
            type: 'button',
            className: 'select-option hover-add-menu-item',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              if (idx >= 0) {
                openBlockPartMenu(block.id, 'stat_item', anchorEl, {
                  itemIndex: idx,
                  atomKey,
                });
              }
            },
          },
          [
            h('span', { className: 'select-option-body' }, [
              h('span', { className: 'select-option-text', text: getHoverAtomLabel(atomKey) }),
            ]),
          ]
        );
      });
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'right',
        wide: true,
        title: t('hoverBlock.overflowStatTitle'),
        beforeContent: [h('div', { className: 'hover-add-menu-group is-last' }, [hintEl, ...rows])],
      });
      return;
    }

    if (partKey === 'stat_item') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const targetIdx =
        typeof extra.itemIndex === 'number' && extra.itemIndex >= 0
          ? extra.itemIndex
          : items.indexOf(extra.atomKey);
      if (targetIdx < 0) return;
      const stageEl = buildStageEditorIfApplicable(items[targetIdx], disposers);
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        wide: Boolean(stageEl),
        title: t('hoverBlock.pickStatAtom'),
        currentValue: items[targetIdx],
        items,
        options: hoverBlkBuildAtomOptions(),
        afterContent: stageEl ? [stageEl] : null,
        canRemove: items.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(items, targetIdx, nextVal);
          if (next) patchBlock(block.id, { items: next });
        },
        onRemove: () => {
          if (items.length <= 1) return;
          patchBlock(block.id, { items: items.filter((_, i) => i !== targetIdx) });
        },
        onCloseCleanup: () => {
          for (const fn of disposers) fn();
        },
      });
      return;
    }

    if (partKey === 'stat_add') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const maxStatCols = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, Number(getMaxStatCols?.()) || MAX_HOVER_STAT_ROW_ITEMS)
      );
      if (items.length >= maxStatCols) return;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'right',
        title: t('hoverBlock.addStatCell'),
        items,
        options: hoverBlkBuildAtomOptions(),
        onSelect: (nextVal) => {
          if (items.length >= maxStatCols || items.includes(nextVal)) return;
          patchBlock(block.id, { items: [...items, nextVal] });
        },
      });
      return;
    }

    if (partKey === 'ratio_source') {
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'left',
        wide: true,
        title: t('hoverBlock.ratio_bar'),
        beforeContent: [buildRatioControls(block, disposers)],
        canRemove: true,
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: () => {
          for (const fn of disposers) fn();
        },
      });
      return;
    }

    if (partKey === 'kv_item') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const targetIdx =
        typeof extra.itemIndex === 'number' && extra.itemIndex >= 0
          ? extra.itemIndex
          : items.indexOf(extra.atomKey);
      if (targetIdx < 0) return;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        title: t('hoverCard.kvSwitchTitle'),
        currentValue: items[targetIdx],
        items,
        options: hoverBlkBuildAtomOptions(),
        canRemove: items.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(items, targetIdx, nextVal);
          if (next) patchBlock(block.id, { items: next });
        },
        onRemove: () => {
          if (items.length <= 1) return;
          patchBlock(block.id, { items: items.filter((_, i) => i !== targetIdx) });
        },
      });
      return;
    }

    if (partKey === 'kv_add') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      if (items.length >= MAX_HOVER_KV_ITEMS) return;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'center',
        title: t('hoverCard.kvAddTitle'),
        items,
        options: hoverBlkBuildAtomOptions(),
        onSelect: (nextVal) => {
          if (items.length >= MAX_HOVER_KV_ITEMS || items.includes(nextVal)) return;
          patchBlock(block.id, { items: [...items, nextVal] });
        },
      });
      return;
    }

    if (partKey === 'meta_left' || partKey === 'meta_right') {
      const isLeft = partKey === 'meta_left';
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: isLeft ? 'left' : 'right',
        title: t(isLeft ? 'hoverBlock.metaLeftLabel' : 'hoverBlock.metaRightLabel'),
        currentValue: isLeft ? block.left : block.right,
        options: hoverBlkBuildAtomOptions(),
        onSelect: (val) => patchBlock(block.id, isLeft ? { left: val } : { right: val }),
      });
    }
  }

  function openAtomicBlockMenu(blockId, anchorEl) {
    const blocks = getBlocks() || [];
    const idx = findBlockIndex(blockId);
    if (idx < 0 || !anchorEl) return;
    const block = blocks[idx];
    const disposers = [];
    const beforeContent = [];

    if (block.type === 'card_header') {
      beforeContent.push(buildHeaderControls(block, disposers, anchorEl));
    } else if (block.type === 'hero') {
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(block.metric || 'tps')
          ? 'none'
          : block.accessory || 'none';
      const sec = h('div', { className: 'canvas-menu-section' }, [
        hoverBlkBuildSegRow(
          t('hoverBlock.heroAccessoryLabel'),
          effectiveAcc,
          hoverBlkGetAccessoryOptions(block.metric || 'tps'),
          (val) => {
            patchBlock(block.id, (prev) => ({
              ...prev,
              accessory: val,
              ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
            }));
          },
          disposers
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-check-btn',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              openBlockPartMenu(block.id, 'hero_metric', anchorEl);
            },
          },
          [
            h('span', { text: t('hoverBlock.pickHeroMetric') }),
            h('span', {
              className: 'canvas-menu-check-state',
              text: getHoverAtomLabel(block.metric || 'tps'),
            }),
          ]
        ),
      ]);
      beforeContent.push(sec);
    } else if (block.type === 'stat_row') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('hoverBlock.dividerTopLabel'),
            block.dividerTop === true,
            (on) => patchBlock(block.id, { dividerTop: on }),
            disposers
          ),
        ])
      );
    } else if (block.type === 'ratio_bar') {
      beforeContent.push(buildRatioControls(block, disposers));
    } else if (block.type === 'kv_list') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('settings.str.quotaResetTime'),
            block.showResetTime !== false,
            (on) => patchBlock(block.id, { showResetTime: on }),
            disposers
          ),
        ])
      );
    } else if (block.type === 'meta_line') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('hoverBlock.dividerTopLabel'),
            block.dividerTop === true,
            (on) => patchBlock(block.id, { dividerTop: on }),
            disposers
          ),
        ])
      );
    }

    // Ordering & card-split actions (card_header stays pinned to the top of its card)
    const { start: cardStart, end: cardEnd } = getCardBoundsForIndex(blocks, idx);
    const prevIsBlock = idx > 0 && blocks[idx - 1].type !== 'card_break';
    const nextIsBlock = idx < blocks.length - 1 && blocks[idx + 1].type !== 'card_break';
    let canMoveUp = false;
    let canMoveDown = false;
    if (block.type === 'card_header') {
      if (cardStart >= 2) {
        const prevBounds = getCardBoundsForIndex(blocks, cardStart - 2);
        canMoveUp = !cardRangeHasHeader(blocks, prevBounds.start, prevBounds.end);
      }
      if (cardEnd + 2 < blocks.length) {
        const nextBounds = getCardBoundsForIndex(blocks, cardEnd + 2);
        canMoveDown = !cardRangeHasHeader(blocks, nextBounds.start, nextBounds.end);
      }
    } else {
      canMoveUp = idx > 0 && !(blocks[idx - 1]?.type === 'card_header' && idx - 1 === 0);
      canMoveDown = idx < blocks.length - 1;
    }
    const canSplitAbove =
      prevIsBlock && blocks[idx - 1]?.type !== 'card_header' && blocks.length < MAX_HOVER_BLOCKS;
    const canSplitBelow =
      nextIsBlock && block.type !== 'card_header' && blocks.length < MAX_HOVER_BLOCKS;
    const actionChips = [];
    if (canMoveUp) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              moveBlock(block.id, -1);
            },
          },
          [createSvgIcon('arrow-up', { size: 11 }), h('span', { text: t('hoverBlock.moveUp') })]
        )
      );
    }
    if (canMoveDown) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              moveBlock(block.id, 1);
            },
          },
          [createSvgIcon('arrow-down', { size: 11 }), h('span', { text: t('hoverBlock.moveDown') })]
        )
      );
    }
    if (canSplitAbove) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              insertCardBreakAround(block.id, 'before');
            },
          },
          [h('span', { text: t('hoverBlock.splitAbove') })]
        )
      );
    }
    if (canSplitBelow) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              insertCardBreakAround(block.id, 'after');
            },
          },
          [h('span', { text: t('hoverBlock.splitBelow') })]
        )
      );
    }
    if (actionChips.length > 0) {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section is-last' }, [
          h('div', { className: 'canvas-menu-chip-row' }, actionChips),
        ])
      );
    }

    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'right',
      wide: true,
      title: t(`hoverBlock.${block.type}`),
      beforeContent,
      canRemove: true,
      onRemove: () => removeBlock(block.id),
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  return {
    openAddBlockMenu,
    openAddBlockIntoCardMenu,
    openBlockPartMenu,
    openAtomicBlockMenu,
    removeBlock,
    patchBlock,
  };
}
