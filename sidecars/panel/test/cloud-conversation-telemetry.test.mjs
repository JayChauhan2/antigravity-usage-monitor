/** @fileoverview Issue #226: native Antigravity Cloud conversation telemetry regression tests. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { backendHarness } from './backend-harness.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import { extractSwarmMetaFromSteps } from '../backend/metrics/activity.mjs';
import { resolveModelInfo } from '../backend/pricing/model-pricing.mjs';
import { filterClonedTrajectorySteps } from '../backend/scanner/trajectory-steps.mjs';
import {
  mergeCloudSummaries,
  resolveMissingLocalHubSummaryId,
} from '../backend/scanner/local-sources.mjs';
import {
  applyCloudSummariesFrame,
  drainConnectStreamFrames,
  encodeConnectStreamFrame,
  getLocalCloudSummariesSnapshot,
  hasLocalCloudSummariesAuthority,
  resetLocalCloudSummariesState,
  setCloudSummariesStreamOpener,
  stopLocalCloudSummariesStream,
} from '../backend/upstream/endpoints.mjs';
import { lsRuntimeEndpoint } from '../backend/core/environment.mjs';
import { USAGE_SOURCE_LABELS } from '../backend/usage/snapshots.mjs';
import { normalizeSearchAppSource } from '../backend/storage/ledger/search.mjs';
import {
  normalizeCliUsageAppSourceKey,
  normalizeCliUsageSourceFilter,
} from '../backend/cli/usage-dataset.mjs';

function makeConnectEndStreamFrame(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj ?? {}), 'utf8');
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = 2;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function makeMockReadableStreamController() {
  const queued = [];
  let pendingRead = null;
  let closed = false;
  return {
    push(buf) {
      if (closed) return;
      if (pendingRead) {
        const resolve = pendingRead;
        pendingRead = null;
        resolve({ done: false, value: buf });
      } else {
        queued.push(buf);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (pendingRead) {
        const resolve = pendingRead;
        pendingRead = null;
        resolve({ done: true, value: undefined });
      }
    },
    stream: {
      getReader() {
        return {
          read() {
            if (queued.length > 0) {
              return Promise.resolve({ done: false, value: queued.shift() });
            }
            if (closed) return Promise.resolve({ done: true, value: undefined });
            return new Promise((resolve) => {
              pendingRead = resolve;
            });
          },
          releaseLock() {},
        };
      },
    },
  };
}

function makeCloudUserStep(stepIndex, text, createdAt, originCid) {
  return {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt,
      sourceTrajectoryStepInfo: {
        stepIndex,
        cascadeId: originCid,
      },
    },
    userInput: {
      userResponse: text,
      items: [{ text }],
    },
  };
}

function makeCloudModelStep({
  stepIndex,
  createdAt,
  viewableAt,
  finishedAt,
  inputTokens = '4606',
  cacheReadTokens = '26430',
  outputTokens = '3939',
  thinkingOutputTokens = '3656',
  responseOutputTokens = '283',
  originCid = 'v1/default/jetski_remote_agents_3p_devbox/b4acd2ea-d480-4a61-aeab-435605d725df',
  modelName = 'gemini-4-neon-high',
  displayName = 'Gemini Neon (High)',
  maxTokens = 1048576,
  status = 'CORTEX_STEP_STATUS_DONE',
  response = 'Cloud reply',
  toolCalls = [],
}) {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status,
    metadata: {
      createdAt,
      viewableAt,
      startedAt: finishedAt,
      finishedGeneratingAt: finishedAt,
      completedAt: finishedAt,
      generatorModel: 'MODEL_GOOGLE_GEMINI_INTERNAL_BYOM',
      requestedModel: { model: 'MODEL_GOOGLE_GEMINI_INTERNAL_BYOM' },
      modelInfo: {
        maxTokens,
        maxOutputTokens: 262144,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        modelName,
        displayName,
      },
      modelUsage: {
        inputTokens: String(inputTokens),
        cacheReadTokens: String(cacheReadTokens),
        outputTokens: String(outputTokens),
        thinkingOutputTokens: String(thinkingOutputTokens),
        responseOutputTokens: String(responseOutputTokens),
      },
      sourceTrajectoryStepInfo: {
        stepIndex,
        cascadeId: originCid,
      },
    },
    plannerResponse: {
      response,
      thinking: 'Inspecting cloud workspace...',
      toolCalls,
    },
  };
}

test('Connect stream codec splits chunked frames, end-stream errors, and incremental updates/deletes', () => {
  const f1 = encodeConnectStreamFrame({
    updates: {
      'f8359fb2-ef09-4627-a8a2-60a65590c0cd': {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        lastModifiedTime: '2026-12-25T10:00:30Z',
        annotations: { title: 'Cloud inspection' },
      },
    },
  });
  const f2 = makeConnectEndStreamFrame({ error: { code: 'unimplemented', message: 'not supported' } });
  const combined = Buffer.concat([f1, f2]);

  const partA = drainConnectStreamFrames(combined.subarray(0, 7));
  assert.equal(partA.frames.length, 0);
  assert.equal(partA.remainder.length, 7);

  const partB = drainConnectStreamFrames(Buffer.concat([partA.remainder, combined.subarray(7)]));
  assert.equal(partB.frames.length, 2);
  assert.equal(partB.remainder.length, 0);
  assert.equal(partB.frames[0].endStream, false);
  assert.equal(partB.frames[1].endStream, true);
  assert.equal(partB.frames[1].message.error.code, 'unimplemented');

  const state = { summariesByLower: new Map(), summariesObj: {}, revision: 0, lastFrameAtMs: 0 };
  assert.equal(applyCloudSummariesFrame(state, partB.frames[0].message), true);
  assert.equal(state.summariesObj['f8359fb2-ef09-4627-a8a2-60a65590c0cd'].cloud, true);
  const stableRef = state.summariesObj;
  assert.equal(applyCloudSummariesFrame(state, {}), false);
  assert.equal(state.summariesObj, stableRef);

  assert.equal(
    applyCloudSummariesFrame(state, { deletes: ['F8359FB2-EF09-4627-A8A2-60A65590C0CD'] }),
    true
  );
  assert.deepEqual(state.summariesObj, {});

  assert.throws(
    () => drainConnectStreamFrames(Buffer.from([1, 0, 0, 0, 2, 0x7b, 0x7d])),
    /Compressed Connect stream frame/i
  );
  assert.throws(
    () => drainConnectStreamFrames(Buffer.from([0, 0, 0, 1, 0]), 16),
    /exceeds limit/i
  );
});

test('getLocalCloudSummariesSnapshot streams updates, resets on account switch, and trips circuit breaker on unimplemented', async () => {
  const prevAddr = lsRuntimeEndpoint.addr;
  const prevBaseUrl = lsRuntimeEndpoint.baseUrl;
  const prevCsrf = lsRuntimeEndpoint.csrfToken;
  try {
    resetLocalCloudSummariesState();
    lsRuntimeEndpoint.addr = '127.0.0.1:39447';
    lsRuntimeEndpoint.baseUrl = 'http://127.0.0.1:39447';
    lsRuntimeEndpoint.csrfToken = 'tok-1';

    let openCount = 0;
    let ctrl = null;
    setCloudSummariesStreamOpener(async (url, token, bodyFrame, signal) => {
      openCount += 1;
      assert.equal(url, 'http://127.0.0.1:39447');
      assert.equal(token, 'tok-1');
      const decodedReq = drainConnectStreamFrames(bodyFrame);
      assert.deepEqual(decodedReq.frames[0].message, { backend: 2 });
      ctrl = makeMockReadableStreamController();
      signal.addEventListener('abort', () => ctrl.close(), { once: true });
      queueMicrotask(() => {
        ctrl.push(
          encodeConnectStreamFrame({
            updates: {
              'f8359fb2-ef09-4627-a8a2-60a65590c0cd': {
                status: 'CASCADE_RUN_STATUS_IDLE',
                lastModifiedTime: '2026-12-25T10:05:45Z',
                cloud: true,
              },
            },
          })
        );
      });
      return { ok: true, status: 200, body: ctrl.stream };
    });

    const snap1 = await getLocalCloudSummariesSnapshot({ accountName: 'user-a@example.com' });
    assert.equal(openCount, 1);
    assert.equal(hasLocalCloudSummariesAuthority(), true);
    assert.equal(snap1['f8359fb2-ef09-4627-a8a2-60a65590c0cd'].cloud, true);

    // Subsequent call reuses existing open stream without re-opening
    const snap2 = await getLocalCloudSummariesSnapshot({ accountName: 'user-a@example.com' });
    assert.equal(openCount, 1);
    assert.equal(snap2, snap1);

    // Account switch resets old snapshot and opens fresh stream
    const snap3 = await getLocalCloudSummariesSnapshot({ accountName: 'user-b@example.com' });
    assert.equal(openCount, 2);
    assert.ok(snap3['f8359fb2-ef09-4627-a8a2-60a65590c0cd']);

    // Signed out stops stream and clears snapshot
    const snapOut = await getLocalCloudSummariesSnapshot({ signedOut: true });
    assert.deepEqual(snapOut, {});
    assert.equal(hasLocalCloudSummariesAuthority(), false);

    // HTTP 501 / unimplemented trips permanent circuit breaker for current baseUrl
    resetLocalCloudSummariesState();
    let unimplCalls = 0;
    setCloudSummariesStreamOpener(async () => {
      unimplCalls += 1;
      return { ok: false, status: 501, text: async () => 'unimplemented' };
    });
    await getLocalCloudSummariesSnapshot({ accountName: 'user-a@example.com' });
    await getLocalCloudSummariesSnapshot({ accountName: 'user-a@example.com' });
    assert.equal(unimplCalls, 1);
  } finally {
    setCloudSummariesStreamOpener(null);
    resetLocalCloudSummariesState();
    lsRuntimeEndpoint.addr = prevAddr;
    lsRuntimeEndpoint.baseUrl = prevBaseUrl;
    lsRuntimeEndpoint.csrfToken = prevCsrf;
  }
});

test('mergeCloudSummaries preserves zero-copy identity on empty cloud map and skips Hub probe for known cloud ID', () => {
  const localBase = {
    '11111111-1111-4111-8111-111111111111': {
      summary: 'Local chat',
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepCount: 5,
    },
  };
  assert.equal(mergeCloudSummaries(localBase, {}), localBase);
  assert.equal(mergeCloudSummaries(localBase, null), localBase);

  const cloudId = 'f8359fb2-ef09-4627-a8a2-60a65590c0cd';
  const cloudMap = {
    [cloudId]: {
      annotations: { title: 'Cloud project run' },
      status: 'CASCADE_RUN_STATUS_RUNNING',
      lastModifiedTime: '2026-12-25T10:05:45Z',
      cloud: true,
    },
    // Same ID as local non-cloud entry must never clobber local summary
    '11111111-1111-4111-8111-111111111111': {
      summary: 'Should not overwrite local',
      cloud: true,
    },
  };
  const merged = mergeCloudSummaries(localBase, cloudMap);
  assert.equal(merged['11111111-1111-4111-8111-111111111111'].summary, 'Local chat');
  assert.equal(merged[cloudId].cloud, true);
  assert.equal(merged[cloudId].status, 'CASCADE_RUN_STATUS_RUNNING');

  const localSummaries = { available: true, byId: new Map() };
  assert.equal(
    resolveMissingLocalHubSummaryId(false, localSummaries, cloudId, false, Date.now(), cloudMap),
    ''
  );
  assert.equal(
    resolveMissingLocalHubSummaryId(false, localSummaries, cloudId, false, Date.now(), {}),
    cloudId
  );
});

test('cloud step modelInfo overrides MODEL_GOOGLE_GEMINI_INTERNAL_BYOM, keeps strict TTFT invariant, and exempts devbox origin URI from clone filter', () => {
  const cloudCid = 'f8359fb2-ef09-4627-a8a2-60a65590c0cd';
  const rawSteps = [
    makeCloudUserStep(
      0,
      'Inspect cloud environment',
      '2026-12-25T10:00:21.587Z',
      'v1/default/jetski_remote_agents_3p_devbox/b4acd2ea-d480-4a61-aeab-435605d725df'
    ),
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: '2026-12-25T10:00:21.699Z',
      viewableAt: '2026-12-25T10:00:25.825Z',
      finishedAt: '2026-12-25T10:00:56.758Z',
      inputTokens: '4606',
      cacheReadTokens: '26430',
      outputTokens: '3939',
      thinkingOutputTokens: '3656',
      responseOutputTokens: '283',
    }),
    // Foreign local UUID cloned step must STILL be stripped!
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-12-24T09:00:00Z',
        finishedGeneratingAt: '2026-12-24T09:00:05Z',
        sourceTrajectoryStepInfo: {
          stepIndex: 0,
          cascadeId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        },
        modelUsage: { inputTokens: '999', outputTokens: '111' },
      },
    },
  ];

  const filtered = filterClonedTrajectorySteps(rawSteps, [{ stepIndices: [1] }], cloudCid);
  assert.equal(filtered.steps.length, 2, 'devbox origin URI steps retained while foreign UUID clone stripped');

  const parsed = extractModelSteps(filtered.steps, filtered.generatorMeta);
  assert.equal(parsed.length, 1);
  const st = parsed[0];
  assert.equal(st.modelKey, 'gemini-4-neon-high');
  assert.equal(st.modelSource, 'metadata.modelInfo.modelName');
  assert.equal(st.responseModel, 'gemini-4-neon-high');
  assert.equal(st.modelDisplayName, 'Gemini Neon (High)');
  assert.equal(st.apiProvider, 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(st.maxContextBudgetTokens, 1048576);
  assert.equal(st.reportedContextLimitTokens, 1048576);
  assert.equal(st.inputTokens, 4606);
  assert.equal(st.cacheReadTokens, 26430);
  assert.equal(st.outputTokens, 3939);
  assert.equal(st.thinkingTokens, 3656);
  assert.equal(st.responseTokens, 283);
  assert.equal(st.ttftSec, null, 'strict TTFT invariant: never substitute viewableDelaySec');
  assert.ok(Math.abs(st.viewableDelaySec - 4.126) < 0.01);
  assert.ok(Math.abs(st.totalDurationSec - 35.059) < 0.01);
  assert.ok(Math.abs(st.totalTokPerSec - 3939 / 35.059) < 0.1);

  const mInfo = resolveModelInfo(
    st.modelKey,
    new Map(),
    st.apiProvider,
    st.modelDisplayName,
    st.responseModel
  );
  assert.equal(mInfo.label, 'Gemini Neon (High)');
  assert.equal(mInfo.family, 'Gemini');
  assert.equal(mInfo.billingChannel, 'official');
  assert.ok(mInfo.pricing && mInfo.pricing.input === 3 && mInfo.pricing.output === 15);
});

test('end-to-end cloud main + dashless hex subagents fetch via GetCascadeTrajectorySteps, cache without re-fetch loops, support incremental tail & 501 fallback', async () => {
  const mainCid = 'f8359fb2-ef09-4627-a8a2-60a65590c0cd';
  const sub1Cid = '6ff48677b34896ccc8e7e83898b995f0';
  const sub2Cid = '48fa73413dbf4e581ca0c38b2f810b5c';
  const fallbackCloudCid = '99999999-8888-4777-8666-555555555555';
  const devboxOrigin = 'v1/default/jetski_remote_agents_3p_devbox/b4acd2ea-d480-4a61-aeab-435605d725df';

  const nowMs = Date.now();
  const isoAt = (offsetSec) => new Date(nowMs - offsetSec * 1000).toISOString();

  // Build 18 raw steps (6 model steps) so incremental cursor kicks in on update!
  const mainSteps = [makeCloudUserStep(0, 'Run cloud environment check', isoAt(300), devboxOrigin)];
  for (let k = 1; k <= 5; k += 1) {
    mainSteps.push(
      makeCloudModelStep({
        stepIndex: mainSteps.length,
        createdAt: isoAt(290 - k * 30),
        viewableAt: isoAt(288 - k * 30),
        finishedAt: isoAt(280 - k * 30),
        inputTokens: '4000',
        cacheReadTokens: '20000',
        outputTokens: '500',
        thinkingOutputTokens: '400',
        responseOutputTokens: '100',
        originCid: devboxOrigin,
      })
    );
    mainSteps.push({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: isoAt(279 - k * 30),
        sourceTrajectoryStepInfo: { stepIndex: mainSteps.length, cascadeId: devboxOrigin },
      },
    });
    mainSteps.push({
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: isoAt(278 - k * 30),
        sourceTrajectoryStepInfo: { stepIndex: mainSteps.length, cascadeId: devboxOrigin },
      },
    });
  }
  mainSteps.push(
    makeCloudModelStep({
      stepIndex: mainSteps.length,
      createdAt: isoAt(90),
      viewableAt: isoAt(87),
      finishedAt: isoAt(80),
      inputTokens: '4606',
      cacheReadTokens: '26430',
      outputTokens: '3939',
      thinkingOutputTokens: '3656',
      responseOutputTokens: '283',
      originCid: devboxOrigin,
    })
  );

  const sub1Steps = [
    makeCloudUserStep(0, 'Check python and git', isoAt(200), sub1Cid),
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(195),
      viewableAt: isoAt(192),
      finishedAt: isoAt(188),
      inputTokens: '12000',
      cacheReadTokens: '10000',
      outputTokens: '282',
      thinkingOutputTokens: '212',
      responseOutputTokens: '70',
      originCid: sub1Cid,
    }),
  ];
  const sub2Steps = [
    makeCloudUserStep(0, 'Inspect swarm board', isoAt(150), sub2Cid),
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(145),
      viewableAt: isoAt(143),
      finishedAt: isoAt(140),
      inputTokens: '8000',
      cacheReadTokens: '5000',
      outputTokens: '300',
      thinkingOutputTokens: '200',
      responseOutputTokens: '100',
      originCid: sub2Cid,
    }),
  ];
  const fallbackSteps = [
    makeCloudUserStep(0, 'Legacy 501 cloud fallback', isoAt(120), devboxOrigin),
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(115),
      viewableAt: isoAt(113),
      finishedAt: isoAt(108),
      inputTokens: '1000',
      cacheReadTokens: '2000',
      outputTokens: '400',
      thinkingOutputTokens: '300',
      responseOutputTokens: '100',
      originCid: devboxOrigin,
    }),
  ];

  let cloudStreamCtrl = null;
  const h = backendHarness({
    userStatus: { email: 'cloudtester@example.com' },
    summaries: {
      // Non-cloud-marked summary whose GetCascadeTrajectory returns 501 cloudproxy
      [fallbackCloudCid]: {
        summary: '501 self-healed cloud chat',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 0,
        lastModifiedTime: isoAt(100),
      },
    },
    trajectories: {
      [mainCid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
      [sub1Cid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
      [sub2Cid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
      [fallbackCloudCid]: {
        _httpStatus: 501,
        _errorText: 'unimplemented: cloudproxy: GetConversation: unimplemented',
      },
    },
    trajectorySteps: {
      [mainCid]: mainSteps,
      [sub1Cid]: sub1Steps,
      [sub2Cid]: sub2Steps,
      [fallbackCloudCid]: fallbackSteps,
    },
    trajectoryGenMeta: {
      [mainCid]: mainSteps.map((_, idx) => ({ stepIndices: [idx] })),
      [sub1Cid]: sub1Steps.map((_, idx) => ({ stepIndices: [idx] })),
      [sub2Cid]: sub2Steps.map((_, idx) => ({ stepIndices: [idx] })),
      [fallbackCloudCid]: fallbackSteps.map((_, idx) => ({ stepIndices: [idx] })),
    },
  });

  try {
    h.setCloudSummariesStreamOpener(async (_url, _token, _frame, signal) => {
      cloudStreamCtrl = makeMockReadableStreamController();
      signal.addEventListener('abort', () => cloudStreamCtrl.close(), { once: true });
      queueMicrotask(() => {
        cloudStreamCtrl.push(
          encodeConnectStreamFrame({
            updates: {
              [mainCid]: {
                lastModifiedTime: isoAt(75),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(305),
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/antigravity' }],
                annotations: { title: 'Perform lightweight environment inspection' },
                trajectoryMetadata: { projectId: 'outside-of-project' },
                cloud: true,
              },
              [sub1Cid]: {
                summary: '只读工具链核对子代理',
                lastModifiedTime: isoAt(75),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(205),
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/antigravity' }],
                trajectoryMetadata: {
                  parentConversationId: mainCid,
                  rootConversationId: mainCid,
                  subagentSpec: { typeName: 'self', role: '只读工具链核对子代理' },
                },
                cloud: true,
              },
              [sub2Cid]: {
                summary: 'inspector',
                lastModifiedTime: isoAt(75),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(155),
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/antigravity' }],
                trajectoryMetadata: {
                  parentConversationId: mainCid,
                  rootConversationId: mainCid,
                  subagentSpec: { role: 'inspector' },
                },
                cloud: true,
              },
            },
          })
        );
      });
      return { ok: true, status: 200, body: cloudStreamCtrl.stream };
    });

    // Poll 1: initial full cloud load
    const payload1 = await h.buildTelemetryPayloadInternal(mainCid, false, { range: '7d' });

    // Cloud entries must skip GetCascadeTrajectory directly and use GetCascadeTrajectorySteps
    assert.equal(
      h.state.calls.filter((c) => c.method === 'GetCascadeTrajectory' && c.body.cascadeId === mainCid).length,
      0
    );
    assert.ok(
      h.state.calls.some((c) => c.method === 'GetCascadeTrajectorySteps' && c.body.cascadeId === mainCid)
    );
    assert.ok(
      h.state.calls.some((c) => c.method === 'GetCascadeTrajectorySteps' && c.body.cascadeId === sub1Cid)
    );
    assert.ok(
      h.state.calls.some((c) => c.method === 'GetCascadeTrajectorySteps' && c.body.cascadeId === fallbackCloudCid),
      '501 cloudproxy entry self-healed via GetCascadeTrajectorySteps'
    );

    // Cloud main conversation is selected and attaches both dashless 32-char hex subagents
    assert.equal(payload1.activeConversation.cascadeId, mainCid);
    assert.equal(payload1.activeConversation.title, 'Perform lightweight environment inspection');
    assert.equal(payload1.activeConversation.hasSubagents, true);
    assert.equal(payload1.activeConversation.agents.length, 3);
    assert.equal(payload1.activeConversation.aggregated.stepCount, 8, '6 main + 1 sub1 + 1 sub2');

    // Cloud subagents are NOT promoted to top-level roots
    assert.equal(
      payload1.conversations.some((c) => c.cascadeId === sub1Cid || c.cascadeId === sub2Cid),
      false
    );
    const mainConvView = payload1.conversations.find((c) => c.cascadeId === mainCid);
    assert.ok(mainConvView);
    assert.equal(mainConvView.subagentCount, 2);

    // Sources breakdown & topConversations tag Antigravity Cloud
    const cloudSourceRow = payload1.consumption.sourcesBreakdown.find(
      (s) => s.name === 'Antigravity Cloud'
    );
    assert.ok(cloudSourceRow, 'sourcesBreakdown contains Antigravity Cloud');
    assert.equal(cloudSourceRow.calls, 9, '6 main + 1 sub1 + 1 sub2 + 1 fallback501');
    const topMain = payload1.consumption.topConversations.find((c) => c.cascadeId === mainCid);
    assert.ok(topMain);
    assert.equal(topMain.sourceName, 'Antigravity Cloud');
    assert.equal(topMain.calls, 8);

    // Poll 2: unchanged idle cloud signatures must trigger ZERO GetCascadeTrajectorySteps calls
    const stepsCallsBeforePoll2 = h.state.calls.filter(
      (c) => c.method === 'GetCascadeTrajectorySteps'
    ).length;
    await h.buildTelemetryPayloadInternal(mainCid, false, { range: '7d' });
    const stepsCallsAfterPoll2 = h.state.calls.filter(
      (c) => c.method === 'GetCascadeTrajectorySteps'
    ).length;
    assert.equal(stepsCallsAfterPoll2, stepsCallsBeforePoll2, 'no infinite re-fetch loop on idle cloud sessions');

    // Poll 3: append a new model step to mainCid & push cloud stream update -> incremental stepOffset fetch!
    mainSteps.push(
      makeCloudModelStep({
        stepIndex: mainSteps.length,
        createdAt: isoAt(20),
        viewableAt: isoAt(18),
        finishedAt: isoAt(12),
        inputTokens: '5000',
        cacheReadTokens: '30000',
        outputTokens: '600',
        thinkingOutputTokens: '450',
        responseOutputTokens: '150',
        originCid: devboxOrigin,
      })
    );
    cloudStreamCtrl.push(
      encodeConnectStreamFrame({
        updates: {
          [mainCid]: {
            lastModifiedTime: isoAt(10),
            status: 'CASCADE_RUN_STATUS_IDLE',
            createdTime: isoAt(305),
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/antigravity' }],
            annotations: { title: 'Perform lightweight environment inspection' },
            trajectoryMetadata: { projectId: 'outside-of-project' },
            cloud: true,
          },
        },
      })
    );
    await new Promise((r) => setTimeout(r, 20));

    const payload3 = await h.buildTelemetryPayloadInternal(mainCid, false, { range: '7d' });
    const incCalls = h.state.calls.filter(
      (c) =>
        c.method === 'GetCascadeTrajectorySteps' &&
        c.body.cascadeId === mainCid &&
        Number(c.body.stepOffset) > 0
    );
    assert.ok(incCalls.length >= 1, 'appended cloud step fetched incrementally via stepOffset > 0');
    assert.equal(payload3.activeConversation.aggregated.stepCount, 9, '7 main + 1 sub1 + 1 sub2');
  } finally {
    h.stopLocalCloudSummariesStream();
    h.resetLocalCloudSummariesState();
  }
});

test('USAGE_SOURCE_LABELS, FTS search, and CLI usage filters recognize cloud source', () => {
  assert.equal(USAGE_SOURCE_LABELS.cloud, 'Antigravity Cloud');
  assert.equal(normalizeSearchAppSource('cloud'), 'cloud');
  assert.equal(normalizeSearchAppSource('cloud', { allowAll: true }), 'cloud');
  assert.equal(normalizeCliUsageSourceFilter('cloud'), 'cloud');
  assert.equal(normalizeCliUsageAppSourceKey('cloud'), 'cloud');
});

test('cloud swarm workers are classified as swarm workers (not normal subagents) from stepRenderInfo & worker board messages', async () => {
  const mainCid = 'b4acd2ea-d480-4a61-aeab-435605d725df';
  const sub1Cid = '6ff48677b34896ccc8e7e83898b995f0';
  const workerCid = '48fa73413dbf4e581ca0c38b2f810b5c';
  const devboxOrigin = `v1/default/jetski_remote_agents_3p_devbox/${mainCid}`;
  const nowMs = Date.now();
  const isoAt = (offsetSec) => new Date(nowMs - offsetSec * 1000).toISOString();

  const mainSteps = [
    makeCloudUserStep(0, 'Start cloud swarm check', isoAt(120), devboxOrigin),
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(115),
      viewableAt: isoAt(112),
      finishedAt: isoAt(105),
      originCid: devboxOrigin,
    }),
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: isoAt(100),
        completedAt: isoAt(100),
        toolCall: { id: 'call_title', name: 'swarm' },
        sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: devboxOrigin },
      },
      generic: {
        result: {
          stepRenderInfo: {
            titlePrefix: 'Titled',
            titleParts: [{ text: 'swarm "轻量环境巡检蜂群"' }],
          },
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: isoAt(99),
        completedAt: isoAt(99),
        toolCall: { id: 'call_spawn', name: 'swarm' },
        sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: devboxOrigin },
      },
      generic: {
        result: {
          stepRenderInfo: {
            titlePrefix: 'Spawned',
            titleParts: [{ text: 'worker @inspector' }],
            contentBlocks: [
              {
                agent: {
                  conversationId: workerCid,
                  title: 'inspector',
                  subtitle: 'Gemini Neon (High)',
                },
              },
            ],
          },
        },
      },
    },
  ];

  const sub1Steps = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: isoAt(110), sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: sub1Cid } },
      systemMessage: { message: '你是一个纯只读环境巡检子代理，严禁修改文件。' },
    },
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(108),
      viewableAt: isoAt(106),
      finishedAt: isoAt(102),
      originCid: sub1Cid,
    }),
  ];

  const workerSteps = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: isoAt(98), sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: workerCid } },
      systemMessage: {
        message: `[Message] sender=${devboxOrigin} content=You have just started. Your assignment (recorded on the board as #1 for @inspector):\n请巡检环境`,
      },
    },
    makeCloudModelStep({
      stepIndex: 1,
      createdAt: isoAt(96),
      viewableAt: isoAt(94),
      finishedAt: isoAt(90),
      originCid: workerCid,
    }),
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: isoAt(88),
        completedAt: isoAt(88),
        toolCall: { id: 'call_wait', name: 'swarm_wait' },
        sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: workerCid },
      },
      generic: { result: { stepRenderInfo: { titlePrefix: 'Waiting', titleParts: [{ text: 'for @mentions after #2' }] } } },
    },
  ];

  // Unit-check extractSwarmMetaFromSteps directly
  const mainMeta = extractSwarmMetaFromSteps(mainSteps);
  assert.equal(mainMeta?.title, '轻量环境巡检蜂群');
  assert.equal(mainMeta?.workerMembers?.[workerCid], 'inspector');
  assert.equal(extractSwarmMetaFromSteps(sub1Steps), null);
  const workerMeta = extractSwarmMetaFromSteps(workerSteps);
  assert.equal(workerMeta?.selfMemberName, 'inspector');
  assert.equal(workerMeta?.isWorkerSteps, true);

  let streamCtrl = null;
  const h = backendHarness({
    userStatus: { email: 'cloudswarm@example.com' },
    trajectories: {
      [mainCid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
      [sub1Cid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
      [workerCid]: { _httpStatus: 501, _errorText: 'cloudproxy: GetConversation: unimplemented' },
    },
    trajectorySteps: {
      [mainCid]: mainSteps,
      [sub1Cid]: sub1Steps,
      [workerCid]: workerSteps,
    },
    trajectoryGenMeta: {
      [mainCid]: mainSteps.map((_, idx) => ({ stepIndices: [idx] })),
      [sub1Cid]: sub1Steps.map((_, idx) => ({ stepIndices: [idx] })),
      [workerCid]: workerSteps.map((_, idx) => ({ stepIndices: [idx] })),
    },
  });

  try {
    h.setCloudSummariesStreamOpener(async (_u, _t, _f, signal) => {
      streamCtrl = makeMockReadableStreamController();
      signal.addEventListener('abort', () => streamCtrl.close(), { once: true });
      queueMicrotask(() => {
        streamCtrl.push(
          encodeConnectStreamFrame({
            updates: {
              [mainCid]: {
                lastModifiedTime: isoAt(80),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(125),
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/antigravity' }],
                annotations: { title: 'Perform lightweight environment inspection' },
                cloud: true,
              },
              [sub1Cid]: {
                summary: '只读工具链核对子代理',
                lastModifiedTime: isoAt(80),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(110),
                trajectoryMetadata: {
                  parentConversationId: mainCid,
                  rootConversationId: mainCid,
                  subagentSpec: { typeName: 'self', role: '只读工具链核对子代理' },
                },
                cloud: true,
              },
              [workerCid]: {
                summary: 'inspector',
                lastModifiedTime: isoAt(80),
                status: 'CASCADE_RUN_STATUS_IDLE',
                createdTime: isoAt(98),
                trajectoryMetadata: {
                  parentConversationId: mainCid,
                  rootConversationId: mainCid,
                  subagentSpec: { role: 'inspector' },
                },
                cloud: true,
              },
            },
          })
        );
      });
      return { ok: true, status: 200, body: streamCtrl.stream };
    });

    const payload = await h.buildTelemetryPayloadInternal(mainCid, false, { range: '7d' });
    const convView = payload.conversations.find((c) => c.cascadeId === mainCid);
    assert.ok(convView);
    assert.equal(convView.swarmTitle, '轻量环境巡检蜂群');
    assert.equal(convView.swarmCount, 1);
    assert.equal(convView.normalSubagentCount, 1);

    const sub1Agent = payload.activeConversation.agents.find((a) => a.cascadeId === sub1Cid);
    const workerAgent = payload.activeConversation.agents.find((a) => a.cascadeId === workerCid);
    assert.ok(sub1Agent && workerAgent);
    assert.equal(sub1Agent.agentKind, 'subagent');
    assert.equal(sub1Agent.badgeText, '子1');
    assert.equal(workerAgent.agentKind, 'swarm_worker');
    assert.equal(workerAgent.badgeText, '蜂1');
    assert.equal(workerAgent.role, '@inspector');
    assert.equal(workerAgent.swarmState, 'waiting');
  } finally {
    h.stopLocalCloudSummariesStream();
    h.resetLocalCloudSummariesState();
  }
});
