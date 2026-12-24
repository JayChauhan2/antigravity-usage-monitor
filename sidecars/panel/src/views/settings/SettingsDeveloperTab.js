/**
 * @fileoverview Control Center Tab: `SettingsDeveloperTab.js` ("开发者").
 * Uses the shared pinned 3rd-level navigation bar (`实验参数` / `版本变更` / `内置参数`)
 * and standard `Panel`, `SettingRow`, `ToggleSwitch`, and `CustomSelect` controls.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { exportTextFileWithFeedback } from '../../core/fileExportClient.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  isDeveloperExperimentFeatureActive,
  isRiskyFeaturesGateOpen,
} from '../../../shared/settings-normalization.mjs';
import { postDeveloperRadarAction, requestDeveloperRadarStatus } from '../../api/developerRadarApi.js';
import { SettingRow } from '../../components/settings/SettingRow.js';
import { DeveloperHostInspectorView } from '../../components/settings/DeveloperHostInspectorView.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { InlineFeedback } from '../../components/ui/InlineFeedback.js';
import { Panel } from '../../components/ui/Panel.js';
import { createSearchInput } from '../../components/ui/SearchInput.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { captureEndpointContext, fetchTelemetry } from '../../store/telemetryActions.js';
import { telemetryStore } from '../../store/telemetryState.js';
import {
  getCuratedExperimentMeta,
  getHostFlagFriendlyLabel,
} from '../../features/settings/developerCatalog.js';
import {
  buildDeveloperRadarJsonReport,
  buildDeveloperRadarMarkdownReport,
  formatBundleBytes,
  formatExperimentPrettyValue,
  formatRadarShortTime,
  formatRadarTimestamp,
  getRadarCategoryLabel,
  getRadarChangeTypeLabel,
  parseEmbeddedFlagDescriptor,
  summarizeExperimentCompactValue,
} from '../../features/settings/developerRadarReport.js';

const DEV_VALID_EXP_KEY_RE = /^[a-zA-Z0-9._:/-]{1,160}$/;

const DEV_THIRD_TABS = Object.freeze([
  { key: 'changes', icon: 'clock', labelKey: 'settings.dev.tabChanges' },
  { key: 'internals', icon: 'terminal', labelKey: 'settings.dev.tabInternals' },
  { key: 'experiments', icon: 'sliders', labelKey: 'settings.dev.tabExperiments' },
]);

const DEV_TYPE_OPTIONS = Object.freeze([
  { value: 'json', label: 'JSON' },
  { value: 'string', label: 'String' },
  { value: 'bool', label: 'Boolean' },
  { value: 'int', label: 'Int' },
  { value: 'double', label: 'Double' },
]);

function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function parseJsonSafe(rawText) {
  const s = String(rawText ?? '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

function formatCleanDiffSide(category, rawVal) {
  const s = String(rawVal ?? '');
  if (!s) return '—';
  if (category === 'flag') {
    return parseEmbeddedFlagDescriptor('', s).displayValue;
  }
  if (category === 'mendel') {
    if (s === 'off') return t('settings.dev.mendelDisabledState');
    if (s === 'on') return t('settings.dev.mendelEnabledState');
    if (s.startsWith('off:')) {
      return `${t('settings.dev.mendelDisabledState')} · ${s.slice(4, 68)}`;
    }
    if (s.startsWith('on:')) {
      return `${t('settings.dev.mendelEnabledState')} · ${s.slice(3, 68)}`;
    }
  }
  return s.length > 96 ? `${s.slice(0, 96)}…` : s;
}

export const SettingsDeveloperTab = defineComponent({
  name: 'SettingsDeveloperTab',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let radarData = null;
    let loading = false;
    let inFlightLoadPromise = null;
    let loadedOnce = false;
    let busyAction = false;

    let activeMode = 'changes'; // 'changes' | 'internals' | 'experiments'
    let latestSettings = telemetryStore.getState().telemetry?.settings || null;
    let draftExpRiskAccepted = Boolean(latestSettings?.developerExperimentRiskAccepted);
    let acceptingExpRisk = false;
    let selectedModelScope = '*';
    let searchQuery = '';

    let showCustomCreator = false;
    let customKeyDraft = '';
    let customTypeDraft = 'json';
    let customValueDraft = '';
    let customErrorText = '';

    let activeEditorId = ''; // `${modelKey}::${expKey}`
    let editorTypeDraft = 'json';
    let editorValueDraft = '';
    let editorErrorText = '';

    let clearAllConfirmArmed = false;
    let clearAllConfirmTimer = null;

    function syncRadarSummaryIntoTelemetryStore(payload) {
      if (!payload || typeof payload !== 'object') return;
      const cur = telemetryStore.getState().telemetry;
      if (!cur) return;
      telemetryStore.setState({
        telemetry: {
          ...cur,
          developerRadar: {
            ...(cur.developerRadar || {}),
            enabled: Boolean(payload.enabled),
            unreadCount: 0,
            lastCheckedAtMs: Number(payload.lastCheckedAtMs || 0),
            lastChangeAtMs: Number(payload.lastChangeAtMs || 0),
            reportCount: Array.isArray(payload.reports) ? payload.reports.length : 0,
            overrideCount: Number(payload.explorer?.overrideCount || 0),
          },
          ...(payload.explorer?.cloudCodeProxy
            ? { cloudCodeProxy: payload.explorer.cloudCodeProxy }
            : {}),
          ...(payload.developerExperimentOverrides && cur.settings
            ? {
                settings: {
                  ...cur.settings,
                  developerExperimentOverrides: payload.developerExperimentOverrides,
                },
              }
            : {}),
        },
      });
    }

    // =========================================================================
    // Pinned 3rd-Level Navigation Bar (matches `结构` & `会话` 1:1)
    // =========================================================================
    function isExpTabVisible() {
      return isRiskyFeaturesGateOpen(latestSettings);
    }

    function isExpControlsUnlocked() {
      return Boolean(
        isDeveloperExperimentFeatureActive({
          ...(latestSettings || {}),
          developerExperimentRiskAccepted: draftExpRiskAccepted,
        })
      );
    }

    function getVisibleThirdTabs() {
      return isExpTabVisible()
        ? DEV_THIRD_TABS
        : DEV_THIRD_TABS.filter((it) => it.key !== 'experiments');
    }

    const thirdNavBtnMap = new Map();
    const thirdNavBtns = DEV_THIRD_TABS.map((item) => {
      const labelEl = h('span', {
        className: 'structure-thirdnav-label',
        text: t(item.labelKey),
      });
      const btn = h(
        'button',
        {
          type: 'button',
          className: `structure-thirdnav-btn${item.key === activeMode ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': item.key === activeMode ? 'true' : 'false',
          'data-dev-tab': item.key,
          onClick: () => setActiveMode(item.key),
          onKeydown: (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const visibleTabs = getVisibleThirdTabs();
              const curIdx = Math.max(
                0,
                visibleTabs.findIndex((it) => it.key === item.key)
              );
              const delta = e.key === 'ArrowRight' ? 1 : -1;
              const nextIdx = (curIdx + delta + visibleTabs.length) % visibleTabs.length;
              const nextKey = visibleTabs[nextIdx].key;
              setActiveMode(nextKey);
              thirdNavBtnMap.get(nextKey)?.btn?.focus?.();
            }
          },
        },
        [createSvgIcon(item.icon, { size: 12 }), labelEl]
      );
      thirdNavBtnMap.set(item.key, { btn, labelEl, labelKey: item.labelKey });
      return btn;
    });

    const thirdNavGlider = h('span', { className: 'thirdnav-glider', 'aria-hidden': 'true' });
    const thirdNavBar = h(
      'div',
      {
        className: 'settings-thirdnav-bar dev-thirdnav-bar',
        role: 'tablist',
        'aria-label': t('settings.subTab.developer'),
      },
      [thirdNavGlider, ...thirdNavBtns]
    );

    function syncThirdNavLayout() {
      const expAllowed = isExpTabVisible();
      const expEntry = thirdNavBtnMap.get('experiments');
      if (expEntry) {
        patchAttr(expEntry.btn, 'hidden', !expAllowed);
      }
      const visibleTabs = getVisibleThirdTabs();
      if (!visibleTabs.some((it) => it.key === activeMode)) {
        activeMode = 'changes';
      }
      const activeIdx = Math.max(
        0,
        visibleTabs.findIndex((it) => it.key === activeMode)
      );
      patchStyleVar(thirdNavBar, '--thirdnav-count', visibleTabs.length);
      patchStyleVar(thirdNavBar, '--active-third-index', activeIdx);
      for (const [key, entry] of thirdNavBtnMap.entries()) {
        const active = key === activeMode && (key !== 'experiments' || expAllowed);
        patchClasses(entry.btn, { 'is-active': active });
        patchAttr(entry.btn, 'aria-selected', active ? 'true' : 'false');
      }
    }

    function setActiveMode(nextKey) {
      const visibleTabs = getVisibleThirdTabs();
      if (!visibleTabs.some((it) => it.key === nextKey)) return;
      activeMode = nextKey;
      syncThirdNavLayout();
      syncPaneVisibility();
      getProps().onModeChange?.(activeMode);
      getProps().onLayoutChange?.();
    }

    // =========================================================================
    // Pane 1: 实验参数 (Common Controls + All Experiment Keys)
    // =========================================================================
    const commonTitleEl = h('span', { text: t('settings.dev.commonPanelTitle') });
    const expStatusTextEl = h('span', {
      className: 'text-muted settings-panel-status',
      text: '',
    });
    const expFeedback = InlineFeedback({
      durationMs: 1800,
      onCleanup,
      onChange: (txt) => {
        if (txt) {
          patchText(expStatusTextEl, txt);
        } else {
          renderProxyStatusText();
        }
      },
    });

    function renderProxyStatusText() {
      const proxy =
        radarData?.explorer?.cloudCodeProxy || telemetryStore.getState().telemetry?.cloudCodeProxy;
      const isActive = Boolean(proxy?.active && proxy?.state === 'active');
      patchText(
        expStatusTextEl,
        isActive ? t('settings.dev.proxyShortActive') : t('settings.dev.proxyShortStandby')
      );
    }

    const scopeLabelEl = h('span', { className: 'form-label', text: t('settings.dev.scopeLabel') });
    const modelSelect = CustomSelect({
      ariaLabel: t('settings.dev.scopeLabel'),
      options: [],
      onUpdateModelValue: (val) => {
        selectedModelScope = String(val || '*');
        activeEditorId = '';
        editorErrorText = '';
        renderExperimentsPane();
        getProps().onLayoutChange?.();
      },
    });
    const scopeRowEl = SettingRow({
      label: scopeLabelEl,
      control: modelSelect.el,
      inline: true,
    }).el;

    function findTargetExpItem(expKey) {
      const models = Array.isArray(radarData?.explorer?.models) ? radarData.explorer.models : [];
      if (selectedModelScope && selectedModelScope !== '*') {
        const mod = models.find((m) => m.modelKey === selectedModelScope);
        const found = mod?.experiments?.find((e) => e.key === expKey);
        if (found) return found;
        const saved = radarData?.explorer?.savedOverrides?.[selectedModelScope]?.experiments?.[expKey];
        return saved ? { key: expKey, upstreamValue: '', overrideRule: saved } : null;
      }
      const globalRule = radarData?.explorer?.savedOverrides?.['*']?.experiments?.[expKey] || null;
      for (const m of models) {
        const found = m.experiments?.find((e) => e.key === expKey);
        if (found) {
          return { ...found, overrideRule: globalRule };
        }
      }
      return globalRule ? { key: expKey, upstreamValue: '', overrideRule: globalRule } : null;
    }

    // 1. Auto-Compaction Threshold Select
    const compactLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.dev.compactLimitLabel'),
    });
    const compactDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.dev.compactLimitDesc'),
    });
    const compactSelect = CustomSelect({
      ariaLabel: t('settings.dev.compactLimitLabel'),
      options: [],
      onUpdateModelValue: (val) => {
        const scope = selectedModelScope || '*';
        const targetItem = findTargetExpItem('CASCADE_USE_EXPERIMENT_CHECKPOINTER');
        const seedJson =
          parseJsonSafe(targetItem?.overrideRule?.value || targetItem?.upstreamValue) || {
            strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
            max_token_limit: '512000',
            token_threshold: '50000',
            max_overhead_ratio: '0.15',
            enabled: true,
            max_output_tokens: '32768',
          };
        if (val === 'default') {
          void runRadarMutation('remove_experiment', {
            modelKey: scope,
            expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
          });
          return;
        }
        const nextObj =
          val === 'off'
            ? { ...seedJson, enabled: false }
            : { ...seedJson, enabled: true, max_token_limit: String(val) };
        void runRadarMutation('set_experiment', {
          modelKey: scope,
          expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
          mode: 'override',
          valueType: 'json',
          value: JSON.stringify(nextObj),
        });
      },
    });
    const compactRowEl = h('div', { className: 'settings-action-block' }, [
      h('div', { className: 'settings-action-info' }, [compactLabelEl, compactDescEl]),
      compactSelect.el,
    ]);

    function createBoolActionRow({ labelKey, descKey, onToggle }) {
      const titleEl = h('span', { className: 'settings-action-title', text: t(labelKey) });
      const descEl = h('span', { className: 'settings-action-desc', text: t(descKey) });
      const toggle = ToggleSwitch({
        modelValue: 'off',
        ariaLabelKey: labelKey,
        preset: 'enable',
        onUpdateModelValue: (val) => {
          onToggle(val === 'on');
        },
      });
      const el = h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [titleEl, descEl]),
        toggle.el,
      ]);
      return {
        el,
        toggle,
        refreshText: () => {
          patchText(titleEl, t(labelKey));
          patchText(descEl, t(descKey));
        },
      };
    }

    const skipAssessorRow = createBoolActionRow({
      labelKey: 'settings.dev.skipAssessorLabel',
      descKey: 'settings.dev.skipAssessorDesc',
      onToggle: (on) => {
        void runRadarMutation('set_experiment', {
          modelKey: selectedModelScope || '*',
          expKey: 'disable-command-assessor',
          mode: 'override',
          valueType: 'bool',
          value: on ? 'true' : 'false',
        });
      },
    });

    const retryCapRow = createBoolActionRow({
      labelKey: 'settings.dev.retryCapLabel',
      descKey: 'settings.dev.retryCapDesc',
      onToggle: (on) => {
        void runRadarMutation('set_experiment', {
          modelKey: selectedModelScope || '*',
          expKey: 'retry_model_capacity_exhausted',
          mode: 'override',
          valueType: 'bool',
          value: on ? 'true' : 'false',
        });
      },
    });

    const ephemeralRow = createBoolActionRow({
      labelKey: 'settings.dev.ephemeralLabel',
      descKey: 'settings.dev.ephemeralDesc',
      onToggle: (on) => {
        const cur = findTargetExpItem('cascade-include-ephemeral-message');
        const base = parseJsonSafe(cur?.overrideRule?.value || cur?.upstreamValue) || {
          enabled: false,
          disabledHeuristics: ['planning_mode', 'bash_command_reminder', 'running_tasks_reminder'],
          staticMessages: [],
          useAllowlist: false,
          enabledHeuristics: [],
        };
        void runRadarMutation('set_experiment', {
          modelKey: selectedModelScope || '*',
          expKey: 'cascade-include-ephemeral-message',
          mode: 'override',
          valueType: 'json',
          value: JSON.stringify({ ...base, enabled: on }),
        });
      },
    });

    const unlockReadRow = createBoolActionRow({
      labelKey: 'settings.dev.unlockReadLabel',
      descKey: 'settings.dev.unlockReadDesc',
      onToggle: (on) => {
        const scope = selectedModelScope || '*';
        if (on) {
          void runRadarMutation('set_experiment', {
            modelKey: scope,
            expKey: 'template__system_prompts__guidelines',
            mode: 'override',
            valueType: 'string',
            value: '',
          });
        } else {
          void runRadarMutation('remove_experiment', {
            modelKey: scope,
            expKey: 'template__system_prompts__guidelines',
          });
        }
      },
    });

    const clearSuffixRow = createBoolActionRow({
      labelKey: 'settings.dev.clearSuffixLabel',
      descKey: 'settings.dev.clearSuffixDesc',
      onToggle: (on) => {
        const scope = selectedModelScope || '*';
        if (on) {
          void runRadarMutation('set_experiment', {
            modelKey: scope,
            expKey: 'task-details-suffix',
            mode: 'override',
            valueType: 'string',
            value: '',
          });
        } else {
          void runRadarMutation('remove_experiment', {
            modelKey: scope,
            expKey: 'task-details-suffix',
          });
        }
      },
    });

    const proxyObserveRow = createBoolActionRow({
      labelKey: 'settings.dev.proxyObserveLabel',
      descKey: 'settings.dev.proxyObserveDesc',
      onToggle: async (on) => {
        if (busyAction || disposed) return;
        expFeedback.show(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ developerProxyObserveEnabled: on });
          if (!disposed) {
            expFeedback.show(t('settings.saved'), 1500);
            void loadRadarData({ refresh: false, deep: false });
          }
        } catch {
          if (!disposed) expFeedback.show(t('settings.saveFailed'), 2500);
        }
      },
    });

    const proxyBlockTelRow = createBoolActionRow({
      labelKey: 'settings.dev.proxyBlockTelLabel',
      descKey: 'settings.dev.proxyBlockTelDesc',
      onToggle: async (on) => {
        if (busyAction || disposed) return;
        expFeedback.show(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ developerProxyBlockTelemetry: on });
          if (!disposed) {
            expFeedback.show(t('settings.saved'), 1500);
            void loadRadarData({ refresh: false, deep: false });
          }
        } catch {
          if (!disposed) expFeedback.show(t('settings.saveFailed'), 2500);
        }
      },
    });

    const expMonitorRow = createBoolActionRow({
      labelKey: 'settings.dev.expMonitorLabel',
      descKey: 'settings.dev.expMonitorDesc',
      onToggle: (on) => {
        void runRadarMutation('set_experiment', {
          modelKey: selectedModelScope || '*',
          expKey: 'allow-experimental-monitors',
          mode: 'override',
          valueType: 'bool',
          value: on ? 'true' : 'false',
        });
      },
    });

    const boolActionRows = [
      skipAssessorRow,
      retryCapRow,
      ephemeralRow,
      unlockReadRow,
      clearSuffixRow,
      proxyObserveRow,
      proxyBlockTelRow,
      expMonitorRow,
    ];
    let dynamicRawKeyControls = [];
    function disposeDynamicRawKeyControls() {
      for (const ctrl of dynamicRawKeyControls) {
        ctrl?.destroy?.();
      }
      dynamicRawKeyControls = [];
    }

    const commonPanelEl = Panel({
      title: [createSvgIcon('sliders', { size: 13 }), commonTitleEl],
      actions: expStatusTextEl,
      content: [
        scopeRowEl,
        proxyObserveRow.el,
        proxyBlockTelRow.el,
        compactRowEl,
        skipAssessorRow.el,
        retryCapRow.el,
        ephemeralRow.el,
        unlockReadRow.el,
        clearSuffixRow.el,
        expMonitorRow.el,
      ],
    }).el;

    // All Experiment Keys Card
    const rawTitleEl = h('span', { text: t('settings.dev.rawPanelTitle') });
    const addCustomBtnTextEl = h('span', { text: t('settings.dev.addBtnShort') });
    const addCustomBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        onClick: () => {
          showCustomCreator = !showCustomCreator;
          customErrorText = '';
          renderCustomCreator();
          getProps().onLayoutChange?.();
        },
      },
      [createSvgIcon('plus', { size: 11 }), addCustomBtnTextEl]
    );

    const clearAllBtnTextEl = h('span', { text: t('settings.dev.resetAllShort') });
    const clearAllBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        hidden: true,
        onClick: () => {
          if (busyAction) return;
          if (!clearAllConfirmArmed) {
            clearAllConfirmArmed = true;
            if (clearAllConfirmTimer) clearTimeout(clearAllConfirmTimer);
            clearAllConfirmTimer = setTimeout(() => {
              clearAllConfirmArmed = false;
              renderExperimentsPane();
            }, 3500);
            renderExperimentsPane();
            return;
          }
          if (clearAllConfirmTimer) clearTimeout(clearAllConfirmTimer);
          clearAllConfirmArmed = false;
          void runRadarMutation('clear_overrides');
        },
      },
      [clearAllBtnTextEl]
    );

    const customTypeSelect = CustomSelect({
      options: DEV_TYPE_OPTIONS,
      modelValue: customTypeDraft,
      onUpdateModelValue: (val) => {
        customTypeDraft = String(val || 'string');
        customErrorText = '';
        if (
          customTypeDraft === 'bool' &&
          customValueDraft !== 'true' &&
          customValueDraft !== 'false'
        ) {
          customValueDraft = 'true';
        }
        renderCustomCreator();
      },
    });

    const searchInput = createSearchInput({
      placeholder: t('settings.dev.searchPlaceholder'),
      onInput: (val) => {
        searchQuery = String(val || '').trim();
        renderRawKeysList();
        getProps().onLayoutChange?.();
      },
    });

    const customCreatorHostEl = h('div', { className: 'dev-editor-box', hidden: true });
    const ignoreRowsHostEl = h('div', { className: 'dev-kv-list', hidden: true });
    const experimentsListEl = h('div', { className: 'dev-kv-list' });

    const rawPanelEl = Panel({
      title: [createSvgIcon('table', { size: 13 }), rawTitleEl],
      actions: h('div', { className: 'dev-header-btns' }, [addCustomBtn, clearAllBtn]),
      content: [searchInput.el, customCreatorHostEl, ignoreRowsHostEl, experimentsListEl],
    }).el;

    const expControlsBodyEl = h('div', { className: 'ctx-controls-body is-locked' }, [
      commonPanelEl,
      rawPanelEl,
    ]);
    const expRiskTitleEl = h('strong', {
      className: 'ctx-risk-title',
      text: t('settings.oth.ctxRiskTitle'),
    });
    const expRiskBodyEl = h('p', {
      className: 'ctx-risk-desc',
      text: t('settings.dev.expRiskBody'),
    });
    const expRiskAcceptBtnTextEl = h('span', { text: t('settings.oth.ctxRiskAcceptBtn') });
    const expRiskAcceptBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary btn-danger-confirm ctx-risk-accept-btn',
        onClick: async () => {
          if (acceptingExpRisk || draftExpRiskAccepted || !isExpTabVisible()) return;
          acceptingExpRisk = true;
          draftExpRiskAccepted = true;
          latestSettings = { ...(latestSettings || {}), developerExperimentRiskAccepted: true };
          renderExpRiskStage();
          getProps().onLayoutChange?.();
          try {
            await saveSettingsPatch({ developerExperimentRiskAccepted: true });
          } catch (err) {
            console.error('Developer experiment risk acceptance save failed', err);
            if (!disposed) {
              draftExpRiskAccepted = false;
              latestSettings = {
                ...(latestSettings || {}),
                developerExperimentRiskAccepted: false,
              };
            }
          } finally {
            if (!disposed) {
              acceptingExpRisk = false;
              renderExpRiskStage();
              getProps().onLayoutChange?.();
            }
          }
        },
      },
      [createSvgIcon('warning', { size: 12 }), expRiskAcceptBtnTextEl]
    );
    const expRiskMaskEl = h(
      'div',
      {
        className: 'ctx-risk-mask',
        role: 'region',
        'aria-label': t('settings.oth.ctxRiskTitle'),
      },
      [
        h('div', { className: 'ctx-risk-head' }, [
          createSvgIcon('warning', { size: 14, className: 'ctx-risk-icon' }),
          expRiskTitleEl,
        ]),
        expRiskBodyEl,
        expRiskAcceptBtn,
      ]
    );
    const experimentsPaneEl = h('div', { className: 'ctx-risk-stage' }, [
      expControlsBodyEl,
      expRiskMaskEl,
    ]);

    function renderExpRiskStage() {
      const unlocked = isExpControlsUnlocked();
      if (!unlocked) {
        modelSelect.close?.();
        compactSelect.close?.();
        customTypeSelect.close?.();
      }
      patchClasses(expControlsBodyEl, { 'is-locked': !unlocked });
      patchAttr(expControlsBodyEl, 'inert', !unlocked);
      patchAttr(expControlsBodyEl, 'aria-hidden', unlocked ? null : 'true');
      patchAttr(expRiskMaskEl, 'hidden', unlocked);
      patchAttr(expRiskMaskEl, 'aria-label', t('settings.oth.ctxRiskTitle'));
      patchText(expRiskTitleEl, t('settings.oth.ctxRiskTitle'));
      patchText(expRiskBodyEl, t('settings.dev.expRiskBody'));
      patchText(expRiskAcceptBtnTextEl, t('settings.oth.ctxRiskAcceptBtn'));
      patchAttr(expRiskAcceptBtn, 'disabled', acceptingExpRisk);
    }

    // =========================================================================
    // Pane 2: 版本变更 (Current Version Snapshot + Clean Change Log)
    // =========================================================================
    const versionTitleEl = h('span', { text: t('settings.dev.versionPanelTitle') });
    const scanBtnTextEl = h('span', { text: t('settings.dev.scanNowBtn') });
    const scanBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        onClick: () => {
          void triggerScanNow();
        },
      },
      [createSvgIcon('refresh', { size: 12 }), scanBtnTextEl]
    );

    const exportBtnTextEl = h('span', { text: t('settings.dev.exportShort') });
    const exportBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        onClick: () => {
          if (!radarData) return;
          const stamp = new Date().toISOString().slice(0, 10);
          void exportTextFileWithFeedback(
            `antigravity-hot-update-report-${stamp}.md`,
            buildDeveloperRadarMarkdownReport(radarData),
            'text/markdown;charset=utf-8'
          );
        },
      },
      [createSvgIcon('download', { size: 12 }), exportBtnTextEl]
    );

    const resetBaseBtnTextEl = h('span', { text: t('settings.dev.resetBaselineBtn') });
    const resetBaseBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        onClick: () => {
          void runRadarMutation('reset_baseline', { deep: true });
        },
      },
      [resetBaseBtnTextEl]
    );

    const versionRowsEl = h('div', { className: 'dev-kv-list' });
    const versionPanelEl = Panel({
      title: [createSvgIcon('layers', { size: 13 }), versionTitleEl],
      actions: h('div', { className: 'dev-header-btns' }, [scanBtn, exportBtn, resetBaseBtn]),
      content: [versionRowsEl],
    }).el;

    const historyTitleEl = h('span', { text: t('settings.dev.historyPanelTitle') });
    const clearHistoryBtnTextEl = h('span', { text: t('settings.dev.clearReportsBtn') });
    const clearHistoryBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm',
        hidden: true,
        onClick: () => {
          void runRadarMutation('clear_reports');
        },
      },
      [clearHistoryBtnTextEl]
    );
    const historyListEl = h('div', { className: 'dev-kv-list' });
    const historyPanelEl = Panel({
      title: [createSvgIcon('clock', { size: 13 }), historyTitleEl],
      actions: clearHistoryBtn,
      content: [historyListEl],
    }).el;

    const changesPaneEl = h('div', { className: 'settings-tab-stack' }, [
      versionPanelEl,
      historyPanelEl,
    ]);

    // =========================================================================
    // Pane 3: 内置参数 (Core Limits + Models + Flags)
    // =========================================================================
    const inspectorView = DeveloperHostInspectorView({
      onClearTraffic: () => {
        void runRadarMutation('clear_proxy_traffic');
      },
      onLayoutChange: () => {
        getProps().onLayoutChange?.();
      },
    });

    const rootEl = h('div', { className: 'settings-tab-stack settings-developer-tab' }, [
      changesPaneEl,
      inspectorView.el,
      experimentsPaneEl,
    ]);

    function syncPaneVisibility() {
      const showExp = activeMode === 'experiments' && isExpTabVisible();
      patchAttr(changesPaneEl, 'hidden', activeMode !== 'changes');
      patchAttr(inspectorView.el, 'hidden', activeMode !== 'internals');
      patchAttr(experimentsPaneEl, 'hidden', !showExp);
    }

    // =========================================================================
    // Render: Pane 1 (实验参数)
    // =========================================================================
    function renderCustomCreator() {
      clearChildren(customCreatorHostEl);
      patchAttr(customCreatorHostEl, 'hidden', !showCustomCreator);
      if (!showCustomCreator) return;

      const targetScope = selectedModelScope || '*';
      const keyInputEl = h('input', {
        type: 'text',
        className: 'dev-input text-mono',
        placeholder: t('settings.dev.customKeyPlaceholder'),
        value: customKeyDraft,
        onInput: (e) => {
          customKeyDraft = String(e.target?.value || '');
          if (customErrorText) {
            customErrorText = '';
            renderCustomCreator();
          }
        },
      });

      customTypeSelect.setProps({
        options: DEV_TYPE_OPTIONS,
        modelValue: customTypeDraft,
      });

      const valInputEl = h('textarea', {
        className: 'dev-textarea text-mono',
        rows: customTypeDraft === 'json' ? 3 : 2,
        placeholder: t('settings.dev.customValuePlaceholder'),
        value: customValueDraft,
        onInput: (e) => {
          customValueDraft = String(e.target?.value ?? '');
        },
      });

      const saveBtn = h(
        'button',
        {
          type: 'button',
          className: 'btn-secondary',
          disabled: busyAction,
          onClick: () => {
            const cleanKey = customKeyDraft.trim();
            if (!DEV_VALID_EXP_KEY_RE.test(cleanKey)) {
              customErrorText = t('settings.dev.errInvalidKey');
              renderCustomCreator();
              return;
            }
            if (customTypeDraft === 'json') {
              try {
                JSON.parse(customValueDraft);
              } catch {
                customErrorText = t('settings.dev.errInvalidJson');
                renderCustomCreator();
                return;
              }
            }
            void runRadarMutation(
              'set_experiment',
              {
                modelKey: targetScope,
                expKey: cleanKey,
                mode: 'override',
                valueType: customTypeDraft,
                value:
                  customTypeDraft === 'bool'
                    ? customValueDraft.trim() === 'true'
                      ? 'true'
                      : 'false'
                    : customValueDraft,
              },
              () => {
                showCustomCreator = false;
                customKeyDraft = '';
                customValueDraft = '';
                customErrorText = '';
              }
            );
          },
        },
        [t('settings.dev.saveOverrideBtn')]
      );

      const cancelBtn = h(
        'button',
        {
          type: 'button',
          className: 'btn-ghost-sm',
          onClick: () => {
            showCustomCreator = false;
            customErrorText = '';
            renderCustomCreator();
            getProps().onLayoutChange?.();
          },
        },
        [t('settings.dev.cancelBtn')]
      );

      customCreatorHostEl.appendChild(
        h('div', { className: 'dev-editor-row' }, [keyInputEl, customTypeSelect.el])
      );
      customCreatorHostEl.appendChild(valInputEl);
      if (customErrorText) {
        customCreatorHostEl.appendChild(
          h('p', { className: 'dev-error-text', text: customErrorText })
        );
      }
      customCreatorHostEl.appendChild(
        h('div', { className: 'dev-editor-btns' }, [saveBtn, cancelBtn])
      );
    }

    function syncCommonQuickControls() {
      patchText(commonTitleEl, t('settings.dev.commonPanelTitle'));
      patchText(scopeLabelEl, t('settings.dev.scopeLabel'));
      patchText(compactLabelEl, t('settings.dev.compactLimitLabel'));
      patchText(compactDescEl, t('settings.dev.compactLimitDesc'));
      proxyObserveRow.refreshText();
      proxyBlockTelRow.refreshText();
      proxyObserveRow.toggle.setProps({
        modelValue: latestSettings?.developerProxyObserveEnabled === true ? 'on' : 'off',
        disabled: busyAction,
      });
      proxyBlockTelRow.toggle.setProps({
        modelValue: latestSettings?.developerProxyBlockTelemetry === true ? 'on' : 'off',
        disabled: busyAction,
      });
      skipAssessorRow.refreshText();
      retryCapRow.refreshText();
      ephemeralRow.refreshText();
      unlockReadRow.refreshText();
      clearSuffixRow.refreshText();
      expMonitorRow.refreshText();
      renderProxyStatusText();

      const ckItem = findTargetExpItem('CASCADE_USE_EXPERIMENT_CHECKPOINTER');
      const ckRule = ckItem?.overrideRule;
      const ckObj = parseJsonSafe(ckRule?.mode === 'override' ? ckRule.value : '');
      let ckModelValue = 'default';
      if (ckRule?.mode === 'override' && ckObj) {
        if (ckObj.enabled === false) ckModelValue = 'off';
        else if (ckObj.max_token_limit) ckModelValue = String(ckObj.max_token_limit);
      }
      const ckOptions = [
        { value: 'default', label: t('settings.dev.compactFollowDefault') },
        { value: '512000', label: '512K' },
        { value: '640000', label: '640K' },
        { value: '840000', label: '840K' },
        { value: '960000', label: '960K' },
        { value: 'off', label: t('settings.dev.optCompactOff') },
      ];
      if (ckModelValue !== 'default' && !ckOptions.some((o) => o.value === ckModelValue)) {
        ckOptions.splice(1, 0, {
          value: ckModelValue,
          label: `${Math.round(Number(ckModelValue) / 1000) || ckModelValue}K`,
        });
      }
      compactSelect.setProps({
        ariaLabel: t('settings.dev.compactLimitLabel'),
        options: ckOptions,
        modelValue: ckModelValue,
        disabled: busyAction,
      });

      const resolveBoolVal = (expKey, fallbackBool) => {
        const it = findTargetExpItem(expKey);
        const raw = it?.overrideRule?.mode === 'override' ? it.overrideRule.value : it?.upstreamValue;
        if (raw === 'true') return true;
        if (raw === 'false') return false;
        return fallbackBool;
      };

      skipAssessorRow.toggle.setProps({
        modelValue: resolveBoolVal('disable-command-assessor', true) ? 'on' : 'off',
        disabled: busyAction,
      });
      retryCapRow.toggle.setProps({
        modelValue: resolveBoolVal('retry_model_capacity_exhausted', true) ? 'on' : 'off',
        disabled: busyAction,
      });
      expMonitorRow.toggle.setProps({
        modelValue: resolveBoolVal('allow-experimental-monitors', false) ? 'on' : 'off',
        disabled: busyAction,
      });

      const ephItem = findTargetExpItem('cascade-include-ephemeral-message');
      const ephObj = parseJsonSafe(
        ephItem?.overrideRule?.mode === 'override'
          ? ephItem.overrideRule.value
          : ephItem?.upstreamValue
      );
      ephemeralRow.toggle.setProps({
        modelValue: ephObj?.enabled === true ? 'on' : 'off',
        disabled: busyAction,
      });

      const guideItem = findTargetExpItem('template__system_prompts__guidelines');
      const guideCleared =
        guideItem?.overrideRule?.mode === 'override' &&
        String(guideItem.overrideRule.value ?? '').trim() === '';
      unlockReadRow.toggle.setProps({
        modelValue: guideCleared ? 'on' : 'off',
        disabled: busyAction,
      });

      const suffixItem = findTargetExpItem('task-details-suffix');
      const suffixCleared =
        suffixItem?.overrideRule?.mode === 'override' &&
        String(suffixItem.overrideRule.value ?? '').trim() === '';
      clearSuffixRow.toggle.setProps({
        modelValue: suffixCleared ? 'on' : 'off',
        disabled: busyAction,
      });
    }

    function renderRawKeysList() {
      disposeDynamicRawKeyControls();
      const explorer = radarData?.explorer || null;
      const models = Array.isArray(explorer?.models) ? explorer.models : [];
      const qLower = searchQuery.toLowerCase();
      const targetModels =
        selectedModelScope && selectedModelScope !== '*'
          ? models.filter((m) => m.modelKey === selectedModelScope)
          : models;

      // ignoreExperiments rows
      clearChildren(ignoreRowsHostEl);
      const ignoreItems = [];
      if (selectedModelScope === '*') {
        const seen = new Map();
        const globalUnig = explorer?.savedOverrides?.['*']?.unignore || [];
        for (const mod of models) {
          for (const ig of mod.ignoreExperiments || []) {
            if (qLower && !ig.key.toLowerCase().includes(qLower)) continue;
            if (!seen.has(ig.key)) {
              seen.set(ig.key, globalUnig.includes(ig.key) || globalUnig.includes('*'));
            }
          }
        }
        for (const [flagKey, unig] of seen.entries()) {
          ignoreItems.push({ modelKey: '*', flagKey, unignored: unig });
        }
      } else if (targetModels[0]) {
        for (const ig of targetModels[0].ignoreExperiments || []) {
          if (qLower && !ig.key.toLowerCase().includes(qLower)) continue;
          ignoreItems.push({
            modelKey: targetModels[0].modelKey,
            flagKey: ig.key,
            unignored: ig.unignored,
          });
        }
      }

      patchAttr(ignoreRowsHostEl, 'hidden', ignoreItems.length === 0);
      ignoreItems.forEach((ig, idx) => {
        const sw = ToggleSwitch({
          modelValue: ig.unignored ? 'on' : 'off',
          preset: 'enable',
          disabled: busyAction,
          onUpdateModelValue: (val) => {
            void runRadarMutation('toggle_unignore', {
              modelKey: ig.modelKey,
              flagKey: ig.flagKey,
              unignore: val === 'on',
            });
          },
        });
        dynamicRawKeyControls.push(sw);
        const row = h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [
            h('span', { className: 'settings-action-title text-mono', text: ig.flagKey }),
            h('span', {
              className: 'settings-action-desc',
              text: t('settings.dev.ignoreSectionTitle'),
            }),
          ]),
          sw.el,
        ]);
        patchClasses(row, { 'has-divider': idx > 0 });
        ignoreRowsHostEl.appendChild(row);
      });

      // Experiment rows
      clearChildren(experimentsListEl);
      const items = [];
      if (selectedModelScope === '*') {
        const globalExps = explorer?.savedOverrides?.['*']?.experiments || {};
        const seenGlobal = new Map();
        for (const [expKey, rule] of Object.entries(globalExps)) {
          seenGlobal.set(expKey, {
            modelKey: '*',
            key: expKey,
            hasUpstream: false,
            upstreamType: rule.valueType || 'string',
            upstreamValue: '',
            overrideScope: '*',
            overrideRule: rule,
          });
        }
        for (const mod of models) {
          for (const exp of mod.experiments || []) {
            if (!seenGlobal.has(exp.key)) {
              seenGlobal.set(exp.key, {
                modelKey: '*',
                ...exp,
                overrideScope: globalExps[exp.key] ? '*' : '',
                overrideRule: globalExps[exp.key] || null,
              });
            }
          }
        }
        items.push(...seenGlobal.values());
      } else {
        for (const mod of targetModels) {
          for (const exp of mod.experiments || []) {
            items.push({ modelKey: mod.modelKey, ...exp });
          }
        }
      }

      const filtered = items.filter((item) => {
        if (!qLower) return true;
        const meta = getCuratedExperimentMeta(item.key);
        return (
          item.key.toLowerCase().includes(qLower) ||
          (meta && meta.title.toLowerCase().includes(qLower)) ||
          String(item.upstreamValue || '').toLowerCase().includes(qLower) ||
          String(item.overrideRule?.value || '').toLowerCase().includes(qLower)
        );
      });

      if (filtered.length === 0) {
        experimentsListEl.appendChild(
          h('p', { className: 'settings-hint-text', text: t('settings.dev.noExperiments') })
        );
        return;
      }

      filtered.forEach((item, idx) => {
        const rowId = `${item.modelKey}::${item.key}`;
        const isEditing = activeEditorId === rowId;
        const rule = item.overrideRule;
        const isOverridden = Boolean(rule && rule.mode === 'override');
        const isDeleted = Boolean(rule && rule.mode === 'delete');
        const effectiveType = (isOverridden ? rule.valueType : item.upstreamType) || 'string';
        const effectiveRaw = isOverridden ? rule.value : item.upstreamValue;
        const compactInfo = summarizeExperimentCompactValue(effectiveType, effectiveRaw);
        const meta = getCuratedExperimentMeta(item.key);

        const rightBtns = [];
        if (rule && (!item.overrideScope || item.overrideScope === item.modelKey)) {
          rightBtns.push(
            h(
              'button',
              {
                type: 'button',
                className: 'btn-ghost-sm',
                disabled: busyAction,
                onClick: () => {
                  void runRadarMutation('remove_experiment', {
                    modelKey: item.modelKey,
                    expKey: item.key,
                  });
                },
              },
              [t('settings.dev.restoreBtn')]
            )
          );
        }

        rightBtns.push(
          h(
            'button',
            {
              type: 'button',
              className: 'btn-ghost-sm',
              disabled: busyAction,
              onClick: () => {
                if (isEditing) {
                  activeEditorId = '';
                  editorErrorText = '';
                } else {
                  activeEditorId = rowId;
                  editorTypeDraft = effectiveType;
                  editorValueDraft = formatExperimentPrettyValue(editorTypeDraft, effectiveRaw);
                  editorErrorText = '';
                }
                renderRawKeysList();
                getProps().onLayoutChange?.();
              },
            },
            [isEditing ? t('settings.dev.cancelBtn') : t('settings.dev.editShort')]
          )
        );

        const rowChildren = [
          h('div', { className: 'dev-kv-row' }, [
            h('div', { className: 'dev-exp-left' }, [
              h('span', {
                className: 'dev-exp-title',
                text: meta ? meta.title : item.key,
              }),
              ...(meta
                ? [h('span', { className: 'dev-exp-subkey text-mono', text: item.key })]
                : []),
            ]),
            h('div', { className: 'dev-exp-right' }, [
              h('span', {
                className: `dev-exp-preview text-mono${isOverridden ? ' is-modified' : ''}`,
                text: isDeleted ? t('settings.dev.badgeDeleted') : compactInfo.preview,
              }),
              ...rightBtns,
            ]),
          ]),
        ];

        if (isEditing) {
          const rowTypeSelect = CustomSelect({
            options: DEV_TYPE_OPTIONS,
            modelValue: editorTypeDraft,
            onUpdateModelValue: (val) => {
              editorTypeDraft = String(val || 'string');
              editorErrorText = '';
              renderRawKeysList();
            },
          });
          dynamicRawKeyControls.push(rowTypeSelect);
          const editorArea = h('textarea', {
            className: 'dev-textarea text-mono',
            rows: editorTypeDraft === 'json' ? 5 : 2,
            value: editorValueDraft,
            onInput: (e) => {
              editorValueDraft = String(e.target?.value ?? '');
            },
          });
          const saveEditBtn = h(
            'button',
            {
              type: 'button',
              className: 'btn-secondary',
              disabled: busyAction,
              onClick: () => {
                if (editorTypeDraft === 'json') {
                  try {
                    JSON.parse(editorValueDraft);
                  } catch {
                    editorErrorText = t('settings.dev.errInvalidJson');
                    renderRawKeysList();
                    return;
                  }
                }
                void runRadarMutation(
                  'set_experiment',
                  {
                    modelKey: item.modelKey,
                    expKey: item.key,
                    mode: 'override',
                    valueType: editorTypeDraft,
                    value:
                      editorTypeDraft === 'bool'
                        ? editorValueDraft.trim() === 'true'
                          ? 'true'
                          : 'false'
                        : editorValueDraft,
                  },
                  () => {
                    activeEditorId = '';
                    editorErrorText = '';
                  }
                );
              },
            },
            [t('settings.dev.saveOverrideBtn')]
          );
          const editorBtns = [saveEditBtn];
          if (!isDeleted && item.hasUpstream) {
            editorBtns.push(
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn-ghost-sm',
                  disabled: busyAction,
                  onClick: () => {
                    void runRadarMutation(
                      'set_experiment',
                      { modelKey: item.modelKey, expKey: item.key, mode: 'delete' },
                      () => {
                        activeEditorId = '';
                      }
                    );
                  },
                },
                [t('settings.dev.deleteKeyBtn')]
              )
            );
          }
          rowChildren.push(
            h('div', { className: 'dev-editor-box' }, [
              h('div', { className: 'dev-editor-row' }, [rowTypeSelect.el]),
              editorArea,
              ...(editorErrorText
                ? [h('p', { className: 'dev-error-text', text: editorErrorText })]
                : []),
              h('div', { className: 'dev-editor-btns' }, editorBtns),
            ])
          );
        }

        const wrapEl = h('div', { className: 'dev-exp-item' }, rowChildren);
        patchClasses(wrapEl, { 'has-divider': idx > 0 });
        experimentsListEl.appendChild(wrapEl);
      });
    }

    function renderExperimentsPane() {
      patchText(rawTitleEl, t('settings.dev.rawPanelTitle'));
      patchText(addCustomBtnTextEl, t('settings.dev.addBtnShort'));
      searchInput.syncLabels({ placeholder: t('settings.dev.searchPlaceholder') });

      const explorer = radarData?.explorer || null;
      const models = Array.isArray(explorer?.models) ? explorer.models : [];
      if (
        selectedModelScope !== '*' &&
        models.length > 0 &&
        !models.some((m) => m.modelKey === selectedModelScope)
      ) {
        selectedModelScope = '*';
      }

      const selectOptions = [
        {
          value: '*',
          label:
            Number(explorer?.globalRuleCount || 0) > 0
              ? `${t('settings.dev.scopeAllShort')} (${explorer.globalRuleCount})`
              : t('settings.dev.scopeAllShort'),
        },
        ...models.map((m) => ({
          value: m.modelKey,
          label: m.overrideCount > 0 ? `${m.label} (${m.overrideCount})` : m.label,
        })),
      ];
      modelSelect.setProps({
        ariaLabel: t('settings.dev.scopeLabel'),
        options: selectOptions,
        modelValue: selectedModelScope || '*',
      });

      const totalOverrides = Number(explorer?.overrideCount || 0);
      patchAttr(clearAllBtn, 'hidden', totalOverrides <= 0);
      patchText(
        clearAllBtnTextEl,
        clearAllConfirmArmed
          ? t('settings.dev.clearAllConfirmBtn')
          : t('settings.dev.resetAllShort')
      );

      syncCommonQuickControls();
      renderCustomCreator();
      renderRawKeysList();
    }

    // =========================================================================
    // Render: Pane 2 (版本变更)
    // =========================================================================
    function renderChangesPane() {
      patchText(versionTitleEl, t('settings.dev.versionPanelTitle'));
      patchText(scanBtnTextEl, loading ? t('settings.dev.scanning') : t('settings.dev.scanNowBtn'));
      patchText(exportBtnTextEl, t('settings.dev.exportShort'));
      patchText(resetBaseBtnTextEl, t('settings.dev.resetBaselineBtn'));
      patchAttr(scanBtn, 'disabled', loading || busyAction);
      patchAttr(exportBtn, 'disabled', !radarData);
      patchAttr(resetBaseBtn, 'disabled', loading || busyAction);

      const snap = radarData?.snapshot || null;
      const explorer = radarData?.explorer || null;
      const desktopLs = snap?.bundles?.['desktop:language_server'];
      const lsMain = snap?.bundles?.['ls:main.js'];
      const ideMain = snap?.bundles?.['ide:jetskiAgent/main.js'];

      const desktopParts = [];
      if (desktopLs?.mtimeMs) desktopParts.push(formatRadarShortTime(desktopLs.mtimeMs));
      if (lsMain?.uncompSize) desktopParts.push(formatBundleBytes(lsMain.uncompSize));
      if (lsMain?.crc32) desktopParts.push(String(lsMain.crc32).slice(0, 8));

      const ideParts = [];
      if (ideMain?.mtimeMs) ideParts.push(formatRadarShortTime(ideMain.mtimeMs));
      if (ideMain?.size) ideParts.push(formatBundleBytes(ideMain.size));
      if (ideMain?.sha256) ideParts.push(String(ideMain.sha256).slice(0, 8));

      const badgedModels = (Array.isArray(explorer?.models) ? explorer.models : [])
        .filter((m) => Boolean(m.tagTitle))
        .map((m) => m.label || m.modelKey);

      const totalFlagCount =
        Number(snap?.mendelStats?.enabled || 0) > Number(snap?.embeddedFlagCount || 0)
          ? Number(snap.mendelStats.enabled)
          : Number(snap?.embeddedFlagCount || 0);
      const hiddenFlagCount = Number(snap?.mendelStats?.hidden || 0);

      const silent = snap?.silentDrops || null;
      const pendingUpd = silent?.pendingUpdate || null;
      const pendingParts = [];
      if (pendingUpd?.fileName) {
        pendingParts.push(pendingUpd.fileName);
        if (pendingUpd.size) pendingParts.push(formatBundleBytes(pendingUpd.size));
        if (pendingUpd.mtimeMs) pendingParts.push(formatRadarShortTime(pendingUpd.mtimeMs));
      }

      const builtinParts = [];
      if (silent?.builtin && (silent.builtin.itemCount > 0 || silent.builtin.fileCount > 0)) {
        builtinParts.push(
          t('settings.dev.builtinSummaryShort', {
            items: silent.builtin.itemCount || 0,
            files: silent.builtin.fileCount || 0,
          })
        );
        if (silent.builtin.builtinHash) {
          builtinParts.push(String(silent.builtin.builtinHash).slice(0, 8));
        }
      }

      const rowsData = [
        {
          label: t('settings.dev.rowDesktopKernel'),
          value: desktopParts.length ? desktopParts.join(' · ') : t('settings.dev.bundleMissing'),
        },
        ...(ideParts.length
          ? [{ label: t('settings.dev.rowIdeExt'), value: ideParts.join(' · ') }]
          : []),
        {
          label: t('settings.dev.rowCloudCatalog'),
          value:
            hiddenFlagCount > 0
              ? t('settings.dev.catalogSummaryWithHidden', {
                  models: explorer?.models?.length || snap?.modelStats?.total || 0,
                  exps: explorer?.totals?.experimentCount || 0,
                  flags: totalFlagCount,
                  hidden: hiddenFlagCount,
                })
              : t('settings.dev.catalogSummaryShort', {
                  models: explorer?.models?.length || snap?.modelStats?.total || 0,
                  exps: explorer?.totals?.experimentCount || 0,
                  flags: totalFlagCount,
                }),
        },
        ...(badgedModels.length
          ? [{ label: t('settings.dev.rowNewModels'), value: badgedModels.join(' · ') }]
          : []),
        {
          label: t('settings.dev.rowPendingUpdate'),
          value: pendingParts.length ? pendingParts.join(' · ') : t('settings.dev.noPendingUpdate'),
        },
        ...(builtinParts.length
          ? [{ label: t('settings.dev.rowBuiltinDrops'), value: builtinParts.join(' · ') }]
          : []),
        ...(silent?.marketplace && silent.marketplace.totalCount > 0
          ? [
              {
                label: t('settings.dev.rowMarketplaceCache'),
                value: t('settings.dev.marketplaceSummaryShort', {
                  official: silent.marketplace.officialCount || 0,
                  partners: silent.marketplace.partnersCount || 0,
                }),
              },
            ]
          : []),
        {
          label: t('settings.dev.rowLastCheck'),
          value:
            Number(radarData?.lastCheckedAtMs || 0) > 0
              ? formatRadarTimestamp(radarData.lastCheckedAtMs)
              : t('settings.dev.neverChecked'),
        },
      ];

      clearChildren(versionRowsEl);
      rowsData.forEach((r, idx) => {
        const row = h('div', { className: 'dev-kv-row' }, [
          h('span', { className: 'dev-kv-label', text: r.label }),
          h('span', { className: 'dev-kv-value text-mono text-muted', text: r.value }),
        ]);
        patchClasses(row, { 'has-divider': idx > 0 });
        versionRowsEl.appendChild(row);
      });

      // Change history list
      patchText(historyTitleEl, t('settings.dev.historyPanelTitle'));
      patchText(clearHistoryBtnTextEl, t('settings.dev.clearReportsBtn'));
      const reports = Array.isArray(radarData?.reports) ? radarData.reports : [];
      patchAttr(clearHistoryBtn, 'hidden', reports.length === 0);
      clearChildren(historyListEl);

      if (reports.length === 0) {
        historyListEl.appendChild(
          h('p', { className: 'settings-hint-text', text: t('settings.dev.emptyHistoryShort') })
        );
        return;
      }

      reports.forEach((rep, idx) => {
        const changeLines = (Array.isArray(rep.changes) ? rep.changes : []).map((ch) => {
          const catLabel = getRadarCategoryLabel(ch.category);
          const typeLabel = getRadarChangeTypeLabel(ch.changeType);
          const cMeta = getCuratedExperimentMeta(ch.key);
          const fLabel =
            ch.category === 'flag' || ch.category === 'mendel'
              ? getHostFlagFriendlyLabel(ch.target || ch.key)
              : '';
          const friendly = cMeta?.title || fLabel || ch.label || ch.target;
          const diffStr =
            ch.changeType === 'added'
              ? `+ ${formatCleanDiffSide(ch.category, ch.after)}`
              : ch.changeType === 'removed'
                ? `- ${formatCleanDiffSide(ch.category, ch.before)}`
                : `${formatCleanDiffSide(ch.category, ch.before)} → ${formatCleanDiffSide(ch.category, ch.after)}`;

          return h('div', { className: 'dev-history-item-line' }, [
            h('div', { className: 'dev-history-item-head' }, [
              h('span', {
                className: 'dev-history-cat text-muted',
                text: `[${catLabel}·${typeLabel}]`,
              }),
              h('span', { className: 'dev-history-target', text: friendly }),
              h('span', { className: 'dev-history-key text-mono text-muted', text: ch.key }),
            ]),
            h('div', { className: 'dev-history-diff text-mono text-muted', text: diffStr }),
          ]);
        });

        const block = h('div', { className: 'dev-history-batch' }, [
          h('div', { className: 'dev-kv-row' }, [
            h('span', {
              className: 'dev-kv-label text-mono',
              text: formatRadarTimestamp(rep.detectedAtMs),
            }),
            h('span', {
              className: 'text-muted text-mono',
              text: `${rep.totalCount}`,
            }),
          ]),
          ...changeLines,
        ]);
        patchClasses(block, { 'has-divider': idx > 0 });
        historyListEl.appendChild(block);
      });
    }

    function renderAll() {
      for (const entry of thirdNavBtnMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }
      patchAttr(thirdNavBar, 'aria-label', t('settings.subTab.developer'));
      syncThirdNavLayout();
      syncPaneVisibility();
      renderExpRiskStage();
      renderExperimentsPane();
      renderChangesPane();
      inspectorView.refs.update(radarData);
      getProps().onLayoutChange?.();
    }

    function renderSettings(nextSettings) {
      if (!nextSettings || typeof nextSettings !== 'object') return;
      latestSettings = nextSettings;
      if (!acceptingExpRisk) {
        draftExpRiskAccepted = Boolean(
          isRiskyFeaturesGateOpen(nextSettings) &&
            nextSettings.developerExperimentRiskAccepted === true
        );
      }
      syncThirdNavLayout();
      syncPaneVisibility();
      renderExpRiskStage();
      syncCommonQuickControls();
      renderProxyStatusText();
    }

    function loadRadarData({ refresh = false, deep = false } = {}) {
      if (disposed) return Promise.resolve();
      if (inFlightLoadPromise && !refresh) {
        return inFlightLoadPromise;
      }
      const run = (async () => {
        if (inFlightLoadPromise && refresh) {
          await inFlightLoadPromise.catch(() => {});
          if (disposed) return;
        }
        const context = captureEndpointContext(() => !disposed);
        loading = true;
        renderChangesPane();
        try {
          const res = await requestDeveloperRadarStatus({ refresh, deep }, context);
          if (!context.isValid()) return;
          radarData = res;
          loadedOnce = true;
          syncRadarSummaryIntoTelemetryStore(res);
          if (Number(res?.unreadCount || 0) > 0) {
            void postDeveloperRadarAction('mark_read', {}, context).catch(() => {});
          }
        } catch (err) {
          if (err?.name !== 'AbortError') {
            console.error('Failed loading developer radar status', err);
          }
        } finally {
          if (!disposed) {
            loading = false;
            renderAll();
          }
        }
      })();
      const tracked = run.finally(() => {
        if (inFlightLoadPromise === tracked) {
          inFlightLoadPromise = null;
        }
      });
      inFlightLoadPromise = tracked;
      return tracked;
    }

    async function triggerScanNow() {
      if (loading || busyAction || disposed) return;
      const context = captureEndpointContext(() => !disposed);
      loading = true;
      renderChangesPane();
      try {
        const res = await postDeveloperRadarAction('scan', { deep: true }, context);
        if (!context.isValid()) return;
        radarData = res;
        loadedOnce = true;
        syncRadarSummaryIntoTelemetryStore(res);
      } catch (err) {
        if (err?.name !== 'AbortError') {
          console.error('Developer scan failed', err);
        }
      } finally {
        if (!disposed) {
          loading = false;
          renderAll();
        }
      }
    }

    async function runRadarMutation(action, payload = {}, onSuccess = null) {
      if (busyAction || disposed) return;
      const context = captureEndpointContext(() => !disposed);
      busyAction = true;
      expFeedback.show(t('settings.saving'), 0);
      renderAll();
      try {
        const res = await postDeveloperRadarAction(action, payload, context);
        if (!context.isValid()) return;
        radarData = res;
        syncRadarSummaryIntoTelemetryStore(res);
        expFeedback.show(t('settings.saved'), 1500);
        onSuccess?.(res);
        void fetchTelemetry({ force: true }).catch(() => {});
      } catch (err) {
        if (err?.name !== 'AbortError') {
          expFeedback.show(t('settings.saveFailed'), 2500);
        }
      } finally {
        if (!disposed) {
          busyAction = false;
          renderAll();
        }
      }
    }

    function ensureLoaded() {
      if (!loadedOnce) {
        return loadRadarData({ refresh: false, deep: false });
      }
      renderProxyStatusText();
      return Promise.resolve();
    }

    function markStale() {
      loadedOnce = false;
    }

    function refreshLabels() {
      renderAll();
    }

    renderAll();

    onCleanup(() => {
      disposed = true;
      if (clearAllConfirmTimer) clearTimeout(clearAllConfirmTimer);
      disposeDynamicRawKeyControls();
      for (const row of boolActionRows) {
        row?.toggle?.destroy?.();
      }
      inspectorView.destroy();
      modelSelect.destroy();
      compactSelect.destroy();
      customTypeSelect.destroy();
    });

    return {
      el: rootEl,
      refs: {
        thirdNavBar,
        getActiveMode: () => activeMode,
        getVisibleThirdTabs,
        setActiveMode,
        scanBtn,
        exportBtn,
        resetBaseBtn,
        clearHistoryBtn,
        modelSelect,
        compactSelect,
        searchInput,
        addCustomBtn,
        clearAllBtn,
        expRiskMaskEl,
        expRiskAcceptBtn,
        expControlsBodyEl,
        renderSettings,
        ensureLoaded,
        loadRadarData,
        triggerScanNow,
        markStale,
        refreshLabels,
      },
    };
  },
});
