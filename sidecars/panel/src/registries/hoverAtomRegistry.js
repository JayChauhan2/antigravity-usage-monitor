/**
 * @fileoverview Unified 35-item Hover Telemetry Atom Resolver (`hoverAtoms.js`).
 * Resolves any key in `HOVER_ATOM_KEYS` into localized label, compact text,
 * hero value/unit split, semantic stage color, dot legend class, and optional
 * sparkline series key for composable hover cards.
 */

import {
  formatCachePct,
  formatCountdown,
  formatElapsedSec,
  formatMetric,
  formatPctNumber,
  formatSecondaryCostApprox,
  formatTokens,
  formatTokensPrecise,
  formatUsd,
  resolveMetricStageStyle,
} from '../core/formatters.js';
import { resolveModelDisplayInfo } from '../domain/modelPresentation.js';
import { getEffectiveLocale, t } from '../i18n/index.js';
import {
  extractOverviewMetricSeries,
  splitMetricValueAndUnit,
} from './metricRegistry.js';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import {
  HOVER_ATOM_KEYS,
  HOVER_CONSUMPTION_RANGES,
} from '../../shared/settings-normalization.mjs';

export const HOVER_ATOM_GROUP_DEFS = Object.freeze([
  {
    id: 'speed',
    labelKey: 'hoverAtomGroup.speed',
    keys: Object.freeze(['tps', 'response_tps', 'stream_tps', 'avg_tps', 'peak_tps', 'ttft']),
  },
  {
    id: 'tokens',
    labelKey: 'hoverAtomGroup.tokens',
    keys: Object.freeze([
      'session_tokens',
      'step_tokens',
      'cache_hit',
      'cache_read_tokens',
      'uncached_input_tokens',
      'output_tokens',
      'context_exact',
      'context_pct',
    ]),
  },
  {
    id: 'session',
    labelKey: 'hoverAtomGroup.session',
    keys: Object.freeze([
      'session_cost',
      'step_cost',
      'active_model',
      'latest_duration_output',
      'session_turns_steps',
    ]),
  },
  {
    id: 'quotas',
    labelKey: 'hoverAtomGroup.quotas',
    keys: Object.freeze([
      'quota_current_5h',
      'quota_current_weekly',
      'quota_gemini_5h',
      'quota_gemini_weekly',
      'quota_claude_5h',
      'quota_claude_weekly',
      'quota_argon_weekly',
    ]),
  },
  {
    id: 'history',
    labelKey: 'hoverAtomGroup.history',
    keys: Object.freeze([
      'today_tokens',
      'today_cost',
      'today_calls',
      'week_tokens',
      'week_cost',
      'month_tokens',
      'month_cost',
      'cycle_tokens',
      'cycle_cost',
    ]),
  },
]);

const HOVER_ATOM_SPARKLINE_MAP = Object.freeze({
  tps: 'tps',
  response_tps: 'tps',
  stream_tps: 'stream_tps',
  avg_tps: 'avg_tps',
  peak_tps: 'tps',
  ttft: 'ttft',
  session_tokens: 'session_tokens',
  cache_hit: 'cache_hit',
  context_exact: 'context_usage',
  context_pct: 'context_usage',
  session_cost: 'session_cost',
  step_cost: 'step_cost',
});

export function getHoverAtomLabel(atomKey) {
  return t(`hoverAtom.${atomKey}`);
}

export function getHoverAtomOptions() {
  return HOVER_ATOM_KEYS.map((key) => ({
    value: key,
    label: getHoverAtomLabel(key),
  }));
}

export function getHoverAtomSparklineKey(atomKey) {
  return HOVER_ATOM_SPARKLINE_MAP[atomKey] || '';
}

function hoverAtomResolveTokenUnitOpts(settings) {
  return settings?.tokenUnitMode !== undefined ? { tokenUnitMode: settings.tokenUnitMode } : undefined;
}

function hoverAtomFormatHeroInt(num, tokenUnitOpts) {
  const n = Math.max(0, Math.round(Number(num) || 0));
  if (n >= 10_000_000) return formatTokensPrecise(n, tokenUnitOpts);
  return n.toLocaleString();
}

function hoverAtomPoolHasQuotaData(pool) {
  if (!pool || typeof pool !== 'object' || pool.isAvailable === false) return false;
  return (
    pool.usedPct != null ||
    pool.remainingPct != null ||
    pool.weeklyUsedPct != null ||
    pool.weeklyRemainingPct != null
  );
}

function hoverAtomHasModelFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (
    obj.hasKnownModel === false &&
    !obj.activeModelKey &&
    !obj.latestModelKey &&
    !obj.modelKey &&
    !obj.responseModel
  ) {
    return false;
  }
  const candidates = [
    obj.activeBaseModelLabel,
    obj.activeBaseModelShort,
    obj.activeModelLabel,
    obj.activeModelShort,
    obj.activeModelUpstream,
    obj.baseModelLabel,
    obj.baseModelShort,
    obj.modelLabel,
    obj.modelShort,
    obj.modelUpstream,
    obj.responseModel,
    obj.modelKey,
    obj.activeModelKey,
    obj.latestModelKey,
  ];
  return candidates.some((val) => {
    const s = String(val || '').trim();
    return Boolean(s && s !== '模型未知' && s !== 'unknown');
  });
}

function hoverAtomMatchPool(quotas, targetFamily) {
  const list = Array.isArray(quotas?.pools) ? quotas.pools : [];
  if (targetFamily === 'current') {
    const ap = quotas?.activePool;
    if (hoverAtomPoolHasQuotaData(ap)) {
      return ap;
    }
    if (ap && typeof ap === 'object') {
      const apKey = ap.poolKey || ap.family || '';
      if (apKey && apKey !== 'Unknown') {
        const byActiveKey = list.find((p) => {
          const pKey = p?.poolKey || p?.family || p?.poolLabel || '';
          return (
            pKey === apKey ||
            (ap.family && p?.family === ap.family) ||
            (pKey === 'Claude & GPT' && (ap.family === 'Claude' || ap.family === 'GPT'))
          );
        });
        if (hoverAtomPoolHasQuotaData(byActiveKey)) return byActiveKey;
      }
    }
    return (
      list.find((p) => (p?.isActive || p?.isActivePool) && hoverAtomPoolHasQuotaData(p)) ||
      list.find((p) => hoverAtomPoolHasQuotaData(p)) ||
      list[0] ||
      (ap && typeof ap === 'object' ? ap : null)
    );
  }
  if (list.length === 0) return null;
  return (
    list.find((p) => {
      const fam = `${p?.poolKey || ''} ${p?.family || ''} ${p?.poolLabel || ''}`.toLowerCase();
      if (targetFamily === 'gemini') {
        return (fam.includes('gemini') || fam.includes('carbon')) && !fam.includes('argon');
      }
      if (targetFamily === 'claude') {
        return fam.includes('claude') || fam.includes('gpt');
      }
      if (targetFamily === 'argon') {
        return fam.includes('argon');
      }
      return false;
    }) || null
  );
}

function hoverAtomResolveQuota(quotas, targetFamily, windowKind, settings, showResetTime, nowMs) {
  const pool = hoverAtomMatchPool(quotas, targetFamily);
  const isWeekly = windowKind === 'weekly';
  const fallbackWeekly = targetFamily === 'current' && isWeekly ? quotas?.weekly || null : null;
  const useCustomWeekly = Boolean(fallbackWeekly && fallbackWeekly.isOfficial === false);

  let usedPct = null;
  let remPct = null;
  let resetIso = null;

  if (useCustomWeekly) {
    usedPct = fallbackWeekly.usedPct;
    remPct = fallbackWeekly.remainingPct;
    resetIso = fallbackWeekly.resetTime || pool?.weeklyResetTime || null;
  } else if (pool) {
    const hasWindow = isWeekly ? pool.hasWeekly !== false : pool.has5h !== false;
    if (hasWindow) {
      usedPct = isWeekly ? pool.weeklyUsedPct : pool.usedPct;
      remPct = isWeekly ? pool.weeklyRemainingPct : pool.remainingPct;
      resetIso = isWeekly ? pool.weeklyResetTime : pool.resetTime;
    }
    if (isWeekly && usedPct == null && remPct == null && fallbackWeekly) {
      usedPct = fallbackWeekly.usedPct;
      remPct = fallbackWeekly.remainingPct;
      resetIso = fallbackWeekly.resetTime || resetIso;
    }
  } else if (fallbackWeekly) {
    usedPct = fallbackWeekly.usedPct;
    remPct = fallbackWeekly.remainingPct;
    resetIso = fallbackWeekly.resetTime || null;
  }

  if (usedPct == null && remPct == null) {
    return { text: '—', heroMain: '—', heroUnit: '', suffix: '', stage: null };
  }
  const safeUsed =
    usedPct != null && Number.isFinite(Number(usedPct))
      ? Math.max(0, Math.min(100, Number(usedPct)))
      : Math.max(0, Math.min(100, 100 - Number(remPct || 0)));
  const isRemaining = settings?.quotaDisplayMode === 'remaining';
  const displayPct = isRemaining
    ? remPct != null && Number.isFinite(Number(remPct))
      ? Math.max(0, Math.min(100, Number(remPct)))
      : Math.max(0, 100 - safeUsed)
    : safeUsed;
  const pctText = formatPctNumber(displayPct, { withSymbol: true });
  const split = splitMetricValueAndUnit(pctText);
  const resetFmt = settings?.quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';
  const resetText =
    showResetTime && resetIso
      ? formatCountdown(resetIso, nowMs, { format: resetFmt })
      : '';
  const stage = resolveMetricStageStyle('quota', safeUsed, settings);
  return {
    text: pctText,
    heroMain: split.main,
    heroUnit: split.unit,
    suffix: resetText ? `· ${resetText}` : '',
    stage,
  };
}

function hoverAtomComputeResponseTps(active, latestStep) {
  const hasFullStepResp =
    latestStep &&
    latestStep.responseTokens != null &&
    Number.isFinite(Number(latestStep.responseTokens));
  const outTok = hasFullStepResp
    ? Number(latestStep.outputTokens ?? active?.latestOutputTokens ?? 0)
    : Number(active?.latestOutputTokens ?? latestStep?.outputTokens ?? 0);
  const respTok = hasFullStepResp
    ? Number(latestStep.responseTokens)
    : Math.max(0, outTok - Math.max(0, Number(active?.latestThinkingTokens || 0)));
  const tps = hasFullStepResp
    ? Number(latestStep.tokPerSec ?? active?.latestTokPerSec)
    : Number(active?.latestTokPerSec ?? latestStep?.tokPerSec);
  if (Number.isFinite(tps) && tps > 0 && outTok > 0 && Number.isFinite(respTok) && respTok > 0) {
    return (tps * Math.min(respTok, outTok)) / outTok;
  }
  const dur = hasFullStepResp
    ? Number(latestStep.totalDurationSec ?? active?.latestDurationSec ?? active?.latestStreamSec)
    : Number(active?.latestDurationSec ?? active?.latestStreamSec ?? latestStep?.totalDurationSec);
  if (Number.isFinite(respTok) && respTok > 0 && Number.isFinite(dur) && dur > 0) {
    return respTok / dur;
  }
  return null;
}

export function resolveHoverConsumptionSlice(data, range) {
  const safeRange = HOVER_CONSUMPTION_RANGES.includes(range) ? range : 'today';
  const cached = data?.hoverConsumptionByRange?.[safeRange];
  if (cached && typeof cached === 'object') {
    return {
      account: cached.account || null,
      modelBreakdown: Array.isArray(cached.modelBreakdown) ? cached.modelBreakdown : [],
      ready: true,
    };
  }
  const preset = data?.consumption?.presets?.[safeRange];
  if (preset && typeof preset === 'object') {
    const matchesCurrentRange = data?.consumption?.selectedRange?.key === safeRange;
    return {
      account: preset.account || null,
      modelBreakdown:
        matchesCurrentRange && Array.isArray(data?.modelBreakdown) ? data.modelBreakdown : [],
      ready: true,
    };
  }
  return { account: null, modelBreakdown: [], ready: false };
}

function hoverAtomBuildHistoryResult(data, range, kind, settings) {
  const slice = resolveHoverConsumptionSlice(data, range);
  const isLoading = Boolean(data?.hoverConsumptionLoading?.[range]) && !slice.ready;
  const acct = slice.account;
  if (!acct) {
    const placeholder = isLoading ? '…' : '—';
    return { text: placeholder, heroMain: placeholder, heroUnit: '', suffix: '', stage: null };
  }
  if (kind === 'tokens') {
    const n = Math.max(0, Number(acct.totalTokens || 0));
    const formatted = formatTokensPrecise(n, hoverAtomResolveTokenUnitOpts(settings));
    return {
      text: `${formatted} toks`,
      heroMain: formatted,
      heroUnit: 'toks',
      suffix: '',
      stage: null,
    };
  }
  if (kind === 'cost') {
    const costUsd = Number(acct.costUsd || 0);
    const formatted = formatUsd(costUsd);
    const secondary = formatSecondaryCostApprox(costUsd, {
      displayCurrency: normalizeDisplayCurrency(settings?.displayCurrency),
      locale: getEffectiveLocale(),
      fxStatus: data?.fxStatus || null,
    });
    return {
      text: formatted,
      heroMain: formatted,
      heroUnit: '',
      suffix: '',
      stage: null,
      title: secondary || '',
    };
  }
  const calls = Math.max(0, Math.round(Number(acct.calls || 0)));
  const callsText = t('cons.callsCount', { calls });
  return {
    text: callsText,
    heroMain: String(calls),
    heroUnit: '',
    suffix: '',
    stage: null,
  };
}

/**
 * Resolve any telemetry atom key into structured presentation data.
 *
 * @param {string} atomKey
 * @param {{
 *   data?: Record<string, any>,
 *   active?: Record<string, any>,
 *   ctx?: Record<string, any>,
 *   latestStep?: Record<string, any>|null,
 *   steps?: Array<Record<string, any>>,
 *   settings?: Record<string, any>,
 *   showResetTime?: boolean,
 *   nowMs?: number
 * }} context
 */
export function resolveHoverAtom(
  atomKey,
  {
    data = null,
    active = {},
    ctx = {},
    latestStep = null,
    steps = [],
    settings = {},
    showResetTime = true,
    nowMs = Date.now(),
  } = {}
) {
  const key = String(atomKey || '').trim();
  const base = {
    key,
    label: getHoverAtomLabel(key),
    text: '—',
    heroMain: '—',
    heroUnit: '',
    suffix: '',
    stage: null,
    dotClass: '',
    sparklineKey: getHoverAtomSparklineKey(key),
    title: '',
  };

  if (key === 'tps') {
    const v = Number(active?.latestTokPerSec);
    if (Number.isFinite(v) && v > 0) {
      const text = formatMetric(v, ' tok/s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 'tok/s',
        stage: resolveMetricStageStyle('speed', v, settings),
      };
    }
    return base;
  }

  if (key === 'response_tps') {
    const v = hoverAtomComputeResponseTps(active, latestStep);
    if (v != null && Number.isFinite(v) && v > 0) {
      const text = formatMetric(v, ' tok/s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 'tok/s',
        stage: resolveMetricStageStyle('speed', v, settings),
      };
    }
    return base;
  }

  if (key === 'stream_tps') {
    const v = Number(active?.latestStreamTokPerSec);
    if (Number.isFinite(v) && v > 0) {
      const text = formatMetric(v, ' tok/s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 'tok/s',
        stage: resolveMetricStageStyle('speed', v, settings),
      };
    }
    return base;
  }

  if (key === 'avg_tps') {
    const v = Number(active?.avgTokPerSec);
    if (Number.isFinite(v) && v > 0) {
      const text = formatMetric(v, ' tok/s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 'tok/s',
        stage: resolveMetricStageStyle('speed', v, settings),
      };
    }
    return base;
  }

  if (key === 'peak_tps') {
    const series = extractOverviewMetricSeries('tps', steps, { maxPoints: 48 });
    let peak = 0;
    for (let i = 0; i < series.length; i += 1) {
      if (series[i] > peak) peak = series[i];
    }
    const latest = Number(active?.latestTokPerSec);
    if (peak <= 0 && Number.isFinite(latest) && latest > 0) peak = latest;
    if (peak > 0) {
      const text = formatMetric(peak, ' tok/s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 'tok/s',
        stage: resolveMetricStageStyle('speed', peak, settings),
      };
    }
    return base;
  }

  if (key === 'ttft') {
    const raw = active?.latestTtftSec;
    const v = raw != null ? Number(raw) : NaN;
    if (Number.isFinite(v) && v >= 0) {
      const text = formatMetric(v, ' s');
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || 's',
        stage: resolveMetricStageStyle('ttft', v, settings),
      };
    }
    return base;
  }

  const tokenUnitOpts = hoverAtomResolveTokenUnitOpts(settings);

  if (key === 'session_tokens') {
    const v = Math.max(0, Number(active?.totalTokens || 0));
    return {
      ...base,
      text: v > 0 ? `${formatTokensPrecise(v, tokenUnitOpts)} toks` : '0 toks',
      heroMain: hoverAtomFormatHeroInt(v, tokenUnitOpts),
      heroUnit: 'toks',
    };
  }

  if (key === 'step_tokens') {
    const cacheTok = Math.max(0, Number(latestStep?.cacheReadTokens || 0));
    const inTok = Math.max(0, Number(latestStep?.inputTokens || 0));
    const outTok = Math.max(0, Number(latestStep?.outputTokens || 0));
    const stepSum = cacheTok + inTok + outTok;
    const activeFallback =
      Math.max(0, Number(active?.latestPromptTokens || 0)) +
      Math.max(0, Number(active?.latestOutputTokens || 0));
    const v = stepSum > 0 ? stepSum : activeFallback;
    return {
      ...base,
      text: v > 0 ? `${formatTokensPrecise(v, tokenUnitOpts)} toks` : '0 toks',
      heroMain: hoverAtomFormatHeroInt(v, tokenUnitOpts),
      heroUnit: 'toks',
    };
  }

  if (key === 'cache_hit') {
    const raw = active?.latestCacheHitPct ?? active?.sessionCacheHitPct;
    const v = raw != null ? Number(raw) : NaN;
    if (Number.isFinite(v)) {
      const text = formatCachePct(v);
      const split = splitMetricValueAndUnit(text);
      return {
        ...base,
        text,
        heroMain: split.main,
        heroUnit: split.unit || '%',
        stage: resolveMetricStageStyle('cache', v, settings, {
          promptTokens: active?.latestPromptTokens,
        }),
      };
    }
    return base;
  }

  if (key === 'cache_read_tokens') {
    const v = Math.max(0, Number(active?.cacheReadTokens || 0));
    const formatted = formatTokens(v, tokenUnitOpts);
    return {
      ...base,
      text: `${formatted} toks`,
      heroMain: formatted,
      heroUnit: 'toks',
      dotClass: 'seg-cached',
    };
  }

  if (key === 'uncached_input_tokens') {
    const v = Math.max(0, Number(active?.inputTokens || 0));
    const formatted = formatTokens(v, tokenUnitOpts);
    return {
      ...base,
      text: `${formatted} toks`,
      heroMain: formatted,
      heroUnit: 'toks',
      dotClass: 'seg-input',
    };
  }

  if (key === 'output_tokens') {
    const v = Math.max(0, Number(active?.outputTokens || 0));
    const formatted = formatTokens(v, tokenUnitOpts);
    return {
      ...base,
      text: `${formatted} toks`,
      heroMain: formatted,
      heroUnit: 'toks',
      dotClass: 'seg-output',
    };
  }

  if (key === 'context_exact') {
    const used = Math.max(0, Math.round(Number(ctx?.compactionUsedTokens ?? ctx?.totalTokens ?? 0)));
    const limit = Math.max(0, Math.round(Number(ctx?.compactionLimitTokens || ctx?.limitTokens || 0)));
    if (limit <= 0) return base;
    const pct = Math.min(100, (used / limit) * 100);
    const text = `≈ ${used.toLocaleString()} / ${limit.toLocaleString()}`;
    return {
      ...base,
      text,
      heroMain: `${formatTokens(used, tokenUnitOpts)} / ${formatTokens(limit, tokenUnitOpts)}`,
      heroUnit: '',
      stage: resolveMetricStageStyle('context', pct, settings),
    };
  }

  if (key === 'context_pct') {
    const used = Math.max(0, Number(ctx?.compactionUsedTokens ?? ctx?.totalTokens ?? 0));
    const limit = Math.max(0, Number(ctx?.compactionLimitTokens || ctx?.limitTokens || 0));
    const rawPct =
      ctx?.compactionUsedPct != null
        ? Number(ctx.compactionUsedPct)
        : limit > 0
          ? (used / limit) * 100
          : NaN;
    if (!Number.isFinite(rawPct)) return base;
    const clamped = Math.max(0, Math.min(100, rawPct));
    const text = formatPctNumber(clamped, { withSymbol: true });
    const split = splitMetricValueAndUnit(text);
    return {
      ...base,
      text,
      heroMain: split.main,
      heroUnit: split.unit || '%',
      stage: resolveMetricStageStyle('context', clamped, settings),
    };
  }

  if (key === 'session_cost') {
    const v = active?.sessionCostUsd;
    if (v != null && Number.isFinite(Number(v))) {
      const formatted = formatUsd(Number(v));
      return { ...base, text: formatted, heroMain: formatted, heroUnit: '' };
    }
    return base;
  }

  if (key === 'step_cost') {
    const v = active?.latestStepCostUsd;
    const num = v != null ? Number(v) : NaN;
    if (Number.isFinite(num)) {
      const formatted = formatUsd(num, { precise: true });
      return {
        ...base,
        text: formatted,
        heroMain: formatted,
        heroUnit: '',
        stage: resolveMetricStageStyle('cost', num, settings),
      };
    }
    return base;
  }

  if (key === 'active_model') {
    const target = hoverAtomHasModelFields(active)
      ? active
      : hoverAtomHasModelFields(latestStep)
        ? latestStep
        : null;
    const info = target ? resolveModelDisplayInfo(target, settings, { fallback: '—' }) : null;
    const text = info?.text || '—';
    return { ...base, text, heroMain: text, heroUnit: '', title: info?.title || text };
  }

  if (key === 'latest_duration_output') {
    const latestDur = Number(
      latestStep?.totalDurationSec ?? active?.latestDurationSec ?? active?.latestStreamSec ?? 0
    );
    const totalOut = Math.max(0, Number(active?.outputTokens || 0));
    const durStr = latestDur > 0 ? formatElapsedSec(latestDur) : '—';
    const outStr = totalOut > 0 ? `${formatTokens(totalOut, tokenUnitOpts)} toks` : '0 toks';
    const text = `${durStr} · ${outStr}`;
    return { ...base, text, heroMain: text, heroUnit: '' };
  }

  if (key === 'session_turns_steps') {
    const turnSet = new Set();
    for (let i = 0; i < steps.length; i += 1) {
      const ti = Number(steps[i]?.rootTurnIndex ?? steps[i]?.turnIndex);
      if (Number.isFinite(ti) && ti > 0) turnSet.add(ti);
    }
    const activeTurnCount = Number(active?.turnCount);
    const turns =
      turnSet.size > 0
        ? turnSet.size
        : Number.isFinite(activeTurnCount) && activeTurnCount > 0
          ? Math.round(activeTurnCount)
          : Number(active?.stepCount || 0) > 0
            ? 1
            : 0;
    const stepCount = Number(active?.stepCount || steps.length || 0);
    const samples = Number(active?.speedSummary?.sampleCount ?? active?.speedSampleCount ?? 0);
    void getEffectiveLocale();
    const text = t('hoverCard.speedMeta', { turns, steps: stepCount, samples });
    return { ...base, text, heroMain: text, heroUnit: '' };
  }

  const quotas = data?.quotas || null;
  if (key === 'quota_current_5h') {
    return { ...base, ...hoverAtomResolveQuota(quotas, 'current', '5h', settings, showResetTime, nowMs) };
  }
  if (key === 'quota_current_weekly') {
    return {
      ...base,
      ...hoverAtomResolveQuota(quotas, 'current', 'weekly', settings, showResetTime, nowMs),
    };
  }
  if (key === 'quota_gemini_5h') {
    return { ...base, ...hoverAtomResolveQuota(quotas, 'gemini', '5h', settings, showResetTime, nowMs) };
  }
  if (key === 'quota_gemini_weekly') {
    return {
      ...base,
      ...hoverAtomResolveQuota(quotas, 'gemini', 'weekly', settings, showResetTime, nowMs),
    };
  }
  if (key === 'quota_claude_5h') {
    return { ...base, ...hoverAtomResolveQuota(quotas, 'claude', '5h', settings, showResetTime, nowMs) };
  }
  if (key === 'quota_claude_weekly') {
    return {
      ...base,
      ...hoverAtomResolveQuota(quotas, 'claude', 'weekly', settings, showResetTime, nowMs),
    };
  }
  if (key === 'quota_argon_weekly') {
    return {
      ...base,
      ...hoverAtomResolveQuota(quotas, 'argon', 'weekly', settings, showResetTime, nowMs),
    };
  }

  if (key === 'today_tokens') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, 'today', 'tokens', settings) };
  }
  if (key === 'today_cost') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, 'today', 'cost', settings) };
  }
  if (key === 'today_calls') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, 'today', 'calls', settings) };
  }
  if (key === 'week_tokens') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, '7d', 'tokens', settings) };
  }
  if (key === 'week_cost') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, '7d', 'cost', settings) };
  }
  if (key === 'month_tokens') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, '30d', 'tokens', settings) };
  }
  if (key === 'month_cost') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, '30d', 'cost', settings) };
  }
  if (key === 'cycle_tokens') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, 'cycle', 'tokens', settings) };
  }
  if (key === 'cycle_cost') {
    return { ...base, ...hoverAtomBuildHistoryResult(data, 'cycle', 'cost', settings) };
  }

  return base;
}
