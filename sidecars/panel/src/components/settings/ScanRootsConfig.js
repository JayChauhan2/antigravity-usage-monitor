/**
 * @fileoverview 运行设置：额外扫描目录配置组件 (`ScanRootsConfig.js`).
 * 挂载于「控制中心 → 其他 → 运行设置」内，仅展示单个「配置」展开按钮，
 * 点开后以原生扁平列表展示多条规则，支持点击就地编辑、删除、手柄拖拽排序（仅视觉整理）
 * 以及一体化底部添加栏，支持变量、通配符和正则。
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import {
  buildReorderedItems,
  createDropSettleAnimator,
  startLinearDragReorder,
} from '../../core/drag.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { createHelpTip } from '../ui/HoverPopover.js';
import {
  MAX_EXTRA_SCAN_ROOTS,
  MAX_EXTRA_SCAN_ROOT_LEN,
  normalizeExtraScanRoots,
  validateScanRootPattern,
} from '../../../shared/settings-normalization.mjs';

function formatScanRootValidationError(errorCode) {
  switch (errorCode) {
    case 'empty':
      return t('settings.oth.scanRootsErrEmpty');
    case 'too_long':
      return t('settings.oth.scanRootsErrTooLong', { max: MAX_EXTRA_SCAN_ROOT_LEN });
    case 'control_char':
      return t('settings.oth.scanRootsErrControlChar');
    case 'unclosed_var':
      return t('settings.oth.scanRootsErrUnclosedVar');
    case 'invalid_regex':
      return t('settings.oth.scanRootsErrInvalidRegex');
    case 'unsafe_regex':
      return t('settings.oth.scanRootsErrUnsafeRegex');
    case 'regex_needs_base_dir':
      return t('settings.oth.scanRootsErrRegexBase');
    case 'root_wildcard_forbidden':
      return t('settings.oth.scanRootsErrRootWildcard');
    case 'duplicate':
      return t('settings.oth.scanRootsErrDuplicate');
    case 'max_reached':
      return t('settings.oth.scanRootsErrMaxReached', { max: MAX_EXTRA_SCAN_ROOTS });
    default:
      return t('settings.oth.scanRootsErrInvalidRegex');
  }
}

export const ScanRootsConfig = defineComponent({
  name: 'ScanRootsConfig',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let isExpanded = false;
    let isDragging = false;
    let editingIndex = -1;
    let latestHostPlatform = 'win32';
    let latestIsRemote = false;
    let latestStatus = null;
    let draftRules = [];
    let renderedRulesSig = '';
    let activeDragSession = null;
    let rowRecords = [];

    const dropSettler = createDropSettleAnimator('is-settling');

    const savePatch = async (patch) => {
      const fn = getProps?.()?.onSavePatch;
      if (typeof fn === 'function') {
        await fn(patch);
      }
    };

    let rootEl = null;

    function resolvePlatformVarsHint() {
      const plat = String(latestHostPlatform || '').toLowerCase();
      if (plat === 'win32') {
        return '~, ${HOME}, ${GEMINI_DIR}, %APPDATA%, ${VAR:-default}';
      }
      if (plat === 'darwin') {
        return '~, ${HOME}, ${GEMINI_DIR}, ${VAR:-default}';
      }
      return '~, ${HOME}, ${GEMINI_DIR}, ${XDG_CONFIG_HOME}, ${VAR:-default}';
    }

    function buildHelpLines() {
      const varsLine = t('settings.oth.scanRootsHelpVars', { vars: resolvePlatformVarsHint() });
      const detailLines = String(t('settings.oth.scanRootsHintDetail') || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      return [varsLine, ...detailLines].filter(Boolean);
    }

    const labelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.scanRootsLabel'),
    });
    const helpTip = createHelpTip({
      getHostEl: () => rootEl,
      getAriaLabel: () => buildHelpLines().join('\n'),
      getLines: buildHelpLines,
      align: 'left',
      preferAbove: false,
      gap: 6,
      margin: 8,
      maxWidth: 340,
      onCleanup,
    });
    const titleRowEl = h('div', { className: 'settings-action-title-row' }, [
      labelEl,
      helpTip.btnEl,
    ]);
    const descEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.scanRootsDesc'),
    });
    const expandBtnTextEl = h('span', { text: t('settings.oth.scanRootsExpandBtn') });
    const expandChevronEl = createSvgIcon('chevron-down', { size: 11 });
    const expandBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary prompt-cache-expand-btn scan-roots-expand-btn',
        'aria-expanded': 'false',
        onClick: (e) => {
          e?.stopPropagation?.();
          isExpanded = !isExpanded;
          if (!isExpanded) editingIndex = -1;
          clearError();
          renderState();
          getProps?.()?.onLayoutChange?.();
        },
      },
      [expandBtnTextEl, expandChevronEl]
    );

    const masterRowEl = h('div', { className: 'settings-action-block' }, [
      h('div', { className: 'settings-action-info' }, [titleRowEl, descEl]),
      expandBtn,
    ]);

    const emptyEl = h('div', {
      className: 'scan-roots-empty text-muted',
      text: t('settings.oth.scanRootsEmpty'),
    });
    const listEl = h('div', { className: 'scan-roots-list', hidden: true });

    const addInputEl = h('input', {
      type: 'text',
      className: 'scan-root-add-input text-mono',
      maxLength: MAX_EXTRA_SCAN_ROOT_LEN,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('settings.oth.scanRootsPlaceholderPosix'),
      'aria-label': t('settings.oth.scanRootsAddAria'),
      onInput: () => {
        const val = String(addInputEl.value || '').trim();
        patchClasses(addBarEl, { 'has-value': Boolean(val) });
        if (!val) {
          patchClasses(addBarEl, { 'is-invalid': false });
          clearError();
          return;
        }
        const check = validateScanRootPattern(val);
        if (!check.ok) {
          patchClasses(addBarEl, { 'is-invalid': true });
          showError(formatScanRootValidationError(check.errorCode));
        } else {
          patchClasses(addBarEl, { 'is-invalid': false });
          clearError();
        }
      },
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void handleAddRule();
        } else if (e.key === 'Escape') {
          addInputEl.value = '';
          patchClasses(addBarEl, { 'is-invalid': false, 'has-value': false });
          clearError();
          addInputEl.blur?.();
        }
      },
    });

    const addBtnTextEl = h('span', { text: t('settings.oth.scanRootsAddBtn') });
    const addBtnEl = h(
      'button',
      {
        type: 'button',
        className: 'scan-root-add-btn',
        onClick: () => void handleAddRule(),
      },
      [createSvgIcon('plus', { size: 11 }), addBtnTextEl]
    );
    const addBarEl = h('div', { className: 'scan-root-add-bar' }, [addInputEl, addBtnEl]);

    const errorEl = h('div', {
      className: 'scan-roots-error',
      hidden: true,
      text: '',
    });

    const configBoxEl = h(
      'div',
      { className: 'prompt-cache-config-box scan-roots-config-box', hidden: true },
      [emptyEl, listEl, addBarEl, errorEl]
    );

    rootEl = h('div', { className: 'scan-roots-settings-group' }, [
      masterRowEl,
      configBoxEl,
      helpTip.popoverEl,
    ]);

    function showError(msg) {
      const clean = String(msg || '').trim();
      patchText(errorEl, clean);
      patchAttr(errorEl, 'hidden', !clean);
    }

    function clearError() {
      patchText(errorEl, '');
      patchAttr(errorEl, 'hidden', true);
    }

    function resolveAddPlaceholder() {
      return String(latestHostPlatform || '').toLowerCase() === 'win32'
        ? t('settings.oth.scanRootsPlaceholderWin')
        : t('settings.oth.scanRootsPlaceholderPosix');
    }

    function buildSummaryText() {
      const ruleCount = draftRules.length;
      const builtInCount = !latestIsRemote ? Number(latestStatus?.builtInCount || 0) : 0;
      const customCount = !latestIsRemote ? Number(latestStatus?.customCount || 0) : 0;
      if (isExpanded || (ruleCount === 0 && builtInCount === 0)) {
        return t('settings.oth.scanRootsDesc');
      }
      if (ruleCount > 0 && customCount > 0) {
        return t('settings.oth.scanRootsCollapsedWithMatches', {
          count: ruleCount,
          matched: customCount,
        });
      }
      if (ruleCount > 0) {
        return t('settings.oth.scanRootsCollapsedCount', { count: ruleCount });
      }
      return t('settings.oth.scanRootsCollapsedAuto', { count: builtInCount });
    }

    async function commitNextRules(nextList) {
      const normalized = normalizeExtraScanRoots(nextList);
      draftRules = normalized;
      editingIndex = -1;
      renderedRulesSig = '';
      renderRows();
      renderSummary();
      getProps?.()?.onLayoutChange?.();
      await savePatch({ extraScanRoots: [...normalized] });
    }

    async function handleAddRule() {
      const raw = String(addInputEl.value || '').trim();
      if (!raw) {
        patchClasses(addBarEl, { 'is-invalid': true });
        showError(formatScanRootValidationError('empty'));
        addInputEl.focus?.();
        return;
      }
      if (draftRules.length >= MAX_EXTRA_SCAN_ROOTS) {
        patchClasses(addBarEl, { 'is-invalid': true });
        showError(formatScanRootValidationError('max_reached'));
        return;
      }
      const check = validateScanRootPattern(raw);
      if (!check.ok) {
        patchClasses(addBarEl, { 'is-invalid': true });
        showError(formatScanRootValidationError(check.errorCode));
        addInputEl.focus?.();
        return;
      }
      if (draftRules.includes(raw)) {
        patchClasses(addBarEl, { 'is-invalid': true });
        showError(formatScanRootValidationError('duplicate'));
        addInputEl.focus?.();
        return;
      }
      addInputEl.value = '';
      patchClasses(addBarEl, { 'is-invalid': false, 'has-value': false });
      clearError();
      await commitNextRules([...draftRules, raw]);
    }

    function enterRowEdit(idx) {
      if (isDragging || idx < 0 || idx >= rowRecords.length) return;
      editingIndex = idx;
      clearError();
      for (let i = 0; i < rowRecords.length; i += 1) {
        const rec = rowRecords[i];
        const active = i === idx;
        patchClasses(rec.rowEl, { 'is-editing': active, 'is-invalid': false });
      }
      syncMatchBadges();
    }

    function exitRowEdit(idx, revert = false, { blur = false } = {}) {
      const rec = rowRecords[idx];
      if (rec) {
        if (revert) rec.inputEl.value = draftRules[idx] ?? '';
        patchClasses(rec.rowEl, { 'is-editing': false, 'is-invalid': false });
        if (blur) rec.inputEl.blur?.();
      }
      if (editingIndex === idx) editingIndex = -1;
      clearError();
      syncMatchBadges();
    }

    async function handleEditRule(idx, inputEl, { fromEnter = false } = {}) {
      const prev = draftRules[idx];
      if (prev === undefined) {
        exitRowEdit(idx, true, { blur: fromEnter });
        return;
      }
      const next = String(inputEl.value || '').trim();
      if (!next || next === prev) {
        exitRowEdit(idx, true, { blur: fromEnter });
        return;
      }
      const check = validateScanRootPattern(next);
      if (!check.ok) {
        patchClasses(rowRecords[idx]?.rowEl, { 'is-invalid': true, 'is-editing': fromEnter });
        showError(formatScanRootValidationError(check.errorCode));
        if (!fromEnter && editingIndex === idx) {
          editingIndex = -1;
          syncMatchBadges();
        }
        return;
      }
      const dupIdx = draftRules.indexOf(next);
      if (dupIdx >= 0 && dupIdx !== idx) {
        patchClasses(rowRecords[idx]?.rowEl, { 'is-invalid': true, 'is-editing': fromEnter });
        showError(formatScanRootValidationError('duplicate'));
        if (!fromEnter && editingIndex === idx) {
          editingIndex = -1;
          syncMatchBadges();
        }
        return;
      }
      clearError();
      const nextList = [...draftRules];
      nextList[idx] = next;
      await commitNextRules(nextList);
    }

    async function handleDeleteRule(idx) {
      if (idx < 0 || idx >= draftRules.length) return;
      clearError();
      const nextList = draftRules.filter((_, i) => i !== idx);
      await commitNextRules(nextList);
    }

    async function handleMoveRule(fromIdx, toIdx) {
      if (
        fromIdx < 0 ||
        toIdx < 0 ||
        fromIdx >= draftRules.length ||
        toIdx >= draftRules.length ||
        fromIdx === toIdx
      ) {
        return;
      }
      clearError();
      const reordered = buildReorderedItems(draftRules, fromIdx, toIdx);
      await commitNextRules(reordered);
      const movedRec = rowRecords[toIdx];
      movedRec?.handleEl?.focus?.();
    }

    function clearRowDragStyles() {
      patchClasses(listEl, { 'is-reordering': false, 'is-dragging-modules': false });
      for (const rec of rowRecords) {
        patchClasses(rec.rowEl, { 'is-dragging': false });
        if (rec.rowEl?.style) {
          rec.rowEl.style.transform = '';
          rec.rowEl.style.transition = '';
        }
      }
    }

    function startRowDrag(e, startIdx) {
      if (e?.button !== undefined && e.button !== 0) return;
      if (draftRules.length <= 1 || isDragging) return;
      if (editingIndex >= 0) exitRowEdit(editingIndex, true, { blur: true });
      e?.preventDefault?.();
      dropSettler.clear();
      const itemEls = rowRecords.map((r) => r.rowEl);
      activeDragSession = startLinearDragReorder(e, {
        axis: 'y',
        items: [...draftRules],
        startIdx,
        itemEls,
        containerEl: listEl,
        fallbackSize: 30,
        fallbackGap: 0,
        threshold: 3,
        autoScroll: true,
        dragScale: ' scale(1.01)',
        onStart: () => {
          isDragging = true;
          patchClasses(listEl, { 'is-reordering': true, 'is-dragging-modules': true });
          patchClasses(itemEls[startIdx], { 'is-dragging': true });
        },
        onCancel: () => {
          isDragging = false;
          activeDragSession = null;
          clearRowDragStyles();
        },
        onFinish: ({ changed, targetIdx, finalItems, residualX, residualY }) => {
          isDragging = false;
          activeDragSession = null;
          clearRowDragStyles();
          if (!changed) return;
          draftRules = normalizeExtraScanRoots(finalItems);
          renderedRulesSig = '';
          renderRows();
          renderSummary();
          const targetRec = rowRecords[targetIdx];
          if (targetRec?.rowEl) {
            dropSettler.trigger(targetRec.rowEl, residualX, residualY);
          }
          void savePatch({ extraScanRoots: [...draftRules] });
        },
      });
    }

    function syncMatchBadges() {
      const counts = Array.isArray(latestStatus?.ruleMatchCounts)
        ? latestStatus.ruleMatchCounts
        : null;
      const showCounts = !latestIsRemote && counts && counts.length === rowRecords.length;
      for (let i = 0; i < rowRecords.length; i += 1) {
        const rec = rowRecords[i];
        if (!showCounts || editingIndex === i) {
          patchAttr(rec.badgeEl, 'hidden', true);
          continue;
        }
        const n = Math.max(0, Number(counts[i] || 0));
        patchText(
          rec.badgeEl,
          n > 0
            ? t('settings.oth.scanRootsCountShort', { count: n })
            : t('settings.oth.scanRootsUnmatchedShort')
        );
        patchAttr(rec.badgeEl, 'hidden', false);
        patchClasses(rec.badgeEl, { 'is-matched': n > 0 });
        patchAttr(
          rec.badgeEl,
          'title',
          n > 0
            ? t('settings.oth.scanRootsMatchedTitle', { count: n })
            : t('settings.oth.scanRootsUnmatchedTitle')
        );
      }
    }

    function renderRows() {
      if (isDragging) return;
      const nextSig = JSON.stringify(draftRules);
      const hasRules = draftRules.length > 0;
      patchAttr(emptyEl, 'hidden', hasRules);
      patchAttr(listEl, 'hidden', !hasRules);
      if (!hasRules) {
        const builtInCount = !latestIsRemote ? Number(latestStatus?.builtInCount || 0) : 0;
        patchText(
          emptyEl,
          builtInCount > 0
            ? t('settings.oth.scanRootsEmptyWithAuto', { count: builtInCount })
            : t('settings.oth.scanRootsEmpty')
        );
      }
      if (nextSig === renderedRulesSig) {
        syncMatchBadges();
        return;
      }
      renderedRulesSig = nextSig;
      editingIndex = -1;
      rowRecords = [];
      listEl.textContent = '';

      for (let idx = 0; idx < draftRules.length; idx += 1) {
        const ruleText = draftRules[idx];
        const canMove = draftRules.length > 1;
        const handleEl = h(
          'span',
          {
            className: canMove ? 'scan-root-drag-handle' : 'scan-root-drag-handle is-disabled',
            tabindex: canMove ? '0' : '-1',
            title: t('settings.oth.scanRootsDragHint'),
            'aria-label': t('settings.oth.scanRootsDragHint'),
            onPointerdown: (e) => startRowDrag(e, idx),
            onKeydown: (e) => {
              if (e.key === 'ArrowUp' && idx > 0) {
                e.preventDefault();
                void handleMoveRule(idx, idx - 1);
              } else if (e.key === 'ArrowDown' && idx < draftRules.length - 1) {
                e.preventDefault();
                void handleMoveRule(idx, idx + 1);
              }
            },
          },
          [createSvgIcon('grip', { size: 11 })]
        );

        const inputEl = h('input', {
          type: 'text',
          className: 'scan-root-input text-mono',
          value: ruleText,
          title: `${ruleText}\n${t('settings.oth.scanRootsEditHint')}`,
          maxLength: MAX_EXTRA_SCAN_ROOT_LEN,
          autocomplete: 'off',
          spellcheck: 'false',
          'aria-label': t('settings.oth.scanRootsItemAria', { index: idx + 1 }),
          onFocus: () => enterRowEdit(idx),
          onInput: () => {
            const val = String(inputEl.value || '').trim();
            if (!val) {
              patchClasses(rowRecords[idx]?.rowEl, { 'is-invalid': false });
              clearError();
              return;
            }
            const check = validateScanRootPattern(val);
            if (!check.ok) {
              patchClasses(rowRecords[idx]?.rowEl, { 'is-invalid': true });
              showError(formatScanRootValidationError(check.errorCode));
            } else {
              patchClasses(rowRecords[idx]?.rowEl, { 'is-invalid': false });
              clearError();
            }
          },
          onBlur: () => void handleEditRule(idx, inputEl, { fromEnter: false }),
          onKeydown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleEditRule(idx, inputEl, { fromEnter: true });
            } else if (e.key === 'Escape') {
              e.preventDefault();
              exitRowEdit(idx, true, { blur: true });
            } else if (e.altKey && e.key === 'ArrowUp' && idx > 0) {
              e.preventDefault();
              void handleMoveRule(idx, idx - 1);
            } else if (e.altKey && e.key === 'ArrowDown' && idx < draftRules.length - 1) {
              e.preventDefault();
              void handleMoveRule(idx, idx + 1);
            }
          },
        });
        inputEl.value = ruleText;

        const badgeEl = h('span', {
          className: 'scan-root-match-badge text-mono',
          hidden: true,
          text: '',
        });

        const delBtnEl = h(
          'button',
          {
            type: 'button',
            className: 'scan-root-del-btn',
            title: t('settings.oth.scanRootsDeleteAria'),
            'aria-label': t('settings.oth.scanRootsDeleteAria'),
            onPointerdown: (e) => {
              e?.preventDefault?.();
            },
            onClick: (e) => {
              e?.stopPropagation?.();
              void handleDeleteRule(idx);
            },
          },
          [createSvgIcon('close', { size: 11 })]
        );

        const rowEl = h(
          'div',
          {
            className: idx > 0 ? 'scan-root-item has-divider' : 'scan-root-item',
            'data-index': String(idx),
          },
          [handleEl, inputEl, badgeEl, delBtnEl]
        );

        rowRecords.push({ rowEl, handleEl, inputEl, badgeEl, delBtnEl });
        listEl.appendChild(rowEl);
      }

      syncMatchBadges();
    }

    function renderSummary() {
      patchAttr(expandBtn, 'aria-expanded', isExpanded ? 'true' : 'false');
      patchText(
        expandBtnTextEl,
        isExpanded
          ? t('settings.oth.scanRootsCollapseBtn')
          : t('settings.oth.scanRootsExpandBtn')
      );
      patchSvgIcon(expandChevronEl, isExpanded ? 'chevron-up' : 'chevron-down');
      patchText(descEl, buildSummaryText());
      patchAttr(addInputEl, 'placeholder', resolveAddPlaceholder());
      patchAttr(addBtnEl, 'disabled', draftRules.length >= MAX_EXTRA_SCAN_ROOTS);
    }

    function renderState() {
      if (disposed) return;
      renderSummary();
      const wasHidden = configBoxEl.hasAttribute('hidden');
      patchAttr(configBoxEl, 'hidden', !isExpanded);
      if (isExpanded) {
        renderRows();
      }
      if (wasHidden !== !isExpanded) {
        getProps?.()?.onLayoutChange?.();
      }
    }

    function update({ settings, extraScanRootsStatus, hostPlatform, endpoint } = {}) {
      let platformChanged = false;
      if (hostPlatform && hostPlatform !== latestHostPlatform) {
        latestHostPlatform = hostPlatform;
        platformChanged = true;
      }
      if (endpoint !== undefined) latestIsRemote = Boolean(endpoint?.isRemote);
      if (extraScanRootsStatus !== undefined) latestStatus = extraScanRootsStatus;
      if (settings && typeof settings === 'object' && !isDragging && editingIndex < 0) {
        const nextRules = normalizeExtraScanRoots(settings.extraScanRoots);
        const nextSig = JSON.stringify(nextRules);
        const curSig = JSON.stringify(draftRules);
        if (nextSig !== curSig) {
          draftRules = nextRules;
        }
      }
      if (platformChanged) {
        helpTip.refreshLabels();
      }
      renderState();
    }

    function refreshLabels() {
      patchText(labelEl, t('settings.oth.scanRootsLabel'));
      patchText(addBtnTextEl, t('settings.oth.scanRootsAddBtn'));
      helpTip.refreshLabels();
      patchAttr(addInputEl, 'aria-label', t('settings.oth.scanRootsAddAria'));
      for (let i = 0; i < rowRecords.length; i += 1) {
        const rec = rowRecords[i];
        const ruleText = draftRules[i] ?? '';
        patchAttr(rec.handleEl, 'title', t('settings.oth.scanRootsDragHint'));
        patchAttr(rec.handleEl, 'aria-label', t('settings.oth.scanRootsDragHint'));
        patchAttr(rec.inputEl, 'title', `${ruleText}\n${t('settings.oth.scanRootsEditHint')}`);
        patchAttr(rec.inputEl, 'aria-label', t('settings.oth.scanRootsItemAria', { index: i + 1 }));
        patchAttr(rec.delBtnEl, 'title', t('settings.oth.scanRootsDeleteAria'));
        patchAttr(rec.delBtnEl, 'aria-label', t('settings.oth.scanRootsDeleteAria'));
      }
      renderState();
    }

    onCleanup(() => {
      disposed = true;
      activeDragSession?.cancel?.(true);
      activeDragSession = null;
      dropSettler.clear();
    });

    return {
      el: rootEl,
      refs: {
        expandBtn,
        helpBtnEl: helpTip.btnEl,
        helpPopoverEl: helpTip.popoverEl,
        configBoxEl,
        listEl,
        addBarEl,
        addInputEl,
        addBtnEl,
        errorEl,
        update,
        refreshLabels,
      },
    };
  },
});
