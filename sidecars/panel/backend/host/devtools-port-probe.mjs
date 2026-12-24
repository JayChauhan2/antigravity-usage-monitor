/**
 * @fileoverview `DevToolsActivePort` 双行解析器、防碰撞 `/json/version` 快速探活与陈旧端口有界负缓存。
 *
 * 解决宿主崩溃、升级或无参重启后残留陈旧 `DevToolsActivePort` 文件引发的三类问题：
 * 1. Windows 回环死端口连接每次白等 ~1–1.5s TCP SYN 重传超时；
 * 2. 陈旧端口文件明确标出 `stalePortDetected`（供 UI 展示「陈旧端口一键重启恢复」引导，避免误导为防火墙拦截）；
 * 3. 旧端口号恰巧被其他本地开发服务（Vite / Webpack / 另一 Chromium 实例）复用时的身份碰撞。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';

const DEVTOOLS_PROBE_DEFAULT_TIMEOUT_MS = 1000;

const DEVTOOLS_PROBE_TIMEOUT_NEG_TTL_MS = 15_000;

const DEVTOOLS_PROCESS_SCAN_COOLDOWN_MS = 15_000;

const DEVTOOLS_PROCESS_SCAN_MAX_PORTS = 24;

const DEVTOOLS_PROBE_REFUSED_NEG_TTL_MS = 60_000;

const DEVTOOLS_PROBE_MAX_NEGATIVE_CACHE = 64;

const DEVTOOLS_PROBE_MAX_BODY_BYTES = 16 * 1024;

const DEVTOOLS_PROBE_MAX_LIST_BODY_BYTES = 256 * 1024;

const BROWSER_CDP_WS_URL_RE =
  /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(\/devtools\/browser\/[^\s/?#]+)$/i;

const WIN_PRODUCT_BY_IMAGE_NAME = Object.freeze({
  'antigravity ide.exe': 'ide',
  'antigravity.exe': 'desktop',
  'code.exe': 'vscode',
  'code - insiders.exe': 'vscode',
});

const PERMANENT_IDENTITY_MISMATCH_REASONS = new Set([
  'browser_ws_path_mismatch',
  'not_devtools_endpoint',
  'missing_browser_ws_url',
  'invalid_version_payload',
]);

const HARD_DEVTOOLS_PORT_FAILURE_REASONS = new Set([
  'ECONNREFUSED',
  ...PERMANENT_IDENTITY_MISMATCH_REASONS,
]);

/**
 * 判断 `DevToolsActivePort` 探活失败原因是否属于明确的硬性拒绝或身份碰撞
 * （而非系统休眠/待机、瞬时断连、超时或截断响应等可自愈瞬态错误）。
 *
 * @param {unknown} reason
 * @returns {boolean}
 */
export function isHardDevToolsPortFailureReason(reason) {
  return HARD_DEVTOOLS_PORT_FAILURE_REASONS.has(String(reason || ''));
}

let cachedDevToolsNodeHttpPromise = null;
let cachedDevToolsNodeChildProcessPromise = null;

async function getDevToolsProbeHttpModule() {
  if (!cachedDevToolsNodeHttpPromise) {
    cachedDevToolsNodeHttpPromise = import('node:http').then((mod) => mod.default || mod);
  }
  return cachedDevToolsNodeHttpPromise;
}

async function getDevToolsProbeChildProcessModule() {
  if (!cachedDevToolsNodeChildProcessPromise) {
    cachedDevToolsNodeChildProcessPromise = import('node:child_process').then(
      (mod) => mod.default || mod
    );
  }
  return cachedDevToolsNodeChildProcessPromise;
}

async function execDevToolsProbeCommand(command, args, opts) {
  const cp = await getDevToolsProbeChildProcessModule();
  return new Promise((resolve, reject) => {
    cp.execFile(command, args, opts, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

/**
 * 根据 `DevToolsActivePort` 候选路径识别其所属宿主产品（`'ide'`、`'vscode'` 或 `'desktop'`）。
 *
 * @param {unknown} filePath
 * @returns {'ide'|'vscode'|'desktop'}
 */
export function classifyDevToolsPortProduct(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  if (/(?:^|\/)antigravity[\s_-]*ide(?:\/|$)/i.test(norm) || /\.antigravity-ide(?:\/|$)/i.test(norm)) {
    return 'ide';
  }
  if (
    /(?:^|\/)(?:code|code\s*-\s*insiders|code-insiders)\/devtoolsactiveport$/i.test(norm) ||
    /(?:^|\/)\.vscode(?:-insiders)?(?:\/|$)/i.test(norm)
  ) {
    return 'vscode';
  }
  return 'desktop';
}

/**
 * 解析 `DevToolsActivePort` 文件内容（第 1 行本地调试端口，第 2 行可选 `/devtools/browser/<id>` 路径）。
 *
 * @param {unknown} rawText
 * @returns {{ port: number, browserWsPath: string }|null}
 */
export function parseDevToolsActivePortDescriptor(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const lines = rawText.split(/\r?\n/);
  const firstLine = String(lines[0] || '').trim();
  if (!/^\d+$/.test(firstLine)) return null;
  const port = Number(firstLine);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const secondLine = String(lines[1] || '').trim();
  const browserWsPath = secondLine.startsWith('/') ? secondLine : '';
  return { port, browserWsPath };
}

/**
 * 校验 `/json/version` 返回体是否为合法的 Chromium DevTools 实例，并在提供 `expectedBrowserWsPath` 时防端口复用碰撞。
 *
 * @param {unknown} versionPayload
 * @param {string} [expectedBrowserWsPath='']
 * @returns {{ valid: boolean, reason: string }}
 */
export function verifyDevToolsBrowserIdentity(versionPayload, expectedBrowserWsPath = '') {
  if (!versionPayload || typeof versionPayload !== 'object' || Array.isArray(versionPayload)) {
    return { valid: false, reason: 'invalid_version_payload' };
  }
  const wsUrl = String(versionPayload.webSocketDebuggerUrl || '').trim();
  const browserLabel = String(versionPayload.Browser || versionPayload['Protocol-Version'] || '').trim();
  if (!wsUrl && !browserLabel) {
    return { valid: false, reason: 'not_devtools_endpoint' };
  }
  const cleanExpectedPath = String(expectedBrowserWsPath || '').trim();
  if (cleanExpectedPath && wsUrl) {
    try {
      const parsed = new URL(wsUrl);
      if (parsed.pathname !== cleanExpectedPath) {
        return { valid: false, reason: 'browser_ws_path_mismatch' };
      }
    } catch {
      if (!wsUrl.endsWith(cleanExpectedPath)) {
        return { valid: false, reason: 'browser_ws_path_mismatch' };
      }
    }
  } else if (cleanExpectedPath && !wsUrl) {
    return { valid: false, reason: 'missing_browser_ws_url' };
  }
  return { valid: true, reason: 'ok' };
}

/**
 * 校验 `/json/list` 回退探活响应是否为合法的 Chromium DevTools 目标列表（用于仅实现 `/json/list` 的精简调试代理）。
 *
 * @param {unknown} listPayload
 * @returns {boolean}
 */
export function isValidDevToolsTargetList(listPayload) {
  if (!Array.isArray(listPayload)) return false;
  for (const item of listPayload) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const hasCdpShape =
      typeof item.url === 'string' ||
      typeof item.webSocketDebuggerUrl === 'string' ||
      typeof item.type === 'string';
    if (!hasCdpShape) return false;
  }
  return true;
}

async function defaultFetchLocalDevToolsJson(
  port,
  urlPath,
  timeoutMs = DEVTOOLS_PROBE_DEFAULT_TIMEOUT_MS,
  maxBodyBytes = DEVTOOLS_PROBE_MAX_BODY_BYTES
) {
  const http = await getDevToolsProbeHttpModule();
  return new Promise((resolve, reject) => {
    let settled = false;
    let hardTimer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (err) reject(err);
      else resolve(val);
    };
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        timeout: timeoutMs,
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        res.on('error', (err) => finish(err));
        res.on('aborted', () => finish(new Error('RESPONSE_ABORTED')));
        if (res.statusCode !== 200) {
          res.resume();
          finish(new Error(`HTTP_${res.statusCode || 0}`));
          return;
        }
        let raw = '';
        let bytes = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > maxBodyBytes) {
            req.destroy(new Error('RESPONSE_TOO_LARGE'));
            return;
          }
          raw += chunk;
        });
        res.on('end', () => {
          if (res.complete === false) {
            finish(new Error('RESPONSE_INCOMPLETE'));
            return;
          }
          try {
            finish(null, JSON.parse(raw));
          } catch {
            finish(new Error('INVALID_JSON'));
          }
        });
        res.on('close', () => {
          if (!settled && res.complete === false) {
            finish(new Error('RESPONSE_INCOMPLETE'));
          }
        });
      }
    );
    hardTimer = setTimeout(() => {
      req.destroy(new Error('PROBE_TIMEOUT'));
      finish(new Error('PROBE_TIMEOUT'));
    }, timeoutMs + 50);
    hardTimer.unref?.();
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('PROBE_TIMEOUT'));
    });
    req.on('error', (err) => finish(err));
  });
}

async function defaultFetchDevToolsVersion(port, timeoutMs = DEVTOOLS_PROBE_DEFAULT_TIMEOUT_MS) {
  return defaultFetchLocalDevToolsJson(
    port,
    '/json/version',
    timeoutMs,
    DEVTOOLS_PROBE_MAX_BODY_BYTES
  );
}

async function defaultFetchDevToolsList(port, timeoutMs = DEVTOOLS_PROBE_DEFAULT_TIMEOUT_MS) {
  return defaultFetchLocalDevToolsJson(
    port,
    '/json/list',
    timeoutMs,
    DEVTOOLS_PROBE_MAX_LIST_BODY_BYTES
  );
}

/**
 * 校验 `/json/version` 返回体是否为 Chromium/Electron 主浏览器的 CDP 端点（排除 Node utility inspector 等服务），
 * 并提取 `/devtools/browser/<id>` 路径及可辨识的宿主产品类型。
 *
 * @param {unknown} versionPayload
 * @returns {{ valid: boolean, browserWsPath: string, detectedProduct: ''|'ide'|'desktop' }}
 */
function inspectBrowserCdpVersionPayload(versionPayload) {
  if (!verifyDevToolsBrowserIdentity(versionPayload, '').valid) {
    return { valid: false, browserWsPath: '', detectedProduct: '' };
  }
  const wsUrl = String(versionPayload?.webSocketDebuggerUrl || '').trim();
  const match = BROWSER_CDP_WS_URL_RE.exec(wsUrl);
  if (!match || !match[1]) {
    return { valid: false, browserWsPath: '', detectedProduct: '' };
  }
  const ua = String(versionPayload?.['User-Agent'] || '');
  let detectedProduct = '';
  if (/\bAntigravityIDE\//i.test(ua)) {
    detectedProduct = 'ide';
  } else if (/\bAntigravity\//i.test(ua)) {
    detectedProduct = 'desktop';
  }
  return { valid: true, browserWsPath: match[1], detectedProduct };
}

export function parseWindowsNetstatListeningPorts(netstatOut, pidToProduct) {
  if (typeof netstatOut !== 'string' || !(pidToProduct instanceof Map) || pidToProduct.size === 0) {
    return [];
  }
  const found = [];
  const seenPorts = new Set();
  for (const rawLine of netstatOut.split(/\r?\n/)) {
    const cols = rawLine.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP$/i.test(cols[0])) continue;
    const foreignAddr = cols[2] || '';
    const isListening =
      /\bLISTENING\b/i.test(rawLine) || foreignAddr === '0.0.0.0:0' || foreignAddr === '[::]:0';
    if (!isListening) continue;
    const pid = cols[cols.length - 1];
    const product = pidToProduct.get(pid);
    if (!product) continue;
    const addrMatch = /^(?:127\.0\.0\.1|\[::1\]):(\d+)$/.exec(cols[1]);
    if (!addrMatch) continue;
    const port = Number(addrMatch[1]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || seenPorts.has(port)) continue;
    seenPorts.add(port);
    found.push({ product, port });
    if (found.length >= DEVTOOLS_PROCESS_SCAN_MAX_PORTS) break;
  }
  return found;
}

/**
 * 在 Windows 下通过系统原生 `tasklist` + `netstat`（零 PowerShell、隐藏窗口）枚举仍存活的目标宿主进程
 * 在本机回环地址监听的 TCP 端口，用于 `DevToolsActivePort` 被二次拉起瞬态覆盖后自动找回真实 CDP 端口。
 *
 * @param {Set<'ide'|'desktop'|'vscode'>} targetProducts
 * @returns {Promise<Array<{ product: 'ide'|'desktop'|'vscode', port: number }>>}
 */
async function discoverWindowsProcessListeningPorts(targetProducts) {
  if (!(targetProducts instanceof Set) || targetProducts.size === 0) {
    return [];
  }
  const execOpts = {
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  };
  let taskOut = '';
  try {
    taskOut = await execDevToolsProbeCommand('tasklist', ['/FO', 'CSV', '/NH'], execOpts);
  } catch {
    return [];
  }
  /** @type {Map<string, 'ide'|'desktop'|'vscode'>} */
  const pidToProduct = new Map();
  for (const rawLine of taskOut.split(/\r?\n/)) {
    const match = rawLine.match(/^"([^"]+)","(\d+)"/);
    if (!match) continue;
    const product = WIN_PRODUCT_BY_IMAGE_NAME[match[1].trim().toLowerCase()];
    if (product && targetProducts.has(product)) {
      pidToProduct.set(match[2], product);
    }
  }
  if (pidToProduct.size === 0) {
    return [];
  }
  let netstatOut = '';
  try {
    netstatOut = await execDevToolsProbeCommand('netstat', ['-ano', '-p', 'tcp'], execOpts);
  } catch {
    return [];
  }
  return parseWindowsNetstatListeningPorts(netstatOut, pidToProduct);
}

/**
 * 创建带陈旧端口文件有界负缓存（默认 64 条）的 `DevToolsActivePort` 快速探活器。
 *
 * @param {{
 *   timeoutMs?: number,
 *   maxNegativeCacheEntries?: number,
 *   fetchVersionFn?: ((port: number, timeoutMs: number) => Promise<any>)|null,
 *   fetchListFn?: ((port: number, timeoutMs: number) => Promise<any>)|null,
 *   fsOps?: { existsSync?: typeof existsSync, readFileSync?: typeof readFileSync, statSync?: typeof statSync }|null,
 * }} [options]
 */
export function createDevToolsPortProber(options = {}) {
  const timeoutMs = Math.max(80, Number(options.timeoutMs) || DEVTOOLS_PROBE_DEFAULT_TIMEOUT_MS);
  const timeoutNegTtlMs = Math.max(
    100,
    Number(options.timeoutNegativeTtlMs) || DEVTOOLS_PROBE_TIMEOUT_NEG_TTL_MS
  );
  const refusedNegTtlMs = Math.max(
    100,
    Number(options.refusedNegativeTtlMs) || DEVTOOLS_PROBE_REFUSED_NEG_TTL_MS
  );
  const nowFn = options.nowFn || Date.now;
  const maxCache = Math.max(8, Number(options.maxNegativeCacheEntries) || DEVTOOLS_PROBE_MAX_NEGATIVE_CACHE);
  const fetchVersion = options.fetchVersionFn || defaultFetchDevToolsVersion;
  const fetchList =
    options.fetchListFn ||
    (options.fetchVersionFn
      ? async () => {
          throw new Error('HTTP_404');
        }
      : defaultFetchDevToolsList);
  const fsExists = options.fsOps?.existsSync || existsSync;
  const fsRead = options.fsOps?.readFileSync || readFileSync;
  const fsStat = options.fsOps?.statSync || statSync;
  const platform = options.platform || process.platform;
  const processFallbackEnabled = Boolean(options.enableProcessFallback) && platform === 'win32';
  const discoverProcessPorts =
    typeof options.discoverProcessPortsFn === 'function'
      ? options.discoverProcessPortsFn
      : processFallbackEnabled
        ? discoverWindowsProcessListeningPorts
        : null;
  const processScanCooldownMs = Math.max(
    1000,
    Number(options.processScanCooldownMs) || DEVTOOLS_PROCESS_SCAN_COOLDOWN_MS
  );

  /** @type {Map<string, { mtimeMs: number, size: number, port: number, browserWsPath: string, reason: string, cachedAtMs?: number }>} */
  const negativeCache = new Map();
  /** @type {Map<string, { mtimeMs: number, size: number, port: number, browserWsPath: string }>} */
  const verifiedLiveFiles = new Map();
  /** @type {Map<'ide'|'desktop'|'vscode', Array<{ port: number, browserWsPath: string }>>} */
  const recoveredLiveByProduct = new Map();
  /** @type {Map<'ide'|'desktop'|'vscode', { lastScanAtMs: number, consecutiveMisses: number, staleSig: string }>} */
  const processScanStateByProduct = new Map();

  function computeProcessScanCooldownForMisses(consecutiveMisses) {
    if (consecutiveMisses <= 1) return processScanCooldownMs;
    if (consecutiveMisses === 2) return processScanCooldownMs * 4;
    return processScanCooldownMs * 20;
  }

  function rememberNegative(filePath, entry) {
    if (!filePath) return;
    negativeCache.delete(filePath);
    if (negativeCache.size >= maxCache) {
      const oldestKey = negativeCache.keys().next().value;
      if (oldestKey !== undefined) negativeCache.delete(oldestKey);
    }
    negativeCache.set(filePath, entry);
  }

  function rememberVerifiedLive(filePath, entry) {
    if (!filePath) return;
    verifiedLiveFiles.delete(filePath);
    if (verifiedLiveFiles.size >= maxCache) {
      const oldestKey = verifiedLiveFiles.keys().next().value;
      if (oldestKey !== undefined) verifiedLiveFiles.delete(oldestKey);
    }
    verifiedLiveFiles.set(filePath, entry);
  }

  function matchesVerifiedLive(filePath, item) {
    if (!filePath || !item) return false;
    const prev = verifiedLiveFiles.get(filePath);
    return Boolean(
      prev &&
        prev.mtimeMs === item.mtimeMs &&
        prev.size === item.size &&
        prev.port === item.port &&
        prev.browserWsPath === item.browserWsPath
    );
  }

  /**
   * 扫描并并发探活候选 `DevToolsActivePort` 文件与显式环境变量端口。
   *
   * @param {{
   *   candidateFiles?: string[],
   *   explicitPortsRaw?: string,
   * }} [params]
   */
  async function probeActiveDevToolsPorts({ candidateFiles = [], explicitPortsRaw = '' } = {}) {
    const staleFiles = [];
    const transientTimeoutFiles = [];
    const staleProductsSet = new Set();
    const liveProductsSet = new Set();
    const candidateProductsSet = new Set();
    /** @type {Map<'ide'|'desktop'|'vscode', string[]>} */
    const fileSigsByProduct = new Map();
    /** @type {Array<{ source: 'file'|'env', filePath: string, product: 'ide'|'desktop'|'vscode', port: number, browserWsPath: string, mtimeMs: number, size: number }>} */
    const toProbe = [];

    for (const rawFile of Array.isArray(candidateFiles) ? candidateFiles : []) {
      const filePath = String(rawFile || '').trim();
      if (!filePath) continue;
      candidateProductsSet.add(classifyDevToolsPortProduct(filePath));
      let rawText = '';
      let mtimeMs = 0;
      let size = 0;
      try {
        if (!fsExists(filePath)) {
          negativeCache.delete(filePath);
          verifiedLiveFiles.delete(filePath);
          continue;
        }
        const st = fsStat(filePath);
        mtimeMs = Number(st?.mtimeMs || 0);
        size = Number(st?.size || 0);
        rawText = String(fsRead(filePath, 'utf8') || '');
      } catch {
        continue;
      }

      const desc = parseDevToolsActivePortDescriptor(rawText);
      if (!desc) {
        negativeCache.delete(filePath);
        verifiedLiveFiles.delete(filePath);
        continue;
      }

      const product = classifyDevToolsPortProduct(filePath);
      const sigList = fileSigsByProduct.get(product) || [];
      sigList.push(`${filePath}:${mtimeMs}:${size}:${desc.port}:${desc.browserWsPath}`);
      fileSigsByProduct.set(product, sigList);
      const cachedNeg = negativeCache.get(filePath);
      const isCachedNegExpired = (() => {
        if (!cachedNeg) return false;
        if (PERMANENT_IDENTITY_MISMATCH_REASONS.has(cachedNeg.reason)) {
          return false;
        }
        const ageMs = nowFn() - Number(cachedNeg.cachedAtMs || 0);
        if (cachedNeg.reason === 'ECONNREFUSED') {
          return ageMs >= refusedNegTtlMs;
        }
        return ageMs >= timeoutNegTtlMs;
      })();
      if (
        cachedNeg &&
        !isCachedNegExpired &&
        cachedNeg.mtimeMs === mtimeMs &&
        cachedNeg.size === size &&
        cachedNeg.port === desc.port &&
        cachedNeg.browserWsPath === desc.browserWsPath
      ) {
        // 刷新 LRU 顺序并零网络开销跳过已知陈旧死端口文件
        rememberNegative(filePath, cachedNeg);
        staleFiles.push({ filePath, port: desc.port, product, reason: cachedNeg.reason });
        staleProductsSet.add(product);
        continue;
      }
      if (isCachedNegExpired) {
        negativeCache.delete(filePath);
      }

      toProbe.push({
        source: 'file',
        filePath,
        product,
        port: desc.port,
        browserWsPath: desc.browserWsPath,
        mtimeMs,
        size,
      });
    }

    const rawEnvPorts = String(explicitPortsRaw || '').trim();
    if (rawEnvPorts) {
      for (const token of rawEnvPorts.split(/[\s,]+/)) {
        if (!/^\d+$/.test(token)) continue;
        const p = Number(token);
        if (Number.isInteger(p) && p > 0 && p <= 65535) {
          toProbe.push({
            source: 'env',
            filePath: '',
            product: 'desktop',
            port: p,
            browserWsPath: '',
            mtimeMs: 0,
            size: 0,
          });
        }
      }
    }

    /** @type {Map<number, Promise<{ ok: boolean, mode?: 'version'|'list_fallback', payload?: any, errorReason?: string }>>} */
    const inflightByPort = new Map();
    for (const item of toProbe) {
      if (!inflightByPort.has(item.port)) {
        inflightByPort.set(
          item.port,
          Promise.resolve()
            .then(() => fetchVersion(item.port, timeoutMs))
            .then((payload) => ({ ok: true, mode: /** @type {const} */ ('version'), payload }))
            .catch(async (err) => {
              const codeOrMsg = String(err?.code || err?.message || 'unreachable');
              if (codeOrMsg === 'HTTP_404') {
                try {
                  const listPayload = await fetchList(item.port, timeoutMs);
                  if (isValidDevToolsTargetList(listPayload)) {
                    return {
                      ok: true,
                      mode: /** @type {const} */ ('list_fallback'),
                      payload: listPayload,
                    };
                  }
                } catch {
                  // `/json/list` 也失败或非 JSON 时判定为非 DevTools 服务
                }
                return { ok: false, errorReason: 'not_devtools_endpoint' };
              }
              return {
                ok: false,
                errorReason: codeOrMsg,
              };
            })
        );
      }
    }

    const livePorts = [];
    const seenLivePorts = new Set();
    const vsCodeLivePortsSet = new Set();
    let explicitPortUnreachable = false;

    for (const item of toProbe) {
      const probeRes = await inflightByPort.get(item.port);
      if (probeRes && probeRes.ok) {
        const identity =
          probeRes.mode === 'list_fallback'
            ? { valid: true, reason: 'ok_list_fallback' }
            : verifyDevToolsBrowserIdentity(probeRes.payload, item.browserWsPath);
        if (identity.valid) {
          if (item.filePath) {
            negativeCache.delete(item.filePath);
            rememberVerifiedLive(item.filePath, {
              mtimeMs: item.mtimeMs,
              size: item.size,
              port: item.port,
              browserWsPath: item.browserWsPath,
            });
          }
          if (item.source === 'file') {
            liveProductsSet.add(item.product);
            if (item.product === 'vscode') {
              vsCodeLivePortsSet.add(item.port);
            }
          }
          if (!seenLivePorts.has(item.port)) {
            seenLivePorts.add(item.port);
            livePorts.push(item.port);
          }
          continue;
        }
        if (item.source === 'file') {
          verifiedLiveFiles.delete(item.filePath);
          rememberNegative(item.filePath, {
            mtimeMs: item.mtimeMs,
            size: item.size,
            port: item.port,
            browserWsPath: item.browserWsPath,
            reason: identity.reason,
            cachedAtMs: nowFn(),
          });
          staleFiles.push({
            filePath: item.filePath,
            port: item.port,
            product: item.product,
            reason: identity.reason,
          });
          staleProductsSet.add(item.product);
        } else {
          explicitPortUnreachable = true;
        }
        continue;
      }

      const failReason = probeRes?.errorReason || 'unreachable';
      if (item.source === 'file') {
        const isTransientBusyLivePort =
          !isHardDevToolsPortFailureReason(failReason) && matchesVerifiedLive(item.filePath, item);
        if (isTransientBusyLivePort) {
          // 已经成功连通的活端口在高负载或系统待机瞬断（超时、ECONNRESET 等）时不封禁，下一轮立即复测
          transientTimeoutFiles.push({
            filePath: item.filePath,
            port: item.port,
            product: item.product,
            reason: failReason,
          });
        } else {
          verifiedLiveFiles.delete(item.filePath);
          rememberNegative(item.filePath, {
            mtimeMs: item.mtimeMs,
            size: item.size,
            port: item.port,
            browserWsPath: item.browserWsPath,
            reason: failReason,
            cachedAtMs: nowFn(),
          });
          staleFiles.push({
            filePath: item.filePath,
            port: item.port,
            product: item.product,
            reason: failReason,
          });
          staleProductsSet.add(item.product);
        }
      } else {
        explicitPortUnreachable = true;
      }
    }

    for (const prod of liveProductsSet) {
      recoveredLiveByProduct.delete(prod);
      processScanStateByProduct.delete(prod);
    }

    const missingProducts = new Set();
    for (const prod of candidateProductsSet) {
      if (liveProductsSet.has(prod)) continue;
      if (staleProductsSet.has(prod) || recoveredLiveByProduct.has(prod)) {
        missingProducts.add(prod);
      } else {
        processScanStateByProduct.delete(prod);
      }
    }

    const recoveryTimeoutMs = Math.min(timeoutMs, 650);
    const registerRecoveredPort = (product, port, browserWsPath) => {
      if (!candidateProductsSet.has(product)) return;
      liveProductsSet.add(product);
      if (product === 'vscode') {
        vsCodeLivePortsSet.add(port);
      }
      if (!seenLivePorts.has(port)) {
        seenLivePorts.add(port);
        livePorts.push(port);
      }
      const existingList = recoveredLiveByProduct.get(product) || [];
      if (!existingList.some((entry) => entry.port === port && entry.browserWsPath === browserWsPath)) {
        const nextList = existingList.filter((entry) => entry.port !== port);
        nextList.push({ port, browserWsPath });
        recoveredLiveByProduct.set(product, nextList);
      }
      missingProducts.delete(product);
    };

    if (missingProducts.size > 0 && recoveredLiveByProduct.size > 0) {
      const cachedChecks = [];
      for (const prod of Array.from(missingProducts)) {
        const entries = recoveredLiveByProduct.get(prod);
        if (!Array.isArray(entries) || entries.length === 0) continue;
        for (const entry of entries) {
          if (seenLivePorts.has(entry.port)) {
            registerRecoveredPort(prod, entry.port, entry.browserWsPath);
            continue;
          }
          cachedChecks.push({ prod, entry });
        }
      }
      if (cachedChecks.length > 0) {
        const settled = await Promise.allSettled(
          cachedChecks.map(async ({ prod, entry }) => {
            const payload = await fetchVersion(entry.port, recoveryTimeoutMs);
            const inspected = inspectBrowserCdpVersionPayload(payload);
            const pathMatches =
              inspected.valid &&
              (!entry.browserWsPath || inspected.browserWsPath === entry.browserWsPath);
            return { prod, entry, ok: pathMatches, inspected };
          })
        );
        const stillLiveByProd = new Map();
        for (const item of settled) {
          if (item.status !== 'fulfilled' || !item.value?.ok) continue;
          const { prod, entry, inspected } = item.value;
          if (!stillLiveByProd.has(prod)) stillLiveByProd.set(prod, []);
          stillLiveByProd.get(prod).push({
            port: entry.port,
            browserWsPath: inspected.browserWsPath,
          });
          registerRecoveredPort(prod, entry.port, inspected.browserWsPath);
        }
        for (const { prod } of cachedChecks) {
          if (!stillLiveByProd.has(prod)) {
            recoveredLiveByProduct.delete(prod);
          } else {
            recoveredLiveByProduct.set(prod, stillLiveByProd.get(prod));
          }
        }
      }
    }

    if (missingProducts.size > 0 && typeof discoverProcessPorts === 'function') {
      const scanNowMs = nowFn();
      const staleSigByProduct = new Map();
      const eligibleProducts = new Set();
      for (const prod of missingProducts) {
        const staleSig = (fileSigsByProduct.get(prod) || []).slice().sort().join('|');
        staleSigByProduct.set(prod, staleSig);
        const prevState = processScanStateByProduct.get(prod);
        const sigChanged = Boolean(prevState && prevState.staleSig !== staleSig);
        if (!prevState || sigChanged) {
          eligibleProducts.add(prod);
          continue;
        }
        const cooldownMs = computeProcessScanCooldownForMisses(prevState.consecutiveMisses);
        if (scanNowMs - prevState.lastScanAtMs >= cooldownMs) {
          eligibleProducts.add(prod);
        }
      }

      if (eligibleProducts.size > 0) {
        const procCandidates = await Promise.resolve(discoverProcessPorts(eligibleProducts)).catch(
          () => []
        );
        const filteredCandidates = (Array.isArray(procCandidates) ? procCandidates : [])
          .filter(
            (cand) =>
              cand &&
              Number.isInteger(cand.port) &&
              cand.port >= 1024 &&
              cand.port <= 65535 &&
              !seenLivePorts.has(cand.port)
          )
          .slice(0, DEVTOOLS_PROCESS_SCAN_MAX_PORTS);
        const recoveredThisScan = new Set();
        if (filteredCandidates.length > 0) {
          const settled = await Promise.allSettled(
            filteredCandidates.map(async (cand) => {
              const payload = await fetchVersion(cand.port, recoveryTimeoutMs);
              const inspected = inspectBrowserCdpVersionPayload(payload);
              return { cand, inspected };
            })
          );
          for (const item of settled) {
            if (item.status !== 'fulfilled' || !item.value?.inspected?.valid) continue;
            const { cand, inspected } = item.value;
            const resolvedProd =
              cand.product && candidateProductsSet.has(cand.product)
                ? cand.product
                : inspected.detectedProduct && candidateProductsSet.has(inspected.detectedProduct)
                  ? inspected.detectedProduct
                  : '';
            if (resolvedProd && candidateProductsSet.has(resolvedProd)) {
              registerRecoveredPort(resolvedProd, cand.port, inspected.browserWsPath);
              recoveredThisScan.add(resolvedProd);
            }
          }
        }
        for (const prod of eligibleProducts) {
          const staleSig = staleSigByProduct.get(prod) || '';
          const prev = processScanStateByProduct.get(prod);
          const sigChanged = Boolean(prev && prev.staleSig !== staleSig);
          const prevMisses = prev && !sigChanged ? prev.consecutiveMisses : 0;
          processScanStateByProduct.set(prod, {
            lastScanAtMs: scanNowMs,
            consecutiveMisses: recoveredThisScan.has(prod) ? 0 : Math.min(4, prevMisses + 1),
            staleSig,
          });
        }
      }
    }

    for (const prod of liveProductsSet) {
      staleProductsSet.delete(prod);
    }
    const effectiveStaleFiles = staleFiles.filter((item) => !liveProductsSet.has(item.product));

    return {
      livePorts,
      vsCodeLivePorts: Array.from(vsCodeLivePortsSet),
      liveProducts: Array.from(liveProductsSet),
      staleFiles: effectiveStaleFiles,
      transientTimeoutFiles,
      hasTransientTimeout: transientTimeoutFiles.length > 0,
      staleProducts: Array.from(staleProductsSet),
      stalePortDetected: effectiveStaleFiles.length > 0,
      explicitPortUnreachable,
    };
  }

  return {
    probeActiveDevToolsPorts,
    getRecoveredLivePorts: ({ includeVsCode = true } = {}) => {
      const out = [];
      const seen = new Set();
      for (const [prod, entries] of recoveredLiveByProduct.entries()) {
        if (!includeVsCode && prod === 'vscode') continue;
        for (const entry of entries || []) {
          if (entry?.port && !seen.has(entry.port)) {
            seen.add(entry.port);
            out.push(entry.port);
          }
        }
      }
      return out;
    },
    clearCache: () => {
      negativeCache.clear();
      verifiedLiveFiles.clear();
      recoveredLiveByProduct.clear();
      processScanStateByProduct.clear();
    },
    getNegativeCacheSize: () => negativeCache.size,
  };
}

/**
 * 结合当前宿主产品身份、DevTools 探活报告与已发现的主窗口目标，计算当前宿主自身是否已连通调试端口及是否存在陈旧端口。
 * 当 `ownHostProduct` 明确为 `'desktop'` 或 `'ide'` 时，另一端已挂载不会掩盖当前宿主缺失调试端口的状态。
 *
 * @param {{
 *   ownHostProduct?: 'desktop'|'ide'|'',
 *   probeReport?: Record<string, any>|null,
 *   discoveredTargets?: Array<Record<string, any>>,
 * }} [options]
 */
export function resolveCurrentHostProbeState({
  ownHostProduct = '',
  probeReport = null,
  discoveredTargets = [],
} = {}) {
  const ownProd = ownHostProduct === 'desktop' || ownHostProduct === 'ide' ? ownHostProduct : '';
  const nonVsLiveProducts = (
    Array.isArray(probeReport?.liveProducts) ? probeReport.liveProducts : []
  ).filter((p) => p === 'desktop' || p === 'ide');
  const nonVsStaleFiles = (
    Array.isArray(probeReport?.staleFiles) ? probeReport.staleFiles : []
  ).filter((f) => f?.product === 'desktop' || f?.product === 'ide');
  const nonVsTransientFiles = (
    Array.isArray(probeReport?.transientTimeoutFiles) ? probeReport.transientTimeoutFiles : []
  ).filter((f) => f?.product === 'desktop' || f?.product === 'ide');
  const nonVsStaleProducts = Array.from(
    new Set([
      ...nonVsStaleFiles.map((f) => f.product),
      ...nonVsTransientFiles.map((f) => f.product),
    ])
  );
  const effectiveLiveSet = new Set(nonVsLiveProducts);
  if (discoveredTargets.some((t) => !t.isVsCodeHost && !t.isIdeWorkbench)) {
    effectiveLiveSet.add('desktop');
  }
  if (discoveredTargets.some((t) => !t.isVsCodeHost && t.isIdeWorkbench)) {
    effectiveLiveSet.add('ide');
  }
  const effectiveLiveProducts = Array.from(effectiveLiveSet);

  if (!ownProd) {
    const vsCodePortSet = new Set(
      Array.isArray(probeReport?.vsCodeLivePorts) ? probeReport.vsCodeLivePorts : []
    );
    const hasAnyNonVsLivePort =
      Array.isArray(probeReport?.livePorts) &&
      probeReport.livePorts.some((p) => !vsCodePortSet.has(p));
    return {
      ownProd: '',
      hasLive:
        effectiveLiveProducts.length > 0 ||
        discoveredTargets.some((t) => !t.isVsCodeHost) ||
        hasAnyNonVsLivePort,
      hasDead:
        nonVsStaleFiles.length > 0 ||
        nonVsTransientFiles.length > 0 ||
        Boolean(probeReport?.explicitPortUnreachable),
      staleDetected: nonVsStaleFiles.length > 0,
      hasTransientTimeout:
        nonVsTransientFiles.length > 0 ||
        nonVsStaleFiles.some((f) => !isHardDevToolsPortFailureReason(f?.reason)),
      liveProducts: effectiveLiveProducts,
      staleProducts: nonVsStaleProducts,
    };
  }

  const ownStaleFiles = nonVsStaleFiles.filter((f) => f?.product === ownProd);
  const ownTransientFiles = nonVsTransientFiles.filter((f) => f?.product === ownProd);
  return {
    ownProd,
    hasLive: effectiveLiveSet.has(ownProd),
    hasDead:
      ownStaleFiles.length > 0 ||
      ownTransientFiles.length > 0 ||
      Boolean(probeReport?.explicitPortUnreachable),
    staleDetected: ownStaleFiles.length > 0,
    hasTransientTimeout:
      ownTransientFiles.length > 0 ||
      ownStaleFiles.some((f) => !isHardDevToolsPortFailureReason(f?.reason)),
    liveProducts: effectiveLiveProducts,
    staleProducts: nonVsStaleProducts,
  };
}

/**
 * 在共享桥接租约 follower 退让分支中合并状态：当本进程已确认自身宿主产品时，
 * 优先锁定自身 `targetProduct`，防止外部跨端 leader 租约中的 `targetProduct`、`argvConfigured` 或另一端存活状态倒灌。
 */
export function resolveFollowerBridgeStatus({
  lease,
  ownHostProduct = '',
  lastTargetProduct = 'auto',
  lastStalePortDetected = false,
  enabled = true,
  antigravityNeedsCdp = true,
  localLauncherFlags,
  macFollowerSnap,
  canRelaunch = false,
} = {}) {
  const ownProd = ownHostProduct === 'desktop' || ownHostProduct === 'ide' ? ownHostProduct : '';
  const targetProduct = String(ownProd || lease?.targetProduct || lastTargetProduct || 'auto');
  const leaseTargetMatchesOwn =
    !ownProd ||
    !lease?.targetProduct ||
    lease.targetProduct === 'auto' ||
    lease.targetProduct === ownProd;
  const hasLeaseConfiguredFlag =
    leaseTargetMatchesOwn &&
    (typeof lease?.launcherConfigured === 'boolean' || typeof lease?.argvConfigured === 'boolean');
  const mergedConfigured = hasLeaseConfiguredFlag
    ? Boolean(lease?.launcherConfigured || lease?.argvConfigured)
    : Boolean(localLauncherFlags?.launcherConfigured);
  const leaseHasProductBreakdown =
    Array.isArray(lease?.liveProducts) || Array.isArray(lease?.staleProducts);
  const leaseLiveProducts = Array.isArray(lease?.liveProducts) ? lease.liveProducts : [];
  const leaseStaleProducts = Array.isArray(lease?.staleProducts) ? lease.staleProducts : [];
  let state = String(lease?.syncState || 'active');
  let stalePortDetected =
    leaseTargetMatchesOwn && typeof lease?.stalePortDetected === 'boolean'
      ? lease.stalePortDetected
      : Boolean(lastStalePortDetected);
  if (ownProd && leaseHasProductBreakdown) {
    const ownLiveInLease = leaseLiveProducts.includes(ownProd);
    const ownStaleInLease = leaseStaleProducts.includes(ownProd);
    stalePortDetected = ownStaleInLease;
    state = ownLiveInLease
      ? 'active'
      : antigravityNeedsCdp
        ? ownStaleInLease
          ? 'cdp_unreachable'
          : 'no_devtools_port'
        : 'disabled';
  }
  return {
    state,
    enabled: Boolean(enabled),
    aliveCount: Number(lease?.aliveCount || 0),
    targets: Number(lease?.targets || 0),
    argvUpdatedThisBoot:
      leaseTargetMatchesOwn && typeof lease?.argvUpdatedThisBoot === 'boolean'
        ? lease.argvUpdatedThisBoot
        : Boolean(localLauncherFlags?.argvUpdatedThisBoot),
    argvConfigured: mergedConfigured,
    launcherConfigured: mergedConfigured,
    hasReadOnlyShortcuts:
      leaseTargetMatchesOwn && typeof lease?.hasReadOnlyShortcuts === 'boolean'
        ? lease.hasReadOnlyShortcuts
        : Boolean(localLauncherFlags?.hasReadOnlyShortcuts),
    stalePortDetected,
    targetProduct,
    macWrapperExists: Boolean(macFollowerSnap?.exists),
    macDesktopWrapperExists: Boolean(macFollowerSnap?.desktopExists),
    macIdeWrapperExists: Boolean(macFollowerSnap?.ideExists),
    macWrapperPaths: macFollowerSnap?.paths || [],
    canRelaunch: Boolean(leaseTargetMatchesOwn ? (lease?.canRelaunch ?? canRelaunch) : canRelaunch),
    updatedAtMs: Date.now(),
  };
}
