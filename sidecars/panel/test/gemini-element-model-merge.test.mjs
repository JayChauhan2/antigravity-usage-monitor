/**
 * @fileoverview Issue #213 回归测试：
 * 验证 Gemini 6 个元素代号模型官方去掉 `"4"` 后，历史与新记录在动态目录升级、
 * 无 `"4"` 定价与配额池识别、用量排行/趋势/月度/拥堵雷达/配额单模型校准、CLI 报表
 * 以及前端步骤筛选/图表分组中保持严格一致的归并结果，且不误伤数字版本模型与外部渠道。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import './isolated-telemetry-env.mjs';
import { backendHarness } from './backend-harness.mjs';
import {
  getCanonicalModelGroupKey,
  isLegacyGemini4ElementLabel,
  preferCanonicalModelGroupLabel,
  stripLegacyGemini4ElementVersion,
} from '../shared/telemetry-display-rules.mjs';
import {
  accumulateStepIntoModelMap,
  buildUsageTrendSeries,
  finalizeModelBreakdownMap,
  normalizeCyclePoolFilter,
} from '../backend/usage/calculation.mjs';
import {
  accumulateStepIntoCongestion,
  createModelCongestionAccumulator,
  finalizeModelCongestion,
  mergeModelStatsMaps,
} from '../backend/usage/snapshots.mjs';
import {
  buildUsageTrendSeriesFromPreBuckets,
  createTrendPreBucketAccumulator,
  recordTrendPreBucketStep,
} from '../backend/usage/selected.mjs';
import {
  createStepModelResolver,
  resolveModelInfo,
  sameStableDynamicModelMap,
} from '../backend/pricing/model-pricing.mjs';
import { buildCliUsageReport } from '../backend/cli/usage-report.mjs';
import { getStepModelGroupKey } from '../src/components/charts/stepChartMath.js';
import { createStepViewSelector } from '../src/features/steps/stepsViewModel.js';

test('Issue #213: canonical Gemini element helpers normalize only the 6 element codenames and protect numeric versions and external channels', () => {
  for (const el of ['Argon', 'Carbon', 'Neon', 'Hydrogen', 'Helium', 'Helix']) {
    assert.equal(isLegacyGemini4ElementLabel(`Gemini 4 ${el}`), true);
    assert.equal(isLegacyGemini4ElementLabel(`Gemini 4 ${el} (High)`), true);
    assert.equal(isLegacyGemini4ElementLabel(`Gemini ${el}`), false);
    assert.equal(getCanonicalModelGroupKey(`Gemini 4 ${el}`), `Gemini ${el}`);
    assert.equal(getCanonicalModelGroupKey(`Gemini 4 ${el} (XHigh)`), `Gemini ${el} (XHigh)`);
    assert.equal(
      getCanonicalModelGroupKey(`Gemini 4 ${el} · MyProxy`),
      `Gemini ${el} · MyProxy`,
      'external channel suffix must stay intact to prevent cross-channel merge'
    );
    assert.equal(
      preferCanonicalModelGroupLabel(`Gemini 4 ${el}`, `Gemini ${el}`),
      `Gemini ${el}`
    );
    assert.equal(
      preferCanonicalModelGroupLabel(`Gemini ${el}`, `Gemini 4 ${el}`),
      `Gemini ${el}`
    );
  }

  // Numeric versions, orchestrators, and partial token lookalikes must remain untouched
  for (const keep of [
    'Gemini 3.8 Flash',
    'Gemini 3.5 Flash Lite',
    'Gemini 2.5 Pro',
    'Claude Opus 4.6',
    'Orchestrator (Neon)',
    'Orchestrator Worker (Hydrogen)',
    'Gemini 4 NeonX',
  ]) {
    assert.equal(isLegacyGemini4ElementLabel(keep), false, `must not treat ${keep} as legacy element`);
    assert.equal(getCanonicalModelGroupKey(keep), keep);
    assert.equal(stripLegacyGemini4ElementVersion(keep), keep);
  }
});

test('Issue #213: resolveModelInfo upgrades legacy element display when dynamicModelMap drops "4", prices unversioned Carbon/Argon, and preserves legacy behavior without dynEntry', () => {
  const dynMap = new Map([
    ['MODEL_PLACEHOLDER_M532', { modelId: 'gemini-neon-high', label: 'Gemini Neon (High)' }],
    ['MODEL_PLACEHOLDER_M525', { modelId: 'gemini-hydrogen-high', label: 'Gemini Hydrogen (High)' }],
    ['MODEL_PLACEHOLDER_M991', { modelId: '', label: 'Gemini Carbon (High)' }],
    ['MODEL_PLACEHOLDER_M992', { modelId: '', label: 'Gemini Argon (Low)' }],
  ]);

  // Historical step keeps its own (XHigh) suffix while adopting the unversioned element name from dynMap
  const upgradedNeon = resolveModelInfo(
    'MODEL_PLACEHOLDER_M532',
    dynMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 4 Neon (XHigh)',
    'gemini-4-neon'
  );
  assert.equal(upgradedNeon.label, 'Gemini Neon (XHigh)');
  assert.equal(upgradedNeon.baseLabel, 'Gemini Neon');
  assert.equal(upgradedNeon.pricing?.input, 3.0);
  assert.equal(upgradedNeon.pricing?.output, 15.0);

  // Without dynamicModelMap, historical label stays backward-compatible
  const offlineNeon = resolveModelInfo(
    'MODEL_PLACEHOLDER_M532',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 4 Neon (XHigh)',
    'gemini-4-neon'
  );
  assert.equal(offlineNeon.label, 'Gemini 4 Neon (XHigh)');
  assert.equal(offlineNeon.baseLabel, 'Gemini 4 Neon');

  // External proxy step must NOT be rewritten by official dynEntry
  const extNeon = resolveModelInfo(
    'MODEL_PLACEHOLDER_M532',
    dynMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 4 Neon · ProxyHub (High)',
    'gemini-4-neon'
  );
  assert.equal(extNeon.billingChannel, 'external_custom');
  assert.equal(extNeon.externalSource, 'ProxyHub');
  assert.equal(extNeon.baseLabel, 'Gemini 4 Neon · ProxyHub');

  // New unversioned Carbon & Argon resolve phased pricing accurately
  const carbonPre = resolveModelInfo(
    'MODEL_PLACEHOLDER_M991',
    dynMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    '',
    '2026-11-20T00:00:00Z'
  );
  const carbonPost = resolveModelInfo(
    'MODEL_PLACEHOLDER_M991',
    dynMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    '',
    '2026-12-10T00:00:00Z'
  );
  assert.equal(carbonPre.label, 'Gemini Carbon (High)');
  assert.equal(carbonPre.family, 'Gemini');
  assert.equal(carbonPre.pricing?.input, 2.0);
  assert.equal(carbonPost.pricing?.input, 4.0);
  assert.equal(carbonPost.pricing?.output, 20.0);

  const argonPost = resolveModelInfo(
    'MODEL_PLACEHOLDER_M992',
    dynMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    '',
    '2026-12-10T00:00:00Z'
  );
  assert.equal(argonPost.label, 'Gemini Argon (Low)');
  assert.equal(argonPost.pricing?.input, 4.0);

  // formatGenericModelSlug covers unversioned Helium / Carbon / Argon with tiers
  const heliumSlug = resolveModelInfo('gemini-helium-xhigh');
  assert.equal(heliumSlug.label, 'Gemini Helium (XHigh)');
  assert.equal(heliumSlug.family, 'Gemini');
  assert.equal(heliumSlug.pricing?.input, 1.5);

  // Pool filter accepts both legacy "Gemini 4 ..." and new "Gemini ..." names
  assert.equal(normalizeCyclePoolFilter('Gemini Carbon'), 'Carbon');
  assert.equal(normalizeCyclePoolFilter('Gemini Argon'), 'Argon');
  assert.equal(normalizeCyclePoolFilter('Gemini 4 Carbon'), 'Carbon');
  assert.equal(normalizeCyclePoolFilter('Gemini 4 Argon'), 'Argon');
});

test('Issue #213: Helium IDs without display labels merge across versions and retain their tiers and costs', () => {
  for (const tier of ['', '-max', '-xhigh', '-high', '-medium', '-low', '-tiered', '-preview']) {
    const legacy = resolveModelInfo('gemini-4-helium' + tier);
    const current = resolveModelInfo('gemini-helium' + tier);
    assert.equal(legacy.label, current.label.replace('Gemini ', 'Gemini 4 '));
    assert.equal(getCanonicalModelGroupKey(legacy.baseLabel), 'Gemini Helium');
    assert.equal(legacy.pricing.input, current.pricing.input);
  }

  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const steps = ['gemini-4-helium-high', 'gemini-helium-high'].map((modelKey, stepIndex) => ({
    modelKey, stepIndex, createdAtMs: nowMs - 2000 + stepIndex * 1000,
    inputTokens: 1_000_000, outputTokens: 100_000, isComplete: true,
  }));
  const { models } = buildCliUsageReport({
    nowMs,
    entries: [{ cascadeId: '11111111-1111-4111-8111-111111111111', appSource: 'cli', steps }],
  });
  assert.equal(models.length, 1);
  assert.equal(models[0].label, 'Gemini Helium');
  assert.equal(models[0].calls, 2);
  assert.equal(models[0].totalTokens, 2_200_000);
  assert.equal(models[0].costUsd, 4.5);
});

test('Issue #213: calculation, trend, congestion, full telemetry, CLI usage report, and frontend stepChartMath merge legacy and unversioned Gemini element steps into one model', async () => {
  const nowMs = Date.now();
  // Anchor inside a 15-minute trend slot so t1/t2/t3 never straddle a bucket boundary at :10/:25/:40/:55
  const slot15m = 15 * 60 * 1000;
  const t1 = Math.floor((nowMs - 20 * 60 * 1000) / slot15m) * slot15m + 2 * 60 * 1000;
  const t2 = t1 + 15 * 1000;
  const t3 = t1 + 30 * 1000;

  // Offline / empty dynamicModelMap mixed steps: legacy Gemini 4 Neon + new Gemini Neon
  const resolver = createStepModelResolver(new Map());
  const oldNeonStep = {
    modelKey: 'MODEL_PLACEHOLDER_M532',
    modelDisplayName: 'Gemini 4 Neon (XHigh)',
    responseModel: 'gemini-4-neon',
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 100_000,
    thinkingTokens: 0,
    responseTokens: 100_000,
    createdAtMs: t1,
    isComplete: true,
    totalDurationSec: 10,
    nativeTtftSec: 1.5,
    measurementVersion: 4,
  };
  const newNeonStep = {
    modelKey: 'MODEL_PLACEHOLDER_M532',
    modelDisplayName: 'Gemini Neon (High)',
    responseModel: 'gemini-neon',
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 100_000,
    thinkingTokens: 0,
    responseTokens: 100_000,
    createdAtMs: t2,
    isComplete: true,
    totalDurationSec: 10,
    nativeTtftSec: 2.0,
    measurementVersion: 4,
  };
  const extNeonOldStep = {
    ...oldNeonStep,
    modelDisplayName: 'Gemini 4 Neon · ProxyA (High)',
    createdAtMs: t3,
  };
  const extNeonNewStep = {
    ...newNeonStep,
    modelDisplayName: 'Gemini Neon · ProxyA (High)',
    createdAtMs: t3 + 1000,
  };
  const flashStep = {
    modelKey: 'MODEL_PLACEHOLDER_M318',
    modelDisplayName: 'Gemini 3.8 Flash (High)',
    responseModel: 'gemini-3.8-flash-high',
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    inputTokens: 500_000,
    cacheReadTokens: 0,
    outputTokens: 50_000,
    thinkingTokens: 0,
    responseTokens: 50_000,
    createdAtMs: t3 + 2000,
    isComplete: true,
    totalDurationSec: 5,
    nativeTtftSec: 0.8,
    measurementVersion: 4,
  };

  // 1. Model breakdown map merges old + new Neon into one official row and keeps ProxyA separate
  const perModel = new Map();
  const congestionAcc = createModelCongestionAccumulator();
  const trendItems = [];
  for (const st of [oldNeonStep, newNeonStep, extNeonOldStep, extNeonNewStep, flashStep]) {
    const mInfo = resolver(st);
    const stepCost = mInfo.pricing
      ? (st.inputTokens / 1e6) * mInfo.pricing.input + (st.outputTokens / 1e6) * mInfo.pricing.output
      : null;
    accumulateStepIntoModelMap(perModel, st, mInfo, stepCost);
    accumulateStepIntoCongestion(congestionAcc, st, mInfo, st.createdAtMs);
    trendItems.push({
      tMs: st.createdAtMs,
      tokens: st.inputTokens + st.outputTokens,
      inputTokens: st.inputTokens,
      cacheReadTokens: 0,
      outputTokens: st.outputTokens,
      thinkingTokens: 0,
      responseTokens: st.outputTokens,
      costUsd: stepCost || 0,
      unpricedCalls: stepCost === null ? 1 : 0,
      mInfo,
      responseModel: st.responseModel,
      modelKey: st.modelKey,
    });
  }

  const breakdown = finalizeModelBreakdownMap(perModel);
  const officialNeons = breakdown.filter((m) => m.label === 'Gemini Neon' || m.label === 'Gemini 4 Neon');
  assert.equal(officialNeons.length, 1, 'Gemini 4 Neon and Gemini Neon must merge into a single row');
  assert.equal(officialNeons[0].label, 'Gemini Neon', 'mixed bucket must prefer unversioned official label');
  assert.equal(officialNeons[0].calls, 2);
  assert.equal(officialNeons[0].costUsd, 9);

  const proxyNeons = breakdown.filter((m) => m.label.includes('ProxyA'));
  assert.equal(proxyNeons.length, 1, 'external channel old + new Neon must merge within their own channel');
  assert.equal(proxyNeons[0].label, 'Gemini Neon · ProxyA');
  assert.equal(proxyNeons[0].calls, 2);

  assert.ok(
    breakdown.some((m) => m.label === 'Gemini 3.8 Flash' && m.calls === 1),
    'numeric version model must stay untouched'
  );

  // 2. Trend series merges mixed old + new Neon inside the same time bucket
  const win = { key: 'today', startMs: nowMs - 3600_000, endMs: nowMs };
  const { trendSeries } = buildUsageTrendSeries(win, win, trendItems, nowMs, t1, t3 + 2000);
  const trendModels = trendSeries.flatMap((b) => b.models || []);
  const trendOfficialNeons = trendModels.filter((m) => m.label === 'Gemini Neon' || m.label === 'Gemini 4 Neon');
  assert.equal(trendOfficialNeons.length, 1, 'mixed Neon steps in same trend bucket must merge into 1 model');
  assert.equal(trendOfficialNeons[0].label, 'Gemini Neon');
  assert.equal(trendOfficialNeons[0].calls, 2);

  // 3. Congestion radar merges models
  const { modelCongestion } = finalizeModelCongestion(congestionAcc);
  const congOfficialNeons = modelCongestion.filter(
    (m) => m.label === 'Gemini Neon' || m.label === 'Gemini 4 Neon'
  );
  assert.equal(congOfficialNeons.length, 1);
  assert.equal(congOfficialNeons[0].label, 'Gemini Neon');
  assert.equal(congOfficialNeons[0].calls, 2);

  // 4. End-to-end backend telemetry payload (full.mjs) merges modelBreakdown + quota calibration keys
  const reset5hIso = new Date(nowMs + 4 * 3600_000).toISOString();
  const h = backendHarness({
    userStatus: {
      name: 'Element Rename User',
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini Neon (High)',
            modelId: 'gemini-neon-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
            quotaInfo: { remainingFraction: 0.8, resetTime: reset5hIso },
          },
          {
            label: 'Gemini Hydrogen (High)',
            modelId: 'gemini-hydrogen-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' },
            quotaInfo: { remainingFraction: 0.8, resetTime: reset5hIso },
          },
        ],
      },
    },
    trajectories: {
      cMix: {
        trajectory: {
          steps: [
            {
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                createdAt: new Date(t1).toISOString(),
                finishedGeneratingAt: new Date(t1 + 4000).toISOString(),
                modelUsage: {
                  model: 'MODEL_PLACEHOLDER_M532',
                  inputTokens: '1000000',
                  cacheReadTokens: '0',
                  outputTokens: '100000',
                },
              },
              plannerResponse: { response: 'old neon' },
            },
            {
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                createdAt: new Date(t2).toISOString(),
                finishedGeneratingAt: new Date(t2 + 4000).toISOString(),
                modelUsage: {
                  model: 'MODEL_PLACEHOLDER_M532',
                  inputTokens: '1000000',
                  cacheReadTokens: '0',
                  outputTokens: '100000',
                },
              },
              plannerResponse: { response: 'new neon' },
            },
          ],
          generatorMetadata: [
            { chatModel: { model: 'MODEL_PLACEHOLDER_M532', modelDisplayName: 'Gemini 4 Neon (XHigh)', timeToFirstToken: '1s', streamingDuration: '3s' }, stepIndices: [0] },
            { chatModel: { model: 'MODEL_PLACEHOLDER_M532', modelDisplayName: 'Gemini Neon (High)', timeToFirstToken: '1s', streamingDuration: '3s' }, stepIndices: [1] },
          ],
        },
      },
    },
    summaries: {
      cMix: {
        summary: 'Element Rename Mix',
        stepCount: 2,
        lastModifiedTime: new Date(t2 + 4000).toISOString(),
      },
    },
  });
  const payload = await h.buildTelemetryPayloadInternal('cMix', false, { range: 'all' });
  const payloadNeons = (payload.modelBreakdown || []).filter(
    (m) => m.label === 'Gemini Neon' || m.label === 'Gemini 4 Neon'
  );
  assert.equal(payloadNeons.length, 1);
  assert.equal(payloadNeons[0].label, 'Gemini Neon');
  assert.equal(payloadNeons[0].calls, 2);

  // 5. CLI usage report merges legacy + new Neon steps into one row
  const cliReport = buildCliUsageReport({
    range: 'all',
    nowMs,
    entries: [
      {
        cascadeId: 'cli-mix-1',
        rootCascadeId: 'cli-mix-1',
        title: 'CLI Mix Session',
        appSource: 'cli',
        steps: [oldNeonStep, newNeonStep, flashStep],
      },
    ],
  });
  const cliNeons = (cliReport.models || []).filter(
    (m) => m.label === 'Gemini Neon' || m.label === 'Gemini 4 Neon'
  );
  assert.equal(cliNeons.length, 1);
  assert.equal(cliNeons[0].label, 'Gemini Neon');
  assert.equal(cliNeons[0].calls, 2);
  assert.equal(cliNeons[0].costUsd, 9);

  // 6. Frontend stepChartMath.getStepModelGroupKey matches backend group keys even for un-upgraded offline steps
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini 4 Neon (XHigh)' }), 'Gemini Neon');
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini Neon (High)' }), 'Gemini Neon');
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini 4 Hydrogen (Medium) [自动压缩]' }), 'Gemini Hydrogen');
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini 4 Carbon (High)' }), 'Gemini Carbon');
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini 4 Neon · ProxyA (High)' }), 'Gemini Neon · ProxyA');
  assert.equal(getStepModelGroupKey({ modelLabel: 'Gemini 3.8 Flash (High)' }), 'Gemini 3.8 Flash');
});

test('Issue #213 + PR #209: sameStableDynamicModelMap compares Map instances and frozen/pre-bucket merges upgrade legacy Gemini 4 labels', () => {
  const mOld = new Map([
    ['MODEL_PLACEHOLDER_M532', { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', quotaInfo: { remainingFraction: 0.9 } }],
  ]);
  const mOldQuotaChanged = new Map([
    ['MODEL_PLACEHOLDER_M532', { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', quotaInfo: { remainingFraction: 0.4 } }],
  ]);
  const mUpgraded = new Map([
    ['MODEL_PLACEHOLDER_M532', { label: 'Gemini Neon (High)', modelId: 'gemini-neon-high', quotaInfo: { remainingFraction: 0.4 } }],
  ]);
  assert.equal(sameStableDynamicModelMap(mOld, mOldQuotaChanged), true, 'Map quotaInfo-only change stays stable');
  assert.equal(sameStableDynamicModelMap(mOld, mUpgraded), false, 'Map label upgrade must invalidate cached snapshots and frozen baselines');
  assert.equal(sameStableDynamicModelMap(new Map(), mUpgraded), false, 'empty vs populated Map must not compare equal');

  const baseMap = new Map();
  const hotMap = new Map();
  const resolver = createStepModelResolver(null);
  const stOld = { modelKey: 'MODEL_PLACEHOLDER_M532', modelDisplayName: 'Gemini 4 Neon (High)', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0, responseTokens: 100 };
  const stNew = { modelKey: 'MODEL_PLACEHOLDER_M532', modelDisplayName: 'Gemini Neon (High)', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0, responseTokens: 100 };
  const oldInfo = resolver(stOld);
  const newInfo = resolver(stNew);
  accumulateStepIntoModelMap(baseMap, stOld, oldInfo, 1.0);
  accumulateStepIntoModelMap(hotMap, stNew, newInfo, 1.0);
  const mergedBreakdown = finalizeModelBreakdownMap(mergeModelStatsMaps(baseMap, hotMap));
  assert.equal(mergedBreakdown.length, 1);
  assert.equal(mergedBreakdown[0].label, 'Gemini Neon', 'mergeModelStatsMaps must upgrade legacy frozen label when hot steps carry canonical label');
  assert.equal(mergedBreakdown[0].calls, 2);

  // Pre-bucket hourly -> daily rollup merges legacy + canonical labels cleanly
  const dayStart = Date.UTC(2026, 11, 20, 0, 0, 0);
  const nowMs = dayStart + 6 * 24 * 3600_000;
  const preAcc = createTrendPreBucketAccumulator('hourly');
  recordTrendPreBucketStep(preAcc, {
    tMs: dayStart + 1 * 3600_000,
    tokens: 1100, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0, responseTokens: 100,
    costUsd: 1, unpricedCalls: 0, mInfo: oldInfo, modelKey: 'MODEL_PLACEHOLDER_M532', responseModel: '',
  });
  recordTrendPreBucketStep(preAcc, {
    tMs: dayStart + 2 * 3600_000,
    tokens: 1100, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0, responseTokens: 100,
    costUsd: 1, unpricedCalls: 0, mInfo: newInfo, modelKey: 'MODEL_PLACEHOLDER_M532', responseModel: '',
  });
  const win7d = { key: '7d', startMs: dayStart, endMs: nowMs };
  const built = buildUsageTrendSeriesFromPreBuckets(win7d, win7d, preAcc, [], nowMs, dayStart + 3600_000, dayStart + 2 * 3600_000);
  const mergedTrendModels = built.trendSeries.flatMap((b) => b.models || []);
  assert.equal(mergedTrendModels.length, 1);
  assert.equal(mergedTrendModels[0].label, 'Gemini Neon', 'pre-bucket merge must upgrade legacy Gemini 4 label');
  assert.equal(mergedTrendModels[0].calls, 2);

  // Frontend fallbackModels memoization must upgrade legacy Gemini 4 step to canonical Gemini step
  const sel = createStepViewSelector();
  const fbGroups = sel.fallbackModels([
    { baseModelLabel: 'Gemini 4 Neon', modelLabel: 'Gemini 4 Neon (High)' },
    { baseModelLabel: 'Gemini Neon', modelLabel: 'Gemini Neon (High)' },
  ]);
  assert.equal(fbGroups.size, 1);
  assert.equal(fbGroups.get('Gemini Neon')?.calls, 2);
  assert.equal(fbGroups.get('Gemini Neon')?.step?.baseModelLabel, 'Gemini Neon');
});
