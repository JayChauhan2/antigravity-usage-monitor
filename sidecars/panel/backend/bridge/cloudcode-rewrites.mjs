/**
 * @fileoverview CloudCode 上游响应与生成请求的无状态归一化、脱敏嗅探及实验参数改写辅助函数 (`cloudcode-rewrites.mjs`)。
 */

import { createHash } from 'node:crypto';
import {
  countDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../settings/schema.mjs';

const CC_PROXY_CHECKPOINTER_KEY = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';
const CC_PROXY_CHECKPOINTER_PREFIX = `${CC_PROXY_CHECKPOINTER_KEY}/`;
const CC_PROXY_RAW_CATALOG_MAX_MODELS = 128;
const CC_PROXY_RAW_CATALOG_MAX_EXPS = 96;
const CC_PROXY_MAX_SYS_PROMPT_CHARS = 24 * 1024;

export function cloneBoundedUpstreamModelsCatalog(modelsMap) {
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return null;
  }
  const out = {};
  let modelCount = 0;
  for (const [modelKey, entry] of Object.entries(modelsMap)) {
    if (modelCount >= CC_PROXY_RAW_CATALOG_MAX_MODELS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawExps = entry?.modelExperiments?.experiments;
    const clonedExps = {};
    if (rawExps && typeof rawExps === 'object' && !Array.isArray(rawExps)) {
      let expCount = 0;
      for (const [expKey, expVal] of Object.entries(rawExps)) {
        if (expCount >= CC_PROXY_RAW_CATALOG_MAX_EXPS) break;
        if (expVal && typeof expVal === 'object' && !Array.isArray(expVal)) {
          clonedExps[expKey] = { ...expVal };
        } else {
          clonedExps[expKey] = expVal;
        }
        expCount += 1;
      }
    }
    out[modelKey] = {
      model: typeof entry.model === 'string' ? entry.model : '',
      displayName: typeof entry.displayName === 'string' ? entry.displayName : '',
      maxTokens: Number.isFinite(entry.maxTokens) ? entry.maxTokens : undefined,
      maxOutputTokens: Number.isFinite(entry.maxOutputTokens) ? entry.maxOutputTokens : undefined,
      thinkingLevel: Number.isFinite(entry.thinkingLevel) ? entry.thinkingLevel : undefined,
      disabled: entry.disabled === true,
      tagTitle: typeof entry.tagTitle === 'string' ? entry.tagTitle : '',
      tagDescription: typeof entry.tagDescription === 'string' ? entry.tagDescription : '',
      ignoreExperiments: Array.isArray(entry.ignoreExperiments)
        ? entry.ignoreExperiments.slice(0, CC_PROXY_RAW_CATALOG_MAX_EXPS).map((x) => String(x || ''))
        : [],
      modelExperiments: { experiments: clonedExps },
    };
    modelCount += 1;
  }
  return out;
}

function parseCcProxyPositiveLimit(rawValue) {
  const num = Number(rawValue);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * 从模型目录（`GetAvailableModels` 或 `/v1internal:fetchAvailableModels` 的 `models` 映射）中
 * 提取各模型上游原始的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER.max_token_limit`。
 *
 * @param {Record<string, any>|null|undefined} modelsMap
 * @returns {Record<string, number>}
 */
export function extractUpstreamCheckpointDefaults(modelsMap) {
  const defaultsByModelId = {};
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return defaultsByModelId;
  }
  for (const entry of Object.values(modelsMap)) {
    const modelId = typeof entry?.model === 'string' ? entry.model.trim() : '';
    if (!modelId) continue;
    const rawStr = entry?.modelExperiments?.experiments?.[CC_PROXY_CHECKPOINTER_KEY]?.stringValue;
    if (typeof rawStr !== 'string' || !rawStr.trim()) continue;
    try {
      const parsed = JSON.parse(rawStr);
      const lim = parseCcProxyPositiveLimit(parsed?.max_token_limit ?? parsed?.maxTokenLimit);
      if (lim !== null) {
        defaultsByModelId[modelId] = lim;
      }
    } catch {
      // 忽略非法 JSON
    }
  }
  return defaultsByModelId;
}

/**
 * 按解析后的 `rulesByModelId`（键为 `MODEL_*` 枚举 ID，值为数值 token 上限或命名档位）
 * 原地改写 `/v1internal:fetchAvailableModels` 响应体中的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER`
 * 与开发者实验覆盖项。
 *
 * @param {any} fetchResp
 * @param {Record<string, number|string>} rulesByModelId
 * @param {Record<string, any>} [developerOverrides]
 * @returns {{ modified: boolean, applied: Array<{ modelKey: string, modelId: string, prevLimit: number|null, nextRule: number|string }>, devApplied: Array<{ modelKey: string, modelId: string }>, defaultsByModelId: Record<string, number> }}
 */
export function rewriteFetchAvailableModelsPayload(
  fetchResp,
  rulesByModelId,
  developerOverrides = {}
) {
  const models = fetchResp?.models;
  const defaultsByModelId = extractUpstreamCheckpointDefaults(models);
  const cleanDevOverrides = normalizeDeveloperExperimentOverrides(developerOverrides);
  const hasDevOverrides = countDeveloperExperimentOverrides(cleanDevOverrides) > 0;
  const hasContextRules = Boolean(
    rulesByModelId &&
      typeof rulesByModelId === 'object' &&
      !Array.isArray(rulesByModelId) &&
      Object.keys(rulesByModelId).length > 0
  );
  if (
    !models ||
    typeof models !== 'object' ||
    Array.isArray(models) ||
    (!hasContextRules && !hasDevOverrides)
  ) {
    return { modified: false, applied: [], devApplied: [], defaultsByModelId };
  }

  const applied = [];
  if (hasContextRules) {
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      if (!modelId || !Object.prototype.hasOwnProperty.call(rulesByModelId, modelId)) continue;
      const rule = rulesByModelId[modelId];
      const isNumericRule = typeof rule === 'number' && Number.isSafeInteger(rule) && rule > 0;
      const isNamedRule = typeof rule === 'string' && rule.trim().length > 0;
      if (!isNumericRule && !isNamedRule) continue;

      if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
        entry.modelExperiments = {};
      }
      if (
        !entry.modelExperiments.experiments ||
        typeof entry.modelExperiments.experiments !== 'object'
      ) {
        entry.modelExperiments.experiments = {};
      }
      const expMap = entry.modelExperiments.experiments;
      const ckKeys = Object.keys(expMap).filter(
        (k) => k === CC_PROXY_CHECKPOINTER_KEY || k.startsWith(CC_PROXY_CHECKPOINTER_PREFIX)
      );
      if (!ckKeys.includes(CC_PROXY_CHECKPOINTER_KEY)) {
        ckKeys.unshift(CC_PROXY_CHECKPOINTER_KEY);
      }

      const prevLimit = defaultsByModelId[modelId] ?? null;
      if (isNumericRule) {
        for (const ckKey of ckKeys) {
          const prevRaw = expMap[ckKey]?.stringValue;
          let ckObj = {};
          if (typeof prevRaw === 'string' && prevRaw.trim()) {
            try {
              const parsed = JSON.parse(prevRaw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                ckObj = parsed;
              }
            } catch {
              ckObj = {};
            }
          }
          ckObj.max_token_limit = String(rule);
          delete ckObj.maxTokenLimit;
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: JSON.stringify(ckObj),
          };
        }
      } else {
        const variantKey = `${CC_PROXY_CHECKPOINTER_PREFIX}context-window_${rule.trim()}`;
        const variantRaw = expMap[variantKey]?.stringValue;
        if (typeof variantRaw !== 'string' || !variantRaw.trim()) {
          continue;
        }
        for (const ckKey of ckKeys) {
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: variantRaw,
          };
        }
      }

      if (Array.isArray(entry.ignoreExperiments)) {
        entry.ignoreExperiments = entry.ignoreExperiments.filter(
          (x) =>
            x !== CC_PROXY_CHECKPOINTER_KEY &&
            !String(x || '').startsWith(CC_PROXY_CHECKPOINTER_PREFIX) &&
            x !== 'checkpoint-variant'
        );
      }

      applied.push({ modelKey, modelId, prevLimit, nextRule: rule });
    }
  }

  const devApplied = [];
  if (hasDevOverrides) {
    const globalSpec = cleanDevOverrides['*'] || null;
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      const keySpec = cleanDevOverrides[modelKey] || null;
      const enumSpec =
        modelId && modelId !== modelKey ? cleanDevOverrides[modelId] || null : null;
      const specs = [globalSpec, keySpec, enumSpec].filter(Boolean);
      if (specs.length === 0) continue;

      let modelTouched = false;
      for (const spec of specs) {
        if (spec.unignore.length > 0 && Array.isArray(entry.ignoreExperiments)) {
          const beforeLen = entry.ignoreExperiments.length;
          if (spec.unignore.includes('*')) {
            entry.ignoreExperiments = [];
          } else {
            const unignoreSet = new Set(spec.unignore);
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => !unignoreSet.has(String(item || ''))
            );
          }
          if (entry.ignoreExperiments.length !== beforeLen) {
            modelTouched = true;
          }
        }

        const expEntries = Object.entries(spec.experiments);
        if (expEntries.length === 0) continue;
        for (const [expKey, rule] of expEntries) {
          if (rule.mode === 'delete') {
            if (
              entry.modelExperiments?.experiments &&
              Object.prototype.hasOwnProperty.call(entry.modelExperiments.experiments, expKey)
            ) {
              delete entry.modelExperiments.experiments[expKey];
              modelTouched = true;
            }
            continue;
          }

          if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
            entry.modelExperiments = {};
          }
          if (
            !entry.modelExperiments.experiments ||
            typeof entry.modelExperiments.experiments !== 'object'
          ) {
            entry.modelExperiments.experiments = {};
          }
          const expMap = entry.modelExperiments.experiments;
          const prevCell =
            expMap[expKey] && typeof expMap[expKey] === 'object' && !Array.isArray(expMap[expKey])
              ? expMap[expKey]
              : {};
          const nextCell = {};
          if (rule.valueType === 'bool') {
            nextCell.boolValue = rule.value === 'true';
          } else if (rule.valueType === 'int') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.intValue =
                typeof prevCell.intValue === 'number' ? Number(rule.value) : String(rule.value);
            }
          } else if (rule.valueType === 'double') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.doubleValue = Number(rule.value);
            }
          } else {
            nextCell.stringValue = String(rule.value ?? '');
          }
          expMap[expKey] = nextCell;
          if (Array.isArray(entry.ignoreExperiments)) {
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => String(item || '') !== expKey
            );
          }
          modelTouched = true;
        }
      }

      if (modelTouched) {
        devApplied.push({ modelKey, modelId: modelId || modelKey });
      }
    }
  }

  return {
    modified: applied.length > 0 || devApplied.length > 0,
    applied,
    devApplied,
    defaultsByModelId,
  };
}

export function rewriteListExperimentsPayload(listResp, developerOverrides = {}) {
  if (!listResp || typeof listResp !== 'object' || Array.isArray(listResp)) {
    return { modified: false, appliedCount: 0, rawFlags: [] };
  }
  const rawList = Array.isArray(listResp.flags) ? listResp.flags : [];
  const rawFlags = [];
  for (const f of rawList.slice(0, 256)) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string') continue;
    const cleanName = f.name.trim();
    if (!cleanName) continue;
    let valType = 'string';
    let valStr = '';
    if (typeof f.boolValue === 'boolean') {
      valType = 'bool';
      valStr = f.boolValue ? 'true' : 'false';
    } else if (f.intValue !== undefined && f.intValue !== null) {
      valType = 'int';
      valStr = String(f.intValue);
    } else if (typeof f.floatValue === 'number') {
      valType = 'double';
      valStr = String(f.floatValue);
    } else if (typeof f.stringValue === 'string') {
      valType = 'string';
      valStr = f.stringValue;
    } else if (Array.isArray(f.stringListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.stringListValue.values);
    } else if (Array.isArray(f.int32ListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.int32ListValue.values);
    }
    rawFlags.push({ name: cleanName, valueType: valType, value: valStr });
  }

  const cleanDev = normalizeDeveloperExperimentOverrides(developerOverrides);
  const globalSpec = cleanDev['*'];
  if (!globalSpec) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  const expEntries = Object.entries(globalSpec.experiments || {});
  const unignoreSet = new Set(globalSpec.unignore || []);
  if (expEntries.length === 0 && unignoreSet.size === 0) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  let modified = false;
  let appliedCount = 0;
  let nextFlags = Array.isArray(listResp.flags) ? [...listResp.flags] : [];

  if (Array.isArray(listResp.filteredFlags) && unignoreSet.size > 0) {
    const beforeLen = listResp.filteredFlags.length;
    listResp.filteredFlags = unignoreSet.has('*')
      ? []
      : listResp.filteredFlags.filter((it) => !unignoreSet.has(String(it?.name || '')));
    if (listResp.filteredFlags.length !== beforeLen) {
      modified = true;
    }
  }

  for (const [expKey, rule] of expEntries) {
    if (rule.mode === 'delete') {
      const filtered = nextFlags.filter((it) => String(it?.name || '') !== expKey);
      if (filtered.length !== nextFlags.length) {
        nextFlags = filtered;
        modified = true;
        appliedCount += 1;
      }
      continue;
    }
    const nextEntry = { name: expKey };
    if (rule.valueType === 'bool') {
      nextEntry.boolValue = rule.value === 'true';
    } else if (rule.valueType === 'int') {
      nextEntry.intValue = String(rule.value);
    } else if (rule.valueType === 'double') {
      nextEntry.floatValue = Number(rule.value);
    } else {
      nextEntry.stringValue = String(rule.value ?? '');
    }
    const existIdx = nextFlags.findIndex((it) => String(it?.name || '') === expKey);
    if (existIdx >= 0) {
      nextFlags[existIdx] = nextEntry;
    } else {
      nextFlags.push(nextEntry);
    }
    if (Array.isArray(listResp.filteredFlags)) {
      listResp.filteredFlags = listResp.filteredFlags.filter(
        (it) => String(it?.name || '') !== expKey
      );
    }
    modified = true;
    appliedCount += 1;
  }

  if (modified) {
    listResp.flags = nextFlags;
  }
  return { modified, appliedCount, rawFlags };
}

export function extractSanitizedGenerateRequestSummary(parsed, endpointName = 'streamGenerateContent') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const inner =
    parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)
      ? parsed.request
      : parsed;
  const rawModel = String(parsed.model || inner.model || 'unknown')
    .replace(/^models\//, '')
    .trim();
  const model = rawModel || 'unknown';

  const sysObj =
    inner.systemInstruction ??
    inner.system_instruction ??
    parsed.systemInstruction ??
    parsed.system_instruction ??
    null;
  let sysText = '';
  if (typeof sysObj === 'string') {
    sysText = sysObj;
  } else if (sysObj && typeof sysObj === 'object' && Array.isArray(sysObj.parts)) {
    sysText = sysObj.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  const toolNames = [];
  const seenTools = new Set();
  const rawTools = Array.isArray(inner.tools) ? inner.tools : [];
  for (const toolGroup of rawTools) {
    if (!toolGroup || typeof toolGroup !== 'object') continue;
    const decls = Array.isArray(toolGroup.functionDeclarations)
      ? toolGroup.functionDeclarations
      : Array.isArray(toolGroup.function_declarations)
        ? toolGroup.function_declarations
        : [];
    for (const fn of decls) {
      const fnName = String(fn?.name || '').trim();
      if (fnName && !seenTools.has(fnName) && toolNames.length < 120) {
        seenTools.add(fnName);
        toolNames.push(fnName);
      }
    }
    for (const builtinTool of ['googleSearch', 'urlContext', 'codeExecution']) {
      if (toolGroup[builtinTool] && !seenTools.has(builtinTool) && toolNames.length < 120) {
        seenTools.add(builtinTool);
        toolNames.push(builtinTool);
      }
    }
  }

  const gen =
    (inner.generationConfig && typeof inner.generationConfig === 'object'
      ? inner.generationConfig
      : inner.generation_config && typeof inner.generation_config === 'object'
        ? inner.generation_config
        : {}) || {};
  const thinkCfg = gen.thinkingConfig || gen.thinking_config || {};
  const generationConfig = {};
  if (Number.isFinite(Number(gen.maxOutputTokens ?? gen.max_output_tokens))) {
    generationConfig.maxOutputTokens = Number(gen.maxOutputTokens ?? gen.max_output_tokens);
  }
  if (Number.isFinite(Number(gen.temperature))) {
    generationConfig.temperature = Number(gen.temperature);
  }
  const thinkBudget = thinkCfg.thinkingBudget ?? thinkCfg.thinking_budget;
  if (thinkBudget !== undefined && thinkBudget !== null) {
    generationConfig.thinkingBudget = Number(thinkBudget);
  }
  const thinkLevel = thinkCfg.thinkingLevel ?? thinkCfg.thinking_level;
  if (thinkLevel !== undefined && thinkLevel !== null && thinkLevel !== '') {
    generationConfig.thinkingLevel = String(thinkLevel);
  }

  if (!sysText && toolNames.length === 0 && Object.keys(generationConfig).length === 0) {
    return null;
  }

  return {
    model,
    endpoint: endpointName,
    capturedAtMs: Date.now(),
    systemPromptChars: sysText.length,
    systemPromptHash: sysText
      ? createHash('sha256').update(sysText).digest('hex').slice(0, 12)
      : '',
    systemPromptTruncated: sysText.length > CC_PROXY_MAX_SYS_PROMPT_CHARS,
    systemPromptText: sysText.slice(0, CC_PROXY_MAX_SYS_PROMPT_CHARS),
    toolCount: toolNames.length,
    toolNames,
    generationConfig,
  };
}

export function extractPassivePolicySnapshotPatch(methodName, parsed, capturedAtMs = Date.now()) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (methodName === 'loadCodeAssist') {
    return {
      loadCodeAssist: {
        capturedAtMs,
        tierId: String(parsed?.currentTier?.id || parsed?.currentTier?.name || ''),
        allowedTiers: Array.isArray(parsed?.allowedTiers) ? parsed.allowedTiers.length : 0,
      },
    };
  }
  if (methodName === 'listModelConfigs') {
    return {
      listModelConfigs: {
        capturedAtMs,
        defaultModel: String(
          parsed?.defaultAgentModelConfig?.model ||
            parsed?.defaultAgentModelConfig?.displayName ||
            ''
        ),
        allowedCount: Array.isArray(parsed?.allowedModelConfigs)
          ? parsed.allowedModelConfigs.length
          : 0,
      },
    };
  }
  if (methodName === 'battleModeOverrides') {
    return {
      battleModeOverrides: {
        capturedAtMs,
        shouldOverride: Boolean(parsed?.shouldOverride),
        overrideModelIds: Array.isArray(parsed?.overrideModelIds)
          ? parsed.overrideModelIds.slice(0, 12).map((x) => String(x || ''))
          : [],
      },
    };
  }
  if (methodName === 'fetchCodeCustomizationState') {
    return {
      fetchCodeCustomizationState: {
        capturedAtMs,
        keys: Object.keys(parsed).slice(0, 16),
      },
    };
  }
  return null;
}

export function buildObservedCloudCodeTrafficSnapshot({
  blockedTelemetryCount = 0,
  rewrittenRequestsCount = 0,
  endpointStatsMap,
  observedPromptsMap,
  upstreamListExperiments = null,
  observedPolicies = {},
} = {}) {
  const endpoints = endpointStatsMap
    ? Array.from(endpointStatsMap.values())
        .map((e) => ({ ...e }))
        .sort((a, b) => b.count - a.count || b.lastAtMs - a.lastAtMs)
    : [];
  const prompts = observedPromptsMap
    ? Array.from(observedPromptsMap.values())
        .map((p) => ({
          ...p,
          toolNames: [...p.toolNames],
          generationConfig: { ...p.generationConfig },
        }))
        .sort((a, b) => b.capturedAtMs - a.capturedAtMs)
    : [];
  return {
    blockedTelemetryCount,
    rewrittenRequestsCount,
    observedPromptsCount: prompts.length,
    endpoints,
    prompts,
    cloudExperiments: upstreamListExperiments
      ? {
          capturedAtMs: upstreamListExperiments.capturedAtMs,
          experimentIds: [...upstreamListExperiments.experimentIds],
          filteredFlagsCount: upstreamListExperiments.filteredFlagsCount,
          flags: upstreamListExperiments.flags.map((f) => ({ ...f })),
        }
      : null,
    policySnapshots: { ...observedPolicies },
  };
}

export function sanitizeCcProxyRules(rulesByModelId) {
  const out = {};
  if (!rulesByModelId || typeof rulesByModelId !== 'object' || Array.isArray(rulesByModelId)) {
    return out;
  }
  for (const [modelId, value] of Object.entries(rulesByModelId)) {
    if (!modelId) continue;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      out[modelId] = value;
    } else if (typeof value === 'string' && value.trim().length > 0) {
      out[modelId] = value.trim();
    }
  }
  return out;
}

export function canonicalizeCcProxyRules(rules) {
  const keys = Object.keys(rules).sort();
  return JSON.stringify(keys.map((k) => [k, rules[k]]));
}

export function decompressCcProxyBody(zlib, buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc.includes('gzip')) return zlib.gunzipSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  return buf;
}
