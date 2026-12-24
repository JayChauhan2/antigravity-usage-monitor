/**
 * @fileoverview View 4: Control Center ("常规" / "结构" / "会话" / "账号" / "其他").
 * Orchestrates the five modular Control Center tabs
 * with top sub-navigation and a shared `CustomScrollbar` viewport.
 */

import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { i18nStore, t } from '../i18n/index.js';
import { isRiskyAccountEntryOpen } from '../../shared/settings-normalization.mjs';
import { telemetryStore } from '../store/telemetryState.js';
import {
  consumeSettingsFocusTarget,
  getVisibleMonitorView,
  lockDeepDeveloperMode,
  uiStore,
} from '../store/uiStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';
import { SettingsAccountTab } from './settings/SettingsAccountTab.js';
import { SettingsDeveloperTab } from './settings/SettingsDeveloperTab.js';
import { SettingsGeneralTab } from './settings/SettingsGeneralTab.js';
import { SettingsOtherTab } from './settings/SettingsOtherTab.js';
import { SettingsSessionsTab } from './settings/SettingsSessionsTab.js';
import { SettingsStructureTab } from './settings/SettingsStructureTab.js';

export const SHOW_ACCOUNT_TAB = true;

function isAccountTabVisible(settings) {
  return Boolean(SHOW_ACCOUNT_TAB && isRiskyAccountEntryOpen(settings));
}

function buildPromptCacheAutoCompactSig(pc) {
  if (!pc || typeof pc !== 'object') return '';
  const ac = pc.autoCompact || null;
  const lr = ac?.lastResult || null;
  return [
    pc.cascadeId || '',
    Number(pc.lastTouchMs || 0),
    pc.isMainRunning ? 1 : 0,
    pc.hasRunningSubagents ? 1 : 0,
    pc.waitingApproval ? 1 : 0,
    pc.lastStepIsCompaction ? 1 : 0,
    Math.round(Number(pc.contextPct || 0)),
    pc.modelGroupId || '',
    ac?.active ? 1 : 0,
    ac?.state || '',
    ac?.skipped ? 1 : 0,
    ac?.supportedEndpoint === false ? 0 : 1,
    lr?.status || '',
    lr?.reason || '',
    lr?.cycleKey || '',
  ].join('|');
}

function isDeveloperTabVisible(settings, uiState = uiStore.getState()) {
  return Boolean(
    settings &&
      settings.developerModeEnabled === true &&
      uiState?.deepDeveloperUnlocked === true
  );
}

const SIDE_RAIL_PRIMARY_DEFS = Object.freeze([
  { key: 'general', icon: 'palette', labelKey: 'settings.subTab.general' },
  { key: 'structure', icon: 'layers', labelKey: 'settings.subTab.structure' },
  { key: 'sessions', icon: 'database', labelKey: 'settings.subTab.sessions' },
  { key: 'account', icon: 'shield', labelKey: 'settings.subTab.account' },
  { key: 'developer', icon: 'terminal', labelKey: 'settings.subTab.developer' },
  { key: 'other', icon: 'sliders', labelKey: 'settings.subTab.other' },
]);

const SIDE_RAIL_SUB_DEFS = Object.freeze({
  structure: Object.freeze([
    { key: 'mount', icon: 'dock', labelKey: 'settings.str.tabMount' },
    { key: 'hover', icon: 'layers', labelKey: 'settings.str.tabHover' },
    { key: 'overview', icon: 'pulse', labelKey: 'settings.str.tabOverview' },
    { key: 'consumption', icon: 'chart-bar', labelKey: 'settings.str.tabConsumption' },
    { key: 'steps', icon: 'table', labelKey: 'settings.str.tabSteps' },
  ]),
  sessions: Object.freeze([
    { key: 'manage', icon: 'layers', labelKey: 'settings.sessions.modeManage' },
    { key: 'migrate', icon: 'copy', labelKey: 'settings.sessions.modeMigrate' },
  ]),
  developer: Object.freeze([
    { key: 'changes', icon: 'clock', labelKey: 'settings.dev.tabChanges' },
    { key: 'internals', icon: 'terminal', labelKey: 'settings.dev.tabInternals' },
    { key: 'experiments', icon: 'sliders', labelKey: 'settings.dev.tabExperiments' },
  ]),
});

function getSettingsSubTabOptions(showAccount, showDeveloper) {
  return [
    { value: 'general', label: t('settings.subTab.general') },
    { value: 'structure', label: t('settings.subTab.structure') },
    { value: 'sessions', label: t('settings.subTab.sessions') },
    ...(showAccount ? [{ value: 'account', label: t('settings.subTab.account') }] : []),
    ...(showDeveloper ? [{ value: 'developer', label: t('settings.subTab.developer') }] : []),
    { value: 'other', label: t('settings.subTab.other') },
  ];
}

export const SettingsView = defineComponent({
  name: 'SettingsView',
  setup({ onCleanup }) {
    const initTelemetry = telemetryStore.getState().telemetry;
    let accountTabVisible = isAccountTabVisible(initTelemetry?.settings);
    let developerTabVisible = isDeveloperTabVisible(initTelemetry?.settings);
    const rawInitialSubTab = uiStore.getState().settingsSubTab || 'general';
    const initialSubTab =
      (rawInitialSubTab === 'account' && !accountTabVisible) ||
      (rawInitialSubTab === 'developer' && !developerTabVisible)
        ? 'general'
        : rawInitialSubTab;

    const subNavSwitch = SegmentedControl({
      ariaLabel: t('settings.subTab.aria'),
      modelValue: initialSubTab,
      options: getSettingsSubTabOptions(accountTabVisible, developerTabVisible),
      onUpdateModelValue: (nextSubTab) => {
        uiStore.setState({ settingsSubTab: nextSubTab }, { sync: true });
      },
    });

    const subNavBar = h('div', { className: 'settings-subnav-bar' }, [subNavSwitch.el]);

    let viewScrollbar = null;
    const refreshScroll = () => {
      if (viewScrollbar) {
        viewScrollbar.refresh();
      }
    };

    const generalTab = SettingsGeneralTab({ onLayoutChange: refreshScroll });
    const structureTab = SettingsStructureTab({ onLayoutChange: refreshScroll });
    const sessionsTab = SettingsSessionsTab({
      onLayoutChange: refreshScroll,
      onModeChange: () => syncSideRail(),
    });
    const accountTab = SettingsAccountTab({ onLayoutChange: refreshScroll });
    const developerTab = SettingsDeveloperTab({
      onLayoutChange: refreshScroll,
      onModeChange: () => syncSideRail(),
    });
    if (initTelemetry?.settings) {
      developerTab.refs.renderSettings(initTelemetry.settings);
    }
    const otherTab = SettingsOtherTab({ onLayoutChange: refreshScroll });

    // --- 桌面宽屏左侧纵向目录（仅在独立窗口/MCP App ≥1200px 展示，取代三层横向标签叠罗汉） ---
    let currentPrimaryTab = initialSubTab;
    const sideRailPrimaryMap = new Map();
    const sideRailSubMap = new Map();

    function handleSideRailSubClick(groupKey, subKey) {
      if (uiStore.getState().settingsSubTab !== groupKey) {
        uiStore.setState({ settingsSubTab: groupKey }, { sync: true });
      }
      if (groupKey === 'structure') {
        if (uiStore.getState().settingsStructureTab !== subKey) {
          uiStore.setState({ settingsStructureTab: subKey }, { sync: true });
        }
      } else if (groupKey === 'sessions') {
        sessionsTab.refs.setActiveMode?.(subKey);
      } else if (groupKey === 'developer') {
        developerTab.refs.setActiveMode?.(subKey);
      }
      syncSideRail();
    }

    const sideRailGroupEls = SIDE_RAIL_PRIMARY_DEFS.map((item) => {
      const labelEl = h('span', { className: 'settings-rail-label', text: t(item.labelKey) });
      const btn = h(
        'button',
        {
          type: 'button',
          className: 'settings-rail-item',
          'data-rail-tab': item.key,
          onClick: () => {
            if (uiStore.getState().settingsSubTab !== item.key) {
              uiStore.setState({ settingsSubTab: item.key }, { sync: true });
            }
          },
        },
        [createSvgIcon(item.icon, { size: 14 }), labelEl]
      );

      const subDefs = SIDE_RAIL_SUB_DEFS[item.key] || null;
      let subListEl = null;
      const subBtnEntries = new Map();
      if (subDefs) {
        const subBtns = subDefs.map((sub) => {
          const subLabelEl = h('span', {
            className: 'settings-rail-sub-label',
            text: t(sub.labelKey),
          });
          const subBtn = h(
            'button',
            {
              type: 'button',
              className: 'settings-rail-subitem',
              'data-rail-group': item.key,
              'data-rail-sub': sub.key,
              onClick: () => handleSideRailSubClick(item.key, sub.key),
            },
            [createSvgIcon(sub.icon, { size: 12 }), subLabelEl]
          );
          subBtnEntries.set(sub.key, { btn: subBtn, labelEl: subLabelEl, labelKey: sub.labelKey });
          return subBtn;
        });
        subListEl = h('div', { className: 'settings-rail-sublist', hidden: true }, subBtns);
        sideRailSubMap.set(item.key, { subListEl, entries: subBtnEntries });
      }

      const groupEl = h(
        'div',
        { className: 'settings-rail-group' },
        subListEl ? [btn, subListEl] : [btn]
      );
      sideRailPrimaryMap.set(item.key, { groupEl, btn, labelEl, labelKey: item.labelKey });
      return groupEl;
    });

    const sideRailNav = h(
      'nav',
      {
        className: 'settings-side-rail',
        'aria-label': t('settings.subTab.aria'),
      },
      sideRailGroupEls
    );

    function syncSideRail() {
      const ui = uiStore.getState();
      const activePrimary = currentPrimaryTab;
      const activeStructureSub = ui.settingsStructureTab || 'mount';
      const activeSessionsSub = sessionsTab.refs.getActiveMode?.() || 'manage';
      const activeDevSub = developerTab.refs.getActiveMode?.() || 'changes';
      const visibleDevSubs = new Set(
        (developerTab.refs.getVisibleThirdTabs?.() || []).map((it) => it.key)
      );

      for (const [key, entry] of sideRailPrimaryMap.entries()) {
        const hidden =
          (key === 'account' && !accountTabVisible) ||
          (key === 'developer' && !developerTabVisible);
        patchAttr(entry.groupEl, 'hidden', hidden);
        const isActive = !hidden && key === activePrimary;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-current', isActive ? 'page' : null);

        const subGroup = sideRailSubMap.get(key);
        if (subGroup) {
          patchAttr(subGroup.subListEl, 'hidden', !isActive);
          for (const [subKey, subEntry] of subGroup.entries.entries()) {
            const subHidden =
              key === 'developer' && visibleDevSubs.size > 0 && !visibleDevSubs.has(subKey);
            patchAttr(subEntry.btn, 'hidden', subHidden);
            const subActive =
              isActive &&
              !subHidden &&
              ((key === 'structure' && subKey === activeStructureSub) ||
                (key === 'sessions' && subKey === activeSessionsSub) ||
                (key === 'developer' && subKey === activeDevSub));
            patchClasses(subEntry.btn, { 'is-active': subActive });
            patchAttr(subEntry.btn, 'aria-current', subActive ? 'page' : null);
          }
        }
      }
    }

    function refreshSideRailLabels() {
      patchAttr(sideRailNav, 'aria-label', t('settings.subTab.aria'));
      for (const entry of sideRailPrimaryMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }
      for (const subGroup of sideRailSubMap.values()) {
        for (const subEntry of subGroup.entries.values()) {
          patchText(subEntry.labelEl, t(subEntry.labelKey));
        }
      }
    }

    let showingGeneral = false;
    let showingAccount = false;
    let preloadedAccountOnce = false;
    function applyActiveSubTab(subTab, activeView) {
      const target =
        subTab === 'structure' ||
        subTab === 'sessions' ||
        subTab === 'other' ||
        (accountTab && accountTabVisible && subTab === 'account') ||
        (developerTab && developerTabVisible && subTab === 'developer')
          ? subTab
          : 'general';
      const nextShowingGeneral = target === 'general' && activeView === 'settings';
      if (nextShowingGeneral && !showingGeneral) void generalTab.refs.beginHostI18nVisit();
      showingGeneral = nextShowingGeneral;
      currentPrimaryTab = target;
      subNavSwitch.setValue(target);
      patchAttr(generalTab.el, 'hidden', target !== 'general');
      patchAttr(structureTab.el, 'hidden', target !== 'structure');
      patchAttr(structureTab.refs.thirdNavBar, 'hidden', target !== 'structure');
      patchAttr(sessionsTab.el, 'hidden', target !== 'sessions');
      patchAttr(sessionsTab.refs.thirdNavBar, 'hidden', target !== 'sessions');
      patchClasses(viewScrollbar?.el, { 'is-full-height-tab': target === 'sessions' });
      patchAttr(otherTab.el, 'hidden', target !== 'other');
      if (target === 'sessions' && activeView === 'settings') {
        void sessionsTab.refs.ensureLoaded();
      }
      if (developerTab) {
        const showDev = Boolean(developerTabVisible && target === 'developer');
        patchAttr(developerTab.el, 'hidden', !showDev);
        patchAttr(developerTab.refs.thirdNavBar, 'hidden', !showDev);
        if (showDev && activeView === 'settings') {
          void developerTab.refs.ensureLoaded();
        }
      }
      if (accountTab) {
        patchAttr(accountTab.el, 'hidden', !accountTabVisible || target !== 'account');
        if (accountTabVisible && activeView === 'settings' && !preloadedAccountOnce) {
          preloadedAccountOnce = true;
          void accountTab.refs.preload?.();
        }
        const nextShowingAccount =
          accountTabVisible && target === 'account' && activeView === 'settings';
        if (nextShowingAccount && !showingAccount) void accountTab.refs.load();
        showingAccount = nextShowingAccount;
      }
      syncSideRail();
      refreshScroll();
    }

    function syncAccountTabVisibility(settings, { forceNavRefresh = false } = {}) {
      if (!settings) {
        if (!forceNavRefresh) return;
        const ui = uiStore.getState();
        const nextSubTab = ui.settingsSubTab || 'general';
        const normalizedTarget =
          nextSubTab === 'structure' ||
          nextSubTab === 'sessions' ||
          nextSubTab === 'other' ||
          (accountTabVisible && nextSubTab === 'account') ||
          (developerTabVisible && nextSubTab === 'developer')
            ? nextSubTab
            : 'general';
        subNavSwitch.setProps({
          ariaLabel: t('settings.subTab.aria'),
          modelValue: normalizedTarget,
          options: getSettingsSubTabOptions(accountTabVisible, developerTabVisible),
        });
        return;
      }
      if (settings.developerModeEnabled !== true && uiStore.getState().deepDeveloperUnlocked) {
        lockDeepDeveloperMode({ fallbackSubTab: 'other' });
      }
      const nextVisible = isAccountTabVisible(settings);
      const nextDevVisible = isDeveloperTabVisible(settings);
      const changed =
        nextVisible !== accountTabVisible ||
        nextDevVisible !== developerTabVisible;
      if (!changed && !forceNavRefresh) return;
      accountTabVisible = nextVisible;
      developerTabVisible = nextDevVisible;
      const ui = uiStore.getState();
      const activeView = getVisibleMonitorView(ui);
      let nextSubTab = ui.settingsSubTab || 'general';
      if (!accountTabVisible) {
        showingAccount = false;
        preloadedAccountOnce = false;
        if (nextSubTab === 'account') {
          nextSubTab = 'general';
          uiStore.setState({ settingsSubTab: 'general' }, { sync: true });
        }
      }
      if (!developerTabVisible && nextSubTab === 'developer') {
        nextSubTab = 'other';
        uiStore.setState({ settingsSubTab: 'other' }, { sync: true });
      }
      const normalizedTarget =
        nextSubTab === 'structure' ||
        nextSubTab === 'sessions' ||
        nextSubTab === 'other' ||
        (accountTabVisible && nextSubTab === 'account') ||
        (developerTabVisible && nextSubTab === 'developer')
          ? nextSubTab
          : 'general';
      subNavSwitch.setProps({
        ariaLabel: t('settings.subTab.aria'),
        modelValue: normalizedTarget,
        options: getSettingsSubTabOptions(accountTabVisible, developerTabVisible),
      });
      applyActiveSubTab(normalizedTarget, activeView);
    }

    const contentContainer = h(
      'div',
      {},
      accountTab
        ? [generalTab.el, structureTab.el, sessionsTab.el, accountTab.el, developerTab.el, otherTab.el]
        : [generalTab.el, structureTab.el, sessionsTab.el, developerTab.el, otherTab.el]
    );
    viewScrollbar = CustomScrollbar({
      contentEl: contentContainer,
      className: 'view-pane',
    });

    applyActiveSubTab(initialSubTab, uiStore.getState().activeView);

    const rootEl = h('div', { className: 'settings-view-root' }, [
      subNavBar,
      structureTab.refs.thirdNavBar,
      sessionsTab.refs.thirdNavBar,
      developerTab.refs.thirdNavBar,
      sideRailNav,
      viewScrollbar.el,
    ]);

    let lastEndpointEpoch = telemetryStore.getState().endpointEpoch;
    let lastEndpointId = telemetryStore.getState().telemetry?.endpoint?.id || '';
    function syncActiveTab() {
      const ui = uiStore.getState();
      const telemetry = telemetryStore.getState().telemetry;
      const endpointEpoch = telemetryStore.getState().endpointEpoch;
      const endpointId = telemetry?.endpoint?.id || '';
      if (endpointEpoch !== lastEndpointEpoch || (endpointId && lastEndpointId && endpointId !== lastEndpointId)) {
        lastEndpointEpoch = endpointEpoch;
        lastEndpointId = endpointId;
        sessionsTab.refs.markStale?.();
        accountTab.refs.markStale();
        developerTab.refs.markStale();
        preloadedAccountOnce = false;
      }
      if (endpointId) lastEndpointId = endpointId;
      const settings = telemetry?.settings;
      if (settings) {
        developerTab.refs.renderSettings(settings);
      }
      syncAccountTabVisibility(settings);
      if (getVisibleMonitorView(ui) !== 'settings') return;
      const settingsSubTab = uiStore.getState().settingsSubTab;
      if (accountTab) {
        accountTab.refs.renderAccount(telemetry?.account, telemetry?.quotas, settings);
      }
      if (settingsSubTab === 'structure') {
        if (settings) {
          structureTab.refs.renderSettings(
            settings,
            telemetry?.windowBridge,
            telemetry?.hostPlatform,
            telemetry?.cliStatusLine,
            telemetry?.quotas
          );
        }
      } else if (settingsSubTab === 'sessions') {
        void sessionsTab.refs.ensureLoaded();
      } else if (settingsSubTab === 'developer') {
        if (developerTabVisible) {
          void developerTab.refs.ensureLoaded();
        }
      } else if (settingsSubTab === 'other') {
        if (settings) {
          otherTab.refs.renderSettings(
            settings,
            telemetry.contextWindowModels || [],
            telemetry?.windowBridge,
            telemetry?.hostPlatform,
            telemetry?.cloudCodeProxy,
            telemetry?.cacheRebuild,
            telemetry?.networkProxy,
            telemetry?.cliStatusLine,
            telemetry?.cliUsageHook,
            telemetry?.activeConversation?.promptCache || null,
            telemetry?.endpoint || null
          );
        }
      } else if (settingsSubTab !== 'account') {
        if (settings) {
          generalTab.refs.renderSettings(
            settings,
            telemetry?.windowBridge,
            telemetry?.hostPlatform
          );
        }
        void generalTab.refs.loadHostI18n?.(false);
        if (telemetry?.fxStatus) generalTab.refs.renderFxStatus?.(telemetry.fxStatus);
        if (telemetry?.cloudStatus) generalTab.refs.renderCloudStatus(telemetry.cloudStatus);
      }
      syncSideRail();
      refreshScroll();
    }

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => ({
        endpointEpoch: st.endpointEpoch,
        endpointId: st.telemetry?.endpoint?.id,
        settings: st.telemetry?.settings,
        windowBridge: st.telemetry?.windowBridge,
        cloudCodeProxy: st.telemetry?.cloudCodeProxy,
        developerRadar: st.telemetry?.developerRadar,
        cliStatusLine: st.telemetry?.cliStatusLine,
        cliUsageHook: st.telemetry?.cliUsageHook,
        promptCacheAutoCompactSig: buildPromptCacheAutoCompactSig(
          st.telemetry?.activeConversation?.promptCache
        ),
        hostPlatform: st.telemetry?.hostPlatform,
        cloudStatus: st.telemetry?.cloudStatus,
        fxStatus: st.telemetry?.fxStatus,
        contextWindowModels: st.telemetry?.contextWindowModels,
        account: st.telemetry?.account,
        quotas: st.telemetry?.quotas,
        cacheRebuild: st.telemetry?.cacheRebuild,
        networkProxy: st.telemetry?.networkProxy,
      }),
      syncActiveTab
    );

    let disposed = false;
    let lastHandledFocusId = 0;
    const focusRafIds = new Set();

    function cancelFocusFrames() {
      const cancelRaf =
        typeof cancelAnimationFrame === 'function'
          ? cancelAnimationFrame
          : typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
            ? window.cancelAnimationFrame.bind(window)
            : null;
      if (cancelRaf) {
        for (const id of focusRafIds) cancelRaf(id);
      }
      focusRafIds.clear();
    }

    function scrollTargetIntoSettingsViewport(targetEl) {
      if (disposed || !targetEl || getVisibleMonitorView(uiStore.getState()) !== 'settings') return;
      const scroller = viewScrollbar?.refs?.contentEl;
      const scrollerRect = scroller?.getBoundingClientRect?.();
      const targetRect = targetEl.getBoundingClientRect?.();
      if (
        scroller &&
        scrollerRect &&
        targetRect &&
        scrollerRect.height > 0 &&
        targetRect.height > 0 &&
        scroller.scrollHeight > scroller.clientHeight
      ) {
        const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - 8);
        if (typeof scroller.scrollTo === 'function') {
          scroller.scrollTo({ top: nextTop, behavior: 'smooth' });
        } else {
          scroller.scrollTop = nextTop;
        }
      } else if (typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      viewScrollbar?.refresh();
    }

    function focusRequestedSettingsSection() {
      const ui = uiStore.getState();
      const target = ui.settingsFocusTarget;
      if (!target || getVisibleMonitorView(ui) !== 'settings') return;
      if (target.tab && target.tab !== (ui.settingsSubTab || 'general')) return;
      if (target.id && target.id === lastHandledFocusId) return;
      lastHandledFocusId = target.id || lastHandledFocusId;
      consumeSettingsFocusTarget(target.id);
      const targetEl = target.section === 'plugin-update' ? generalTab.refs.cloudPanel : null;
      if (!targetEl) return;
      scrollTargetIntoSettingsViewport(targetEl);
      const requestRaf =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : null;
      if (requestRaf) {
        const rafId = requestRaf(() => {
          focusRafIds.delete(rafId);
          scrollTargetIntoSettingsViewport(targetEl);
        });
        focusRafIds.add(rafId);
      }
    }

    const unsubUi = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
        deepDeveloperUnlocked: st.deepDeveloperUnlocked,
        settingsFocusTarget: st.settingsFocusTarget,
      }),
      (slice) => {
        syncAccountTabVisibility(telemetryStore.getState().telemetry?.settings);
        applyActiveSubTab(slice.settingsSubTab, slice.activeView);
        syncSideRail();
        syncActiveTab();
        focusRequestedSettingsSection();
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncAccountTabVisibility(telemetryStore.getState().telemetry?.settings, {
          forceNavRefresh: true,
        });
        refreshSideRailLabels();
        syncSideRail();
        generalTab.refs.refreshLabels();
        structureTab.refs.refreshLabels();
        sessionsTab.refs.refreshLabels();
        accountTab?.refs.refreshLabels();
        developerTab?.refs.refreshLabels();
        otherTab.refs.refreshLabels();
        refreshScroll();
      }
    );

    onCleanup(() => {
      disposed = true;
      cancelFocusFrames();
      unsubTelemetry();
      unsubUi();
      unsubI18n();
      subNavSwitch.destroy();
      generalTab.destroy();
      structureTab.destroy();
      sessionsTab.destroy();
      accountTab?.destroy();
      developerTab?.destroy();
      otherTab.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        subNavSwitch,
        sideRailNav,
        generalTab,
        structureTab,
        sessionsTab,
        accountTab,
        developerTab,
        otherTab,
        viewScrollbar,
        // Convenience aliases for external callers / tests
        windowMountSelect: structureTab.refs.windowMountSelect,
        capsuleHoverModeToggle: structureTab.refs.capsuleHoverModeToggle,
        canvasMenu: structureTab.refs.canvasMenu,
        sessionMigrationCard: sessionsTab.refs.sessionMigrationCard,
        stepModelSelect: otherTab.refs.stepModelSelect,
        autoUpdateSelect: generalTab.refs.autoUpdateSelect,
      },
    };
  },
});
