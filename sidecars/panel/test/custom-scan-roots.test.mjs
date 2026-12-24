import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EXTRA_SCAN_ROOTS,
  MAX_EXTRA_SCAN_ROOTS,
  compileScanRootPattern,
  expandScanRootVariables,
  normalizeExtraScanRoots,
  validateScanRootPattern,
} from '../shared/scan-root-patterns.mjs';
import {
  clearDynamicDataRootsMemo,
  expandScanRootPatterns,
  resolveActiveProductDataRoots,
  resolveBuiltInDynamicScanPatterns,
  setConfiguredExtraScanRoots,
} from '../backend/core/environment.mjs';
import {
  clearLocalDirListingMemos,
  inferConversationAppSource,
  scanLocalConversationFiles,
} from '../backend/scanner/local-sources.mjs';
import {
  localSummaryMemo,
  readLocalSummarySnapshot,
} from '../backend/storage/sqlite/native-summary.mjs';
import { getNodeSqliteDatabaseSync } from '../backend/storage/sqlite/client.mjs';
import { loadCliUsageDataset } from '../backend/cli/usage-dataset.mjs';
import { DEFAULT_SETTINGS_SCHEMA, normalizeFullSettings } from '../backend/settings/schema.mjs';
import { buildExportableSettingsJson, parseImportedSettingsJson } from '../src/core/settingsBackup.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { createMockDom } from './mock-dom.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createSummarySqliteDb(dbPath, rows = []) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        app_data_dir TEXT,
        workspace_uris TEXT,
        raw_summary BLOB
      );
    `);
    const stmt = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, status, source, parent_conversation_id,
        nesting_depth, agent_name, not_fully_idle, killed, step_count,
        last_modified_time, app_data_dir, workspace_uris, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      stmt.run(
        r.id,
        r.title || '',
        r.preview || '',
        r.status || 'CASCADE_RUN_STATUS_IDLE',
        r.source || 'CORTEX_TRAJECTORY_SOURCE_CLI',
        r.parentId || '',
        r.depth || 0,
        r.agentName || '',
        r.notFullyIdle ? 1 : 0,
        r.killed ? 1 : 0,
        r.stepCount || 0,
        r.lastModifiedTime || '2026-12-23T10:00:00Z',
        r.appDataDir || '',
        r.workspaceUris || '',
        null
      );
    }
  } finally {
    db.close();
  }
}

test('Issue #210 shared pattern parser: variables, globs, segment & full-path regex, validation, and visual order preservation', () => {
  // Visual ordering strictly preserved (never sorted) & exact deduplication
  assert.deepEqual(
    normalizeExtraScanRoots([
      '  ~/zeta/*  ',
      '',
      '~/alpha/*',
      '~/zeta/*',
      'bad\nnewline',
      '~/beta/re:^[0-9a-f]{32}$',
    ]),
    ['~/zeta/*', '~/alpha/*', '~/beta/re:^[0-9a-f]{32}$']
  );

  // Variable expansion across POSIX, Windows %VAR%, ${VAR:-default}, and unresolved var guard
  const posixExp = expandScanRootVariables('${XDG_CONFIG_HOME:-~/.config}/orca/agy-sessions/*', {
    env: {},
    homeDir: '/home/alice',
    geminiDir: '/home/alice/.gemini',
    platform: 'linux',
  });
  assert.equal(posixExp.expanded, '/home/alice/.config/orca/agy-sessions/*');
  assert.deepEqual(posixExp.unresolvedVars, []);

  const winExp = expandScanRootVariables('%APPDATA%\\orca\\agy-sessions\\re:^session-\\d+$', {
    env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
    homeDir: 'C:\\Users\\Alice',
    geminiDir: 'C:\\Users\\Alice\\.gemini',
    platform: 'win32',
  });
  assert.equal(
    winExp.expanded,
    'C:\\Users\\Alice\\AppData\\Roaming\\orca\\agy-sessions\\re:^session-\\d+$'
  );
  assert.deepEqual(winExp.unresolvedVars, []);

  // Windows backslash inside segment regex must NOT be split as path separator
  const winPlan = compileScanRootPattern('%APPDATA%\\orca\\agy-sessions\\re:^session-\\d+$', {
    env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
    homeDir: 'C:\\Users\\Alice',
    geminiDir: 'C:\\Users\\Alice\\.gemini',
    platform: 'win32',
  });
  assert.equal(winPlan.ok, true);
  assert.equal(winPlan.kind, 'regex');
  assert.equal(winPlan.baseDir, 'C:\\Users\\Alice\\AppData\\Roaming\\orca\\agy-sessions');
  assert.equal(winPlan.matchers.length, 1);
  assert.equal(winPlan.matchers[0].regex.test('session-42'), true);
  assert.equal(winPlan.matchers[0].regex.test('session-abc'), false);

  // Unset env var without fallback marks unresolved and never collapses to filesystem root
  const unsetPlan = compileScanRootPattern('$ORCA_USER_DATA_PATH/agy-sessions/*', {
    env: {},
    homeDir: '/home/alice',
    geminiDir: '/home/alice/.gemini',
    platform: 'linux',
  });
  assert.equal(unsetPlan.ok, true);
  assert.equal(unsetPlan.unresolved, true);
  assert.deepEqual(unsetPlan.unresolvedVars, ['ORCA_USER_DATA_PATH']);

  // Validation checks: valid rules vs invalid/unsafe/root-wildcard rules
  assert.equal(validateScanRootPattern('~/.orca/agy-sessions/*').ok, true);
  assert.equal(validateScanRootPattern('~/.orca/agy-sessions/re:^[0-9a-f]{32}$').kind, 'regex');
  assert.equal(validateScanRootPattern('~/.orca/{agy-sessions,sessions}/re:/^sess-\\d+$/i').ok, true);
  assert.equal(validateScanRootPattern('re:~/.orca/agy-sessions/[0-9a-f]{32}').ok, true);
  assert.equal(validateScanRootPattern('').errorCode, 'empty');
  assert.equal(validateScanRootPattern('${HOME/unclosed').errorCode, 'unclosed_var');
  assert.equal(validateScanRootPattern('~/.orca/re:[unclosed').errorCode, 'invalid_regex');
  assert.equal(validateScanRootPattern('~/.orca/re:(a+)+$').errorCode, 'unsafe_regex');
  assert.equal(validateScanRootPattern('re:.*orca.*').errorCode, 'regex_needs_base_dir');
  assert.equal(validateScanRootPattern('/*').errorCode, 'root_wildcard_forbidden');
  assert.equal(validateScanRootPattern('C:\\*').errorCode, 'root_wildcard_forbidden');
});

test('Issue #210 dynamic discovery: built-in Orca parents, live mtime refresh, glob/regex expansion, and non-standard app_data_dir summaries', (t) => {
  const rootTmp = makeTempDir('agy-scan-roots-');
  t.after(() => {
    setConfiguredExtraScanRoots([]);
    clearDynamicDataRootsMemo();
    clearLocalDirListingMemos();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  const homeDir = join(rootTmp, 'home');
  const geminiBase = join(homeDir, '.gemini');
  const orcaSessions = join(homeDir, '.orca', 'agy-sessions');
  const customBase = join(rootTmp, 'custom-hosts');
  const hexSession1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const hexSession2 = '0123456789abcdef0123456789abcdef';
  const nonHexSub = 'not-a-hex-session';
  const cid1 = '11111111-2222-3333-4444-555555555555';
  const cid2 = '66666666-7777-8888-9999-aaaaaaaaaaaa';

  mkdirSync(join(orcaSessions, hexSession1, 'conversations'), { recursive: true });
  mkdirSync(join(orcaSessions, hexSession1, 'annotations'), { recursive: true });
  mkdirSync(join(customBase, 't3-alpha', 'conversations'), { recursive: true });
  mkdirSync(join(customBase, nonHexSub, 'conversations'), { recursive: true });
  writeFileSync(join(orcaSessions, hexSession1, 'conversations', `${cid1}.db`), '');
  writeFileSync(
    join(orcaSessions, hexSession1, 'annotations', `${cid1}.pbtxt`),
    'title: "Orca ACP Session"\n'
  );
  createSummarySqliteDb(join(orcaSessions, hexSession1, 'conversation_summaries.db'), [
    {
      id: cid1,
      title: 'Orca ACP Title',
      appDataDir: hexSession1,
      stepCount: 4,
    },
  ]);

  // Built-in patterns include Linux/macOS/Windows Orca roots + ORCA_USER_DATA_PATH + ~/.gemini/sessions/*
  const winBuiltIn = resolveBuiltInDynamicScanPatterns({
    env: { APPDATA: 'C:\\Users\\Bob\\AppData\\Roaming', ORCA_USER_DATA_PATH: 'D:\\OrcaData' },
    homeDir: 'C:\\Users\\Bob',
    geminiBase: 'C:\\Users\\Bob\\.gemini',
    platform: 'win32',
    includeHostExternalRoots: true,
  });
  assert.ok(winBuiltIn.some((p) => /OrcaData[\\/]agy-sessions[\\/]\*$/i.test(p)));
  assert.ok(winBuiltIn.some((p) => /AppData[\\/]Roaming[\\/]orca[\\/]agy-sessions[\\/]\*$/i.test(p)));
  assert.ok(winBuiltIn.some((p) => /\.gemini[\\/]sessions[\\/]\*$/i.test(p)));

  const dirMemo = new Map();
  const baseNow = Date.now() + 60_000;
  // Settle parent dir mtime so memo caches it, then create a new session & bump parent mtime
  const oldTime = new Date(baseNow - 10_000);
  utimesSync(orcaSessions, oldTime, oldTime);

  const first = resolveActiveProductDataRoots({
    env: { CUSTOM_HOSTS: customBase },
    homeDir,
    geminiBase,
    platform: 'linux',
    extraScanRoots: ['${CUSTOM_HOSTS}/re:^t3-[a-z]+$'],
    includeHostExternalRoots: true,
    nowMs: baseNow,
    dirMemo,
  });
  assert.ok(first.builtInDynamicRoots.includes(join(orcaSessions, hexSession1)));
  assert.deepEqual(first.customRoots, [join(customBase, 't3-alpha')]);
  assert.deepEqual(first.ruleMatchCounts, [1]);

  // Dynamically add a second Orca session after initial discovery (no restart)
  mkdirSync(join(orcaSessions, hexSession2, 'conversations'), { recursive: true });
  writeFileSync(join(orcaSessions, hexSession2, 'conversations', `${cid2}.db`), '');
  const newerTime = new Date(baseNow + 1000);
  utimesSync(orcaSessions, newerTime, newerTime);

  const second = resolveActiveProductDataRoots({
    env: { CUSTOM_HOSTS: customBase },
    homeDir,
    geminiBase,
    platform: 'linux',
    extraScanRoots: ['${CUSTOM_HOSTS}/re:^t3-[a-z]+$'],
    includeHostExternalRoots: true,
    nowMs: baseNow + 2000,
    dirMemo,
  });
  assert.ok(second.builtInDynamicRoots.includes(join(orcaSessions, hexSession1)));
  assert.ok(second.builtInDynamicRoots.includes(join(orcaSessions, hexSession2)));

  // Non-standard app_data_dir (<32-hex-session-id>) is accepted as native root row
  localSummaryMemo.byRootsKey.clear();
  const snap = readLocalSummarySnapshot([join(orcaSessions, hexSession1)], { forceRefresh: true });
  assert.equal(snap.available, true);
  const sumEntry = snap.byId.get(cid1);
  assert.ok(sumEntry);
  assert.equal(sumEntry.title, 'Orca ACP Title');
  assert.equal(sumEntry.isNativeRootRow, true);
  assert.equal(inferConversationAppSource([join(orcaSessions, hexSession1, 'conversations', `${cid1}.db`)]), 'cli');

  // Whole-path regex & globstar expansion
  const regexExpand = expandScanRootPatterns([
    `re:${orcaSessions.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]]/g, '\\$&')}/[0-9a-f]{32}$`,
    `${rootTmp}/**/t3-*`,
  ], {
    env: {},
    homeDir,
    geminiDir: geminiBase,
    platform: process.platform,
    nowMs: baseNow + 5000,
  });
  assert.equal(regexExpand.ruleMatchCounts[0], 2);
  assert.equal(regexExpand.ruleMatchCounts[1], 1);
});

test('Issue #210 scanner watcher cap & CLI dataset integration across dynamic roots', (t) => {
  const rootTmp = makeTempDir('agy-scan-cap-');
  t.after(() => {
    setConfiguredExtraScanRoots([]);
    clearDynamicDataRootsMemo();
    clearLocalDirListingMemos();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  const sessionsParent = join(rootTmp, 'agy-sessions');
  for (let i = 0; i < 22; i += 1) {
    const sessDir = join(sessionsParent, `session-${String(i).padStart(2, '0')}`);
    const convDir = join(sessDir, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const cid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    writeFileSync(join(convDir, `${cid}.db`), '');
  }

  setConfiguredExtraScanRoots([`${sessionsParent}/*`]);
  clearLocalDirListingMemos();
  const scanRes = scanLocalConversationFiles();
  assert.ok(scanRes.map.size >= 22, `Expected >= 22 discovered conversations, got ${scanRes.map.size}`);
  // Dynamic watched conversation dirs must be capped (<= 16 dynamic + static dirs)
  const dynamicWatched = [...scanRes.watchableConversationDirs].filter((d) =>
    d.startsWith(sessionsParent)
  );
  assert.ok(
    dynamicWatched.length <= 16 && dynamicWatched.length > 0,
    `Dynamic watched dirs should be capped at 16, got ${dynamicWatched.length}`
  );

  // CLI usage dataset loads settings.extraScanRoots and discovers Orca sessions
  const cliHome = join(rootTmp, 'cli-home');
  const cliDataDir = join(rootTmp, 'cli-data');
  const orcaSessDir = join(cliHome, '.orca', 'agy-sessions', 'fedcba9876543210fedcba9876543210');
  const cliCid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  mkdirSync(join(orcaSessDir, 'conversations'), { recursive: true });
  mkdirSync(cliDataDir, { recursive: true });
  createSummarySqliteDb(join(orcaSessDir, 'conversation_summaries.db'), [
    { id: cliCid, title: 'CLI Orca Session', appDataDir: 'fedcba9876543210fedcba9876543210', stepCount: 2 },
  ]);
  writeFileSync(
    join(cliDataDir, 'settings.json'),
    JSON.stringify({ extraScanRoots: [`${sessionsParent}/re:^session-0[01]$`] })
  );
  const ds = loadCliUsageDataset({
    geminiBase: join(cliHome, '.gemini'),
    dataDir: cliDataDir,
    env: {},
    homeDir: cliHome,
  });
  assert.deepEqual(ds.settings.extraScanRoots, [`${sessionsParent}/re:^session-0[01]$`]);
});

test('Issue #210 settings schema, portable backup, telemetryReconcile, and ScanRootsConfig UI interactions', async (t) => {
  // 1. Schema + Backup + Reconcile parity
  assert.deepEqual(DEFAULT_SETTINGS_SCHEMA.extraScanRoots, DEFAULT_EXTRA_SCAN_ROOTS);
  const norm = normalizeFullSettings({
    extraScanRoots: ['~/.orca/agy-sessions/*', '%APPDATA%\\orca\\agy-sessions\\re:^[0-9a-f]{32}$'],
  });
  assert.deepEqual(norm.extraScanRoots, [
    '~/.orca/agy-sessions/*',
    '%APPDATA%\\orca\\agy-sessions\\re:^[0-9a-f]{32}$',
  ]);
  const exported = buildExportableSettingsJson(norm);
  const imported = parseImportedSettingsJson(exported);
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.patch.extraScanRoots, norm.extraScanRoots);

  const baseTel = {
    settings: { extraScanRoots: ['~/a/*'] },
    extraScanRootsStatus: { builtInCount: 1, customCount: 2, ruleMatchCounts: [2] },
  };
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      settings: { extraScanRoots: ['~/b/*'] },
      extraScanRootsStatus: { builtInCount: 1, customCount: 2, ruleMatchCounts: [2] },
    }),
    false
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      settings: { extraScanRoots: ['~/a/*'] },
      extraScanRootsStatus: { builtInCount: 1, customCount: 5, ruleMatchCounts: [5] },
    }),
    false
  );

  // 2. Real ScanRootsConfig UI interaction checks
  const { document } = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    document,
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const { setI18nLanguage } = await import('../src/i18n/index.js');
  const { ScanRootsConfig } = await import('../src/components/settings/ScanRootsConfig.js');
  setI18nLanguage('zh-CN');

  const savedPatches = [];
  let layoutCalls = 0;
  const comp = ScanRootsConfig({
    onLayoutChange: () => { layoutCalls += 1; },
    onSavePatch: async (patch) => { savedPatches.push(patch); },
  });
  t.after(() => comp.destroy());

  // Collapsed initially with single「配置」button (zero ToggleSwitch!) and title-adjacent shared help tip
  assert.equal(comp.refs.configBoxEl.hasAttribute('hidden'), true);
  assert.equal(comp.refs.expandBtn.textContent, '配置');
  assert.equal(comp.el.querySelector('.toggle-switch'), null);
  assert.equal(comp.el.querySelector('.scan-roots-hint'), null);
  const titleRow = comp.el.querySelector('.settings-action-title-row');
  assert.ok(titleRow, 'Main title should sit in .settings-action-title-row');
  assert.equal(titleRow.querySelector('.settings-action-title')?.textContent, '额外扫描目录');
  assert.equal(titleRow.querySelector('.ui-help-btn'), comp.refs.helpBtnEl);
  assert.equal(comp.refs.helpPopoverEl.hasAttribute('hidden'), true);

  // Clicking or hovering the shared ? button opens the styled HoverPopover (14px even icon, no native title)
  assert.equal(comp.refs.helpBtnEl.getAttribute('title'), null);
  assert.equal(comp.refs.helpBtnEl.querySelector('svg')?.getAttribute('width'), '14');
  comp.refs.helpBtnEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(comp.refs.helpBtnEl.getAttribute('aria-expanded'), 'true');
  assert.equal(comp.refs.helpBtnEl.classList.contains('is-open'), true);
  assert.equal(comp.refs.helpPopoverEl.hasAttribute('hidden'), false);
  assert.equal(comp.refs.helpPopoverEl.children.length, 3);
  assert.match(comp.refs.helpPopoverEl.textContent, /变量：~, \$\{HOME\}, \$\{GEMINI_DIR\}, %APPDATA%/);
  assert.match(comp.refs.helpPopoverEl.textContent, /re:\^\[0-9a-f\]\{32\}\$/);
  assert.doesNotMatch(comp.el.textContent, /orca/i);
  assert.doesNotMatch(comp.refs.addInputEl.getAttribute('placeholder') || '', /orca/i);

  // Platform-specific variable hints: Linux uses XDG_CONFIG_HOME (no APPDATA), macOS omits both
  comp.refs.update({ hostPlatform: 'linux' });
  assert.match(comp.refs.helpPopoverEl.textContent, /\$\{XDG_CONFIG_HOME\}/);
  assert.doesNotMatch(comp.refs.helpPopoverEl.textContent, /APPDATA/);
  comp.refs.update({ hostPlatform: 'darwin' });
  assert.doesNotMatch(comp.refs.helpPopoverEl.textContent, /APPDATA|XDG_CONFIG_HOME/);
  comp.refs.update({ hostPlatform: 'win32' });

  // Locale refresh updates open popover lines and Escape closes cleanly
  setI18nLanguage('en-US');
  comp.refs.refreshLabels();
  assert.match(comp.refs.helpPopoverEl.textContent, /Variables: ~/);
  assert.match(comp.refs.helpPopoverEl.textContent, /re:\^\[0-9a-f\]\{32\}\$/);
  comp.refs.helpBtnEl.dispatchEvent({ type: 'keydown', key: 'Escape', stopPropagation() {} });
  assert.equal(comp.refs.helpPopoverEl.hasAttribute('hidden'), true);
  assert.equal(comp.refs.helpBtnEl.getAttribute('aria-expanded'), 'false');
  assert.equal(comp.refs.helpBtnEl.classList.contains('is-open'), false);
  setI18nLanguage('zh-CN');
  comp.refs.refreshLabels();

  // Click「配置」to expand inline like PromptCacheAlertConfig
  comp.refs.expandBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(comp.refs.configBoxEl.hasAttribute('hidden'), false);
  assert.equal(comp.refs.expandBtn.textContent, '收起');
  assert.ok(layoutCalls >= 1);

  // Invalid regex blocked with inline error
  comp.refs.addInputEl.value = '~/.orca/re:(a+)+$';
  comp.refs.addBtnEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(savedPatches.length, 0);
  assert.equal(comp.refs.errorEl.hasAttribute('hidden'), false);

  // Add two valid entries (variable + regex)
  comp.refs.addInputEl.value = '~/.orca/agy-sessions/*';
  comp.refs.addBtnEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  comp.refs.addInputEl.value = '%APPDATA%\\orca\\agy-sessions\\re:^[0-9a-f]{32}$';
  comp.refs.addBtnEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();

  assert.deepEqual(savedPatches.at(-1), {
    extraScanRoots: ['~/.orca/agy-sessions/*', '%APPDATA%\\orca\\agy-sessions\\re:^[0-9a-f]{32}$'],
  });

  // Match count badges update cleanly from backend status
  comp.refs.update({
    settings: { extraScanRoots: savedPatches.at(-1).extraScanRoots },
    extraScanRootsStatus: { builtInCount: 2, customCount: 4, ruleMatchCounts: [3, 1] },
    hostPlatform: 'win32',
    endpoint: { isRemote: false },
  });
  const rows = comp.refs.listEl.children;
  assert.equal(rows.length, 2);
  const input0 = rows[0].querySelector('.scan-root-input');
  assert.equal(input0.hasAttribute('hidden'), false);
  assert.equal(input0.value, '~/.orca/agy-sessions/*');
  assert.equal(rows[0].querySelector('.scan-root-match-badge').textContent, '3 目录');
  assert.equal(rows[1].querySelector('.scan-root-match-badge').textContent, '1 目录');

  // Focusing existing rule input enters edit state WITHOUT calling select(), hides badge, and Escape reverts cleanly
  let selectCalls = 0;
  input0.select = () => { selectCalls += 1; };
  input0.dispatchEvent({ type: 'focus' });
  assert.equal(selectCalls, 0);
  assert.equal(rows[0].classList.contains('is-editing'), true);
  assert.equal(rows[0].querySelector('.scan-root-match-badge').hasAttribute('hidden'), true);
  input0.value = '~/.orca/edited/*';
  input0.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
  assert.equal(rows[0].classList.contains('is-editing'), false);
  assert.equal(input0.value, '~/.orca/agy-sessions/*');
  assert.equal(rows[0].querySelector('.scan-root-match-badge').hasAttribute('hidden'), false);

  // Visual reorder via handle keyboard ArrowDown moves item 0 -> 1 and persists order
  const handle0 = rows[0].querySelector('.scan-root-drag-handle');
  handle0.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
  await Promise.resolve();
  assert.deepEqual(savedPatches.at(-1), {
    extraScanRoots: ['%APPDATA%\\orca\\agy-sessions\\re:^[0-9a-f]{32}$', '~/.orca/agy-sessions/*'],
  });

  // Delete entry removes item and persists
  const delBtn0 = comp.refs.listEl.children[0].querySelector('.scan-root-del-btn');
  delBtn0.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  assert.deepEqual(savedPatches.at(-1), {
    extraScanRoots: ['~/.orca/agy-sessions/*'],
  });

  // Max rules guard respected
  const maxList = Array.from({ length: MAX_EXTRA_SCAN_ROOTS + 5 }, (_, i) => `~/dir-${i}`);
  assert.equal(normalizeExtraScanRoots(maxList).length, MAX_EXTRA_SCAN_ROOTS);
});
