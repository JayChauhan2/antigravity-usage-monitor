import './isolated-telemetry-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_CONSUMPTION_COMPUTE_FLAGS,
  resolveConsumptionComputeFlags,
} from '../shared/settings-normalization.mjs';
import { MEASUREMENT_VERSION } from '../backend/metrics/measurement.mjs';
import { createStepModelResolver } from '../backend/pricing/model-pricing.mjs';
import {
  clearLocalDirListingMemos,
  convDirListingMemo,
  scanLocalConversationFiles,
} from '../backend/scanner/local-sources.mjs';
import { CONVERSATIONS_DIR } from '../backend/core/environment.mjs';
import {
  getCachedTrajectory,
  removeCachedTrajectory,
  setCachedTrajectory,
} from '../backend/storage/cache/local-store.mjs';
import { dehydrateStepForColdMemory } from '../backend/storage/ledger/codec.mjs';
import { createUsageBucket } from '../backend/usage/calculation.mjs';
import { aggregateMultiWindowUsage, mergeUsagePoolCycleResults } from '../backend/usage/full.mjs';
import {
  aggregateSelectedWindowUsage,
  computeStepAccountingDigest,
  createTrendPreBucketAccumulator,
  recordTrendPreBucketStep,
} from '../backend/usage/selected.mjs';
import {
  clearUsageAggregatorMemo,
  createWindowBoundaryTracker,
  finalizeMergedTopConversations,
  finalizeMergedTopWorkspaces,
  finalizeMergedUsageBucket,
  lastFrozenUsageBaselinesByEndpoint,
  lastUsageSnapshotsByEndpoint,
  mergeWindowBoundaryTrackers,
  recordStepWindowBoundaries,
  sameWindowBounds,
} from '../backend/usage/snapshots.mjs';

function makeRichStep(idx, createdAtMs, overrides = {}) {
  return {
    stepIndex: idx,
    createdAtMs,
    isCompactionStep: false,
    isComplete: true,
    speedSampleEligible: idx % 5 !== 0,
    hasVisibleText: true,
    hasToolCalls: idx % 2 === 0,
    modelKey: idx % 2 === 0 ? 'MODEL_PLACEHOLDER_M535' : 'MODEL_PLACEHOLDER_M35',
    responseModel: idx % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-4-6',
    apiProvider: '',
    modelDisplayName: idx % 2 === 0 ? 'Gemini 4 Neon' : 'Claude Sonnet 4.6',
    modelSource: 'official',
    modelIdentityVersion: 2,
    inputTokens: 1000 + (idx % 300),
    cacheReadTokens: 12000 + (idx % 2000),
    outputTokens: 300 + (idx % 150),
    thinkingTokens: 100 + (idx % 50),
    responseTokens: 200 + (idx % 100),
    totalDurationSec: 2.5 + (idx % 4) * 0.5,
    totalTokPerSec: 90 + (idx % 25),
    nativeTtftSec: 1.0 + (idx % 3) * 0.25,
    speedReason: idx % 5 === 0 ? 'short_sample' : 'ok',
    measurementVersion: MEASUREMENT_VERSION,
    ...overrides,
  };
}

function makeModelInputs(overrides = {}) {
  return {
    catalogRevision: 1,
    phaseEpoch: 0,
    dynamicModelMap: new Map(),
    runtimeBillingMode: 'official',
    cliBillingMode: 'official',
    hasOfficialSubscriptionBuckets: true,
    externalChannelBindings: null,
    externalChannelBindingsSig: '',
    consumptionFlags: ALL_CONSUMPTION_COMPUTE_FLAGS,
    ...overrides,
  };
}

test('O(1) window boundary tracker matches exact crossings and keeps clamped compaction/in-flight steps stable', () => {
  const baseWindows = [
    { key: '24h', label: '近 24 小时', startMs: 1000, endMs: 5000 },
    { key: '5h', label: '当前 5h 周期', startMs: 3000, endMs: 5000 },
    { key: '__pool__:recentSubagent', startMs: 2000, endMs: 5000 },
  ];
  const t1 = createWindowBoundaryTracker(baseWindows, 5000);
  const t2 = createWindowBoundaryTracker(baseWindows, 5000);
  recordStepWindowBoundaries(t1, 900, 900, 0);
  recordStepWindowBoundaries(t1, 1200, 2950, 0);
  recordStepWindowBoundaries(t2, 4000, 3500, 0);
  recordStepWindowBoundaries(t2, 6000, 6200, 0);

  const merged = mergeWindowBoundaryTrackers(t1, t2);
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1200, endMs: 5999 },
      { key: '5h', label: '当前 5h 周期', startMs: 3500, endMs: 6199 },
      { key: '__pool__:recentSubagent', startMs: 2950, endMs: 6199 },
    ], merged, 5999),
    true
  );
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1201, endMs: 5500 },
      { key: '5h', label: '当前 5h 周期', startMs: 3000, endMs: 5500 },
      { key: '__pool__:recentSubagent', startMs: 2500, endMs: 5500 },
    ], merged, 5500),
    false
  );
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1000, endMs: 6000 },
      { key: '5h', label: '当前 5h 周期', startMs: 3000, endMs: 5500 },
      { key: '__pool__:recentSubagent', startMs: 2500, endMs: 5500 },
    ], merged, 6000),
    false
  );
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 900, endMs: 5000 },
      { key: '5h', label: '当前 5h 周期', startMs: 3000, endMs: 5000 },
      { key: '__pool__:recentSubagent', startMs: 2000, endMs: 5000 },
    ], merged, 5000),
    false
  );
  assert.equal(
    sameWindowBounds(
      [baseWindows[1]],
      [{ key: '5h', label: '当前 5h 周期', startMs: 3400, endMs: 6100 }],
      merged,
      6100,
      baseWindows
    ),
    true
  );

  // Clamped quota step (e.g. compaction settling until 185000): rolling endMs advances must stay O(1) hit
  // until a window's startMs actually passes min(nextNowMs, clampedRawEndMs)
  const clamped = createWindowBoundaryTracker(baseWindows, 5000);
  recordStepWindowBoundaries(clamped, 4900, 5000, 185_000);
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1100, endMs: 5500 },
      { key: '5h', label: '当前 5h 周期', startMs: 3100, endMs: 5500 },
      { key: '__pool__:recentSubagent', startMs: 2500, endMs: 5500 },
    ], clamped, 5500),
    true
  );
  // Still inside window even 170s later when rolling startMs < 185000
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1100, endMs: 175_000 },
      { key: '5h', label: '当前 5h 周期', startMs: 3100, endMs: 175_000 },
      { key: '__pool__:recentSubagent', startMs: 172_000, endMs: 175_000 },
    ], clamped, 175_000),
    true
  );
  // Once rolling startMs crosses past rawEndMs (185000), boundary crossing is detected accurately
  assert.equal(
    sameWindowBounds(baseWindows, [
      { key: '24h', label: '近 24 小时', startMs: 1100, endMs: 189_000 },
      { key: '5h', label: '当前 5h 周期', startMs: 3100, endMs: 189_000 },
      { key: '__pool__:recentSubagent', startMs: 186_000, endMs: 189_000 },
    ], clamped, 189_000),
    false
  );
  // Clock rollback or non-rolling endMs falls back cleanly (null)
  assert.equal(sameWindowBounds(baseWindows, baseWindows, clamped, 4000), null);
  assert.equal(sameWindowBounds(baseWindows, baseWindows, clamped, 6000), null);
});

test('expired rate limits leave cached congestion without changing billed usage', (t) => {
  const cid = '33333333-3333-4333-8333-000000000099';
  const base = new Date(2026, 11, 18, 15, 20).getTime();
  let now = base;
  t.mock.method(Date, 'now', () => now);
  t.after(() => {
    removeCachedTrajectory(cid);
    clearUsageAggregatorMemo();
  });
  const modelInputs = makeModelInputs();
  const args = { modelInputs, resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap) };
  for (const [range, hours] of [['24h', 24], ['5h', 5]]) {
    const failed = makeRichStep(0, base - hours * 3600_000, {
      isFailedAttemptStep: true, isComplete: false, totalDurationSec: 30,
      anomaly: { count: 1, primaryKind: 'rate_limit', severity: 'danger', kinds: { rate_limit: 1 } },
    });
    setCachedTrajectory(cid, { appSource: 'standalone', steps: [failed, makeRichStep(2, base - 60_000)] });
    for (const aggregate of [aggregateMultiWindowUsage, aggregateSelectedWindowUsage]) {
      clearUsageAggregatorMemo();
      now = base;
      if (aggregate === aggregateSelectedWindowUsage) aggregateMultiWindowUsage(args);
      const read = () => aggregate({ ...args, filterOpts: { range } });
      const first = read();
      assert.equal(first.modelCongestion[0].rateLimitCount, 1);
      now += 2000;
      const next = read();
      assert.equal(next.modelCongestion[0].rateLimitCount, 0, aggregate.name + ' ' + range);
      assert.equal(next.finalizedSelectedAccount.calls, 1);
      assert.deepEqual(next.finalizedSelectedAccount, first.finalizedSelectedAccount);
    }
  }
});

test('compaction and clamped in-flight steps do not thrash range caches or bump usageRevision across 3-min 2s polling', () => {
  const baseNow = new Date(2026, 11, 18, 15, 0, 0, 0).getTime();
  const origDateNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;

  const cid = '33333333-3333-4333-8333-000000000001';
  try {
    clearUsageAggregatorMemo();
    setCachedTrajectory(cid, {
      title: 'Compaction Active Conv',
      appSource: 'standalone',
      accountName: 'tester@example.com',
      workspaceUri: 'file:///repo/ws-compact',
      lastModifiedMs: baseNow - 5_000,
      steps: [
        makeRichStep(0, baseNow - 20 * 60_000),
        // In-flight long step clamped at nowMs (rawEndMs = baseNow + 290s)
        makeRichStep(1, baseNow - 10_000, { totalDurationSec: 300, isComplete: false }),
        // Context compaction step without subsequent step (rawEndMs = baseNow + 175s)
        makeRichStep(2, baseNow - 5_000, { isCompactionStep: true, totalDurationSec: null }),
      ],
    });

    const fixed5hReset = baseNow + 2 * 3600_000;
    const fixedWkReset = baseNow + 3 * 86400_000; // 4d elapsed (> 72h daily trend, avoids crossing 72h threshold on tick 1)
    const quotaPoolsMap = new Map([
      ['Gemini', { poolKey: 'Gemini', poolLabel: 'Gemini', resetTime: new Date(fixed5hReset).toISOString(), weeklyResetTime: new Date(fixedWkReset).toISOString() }],
    ]);
    const modelInputs = makeModelInputs();
    const sharedParams = {
      cycleAnchors: { fiveHourResetMs: fixed5hReset, weeklyResetMs: fixedWkReset },
      isCustomWeeklyMode: false,
      currentAccountName: 'tester@example.com',
      activeCascadeId: cid,
      activeFamilyCascadeIds: null,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap,
      modelInputs,
      endpoint: null,
    };

    const firstAll = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' } });
    const first7d = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: '7d' } });
    const firstSelCycle = aggregateSelectedWindowUsage({ ...sharedParams, filterOpts: { range: 'cycle' } });
    const firstSel5h = aggregateSelectedWindowUsage({ ...sharedParams, filterOpts: { range: '5h' } });
    const initialRev = firstAll.usageRevision;
    assert.equal(first7d.usageRevision, initialRev);
    assert.equal(firstSelCycle.usageRevision, initialRev);
    assert.equal(firstSel5h.usageRevision, initialRev);

    const snap = lastUsageSnapshotsByEndpoint.get('local');
    assert.equal(snap.ranges.size, 2);
    assert.equal(snap.selectedRanges.size, 2);

    // Simulate 85 consecutive 2s polls (170 seconds) during the 3-minute compaction settle window:
    // neither full ranges nor selectedRanges may be cleared, usageRevision must stay flat,
    // and recent10m.lastActivityMs must advance in lockstep with uncached full aggregation (P1-4).
    for (let tick = 1; tick <= 85; tick++) {
      fakeNow = baseNow + tick * 2_000;
      const pollAll = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' } });
      const pollSel = aggregateSelectedWindowUsage({ ...sharedParams, filterOpts: { range: 'cycle' } });
      assert.equal(pollAll.usageRevision, initialRev, `usageRevision must not bump at tick ${tick}`);
      assert.equal(pollSel.usageRevision, initialRev, `selected usageRevision must not bump at tick ${tick}`);
      assert.equal(snap.ranges.size, 2, `ranges cache must stay intact at tick ${tick}`);
      assert.equal(snap.selectedRanges.size, 2, `selectedRanges cache must stay intact at tick ${tick}`);
      if (tick === 1 || tick === 45 || tick === 85) {
        const pollRef = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' }, modelInputs: null });
        assert.equal(
          pollAll.poolCycleStats.get('Gemini').recent10m.lastActivityMs,
          pollRef.poolCycleStats.get('Gemini').recent10m.lastActivityMs,
          `clamped lastActivityMs must match uncached pass at tick ${tick}`
        );
      }
    }

    // Without subagents, advancing past 3m (360s) must NOT falsely trigger __pool__:recentSubagent invalidation (P2-4);
    // once past recent10m (rawEndMs + 600s = baseNow + 890s for the 300s in-flight step), invalidation fires cleanly.
    fakeNow = baseNow + 360_000;
    const after3mNoSubagent = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' } });
    assert.equal(after3mNoSubagent.usageRevision, initialRev, 'root-only conv must not spuriously fire recentSubagent boundary');

    fakeNow = baseNow + 900_000;
    const afterLeave = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' } });
    const afterLeaveRef = aggregateMultiWindowUsage({ ...sharedParams, filterOpts: { range: 'all' }, modelInputs: null });
    assert.ok(afterLeave.usageRevision > initialRev, 'usageRevision must bump once step truly crosses recent10m window');
    assert.deepEqual(afterLeave.finalizedPresets, afterLeaveRef.finalizedPresets);
    assert.deepEqual(afterLeave.poolCycleStats, afterLeaveRef.poolCycleStats);
  } finally {
    Date.now = origDateNow;
    removeCachedTrajectory(cid);
    clearUsageAggregatorMemo();
  }
});

test('zero-clone bucket, top-conversations, and top-workspaces merges deduplicate overlapping IDs', () => {
  const b1 = createUsageBucket();
  b1.calls = 5; b1.inputTokens = 100; b1.cacheReadTokens = 300; b1.totalTokens = 450; b1.costUsd = 1.25;
  b1.conversationsSet.add('cid-shared');
  b1.conversationsSet.add('cid-old');

  const b2 = createUsageBucket();
  b2.calls = 2; b2.inputTokens = 50; b2.cacheReadTokens = 50; b2.totalTokens = 120; b2.costUsd = 0.75;
  b2.conversationsSet.add('cid-shared');
  b2.conversationsSet.add('cid-new');

  const fin = finalizeMergedUsageBucket(b1, b2);
  assert.equal(fin.calls, 7);
  assert.equal(fin.conversationsCount, 3);
  assert.equal(fin.costUsd, 2);
  assert.equal(fin.cacheHitPct, 70);

  const baseConvs = new Map([
    ['root-a', { cascadeId: 'root-a', title: 'Root A', appSource: 'standalone', sourceName: 'Antigravity App', calls: 10, inputTokens: 1000, cacheReadTokens: 0, responseTokens: 100, thinkingTokens: 0, totalTokens: 1100, costUsd: 5, unpricedCalls: 0, lastTimestampMs: 1000, perModelStats: new Map() }],
    ['root-b', { cascadeId: 'root-b', title: 'Root B', appSource: 'standalone', sourceName: 'Antigravity App', calls: 1, inputTokens: 100, cacheReadTokens: 0, responseTokens: 10, thinkingTokens: 0, totalTokens: 110, costUsd: 1, unpricedCalls: 0, lastTimestampMs: 900, perModelStats: new Map() }],
  ]);
  const hotConvs = new Map([
    ['root-b', { cascadeId: 'root-b', title: '', appSource: 'standalone', sourceName: 'Antigravity App', calls: 20, inputTokens: 5000, cacheReadTokens: 0, responseTokens: 500, thinkingTokens: 0, totalTokens: 5500, costUsd: 10, unpricedCalls: 0, lastTimestampMs: 5000, perModelStats: new Map() }],
  ]);
  const topConvs = finalizeMergedTopConversations(baseConvs, ['root-a'], hotConvs, 2);
  assert.equal(topConvs[0].cascadeId, 'root-b');
  assert.equal(topConvs[0].calls, 21);
  assert.equal(topConvs[0].title, 'Root B');
  assert.equal(topConvs[0].lastTimestampMs, 5000);

  const baseWs = new Map([
    ['ws-1', { workspaceKey: 'ws-1', label: 'WS1', workspacePath: '/ws1', isUnbound: false, sessionIds: new Set(['c1', 'c2']), calls: 4, inputTokens: 400, cacheReadTokens: 600, responseTokens: 100, thinkingTokens: 0, totalTokens: 1100, costUsd: 2, unpricedCalls: 0, lastTimestampMs: 1000, latestCascadeId: 'c2', perModelStats: new Map() }],
  ]);
  const hotWs = new Map([
    ['ws-1', { workspaceKey: 'ws-1', label: 'WS1', workspacePath: '/ws1', isUnbound: false, sessionIds: new Set(['c2', 'c3']), calls: 2, inputTokens: 200, cacheReadTokens: 200, responseTokens: 50, thinkingTokens: 0, totalTokens: 450, costUsd: 1, unpricedCalls: 0, lastTimestampMs: 3000, latestCascadeId: 'c3', perModelStats: new Map() }],
  ]);
  const topWs = finalizeMergedTopWorkspaces(baseWs, hotWs, 5);
  assert.equal(topWs.length, 1);
  assert.equal(topWs[0].sessionCount, 3);
  assert.equal(topWs[0].latestCascadeId, 'c3');

  const singlePoolMap = new Map([
    ['Gemini', {
      b5h: b1, bWk: b1, pricedTokens5h: 450, pricedTokensWk: 450,
      modelCosts5h: new Map([['G4', 1.25]]), modelCostsWk: new Map([['G4', 1.25]]),
      modelTokens5h: new Map([['G4', 450]]), modelTokensWk: new Map([['G4', 450]]),
      lastActivityMs: 2000, recent10mSessions: new Map([['cid-old', { costUsd: 1.25 }]]),
    }],
  ]);
  const mergedSingle = mergeUsagePoolCycleResults(singlePoolMap, null);
  assert.equal(mergedSingle.poolCycleStats.get('Gemini').cycle5h.calls, 5);
  assert.equal(mergedSingle.poolCycleStats.get('Gemini').exactCost5hUsd, 1.25);
});

test('frozen baseline + zero-strong-ref partial freezing matches uncached full pass across ranges, dehydration, flags, subagents, and tampering', () => {
  const baseNow = new Date(2026, 11, 18, 15, 0, 0, 0).getTime();
  const origDateNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;

  const createdIds = [];
  try {
    for (let c = 0; c < 30; c++) {
      const cid = `11111111-1111-4111-8111-${String(c + 1).padStart(12, '0')}`;
      createdIds.push(cid);
      const startT = baseNow - (30 + c * 6) * 3600_000;
      const steps = Array.from({ length: 12 }, (_, s) => makeRichStep(s, startT + s * 60_000));
      setCachedTrajectory(cid, {
        title: `Old Conv ${c}`,
        appSource: c % 3 === 0 ? 'cli' : 'standalone',
        accountName: 'tester@example.com',
        workspaceUri: `file:///repo/ws-${c % 4}`,
        lastModifiedMs: steps[steps.length - 1].createdAtMs,
        steps,
      });
    }

    const megaCid = '22222222-2222-4222-8222-000000000001';
    createdIds.push(megaCid);
    const heavyPayloadSentinel = { heavyText: 'H'.repeat(4096) };
    const megaSteps = [];
    for (let s = 0; s < 120; s++) {
      const tMs = Math.floor(baseNow - 72 * 3600_000 + ((72 * 3600_000 - 15_000) * s) / 119);
      const isCompactionStep = s === 40 || s === 118;
      megaSteps.push(makeRichStep(s, tMs, {
        isCompactionStep,
        totalDurationSec: isCompactionStep ? null : 3.0,
        detailBlob: heavyPayloadSentinel,
      }));
    }
    const heavyStepWeakRef = new WeakRef(megaSteps[10]);
    setCachedTrajectory(megaCid, {
      title: 'Mega Active Conv',
      appSource: 'standalone',
      accountName: 'tester@example.com',
      workspaceUri: 'file:///repo/ws-0',
      lastModifiedMs: megaSteps[megaSteps.length - 1].createdAtMs,
      steps: megaSteps,
    });

    // Subagents sharing rootConversationId (verifies v1.6.5 rawCascadeId & 3-min subagent concurrency alignment)
    const subRecentCid = '22222222-2222-4222-8222-000000000002';
    const subOlderCid = '22222222-2222-4222-8222-000000000003';
    createdIds.push(subRecentCid, subOlderCid);
    setCachedTrajectory(subRecentCid, {
      title: 'Subagent Recent',
      rootConversationId: megaCid,
      parentConversationId: megaCid,
      appSource: 'standalone',
      accountName: 'tester@example.com',
      workspaceUri: 'file:///repo/ws-0',
      lastModifiedMs: baseNow - 60_000,
      steps: [makeRichStep(0, baseNow - 60_000)],
    });
    setCachedTrajectory(subOlderCid, {
      title: 'Subagent Older 5m',
      rootConversationId: megaCid,
      parentConversationId: megaCid,
      appSource: 'standalone',
      accountName: 'tester@example.com',
      workspaceUri: 'file:///repo/ws-0',
      lastModifiedMs: baseNow - 5 * 60_000,
      steps: [makeRichStep(0, baseNow - 5 * 60_000)],
    });

    const fixed5hReset = baseNow + 2 * 3600_000;
    const fixedWkReset = baseNow + 4 * 86400_000;
    const quotaPoolsMap = new Map([
      ['Gemini', { poolKey: 'Gemini', poolLabel: 'Gemini', resetTime: new Date(fixed5hReset).toISOString(), weeklyResetTime: new Date(fixedWkReset).toISOString() }],
      ['Claude & GPT', { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', resetTime: new Date(fixed5hReset).toISOString(), weeklyResetTime: new Date(fixedWkReset).toISOString() }],
    ]);
    const modelInputs = makeModelInputs();

    const runAgg = (range, opts = {}) =>
      aggregateMultiWindowUsage({
        filterOpts: { range },
        cycleAnchors: opts.cycleAnchors || { fiveHourResetMs: fixed5hReset, weeklyResetMs: fixedWkReset },
        isCustomWeeklyMode: false,
        currentAccountName: 'tester@example.com',
        activeCascadeId: opts.activeCascadeId ?? megaCid,
        activeFamilyCascadeIds: opts.activeFamilyCascadeIds ?? new Set([megaCid, subRecentCid, subOlderCid]),
        resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
        quotaPoolsMap: opts.quotaPoolsMap ?? quotaPoolsMap,
        modelInputs: opts.uncached ? null : (opts.modelInputs || modelInputs),
        endpoint: null,
      });

    for (const range of ['7d', 'all', '24h', 'today', '5h', 'cycle']) {
      clearUsageAggregatorMemo();
      fakeNow = baseNow;
      const coldOpt = runAgg(range);
      const coldRef = runAgg(range, { uncached: true });
      assert.deepEqual(coldOpt.finalizedPresets, coldRef.finalizedPresets, `cold presets ${range}`);
      assert.deepEqual(coldOpt.finalizedSelectedAccount, coldRef.finalizedSelectedAccount, `cold selected ${range}`);
      assert.deepEqual(coldOpt.finalizedSelectedSession, coldRef.finalizedSelectedSession, `cold session ${range}`);
      assert.deepEqual(coldOpt.monthlySeries, coldRef.monthlySeries, `cold monthly ${range}`);
      assert.deepEqual(coldOpt.trendSeries, coldRef.trendSeries, `cold trend ${range}`);
      assert.deepEqual(coldOpt.topConversations, coldRef.topConversations, `cold topConvs ${range}`);
      assert.deepEqual(coldOpt.topWorkspaces, coldRef.topWorkspaces, `cold topWs ${range}`);
      assert.deepEqual(coldOpt.modelBreakdown, coldRef.modelBreakdown, `cold models ${range}`);
      assert.deepEqual(coldOpt.poolCycleStats, coldRef.poolCycleStats, `cold pools ${range}`);

      const fb = lastFrozenUsageBaselinesByEndpoint.get('local')?.get(range);
      assert.ok(fb && fb.frozenCount === 30, `expected 30 frozen convs for ${range}`);
      assert.equal(fb.partialCount, 1, `expected mega conv partially frozen for ${range}`);

      // Verify zero strong step references in partialById (cold-session LRU GC safety)
      const pRec = fb.partialById.get(megaCid);
      assert.ok(pRec, 'partial record must exist');
      assert.equal('frozenRefs' in pRec, false, 'partialById must never store strong frozenRefs array');
      assert.ok(Array.isArray(pRec.frozenRanges) && pRec.frozenRanges.length >= 2 && pRec.frozenRanges.length <= 16);

      fakeNow += 30_000;
      const entry = getCachedTrajectory(megaCid);
      const nextSteps = [...entry.steps, makeRichStep(entry.steps.length, fakeNow - 100)];
      setCachedTrajectory(megaCid, { ...entry, steps: nextSteps, lastModifiedMs: fakeNow - 100 });

      const warmOpt = runAgg(range);
      const warmRef = runAgg(range, { uncached: true });
      assert.equal(
        lastFrozenUsageBaselinesByEndpoint.get('local')?.get(range),
        fb,
        `frozenBase must be reused on +1 step for ${range}`
      );
      assert.deepEqual(warmOpt.finalizedPresets, warmRef.finalizedPresets, `warm presets ${range}`);
      assert.deepEqual(warmOpt.finalizedSelectedAccount, warmRef.finalizedSelectedAccount, `warm selected ${range}`);
      assert.deepEqual(warmOpt.monthlySeries, warmRef.monthlySeries, `warm monthly ${range}`);
      assert.deepEqual(warmOpt.trendSeries, warmRef.trendSeries, `warm trend ${range}`);
      assert.deepEqual(warmOpt.modelBreakdown, warmRef.modelBreakdown, `warm models ${range}`);
      assert.deepEqual(warmOpt.poolCycleStats, warmRef.poolCycleStats, `warm pools ${range}`);

      setCachedTrajectory(megaCid, { ...entry, steps: megaSteps, lastModifiedMs: megaSteps[megaSteps.length - 1].createdAtMs });
    }

    // Fresh 5h cycle (< 2h elapsed, minute-level trend slots) must pick 'raw' mode and reuse frozenBase without thrashing
    clearUsageAggregatorMemo();
    fakeNow = baseNow;
    const fresh5hReset = baseNow + (4 * 60 + 50) * 60_000; // only 10m into 5h cycle
    const freshPools = new Map([
      ['Gemini', { poolKey: 'Gemini', poolLabel: 'Gemini', resetTime: new Date(fresh5hReset).toISOString(), weeklyResetTime: new Date(fixedWkReset).toISOString() }],
    ]);
    const fresh5hOpt = runAgg('5h', { cycleAnchors: { fiveHourResetMs: fresh5hReset, weeklyResetMs: fixedWkReset }, quotaPoolsMap: freshPools });
    const fresh5hRef = runAgg('5h', { cycleAnchors: { fiveHourResetMs: fresh5hReset, weeklyResetMs: fixedWkReset }, quotaPoolsMap: freshPools, uncached: true });
    assert.deepEqual(fresh5hOpt.trendSeries, fresh5hRef.trendSeries, 'fresh 5h minute-level trend must match');
    assert.equal(lastFrozenUsageBaselinesByEndpoint.get('local')?.get('5h')?.trendPreBucketAcc?.mode, 'raw');

    // v1.6.5 consumptionFlags gating: disabling modules skips unused structures and switching flags rebuilds cleanly
    clearUsageAggregatorMemo();
    fakeNow = baseNow;
    const slimFlags = resolveConsumptionComputeFlags({ consumptionModules: ['overview'] });
    const slimInputs = makeModelInputs({ consumptionFlags: slimFlags });
    const slimOpt = runAgg('all', { modelInputs: slimInputs });
    const slimRef = runAgg('all', { uncached: true, modelInputs: slimInputs });
    assert.deepEqual(slimOpt.monthlySeries, []);
    assert.deepEqual(slimOpt.trendSeries, []);
    assert.deepEqual(slimOpt.sourcesBreakdown, []);
    assert.deepEqual(slimOpt.modelCongestion, []);
    assert.deepEqual(slimOpt.finalizedSelectedAccount, slimRef.finalizedSelectedAccount);
    const fbSlim = lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all');
    assert.ok(fbSlim && fbSlim.trendPreBucketAcc === null && fbSlim.finalizedMonths === null);
    // Turning all modules back on must invalidate slim frozenBase and produce full results
    const fullAfterSlim = runAgg('all', { modelInputs });
    const fullRef = runAgg('all', { uncached: true });
    assert.notEqual(lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all'), fbSlim);
    assert.deepEqual(fullAfterSlim.monthlySeries, fullRef.monthlySeries);
    assert.deepEqual(fullAfterSlim.trendSeries, fullRef.trendSeries);
    assert.deepEqual(fullAfterSlim.sourcesBreakdown, fullRef.sourcesBreakdown);
    assert.deepEqual(fullAfterSlim.modelCongestion, fullRef.modelCongestion);

    // Cold-session dehydration via dehydrateStepForColdMemory + appending 1 step must preserve identical accounting digest & reuse frozenBase
    const fbBeforeDehydrate = lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all');
    const megaCurEntry = getCachedTrajectory(megaCid);
    const origStepDigest = computeStepAccountingDigest(megaCurEntry.steps[10]);
    const dehydratedStep10 = dehydrateStepForColdMemory(megaCurEntry.steps[10]);
    assert.deepEqual(computeStepAccountingDigest(dehydratedStep10), origStepDigest, 'dehydrated slim step must yield identical canonical digest');
    assert.equal('detailBlob' in dehydratedStep10, false);

    const dehydratedSteps = [
      ...megaCurEntry.steps.map((st) => dehydrateStepForColdMemory(st)),
      makeRichStep(megaCurEntry.steps.length, fakeNow + 5_000),
    ];
    fakeNow += 5_000;
    setCachedTrajectory(megaCid, { ...megaCurEntry, steps: dehydratedSteps, lastModifiedMs: fakeNow });
    const afterDehydrate = runAgg('all');
    const afterDehydrateRef = runAgg('all', { uncached: true });
    assert.equal(
      lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all'),
      fbBeforeDehydrate,
      'dehydrated slim steps + 1 new step must reuse frozenBase with zero strong refs'
    );
    assert.deepEqual(afterDehydrate.finalizedSelectedAccount, afterDehydrateRef.finalizedSelectedAccount);
    assert.deepEqual(afterDehydrate.modelBreakdown, afterDehydrateRef.modelBreakdown);

    // Deep object-graph audit: no baseline may strongly retain heavy detailBlob or original megaSteps[10]
    const heavyRef = heavyStepWeakRef.deref();
    const visited = new Set();
    const stack = [fbBeforeDehydrate];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || visited.has(node)) continue;
      visited.add(node);
      assert.notEqual(node, heavyPayloadSentinel, 'frozenBase must not strongly retain step detail payload');
      if (heavyRef) assert.notEqual(node, heavyRef, 'frozenBase must not strongly retain original step object');
      if (node instanceof Map) {
        for (const [k, v] of node.entries()) { stack.push(k, v); }
      } else if (node instanceof Set) {
        for (const v of node.values()) stack.push(v);
      } else if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) stack.push(node[i]);
      } else if (!(node instanceof WeakRef)) {
        for (const v of Object.values(node)) stack.push(v);
      }
    }

    // Modifying a frozen conversation's workspace must invalidate & rebuild frozenBase
    const oldCid = '11111111-1111-4111-8111-000000000001';
    const oldEntry = getCachedTrajectory(oldCid);
    setCachedTrajectory(oldCid, { ...oldEntry, workspaceUri: 'file:///repo/ws-renamed' });
    const afterWs = runAgg('all');
    const fbAfterWs = lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all');
    assert.notEqual(fbAfterWs, fbBeforeDehydrate, 'changing a frozen conversation workspace must rebuild frozenBase');
    assert.ok(afterWs.topWorkspaces.some((w) => w.workspacePath.includes('ws-renamed')));

    // Mutating an existing frozen prefix step inside the partially-frozen mega-conv must invalidate & rebuild
    const megaAfterWs = getCachedTrajectory(megaCid);
    const tamperedSteps = megaAfterWs.steps.slice();
    tamperedSteps[5] = { ...tamperedSteps[5], inputTokens: tamperedSteps[5].inputTokens + 9999 };
    setCachedTrajectory(megaCid, { ...megaAfterWs, steps: tamperedSteps });
    const afterTamper = runAgg('all');
    const afterTamperRef = runAgg('all', { uncached: true });
    assert.notEqual(
      lastFrozenUsageBaselinesByEndpoint.get('local')?.get('all'),
      fbAfterWs,
      'mutating a frozen prefix step must rebuild frozenBase'
    );
    assert.deepEqual(afterTamper.finalizedSelectedAccount, afterTamperRef.finalizedSelectedAccount);
  } finally {
    Date.now = origDateNow;
    for (const id of createdIds) removeCachedTrajectory(id);
    clearUsageAggregatorMemo();
  }
});

test('cold-session dehydration allows V8 GC to reclaim heavy step objects while frozenBase stays cached (when --expose-gc enabled)', async () => {
  const baseNow = new Date(2026, 11, 18, 16, 0, 0, 0).getTime();
  const origDateNow = Date.now;
  Date.now = () => baseNow;

  const createdIds = [];
  const megaCid = '44444444-4444-4444-8444-000000000001';
  try {
    clearUsageAggregatorMemo();
    for (let c = 0; c < 18; c++) {
      const cid = `44444444-4444-4444-8444-${String(c + 10).padStart(12, '0')}`;
      createdIds.push(cid);
      const startT = baseNow - (48 + c * 4) * 3600_000;
      setCachedTrajectory(cid, {
        title: `GC Old ${c}`,
        appSource: 'standalone',
        accountName: 'tester@example.com',
        workspaceUri: 'file:///repo/gc',
        lastModifiedMs: startT + 60_000,
        steps: [makeRichStep(0, startT)],
      });
    }
    createdIds.push(megaCid);

    const seedHeavyMega = () => {
      const heavySteps = [];
      for (let s = 0; s < 80; s++) {
        const tMs = Math.floor(baseNow - 48 * 3600_000 + ((48 * 3600_000 - 10_000) * s) / 79);
        heavySteps.push(makeRichStep(s, tMs, { heavyDetail: `payload-${s}-${'x'.repeat(2048)}` }));
      }
      setCachedTrajectory(megaCid, {
        title: 'GC Mega',
        appSource: 'standalone',
        accountName: 'tester@example.com',
        workspaceUri: 'file:///repo/gc',
        lastModifiedMs: heavySteps[heavySteps.length - 1].createdAtMs,
        steps: heavySteps,
      });
      return new WeakRef(heavySteps[5]);
    };
    const weakStepRef = seedHeavyMega();

    const modelInputs = makeModelInputs();
    const run = (range) =>
      aggregateMultiWindowUsage({
        filterOpts: { range },
        cycleAnchors: {},
        isCustomWeeklyMode: false,
        currentAccountName: 'tester@example.com',
        activeCascadeId: megaCid,
        resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
        modelInputs,
        endpoint: null,
      });

    // Build all 4 range baselines simultaneously
    for (const r of ['all', '7d', '24h', '30d']) run(r);
    const epBaselines = lastFrozenUsageBaselinesByEndpoint.get('local');
    assert.equal(epBaselines.size, 4);
    for (const fb of epBaselines.values()) {
      assert.equal(fb.partialCount, 1);
    }

    // Dehydrate the mega conversation to slim cold steps inside a nested scope so no local retains old steps
    (() => {
      const cur = getCachedTrajectory(megaCid);
      setCachedTrajectory(megaCid, {
        ...cur,
        steps: cur.steps.map((st) => dehydrateStepForColdMemory(st)),
      });
    })();

    if (typeof globalThis.gc === 'function') {
      // Yield macrotasks so V8 runs ClearKeptObjects() on WeakRef targets before synchronous major GC
      for (let pass = 0; pass < 3 && weakStepRef.deref() !== undefined; pass++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        globalThis.gc({ type: 'major', execution: 'sync' });
      }
      assert.equal(
        weakStepRef.deref(),
        undefined,
        'original heavy step object must be garbage-collected after cold dehydration even with 4 active frozenBases'
      );
    }
  } finally {
    Date.now = origDateNow;
    for (const id of createdIds) removeCachedTrajectory(id);
    clearUsageAggregatorMemo();
  }
});

test('scanLocalConversationFiles caches settled conversation dir listings and invalidates on mtime change or clear', () => {
  mkdirSync(CONVERSATIONS_DIR, { recursive: true });
  clearLocalDirListingMemos();
  const cid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
  const cid2 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002';
  writeFileSync(join(CONVERSATIONS_DIR, `${cid1}.db`), 'db1');
  const oldSec = (Date.now() - 5000) / 1000;
  utimesSync(CONVERSATIONS_DIR, oldSec, oldSec);

  const first = scanLocalConversationFiles();
  assert.equal(first.map.has(cid1), true);
  assert.equal(first.map.has(cid2), false);
  assert.equal(convDirListingMemo.has(CONVERSATIONS_DIR), true);

  writeFileSync(join(CONVERSATIONS_DIR, `${cid2}.db`), 'db2');
  const second = scanLocalConversationFiles();
  assert.equal(second.map.has(cid1), true);
  assert.equal(second.map.has(cid2), true);

  clearLocalDirListingMemos();
  assert.equal(convDirListingMemo.size, 0);
});

test('review regressions: pool order swap, cachedFull per-pool cycle reset, explicit official billingChannel, undefined anomaly keys, and DST-safe hourly pre-bucketing', () => {
  const baseNow = new Date(2026, 11, 18, 15, 0, 0, 0).getTime();
  const origDateNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;

  const createdIds = [];
  try {
    clearUsageAggregatorMemo();
    for (let c = 0; c < 18; c++) {
      const cid = `55555555-5555-4555-8555-${String(c + 1).padStart(12, '0')}`;
      createdIds.push(cid);
      const t = c === 0 ? baseNow - 3 * 3600_000 : baseNow - (48 + c * 3) * 3600_000;
      setCachedTrajectory(cid, {
        title: `PoolOrder ${c}`,
        appSource: 'standalone',
        accountName: 'tester@example.com',
        workspaceUri: 'file:///repo/po',
        lastModifiedMs: t,
        steps: [makeRichStep(0, t)], // idx 0 => Gemini
      });
    }
    const hotCid = '55555555-5555-4555-8555-000000000099';
    createdIds.push(hotCid);
    setCachedTrajectory(hotCid, {
      title: 'Hot Conv',
      appSource: 'standalone',
      accountName: 'tester@example.com',
      workspaceUri: 'file:///repo/po',
      lastModifiedMs: baseNow - 60_000,
      steps: [makeRichStep(1, baseNow - 60_000)],
    });

    const wkResetClaude = baseNow + 3 * 86400_000;
    const wkResetGeminiBefore = baseNow + 3 * 86400_000;
    const fiveHBefore = baseNow + 1 * 3600_000; // start5h = baseNow - 4h (includes -3h step)
    const fiveHAfter = baseNow + 4 * 3600_000;  // start5h = baseNow - 1h (excludes -3h step)
    const modelInputs = makeModelInputs();

    const makePools = (order, gem5h = fiveHBefore, gemWk = wkResetGeminiBefore) => {
      const gem = { poolKey: 'Gemini', poolLabel: 'Gemini', resetTime: new Date(gem5h).toISOString(), weeklyResetTime: new Date(gemWk).toISOString() };
      const cla = { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', resetTime: new Date(baseNow + 3 * 3600_000).toISOString(), weeklyResetTime: new Date(wkResetClaude).toISOString() };
      return new Map(order === 'gc' ? [['Gemini', gem], ['Claude & GPT', cla]] : [['Claude & GPT', cla], ['Gemini', gem]]);
    };

    // P1-1: swapping quotaPoolsMap key order must not corrupt merged windowBounds
    aggregateMultiWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('gc'),
      modelInputs,
    });
    // Append +1 hot step with swapped pool order
    fakeNow += 5_000;
    const hotCur = getCachedTrajectory(hotCid);
    setCachedTrajectory(hotCid, { ...hotCur, steps: [...hotCur.steps, makeRichStep(1, fakeNow - 100)] });
    aggregateMultiWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('cg'),
      modelInputs,
    });
    // Now advance Gemini 5h cycle past the -3h step: cached call MUST invalidate and match uncached
    fakeNow += 2_000;
    const r3Cached = aggregateMultiWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('cg', fiveHAfter),
      modelInputs,
    });
    const r3Ref = aggregateMultiWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('cg', fiveHAfter),
      modelInputs: null,
    });
    assert.equal(r3Cached.poolCycleStats.get('Gemini').cycle5h.calls, r3Ref.poolCycleStats.get('Gemini').cycle5h.calls);

    // P1-2: aggregateSelectedWindowUsage('cycle') hitting cachedFull must detect single-pool weekly reset
    clearUsageAggregatorMemo();
    fakeNow = baseNow;
    aggregateMultiWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('gc', fiveHBefore, wkResetGeminiBefore),
      modelInputs,
    });
    // Advance ONLY Gemini weeklyResetTime so Gemini startWkMs moves past the -3h step while cycleAnchors.weeklyResetMs stays unchanged
    const gemWkResetNew = fakeNow + (7 * 24 - 1) * 3600_000; // startWk = fakeNow - 1h
    const selCached = aggregateSelectedWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('gc', fiveHBefore, gemWkResetNew),
      modelInputs,
    });
    const selRef = aggregateSelectedWindowUsage({
      filterOpts: { range: 'cycle' },
      cycleAnchors: { fiveHourResetMs: fiveHBefore, weeklyResetMs: wkResetClaude },
      currentAccountName: 'tester@example.com',
      activeCascadeId: hotCid,
      resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
      quotaPoolsMap: makePools('gc', fiveHBefore, gemWkResetNew),
      modelInputs: null,
    });
    assert.equal(selCached.finalizedSelectedAccount.calls, selRef.finalizedSelectedAccount.calls);

    // P1-3: explicit billingChannel: 'official' vs omitted undefined MUST produce distinct digests
    const stepOfficial = makeRichStep(0, baseNow - 3600_000, { billingChannel: 'official' });
    const stepOmitted = dehydrateStepForColdMemory(stepOfficial);
    assert.notDeepEqual(
      computeStepAccountingDigest(stepOfficial),
      computeStepAccountingDigest(stepOmitted),
      'explicit official billingChannel must not collide with undefined after dehydration'
    );

    // P2-2: anomaly objects with explicit undefined keys must match JSON-roundtripped anomaly digests
    const stepUndefAnom = makeRichStep(0, baseNow - 3600_000, { anomaly: { count: 1, primaryKind: 'timeout', extra: undefined } });
    const stepCleanAnom = makeRichStep(0, baseNow - 3600_000, { anomaly: JSON.parse(JSON.stringify(stepUndefAnom.anomaly)) });
    assert.deepEqual(computeStepAccountingDigest(stepUndefAnom), computeStepAccountingDigest(stepCleanAnom));

    // P2-3: hourly pre-bucketing uses exact UTC arithmetic rather than wall-clock setMinutes (DST fall-back safe)
    const acc = createTrendPreBucketAccumulator('hourly');
    const tFirst = Date.UTC(2026, 10, 1, 5, 30, 0);  // 2026-11-01 01:30 EDT (UTC-4)
    const tSecond = Date.UTC(2026, 10, 1, 6, 30, 0); // 2026-11-01 01:30 EST (UTC-5)
    recordTrendPreBucketStep(acc, { tMs: tFirst, tokens: 100, costUsd: 0.1, unpricedCalls: 0 });
    recordTrendPreBucketStep(acc, { tMs: tSecond, tokens: 200, costUsd: 0.2, unpricedCalls: 0 });
    assert.equal(acc.buckets.size, 2, 'two distinct UTC hours must never collapse into one hourly pre-bucket');
  } finally {
    Date.now = origDateNow;
    for (const id of createdIds) removeCachedTrajectory(id);
    clearUsageAggregatorMemo();
  }
});
