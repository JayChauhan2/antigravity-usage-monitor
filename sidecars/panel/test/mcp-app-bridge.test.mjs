import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  MCP_APP_API_TOOL_NAME,
  MCP_APP_GLOBAL_TITLE,
  MCP_APP_OPEN_TOOL_NAME,
  MCP_APP_RESOURCE_MIME,
  MCP_APP_RESOURCE_URI,
  buildMcpAppBootstrapScript,
  buildMcpAppHtml,
  forwardMcpPanelApiCall,
  validateMcpPanelApiArgs,
} from '../backend/runtime/mcp-app-bridge.mjs';
import {
  handleMcpJsonRpcMessage,
  handleMcpJsonRpcMessageAsync,
  resolveActiveBridgeLeaseEndpoint,
} from '../mcp-entry.mjs';
import { callSidecarApi, canSafelyReloadSidecarWindow, isMcpAppMode } from '../src/core/httpClient.js';
import { triggerSidecarBundleReload } from '../src/core/sidebarHotReload.js';

test('MCP App server advertises global sidebar entrypoint, app-only visibility, and self-contained ui:// resource', () => {
  const initResp = handleMcpJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    },
    '1.6.6'
  );
  assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} });

  const toolsResp = handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, '1.6.6');
  const openTool = toolsResp.result.tools.find((t) => t.name === MCP_APP_OPEN_TOOL_NAME);
  const apiTool = toolsResp.result.tools.find((t) => t.name === MCP_APP_API_TOOL_NAME);
  assert.ok(openTool, 'open_usage_monitor tool exists');
  assert.ok(apiTool, 'panel_api tool exists');
  assert.equal(openTool._meta.ui.resourceUri, MCP_APP_RESOURCE_URI);
  assert.deepEqual(openTool._meta.ui.visibility, ['app']);
  assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'global', title: MCP_APP_GLOBAL_TITLE },
  ]);
  assert.deepEqual(apiTool._meta.ui.visibility, ['app']);

  const resList = handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, '1.6.6');
  assert.equal(resList.result.resources.length, 1);
  assert.equal(resList.result.resources[0].uri, MCP_APP_RESOURCE_URI);
  assert.equal(resList.result.resources[0].mimeType, MCP_APP_RESOURCE_MIME);
  assert.equal(resList.result.resources[0]._meta.ui.prefersBorder, false);

  const openRes = handleMcpJsonRpcMessage(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: MCP_APP_OPEN_TOOL_NAME, arguments: {} } },
    '1.6.6'
  );
  assert.equal(openRes.result.structuredContent.ok, true);

  const missingRes = handleMcpJsonRpcMessage(
    { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://usage-monitor/unknown.html' } },
    '1.6.6'
  );
  assert.equal(missingRes.error.code, -32002);
});

test('buildMcpAppHtml inlines styles/js safely, escapes closing tags, and injects cached host theme', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ag-mcp-app-html-'));
  try {
    writeFileSync(join(scratch, 'styles.css'), 'body { color: red; } /* </style> */', 'utf8');
    writeFileSync(join(scratch, 'app.js'), 'window.__ok = "</script>";', 'utf8');
    writeFileSync(
      join(scratch, 'host-theme.json'),
      JSON.stringify({
        colorScheme: 'dark',
        vars: { '--background': '#1b1d24', '--foreground': '#e6eaf2' },
        source: 'cdp',
        updatedAtMs: Date.now(),
      }),
      'utf8'
    );

    const html = buildMcpAppHtml({
      panelDir: scratch,
      dataDir: scratch,
      version: '1.6.6',
      env: {},
    });
    assert.match(html, /<html lang="zh-CN" data-standalone="true" data-mcp-app="true">/);
    assert.match(html, /id="ag-host-theme-fallback"/);
    assert.match(html, /--background:#1b1d24/);
    assert.equal(html.includes('/* <\\/style> */'), true);
    assert.equal(html.includes('window.__ok = "<\\/script>";'), true);
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    const readResp = handleMcpJsonRpcMessage(
      { jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: MCP_APP_RESOURCE_URI } },
      '1.6.6',
      { panelDir: scratch, dataDir: scratch, env: {} }
    );
    assert.equal(readResp.result.contents[0].mimeType, MCP_APP_RESOURCE_MIME);
    assert.equal(readResp.result.contents[0].text, html);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('validateMcpPanelApiArgs & forwardMcpPanelApiCall enforce route allowlist and proxy loopback bridge', async () => {
  assert.equal(validateMcpPanelApiArgs({ path: '/api/evil' }).status, 404);
  assert.equal(validateMcpPanelApiArgs({ path: '//127.0.0.1/api/telemetry' }).status, 400);
  assert.equal(validateMcpPanelApiArgs({ path: '/api/telemetry', method: 'DELETE' }).status, 405);
  assert.equal(validateMcpPanelApiArgs({ path: '/api/telemetry', endpointId: 'bad id!' }).status, 400);

  const expectedToken = 'a'.repeat(64);
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      seen.push({
        method: req.method,
        url: req.url,
        origin: req.headers.origin,
        token: req.headers['x-usage-monitor-token'],
        endpoint: req.headers['x-usage-monitor-endpoint'],
        body: bodyStr ? JSON.parse(bodyStr) : null,
      });
      if (req.headers['x-usage-monitor-token'] !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid bridge token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: req.url }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Direct GET & POST proxy via handleMcpJsonRpcMessageAsync
    const getResp = await handleMcpJsonRpcMessageAsync(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: MCP_APP_API_TOOL_NAME,
          arguments: { method: 'GET', path: '/api/telemetry?delta=1' },
        },
      },
      '1.6.6',
      { resolveLeaseEndpoint: () => ({ port, token: expectedToken }) }
    );
    assert.equal(getResp.result.structuredContent.ok, true);
    assert.equal(getResp.result.structuredContent.data.echo, '/api/telemetry?delta=1');
    assert.equal(seen[0].origin, 'https://127.0.0.1:443');
    assert.equal(seen[0].token, expectedToken);

    const postResp = await handleMcpJsonRpcMessageAsync(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: MCP_APP_API_TOOL_NAME,
          arguments: {
            method: 'POST',
            path: '/api/settings',
            body: { language: 'en-US' },
            endpointId: 'remote:devbox',
          },
        },
      },
      '1.6.6',
      { resolveLeaseEndpoint: () => ({ port, token: expectedToken }) }
    );
    assert.equal(postResp.result.structuredContent.ok, true);
    assert.equal(seen[1].method, 'POST');
    assert.equal(seen[1].endpoint, 'remote:devbox');
    assert.deepEqual(seen[1].body, { language: 'en-US' });

    // 2. Rotated token retry recovers transparently
    let reads = 0;
    const retried = await forwardMcpPanelApiCall(
      { method: 'GET', path: '/api/accounts' },
      {
        resolveLeaseEndpoint: () => {
          reads += 1;
          return { port, token: reads === 1 ? 'b'.repeat(64) : expectedToken };
        },
        sleepFn: async () => {},
      }
    );
    assert.equal(retried.structuredContent.ok, true);
    assert.equal(reads, 2);

    // 3. resolveActiveBridgeLeaseEndpoint validates live lease file
    const scratch = mkdtempSync(join(tmpdir(), 'ag-mcp-lease-'));
    try {
      const leasePath = join(scratch, 'window-bridge-lease.json');
      writeFileSync(
        leasePath,
        JSON.stringify({
          pid: process.pid,
          bridgePort: port,
          bridgeToken: expectedToken,
          updatedAtMs: Date.now(),
        }),
        'utf8'
      );
      const ep = resolveActiveBridgeLeaseEndpoint({ leaseFilePath: leasePath });
      assert.equal(ep?.port, port);
      assert.equal(ep?.token, expectedToken);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP App inline bootstrap performs SEP-1865 handshake, maps host styles, and powers callSidecarApi', async (t) => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  t.after(() => {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  });

  const attrs = new Map();
  const styles = new Map();
  const mockDocEl = {
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    style: {
      colorScheme: '',
      setProperty(k, v) {
        styles.set(k, String(v));
      },
      getPropertyValue(k) {
        return styles.get(k) || '';
      },
    },
  };
  const messageListeners = [];
  const sentToParent = [];
  const mockParent = {
    postMessage(payload) {
      sentToParent.push(payload);
    },
  };
  const mockWin = {
    parent: mockParent,
    location: { protocol: 'https:', href: 'https://sandbox.invalid/' },
    addEventListener(type, fn) {
      if (type === 'message') messageListeners.push(fn);
    },
    removeEventListener() {},
  };
  const mockDoc = { documentElement: mockDocEl };

  const emitFromParent = (data) => {
    for (const fn of messageListeners) fn({ source: mockParent, data });
  };

  vm.runInNewContext(buildMcpAppBootstrapScript({ version: '1.6.6' }), {
    window: mockWin,
    document: mockDoc,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Error,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
  });

  assert.equal(attrs.get('data-standalone'), 'true');
  assert.equal(attrs.get('data-mcp-app'), 'true');
  assert.equal(sentToParent.length, 1);
  assert.equal(sentToParent[0].method, 'ui/initialize');
  assert.equal(sentToParent[0].params.protocolVersion, '2026-01-26');

  globalThis.window = mockWin;
  globalThis.document = mockDoc;
  assert.equal(isMcpAppMode(), true);
  assert.equal(canSafelyReloadSidecarWindow(), false);
  assert.deepEqual(triggerSidecarBundleReload('12345'), { mode: 'skip' });

  // Queue a callSidecarApi request BEFORE ui/initialize resolves
  const pendingTelemetry = callSidecarApi('/api/telemetry');

  // Host replies to ui/initialize with dark theme + variables
  emitFromParent({
    jsonrpc: '2.0',
    id: sentToParent[0].id,
    result: {
      protocolVersion: '2026-01-26',
      hostCapabilities: { serverTools: {} },
      hostContext: {
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': '#111318',
            '--color-background-secondary': '#191c24',
            '--color-text-primary': '#f2f4f8',
            '--color-border-primary': '#2d3240',
          },
        },
      },
    },
  });

  await Promise.resolve();
  await Promise.resolve();

  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(styles.get('--background'), '#111318');
  assert.equal(styles.get('--card'), '#191c24');
  assert.equal(styles.get('--foreground'), '#f2f4f8');
  assert.equal(styles.get('--border'), '#2d3240');

  // Verify ui/notifications/initialized + flushed tools/call panel_api
  assert.equal(sentToParent[1].method, 'ui/notifications/initialized');
  assert.equal(sentToParent[2].method, 'tools/call');
  assert.equal(sentToParent[2].params.name, MCP_APP_API_TOOL_NAME);
  assert.deepEqual(JSON.parse(JSON.stringify(sentToParent[2].params.arguments)), {
    method: 'GET',
    path: '/api/telemetry',
  });

  // Host responds to panel_api
  emitFromParent({
    jsonrpc: '2.0',
    id: sentToParent[2].id,
    result: {
      content: [{ type: 'text', text: '' }],
      structuredContent: { ok: true, status: 200, data: { activeConversation: { cascadeId: 'c1' } } },
    },
  });
  const telData = await pendingTelemetry;
  assert.equal(telData.activeConversation.cascadeId, 'c1');

  // Host sends ping and theme switch notification
  emitFromParent({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(sentToParent[sentToParent.length - 1])), {
    jsonrpc: '2.0',
    id: 99,
    result: {},
  });

  emitFromParent({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: {
      theme: 'light',
      styles: { variables: { '--color-background-primary': '#ffffff' } },
    },
  });
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(styles.get('--background'), '#ffffff');

  // Chunked large response reassembly through panel_api
  const largeObj = { ok: true, big: 'x'.repeat(5000) };
  const largeJson = JSON.stringify(largeObj);
  const chunkedPromise = callSidecarApi('/api/telemetry?large=1');
  await new Promise((r) => setTimeout(r, 0));
  const reqCall = sentToParent[sentToParent.length - 1];
  assert.equal(reqCall.params.name, MCP_APP_API_TOOL_NAME);
  emitFromParent({
    jsonrpc: '2.0',
    id: reqCall.id,
    result: {
      content: [{ type: 'text', text: '' }],
      structuredContent: {
        ok: true,
        status: 200,
        chunked: { id: 'chk_test', totalChunks: 2, chunkIndex: 0, chunk: largeJson.slice(0, 2500) },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  const nextChunkCall = sentToParent[sentToParent.length - 1];
  assert.deepEqual(JSON.parse(JSON.stringify(nextChunkCall.params.arguments)), {
    chunkId: 'chk_test',
    chunkIndex: 1,
  });
  emitFromParent({
    jsonrpc: '2.0',
    id: nextChunkCall.id,
    result: {
      content: [{ type: 'text', text: '' }],
      structuredContent: {
        ok: true,
        status: 200,
        chunked: { id: 'chk_test', totalChunks: 2, chunkIndex: 1, chunk: largeJson.slice(2500) },
      },
    },
  });
  const reassembled = await chunkedPromise;
  assert.equal(reassembled.big.length, 5000);
});
