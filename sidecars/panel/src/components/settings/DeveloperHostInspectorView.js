/**
 * @fileoverview Built-in Host & CloudCode Parameters Pane (`DeveloperHostInspectorView.js`).
 * Renders clean, native hairline-divided key-value panels for Core Limits, CloudCode Model Catalog,
 * Unreleased Gray-Rollout Mendel Flags (`disabled: true`), and Active Built-in Host Feature Flags.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { copyTextWithFeedback } from '../../core/fileExportClient.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { Panel } from '../ui/Panel.js';
import { createSearchInput } from '../ui/SearchInput.js';
import {
  extractCuratedHostHighlights,
  getHostFlagFriendlyLabel,
} from '../../features/settings/developerCatalog.js';
import {
  formatCompactTokenCap,
  parseEmbeddedFlagDescriptor,
  summarizeExperimentCompactValue,
} from '../../features/settings/developerRadarReport.js';

const DEV_FLAG_PAGE_STEP = 80;

function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function resolveFullFlagPresentation(flagKey, rawDigest, rawFullValue, fallbackPreview = '—') {
  const parsed = rawDigest ? parseEmbeddedFlagDescriptor(flagKey, rawDigest) : null;
  const hasExplicitFull = typeof rawFullValue === 'string';
  let fullText = hasExplicitFull ? rawFullValue : null;
  if (fullText === null && parsed && !parsed.hash && parsed.displayValue !== '—') {
    fullText = parsed.displayValue === '""' ? '' : parsed.displayValue;
  }

  if (fullText === null) {
    const pv = parsed ? parsed.displayValue : fallbackPreview;
    return {
      key: flagKey,
      previewText: pv,
      prettyValue: '',
      copyPayload: fallbackPreview !== '—' ? flagKey : '',
      canCopy: fallbackPreview !== '—',
      isExpandable: false,
      searchText: pv,
    };
  }

  if (fullText === '') {
    return {
      key: flagKey,
      previewText: fallbackPreview,
      prettyValue: '',
      copyPayload: fallbackPreview !== '—' ? flagKey : '',
      canCopy: fallbackPreview !== '—',
      isExpandable: false,
      searchText: '',
    };
  }

  const trimmed = fullText.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const jsonVal = JSON.parse(trimmed);
      if (jsonVal && typeof jsonVal === 'object') {
        const prettyJson = JSON.stringify(jsonVal, null, 2);
        return {
          key: flagKey,
          previewText: summarizeExperimentCompactValue('json', trimmed).preview,
          prettyValue: prettyJson,
          copyPayload: prettyJson,
          canCopy: true,
          isExpandable: true,
          searchText: fullText,
        };
      }
    } catch {
      // 非合法 JSON 时按普通字符串展示完整原文
    }
  }

  if (fullText.length > 64 || fullText.includes('\n')) {
    const oneLine = fullText.replace(/\s+/g, ' ').trim();
    return {
      key: flagKey,
      previewText: oneLine.length > 56 ? `${oneLine.slice(0, 56)}…` : oneLine,
      prettyValue: fullText,
      copyPayload: fullText,
      canCopy: true,
      isExpandable: true,
      searchText: fullText,
    };
  }

  return {
    key: flagKey,
    previewText: fullText,
    prettyValue: fullText,
    copyPayload: `${flagKey}: ${fullText}`,
    canCopy: true,
    isExpandable: false,
    searchText: fullText,
  };
}

export const DeveloperHostInspectorView = defineComponent({
  name: 'DeveloperHostInspectorView',
  setup({ getProps }) {
    let latestRadarData = null;
    let flagSearchQuery = '';
    let visibleFlagLimit = DEV_FLAG_PAGE_STEP;
    let hiddenSearchQuery = '';
    let visibleHiddenLimit = DEV_FLAG_PAGE_STEP;
    const expandedFlagKeys = new Set();
    const expandedHiddenKeys = new Set();
    const expandedPromptModels = new Set();

    // 0. CloudCode Proxy Live Traffic & Captured System Prompts
    const proxyTitleEl = h('span', { text: t('settings.dev.proxyTrafficTitle') });
    const clearTrafficBtnTextEl = h('span', { text: t('settings.dev.clearTrafficBtn') });
    const clearTrafficBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        onClick: () => {
          getProps().onClearTraffic?.();
        },
      },
      [clearTrafficBtnTextEl]
    );
    const proxyRowsEl = h('div', { className: 'dev-kv-list' });
    const proxyPanelEl = Panel({
      title: [createSvgIcon('pulse', { size: 13 }), proxyTitleEl],
      actions: clearTrafficBtn,
      content: [proxyRowsEl],
    }).el;

    // 1. Core Limits
    const coreTitleEl = h('span', { text: t('settings.dev.coreLimitsTitle') });
    const coreRowsEl = h('div', { className: 'dev-kv-list' });
    const corePanelEl = Panel({
      title: [createSvgIcon('sliders', { size: 13 }), coreTitleEl],
      content: [coreRowsEl],
    }).el;

    // 2. CloudCode Models
    const modelsTitleEl = h('span', { text: t('settings.dev.statModels') });
    const modelsCountEl = h('span', {
      className: 'text-muted settings-panel-status text-mono',
      text: '',
    });
    const modelsRowsEl = h('div', { className: 'dev-kv-list' });
    const modelsPanelEl = Panel({
      title: [createSvgIcon('layers', { size: 13 }), modelsTitleEl],
      actions: modelsCountEl,
      content: [modelsRowsEl],
    }).el;

    // 3. Unreleased Gray-Rollout Mendel Flags (`GetMendelFlags` with `disabled: true`)
    const hiddenTitleEl = h('span', { text: t('settings.dev.hiddenFlagsTitle') });
    const hiddenCountEl = h('span', {
      className: 'text-muted settings-panel-status text-mono',
      text: '',
    });
    const hiddenSearchInput = createSearchInput({
      placeholder: t('settings.dev.hiddenFlagSearchPlaceholder'),
      onInput: (val) => {
        hiddenSearchQuery = String(val || '').trim();
        visibleHiddenLimit = DEV_FLAG_PAGE_STEP;
        renderHiddenFlagsSection();
        getProps().onLayoutChange?.();
      },
    });
    const hiddenRowsEl = h('div', { className: 'dev-kv-list' });
    const hiddenPanelEl = Panel({
      title: [createSvgIcon('sparkles', { size: 13 }), hiddenTitleEl],
      actions: hiddenCountEl,
      content: [hiddenSearchInput.el, hiddenRowsEl],
    }).el;

    // 4. Built-in Flags
    const flagsTitleEl = h('span', { text: t('settings.dev.allFlagsTitle') });
    const flagsCountEl = h('span', {
      className: 'text-muted settings-panel-status text-mono',
      text: '',
    });
    const flagSearchInput = createSearchInput({
      placeholder: t('settings.dev.flagSearchPlaceholder'),
      onInput: (val) => {
        flagSearchQuery = String(val || '').trim();
        visibleFlagLimit = DEV_FLAG_PAGE_STEP;
        renderFlagsSection();
        getProps().onLayoutChange?.();
      },
    });
    const flagsRowsEl = h('div', { className: 'dev-kv-list' });
    const flagsPanelEl = Panel({
      title: [createSvgIcon('terminal', { size: 13 }), flagsTitleEl],
      actions: flagsCountEl,
      content: [flagSearchInput.el, flagsRowsEl],
    }).el;

    const rootEl = h('div', { className: 'settings-tab-stack' }, [
      proxyPanelEl,
      corePanelEl,
      modelsPanelEl,
      hiddenPanelEl,
      flagsPanelEl,
    ]);

    function renderFlagKeyCell(item) {
      if (item.friendly) {
        return h('div', { className: 'dev-exp-left' }, [
          h('span', { className: 'dev-exp-title', text: item.friendly }),
          h('span', { className: 'dev-exp-subkey text-mono', text: item.key }),
        ]);
      }
      return h('span', { className: 'dev-kv-key text-mono', text: item.key });
    }

    function renderFlagItemsIntoHost(
      hostEl,
      filtered,
      limit,
      expandedSet,
      onToggleExpand,
      onLoadMore
    ) {
      clearChildren(hostEl);
      if (filtered.length === 0) {
        hostEl.appendChild(
          h('p', { className: 'settings-hint-text', text: t('settings.dev.bundleMissing') })
        );
        return;
      }

      const slice = filtered.slice(0, limit);
      slice.forEach((item, idx) => {
        if (item.isExpandable) {
          const isExpanded = expandedSet.has(item.key);
          const expandBtn = h(
            'button',
            {
              type: 'button',
              className: 'btn-ghost-sm',
              onClick: (e) => {
                e.stopPropagation();
                onToggleExpand(item.key);
              },
            },
            [isExpanded ? t('settings.dev.collapseBtn') : t('settings.dev.expandBtn')]
          );
          const copyBtn = h(
            'button',
            {
              type: 'button',
              className: 'btn-ghost-sm',
              onClick: (e) => {
                e.stopPropagation();
                void copyTextWithFeedback(item.copyPayload);
              },
            },
            [t('settings.dev.copyBtn')]
          );
          const headerRow = h(
            'div',
            {
              className: 'dev-kv-row is-clickable',
              onClick: () => {
                onToggleExpand(item.key);
              },
            },
            [
              renderFlagKeyCell(item),
              h('div', { className: 'dev-exp-right' }, [
                h('span', {
                  className: 'dev-exp-preview text-mono',
                  text: item.previewText,
                }),
                expandBtn,
                copyBtn,
              ]),
            ]
          );
          const children = [headerRow];
          if (isExpanded) {
            children.push(
              h('pre', {
                className: 'dev-flag-pre text-mono',
                text: item.prettyValue,
              })
            );
          }
          const wrapEl = h('div', { className: 'dev-exp-item' }, children);
          patchClasses(wrapEl, { 'has-divider': idx > 0 });
          hostEl.appendChild(wrapEl);
          return;
        }

        const row = h(
          'div',
          {
            className: item.canCopy ? 'dev-kv-row is-clickable' : 'dev-kv-row',
            ...(item.canCopy
              ? {
                  onClick: () => {
                    void copyTextWithFeedback(item.copyPayload);
                  },
                }
              : {}),
          },
          [
            renderFlagKeyCell(item),
            h('span', {
              className: 'dev-kv-value text-mono text-muted',
              text: item.previewText,
            }),
          ]
        );
        patchClasses(row, { 'has-divider': idx > 0 });
        hostEl.appendChild(row);
      });

      const rem = filtered.length - slice.length;
      if (rem > 0) {
        hostEl.appendChild(
          h(
            'button',
            {
              type: 'button',
              className: 'btn-ghost-sm dev-more-btn',
              onClick: onLoadMore,
            },
            [t('settings.dev.showMoreFlags', { count: rem })]
          )
        );
      }
    }

    function formatCapturedPromptFullPayload(p) {
      const lines = [];
      lines.push(`# Model: ${p.model} (${p.endpoint})`);
      if (p.generationConfig && Object.keys(p.generationConfig).length > 0) {
        lines.push(`# GenerationConfig: ${JSON.stringify(p.generationConfig)}`);
      }
      if (Array.isArray(p.toolNames) && p.toolNames.length > 0) {
        lines.push(`# Tools (${p.toolNames.length}): ${p.toolNames.join(', ')}`);
      }
      lines.push('');
      lines.push(p.systemPromptText || '');
      return lines.join('\n');
    }

    function renderProxyTrafficSection() {
      patchText(proxyTitleEl, t('settings.dev.proxyTrafficTitle'));
      patchText(clearTrafficBtnTextEl, t('settings.dev.clearTrafficBtn'));
      clearChildren(proxyRowsEl);

      const traffic = latestRadarData?.proxyTraffic || null;
      const prompts = Array.isArray(traffic?.prompts) ? traffic.prompts : [];
      const endpoints = Array.isArray(traffic?.endpoints) ? traffic.endpoints : [];
      const cloudExps = Array.isArray(traffic?.cloudExperiments?.flags)
        ? traffic.cloudExperiments.flags
        : [];
      const blockedCount = Number(traffic?.blockedTelemetryCount || 0);
      const hasAnyTraffic =
        blockedCount > 0 || prompts.length > 0 || endpoints.length > 0 || cloudExps.length > 0;
      patchAttr(proxyPanelEl, 'hidden', !hasAnyTraffic);
      if (!hasAnyTraffic) return;

      let rowIdx = 0;
      if (blockedCount > 0) {
        const bRow = h('div', { className: 'dev-kv-row' }, [
          h('span', { className: 'dev-kv-label', text: t('settings.dev.blockedTelemetryRow') }),
          h('span', { className: 'dev-kv-value text-mono', text: String(blockedCount) }),
        ]);
        patchClasses(bRow, { 'has-divider': rowIdx > 0 });
        proxyRowsEl.appendChild(bRow);
        rowIdx += 1;
      }

      for (const p of prompts) {
        const isExpanded = expandedPromptModels.has(p.model);
        const fullDump = formatCapturedPromptFullPayload(p);
        const metaText = t('settings.dev.promptSummaryMeta', {
          chars: Number(p.systemPromptChars || 0),
          tools: Number(p.toolCount || 0),
        });
        const subKey = [p.endpoint, p.systemPromptHash ? `#${p.systemPromptHash.slice(0, 8)}` : '']
          .filter(Boolean)
          .join(' · ');

        const expBtn = h(
          'button',
          {
            type: 'button',
            className: 'btn-ghost-sm',
            onClick: (e) => {
              e.stopPropagation();
              if (expandedPromptModels.has(p.model)) expandedPromptModels.delete(p.model);
              else expandedPromptModels.add(p.model);
              renderProxyTrafficSection();
              getProps().onLayoutChange?.();
            },
          },
          [isExpanded ? t('settings.dev.collapseBtn') : t('settings.dev.expandBtn')]
        );
        const cpBtn = h(
          'button',
          {
            type: 'button',
            className: 'btn-ghost-sm',
            onClick: (e) => {
              e.stopPropagation();
              void copyTextWithFeedback(fullDump);
            },
          },
          [t('settings.dev.copyBtn')]
        );
        const headRow = h(
          'div',
          {
            className: 'dev-kv-row is-clickable',
            onClick: () => {
              if (expandedPromptModels.has(p.model)) expandedPromptModels.delete(p.model);
              else expandedPromptModels.add(p.model);
              renderProxyTrafficSection();
              getProps().onLayoutChange?.();
            },
          },
          [
            h('div', { className: 'dev-exp-left' }, [
              h('span', { className: 'dev-exp-title text-mono', text: p.model }),
              h('span', { className: 'dev-exp-subkey text-mono', text: subKey }),
            ]),
            h('div', { className: 'dev-exp-right' }, [
              h('span', { className: 'dev-exp-preview text-mono', text: metaText }),
              expBtn,
              cpBtn,
            ]),
          ]
        );
        const children = [headRow];
        if (isExpanded) {
          children.push(
            h('pre', {
              className: 'dev-flag-pre text-mono',
              text: fullDump,
            })
          );
        }
        const wrap = h('div', { className: 'dev-exp-item' }, children);
        patchClasses(wrap, { 'has-divider': rowIdx > 0 });
        proxyRowsEl.appendChild(wrap);
        rowIdx += 1;
      }

      for (const ep of endpoints.slice(0, 12)) {
        const rightParts = [String(ep.count)];
        if (ep.rewrittenCount > 0) rightParts.push(`rw:${ep.rewrittenCount}`);
        if (ep.blockedCount > 0) rightParts.push(`blk:${ep.blockedCount}`);
        const eRow = h('div', { className: 'dev-kv-row' }, [
          h('span', { className: 'dev-kv-key text-mono', text: `v1internal:${ep.name}` }),
          h('span', {
            className: 'dev-kv-value text-mono text-muted',
            text: rightParts.join(' · '),
          }),
        ]);
        patchClasses(eRow, { 'has-divider': rowIdx > 0 });
        proxyRowsEl.appendChild(eRow);
        rowIdx += 1;
      }
    }

    function renderCoreSection() {
      patchText(coreTitleEl, t('settings.dev.coreLimitsTitle'));
      clearChildren(coreRowsEl);
      const highlights = extractCuratedHostHighlights(latestRadarData?.snapshot);
      patchAttr(corePanelEl, 'hidden', highlights.length === 0);
      highlights.forEach((item, idx) => {
        const row = h('div', { className: 'dev-kv-row' }, [
          h('span', { className: 'dev-kv-label', text: item.label }),
          h('span', { className: 'dev-kv-value text-mono', text: item.formattedValue }),
        ]);
        patchClasses(row, { 'has-divider': idx > 0 });
        coreRowsEl.appendChild(row);
      });
    }

    function renderModelsSection() {
      patchText(modelsTitleEl, t('settings.dev.statModels'));
      const models = Array.isArray(latestRadarData?.explorer?.models)
        ? latestRadarData.explorer.models
        : [];
      patchText(modelsCountEl, models.length ? String(models.length) : '');
      clearChildren(modelsRowsEl);

      if (models.length === 0) {
        modelsRowsEl.appendChild(
          h('p', { className: 'settings-hint-text', text: t('settings.dev.emptyHistoryShort') })
        );
        return;
      }

      models.forEach((mod, idx) => {
        const capText = formatCompactTokenCap(mod.maxTokens);
        const outText = formatCompactTokenCap(mod.maxOutputTokens);
        const capSummary = capText ? (outText ? `${capText} / ${outText}` : capText) : '';
        const rightMeta = [capSummary, mod.modelEnum || mod.modelKey].filter(Boolean).join(' · ');

        const row = h('div', { className: 'dev-kv-row' }, [
          h('div', { className: 'dev-kv-left-inline' }, [
            h('span', { className: 'dev-kv-label', text: mod.label || mod.modelKey }),
            ...(mod.tagTitle
              ? [h('span', { className: 'dev-subtle-tag', text: mod.tagTitle })]
              : []),
          ]),
          h('span', { className: 'dev-kv-value text-mono text-muted', text: rightMeta }),
        ]);
        patchClasses(row, { 'has-divider': idx > 0 });
        modelsRowsEl.appendChild(row);
      });
    }

    function renderHiddenFlagsSection() {
      patchText(hiddenTitleEl, t('settings.dev.hiddenFlagsTitle'));
      hiddenSearchInput.syncLabels({ placeholder: t('settings.dev.hiddenFlagSearchPlaceholder') });
      const snap = latestRadarData?.snapshot || null;
      const hiddenKeys = Array.isArray(snap?.hiddenMendelKeys) ? snap.hiddenMendelKeys : [];
      patchAttr(hiddenPanelEl, 'hidden', hiddenKeys.length === 0);
      patchText(hiddenCountEl, hiddenKeys.length ? String(hiddenKeys.length) : '');
      if (hiddenKeys.length === 0) {
        clearChildren(hiddenRowsEl);
        return;
      }

      const mendelValues =
        snap?.mendelFlagValues && typeof snap.mendelFlagValues === 'object'
          ? snap.mendelFlagValues
          : null;
      const disabledText = t('settings.dev.mendelDisabledState');
      const qLower = hiddenSearchQuery.toLowerCase();
      const filtered = [];
      for (const k of hiddenKeys) {
        const rawFull =
          mendelValues && Object.prototype.hasOwnProperty.call(mendelValues, k)
            ? mendelValues[k]
            : undefined;
        const pres = resolveFullFlagPresentation(k, '', rawFull, disabledText);
        const friendly = getHostFlagFriendlyLabel(k);
        if (
          qLower &&
          !k.toLowerCase().includes(qLower) &&
          !pres.searchText.toLowerCase().includes(qLower) &&
          !(friendly && friendly.toLowerCase().includes(qLower))
        ) {
          continue;
        }
        filtered.push({ ...pres, friendly });
      }

      renderFlagItemsIntoHost(
        hiddenRowsEl,
        filtered,
        visibleHiddenLimit,
        expandedHiddenKeys,
        (flagKey) => {
          if (expandedHiddenKeys.has(flagKey)) expandedHiddenKeys.delete(flagKey);
          else expandedHiddenKeys.add(flagKey);
          renderHiddenFlagsSection();
          getProps().onLayoutChange?.();
        },
        () => {
          visibleHiddenLimit += DEV_FLAG_PAGE_STEP * 2;
          renderHiddenFlagsSection();
          getProps().onLayoutChange?.();
        }
      );
    }

    function renderFlagsSection() {
      patchText(flagsTitleEl, t('settings.dev.allFlagsTitle'));
      flagSearchInput.syncLabels({ placeholder: t('settings.dev.flagSearchPlaceholder') });
      const snap = latestRadarData?.snapshot || null;
      const rawMap =
        snap?.embeddedFlags && typeof snap.embeddedFlags === 'object' ? snap.embeddedFlags : null;
      const fullValuesMap =
        snap?.embeddedFlagValues && typeof snap.embeddedFlagValues === 'object'
          ? snap.embeddedFlagValues
          : null;
      const keys = rawMap
        ? Object.keys(rawMap).sort()
        : Array.isArray(snap?.embeddedFlagKeys)
          ? snap.embeddedFlagKeys
          : [];
      patchText(flagsCountEl, keys.length ? String(keys.length) : '');

      const qLower = flagSearchQuery.toLowerCase();
      const filtered = [];
      for (const k of keys) {
        const rawFull =
          fullValuesMap && Object.prototype.hasOwnProperty.call(fullValuesMap, k)
            ? fullValuesMap[k]
            : undefined;
        const pres = resolveFullFlagPresentation(k, rawMap ? rawMap[k] : '', rawFull);
        const friendly = getHostFlagFriendlyLabel(k);
        if (
          qLower &&
          !k.toLowerCase().includes(qLower) &&
          !pres.searchText.toLowerCase().includes(qLower) &&
          !(friendly && friendly.toLowerCase().includes(qLower))
        ) {
          continue;
        }
        filtered.push({ ...pres, friendly });
      }

      renderFlagItemsIntoHost(
        flagsRowsEl,
        filtered,
        visibleFlagLimit,
        expandedFlagKeys,
        (flagKey) => {
          if (expandedFlagKeys.has(flagKey)) expandedFlagKeys.delete(flagKey);
          else expandedFlagKeys.add(flagKey);
          renderFlagsSection();
          getProps().onLayoutChange?.();
        },
        () => {
          visibleFlagLimit += DEV_FLAG_PAGE_STEP * 2;
          renderFlagsSection();
          getProps().onLayoutChange?.();
        }
      );
    }

    function update(radarData) {
      latestRadarData = radarData || null;
      renderProxyTrafficSection();
      renderCoreSection();
      renderModelsSection();
      renderHiddenFlagsSection();
      renderFlagsSection();
    }

    return {
      el: rootEl,
      refs: { update, proxyPanelEl, hiddenPanelEl, flagsPanelEl },
    };
  },
});
