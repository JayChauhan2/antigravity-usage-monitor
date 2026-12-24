/**
 * @fileoverview 独立扫描线程中的分页会话扫描会话管理器 (`pages.mjs`)。
 *
 * 采用受控短长轮询（单次最长等待 250ms，每消费者最多领先 1 页）兼容桌面端 Sidecar、
 * 独立 WebUI HTTP 与 CDP 窗口桥接，全量扫描与附件体积统计均在专用 Worker 线程完成，
 * 避免阻塞 `/api/telemetry` 与桥接心跳。
 */

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { SESSION_PAGE_WORKER_FILE } from '../core/paths.mjs';

const sessionPageScans = new Map();
const inFlightProducers = new Map(); // producerId -> producer
const inFlightByScope = new Map(); // scopeKey -> producer
const completedSnapshotCache = new Map(); // scopeKey -> { pages, catalog, savedAt, timer }
const SESSION_PAGE_MAX_SCANS = 8;
const SESSION_PAGE_IDLE_MS = 120_000;
const SESSION_SNAPSHOT_TTL_MS = 25_000;
const SESSION_SNAPSHOT_MAX_ENTRIES = 2;
let sessionPageWorker;
let snapshotInvalidationSeq = 0;

function buildSessionScanScopeKey(options = {}) {
  return [
    String(options.geminiDir || ''),
    String(options.backupDir || ''),
    String(options.electronAppDataDir || ''),
    String(options.pricingRevision ?? ''),
    options.skipRecovery ? '1' : '0',
    options.runningClientsOverride ? JSON.stringify(options.runningClientsOverride) : '',
    options.onlineDeleteClientsOverride ? JSON.stringify(options.onlineDeleteClientsOverride) : '',
  ].join('|');
}

function deleteCompletedSnapshot(scopeKey) {
  const entry = completedSnapshotCache.get(scopeKey);
  if (!entry) return;
  clearTimeout(entry.timer);
  completedSnapshotCache.delete(scopeKey);
}

function clearCompletedSnapshots() {
  for (const scopeKey of Array.from(completedSnapshotCache.keys())) {
    deleteCompletedSnapshot(scopeKey);
  }
}

function getFreshCompletedSnapshot(scopeKey) {
  const entry = completedSnapshotCache.get(scopeKey);
  if (!entry) return null;
  if (Date.now() - entry.savedAt >= SESSION_SNAPSHOT_TTL_MS) {
    deleteCompletedSnapshot(scopeKey);
    return null;
  }
  return entry;
}

function assembleCatalogFromFinalPages(finalPages, donePage) {
  const base = donePage?.catalog;
  if (!base || typeof base !== 'object') return null;
  const sessions = [];
  const sessionsByClient = {};
  const desktopProjects = [];
  for (const page of finalPages) {
    if (Array.isArray(page?.sessions) && page.sessions.length > 0) {
      sessions.push(...page.sessions);
    }
    if (page?.clientId && Array.isArray(page?.moves) && page.moves.length > 0) {
      (sessionsByClient[page.clientId] ??= []).push(...page.moves);
    }
    if (Array.isArray(page?.projects) && page.projects.length > 0) {
      desktopProjects.push(...page.projects);
    }
  }
  sessions.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  const migBase = base.migrationCatalog || {
    available: false,
    sqliteSupported: false,
    clients: [],
    sessionsByClient: {},
    desktopProjects: [],
  };
  return {
    ...base,
    sessions,
    migrationCatalog: {
      ...migBase,
      sessionsByClient: {
        ...(migBase.sessionsByClient || {}),
        ...sessionsByClient,
      },
      desktopProjects,
    },
  };
}

function saveCompletedSnapshot(scopeKey, finalPages, donePage, producerMeta = undefined) {
  if (!scopeKey || !donePage?.done) return;
  if (producerMeta && producerMeta.invalidationSeq !== snapshotInvalidationSeq) return;
  const existing = completedSnapshotCache.get(scopeKey);
  if (existing && producerMeta && existing.startedAt > producerMeta.startedAt) return;
  deleteCompletedSnapshot(scopeKey);
  while (completedSnapshotCache.size >= SESSION_SNAPSHOT_MAX_ENTRIES) {
    const oldestKey = completedSnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCompletedSnapshot(oldestKey);
  }
  const pages = [...finalPages, donePage];
  const catalog = assembleCatalogFromFinalPages(finalPages, donePage);
  const timer = setTimeout(() => deleteCompletedSnapshot(scopeKey), SESSION_SNAPSHOT_TTL_MS);
  timer.unref();
  completedSnapshotCache.set(scopeKey, {
    pages,
    catalog,
    startedAt: producerMeta?.startedAt || Date.now(),
    savedAt: Date.now(),
    timer,
  });
}

function wakeProducerWaiters(producer) {
  for (const wake of Array.from(producer.waiters)) {
    producer.waiters.delete(wake);
    wake();
  }
}

function closeProducer(producer, { notifyWorker = true } = {}) {
  if (!producer || producer.closed) return;
  producer.closed = true;
  inFlightProducers.delete(producer.id);
  if (inFlightByScope.get(producer.scopeKey) === producer) {
    inFlightByScope.delete(producer.scopeKey);
  }
  if (notifyWorker) {
    try {
      sessionPageWorker?.postMessage({ action: 'close', id: producer.id });
    } catch {
      // Worker 已关闭时忽略通知
    }
  }
  wakeProducerWaiters(producer);
}

function closeSessionPageScan(scan) {
  sessionPageScans.delete(scan.id);
  clearTimeout(scan.expiry);
  const producer = scan.producer;
  if (producer) {
    producer.readers.delete(scan.id);
    if (producer.readers.size === 0 && !producer.done && !producer.error) {
      closeProducer(producer);
    }
  }
}

export function getCachedSessionScanCatalog(options = {}) {
  const scopeKey = buildSessionScanScopeKey(options);
  return getFreshCompletedSnapshot(scopeKey)?.catalog || null;
}

export function invalidateSessionPages() {
  snapshotInvalidationSeq += 1;
  clearCompletedSnapshots();
  for (const scan of Array.from(sessionPageScans.values())) {
    closeSessionPageScan(scan);
  }
  for (const producer of Array.from(inFlightProducers.values())) {
    closeProducer(producer);
  }
  try {
    sessionPageWorker?.postMessage({ action: 'clear' });
  } catch {
    // Worker 已关闭时忽略通知
  }
}

export async function shutdownSessionPages() {
  snapshotInvalidationSeq += 1;
  clearCompletedSnapshots();
  for (const scan of Array.from(sessionPageScans.values())) {
    closeSessionPageScan(scan);
  }
  for (const producer of Array.from(inFlightProducers.values())) {
    closeProducer(producer, { notifyWorker: false });
  }
  const current = sessionPageWorker;
  sessionPageWorker = undefined;
  if (!current) return;
  try {
    current.postMessage({ action: 'clear' });
  } catch {
    // ignore
  }
  try {
    await current.terminate();
  } catch {
    // ignore
  }
}

function spawnSessionPageWorker() {
  const workerUrl = pathToFileURL(SESSION_PAGE_WORKER_FILE);
  const env = { ...process.env, USAGE_MONITOR_SESSION_SCAN_WORKER: '1' };
  try {
    return new Worker(workerUrl, { execArgv: [], env });
  } catch (error) {
    if (error?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV') throw error;
    return new Worker(workerUrl, { env });
  }
}

function getSessionPageWorker() {
  if (sessionPageWorker) return sessionPageWorker;
  const current = spawnSessionPageWorker();
  sessionPageWorker = current;
  current.on('message', ({ id, page, error }) => {
    const producer = inFlightProducers.get(id);
    if (!producer) return;
    producer.pulling = false;
    if (error) {
      producer.error = error;
      inFlightProducers.delete(id);
      if (inFlightByScope.get(producer.scopeKey) === producer) {
        inFlightByScope.delete(producer.scopeKey);
      }
    } else if (page) {
      producer.pages.push(page);
      if (page.done) {
        producer.done = true;
        inFlightProducers.delete(id);
        if (inFlightByScope.get(producer.scopeKey) === producer) {
          inFlightByScope.delete(producer.scopeKey);
        }
        saveCompletedSnapshot(producer.scopeKey, producer.finalPages, page, producer);
      } else if (!page.preview) {
        producer.finalPages.push(page);
      }
    }
    wakeProducerWaiters(producer);
  });
  function lost(error) {
    if (sessionPageWorker !== current) return;
    sessionPageWorker = undefined;
    const errMsg = String(error?.message || 'Session scan worker stopped');
    for (const producer of Array.from(inFlightProducers.values())) {
      producer.pulling = false;
      producer.error = errMsg;
      inFlightProducers.delete(producer.id);
      if (inFlightByScope.get(producer.scopeKey) === producer) {
        inFlightByScope.delete(producer.scopeKey);
      }
      wakeProducerWaiters(producer);
    }
  }
  current.on('error', lost);
  current.on('exit', () => lost());
  current.unref();
  return current;
}

function requestNextProducerPage(producer, workerOptions = undefined) {
  if (producer.pulling || producer.done || producer.error || producer.closed) return;
  producer.pulling = true;
  const isFirst = !producer.started;
  producer.started = true;
  try {
    getSessionPageWorker().postMessage({
      action: 'next',
      id: producer.id,
      ...(isFirst && workerOptions ? { options: workerOptions } : {}),
    });
  } catch (error) {
    producer.pulling = false;
    producer.error = String(error?.message || error);
    closeProducer(producer, { notifyWorker: false });
  }
}

export async function readSessionPage(request, options = {}) {
  const index = request.index ?? 0;
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid session page');
  if (request.cancel && !request.scanId) return { done: true };
  let scan = sessionPageScans.get(request.scanId);
  if (!scan && (request.scanId || index !== 0)) throw new Error('Session scan expired');

  if (request.cancel) {
    closeSessionPageScan(scan);
    return { done: true };
  }

  let workerOptionsForStart = null;
  if (!scan) {
    if (sessionPageScans.size >= SESSION_PAGE_MAX_SCANS) {
      const finished = [...sessionPageScans.values()].find((entry) => entry.done || entry.error);
      if (finished) closeSessionPageScan(finished);
      else throw new Error('Too many active session scans');
    }
    const forceFresh = request.force === true || request.includePreview === false;
    const scopeKey = buildSessionScanScopeKey(options);

    if (forceFresh) {
      deleteCompletedSnapshot(scopeKey);
    }

    const cachedSnapshot = !forceFresh ? getFreshCompletedSnapshot(scopeKey) : null;
    if (cachedSnapshot) {
      scan = {
        id: randomUUID(),
        index: -1,
        done: false,
        error: null,
        cachedPages: cachedSnapshot.pages,
        producer: null,
      };
      sessionPageScans.set(scan.id, scan);
    } else {
      let producer = !forceFresh ? inFlightByScope.get(scopeKey) || null : null;
      if (!producer || producer.closed || producer.error || producer.done) {
        const { prepareOverlay, ...restOptions } = options || {};
        const telemetryOverlay =
          restOptions.telemetryOverlay !== undefined
            ? restOptions.telemetryOverlay
            : typeof prepareOverlay === 'function'
              ? await prepareOverlay()
              : undefined;
        // 等待准备覆盖层期间，若并发请求已建立同作用域活跃生产者或快照，直接复用
        const postPrepSnapshot = !forceFresh ? getFreshCompletedSnapshot(scopeKey) : null;
        if (postPrepSnapshot) {
          scan = {
            id: randomUUID(),
            index: -1,
            done: false,
            error: null,
            cachedPages: postPrepSnapshot.pages,
            producer: null,
          };
          sessionPageScans.set(scan.id, scan);
        } else {
          const postPrepProducer = !forceFresh ? inFlightByScope.get(scopeKey) || null : null;
          if (postPrepProducer && !postPrepProducer.closed && !postPrepProducer.error && !postPrepProducer.done) {
            producer = postPrepProducer;
          } else {
            producer = {
              id: randomUUID(),
              scopeKey,
              startedAt: Date.now(),
              invalidationSeq: snapshotInvalidationSeq,
              pages: [],
              finalPages: [],
              readers: new Set(),
              waiters: new Set(),
              started: false,
              pulling: false,
              done: false,
              closed: false,
              error: null,
            };
            inFlightProducers.set(producer.id, producer);
            if (!forceFresh) {
              inFlightByScope.set(scopeKey, producer);
            }
            workerOptionsForStart = {
              ...restOptions,
              ...(telemetryOverlay !== undefined ? { telemetryOverlay } : {}),
            };
          }
        }
      }
      if (!scan) {
        scan = {
          id: randomUUID(),
          index: -1,
          done: false,
          error: null,
          cachedPages: null,
          producer,
        };
        producer.readers.add(scan.id);
        sessionPageScans.set(scan.id, scan);
      }
    }
  }

  clearTimeout(scan.expiry);
  scan.expiry = setTimeout(() => closeSessionPageScan(scan), SESSION_PAGE_IDLE_MS);
  scan.expiry.unref();

  if (index !== scan.index) {
    const prevAvailable = scan.index < 0
      || (scan.cachedPages ? Boolean(scan.cachedPages[scan.index]) : Boolean(scan.producer?.pages[scan.index]));
    if (scan.error || scan.done || index !== scan.index + 1 || !prevAvailable) {
      throw new Error('Unexpected session page');
    }
    scan.index = index;
  }

  if (scan.cachedPages) {
    const page = scan.cachedPages[index];
    if (!page) throw new Error('Unexpected session page');
    if (page.done) scan.done = true;
    return { scanId: scan.id, index, ...page };
  }

  const producer = scan.producer;
  if (!producer) throw new Error('Session scan expired');

  if (producer.pages.length <= index && !producer.error && !producer.done) {
    requestNextProducerPage(producer, workerOptionsForStart);
    let timer;
    try {
      await new Promise((resolve) => {
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        producer.waiters.add(onWake);
        timer = setTimeout(() => {
          producer.waiters.delete(onWake);
          resolve();
        }, 250);
      });
    } finally {
      clearTimeout(timer);
    }
  }

  if (!sessionPageScans.has(scan.id)) {
    throw new Error('Session scan expired');
  }
  if (producer.error) {
    scan.error = producer.error;
    throw new Error(producer.error);
  }
  if (scan.index !== index) throw new Error('Unexpected session page');
  const page = producer.pages[index] || null;
  if (page?.done) scan.done = true;
  return { scanId: scan.id, index, ...(page || { pending: true }) };
}
