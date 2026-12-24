/** @fileoverview 插件出站网络代理查询与两段式连通性测试 API 动作 (`network-proxy.mjs`)。 */

import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import { normalizeNetworkProxyMode } from '../settings/schema.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import {
  detectOsSystemProxySnapshot,
  inspectNetworkProxyRuntime,
} from '../proxy/system-proxy.mjs';
import { probeNetworkProxyDiagnostics } from '../proxy/tunnel.mjs';

export async function executeNetworkProxyGetAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const settings = loadSettings();
  const forceRefresh =
    data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';
  const env = opts?.env || process.env;
  const platform = opts?.platform || process.platform;
  let systemProxyUrl = '';
  const canProbeOs =
    typeof opts?.detectSystemProxyFn === 'function' ||
    typeof opts?.execFileFn === 'function' ||
    lsRuntimeEndpoint.addr !== 'test.invalid';
  if (canProbeOs) {
    const snap =
      typeof opts?.detectSystemProxyFn === 'function'
        ? await opts.detectSystemProxyFn({ platform, env, forceRefresh })
        : await detectOsSystemProxySnapshot({
            platform,
            env,
            execFileFn: opts?.execFileFn || null,
            forceRefresh,
          }).catch(() => ({ url: '' }));
    systemProxyUrl = typeof snap === 'string' ? snap : String(snap?.url || '');
  }
  const runtime = inspectNetworkProxyRuntime(settings, {
    platform,
    systemProxyUrl,
  });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      ...runtime,
    }),
  };
}

export async function executeNetworkProxyPostAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const respond = (status, payload) => ({
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  });

  const cleanData = isPlainObject(data) ? stripEndpointField(data) : {};
  const action = String(cleanData.action || '').trim().toLowerCase();
  const env = opts?.env || process.env;
  const platform = opts?.platform || process.platform;
  const currentSettings = loadSettings();

  if (action === 'test') {
    const mode =
      cleanData.mode !== undefined
        ? normalizeNetworkProxyMode(cleanData.mode)
        : normalizeNetworkProxyMode(currentSettings.networkProxyMode);
    let targetProxyUrl = '';
    if (mode === 'system') {
      if (typeof opts?.detectSystemProxyFn === 'function') {
        const snap = await opts.detectSystemProxyFn({ platform, env, forceRefresh: true });
        targetProxyUrl = typeof snap === 'string' ? snap : String(snap?.url || '');
      } else if (lsRuntimeEndpoint.addr !== 'test.invalid' || opts?.execFileFn) {
        const snap = await detectOsSystemProxySnapshot({
          platform,
          env,
          execFileFn: opts?.execFileFn || null,
          forceRefresh: true,
        }).catch(() => ({ url: '' }));
        targetProxyUrl = String(snap?.url || '');
      }
      if (!targetProxyUrl) {
        return respond(200, {
          ok: false,
          stage: 'system',
          tcpOk: false,
          tunnelOk: false,
          errorCode: 'system_proxy_unavailable',
          error: 'No OS system proxy detected',
        });
      }
    } else {
      targetProxyUrl =
        typeof cleanData.proxyUrl === 'string'
          ? cleanData.proxyUrl
          : String(currentSettings.networkProxyUrl || '');
    }
    const probeFn =
      typeof opts?.probeProxyFn === 'function' ? opts.probeProxyFn : probeNetworkProxyDiagnostics;
    const probed = await probeFn(targetProxyUrl, {
      ...(opts?.targetHost ? { targetHost: String(opts.targetHost) } : {}),
      ...(opts?.targetPort ? { targetPort: Number(opts.targetPort) } : {}),
    });
    return respond(200, probed);
  }

  return respond(400, { ok: false, error: 'unsupported_action' });
}
