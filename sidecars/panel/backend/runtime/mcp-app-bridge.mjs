/**
 * @fileoverview Antigravity MCP App `global` entrypoint assembly and loopback bridge proxy.
 *
 * Serves the full-page V4 Usage Monitor HTML (`ui://usage-monitor/dashboard.html`) as a
 * zero-dependency self-contained MCP App resource and forwards `panel_api` tool calls to
 * the already-running local bridge leader (`sidecar` or `bridge-daemon`) over loopback HTTP.
 */

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  HOST_THEME_FALLBACK_STYLE_ID,
  buildHostThemeFallbackCss,
  normalizeHostThemeSnapshot,
} from '../../shared/host-theme.mjs';
import {
  BRIDGE_API_PATHS,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
} from '../../shared/window-bridge-protocol.mjs';

export const MCP_APP_RESOURCE_URI = 'ui://usage-monitor/dashboard.html';
export const MCP_APP_RESOURCE_MIME = 'text/html;profile=mcp-app';
export const MCP_APP_OPEN_TOOL_NAME = 'open_usage_monitor';
export const MCP_APP_API_TOOL_NAME = 'panel_api';
export const MCP_APP_GLOBAL_TITLE = 'Usage Monitor';

const MCP_APP_PROTOCOL_VERSION = '2026-01-26';
const MCP_APP_MAX_HTML_BYTES = 10 * 1024 * 1024;
const MCP_APP_MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MCP_APP_MAX_EXPORT_BODY_BYTES = 12 * 1024 * 1024;
const MCP_APP_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MCP_APP_CHUNK_SIZE_CHARS = 1200 * 1024;
const MCP_APP_CHUNK_TTL_MS = 20_000;
const MCP_APP_MAX_CHUNKS_CACHED = 2;
const MCP_APP_ALLOWED_PATHS = new Set(BRIDGE_API_PATHS);
const MCP_APP_ENDPOINT_ID_RE = /^[a-z0-9._:-]{1,128}$/i;
const MCP_APP_LOOPBACK_ORIGIN = 'https://127.0.0.1:443';

const mcpAppChunkStore = new Map();
let mcpAppChunkSeq = 0;

function mcpAppEvictChunkEntry(id) {
  const entry = mcpAppChunkStore.get(id);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  mcpAppChunkStore.delete(id);
}

function mcpAppPutChunkedPayload(rawJson, chunkSize = MCP_APP_CHUNK_SIZE_CHARS) {
  const safeSize = Math.max(1024, Number(chunkSize) || MCP_APP_CHUNK_SIZE_CHARS);
  while (mcpAppChunkStore.size >= MCP_APP_MAX_CHUNKS_CACHED) {
    const oldestKey = mcpAppChunkStore.keys().next().value;
    if (oldestKey === undefined) break;
    mcpAppEvictChunkEntry(oldestKey);
  }
  const id = `chk_${Date.now().toString(36)}_${++mcpAppChunkSeq}`;
  const totalChunks = Math.max(1, Math.ceil(rawJson.length / safeSize));
  const timer = setTimeout(() => mcpAppEvictChunkEntry(id), MCP_APP_CHUNK_TTL_MS);
  timer.unref?.();
  mcpAppChunkStore.set(id, { rawJson, chunkSize: safeSize, totalChunks, timer });
  return {
    id,
    totalChunks,
    chunkIndex: 0,
    chunk: rawJson.slice(0, safeSize),
  };
}

function mcpAppReadChunk(id, chunkIndex) {
  const entry = mcpAppChunkStore.get(String(id || ''));
  if (!entry) {
    return { ok: false, status: 410, error: 'Chunk expired' };
  }
  const idx = Number(chunkIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= entry.totalChunks) {
    return { ok: false, status: 400, error: 'Invalid chunkIndex' };
  }
  const start = idx * entry.chunkSize;
  const chunk = entry.rawJson.slice(start, start + entry.chunkSize);
  const totalChunks = entry.totalChunks;
  if (idx >= totalChunks - 1) {
    mcpAppEvictChunkEntry(id);
  }
  return {
    ok: true,
    status: 200,
    chunked: {
      id: String(id),
      totalChunks,
      chunkIndex: idx,
      chunk,
    },
  };
}

export function getMcpAppTools() {
  return [
    {
      name: MCP_APP_OPEN_TOOL_NAME,
      title: MCP_APP_GLOBAL_TITLE,
      description: 'Open the full-page Usage Monitor dashboard.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: MCP_APP_RESOURCE_URI,
          visibility: ['app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'global',
              title: MCP_APP_GLOBAL_TITLE,
            },
          ],
        },
      },
    },
    {
      name: MCP_APP_API_TOOL_NAME,
      title: 'Usage Monitor Panel API',
      description: 'Internal bridge tool used by the Usage Monitor UI to call local endpoints.',
      inputSchema: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            enum: ['GET', 'POST'],
          },
          path: {
            type: 'string',
          },
          body: {},
          endpointId: {
            type: 'string',
          },
          chunkId: {
            type: 'string',
          },
          chunkIndex: {
            type: 'integer',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ];
}

export function getMcpAppResources() {
  return [
    {
      uri: MCP_APP_RESOURCE_URI,
      name: MCP_APP_GLOBAL_TITLE,
      description: 'Antigravity Usage & Speed Monitor full-page dashboard.',
      mimeType: MCP_APP_RESOURCE_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ];
}

function mcpAppEscapeInlineStyle(cssText) {
  return String(cssText || '').replace(/<\/(style)/gi, '<\\/$1');
}

function mcpAppEscapeInlineScript(jsText) {
  return String(jsText || '').replace(/<\/(script)/gi, '<\\/$1');
}

function mcpAppReadCachedHostThemeCss(
  dataDir,
  { existsSyncFn = existsSync, readFileSyncFn = readFileSync } = {}
) {
  const dir = String(dataDir || '').trim();
  if (!dir) return '';
  const themePath = join(dir, 'host-theme.json');
  try {
    if (!existsSyncFn(themePath)) return '';
    const parsed = JSON.parse(readFileSyncFn(themePath, 'utf8'));
    const norm = normalizeHostThemeSnapshot(parsed);
    return norm ? buildHostThemeFallbackCss(norm) : '';
  } catch {
    return '';
  }
}

export function buildMcpAppBootstrapScript({ version = '1.6.6' } = {}) {
  const appVersion = JSON.stringify(String(version || '1.6.6'));
  const protoVersion = JSON.stringify(MCP_APP_PROTOCOL_VERSION);
  const apiToolName = JSON.stringify(MCP_APP_API_TOOL_NAME);
  return `(function () {
  var docEl = document.documentElement;
  if (docEl) {
    docEl.setAttribute('data-standalone', 'true');
    docEl.setAttribute('data-mcp-app', 'true');
  }
  var parentWin = window.parent;
  var nextRpcId = 1;
  var pending = new Map();
  var hostCapabilities = {};
  var hostContext = null;
  var isReady = false;
  var readyResolvers = [];
  var VAR_MAP = {
    '--color-background-primary': ['--background'],
    '--color-background-secondary': ['--card'],
    '--color-background-tertiary': ['--muted', '--secondary'],
    '--color-text-primary': ['--foreground'],
    '--color-text-secondary': ['--secondary-foreground'],
    '--color-text-tertiary': ['--muted-foreground'],
    '--color-border-primary': ['--border'],
    '--color-border-secondary': ['--card-border'],
    '--color-ring-primary': ['--ring'],
    '--color-text-danger': ['--error'],
    '--font-sans': ['--host-font-sans']
  };
  var UNSAFE_CSS_RE = /[\\r\\n;{}<>\\\\]|url\\s*\\(|expression\\s*\\(|@import/i;

  function sanitizeCssVal(raw) {
    if (typeof raw !== 'string') return '';
    var s = raw.trim();
    if (!s || s.length > 220 || UNSAFE_CSS_RE.test(s)) return '';
    return s;
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    hostContext = Object.assign({}, hostContext || {}, ctx);
    var root = document.documentElement;
    if (!root) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      root.setAttribute('data-theme', ctx.theme);
      root.style.colorScheme = ctx.theme;
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      var keys = Object.keys(vars);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (key.indexOf('--') !== 0) continue;
        var val = sanitizeCssVal(vars[key]);
        if (!val) continue;
        root.style.setProperty(key, val);
        var mapped = VAR_MAP[key];
        if (mapped) {
          for (var j = 0; j < mapped.length; j++) {
            root.style.setProperty(mapped[j], val);
          }
        }
      }
    }
  }

  function postRpc(payload) {
    if (!parentWin || typeof parentWin.postMessage !== 'function') {
      throw new Error('MCP App host channel unavailable');
    }
    parentWin.postMessage(payload, '*');
  }

  function sendRpcRequest(method, params, timeoutMs, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
        return;
      }
      var id = nextRpcId++;
      var timer = null;
      function cleanup() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        pending.delete(id);
      }
      function onAbort() {
        cleanup();
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(function () {
        cleanup();
        reject(new Error('MCP App RPC timeout: ' + method));
      }, Math.max(1000, Number(timeoutMs) || 15000));
      pending.set(id, {
        resolve: function (val) { cleanup(); resolve(val); },
        reject: function (err) { cleanup(); reject(err); }
      });
      try {
        postRpc({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  function markReady() {
    if (isReady) return;
    isReady = true;
    var list = readyResolvers.splice(0, readyResolvers.length);
    for (var i = 0; i < list.length; i++) list[i]();
  }

  function waitReady(timeoutMs, signal) {
    if (isReady) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
        return;
      }
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(new Error('MCP App handshake timeout'));
      }, Math.max(1000, Number(timeoutMs) || 10000));
      function onAbort() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      readyResolvers.push(function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  window.addEventListener('message', function (event) {
    if (parentWin && event && event.source && event.source !== parentWin) return;
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (typeof msg.method === 'string') {
      if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
        try { postRpc({ jsonrpc: '2.0', id: msg.id, result: {} }); } catch (_) {}
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        applyHostContext(msg.params);
        return;
      }
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return;
    var entry = pending.get(msg.id);
    if (!entry) return;
    if (msg.error) {
      var rpcErr = new Error((msg.error && msg.error.message) || 'MCP App host error');
      rpcErr.code = msg.error.code;
      entry.reject(rpcErr);
    } else {
      entry.resolve(msg.result);
    }
  });

  function unwrapToolResult(result) {
    if (result && typeof result.structuredContent === 'object' && result.structuredContent !== null) {
      return result.structuredContent;
    }
    var content = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < content.length; i++) {
      if (content[i] && content[i].type === 'text' && typeof content[i].text === 'string' && content[i].text.trim()) {
        try { return JSON.parse(content[i].text); } catch (_) {}
      }
    }
    return null;
  }

  window.__AG_MCP_APP_BRIDGE__ = {
    isReady: function () { return isReady; },
    getHostCapabilities: function () { return hostCapabilities; },
    getHostContext: function () { return hostContext; },
    request: function (path, opts) {
      var o = opts || {};
      var method = String(o.method || 'GET').toUpperCase();
      var timeoutMs = Number(o.timeoutMs || 15000);
      var signal = o.signal;
      return waitReady(timeoutMs, signal).then(function () {
        var args = { method: method, path: String(path || '/') };
        if (o.body !== undefined) args.body = o.body;
        if (o.endpointId && o.endpointId !== 'local') args.endpointId = String(o.endpointId);
        return sendRpcRequest('tools/call', { name: ${apiToolName}, arguments: args }, timeoutMs, signal);
      }).then(function (result) {
        var payload = unwrapToolResult(result);
        if (!payload || typeof payload !== 'object') {
          var err = new Error((result && result.isError && result.content && result.content[0] && result.content[0].text) || 'Empty MCP App bridge response');
          err.httpStatus = 502;
          throw err;
        }
        if (payload.ok && payload.chunked && typeof payload.chunked.chunk === 'string') {
          var first = payload.chunked;
          var parts = [first.chunk];
          var total = Number(first.totalChunks || 1);
          var chunkId = String(first.id || '');
          function fetchNextChunk(idx) {
            if (idx >= total) {
              return Promise.resolve(JSON.parse(parts.join('')));
            }
            return sendRpcRequest(
              'tools/call',
              { name: ${apiToolName}, arguments: { chunkId: chunkId, chunkIndex: idx } },
              timeoutMs,
              signal
            ).then(function (cRes) {
              var cPayload = unwrapToolResult(cRes);
              if (!cPayload || !cPayload.ok || !cPayload.chunked || typeof cPayload.chunked.chunk !== 'string') {
                var cErr = new Error((cPayload && cPayload.error) || 'MCP App chunk read failed');
                cErr.httpStatus = Number((cPayload && cPayload.status) || 502);
                throw cErr;
              }
              parts.push(cPayload.chunked.chunk);
              return fetchNextChunk(idx + 1);
            });
          }
          return fetchNextChunk(1);
        }
        if (payload.ok) return payload.data;
        var httpErr = new Error(payload.error || ('HTTP ' + (payload.status || 500)));
        httpErr.httpStatus = Number(payload.status || 500);
        httpErr.retryable = Boolean(payload.data && payload.data.retryable);
        if (payload.data !== undefined) httpErr.data = payload.data;
        throw httpErr;
      });
    },
    openLink: function (url) {
      var target = String(url || '').trim();
      if (!/^https?:\\/\\//i.test(target)) return Promise.resolve(false);
      return waitReady(5000).then(function () {
        return sendRpcRequest('ui/open-link', { url: target }, 5000).then(function () { return true; }, function () { return false; });
      }, function () { return false; });
    }
  };

  if (parentWin && parentWin !== window && typeof parentWin.postMessage === 'function') {
    sendRpcRequest('ui/initialize', {
      appInfo: { name: 'usage-monitor', version: ${appVersion} },
      appCapabilities: {},
      protocolVersion: ${protoVersion}
    }, 10000).then(function (initRes) {
      if (initRes && typeof initRes === 'object') {
        if (initRes.hostCapabilities && typeof initRes.hostCapabilities === 'object') {
          hostCapabilities = initRes.hostCapabilities;
        }
        if (initRes.hostContext) applyHostContext(initRes.hostContext);
      }
      try { postRpc({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }); } catch (_) {}
      markReady();
    }, function () {
      markReady();
    });
  } else {
    markReady();
  }
})();`;
}

export function buildMcpAppHtml({
  panelDir,
  dataDir = '',
  version = '1.6.6',
  env = process.env,
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
} = {}) {
  const overridePath = String(env?.USAGE_MONITOR_MCP_APP_HTML || '').trim();
  if (overridePath && existsSyncFn(overridePath)) {
    const customHtml = String(readFileSyncFn(overridePath, 'utf8') || '');
    if (customHtml && Buffer.byteLength(customHtml, 'utf8') <= MCP_APP_MAX_HTML_BYTES) {
      return customHtml;
    }
  }

  const stylesPath = join(panelDir, 'styles.css');
  const appJsPath = join(panelDir, 'app.js');
  if (!existsSyncFn(stylesPath) || !existsSyncFn(appJsPath)) {
    throw new Error('Usage Monitor panel bundle is missing (styles.css / app.js)');
  }

  const stylesCss = mcpAppEscapeInlineStyle(readFileSyncFn(stylesPath, 'utf8'));
  const appJs = mcpAppEscapeInlineScript(readFileSyncFn(appJsPath, 'utf8'));
  const bootstrapJs = mcpAppEscapeInlineScript(buildMcpAppBootstrapScript({ version }));
  const fallbackThemeCss = mcpAppReadCachedHostThemeCss(dataDir, { existsSyncFn, readFileSyncFn });
  const fallbackStyleTag = fallbackThemeCss
    ? `  <style id="${HOST_THEME_FALLBACK_STYLE_ID}">${mcpAppEscapeInlineStyle(fallbackThemeCss)}</style>\n`
    : '';

  const html = `<!DOCTYPE html>
<html lang="zh-CN" data-standalone="true" data-mcp-app="true">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Usage Monitor</title>
${fallbackStyleTag}  <style>${stylesCss}</style>
</head>
<body>
  <div id="app-root"></div>
  <script>${bootstrapJs}</script>
  <script>${appJs}</script>
</body>
</html>`;

  if (Buffer.byteLength(html, 'utf8') > MCP_APP_MAX_HTML_BYTES) {
    throw new Error('MCP App HTML exceeds 10 MiB limit');
  }
  return html;
}

export function validateMcpPanelApiArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, status: 400, error: 'Invalid arguments' };
  }
  const rawPath = String(rawArgs.path || '').trim();
  if (!rawPath || !rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return { ok: false, status: 400, error: 'Invalid path' };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawPath, 'http://127.0.0.1');
  } catch {
    return { ok: false, status: 400, error: 'Malformed path' };
  }
  if (!MCP_APP_ALLOWED_PATHS.has(parsedUrl.pathname)) {
    return { ok: false, status: 404, error: 'Not found' };
  }

  const method = String(rawArgs.method || 'GET').trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    return { ok: false, status: 405, error: 'Method not allowed' };
  }

  const rawEndpoint = String(rawArgs.endpointId || '').trim();
  let endpointId = LOCAL_ENDPOINT_ID;
  if (rawEndpoint) {
    if (!MCP_APP_ENDPOINT_ID_RE.test(rawEndpoint)) {
      return { ok: false, status: 400, error: 'Invalid endpointId' };
    }
    endpointId = rawEndpoint;
  }

  let bodyJson = undefined;
  if (method === 'POST' && rawArgs.body !== undefined) {
    try {
      bodyJson = JSON.stringify(rawArgs.body);
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON body' };
    }
    const maxBytes =
      parsedUrl.pathname === '/api/export-file'
        ? MCP_APP_MAX_EXPORT_BODY_BYTES
        : MCP_APP_MAX_REQUEST_BODY_BYTES;
    if (Buffer.byteLength(bodyJson, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'Payload too large' };
    }
  }

  return {
    ok: true,
    method,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    pathname: parsedUrl.pathname,
    bodyJson,
    endpointId,
  };
}

export function callLoopbackBridgeApi({
  port,
  token,
  method = 'GET',
  path = '/api/telemetry',
  bodyJson = undefined,
  endpointId = LOCAL_ENDPOINT_ID,
  timeoutMs = 15000,
  chunkThresholdChars = MCP_APP_CHUNK_SIZE_CHARS,
  httpModule = http,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const headers = {
      Origin: MCP_APP_LOOPBACK_ORIGIN,
      'X-Usage-Monitor-Token': String(token || ''),
      Connection: 'close',
    };
    if (endpointId && endpointId !== LOCAL_ENDPOINT_ID) {
      headers[WINDOW_BRIDGE_ENDPOINT_HEADER] = endpointId;
    }
    const bodyBuf =
      method === 'POST' && bodyJson !== undefined ? Buffer.from(bodyJson, 'utf8') : null;
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const req = httpModule.request(
      {
        hostname: '127.0.0.1',
        port: Number(port),
        path,
        method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on('error', (err) => finish(err));
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          totalBytes += buf.length;
          if (totalBytes > MCP_APP_MAX_RESPONSE_BYTES) {
            overflowed = true;
            res.destroy();
            finish(null, { ok: false, status: 502, error: 'Bridge response too large' });
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (overflowed) return;
          const status = Number(res.statusCode || 200);
          const rawText = Buffer.concat(chunks).toString('utf8').trim();
          if (
            status >= 200 &&
            status < 300 &&
            rawText.length > Math.max(1024, Number(chunkThresholdChars) || MCP_APP_CHUNK_SIZE_CHARS)
          ) {
            finish(null, { ok: true, status, rawJson: rawText });
            return;
          }
          let data;
          try {
            data = rawText ? JSON.parse(rawText) : {};
          } catch {
            if (status >= 200 && status < 300) {
              finish(null, { ok: false, status: 502, error: 'Invalid JSON response from bridge' });
              return;
            }
            finish(null, { ok: false, status, error: rawText || `HTTP ${status}` });
            return;
          }
          if (status >= 200 && status < 300) {
            finish(null, { ok: true, status, data });
          } else {
            finish(null, {
              ok: false,
              status,
              error: data?.error || `HTTP ${status}`,
              data,
            });
          }
        });
      }
    );

    req.setTimeout(Math.max(1000, Number(timeoutMs) || 15000), () => {
      req.destroy(new Error('Loopback bridge request timeout'));
    });
    req.on('error', (err) => finish(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function mcpAppToToolResult(payload) {
  return {
    content: [{ type: 'text', text: '' }],
    structuredContent: payload,
  };
}

function mcpAppSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function forwardMcpPanelApiCall(
  rawArgs,
  {
    resolveLeaseEndpoint,
    ensureBackendReady = null,
    callBridgeFn = callLoopbackBridgeApi,
    sleepFn = mcpAppSleep,
    waitBudgetMs = 6000,
    pollIntervalMs = 120,
    timeoutMs = 15000,
    chunkSizeChars = MCP_APP_CHUNK_SIZE_CHARS,
  } = {}
) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) && rawArgs.chunkId) {
    return mcpAppToToolResult(mcpAppReadChunk(rawArgs.chunkId, rawArgs.chunkIndex));
  }

  const validated = validateMcpPanelApiArgs(rawArgs);
  if (!validated.ok) {
    return mcpAppToToolResult({
      ok: false,
      status: validated.status,
      error: validated.error,
    });
  }

  const readEndpoint = () => {
    const ep = typeof resolveLeaseEndpoint === 'function' ? resolveLeaseEndpoint() : null;
    const port = Number(ep?.port || 0);
    const token = String(ep?.token || '').trim();
    return Number.isInteger(port) && port > 0 && token ? { port, token } : null;
  };

  let endpoint = readEndpoint();
  if (!endpoint) {
    ensureBackendReady?.();
    const deadline = Date.now() + Math.max(0, Number(waitBudgetMs) || 0);
    while (!endpoint && Date.now() < deadline) {
      await sleepFn(Math.max(20, Number(pollIntervalMs) || 120));
      endpoint = readEndpoint();
    }
  }
  if (!endpoint) {
    return mcpAppToToolResult({
      ok: false,
      status: 503,
      error: 'Usage Monitor backend is starting up',
      data: { retryable: true },
    });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await callBridgeFn({
        port: endpoint.port,
        token: endpoint.token,
        method: validated.method,
        path: validated.path,
        bodyJson: validated.bodyJson,
        endpointId: validated.endpointId,
        timeoutMs,
        chunkThresholdChars: chunkSizeChars,
      });
      const tokenRotated =
        !res.ok && res.status === 403 && res.data?.error === 'Invalid bridge token';
      if (tokenRotated && attempt === 0) {
        await sleepFn(160);
        const refreshed = readEndpoint();
        if (refreshed && (refreshed.port !== endpoint.port || refreshed.token !== endpoint.token)) {
          endpoint = refreshed;
          continue;
        }
      }
      if (res.ok && typeof res.rawJson === 'string') {
        const chunked = mcpAppPutChunkedPayload(res.rawJson, chunkSizeChars);
        return mcpAppToToolResult({ ok: true, status: res.status || 200, chunked });
      }
      return mcpAppToToolResult(res);
    } catch (err) {
      const code = String(err?.code || '');
      const connDropped =
        code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT';
      if (connDropped && attempt === 0) {
        ensureBackendReady?.();
        await sleepFn(200);
        const refreshed = readEndpoint();
        if (refreshed) {
          endpoint = refreshed;
          continue;
        }
      }
      return mcpAppToToolResult({
        ok: false,
        status: 503,
        error: err?.message || 'Loopback bridge unreachable',
        data: { retryable: true },
      });
    }
  }

  return mcpAppToToolResult({
    ok: false,
    status: 503,
    error: 'Loopback bridge unavailable',
    data: { retryable: true },
  });
}
