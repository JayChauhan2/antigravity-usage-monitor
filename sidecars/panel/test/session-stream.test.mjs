import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';
import {
  getCachedSessionScanCatalog,
  invalidateSessionPages,
  shutdownSessionPages,
} from '../backend/sessions/pages.mjs';
import { createMockDom } from './mock-dom.mjs';

const sessionId = (index) => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');

test('session stream previews bounded replayable pages, updates changed attachments and cancels readers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'session-pages-'));
  t.after(async () => {
    invalidateSessionPages();
    await shutdownSessionPages();
    rmSync(root, { recursive: true, force: true });
  });
  const client = join(root, 'antigravity');
  const attachments = join(client, 'brain', sessionId(0), 'nested');
  const tooDeep = join(client, 'brain', sessionId(1), ...Array(15).fill('d'));
  mkdirSync(join(client, 'conversations'), { recursive: true });
  mkdirSync(attachments, { recursive: true });
  mkdirSync(tooDeep, { recursive: true });
  writeFileSync(join(tooDeep, 'excluded.bin'), 'excluded');
  const image = join(attachments, 'example.bin');
  writeFileSync(image, 'image');
  for (let i = 0; i < 120; i += 1) writeFileSync(join(client, 'conversations', `${sessionId(i)}.pb`), 'pb');
  const newest = new Date(Date.now() + 10000);
  utimesSync(join(client, 'conversations', `${sessionId(0)}.pb`), newest, newest);
  const options = {
    sessionOptions: {
      geminiDir: root,
      skipRecovery: true,
      runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
      cacheStore: { listCachedTrajectoryEntries: () => [[sessionId(0), { steps: [{ inputTokens: 7 }] }]] },
    },
  };
  const request = (payload) =>
    dispatchBridgeApiRequest('/api/sessions/list', 'POST', { stream: true, ...payload }, options);
  async function read(scanId, index, includePreview = true) {
    for (;;) {
      const response = await request({ scanId, index, includePreview });
      assert.equal(response.status, 200, response.body);
      const page = JSON.parse(response.body);
      if (!page.pending) return page;
      scanId = page.scanId;
    }
  }
  async function collect(page) {
    const rows = [];
    while (!page.done) {
      assert.ok(page.sessions.length <= 96);
      if (!page.preview) rows.push(...page.sessions);
      page = await read(page.scanId, page.index + 1);
    }
    assert.equal(rows.length, page.catalog.counts.total);
    return { rows, counts: page.catalog.counts };
  }
  const first = await read(undefined, 0);
  assert.equal(first.preview, true);
  assert.equal(first.sessions.length, 96);
  assert.equal(first.sessions[0].sizePending, true);
  assert.deepEqual(await read(first.scanId, 0), first);
  const cold = await collect(first);
  assert.equal(cold.counts.total, 120);
  assert.equal(cold.counts.totalSizeBytes, 245);
  assert.equal(cold.rows.find((r) => r.sessionId === sessionId(0)).telemetry.totalTokens, 7);
  assert.equal(cold.rows.find((r) => r.sessionId === sessionId(1)).sizeTruncated, true);
  const warm = await collect(await read(undefined, 0));
  assert.deepEqual(warm, cold);
  writeFileSync(image, 'larger attachment');
  // OS notifications may arrive after the write has returned.
  let updated;
  const deadline = Date.now() + 5000;
  do {
    const refresh = await read(undefined, 0, false);
    assert.equal(refresh.preview, false);
    updated = await collect(refresh);
    if (updated.counts.totalSizeBytes === 257) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.equal(updated.counts.totalSizeBytes, 257);
  const abandoned = await read(undefined, 0);
  assert.equal((await request({ scanId: abandoned.scanId, cancel: true })).status, 200);
  assert.equal((await request({ scanId: abandoned.scanId, index: 1 })).status, 409);
});

test('a 3000-row session list supports streamed previews, in-flight ensureLoaded sharing, and range selection across virtual windows', async (t) => {
  const oldDoc = globalThis.document;
  const oldWindow = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = { document };
  t.after(() => {
    globalThis.document = oldDoc;
    globalThis.window = oldWindow;
  });
  const { SessionManagerCard } = await import('../src/components/settings/SessionManagerCard.js');
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    sessionId: sessionId(i),
    clientId: 'desktop',
    title: `Session ${i}`,
    lastModifiedMs: 3000 - i,
    sizeBytes: i,
    canDelete: true,
  }));
  let finish;
  let loadCalls = 0;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const card = SessionManagerCard({
    async loadList({ onPage }) {
      loadCalls += 1;
      onPage({ preview: true, clientId: 'desktop', sessions: rows.slice(0, 96) });
      await gate;
      return { sessions: rows, counts: { total: 3000, byClient: { desktop: 3000 } } };
    },
  });
  const load1 = card.refs.ensureLoaded();
  const load2 = card.refs.ensureLoaded();
  let secondSettledEarly = false;
  void load2.then(() => {
    if (!card.refs.isLoaded()) secondSettledEarly = true;
  });
  const list = card.refs.listEl;
  const mounted = () => list.querySelectorAll('.smgr-item');
  assert.ok(mounted().length > 0 && mounted().length < 32);
  assert.ok(card.refs.toggleAllBtn.hasAttribute('disabled'));
  assert.equal(loadCalls, 1);
  finish();
  await Promise.all([load1, load2]);
  assert.equal(secondSettledEarly, false, 'Concurrent ensureLoaded awaits the active streamed scan');
  const first = mounted()[0];
  first.dispatchEvent({ type: 'click', target: first });
  list.scrollTop = rows.length * 78;
  list.dispatchEvent({ type: 'scroll', target: list });
  const last = mounted().at(-1);
  assert.ok(mounted().length < 32);
  assert.ok(last.getAttribute('data-session-key').endsWith(sessionId(2999)));
  last.dispatchEvent({ type: 'click', target: last, shiftKey: true, preventDefault() {} });
  assert.match(card.refs.batchDeleteBtn.textContent, /3000/);
  card.refs.searchInput.value = sessionId(2000);
  card.refs.searchInput.dispatchEvent({ type: 'input', target: card.refs.searchInput });
  assert.equal(mounted().length, 1);
  assert.ok(mounted()[0].classList.contains('is-checked'));
  card.destroy();
});

test('Stage-1 preview streams migration candidates early, coalesces concurrent readers, and reuses short-TTL snapshot cache until forced or invalidated', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'session-shared-preview-'));
  const oldDoc = globalThis.document;
  const oldWindow = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = { document };
  t.after(async () => {
    globalThis.document = oldDoc;
    globalThis.window = oldWindow;
    invalidateSessionPages();
    await shutdownSessionPages();
    rmSync(root, { recursive: true, force: true });
  });

  const { DatabaseSync } = await import('node:sqlite');
  const { SettingsSessionsTab } = await import('../src/views/settings/SettingsSessionsTab.js');
  const deskRoot = join(root, 'antigravity');
  const cliRoot = join(root, 'antigravity-cli');
  for (const dir of [
    join(deskRoot, 'conversations'),
    join(deskRoot, 'brain', sessionId(10)),
    join(cliRoot, 'conversations'),
    join(cliRoot, 'brain', sessionId(20)),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const seedClientDb = (clientDir, cid, title) => {
    const db = new DatabaseSync(join(clientDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT,
        workspace_uris TEXT, status TEXT, project_id TEXT, parent_conversation_id TEXT,
        nesting_depth INTEGER, app_data_dir TEXT
      );
    `);
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time, project_id) VALUES (?, ?, ?, ?, ?)'
    ).run(cid, title, 3, new Date().toISOString(), 'outside-of-project');
    db.close();
    const convDb = new DatabaseSync(join(clientDir, 'conversations', `${cid}.db`));
    convDb.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT);');
    convDb.close();
  };
  seedClientDb(deskRoot, sessionId(10), 'Desktop Preview Session');
  seedClientDb(cliRoot, sessionId(20), 'CLI Preview Session');
  const deskAttachment = join(deskRoot, 'brain', sessionId(10), 'shot.bin');
  writeFileSync(deskAttachment, '1234567890');
  writeFileSync(join(cliRoot, 'brain', sessionId(20), 'cli.bin'), '12345');

  const options = {
    sessionOptions: {
      geminiDir: root,
      skipRecovery: true,
      runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
    },
  };
  const postStream = (payload) =>
    dispatchBridgeApiRequest('/api/sessions/list', 'POST', { stream: true, ...payload }, options);
  async function readNext(scanId, index, extra = {}) {
    for (;;) {
      const res = await postStream({ scanId, index, ...extra });
      assert.equal(res.status, 200, res.body);
      const page = JSON.parse(res.body);
      if (!page.pending) return page;
      scanId = page.scanId;
    }
  }

  // 1. Concurrent readers coalesce onto a single producer and receive Stage-1 migration preview metadata
  const [pA0, pB0] = await Promise.all([readNext(undefined, 0), readNext(undefined, 0)]);
  assert.notEqual(pA0.scanId, pB0.scanId);
  assert.equal(pA0.preview, true);
  assert.equal(pB0.preview, true);
  assert.ok(pA0.migClient, 'Stage-1 preview page emits migClient metadata');
  assert.ok(Array.isArray(pA0.moves) && pA0.moves.length === 1, 'Stage-1 preview page emits migration sessions');
  assert.equal(pA0.moves[0].sizePending, true, 'Stage-1 migration session flags pending attachment size');

  async function drain(firstPage) {
    const pages = [firstPage];
    let cur = firstPage;
    while (!cur.done) {
      cur = await readNext(cur.scanId, cur.index + 1);
      pages.push(cur);
    }
    return pages;
  }
  const [pagesA, pagesB] = await Promise.all([drain(pA0), drain(pB0)]);
  assert.equal(pagesA.at(-1).catalog.migrationCatalog.available, true);
  assert.equal(pagesB.at(-1).catalog.migrationCatalog.available, true);

  // 2. Subsequent non-forced stream hits the short-TTL snapshot cache directly without preview stage
  const cachedFirst = await readNext(undefined, 0);
  assert.equal(cachedFirst.preview, false, 'Cached snapshot replays final pages immediately without preview');
  const cachedCatalog = getCachedSessionScanCatalog({
    geminiDir: root,
    skipRecovery: true,
    runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
    pricingRevision: (await import('../backend/pricing/catalog.mjs')).pricingCatalogRevision,
  });
  assert.equal(cachedCatalog?.migrationCatalog?.available, true);
  assert.equal(cachedCatalog?.sessions?.length, 2);

  // 3. Explicit force: true bypasses the snapshot cache and picks up new attachment bytes
  writeFileSync(deskAttachment, '12345678901234567890');
  invalidateSessionPages();
  const forcedPages = await drain(await readNext(undefined, 0, { force: true, includePreview: false }));
  assert.equal(forcedPages[0].preview, false);
  const forcedDesk = forcedPages.flatMap((p) => p.sessions || []).find((s) => s.sessionId === sessionId(10));
  assert.equal(forcedDesk.brainSizeBytes, 20);

  // 4. SettingsSessionsTab renders migration candidates immediately on Stage-1 preview before Stage-2 completes
  let releaseStage2;
  const stage2Gate = new Promise((resolve) => {
    releaseStage2 = resolve;
  });
  let migCatalogRequests = 0;
  const previewSeq = [
    {
      scanId: 'sim-1',
      index: 0,
      preview: true,
      clientId: 'desktop',
      migSqliteSupported: true,
      migClient: { id: 'desktop', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 1 },
      sessions: [{ sessionId: sessionId(10), clientId: 'desktop', title: 'Desktop Preview', sizePending: true, sizeBytes: 100, canDelete: true }],
      moves: [{ cascadeId: sessionId(10), clientId: 'desktop', title: 'Desktop Preview', stepCount: 3, sizePending: true, sizeBytes: 100, lastModifiedMs: Date.now() }],
      projects: [{ projectId: 'outside-of-project', isOutsideProject: true }],
    },
    {
      scanId: 'sim-1',
      index: 1,
      preview: true,
      clientId: 'cli',
      migSqliteSupported: true,
      migClient: { id: 'cli', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 1 },
      sessions: [{ sessionId: sessionId(20), clientId: 'cli', title: 'CLI Preview', sizePending: true, sizeBytes: 50, canDelete: true }],
      moves: [{ cascadeId: sessionId(20), clientId: 'cli', title: 'CLI Preview', stepCount: 2, sizePending: true, sizeBytes: 50, lastModifiedMs: Date.now() }],
      projects: [],
    },
    {
      scanId: 'sim-1',
      index: 2,
      preview: false,
      clientId: 'desktop',
      sessions: [{ sessionId: sessionId(10), clientId: 'desktop', title: 'Desktop Preview', sizeBytes: 4096, canDelete: true }],
      moves: [{ cascadeId: sessionId(10), clientId: 'desktop', title: 'Desktop Preview', stepCount: 3, sizeBytes: 4096, lastModifiedMs: Date.now() }],
      projects: [{ projectId: 'outside-of-project', isOutsideProject: true }],
    },
    {
      scanId: 'sim-1',
      index: 3,
      preview: false,
      clientId: 'cli',
      sessions: [{ sessionId: sessionId(20), clientId: 'cli', title: 'CLI Preview', sizeBytes: 2048, canDelete: true }],
      moves: [{ cascadeId: sessionId(20), clientId: 'cli', title: 'CLI Preview', stepCount: 2, sizeBytes: 2048, lastModifiedMs: Date.now() }],
      projects: [],
    },
    {
      scanId: 'sim-1',
      index: 4,
      done: true,
      catalog: {
        ok: true,
        clients: [],
        sessions: [],
        counts: { total: 2, byClient: { desktop: 1, cli: 1 } },
        migrationCatalog: {
          available: true,
          sqliteSupported: true,
          clients: [
            { id: 'desktop', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 1 },
            { id: 'cli', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 1 },
          ],
          sessionsByClient: {},
          desktopProjects: [],
        },
        warnings: [],
      },
    },
  ];
  window.sidecar = {
    fetch: async (path, init = {}) => {
      if (path === '/api/session-migration/catalog') {
        migCatalogRequests += 1;
        return { ok: true, status: 200, json: async () => ({ available: false, clients: [], sessionsByClient: {}, desktopProjects: [] }) };
      }
      if (path === '/api/sessions/list') {
        const body = JSON.parse(init.body || '{}');
        const idx = Number(body.index || 0);
        if (idx === 2) await stage2Gate;
        return { ok: true, status: 200, json: async () => previewSeq[idx] };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };

  const tab = SettingsSessionsTab();
  const loadingPromise = tab.refs.ensureLoaded();
  await new Promise((r) => setTimeout(r, 120));
  tab.refs.setActiveMode('migrate');
  assert.equal(
    tab.refs.sessionMigrationCard.el.hasAttribute('hidden'),
    false,
    'Migration card becomes visible during Stage-1 preview without waiting for Stage-2 attachment sizes'
  );
  assert.equal(tab.refs.emptyPanel.hasAttribute('hidden'), true);
  assert.match(tab.refs.sessionMigrationCard.el.textContent, /CLI Preview/);
  assert.match(tab.refs.sessionMigrationCard.el.textContent, /…/);

  releaseStage2();
  await loadingPromise;
  assert.equal(migCatalogRequests, 0, 'Zero duplicate /api/session-migration/catalog requests');
  assert.match(tab.refs.sessionMigrationCard.el.textContent, /2\.0 KB|2 KB/);
  tab.destroy();
});
