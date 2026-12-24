/**
 * @fileoverview Curated plain-language catalog, safe JSON-patch preset builders,
 * and chronological timeline synthesizer for the Developer Hot-Update & CloudCode Console (`developerCatalog.js`).
 */

import { t } from '../../i18n/index.js';
import { getBuiltinHostFlagLabel } from './developerFlagLabels.js';
import {
  formatBundleBytes,
  parseEmbeddedFlagDescriptor,
  summarizeExperimentCompactValue,
} from './developerRadarReport.js';

export function formatRelativeRadarAgo(targetMs, nowMs = Date.now()) {
  const ts = Number(targetMs || 0);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return t('settings.dev.tlTimeJustNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('settings.dev.tlTimeMinAgo', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('settings.dev.tlTimeHourAgo', { n: hours });
  const days = Math.floor(hours / 24);
  return t('settings.dev.tlTimeDayAgo', { n: days });
}

function parseJsonObjectSafe(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function patchCheckpointerJson(seedRaw, patchFields, fallbackLimit = '512000') {
  const base = parseJsonObjectSafe(seedRaw) || {
    strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
    max_token_limit: fallbackLimit,
    token_threshold: '50000',
    max_overhead_ratio: '0.15',
    enabled: true,
    max_output_tokens: '32768',
  };
  return JSON.stringify({ ...base, ...patchFields });
}

function patchEphemeralJson(seedRaw, enabled) {
  const base = parseJsonObjectSafe(seedRaw) || {
    enabled: false,
    disabledHeuristics: ['planning_mode', 'bash_command_reminder', 'running_tasks_reminder'],
    staticMessages: [],
    useAllowlist: false,
    enabledHeuristics: [],
  };
  return JSON.stringify({ ...base, enabled: Boolean(enabled) });
}

/**
 * Returns plain-language title, description, icon, and 1-click safe presets for known CloudCode experiments.
 */
export function getCuratedExperimentMeta(expKey) {
  const key = String(expKey || '').trim();
  if (key === 'CASCADE_USE_EXPERIMENT_CHECKPOINTER') {
    return {
      key,
      order: 1,
      icon: 'layers',
      title: t('settings.dev.expCheckpointerTitle'),
      desc: t('settings.dev.expCheckpointerDesc'),
      valueType: 'json',
      getCurrentBadge(rawVal) {
        const obj = parseJsonObjectSafe(rawVal);
        if (!obj) return '';
        if (obj.enabled === false) return t('settings.dev.optCompactOff');
        const lim = Number(obj.max_token_limit || 0);
        return lim > 0 ? `${Math.round(lim / 1000)}K` : '';
      },
      presets: [
        {
          id: '512k',
          label: '512K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '512000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '512000' }, '512000'),
          }),
        },
        {
          id: '840k',
          label: '840K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '840000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '840000' }, '840000'),
          }),
        },
        {
          id: '960k',
          label: '960K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '960000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '960000' }, '960000'),
          }),
        },
        {
          id: 'off',
          label: t('settings.dev.optCompactOff'),
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled === false);
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: false }),
          }),
        },
      ],
    };
  }

  if (key.startsWith('CASCADE_USE_EXPERIMENT_CHECKPOINTER/')) {
    return {
      key,
      order: 2,
      icon: 'layers',
      title: t('settings.dev.expClaudeCkptTitle'),
      desc: t('settings.dev.expClaudeCkptDesc'),
      valueType: 'json',
      getCurrentBadge(rawVal) {
        const obj = parseJsonObjectSafe(rawVal);
        if (!obj) return '';
        if (obj.enabled === false) return t('settings.dev.optCompactOff');
        const lim = Number(obj.max_token_limit || 0);
        return lim > 0 ? `${Math.round(lim / 1000)}K` : '';
      },
      presets: [
        {
          id: '640k',
          label: '640K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '640000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '640000' }, '840000'),
          }),
        },
        {
          id: '840k',
          label: '840K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '840000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '840000' }, '840000'),
          }),
        },
        {
          id: '950k',
          label: '950K',
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled !== false && String(o.max_token_limit) === '950000');
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: true, max_token_limit: '950000' }, '840000'),
          }),
        },
        {
          id: 'off',
          label: t('settings.dev.optCompactOff'),
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled === false);
          },
          build: (seed) => ({
            valueType: 'json',
            value: patchCheckpointerJson(seed, { enabled: false }, '840000'),
          }),
        },
      ],
    };
  }

  if (key === 'disable-command-assessor') {
    return {
      key,
      order: 3,
      icon: 'bolt',
      title: t('settings.dev.expCmdAssessorTitle'),
      desc: t('settings.dev.expCmdAssessorDesc'),
      valueType: 'bool',
      getCurrentBadge: (raw) =>
        raw === 'true' ? t('settings.dev.optSkipOn') : t('settings.dev.optSkipOff'),
      presets: [
        {
          id: 'skip_on',
          label: t('settings.dev.optSkipOn'),
          matches: (raw) => raw === 'true',
          build: () => ({ valueType: 'bool', value: 'true' }),
        },
        {
          id: 'skip_off',
          label: t('settings.dev.optSkipOff'),
          matches: (raw) => raw === 'false',
          build: () => ({ valueType: 'bool', value: 'false' }),
        },
      ],
    };
  }

  if (key === 'retry_model_capacity_exhausted') {
    return {
      key,
      order: 4,
      icon: 'refresh',
      title: t('settings.dev.expRetryCapTitle'),
      desc: t('settings.dev.expRetryCapDesc'),
      valueType: 'bool',
      getCurrentBadge: (raw) =>
        raw === 'true' ? t('settings.dev.optEnable') : t('settings.dev.optDisable'),
      presets: [
        {
          id: 'on',
          label: t('settings.dev.optEnable'),
          matches: (raw) => raw === 'true',
          build: () => ({ valueType: 'bool', value: 'true' }),
        },
        {
          id: 'off',
          label: t('settings.dev.optDisable'),
          matches: (raw) => raw === 'false',
          build: () => ({ valueType: 'bool', value: 'false' }),
        },
      ],
    };
  }

  if (key === 'cascade-include-ephemeral-message') {
    return {
      key,
      order: 5,
      icon: 'sparkles',
      title: t('settings.dev.expEphemeralTitle'),
      desc: t('settings.dev.expEphemeralDesc'),
      valueType: 'json',
      getCurrentBadge(raw) {
        const o = parseJsonObjectSafe(raw);
        if (!o) return '';
        return o.enabled ? t('settings.dev.optVerbose') : t('settings.dev.optQuiet');
      },
      presets: [
        {
          id: 'quiet',
          label: t('settings.dev.optQuiet'),
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled === false);
          },
          build: (seed) => ({ valueType: 'json', value: patchEphemeralJson(seed, false) }),
        },
        {
          id: 'verbose',
          label: t('settings.dev.optVerbose'),
          matches: (raw) => {
            const o = parseJsonObjectSafe(raw);
            return Boolean(o && o.enabled === true);
          },
          build: (seed) => ({ valueType: 'json', value: patchEphemeralJson(seed, true) }),
        },
      ],
    };
  }

  if (key === 'template__system_prompts__guidelines') {
    return {
      key,
      order: 6,
      icon: 'terminal',
      title: t('settings.dev.expGuidelinesTitle'),
      desc: t('settings.dev.expGuidelinesDesc'),
      valueType: 'string',
      getCurrentBadge: (raw) =>
        String(raw ?? '').trim() === ''
          ? t('settings.dev.optUnlockReadLimit')
          : `${String(raw ?? '').length} chars`,
      presets: [
        {
          id: 'clear_template',
          label: t('settings.dev.optUnlockReadLimit'),
          matches: (raw) => String(raw ?? '') === '',
          build: () => ({ valueType: 'string', value: '' }),
        },
      ],
    };
  }

  if (key === 'task-details-suffix') {
    return {
      key,
      order: 7,
      icon: 'clock',
      title: t('settings.dev.expTaskSuffixTitle'),
      desc: t('settings.dev.expTaskSuffixDesc'),
      valueType: 'string',
      getCurrentBadge: (raw) =>
        String(raw ?? '').trim() === ''
          ? t('settings.dev.optClearSuffix')
          : `${String(raw ?? '').length} chars`,
      presets: [
        {
          id: 'clear_suffix',
          label: t('settings.dev.optClearSuffix'),
          matches: (raw) => String(raw ?? '') === '',
          build: () => ({ valueType: 'string', value: '' }),
        },
      ],
    };
  }

  if (key === 'allow-experimental-monitors') {
    return {
      key,
      order: 8,
      icon: 'pulse',
      title: t('settings.dev.expMonitorsTitle'),
      desc: t('settings.dev.expMonitorsDesc'),
      valueType: 'bool',
      getCurrentBadge: (raw) =>
        raw === 'true' ? t('settings.dev.optEnable') : t('settings.dev.optDisable'),
      presets: [
        {
          id: 'on',
          label: t('settings.dev.optEnable'),
          matches: (raw) => raw === 'true',
          build: () => ({ valueType: 'bool', value: 'true' }),
        },
        {
          id: 'off',
          label: t('settings.dev.optDisable'),
          matches: (raw) => raw === 'false',
          build: () => ({ valueType: 'bool', value: 'false' }),
        },
      ],
    };
  }

  if (key === 'plan-execute-config') {
    return {
      key,
      order: 9,
      icon: 'sliders',
      title: t('settings.dev.expPlanExecTitle'),
      desc: t('settings.dev.expPlanExecDesc'),
      valueType: 'json',
      getCurrentBadge(raw) {
        const o = parseJsonObjectSafe(raw);
        return o?.executionModel ? String(o.executionModel) : '';
      },
      presets: [],
    };
  }

  return null;
}

const HOST_FLAG_DEFINITIONS = Object.freeze([
  {
    key: 'max-tokens-per-step',
    labelKey: 'settings.dev.flagStepMaxTokens',
    format: (v) => (Number.isFinite(Number(v)) ? `${Number(v).toLocaleString()} tok` : v),
  },
  {
    key: 'tool-output-max-bytes',
    labelKey: 'settings.dev.flagToolMaxBytes',
    format: (v) => (Number.isFinite(Number(v)) ? formatBundleBytes(Number(v)) : v),
  },
  {
    key: 'rules-token-budget',
    labelKey: 'settings.dev.flagRulesBudget',
    format: (v) => (Number.isFinite(Number(v)) ? `${Number(v).toLocaleString()} tok` : v),
  },
  {
    key: 'customization-token-budget',
    labelKey: 'settings.dev.flagCustomBudget',
    format: (v) => (Number.isFinite(Number(v)) ? `${Number(v).toLocaleString()} tok` : v),
  },
  {
    key: 'checkpoint-variant',
    labelKey: 'settings.dev.flagCkptVariant',
    format: (v) => v,
  },
  {
    key: 'auto-mode-permission-preset',
    labelKey: 'settings.dev.flagAutoPerm',
    format: (v) => v,
  },
  {
    key: 'enable-native-swarm',
    labelKey: 'settings.dev.flagNativeSwarm',
    format: (v) => (v === 'true' ? t('settings.dev.optEnable') : t('settings.dev.optDisable')),
  },
  {
    key: 'enable-browser-subagent-v2',
    labelKey: 'settings.dev.flagBuiltinBrowser',
    format: (v) => (v === 'true' ? t('settings.dev.optEnable') : t('settings.dev.optDisable')),
  },
  {
    key: 'enable-image-generator-subagent',
    labelKey: 'settings.dev.flagImageSubagent',
    format: (v) => (v === 'true' ? t('settings.dev.optEnable') : t('settings.dev.optDisable')),
  },
  {
    key: 'invoke-subagent-config',
    labelKey: 'settings.dev.flagSubagentInherit',
    format: (v) => v,
  },
  {
    key: 'orchestrator-model-roles',
    labelKey: 'settings.dev.flagOrchestrators',
    format: (v) => v,
  },
  {
    key: 'hats-survey-sample-percent',
    labelKey: 'settings.dev.flagSurveyRate',
    format: (v) => (Number.isFinite(Number(v)) ? `${v}%` : v),
  },
]);

export function getHostFlagFriendlyLabel(flagKey) {
  const hit = HOST_FLAG_DEFINITIONS.find((d) => d.key === flagKey);
  if (hit) return t(hit.labelKey);
  return getBuiltinHostFlagLabel(flagKey);
}

export function extractCuratedHostHighlights(snapshot) {
  const rawMap =
    snapshot?.embeddedFlags && typeof snapshot.embeddedFlags === 'object'
      ? snapshot.embeddedFlags
      : null;
  if (!rawMap) return [];
  const fullMap =
    snapshot?.embeddedFlagValues && typeof snapshot.embeddedFlagValues === 'object'
      ? snapshot.embeddedFlagValues
      : null;
  const highlights = [];
  for (const def of HOST_FLAG_DEFINITIONS) {
    if (!Object.prototype.hasOwnProperty.call(rawMap, def.key)) continue;
    const parsed = parseEmbeddedFlagDescriptor(def.key, rawMap[def.key]);
    const fullRaw =
      fullMap && Object.prototype.hasOwnProperty.call(fullMap, def.key)
        ? String(fullMap[def.key] ?? '')
        : null;
    let displaySeed = parsed.displayValue;
    if (fullRaw !== null && fullRaw !== '') {
      const trimmed = fullRaw.trim();
      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
      ) {
        displaySeed = summarizeExperimentCompactValue('json', trimmed).preview;
      } else {
        displaySeed = fullRaw;
      }
    }
    highlights.push({
      key: def.key,
      label: t(def.labelKey),
      kind: parsed.kind,
      isBoolTrue: parsed.isBoolTrue,
      formattedValue: def.format(displaySeed),
      rawDisplay: fullRaw ?? parsed.displayValue,
    });
  }
  return highlights;
}

/**
 * Builds a unified, newest-first chronological event stream combining:
 * 1. Captured hot-update diff reports (`kind: 'diff'`);
 * 2. Latest background verification timestamp (`kind: 'check'`);
 * 3. Currently badged `New` CloudCode rollout models (`kind: 'new_models'`);
 * 4. Initial baseline lock timestamp (`kind: 'baseline'`);
 * 5. Real local `language_server` binary disk update `mtimeMs` (`kind: 'desktop_mtime'`);
 * 6. Real local IDE `jetskiAgent/main.js` disk update `mtimeMs` (`kind: 'ide_mtime'`).
 */
export function buildChronologicalRadarTimeline(radarData) {
  const events = [];
  if (!radarData || typeof radarData !== 'object') return events;

  const snap = radarData.snapshot || null;
  const explorer = radarData.explorer || null;
  const reports = Array.isArray(radarData.reports) ? radarData.reports : [];

  for (const rep of reports) {
    const ts = Number(rep?.detectedAtMs || 0);
    if (ts > 0) {
      events.push({
        id: rep.id || `diff-${ts}`,
        kind: 'diff',
        timestampMs: ts,
        tone: 'warn',
        report: rep,
      });
    }
  }

  const lastCheckedMs = Number(radarData.lastCheckedAtMs || 0);
  const lastChangeMs = Number(radarData.lastChangeAtMs || 0);
  if (lastCheckedMs > 0 && lastCheckedMs > lastChangeMs) {
    events.push({
      id: `check-${lastCheckedMs}`,
      kind: 'check',
      timestampMs: lastCheckedMs,
      tone: 'ok',
      title: t('settings.dev.tlEventCheckTitle'),
      desc: t('settings.dev.tlEventCheckDesc', {
        models: explorer?.models?.length || snap?.modelStats?.total || 0,
        exps: explorer?.totals?.experimentCount || 0,
        flags: snap?.embeddedFlagCount || 0,
      }),
    });
  }

  const badgedModels = (Array.isArray(explorer?.models) ? explorer.models : [])
    .filter((m) => Boolean(m.tagTitle))
    .map((m) => ({
      modelKey: m.modelKey,
      label: m.label || m.modelKey,
      tagTitle: m.tagTitle,
    }));
  const fallbackBadged =
    badgedModels.length > 0
      ? badgedModels
      : Array.isArray(snap?.modelStats?.badgedModels)
        ? snap.modelStats.badgedModels
        : [];
  const baseMs = Number(radarData.baselineCapturedAtMs || snap?.capturedAtMs || 0);

  if (fallbackBadged.length > 0 && baseMs > 0) {
    events.push({
      id: 'active-new-models',
      kind: 'new_models',
      timestampMs: baseMs + 1,
      tone: 'primary',
      title: t('settings.dev.tlEventNewModelsTitle', { count: fallbackBadged.length }),
      models: fallbackBadged,
    });
  }

  if (baseMs > 0) {
    events.push({
      id: `baseline-${baseMs}`,
      kind: 'baseline',
      timestampMs: baseMs,
      tone: 'info',
      title: t('settings.dev.tlEventBaselineTitle'),
      desc: t('settings.dev.tlEventBaselineDesc'),
    });
  }

  const desktopLs = snap?.bundles?.['desktop:language_server'];
  const lsMain = snap?.bundles?.['ls:main.js'];
  const desktopMtime = Number(desktopLs?.mtimeMs || 0);
  if (desktopMtime > 0) {
    events.push({
      id: `desktop-mtime-${desktopMtime}`,
      kind: 'desktop_mtime',
      timestampMs: desktopMtime,
      tone: 'violet',
      title: t('settings.dev.tlEventDesktopUpdateTitle'),
      desc: t('settings.dev.tlEventDesktopUpdateDesc', {
        size: formatBundleBytes(desktopLs.size || lsMain?.uncompSize || 0),
        hash: String(lsMain?.crc32 || '—').slice(0, 8),
      }),
    });
  }

  const ideMain = snap?.bundles?.['ide:jetskiAgent/main.js'];
  const ideMtime = Number(ideMain?.mtimeMs || 0);
  if (ideMtime > 0) {
    events.push({
      id: `ide-mtime-${ideMtime}`,
      kind: 'ide_mtime',
      timestampMs: ideMtime,
      tone: 'neutral',
      title: t('settings.dev.tlEventIdeUpdateTitle'),
      desc: t('settings.dev.tlEventIdeUpdateDesc', {
        size: formatBundleBytes(ideMain.size || 0),
        hash: String(ideMain.sha256 || '—').slice(0, 8),
      }),
    });
  }

  events.sort((a, b) => b.timestampMs - a.timestampMs);
  return events;
}
