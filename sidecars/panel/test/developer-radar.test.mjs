import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';
import {
  countDeveloperExperimentOverrides,
  getActiveDeveloperExperimentOverrides,
  hasActiveDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../shared/settings-normalization.mjs';
import {
  clearHostBundleFingerprintMemo,
  inspectHostBundleFingerprint,
  inspectLsBinaryBuffer,
} from '../backend/host/bundle-fingerprint.mjs';
import {
  createCloudCodeProxyController,
  rewriteFetchAvailableModelsPayload,
} from '../backend/bridge/cloudcode-proxy.mjs';
import {
  diffDeveloperRadarSnapshots,
  markDeveloperRadarReportsRead,
  resetDeveloperRadarRuntimeMemo,
  runDeveloperRadarScan,
} from '../backend/bridge/hot-update-radar.mjs';

function buildZipEntryBuffer(entryName, contentText, crc = 0x1234abcd) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const rawBuf = Buffer.from(contentText, 'utf8');
  const compBuf = deflateRawSync(rawBuf);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(8, 8); // deflate
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt32LE(crc >>> 0, 14);
  header.writeUInt32LE(compBuf.length, 18);
  header.writeUInt32LE(rawBuf.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, nameBuf, compBuf]);
}

test('normalizeDeveloperExperimentOverrides validates types, bounds rules, and gates on developerModeEnabled', () => {
  const normalized = normalizeDeveloperExperimentOverrides({
    '*': {
      unignore: ['checkpoint-variant', 'checkpoint-variant', 'invalid space key'],
      experiments: {
        GLOBAL_BOOL_FLAG: { mode: 'override', valueType: 'bool', value: '1' },
      },
    },
    'gemini-4-carbon-high': {
      unignore: [],
      experiments: {
        CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
          mode: 'override',
          valueType: 'json',
          value: '{\n  "max_token_limit": "900000",\n  "strategy": "SAME"\n}',
        },
        BAD_JSON: {
          mode: 'override',
          valueType: 'json',
          value: '{broken',
        },
        MAX_RETRIES: {
          mode: 'override',
          valueType: 'int',
          value: '5',
        },
        DEPRECATED_EXP: {
          mode: 'delete',
        },
      },
    },
    'empty-model': {
      unignore: [],
      experiments: {},
    },
  });

  assert.deepEqual(normalized['*'].unignore, ['checkpoint-variant']);
  assert.deepEqual(normalized['*'].experiments.GLOBAL_BOOL_FLAG, {
    mode: 'override',
    valueType: 'bool',
    value: 'true',
  });
  assert.equal(
    normalized['gemini-4-carbon-high'].experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.value,
    '{"max_token_limit":"900000","strategy":"SAME"}'
  );
  assert.equal(normalized['gemini-4-carbon-high'].experiments.BAD_JSON, undefined);
  assert.deepEqual(normalized['gemini-4-carbon-high'].experiments.MAX_RETRIES, {
    mode: 'override',
    valueType: 'int',
    value: '5',
  });
  assert.deepEqual(normalized['gemini-4-carbon-high'].experiments.DEPRECATED_EXP, {
    mode: 'delete',
  });
  assert.equal(normalized['empty-model'], undefined);
  assert.equal(countDeveloperExperimentOverrides(normalized), 5);

  assert.equal(
    hasActiveDeveloperExperimentOverrides({
      developerModeEnabled: false,
      developerExperimentOverrides: normalized,
    }),
    false
  );
  assert.deepEqual(
    getActiveDeveloperExperimentOverrides({
      developerModeEnabled: false,
      developerExperimentOverrides: normalized,
    }),
    {}
  );
  assert.equal(
    hasActiveDeveloperExperimentOverrides({
      developerModeEnabled: true,
      riskyFeaturesEnabled: false,
      developerExperimentRiskAccepted: true,
      developerExperimentOverrides: normalized,
    }),
    false
  );
  assert.equal(
    hasActiveDeveloperExperimentOverrides({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      developerExperimentRiskAccepted: false,
      developerExperimentOverrides: normalized,
    }),
    false
  );
  assert.equal(
    hasActiveDeveloperExperimentOverrides({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      developerExperimentRiskAccepted: true,
      developerExperimentOverrides: normalized,
    }),
    true
  );
});

test('bundle-fingerprint scans sliding-window >512KB binaries, embedded JSONC feature flags, and filters app_storage PII', async (t) => {
  clearHostBundleFingerprintMemo();
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-bundle-fp-'));
  t.after(() => {
    clearHostBundleFingerprintMemo();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const lsBinPath = join(tempRoot, 'language_server.exe');
  const ideMainPath = join(tempRoot, 'main.js');
  const appDataDir = join(tempRoot, 'AppData', 'Roaming');
  const appStorageDir = join(appDataDir, 'Antigravity');
  const padding600Kb = Buffer.alloc(600 * 1024, 0x41);
  const fullProject4kJson =
    '{ "project4k": { "title": "Knowledge Work", "description": "Full untruncated JSON string payload exceeding sixty-four chars" } }';
  const embeddedJsonc = Buffer.from(
    `\n{\n  "base": {\n    // comment stripped cleanly\n    "project-4k-mode-copy": ${JSON.stringify(fullProject4kJson)},\n    "agy-featured-plugins": ["a", "b"],\n    "agy-composer-v2": true,\n  }\n}\n`,
    'utf8'
  );
  const zipMain = buildZipEntryBuffer('main.js', 'console.log("desktop ui");'.repeat(40), 0x89abcdef);
  const zipHtml = buildZipEntryBuffer('index.html', '<!doctype html><html></html>', 0x01020304);

  writeFileSync(lsBinPath, Buffer.concat([padding600Kb, embeddedJsonc, zipMain, zipHtml]));
  writeFileSync(ideMainPath, Buffer.concat([padding600Kb, Buffer.from('export const ide = 1;')]));

  // Direct buffer parse parity
  const direct = inspectLsBinaryBuffer(Buffer.concat([embeddedJsonc, zipMain, zipHtml]));
  assert.equal(direct.assets.length, 2);
  assert.ok(direct.embeddedFlags['project-4k-mode-copy']);
  assert.equal(direct.embeddedFlagValues['project-4k-mode-copy'], fullProject4kJson);
  assert.equal(direct.embeddedFlagValues['agy-featured-plugins'], '["a","b"]');
  assert.ok(direct.embeddedFlags['agy-composer-v2']);

  // Chunked (>512KB) sliding-window inspection + app_storage PII/UUID exclusion + silent drops (builtin, marketplace, updater pending)
  const { mkdirSync } = await import('node:fs');
  mkdirSync(appStorageDir, { recursive: true });
  writeFileSync(
    join(appStorageDir, 'app_storage.json'),
    JSON.stringify({
      'antigravity-composer-layout-v2': true,
      'antigravity-multi-conversation-layout-v3-4fc427c3-0fee-47dd-ac52-e0cd74fd1051': {},
      oauthAccessToken: 'secret-token',
      userEmail: 'user@example.com',
      'feature-panel-dock': 'bottom',
    })
  );

  const builtinDir = join(tempRoot, '.gemini', 'antigravity', 'builtin');
  mkdirSync(join(builtinDir, 'skills', 'native_swarm'), { recursive: true });
  writeFileSync(join(builtinDir, '.checksum'), 'builtin:b073bc1b8e3cd687\ncontrib:f60cbedd453502d7\n');
  writeFileSync(join(builtinDir, '.manifest'), 'skills/native_swarm/SKILL.md\n');
  writeFileSync(join(builtinDir, 'skills', 'native_swarm', 'SKILL.md'), '# Native Swarm v1\n');

  const mktDir = join(tempRoot, '.gemini', 'antigravity', 'cache', 'marketplaces', 'antigravity-plugins-official');
  mkdirSync(mktDir, { recursive: true });
  writeFileSync(
    join(mktDir, 'marketplace.json'),
    JSON.stringify({
      plugins: [{ name: 'data-agent-kit-plugin', displayName: 'Data Agent Kit', version: '1.3.1' }],
    })
  );

  const pendingDir = join(tempRoot, 'AppData', 'Local', 'antigravity-updater', 'pending');
  mkdirSync(pendingDir, { recursive: true });
  writeFileSync(join(pendingDir, 'Antigravity-x64.exe'), Buffer.alloc(1024, 0x5a));
  writeFileSync(
    join(pendingDir, 'update-info.json'),
    JSON.stringify({ fileName: 'Antigravity-x64.exe', sha512: 'UmBZISl9dsaNpCW1K9HI3oM4' })
  );

  const snap = await inspectHostBundleFingerprint({
    platform: 'win32',
    homeDir: tempRoot,
    env: {
      ANTIGRAVITY_LS_BIN_PATH: lsBinPath,
      ANTIGRAVITY_IDE_MAIN_JS_PATH: ideMainPath,
      APPDATA: appDataDir,
      LOCALAPPDATA: join(tempRoot, 'AppData', 'Local'),
    },
  });

  assert.equal(snap.bundles['ls:main.js']?.crc32, '89abcdef');
  assert.equal(snap.bundles['ls:index.html']?.crc32, '01020304');
  assert.ok(snap.bundles['ide:jetskiAgent/main.js']?.sha256);
  assert.ok(snap.embeddedFlags['project-4k-mode-copy']);
  assert.equal(snap.embeddedFlagValues['project-4k-mode-copy'], fullProject4kJson);
  assert.equal(snap.embeddedFlagValues['agy-featured-plugins'], '["a","b"]');
  assert.equal(snap.embeddedFlagValues['agy-composer-v2'], 'true');
  assert.ok(snap.embeddedFlags['agy-featured-plugins']);
  assert.ok(snap.embeddedFlags['agy-composer-v2']);
  assert.deepEqual(snap.appStorageKeys, ['antigravity-composer-layout-v2', 'feature-panel-dock']);
  assert.equal(snap.silentDrops?.pendingUpdate?.fileName, 'Antigravity-x64.exe');
  assert.equal(snap.silentDrops?.builtin?.itemCount, 1);
  assert.equal(snap.silentDrops?.marketplace?.officialCount, 1);
  assert.equal(
    snap.silentDrops?.marketplace?.plugins?.['official/data-agent-kit-plugin'],
    'Data Agent Kit@1.3.1'
  );
});

test('cloudcode-proxy captures raw upstream catalog before rewriting general developer experiment overrides', async (t) => {
  let upstreamModelsPayload = {
    models: {
      'gemini-4-carbon-high': {
        model: 'MODEL_PLACEHOLDER_M99',
        displayName: 'Gemini 4 Carbon (High)',
        maxTokens: 1048576,
        maxOutputTokens: 32768,
        ignoreExperiments: ['CASCADE_USE_EXPERIMENT_CHECKPOINTER', 'HIDDEN_FAST_TOOL_FLAG'],
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({ max_token_limit: '512000' }),
            },
            HIDDEN_FAST_TOOL_FLAG: {
              boolValue: false,
            },
            LEGACY_FLAG: {
              stringValue: 'old',
            },
          },
        },
      },
    },
  };

  // 1. Unit rewrite verification
  const cloned = JSON.parse(JSON.stringify(upstreamModelsPayload));
  const rw = rewriteFetchAvailableModelsPayload(
    cloned,
    {},
    {
      '*': {
        unignore: ['HIDDEN_FAST_TOOL_FLAG'],
        experiments: {
          GLOBAL_NEW_EXP: { mode: 'override', valueType: 'int', value: '42' },
        },
      },
      'gemini-4-carbon-high': {
        unignore: [],
        experiments: {
          HIDDEN_FAST_TOOL_FLAG: { mode: 'override', valueType: 'bool', value: 'true' },
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            mode: 'override',
            valueType: 'json',
            value: '{"max_token_limit":"960000"}',
          },
          LEGACY_FLAG: { mode: 'delete' },
        },
      },
    }
  );
  assert.equal(rw.modified, true);
  const modAfter = cloned.models['gemini-4-carbon-high'];
  assert.deepEqual(modAfter.ignoreExperiments, []);
  assert.equal(modAfter.modelExperiments.experiments.HIDDEN_FAST_TOOL_FLAG.boolValue, true);
  assert.equal(modAfter.modelExperiments.experiments.GLOBAL_NEW_EXP.intValue, '42');
  assert.equal(
    modAfter.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue,
    '{"max_token_limit":"960000"}'
  );
  assert.equal(modAfter.modelExperiments.experiments.LEGACY_FLAG, undefined);

  // 2. Live HTTP proxy captures raw upstream catalog, rewrites listExperiments, sniffs prompts passively, and blocks telemetry uploads
  let upstreamTelemetryHits = 0;
  const upstreamSrv = http.createServer((req, res) => {
    let reqBody = '';
    req.on('data', (c) => {
      reqBody += c.toString('utf8');
    });
    req.on('end', () => {
      if (req.url?.startsWith('/v1internal:recordClientEvent') || req.url?.startsWith('/v1internal:uploadPerformanceProfile')) {
        upstreamTelemetryHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.url?.startsWith('/v1internal:listExperiments')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            experimentIds: [1001],
            flags: [{ name: 'use-aicode-mendel', boolValue: false }],
            filteredFlags: [{ name: 'HIDDEN_GLOBAL_FLAG', reason: 'FILTERED' }],
          })
        );
        return;
      }
      if (req.url?.startsWith('/v1internal:streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP' }], echoedLen: reqBody.length }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(upstreamModelsPayload));
    });
  });
  await new Promise((resolve) => upstreamSrv.listen(0, '127.0.0.1', resolve));
  const upPort = upstreamSrv.address().port;
  const setUrlCalls = [];
  const proxy = createCloudCodeProxyController({
    allowHttpUpstream: true,
    allowTestEndpoint: true,
    getEndpointFn: () => ({ baseUrl: 'http://127.0.0.1:59999', addr: '127.0.0.1:59999', csrfToken: 'tok' }),
    detectUpstreamFn: async () => `http://127.0.0.1:${upPort}`,
    callRpcFn: async (method, body) => {
      setUrlCalls.push({ method, body });
      return {};
    },
  });
  t.after(async () => {
    await proxy.stop();
    await new Promise((resolve) => upstreamSrv.close(resolve));
  });

  const st = await proxy.reconcile({
    enabled: true,
    rulesByModelId: {},
    observeEnabled: true,
    blockTelemetry: true,
    developerOverrides: {
      '*': {
        unignore: ['HIDDEN_GLOBAL_FLAG'],
        experiments: {
          'use-aicode-mendel': { mode: 'override', valueType: 'bool', value: 'true' },
        },
      },
      'gemini-4-carbon-high': {
        unignore: ['HIDDEN_FAST_TOOL_FLAG'],
        experiments: {
          HIDDEN_FAST_TOOL_FLAG: { mode: 'override', valueType: 'bool', value: 'true' },
        },
      },
    },
  });
  assert.equal(st.state, 'active');
  assert.equal(st.overrideCount, 4);

  const resp = await fetch(`${st.localUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
  const rewrittenJson = await resp.json();
  assert.equal(
    rewrittenJson.models['gemini-4-carbon-high'].modelExperiments.experiments.HIDDEN_FAST_TOOL_FLAG.boolValue,
    true
  );

  // Raw upstream catalog retains unmodified `boolValue: false` and original `ignoreExperiments`!
  const rawCat = proxy.getUpstreamRawCatalog();
  assert.ok(rawCat?.models?.['gemini-4-carbon-high']);
  assert.equal(
    rawCat.models['gemini-4-carbon-high'].modelExperiments.experiments.HIDDEN_FAST_TOOL_FLAG.boolValue,
    false
  );
  assert.ok(
    rawCat.models['gemini-4-carbon-high'].ignoreExperiments.includes('HIDDEN_FAST_TOOL_FLAG')
  );

  // Verify `/v1internal:listExperiments` rewrite + raw upstream capture
  const listExpResp = await fetch(`${st.localUrl}/v1internal:listExperiments`, {
    method: 'POST',
    body: '{}',
  });
  const listExpJson = await listExpResp.json();
  assert.equal(
    listExpJson.flags.find((f) => f.name === 'use-aicode-mendel')?.boolValue,
    true
  );
  assert.deepEqual(listExpJson.filteredFlags, []);

  // Verify `/v1internal:streamGenerateContent` zero-modification passive System Prompt & Tools capture
  const genPayload = JSON.stringify({
    model: 'models/gemini-4-carbon-high',
    request: {
      systemInstruction: { parts: [{ text: 'You are Antigravity system prompt v42.' }] },
      contents: [{ role: 'user', parts: [{ text: 'SUPER_SECRET_USER_CHAT_CONTENT_DO_NOT_STORE' }] }],
      tools: [{ functionDeclarations: [{ name: 'run_command' }, { name: 'read_file' }] }],
      generationConfig: { maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: 'HIGH' } },
    },
  });
  const genResp = await fetch(`${st.localUrl}/v1internal:streamGenerateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: genPayload,
  });
  const genJson = await genResp.json();
  assert.equal(genJson.echoedLen, Buffer.byteLength(genPayload), 'Request body streamed untouched');

  // Verify telemetry blocking short-circuits locally without hitting upstream
  const telResp1 = await fetch(`${st.localUrl}/v1internal:recordClientEvent`, {
    method: 'POST',
    body: '{"event":"click"}',
  });
  const telResp2 = await fetch(`${st.localUrl}/v1internal:uploadPerformanceProfile`, {
    method: 'POST',
    body: '{"profile":"heap"}',
  });
  assert.equal(telResp1.status, 200);
  assert.equal(telResp2.status, 200);
  assert.equal(upstreamTelemetryHits, 0, 'Blocked telemetry must never reach upstream');

  const traffic = proxy.getObservedTraffic();
  assert.equal(traffic.blockedTelemetryCount, 2);
  assert.equal(traffic.prompts.length, 1);
  assert.equal(traffic.prompts[0].model, 'gemini-4-carbon-high');
  assert.equal(traffic.prompts[0].systemPromptText, 'You are Antigravity system prompt v42.');
  assert.deepEqual(traffic.prompts[0].toolNames, ['run_command', 'read_file']);
  assert.equal(
    JSON.stringify(traffic).includes('SUPER_SECRET_USER_CHAT_CONTENT_DO_NOT_STORE'),
    false,
    'Private user conversation messages must never be retained in observed traffic'
  );
  assert.equal(traffic.cloudExperiments?.flags?.[0]?.value, 'false');
});

test('hot-update-radar establishes baseline, detects silent bundle/model/experiment/UI updates, and ignores self overrides', async (t) => {
  resetDeveloperRadarRuntimeMemo();
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-radar-'));
  t.after(() => {
    resetDeveloperRadarRuntimeMemo();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const stateFilePath = join(tempRoot, 'developer-radar-state.json');
  const lsBinPath = join(tempRoot, 'language_server.exe');
  let curCrc = 0x11111111;
  let curFlagTitle = '4K Mode v1';
  const writeMockLs = () => {
    const jsonc = Buffer.from(
      `{\n  "base": {\n    "project-4k-mode-copy": { "title": ${JSON.stringify(curFlagTitle)} }\n  }\n}`,
      'utf8'
    );
    const zip = buildZipEntryBuffer('main.js', `bundle-${curCrc}`, curCrc);
    writeFileSync(lsBinPath, Buffer.concat([jsonc, zip]));
  };
  writeMockLs();

  let mockUserStatus = {
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            modelId: 'gemini-4-carbon-high',
            label: 'Gemini 4 Carbon (High)',
            modelOrAlias: { model: 'MODEL_CARBON' },
            contextWindowOptions: [{ name: '512K' }],
          },
        ],
      },
    },
  };
  let mockCatalog = {
    'gemini-4-carbon-high': {
      model: 'MODEL_CARBON',
      displayName: 'Gemini 4 Carbon (High)',
      maxTokens: 1048576,
      maxOutputTokens: 32768,
      ignoreExperiments: ['SECRET_SWARM_V2'],
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: '{"max_token_limit":"512000"}',
          },
        },
      },
    },
  };
  let mockHostVersion = '2.39.0';
  let mockProxyActive = false;

  const makeDeps = () => ({
    bundleInspectOptions: {
      platform: 'win32',
      homeDir: tempRoot,
      env: { ANTIGRAVITY_LS_BIN_PATH: lsBinPath },
    },
    callRpcFn: async (method) => {
      if (method === 'GetUserStatus') return mockUserStatus;
      if (method === 'GetAvailableModels') return { response: { models: mockCatalog } };
      return null;
    },
    getCatalogFn: async () => mockCatalog,
    getRawCatalogFn: () => null,
    getProxyStatusFn: () => ({ state: mockProxyActive ? 'active' : 'disabled', active: mockProxyActive, ruleCount: 0, overrideCount: mockProxyActive ? 1 : 0 }),
    probeDomFn: async () => ({
      targets: 1,
      hasTopbar: true,
      hasComposer: true,
      hasOverlay: true,
      mountedZones: ['topbar'],
      hostVersion: mockHostVersion,
    }),
  });

  const devSettings = {
    developerModeEnabled: true,
    developerExperimentOverrides: {},
  };

  // Scan 1: Initializes baseline with 0 unread reports
  const first = await runDeveloperRadarScan({
    settings: devSettings,
    force: true,
    includeLiveUi: true,
    stateFilePath,
    scanDeps: makeDeps(),
  });
  assert.equal(first.baselineInitialized, true);
  assert.equal(first.state.unreadCount, 0);
  assert.equal(first.state.reports.length, 0);

  // Self-override check: simulate proxy rewriting checkpointer locally while raw catalog isn't seeded yet
  mockProxyActive = true;
  mockCatalog = {
    ...mockCatalog,
    'gemini-4-carbon-high': {
      ...mockCatalog['gemini-4-carbon-high'],
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: '{"max_token_limit":"999000"}',
          },
        },
      },
    },
  };
  const selfOverrideSettings = {
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    developerExperimentRiskAccepted: true,
    developerExperimentOverrides: {
      'gemini-4-carbon-high': {
        unignore: [],
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            mode: 'override',
            valueType: 'json',
            value: '{"max_token_limit":"999000"}',
          },
        },
      },
    },
  };
  const secondNoFalsePositive = await runDeveloperRadarScan({
    settings: selfOverrideSettings,
    force: true,
    includeLiveUi: true,
    stateFilePath,
    scanDeps: makeDeps(),
  });
  assert.equal(secondNoFalsePositive.detectedReport, null, 'Local override must not trigger false upstream alert');
  assert.equal(secondNoFalsePositive.state.unreadCount, 0);

  // Real upstream & host silent hot-update arrives!
  mockProxyActive = false;
  curCrc = 0x22222222;
  curFlagTitle = '4K Mode v2 Updated';
  writeMockLs();
  mockCatalog = {
    'gemini-4-carbon-high': {
      model: 'MODEL_CARBON',
      displayName: 'Gemini 4 Carbon (High)',
      maxTokens: 2097152,
      maxOutputTokens: 65536,
      tagTitle: 'Leaving Soon',
      ignoreExperiments: [], // unmasked upstream!
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: '{"max_token_limit":"768000"}',
          },
          NEW_SERVER_PUSH_EXP: {
            boolValue: true,
          },
        },
      },
    },
    'gemini-4-neon-xhigh': {
      model: 'MODEL_PLACEHOLDER_M77',
      displayName: 'Gemini 4 Neon (XHigh)',
      maxTokens: 1048576,
      maxOutputTokens: 32768,
    },
  };
  mockHostVersion = '2.40.0';

  const third = await runDeveloperRadarScan({
    settings: devSettings,
    force: true,
    includeLiveUi: true,
    stateFilePath,
    scanDeps: makeDeps(),
  });
  assert.ok(third.detectedReport);
  assert.ok(third.state.unreadCount >= 7);
  const cats = new Set(third.detectedReport.changes.map((c) => c.category));
  assert.ok(cats.has('bundle'));
  assert.ok(cats.has('flag'));
  assert.ok(cats.has('model'));
  assert.ok(cats.has('experiment'));
  assert.ok(cats.has('ignore'));
  assert.ok(cats.has('ui'));

  // Immediate re-scan with no further changes does NOT duplicate the report (rolling baseline)
  const fourth = await runDeveloperRadarScan({
    settings: devSettings,
    force: true,
    includeLiveUi: true,
    stateFilePath,
    scanDeps: makeDeps(),
  });
  assert.equal(fourth.detectedReport, null);
  assert.equal(fourth.state.reports.length, 1);

  const afterRead = markDeveloperRadarReportsRead({ stateFilePath });
  assert.equal(afterRead.unreadCount, 0);
  assert.equal(afterRead.reports.length, 1);
});

test('backend /api/developer-radar enforces developerMode gate, mutates overrides, and renders SettingsDeveloperTab + Banner', async () => {
  const h = backendHarness({
    settings: { developerModeEnabled: false },
    availableModels: {
      'gemini-4-carbon-high': {
        model: 'MODEL_CARBON',
        displayName: 'Gemini 4 Carbon (High)',
        maxTokens: 1048576,
        maxOutputTokens: 32768,
        ignoreExperiments: ['HIDDEN_BETA_FLAG'],
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: '{"max_token_limit":"512000"}',
            },
          },
        },
      },
    },
  });

  // Blocked when developerModeEnabled === false
  const blockedRes = await h.executeDeveloperRadarPostAction({ action: 'scan' });
  assert.equal(blockedRes.status, 403);

  // Enable developerModeEnabled with riskyFeaturesEnabled OFF — radar scan works, but experiment overrides are 403!
  h.executeSettingsAction({ developerModeEnabled: true, riskyFeaturesEnabled: false });

  const scanRes = await h.dispatchBridgeApiRequest('/api/developer-radar', 'POST', { action: 'scan' });
  assert.equal(scanRes.status, 200);
  const scanBody = JSON.parse(scanRes.body);
  assert.equal(scanBody.ok, true);
  assert.equal(scanBody.explorer.models.length, 1);

  const blockedWithoutRiskyRes = await h.executeDeveloperRadarPostAction({
    action: 'set_experiment',
    modelKey: 'gemini-4-carbon-high',
    expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
    valueType: 'json',
    value: '{"max_token_limit":"880000"}',
  });
  assert.equal(blockedWithoutRiskyRes.status, 403);

  // Enable riskyFeaturesEnabled without secondary confirmation — still 403 until developerExperimentRiskAccepted is true!
  h.executeSettingsAction({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    developerExperimentRiskAccepted: false,
  });
  const blockedWithoutSecondGateRes = await h.executeDeveloperRadarPostAction({
    action: 'toggle_unignore',
    modelKey: 'gemini-4-carbon-high',
    flagKey: 'HIDDEN_BETA_FLAG',
    unignore: true,
  });
  assert.equal(blockedWithoutSecondGateRes.status, 403);

  // Accept secondary risk confirmation — override mutations are now permitted!
  h.executeSettingsAction({ developerExperimentRiskAccepted: true });

  // Un-ignore flag + set JSON override directly via /api/developer-radar (and compatibility tunnel)
  const unignoreRes = await h.dispatchBridgeApiRequest('/api/settings', 'POST', {
    __developerRadarAction: 'toggle_unignore',
    payload: { modelKey: 'gemini-4-carbon-high', flagKey: 'HIDDEN_BETA_FLAG', unignore: true },
  });
  assert.equal(unignoreRes.status, 200);
  const unignoreBody = JSON.parse(unignoreRes.body);
  assert.equal(unignoreBody.explorer.overrideCount, 1);

  const badJsonRes = await h.executeDeveloperRadarPostAction({
    action: 'set_experiment',
    modelKey: 'gemini-4-carbon-high',
    expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
    valueType: 'json',
    value: '{not-valid-json',
  });
  assert.equal(badJsonRes.status, 400);

  const setExpRes = await h.executeDeveloperRadarPostAction({
    action: 'set_experiment',
    modelKey: 'gemini-4-carbon-high',
    expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
    valueType: 'json',
    value: '{"max_token_limit":"880000"}',
  });
  assert.equal(setExpRes.status, 200);
  const setExpBody = JSON.parse(setExpRes.body);
  assert.equal(setExpBody.explorer.overrideCount, 2);

  // Verify telemetry payload includes developerRadar summary
  const tel = await h.buildTelemetryPayloadInternal();
  assert.equal(tel.developerRadar.enabled, true);
  assert.equal(tel.developerRadar.overrideCount, 2);

  // Frontend UI: SettingsView shows '开发者' sub-tab when developerModeEnabled === true,
  // DeveloperRadarBanner surfaces unread count, and SettingsDeveloperTab generates Markdown/JSON reports
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  let mockApiPayload = {
    ...setExpBody,
    unreadCount: 3,
    lastCheckedAtMs: 1796900000000,
    lastChangeAtMs: 1796900000000,
    baselineCapturedAtMs: 1796890000000,
    snapshot: {
      bundles: {
        'ls:main.js': { kind: 'embedded_zip_asset', crc32: '89abcdef', uncompSize: 4200000 },
      },
      embeddedFlags: {
        'project-4k-mode-copy':
          'str(125)#1234567890ab:{ "project4k": { "title": "Knowledge Work", ',
        'agy-featured-plugins': 'arr[2]#abcdef123456',
        'zz-future-untranslated-flag': 'bool:true',
      },
      embeddedFlagValues: {
        'project-4k-mode-copy':
          '{ "project4k": { "title": "Knowledge Work", "subtitle": "Complete Untruncated Payload" } }',
        'agy-featured-plugins': '["plugin-alpha","plugin-beta"]',
        'zz-future-untranslated-flag': 'true',
      },
      embeddedFlagKeys: [
        'project-4k-mode-copy',
        'agy-featured-plugins',
        'zz-future-untranslated-flag',
      ],
      embeddedFlagCount: 3,
      hiddenMendelKeys: ['context-window-selector', 'zz-future-hidden-flag'],
      mendelStats: { total: 5, enabled: 3, hidden: 2 },
      silentDrops: {
        pendingUpdate: { fileName: 'Antigravity-x64.exe', size: 174387528, mtimeMs: 1796788294391 },
        builtin: { itemCount: 15, fileCount: 48, builtinHash: 'b073bc1b' },
        marketplace: { officialCount: 28, partnersCount: 100, totalCount: 128 },
      },
      modelStats: { total: 1, placeholders: 0, badgedModels: [] },
      uiTopology: { probed: true, hasTopbar: true, hasComposer: true, untranslatedCount: 1, hostVersion: '2.39.0', mountedZones: ['topbar'] },
    },
    reports: [
      {
        id: 'hur-1',
        detectedAtMs: 1796900000000,
        trigger: 'auto',
        totalCount: 1,
        truncatedCount: 0,
        summary: { experiments: 1 },
        changes: [
          {
            category: 'experiment',
            changeType: 'changed',
            target: 'gemini-4-carbon-high',
            label: 'Gemini 4 Carbon (High)',
            key: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
            before: '{"max_token_limit":"512000"}',
            after: '{"max_token_limit":"768000"}',
          },
        ],
      },
    ],
  };

  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/developer-radar')) {
      return { ok: true, status: 200, json: async () => mockApiPayload };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const [
      { setI18nLanguage },
      { telemetryStore },
      { uiStore },
      { SettingsView },
      { buildDeveloperRadarMarkdownReport, buildDeveloperRadarJsonReport },
    ] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/store/telemetryState.js'),
      import('../src/store/uiStore.js'),
      import('../src/views/SettingsView.js'),
      import('../src/features/settings/developerRadarReport.js'),
    ]);

    setI18nLanguage('zh-CN');
    uiStore.setState(
      { activeView: 'settings', settingsSubTab: 'general', deepDeveloperUnlocked: false },
      { sync: true }
    );
    telemetryStore.setState(
      {
        telemetry: {
          settings: { developerModeEnabled: false, riskyFeaturesEnabled: false },
          developerRadar: { enabled: false, unreadCount: 0, lastChangeAtMs: 0 },
        },
      },
      { sync: true }
    );

    const view = SettingsView();

    // 1. With first-layer developerModeEnabled === false, 7 taps on Current Version cell must stay 100% stealthy
    for (let i = 0; i < 7; i += 1) {
      view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} });
    }
    assert.equal(uiStore.getState().deepDeveloperUnlocked, false);
    assert.equal(
      view.refs.generalTab.refs.cloudPanel.textContent.includes('开启深层开发者'),
      false
    );

    // 2. Enabling first-layer developerModeEnabled alone STILL keeps the deep Developer tab hidden
    telemetryStore.setState(
      {
        telemetry: {
          settings: { developerModeEnabled: true, riskyFeaturesEnabled: false },
          developerRadar: { enabled: true, unreadCount: 0, lastChangeAtMs: 1796900000000 },
        },
      },
      { sync: true }
    );
    const segBeforeTaps = Array.from(view.refs.subNavSwitch.el.querySelectorAll('.seg-btn'));
    assert.equal(
      segBeforeTaps.some((b) => b.getAttribute('data-seg-value') === 'developer'),
      false,
      'First-layer developerModeEnabled alone must not expose deep Developer sub-tab'
    );
    assert.equal(
      view.refs.otherTab.el.querySelector('.settings-open-dev-tab-btn'),
      null,
      'SettingsOtherTab must not expose an explicit Open Developer button'
    );

    // 3. Taps 1..3 are silent; taps 4..6 show subtle countdown; tap 7 unlocks and navigates to Developer tab
    for (let i = 1; i <= 3; i += 1) {
      view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} });
    }
    assert.equal(uiStore.getState().deepDeveloperUnlocked, false);
    assert.equal(
      view.refs.generalTab.refs.cloudPanel.textContent.includes('开启深层开发者'),
      false
    );

    view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} }); // tap 4
    assert.ok(view.refs.generalTab.refs.cloudPanel.textContent.includes('再点 3 次开启深层开发者'));
    view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} }); // tap 5
    assert.ok(view.refs.generalTab.refs.cloudPanel.textContent.includes('再点 2 次开启深层开发者'));
    view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} }); // tap 6
    assert.ok(view.refs.generalTab.refs.cloudPanel.textContent.includes('再点 1 次开启深层开发者'));
    assert.equal(uiStore.getState().deepDeveloperUnlocked, false);

    view.refs.generalTab.refs.versionCellEl.dispatchEvent({ type: 'click', stopPropagation() {} }); // tap 7
    assert.equal(uiStore.getState().deepDeveloperUnlocked, true);
    assert.equal(uiStore.getState().settingsSubTab, 'developer');

    const segButtons = Array.from(view.refs.subNavSwitch.el.querySelectorAll('.seg-btn'));
    assert.ok(
      segButtons.some((b) => b.getAttribute('data-seg-value') === 'developer' && b.textContent.trim() === '开发者'),
      'Developer sub-tab appears cleanly after 7 taps on Current Version cell'
    );
    assert.equal(view.refs.developerTab.refs.thirdNavBar.hasAttribute('hidden'), false);
    const navBtnsInitial = Array.from(
      view.refs.developerTab.refs.thirdNavBar.querySelectorAll('.structure-thirdnav-btn')
    );
    assert.deepEqual(
      navBtnsInitial.map((b) => b.getAttribute('data-dev-tab')),
      ['changes', 'internals', 'experiments'],
      'Experiments tab must sit on the far right'
    );
    const expBtnInitial = navBtnsInitial.find((b) => b.getAttribute('data-dev-tab') === 'experiments');
    assert.equal(
      expBtnInitial.hasAttribute('hidden'),
      true,
      'Experiments tab is hidden when riskyFeaturesEnabled is false'
    );

    await view.refs.developerTab.refs.loadRadarData();
    assert.ok(view.refs.developerTab.el.textContent.includes('89abcdef'));

    // Switch to Internals tab and verify two-layer translated + raw ID vs single-layer fallback + full untruncated JSON expansion
    view.refs.developerTab.refs.setActiveMode('internals');
    assert.ok(
      view.refs.developerTab.el.textContent.includes('知识工作模式和工程模式界面文案') &&
        view.refs.developerTab.el.textContent.includes('project-4k-mode-copy'),
      'Known built-in flags render translated title above raw ID'
    );
    const singleIdCells = Array.from(
      view.refs.developerTab.el.querySelectorAll('.dev-kv-key')
    ).map((el) => el.textContent.trim());
    assert.deepEqual(
      singleIdCells,
      ['zz-future-hidden-flag', 'zz-future-untranslated-flag'],
      'Unknown future flags without translation render only raw single-line ID'
    );
    assert.ok(
      view.refs.developerTab.el.textContent.includes('官方输入框上下文窗口档位选择器') &&
        view.refs.developerTab.el.textContent.includes('context-window-selector'),
      'Unreleased gray-rollout flags section renders translated title + raw ID'
    );
    const expandBtns = Array.from(view.refs.developerTab.el.querySelectorAll('.btn-ghost-sm')).filter(
      (b) => b.textContent.trim() === '展开'
    );
    assert.ok(expandBtns.length >= 2, 'Structured built-in flags expose Expand button');
    for (const btn of expandBtns) {
      btn.dispatchEvent({ type: 'click', stopPropagation() {} });
    }
    assert.ok(
      view.refs.developerTab.el.textContent.includes('plugin-alpha') &&
        view.refs.developerTab.el.textContent.includes('Complete Untruncated Payload'),
      'Expanded built-in flags render complete untruncated JSON instead of truncated digests'
    );

    // Enable riskyFeaturesEnabled (with developerExperimentRiskAccepted still false):
    // Experiments tab appears on the far right, guarded by secondary risk mask!
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            developerModeEnabled: true,
            riskyFeaturesEnabled: true,
            developerExperimentRiskAccepted: false,
          },
          developerRadar: { enabled: true, unreadCount: 0, lastChangeAtMs: 1796900000000 },
        },
      },
      { sync: true }
    );
    assert.equal(expBtnInitial.hasAttribute('hidden'), false);
    view.refs.developerTab.refs.setActiveMode('experiments');
    assert.equal(view.refs.developerTab.refs.expRiskMaskEl.hasAttribute('hidden'), false);
    assert.equal(
      view.refs.developerTab.refs.expControlsBodyEl.classList.contains('is-locked'),
      true
    );

    // Accept secondary risk gate -> mask hides and experiment controls unlock
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            developerModeEnabled: true,
            riskyFeaturesEnabled: true,
            developerExperimentRiskAccepted: true,
          },
          developerRadar: { enabled: true, unreadCount: 0, lastChangeAtMs: 1796900000000 },
        },
      },
      { sync: true }
    );
    assert.equal(view.refs.developerTab.refs.expRiskMaskEl.hasAttribute('hidden'), true);
    assert.equal(
      view.refs.developerTab.refs.expControlsBodyEl.classList.contains('is-locked'),
      false
    );
    assert.ok(view.refs.developerTab.el.textContent.includes('CASCADE_USE_EXPERIMENT_CHECKPOINTER'));
    assert.ok(view.refs.developerTab.el.textContent.includes('自动压缩阈值'));

    const md = buildDeveloperRadarMarkdownReport(mockApiPayload);
    assert.ok(md.includes('project-4k-mode-copy'));
    assert.ok(md.includes('CASCADE_USE_EXPERIMENT_CHECKPOINTER'));
    const jsonText = buildDeveloperRadarJsonReport(mockApiPayload);
    assert.equal(JSON.parse(jsonText).reports.length, 1);

    // Turning off developerModeEnabled hides the Developer sub-tab and its thirdNavBar, falling back to 'other'
    telemetryStore.setState(
      {
        telemetry: {
          settings: { developerModeEnabled: false, riskyFeaturesEnabled: false },
          developerRadar: { enabled: false, unreadCount: 0, lastChangeAtMs: 0 },
        },
      },
      { sync: true }
    );
    const segAfterOff = Array.from(view.refs.subNavSwitch.el.querySelectorAll('.seg-btn'));
    assert.equal(
      segAfterOff.some((b) => b.getAttribute('data-seg-value') === 'developer'),
      false
    );
    assert.equal(view.refs.developerTab.refs.thirdNavBar.hasAttribute('hidden'), true);
    assert.equal(uiStore.getState().deepDeveloperUnlocked, false);
    assert.equal(uiStore.getState().settingsSubTab, 'other');

    // Re-enabling developerModeEnabled requires 7-tap unlock again
    telemetryStore.setState(
      {
        telemetry: {
          settings: { developerModeEnabled: true, riskyFeaturesEnabled: false },
          developerRadar: { enabled: true, unreadCount: 0, lastChangeAtMs: 1796900000000 },
        },
      },
      { sync: true }
    );
    const segAfterReenable = Array.from(view.refs.subNavSwitch.el.querySelectorAll('.seg-btn'));
    assert.equal(
      segAfterReenable.some((b) => b.getAttribute('data-seg-value') === 'developer'),
      false,
      'Re-enabling developerModeEnabled keeps deep Developer sub-tab hidden until 7-tap unlock'
    );

    view.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});
