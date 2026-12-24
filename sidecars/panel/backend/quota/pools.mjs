/**
 * @fileoverview 官方配额桶归一化、周期窗口识别与多模型池（Gemini / Argon / Carbon / Claude & GPT）构建。
 *
 * 处理所有已知的 Antigravity 服务端配额形态：
 * - Google AI Ultra：Argon / Carbon 与 Flash 共享同一个 Gemini Models 配额池；
 * - Google AI Pro（形态 1）：`RetrieveUserQuotaSummary` 返回独立的 `Gemini 4 Argon` / `Gemini 4 Carbon` 组；
 * - Google AI Pro（形态 2）：`Gemini Models` 组内嵌套独立的 `argon-weekly` / `carbon-weekly` 桶；
 * - Google AI Pro（形态 3）：`GetUserStatus` 的 `clientModelConfigs.quotaInfo` 为 Argon / Carbon 报告了与标准 Gemini 不同的独立剩余比例；
 * - Proto3 零值省略兼容：当配额耗尽（`remainingFraction === 0`）导致字段被省略且存在尚未过期的有效 `resetTime` 时，正确识别为 0% 剩余（100% 已用）。
 */


import { parseIsoMs } from '../metrics/measurement.mjs';
import { THIRD_PARTY_POOL_RE } from '../../shared/telemetry-display-rules.mjs';
import { PLACEHOLDER_MAP } from '../pricing/catalog.mjs';
import {
  classifyExternalSourceChannel,
  classifyModelBillingChannel,
  extractExternalSourceTag,
  getBaseModelLabel,
  isArgonModelIdentifier,
  isCarbonModelIdentifier,
  resolveModelInfo,
} from '../pricing/model-pricing.mjs';

/**
 * 将原始配额对象（来自 `RetrieveUserQuotaSummary` 桶或 `clientModelConfigs.quotaInfo`）归一化为百分比结构。
 *
 * @param {object} rawObj
 * @param {number} [nowMs=Date.now()]
 * @returns {{
 *   remainingFraction: number,
 *   remainingPct: number,
 *   remainingIntPct: number,
 *   usedPct: number,
 *   resetTime: string|null,
 *   description: string
 * } | null}
 */
function normalizeQuotaFraction(rawObj, nowMs = Date.now()) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  let remFrac = null;
  if (rawObj.disabled === true) {
    remFrac = 0;
  } else if (
    rawObj.remainingFraction !== undefined &&
    rawObj.remainingFraction !== null &&
    Number.isFinite(Number(rawObj.remainingFraction))
  ) {
    remFrac = Math.max(0, Math.min(1, Number(rawObj.remainingFraction)));
  } else if (typeof rawObj.resetTime === 'string' && rawObj.resetTime.trim().length > 0) {
    // Proto3 在配额完全耗尽（0.0）时会省略默认数值字段；仅当 resetTime 是未来有效时间戳时才判定为 0% 剩余
    const resetMs = parseIsoMs(rawObj.resetTime);
    if (resetMs > nowMs) {
      remFrac = 0;
    }
  }
  if (remFrac === null) return null;
  const usedFrac = Math.max(0, Math.min(1, 1 - remFrac));
  return {
    remainingFraction: remFrac,
    remainingPct: +(remFrac * 100).toFixed(1),
    remainingIntPct: Math.floor(remFrac * 100 + 1e-6),
    usedPct: +(usedFrac * 100).toFixed(1),
    resetTime: rawObj.resetTime || null,
    description: rawObj.description || '',
  };
}

/**
 * 识别官方配额桶所属的时间窗口类型（`'5h'` 或 `'weekly'`）。
 *
 * @param {object} bucket
 * @param {number} [_groupBucketCount=1] 所属分组内的桶总数（保留参数签名兼容）
 * @param {number} [nowMs=Date.now()] 当前毫秒时间戳
 * @returns {'5h'|'weekly'}
 */
function classifyOfficialBucketWindow(bucket, _groupBucketCount = 1, nowMs = Date.now()) {
  const w = String(bucket?.window || '')
    .trim()
    .toLowerCase();
  const idAndName = `${bucket?.bucketId || ''} ${bucket?.displayName || ''}`.toLowerCase();
  if (
    w === '5h' ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(w) ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(idAndName)
  ) {
    return '5h';
  }
  if (w === 'weekly' || w === '7d' || /week/.test(w) || /week/.test(idAndName)) {
    return 'weekly';
  }
  const resetMs = parseIsoMs(bucket?.resetTime);
  if (resetMs > 0 && resetMs <= nowMs + 6 * 3600 * 1000) {
    return '5h';
  }
  return 'weekly';
}

/**
 * 根据分组名称、分组描述及桶 ID 识别配额池归属身份（`Gemini` / `Argon` / `Carbon` / `Claude & GPT`）。
 * 优先识别显式的第三方模型池标识，防止分组描述附带 `"separate from Gemini"` 时把第三方池误吞入 Gemini。
 *
 * @param {{ groupName?: string, groupDesc?: string, bucketId?: string, bucketName?: string }} params
 * @returns {{ poolKey: string, poolLabel: string, poolName: string }}
 */
function classifyQuotaPoolIdentity({
  groupName = '',
  groupDesc = '',
  bucketId = '',
  bucketName = '',
}) {
  const bId = String(bucketId || '');
  const bName = String(bucketName || '');
  const gName = String(groupName || '');
  const gDesc = String(groupDesc || '');
  const primaryText = `${bId} ${bName} ${gName}`;

  if (
    /carbon/i.test(bId) ||
    /carbon/i.test(bName) ||
    /carbon/i.test(gName) ||
    (/\bcarbon\b/i.test(gDesc) &&
      !/\bflash\b/i.test(gDesc) &&
      !/^gemini models$/i.test(gName.trim()))
  ) {
    return {
      poolKey: 'Carbon',
      poolLabel: 'Gemini 4 Carbon',
      poolName: 'Gemini 4 Carbon 模型池',
    };
  }
  if (
    /argon/i.test(bId) ||
    /argon/i.test(bName) ||
    /argon/i.test(gName) ||
    (/\bargon\b/i.test(gDesc) &&
      !/\bflash\b/i.test(gDesc) &&
      !/^gemini models$/i.test(gName.trim()))
  ) {
    return {
      poolKey: 'Argon',
      poolLabel: 'Gemini 4 Argon',
      poolName: 'Gemini 4 Argon 模型池',
    };
  }
  if (
    THIRD_PARTY_POOL_RE.test(primaryText) ||
    (!/gemini/i.test(primaryText) && THIRD_PARTY_POOL_RE.test(gDesc))
  ) {
    return {
      poolKey: 'Claude & GPT',
      poolLabel: 'Claude & GPT',
      poolName: 'Claude & GPT 模型池',
    };
  }
  if (/gemini/i.test(`${primaryText} ${gDesc}`)) {
    return {
      poolKey: 'Gemini',
      poolLabel: 'Gemini',
      poolName: 'Gemini 模型池',
    };
  }
  const cleanLabel = (gName || bId || 'Other').trim();
  return {
    poolKey: cleanLabel,
    poolLabel: cleanLabel,
    poolName: `${cleanLabel} 模型池`,
  };
}

/**
 * 判断两个归一化配额快照是否代表同一个共享配额桶（剩余比例误差 <= 1.5% 且重置时间相差 <= 2 分钟）。
 *
 * @param {ReturnType<typeof normalizeQuotaFraction>} a
 * @param {ReturnType<typeof normalizeQuotaFraction>} b
 * @returns {boolean}
 */
function quotaFractionsMatch(a, b) {
  if (!a || !b) return false;
  if (Math.abs(a.remainingFraction - b.remainingFraction) > 0.015) return false;
  if (a.resetTime && b.resetTime) {
    const diffMs = Math.abs(parseIsoMs(a.resetTime) - parseIsoMs(b.resetTime));
    if (diffMs > 120_000) return false;
  }
  return true;
}

function indexAvailableModelsCatalog(
  availableModelsCatalog,
  { isGeminiApiKeyActive = false } = {}
) {
  const byModelKey = new Map();
  if (!availableModelsCatalog || typeof availableModelsCatalog !== 'object') {
    return byModelKey;
  }
  const entries = Array.isArray(availableModelsCatalog)
    ? availableModelsCatalog.map((item) => [String(item?.name || item?.slug || ''), item])
    : Object.entries(availableModelsCatalog);
  for (const [rawSlug, entry] of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.disabled === true || entry.isDisabled === true) continue;
    const slug = String(rawSlug || entry.name || '').trim().replace(/^models\//i, '');
    const placeholderKey = String(entry.model || '').trim();
    const displayName = String(entry.displayName || entry.label || '').trim();
    const tokenizerType = String(entry.tokenizerType || '').trim();
    const pricingType = String(entry.pricingType || '').trim();
    const sourceTag = extractExternalSourceTag(displayName);
    let billingChannel = 'official';
    if (sourceTag) {
      billingChannel = classifyExternalSourceChannel(sourceTag) || 'external_custom';
    } else if (
      /^(?:agy-ext-|custom-)/i.test(slug) ||
      tokenizerType.toUpperCase() === 'LLAMA_WITH_SPECIAL'
    ) {
      billingChannel = 'external_custom';
    } else if (pricingType.toUpperCase() === 'MODEL_PRICING_TYPE_BYOK') {
      const isGeminiModel = /\bgemini\b/i.test(`${slug} ${displayName}`);
      billingChannel = isGeminiModel
        ? isGeminiApiKeyActive
          ? 'gemini_api'
          : 'official'
        : 'external_custom';
    }
    const meta = {
      slug,
      displayName,
      tokenizerType,
      pricingType,
      billingChannel,
      sourceTag,
    };
    if (placeholderKey) byModelKey.set(placeholderKey, meta);
    if (slug) byModelKey.set(slug, meta);
  }
  return byModelKey;
}

/**
 * 综合 `RetrieveUserQuotaSummary` 与 `GetUserStatus.clientModelConfigs`，构建动态模型映射表、
 * 分模型配额列表、外部接入目录索引及聚合配额池映射表 (`quotaPoolsMap`)。
 *
 * @param {object|null} officialQuota 来自 `RetrieveUserQuotaSummary` 的响应体
 * @param {object[]} clientConfigs 来自 `GetUserStatus` 的客户端模型配置数组
 * @param {{ availableModelsCatalog?: object|null }} [options={}]
 * @returns {{
 *   dynamicModelMap: Map<string, object>,
 *   quotaPoolsMap: Map<string, object>,
 *   modelQuotas: object[],
 *   detectedExternalCatalog: Map<string, { models: string[], sources: string[] }>
 * }}
 */
export function buildOfficialQuotaPools(officialQuota, clientConfigs = [], options = {}) {
  const dynamicModelMap = new Map();
  const detectedExternalCatalog = new Map();
  const nowForQuotaMs = Date.now();
  const poolBuilders = new Map();
  const isGeminiApiKeyActive = Boolean(options?.isGeminiApiKeyActive);
  const catalogIndex = indexAvailableModelsCatalog(options?.availableModelsCatalog, {
    isGeminiApiKeyActive,
  });
  const modelAvailabilities =
    officialQuota?.modelAvailabilities && typeof officialQuota.modelAvailabilities === 'object'
      ? officialQuota.modelAvailabilities
      : null;
  const anyClientCfgHasQuota = clientConfigs.some((cfg) =>
    Boolean(normalizeQuotaFraction(cfg?.quotaInfo, nowForQuotaMs))
  );

  function recordExternalCatalogModel(channelKey, label, sourceTag) {
    if (!channelKey || channelKey === 'official') return;
    let bucket = detectedExternalCatalog.get(channelKey);
    if (!bucket) {
      bucket = { models: [], sources: [] };
      detectedExternalCatalog.set(channelKey, bucket);
    }
    const cleanModel = getBaseModelLabel(label || '');
    if (cleanModel && !bucket.models.includes(cleanModel) && bucket.models.length < 8) {
      bucket.models.push(cleanModel);
    }
    if (sourceTag && !bucket.sources.includes(sourceTag) && bucket.sources.length < 4) {
      bucket.sources.push(sourceTag);
    }
  }

  for (const meta of catalogIndex.values()) {
    if (meta.billingChannel && meta.billingChannel !== 'official') {
      recordExternalCatalogModel(
        meta.billingChannel,
        meta.displayName || meta.slug,
        meta.sourceTag
      );
    }
  }

  function ensurePoolBuilder({ poolKey, poolLabel, poolName }) {
    if (!poolBuilders.has(poolKey)) {
      poolBuilders.set(poolKey, {
        poolKey,
        poolLabel,
        poolName,
        seenInOfficialSummary: false,
        bucket5h: null,
        bucketWeekly: null,
        fallback5h: null,
        models: [],
      });
    }
    return poolBuilders.get(poolKey);
  }

  const rawGroups = Array.isArray(officialQuota?.groups) ? [...officialQuota.groups] : [];
  if (
    Array.isArray(officialQuota?.buckets) &&
    officialQuota.buckets.length > 0 &&
    rawGroups.length === 0
  ) {
    rawGroups.push({ displayName: '', description: '', buckets: officialQuota.buckets });
  }

  for (const grp of rawGroups) {
    const grpBuckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
    for (const b of grpBuckets) {
      const ident = classifyQuotaPoolIdentity({
        groupName: grp?.displayName,
        groupDesc: grp?.description,
        bucketId: b?.bucketId,
        bucketName: b?.displayName,
      });
      const builder = ensurePoolBuilder(ident);
      builder.seenInOfficialSummary = true;
      const norm = normalizeQuotaFraction(b, nowForQuotaMs);
      if (!norm) continue;
      const win = classifyOfficialBucketWindow(b, grpBuckets.length, nowForQuotaMs);
      const entry = {
        ...norm,
        bucketId: b?.bucketId || '',
        groupName: grp?.displayName || ident.poolLabel,
        window: win,
      };
      if (win === '5h') {
        if (!builder.bucket5h) {
          builder.bucket5h = entry;
        } else if (!builder.bucketWeekly) {
          // 当同池两个无显式标签桶都处于 <6h 临近重置期时，按重置时间早晚区分 5h 与周限桶
          const prevResetMs = parseIsoMs(builder.bucket5h.resetTime);
          const nextResetMs = parseIsoMs(entry.resetTime);
          if (prevResetMs > 0 && nextResetMs > 0 && nextResetMs < prevResetMs) {
            builder.bucketWeekly = { ...builder.bucket5h, window: 'weekly' };
            builder.bucket5h = entry;
          } else {
            builder.bucketWeekly = { ...entry, window: 'weekly' };
          }
        }
      } else if (!builder.bucketWeekly) {
        builder.bucketWeekly = entry;
      }
    }
  }

  // 注册动态模型字典（不把占位符 rawKey 污染进 modelId），并采样 Carbon / Argon 与标准 Gemini 的单模型 quotaInfo
  let sampleCarbonCfgQuota = null;
  let sampleArgonCfgQuota = null;
  let sampleStdGeminiCfgQuota = null;

  for (const cfg of clientConfigs) {
    const rawKey = cfg?.modelOrAlias?.model;
    const isModelDisabled = cfg?.disabled === true || cfg?.isDisabled === true;
    const cfgQuota = isModelDisabled ? null : normalizeQuotaFraction(cfg?.quotaInfo, nowForQuotaMs);
    const catMeta =
      (rawKey && catalogIndex.get(rawKey)) ||
      (cfg?.modelId && catalogIndex.get(cfg.modelId)) ||
      null;
    const hasOfficialQuota = Boolean(
      cfgQuota || (rawKey && modelAvailabilities && modelAvailabilities[rawKey])
    );
    const effectiveModelId = cfg?.modelId || catMeta?.slug || '';
    const effectiveLabel = cfg?.label || catMeta?.displayName || effectiveModelId || rawKey || '';

    let entryChannel = catMeta?.billingChannel || 'official';
    let entrySourceTag = catMeta?.sourceTag || '';
    if (entryChannel === 'official') {
      const rawPricingType = String(cfg?.pricingType || catMeta?.pricingType || '');
      const effectivePricingType =
        rawPricingType.toUpperCase() === 'MODEL_PRICING_TYPE_BYOK' &&
        !isGeminiApiKeyActive &&
        /\bgemini\b/i.test(`${rawKey || ''} ${effectiveModelId} ${effectiveLabel}`)
          ? ''
          : rawPricingType;
      const classified = classifyModelBillingChannel({
        rawModelKey: rawKey,
        modelId: effectiveModelId,
        displayLabel: effectiveLabel,
        dynEntry: {
          modelId: effectiveModelId,
          label: effectiveLabel,
          hasOfficialQuota,
          pricingType: effectivePricingType,
          tokenizerType: catMeta?.tokenizerType || '',
        },
      });
      entryChannel = classified.billingChannel;
      entrySourceTag = classified.sourceTag;
    }
    if (
      entryChannel === 'official' &&
      anyClientCfgHasQuota &&
      !hasOfficialQuota &&
      !isModelDisabled &&
      rawKey &&
      !PLACEHOLDER_MAP[rawKey]
    ) {
      entryChannel = 'external_custom';
    }

    if (rawKey) {
      dynamicModelMap.set(rawKey, {
        modelId: effectiveModelId,
        label: effectiveLabel,
        quotaInfo: cfg.quotaInfo || null,
        hasOfficialQuota,
        pricingType: cfg?.pricingType || catMeta?.pricingType || '',
        tokenizerType: catMeta?.tokenizerType || '',
        billingChannel: entryChannel,
        sourceTag: entrySourceTag,
      });
    }
    if (entryChannel !== 'official') {
      if (!isModelDisabled) {
        recordExternalCatalogModel(entryChannel, effectiveLabel, entrySourceTag);
      }
      continue;
    }
    const info = resolveModelInfo(
      rawKey,
      dynamicModelMap,
      cfg?.apiProvider || '',
      effectiveLabel,
      effectiveModelId
    );
    if (!cfgQuota || info.family !== 'Gemini') continue;
    if (isCarbonModelIdentifier(rawKey, effectiveModelId, effectiveLabel, info.modelId)) {
      if (!sampleCarbonCfgQuota) sampleCarbonCfgQuota = cfgQuota;
    } else if (isArgonModelIdentifier(rawKey, effectiveModelId, effectiveLabel, info.modelId)) {
      if (!sampleArgonCfgQuota) sampleArgonCfgQuota = cfgQuota;
    } else if (!sampleStdGeminiCfgQuota) {
      sampleStdGeminiCfgQuota = cfgQuota;
    }
  }

  for (const [catKey, catMeta] of catalogIndex.entries()) {
    if (dynamicModelMap.has(catKey)) continue;
    if (catMeta.billingChannel && catMeta.billingChannel !== 'official') {
      dynamicModelMap.set(catKey, {
        modelId: catMeta.slug || '',
        label: catMeta.displayName || catMeta.slug || catKey,
        quotaInfo: null,
        hasOfficialQuota: false,
        pricingType: catMeta.pricingType || '',
        tokenizerType: catMeta.tokenizerType || '',
        billingChannel: catMeta.billingChannel,
        sourceTag: catMeta.sourceTag || '',
      });
    }
  }

  // Pro 账号回退检测：若 RetrieveUserQuotaSummary 未单独列出 Argon / Carbon 分组，
  // 但 GetUserStatus 中 Argon / Carbon 模型的 quotaInfo 与标准 Gemini 明显分离，则合成独立周限池
  if (!poolBuilders.has('Argon') && sampleArgonCfgQuota) {
    const geminiBuilder = poolBuilders.get('Gemini');
    const hasGeminiBaseline = Boolean(
      sampleStdGeminiCfgQuota || geminiBuilder?.bucket5h || geminiBuilder?.bucketWeekly
    );
    const matchesSharedGemini =
      quotaFractionsMatch(sampleArgonCfgQuota, sampleStdGeminiCfgQuota) ||
      quotaFractionsMatch(sampleArgonCfgQuota, geminiBuilder?.bucket5h) ||
      quotaFractionsMatch(sampleArgonCfgQuota, geminiBuilder?.bucketWeekly);

    if (hasGeminiBaseline && !matchesSharedGemini) {
      const argonBuilder = ensurePoolBuilder({
        poolKey: 'Argon',
        poolLabel: 'Gemini 4 Argon',
        poolName: 'Gemini 4 Argon 模型池',
      });
      argonBuilder.bucketWeekly = {
        ...sampleArgonCfgQuota,
        bucketId: 'argon-weekly-inferred',
        groupName: 'Gemini 4 Argon',
        window: 'weekly',
      };
    }
  }

  if (!poolBuilders.has('Carbon') && sampleCarbonCfgQuota) {
    const geminiBuilder = poolBuilders.get('Gemini');
    const argonBuilder = poolBuilders.get('Argon');
    const hasBaseline = Boolean(
      sampleStdGeminiCfgQuota ||
        sampleArgonCfgQuota ||
        geminiBuilder?.bucket5h ||
        geminiBuilder?.bucketWeekly ||
        argonBuilder?.bucketWeekly
    );
    const matchesSharedPool =
      quotaFractionsMatch(sampleCarbonCfgQuota, sampleStdGeminiCfgQuota) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, sampleArgonCfgQuota) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, geminiBuilder?.bucket5h) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, geminiBuilder?.bucketWeekly) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, argonBuilder?.bucketWeekly);

    if (hasBaseline && !matchesSharedPool) {
      const carbonBuilder = ensurePoolBuilder({
        poolKey: 'Carbon',
        poolLabel: 'Gemini 4 Carbon',
        poolName: 'Gemini 4 Carbon 模型池',
      });
      carbonBuilder.bucketWeekly = {
        ...sampleCarbonCfgQuota,
        bucketId: 'carbon-weekly-inferred',
        groupName: 'Gemini 4 Carbon',
        window: 'weekly',
      };
    }
  }

  const hasDedicatedArgonPool = poolBuilders.has('Argon');
  const hasDedicatedCarbonPool = poolBuilders.has('Carbon');
  const modelQuotas = [];

  for (const cfg of clientConfigs) {
    const rawKey = cfg?.modelOrAlias?.model;
    const dynEntry = rawKey ? dynamicModelMap.get(rawKey) : null;
    if (dynEntry?.billingChannel && dynEntry.billingChannel !== 'official') {
      continue;
    }
    const info = resolveModelInfo(
      rawKey,
      dynamicModelMap,
      cfg?.apiProvider || '',
      cfg?.label || '',
      cfg?.modelId || ''
    );
    if (info.billingChannel && info.billingChannel !== 'official') {
      continue;
    }
    const isCarbon = isCarbonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId);
    const isArgon = isArgonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId);
    const isGemini = info.family === 'Gemini';
    const targetIdent =
      isCarbon && hasDedicatedCarbonPool
        ? { poolKey: 'Carbon', poolLabel: 'Gemini 4 Carbon', poolName: 'Gemini 4 Carbon 模型池' }
        : isArgon && hasDedicatedArgonPool
          ? { poolKey: 'Argon', poolLabel: 'Gemini 4 Argon', poolName: 'Gemini 4 Argon 模型池' }
          : isGemini
            ? { poolKey: 'Gemini', poolLabel: 'Gemini', poolName: 'Gemini 模型池' }
            : { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', poolName: 'Claude & GPT 模型池' };

    const builder = ensurePoolBuilder(targetIdent);
    if (cfg?.label && !builder.models.includes(cfg.label)) {
      builder.models.push(cfg.label);
    }

    const isModelDisabled = cfg?.disabled === true || cfg?.isDisabled === true;
    const cfgQuota = isModelDisabled ? null : normalizeQuotaFraction(cfg?.quotaInfo, nowForQuotaMs);
    const cfgResetMs = parseIsoMs(cfgQuota?.resetTime);
    const isCfgWeekly =
      targetIdent.poolKey === 'Argon' ||
      targetIdent.poolKey === 'Carbon' ||
      cfgResetMs > nowForQuotaMs + 6 * 3600 * 1000;
    if (!builder.bucket5h && !builder.bucketWeekly && !builder.fallback5h && cfgQuota) {
      if (isCfgWeekly) {
        builder.bucketWeekly = { ...cfgQuota, window: 'weekly' };
      } else {
        builder.fallback5h = cfgQuota;
      }
    }

    const eff5h = builder.bucket5h || (!builder.bucketWeekly ? cfgQuota : null);
    const effWk = builder.bucketWeekly;
    const hasValid5h = Boolean(eff5h);
    modelQuotas.push({
      label: cfg.label,
      modelId: cfg.modelId || info.modelId,
      rawKey,
      family: targetIdent.poolKey,
      isAvailable: !isModelDisabled && Boolean(eff5h || effWk || cfgQuota),
      remainingPct: hasValid5h ? eff5h.remainingPct : null,
      remainingIntPct: hasValid5h ? eff5h.remainingIntPct : null,
      usedPct: hasValid5h ? eff5h.usedPct : null,
      resetTime: hasValid5h ? eff5h.resetTime : null,
      weeklyRemainingPct: effWk?.remainingPct ?? null,
      weeklyRemainingIntPct: effWk?.remainingIntPct ?? null,
      weeklyUsedPct: effWk?.usedPct ?? null,
      weeklyResetTime: effWk?.resetTime || null,
    });
  }

  // 确保基础的 Gemini 与 Claude & GPT 模型池始终存在于内部映射中（供全量失败兜底及按池查询使用）
  ensurePoolBuilder({ poolKey: 'Gemini', poolLabel: 'Gemini', poolName: 'Gemini 模型池' });
  ensurePoolBuilder({
    poolKey: 'Claude & GPT',
    poolLabel: 'Claude & GPT',
    poolName: 'Claude & GPT 模型池',
  });

  const quotaPoolsMap = new Map();
  for (const [poolKey, builder] of poolBuilders.entries()) {
    const b5h = builder.bucket5h || builder.fallback5h || null;
    const bWk = builder.bucketWeekly || null;
    const poolObj = {
      poolKey,
      poolLabel: builder.poolLabel,
      poolName: builder.poolName,
      family: poolKey,
      isAvailable: Boolean(b5h || bWk),
      has5h: Boolean(b5h),
      hasWeekly: Boolean(bWk),
      remainingFraction: b5h?.remainingFraction ?? null,
      remainingPct: b5h?.remainingPct ?? null,
      remainingIntPct: b5h?.remainingIntPct ?? null,
      usedPct: b5h?.usedPct ?? null,
      resetTime: b5h?.resetTime || null,
      weeklyRemainingFraction: bWk?.remainingFraction ?? null,
      weeklyRemainingPct: bWk?.remainingPct ?? null,
      weeklyRemainingIntPct: bWk?.remainingIntPct ?? null,
      weeklyUsedPct: bWk?.usedPct ?? null,
      weeklyResetTime: bWk?.resetTime || null,
      models: builder.models,
    };
    if (builder.seenInOfficialSummary) {
      Object.defineProperty(poolObj, '_seenInOfficialSummary', {
        value: true,
        enumerable: false,
        configurable: true,
      });
    }
    quotaPoolsMap.set(poolKey, poolObj);
  }

  return {
    dynamicModelMap,
    quotaPoolsMap,
    modelQuotas,
    detectedExternalCatalog,
  };
}

/**
 * 从配额池映射中筛选当前账号实际应展示与追踪的配额池：
 * - 只要至少有一个配额池返回了真实官方配额（`isAvailable === true`）或被官方配额摘要显式列出，
 *   就自动隐藏未返回任何配额且不在官方摘要中的硬编码兜底空池（例如不含 Claude 权限的账号不再展示 `Claude & GPT 获取失败 (--%)`）；
 * - 仅当所有配额池均无可用数据且官方摘要未返回任何池时（如配额 RPC 整体失败或尚未就绪），才保留占位池用于错误态展示。
 *
 * @param {Map<string, object> | object[]} quotaPoolsMap
 * @returns {object[]}
 */
export function selectVisibleQuotaPools(quotaPoolsMap) {
  const allPools =
    quotaPoolsMap instanceof Map
      ? Array.from(quotaPoolsMap.values())
      : Array.isArray(quotaPoolsMap)
        ? quotaPoolsMap
        : [];
  const activePools = allPools.filter((pool) =>
    Boolean(pool?.isAvailable || pool?._seenInOfficialSummary)
  );
  return activePools.length > 0 ? activePools : allPools;
}
