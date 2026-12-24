/**
 * @fileoverview Developer Hot-Update Radar & CloudCode Experiment Overrides transport API (`developerRadarApi.js`).
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestDeveloperRadarStatus({ refresh = false, deep = false } = {}, context) {
  const query = [];
  if (refresh) query.push('refresh=1');
  if (deep) query.push('deep=1');
  const url = query.length > 0 ? `/api/developer-radar?${query.join('&')}` : '/api/developer-radar';
  return callSidecarApiWithCompatibility(url, {
    method: 'GET',
    compatibilityBody: {
      __developerRadarAction: 'get',
      payload: { refresh: Boolean(refresh), deep: Boolean(deep) },
    },
    context,
    businessResult: true,
  });
}

export function postDeveloperRadarAction(action, payload = {}, context) {
  const cleanAction = String(action || '').trim();
  const body = {
    action: cleanAction,
    ...(payload && typeof payload === 'object' ? payload : {}),
  };
  return callSidecarApiWithCompatibility('/api/developer-radar', {
    method: 'POST',
    body,
    compatibilityBody: {
      __developerRadarAction: cleanAction,
      payload: body,
    },
    context,
    businessResult: true,
  });
}
