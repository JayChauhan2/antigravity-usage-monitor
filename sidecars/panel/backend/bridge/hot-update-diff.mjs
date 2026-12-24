/**
 * @fileoverview 开发者热更快照的无状态解析、Mendel 灰度标记提取与结构化快照 Diff 辅助模块 (`hot-update-diff.mjs`)。
 */

import { createHash } from 'node:crypto';
import { isPlainObject } from '../core/http-helpers.mjs';

const HUR_MAX_CHANGES_PER_REPORT = 120;

export function parseCloudCodeExperimentCell(rawCell) {
  if (!isPlainObject(rawCell)) {
    if (typeof rawCell === 'boolean') return { valueType: 'bool', value: rawCell ? 'true' : 'false' };
    if (typeof rawCell === 'number' && Number.isFinite(rawCell)) {
      return {
        valueType: Number.isInteger(rawCell) ? 'int' : 'double',
        value: String(rawCell),
      };
    }
    if (typeof rawCell === 'string') return hurClassifyExperimentString(rawCell);
    return null;
  }
  if (typeof rawCell.boolValue === 'boolean') {
    return { valueType: 'bool', value: rawCell.boolValue ? 'true' : 'false' };
  }
  if (rawCell.intValue !== undefined && rawCell.intValue !== null && rawCell.intValue !== '') {
    return { valueType: 'int', value: String(rawCell.intValue) };
  }
  if (typeof rawCell.doubleValue === 'number' && Number.isFinite(rawCell.doubleValue)) {
    return { valueType: 'double', value: String(rawCell.doubleValue) };
  }
  if (typeof rawCell.numValue === 'number' && Number.isFinite(rawCell.numValue)) {
    return {
      valueType: Number.isInteger(rawCell.numValue) ? 'int' : 'double',
      value: String(rawCell.numValue),
    };
  }
  if (typeof rawCell.stringValue === 'string') {
    return hurClassifyExperimentString(rawCell.stringValue);
  }
  return null;
}

function hurClassifyExperimentString(rawText) {
  const text = String(rawText ?? '');
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return { valueType: 'json', value: JSON.stringify(parsed) };
    } catch {
      // 非合法 JSON 时按普通字符串保留
    }
  }
  return { valueType: 'string', value: text };
}

function hurFormatBundleDigest(entry) {
  if (!isPlainObject(entry)) return '';
  if (entry.kind === 'embedded_zip_asset') {
    const kb = Math.round((Number(entry.uncompSize || 0) / 1024) * 10) / 10;
    return `crc32:${entry.crc32 || '00000000'} (${kb} KB)`;
  }
  if (entry.kind === 'ide_js') {
    const kb = Math.round((Number(entry.size || 0) / 1024) * 10) / 10;
    return `sha256:${entry.sha256 || 'unknown'} (${kb} KB)`;
  }
  if (entry.kind === 'desktop_ls') {
    const mb = Math.round((Number(entry.size || 0) / (1024 * 1024)) * 10) / 10;
    const assetCount = Array.isArray(entry.assets) ? entry.assets.length : 0;
    return `${mb} MB (${assetCount} assets)`;
  }
  return JSON.stringify(entry);
}

function hurFormatPendingUpdateDigest(entry) {
  if (!isPlainObject(entry) || !entry.fileName) return '';
  const mb = Math.round((Number(entry.size || 0) / (1024 * 1024)) * 10) / 10;
  const hashPart = entry.sha512Short ? ` · #${entry.sha512Short}` : '';
  return `${entry.fileName} (${mb} MB${hashPart})`;
}

export function parseMendelFlagsResponse(mendelRes) {
  const mendelFlags = {};
  const mendelFlagValues = {};
  const list = Array.isArray(mendelRes?.experimentConfig?.experiments)
    ? mendelRes.experimentConfig.experiments
    : [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const key = String(item.keyString || '').trim();
    if (!key || key.length > 160) continue;
    const statePrefix = item.disabled === true ? 'off' : 'on';
    const hasJson = typeof item.json === 'string' && item.json !== '' && item.json !== 'null';
    const hasStr = !hasJson && typeof item.string === 'string' && item.string !== '';
    if (hasJson || hasStr) {
      const rawVal = hasJson ? item.json : item.string;
      if (rawVal.length <= 32 * 1024) {
        mendelFlagValues[key] = rawVal;
      }
      const oneLine = rawVal.replace(/\s+/g, ' ').trim();
      if (oneLine.length <= 48 && oneLine === rawVal) {
        mendelFlags[key] = `${statePrefix}:${rawVal}`;
      } else {
        const h10 = createHash('sha256').update(rawVal).digest('hex').slice(0, 10);
        mendelFlags[key] = `${statePrefix}:(${rawVal.length})#${h10}:${oneLine.slice(0, 32)}`;
      }
    } else {
      mendelFlags[key] = statePrefix;
    }
  }
  return { mendelFlags, mendelFlagValues };
}

export function hurIsExperimentLocallyOverridden(
  modelKey,
  modelEnum,
  expKey,
  activeOverrides,
  swarmActive
) {
  if (
    swarmActive &&
    (expKey === 'CASCADE_USE_EXPERIMENT_CHECKPOINTER' ||
      expKey.startsWith('CASCADE_USE_EXPERIMENT_CHECKPOINTER/'))
  ) {
    return true;
  }
  for (const target of ['*', modelKey, modelEnum]) {
    if (!target) continue;
    const spec = activeOverrides?.[target];
    if (spec?.experiments && Object.prototype.hasOwnProperty.call(spec.experiments, expKey)) {
      return true;
    }
  }
  return false;
}

export function hurIsIgnoreLocallyModified(modelKey, modelEnum, activeOverrides, swarmActive) {
  if (swarmActive) return true;
  for (const target of ['*', modelKey, modelEnum]) {
    if (!target) continue;
    const spec = activeOverrides?.[target];
    if (Array.isArray(spec?.unignore) && spec.unignore.length > 0) return true;
    if (spec?.experiments && Object.keys(spec.experiments).length > 0) return true;
  }
  return false;
}

/**
 * 对比两份归一化快照，输出确定性变更列表与分类统计。
 */
export function diffDeveloperRadarSnapshots(prevSnap, nextSnap) {
  if (!isPlainObject(prevSnap) || !isPlainObject(nextSnap)) {
    return {
      totalCount: 0,
      truncatedCount: 0,
      summary: { models: 0, experiments: 0, bundles: 0, flags: 0, silent: 0, ui: 0 },
      changes: [],
    };
  }

  const allChanges = [];
  const summary = {
    models: 0,
    experiments: 0,
    bundles: 0,
    flags: 0,
    silent: 0,
    ui: 0,
  };

  const pushChange = (bucketKey, item) => {
    summary[bucketKey] = (summary[bucketKey] || 0) + 1;
    allChanges.push(item);
  };

  // 1. 宿主 Bundle 指纹对比（仅当两侧都有该类宿主或明确发生变化时对比）
  const prevBundles = isPlainObject(prevSnap.bundles) ? prevSnap.bundles : {};
  const nextBundles = isPlainObject(nextSnap.bundles) ? nextSnap.bundles : {};
  const bundleKeys = Array.from(
    new Set([...Object.keys(prevBundles), ...Object.keys(nextBundles)])
  ).sort();
  if (Object.keys(prevBundles).length > 0 && Object.keys(nextBundles).length > 0) {
    for (const bKey of bundleKeys) {
      if (bKey === 'desktop:language_server') continue;
      const pEntry = prevBundles[bKey];
      const nEntry = nextBundles[bKey];
      if (!pEntry && nEntry) {
        pushChange('bundles', {
          category: 'bundle',
          changeType: 'added',
          target: bKey,
          label: bKey,
          key: 'fingerprint',
          before: '',
          after: hurFormatBundleDigest(nEntry),
        });
      } else if (pEntry && !nEntry) {
        pushChange('bundles', {
          category: 'bundle',
          changeType: 'removed',
          target: bKey,
          label: bKey,
          key: 'fingerprint',
          before: hurFormatBundleDigest(pEntry),
          after: '',
        });
      } else if (pEntry && nEntry) {
        const pDig = hurFormatBundleDigest(pEntry);
        const nDig = hurFormatBundleDigest(nEntry);
        if (pDig !== nDig) {
          pushChange('bundles', {
            category: 'bundle',
            changeType: 'changed',
            target: bKey,
            label: bKey,
            key: 'fingerprint',
            before: pDig,
            after: nDig,
          });
        }
      }
    }
  }

  // 2. 内嵌 JSONC Feature Flags 与运行时 GetMendelFlags（含未公开灰度开关）对比
  const reportedEmbeddedFlagKeys = new Set();
  const prevFlags = isPlainObject(prevSnap.embeddedFlags) ? prevSnap.embeddedFlags : {};
  const nextFlags = isPlainObject(nextSnap.embeddedFlags) ? nextSnap.embeddedFlags : {};
  if (Object.keys(prevFlags).length > 0 && Object.keys(nextFlags).length > 0) {
    const flagKeys = Array.from(
      new Set([...Object.keys(prevFlags), ...Object.keys(nextFlags)])
    ).sort();
    for (const fKey of flagKeys) {
      const pVal = prevFlags[fKey];
      const nVal = nextFlags[fKey];
      if (pVal === undefined && nVal !== undefined) {
        reportedEmbeddedFlagKeys.add(fKey);
        pushChange('flags', {
          category: 'flag',
          changeType: 'added',
          target: fKey,
          label: fKey,
          key: 'embedded_flag',
          before: '',
          after: String(nVal),
        });
      } else if (pVal !== undefined && nVal === undefined) {
        reportedEmbeddedFlagKeys.add(fKey);
        pushChange('flags', {
          category: 'flag',
          changeType: 'removed',
          target: fKey,
          label: fKey,
          key: 'embedded_flag',
          before: String(pVal),
          after: '',
        });
      } else if (pVal !== nVal) {
        reportedEmbeddedFlagKeys.add(fKey);
        pushChange('flags', {
          category: 'flag',
          changeType: 'changed',
          target: fKey,
          label: fKey,
          key: 'embedded_flag',
          before: String(pVal),
          after: String(nVal),
        });
      }
    }
  }

  const prevMendel = isPlainObject(prevSnap.mendelFlags) ? prevSnap.mendelFlags : {};
  const nextMendel = isPlainObject(nextSnap.mendelFlags) ? nextSnap.mendelFlags : {};
  if (Object.keys(prevMendel).length > 0 && Object.keys(nextMendel).length > 0) {
    const mendelKeys = Array.from(
      new Set([...Object.keys(prevMendel), ...Object.keys(nextMendel)])
    ).sort();
    for (const mKey of mendelKeys) {
      const pVal = prevMendel[mKey];
      const nVal = nextMendel[mKey];
      if (pVal === undefined && nVal !== undefined) {
        if (reportedEmbeddedFlagKeys.has(mKey)) continue;
        pushChange('flags', {
          category: 'mendel',
          changeType: 'added',
          target: mKey,
          label: mKey,
          key: 'mendel_flag',
          before: '',
          after: String(nVal),
        });
      } else if (pVal !== undefined && nVal === undefined) {
        if (reportedEmbeddedFlagKeys.has(mKey)) continue;
        pushChange('flags', {
          category: 'mendel',
          changeType: 'removed',
          target: mKey,
          label: mKey,
          key: 'mendel_flag',
          before: String(pVal),
          after: '',
        });
      } else if (pVal !== nVal) {
        const pOn = String(pVal).startsWith('on');
        const nOn = String(nVal).startsWith('on');
        if (reportedEmbeddedFlagKeys.has(mKey) && pOn === nOn) continue;
        pushChange('flags', {
          category: 'mendel',
          changeType: 'changed',
          target: mKey,
          label: mKey,
          key: 'mendel_flag',
          before: String(pVal),
          after: String(nVal),
        });
      }
    }
  }

  // 3. CloudCode 模型表对比（两侧均在线拿到模型目录时对比，避免瞬态断网误报所有模型下架）
  const prevModels = isPlainObject(prevSnap.models) ? prevSnap.models : {};
  const nextModels = isPlainObject(nextSnap.models) ? nextSnap.models : {};
  if (Object.keys(prevModels).length > 0 && Object.keys(nextModels).length > 0) {
    const modelKeys = Array.from(
      new Set([...Object.keys(prevModels), ...Object.keys(nextModels)])
    ).sort();
    for (const mKey of modelKeys) {
      const pMod = prevModels[mKey];
      const nMod = nextModels[mKey];
      if (!pMod && nMod) {
        const metaParts = [nMod.model, nMod.maxTokens ? `${nMod.maxTokens} tok` : '', nMod.tagTitle]
          .filter(Boolean)
          .join(' · ');
        pushChange('models', {
          category: 'model',
          changeType: 'added',
          target: mKey,
          label: nMod.label || mKey,
          key: 'model',
          before: '',
          after: metaParts || nMod.label || mKey,
        });
      } else if (pMod && !nMod) {
        pushChange('models', {
          category: 'model',
          changeType: 'removed',
          target: mKey,
          label: pMod.label || mKey,
          key: 'model',
          before: pMod.model || pMod.label || mKey,
          after: '',
        });
      } else if (pMod && nMod) {
        const modLabel = nMod.label || pMod.label || mKey;
        for (const field of ['label', 'model', 'maxTokens', 'maxOutputTokens', 'disabled', 'tagTitle']) {
          if (field === 'maxTokens' || field === 'maxOutputTokens') {
            if (!pMod[field] || !nMod[field]) continue;
          }
          if (String(pMod[field] ?? '') !== String(nMod[field] ?? '')) {
            pushChange('models', {
              category: 'model',
              changeType: 'changed',
              target: mKey,
              label: modLabel,
              key: field,
              before: String(pMod[field] ?? ''),
              after: String(nMod[field] ?? ''),
            });
          }
        }
        const pCtx = (pMod.contextOptions || []).join(',');
        const nCtx = (nMod.contextOptions || []).join(',');
        if (pCtx !== nCtx && (pCtx || nCtx)) {
          pushChange('models', {
            category: 'model',
            changeType: 'changed',
            target: mKey,
            label: modLabel,
            key: 'contextWindowOptions',
            before: pCtx || '(default)',
            after: nCtx || '(default)',
          });
        }
      }
    }
  }

  // 4. CloudCode 实验参数与 ignoreExperiments 屏蔽表对比
  const prevExps = isPlainObject(prevSnap.experiments) ? prevSnap.experiments : {};
  const nextExps = isPlainObject(nextSnap.experiments) ? nextSnap.experiments : {};
  if (Object.keys(prevExps).length > 0 && Object.keys(nextExps).length > 0) {
    const sharedModelKeys = Object.keys(nextExps)
      .filter((k) => Object.prototype.hasOwnProperty.call(prevExps, k))
      .sort();
    for (const mKey of sharedModelKeys) {
      const modLabel = nextModels[mKey]?.label || prevModels[mKey]?.label || mKey;
      const pEntry = prevExps[mKey] || { ignoreExperiments: [], values: {} };
      const nEntry = nextExps[mKey] || { ignoreExperiments: [], values: {} };
      const pVals = isPlainObject(pEntry.values) ? pEntry.values : {};
      const nVals = isPlainObject(nEntry.values) ? nEntry.values : {};
      const expKeys = Array.from(new Set([...Object.keys(pVals), ...Object.keys(nVals)])).sort();
      for (const eKey of expKeys) {
        const pCell = pVals[eKey];
        const nCell = nVals[eKey];
        if (!pCell && nCell) {
          pushChange('experiments', {
            category: 'experiment',
            changeType: 'added',
            target: mKey,
            label: modLabel,
            key: eKey,
            before: '',
            after: nCell.value,
          });
        } else if (pCell && !nCell) {
          pushChange('experiments', {
            category: 'experiment',
            changeType: 'removed',
            target: mKey,
            label: modLabel,
            key: eKey,
            before: pCell.value,
            after: '',
          });
        } else if (pCell && nCell && pCell.value !== nCell.value) {
          pushChange('experiments', {
            category: 'experiment',
            changeType: 'changed',
            target: mKey,
            label: modLabel,
            key: eKey,
            before: pCell.value,
            after: nCell.value,
          });
        }
      }

      const pIgnore = new Set(Array.isArray(pEntry.ignoreExperiments) ? pEntry.ignoreExperiments : []);
      const nIgnore = new Set(Array.isArray(nEntry.ignoreExperiments) ? nEntry.ignoreExperiments : []);
      for (const ig of Array.from(nIgnore).sort()) {
        if (!pIgnore.has(ig)) {
          pushChange('experiments', {
            category: 'ignore',
            changeType: 'added',
            target: mKey,
            label: modLabel,
            key: ig,
            before: 'enabled',
            after: 'ignored',
          });
        }
      }
      for (const ig of Array.from(pIgnore).sort()) {
        if (!nIgnore.has(ig)) {
          pushChange('experiments', {
            category: 'ignore',
            changeType: 'removed',
            target: mKey,
            label: modLabel,
            key: ig,
            before: 'ignored',
            after: 'enabled',
          });
        }
      }
    }
  }

  // 5. CDP UI 拓扑对比（仅当两侧均实际探测到 CDP 目标时对比）
  const pUi = prevSnap.uiTopology;
  const nUi = nextSnap.uiTopology;
  if (isPlainObject(pUi) && isPlainObject(nUi) && pUi.probed && nUi.probed) {
    if (pUi.hostVersion && nUi.hostVersion && pUi.hostVersion !== nUi.hostVersion) {
      pushChange('ui', {
        category: 'ui',
        changeType: 'changed',
        target: 'Antigravity',
        label: 'Antigravity Host Version',
        key: 'hostVersion',
        before: pUi.hostVersion,
        after: nUi.hostVersion,
      });
    }
    if (Boolean(pUi.hasTopbar) !== Boolean(nUi.hasTopbar)) {
      pushChange('ui', {
        category: 'ui',
        changeType: 'changed',
        target: 'DOM Anchor',
        label: 'Topbar Anchor',
        key: 'hasTopbar',
        before: String(Boolean(pUi.hasTopbar)),
        after: String(Boolean(nUi.hasTopbar)),
      });
    }
    if (Boolean(pUi.hasComposer) !== Boolean(nUi.hasComposer)) {
      pushChange('ui', {
        category: 'ui',
        changeType: 'changed',
        target: 'DOM Anchor',
        label: 'Composer Footer Anchor',
        key: 'hasComposer',
        before: String(Boolean(pUi.hasComposer)),
        after: String(Boolean(nUi.hasComposer)),
      });
    }
  }

  // 6. 静默暗下发落盘目录对比（后台待装更新包、内置技能/插件释放、插件市场目录上新）
  const pSilent = prevSnap.silentDrops;
  const nSilent = nextSnap.silentDrops;
  if (isPlainObject(pSilent) && isPlainObject(nSilent)) {
    if (
      Object.prototype.hasOwnProperty.call(pSilent, 'pendingUpdate') &&
      Object.prototype.hasOwnProperty.call(nSilent, 'pendingUpdate')
    ) {
      const pUpdStr = hurFormatPendingUpdateDigest(pSilent.pendingUpdate);
      const nUpdStr = hurFormatPendingUpdateDigest(nSilent.pendingUpdate);
      if (!pUpdStr && nUpdStr) {
        pushChange('silent', {
          category: 'updater',
          changeType: 'added',
          target: nSilent.pendingUpdate.fileName,
          label: nSilent.pendingUpdate.fileName,
          key: 'pending_installer',
          before: '',
          after: nUpdStr,
        });
      } else if (pUpdStr && !nUpdStr) {
        pushChange('silent', {
          category: 'updater',
          changeType: 'removed',
          target: pSilent.pendingUpdate.fileName,
          label: pSilent.pendingUpdate.fileName,
          key: 'pending_installer',
          before: pUpdStr,
          after: '',
        });
      } else if (pUpdStr && nUpdStr && pUpdStr !== nUpdStr) {
        pushChange('silent', {
          category: 'updater',
          changeType: 'changed',
          target: nSilent.pendingUpdate.fileName,
          label: nSilent.pendingUpdate.fileName,
          key: 'pending_installer',
          before: pUpdStr,
          after: nUpdStr,
        });
      }
    }

    const pBuiltinItems = isPlainObject(pSilent.builtin?.items) ? pSilent.builtin.items : null;
    const nBuiltinItems = isPlainObject(nSilent.builtin?.items) ? nSilent.builtin.items : null;
    if (
      pBuiltinItems &&
      nBuiltinItems &&
      Object.keys(pBuiltinItems).length > 0 &&
      Object.keys(nBuiltinItems).length > 0
    ) {
      const bKeys = Array.from(
        new Set([...Object.keys(pBuiltinItems), ...Object.keys(nBuiltinItems)])
      ).sort();
      for (const bKey of bKeys) {
        const pv = pBuiltinItems[bKey];
        const nv = nBuiltinItems[bKey];
        if (pv === undefined && nv !== undefined) {
          pushChange('silent', {
            category: 'builtin',
            changeType: 'added',
            target: bKey,
            label: bKey,
            key: 'builtin_bundle',
            before: '',
            after: String(nv),
          });
        } else if (pv !== undefined && nv === undefined) {
          pushChange('silent', {
            category: 'builtin',
            changeType: 'removed',
            target: bKey,
            label: bKey,
            key: 'builtin_bundle',
            before: String(pv),
            after: '',
          });
        } else if (pv !== nv) {
          pushChange('silent', {
            category: 'builtin',
            changeType: 'changed',
            target: bKey,
            label: bKey,
            key: 'builtin_bundle',
            before: String(pv),
            after: String(nv),
          });
        }
      }
    }

    const pMkt = isPlainObject(pSilent.marketplace?.plugins) ? pSilent.marketplace.plugins : null;
    const nMkt = isPlainObject(nSilent.marketplace?.plugins) ? nSilent.marketplace.plugins : null;
    if (pMkt && nMkt && Object.keys(pMkt).length > 0 && Object.keys(nMkt).length > 0) {
      const mKeys = Array.from(new Set([...Object.keys(pMkt), ...Object.keys(nMkt)])).sort();
      for (const mKey of mKeys) {
        const pv = pMkt[mKey];
        const nv = nMkt[mKey];
        const pTitle = String(pv || '').split('@')[0] || mKey;
        const nTitle = String(nv || '').split('@')[0] || mKey;
        if (pv === undefined && nv !== undefined) {
          pushChange('silent', {
            category: 'marketplace',
            changeType: 'added',
            target: mKey,
            label: nTitle,
            key: mKey,
            before: '',
            after: String(nv),
          });
        } else if (pv !== undefined && nv === undefined) {
          pushChange('silent', {
            category: 'marketplace',
            changeType: 'removed',
            target: mKey,
            label: pTitle,
            key: mKey,
            before: String(pv),
            after: '',
          });
        } else if (pv !== nv) {
          pushChange('silent', {
            category: 'marketplace',
            changeType: 'changed',
            target: mKey,
            label: nTitle,
            key: mKey,
            before: String(pv),
            after: String(nv),
          });
        }
      }
    }
  }

  const totalCount = allChanges.length;
  const changes = allChanges.slice(0, HUR_MAX_CHANGES_PER_REPORT);
  return {
    totalCount,
    truncatedCount: Math.max(0, totalCount - changes.length),
    summary,
    changes,
  };
}

export function hurMergeBaselinePreservingProbedUi(prevBase, nextSnap) {
  if (!isPlainObject(prevBase)) return nextSnap;
  let merged = nextSnap;
  if (
    (!isPlainObject(nextSnap?.mendelFlags) || Object.keys(nextSnap.mendelFlags).length === 0) &&
    isPlainObject(prevBase.mendelFlags) &&
    Object.keys(prevBase.mendelFlags).length > 0
  ) {
    merged = { ...merged, mendelFlags: prevBase.mendelFlags };
  }
  if (!isPlainObject(nextSnap?.silentDrops) && isPlainObject(prevBase.silentDrops)) {
    merged = { ...merged, silentDrops: prevBase.silentDrops };
  }
  if (!nextSnap?.uiTopology?.probed && prevBase?.uiTopology?.probed) {
    merged = {
      ...merged,
      uiTopology: {
        ...nextSnap.uiTopology,
        probed: true,
        hostVersion: prevBase.uiTopology.hostVersion || '',
        hasTopbar: Boolean(prevBase.uiTopology.hasTopbar),
        hasComposer: Boolean(prevBase.uiTopology.hasComposer),
        untranslatedProbed: Boolean(prevBase.uiTopology.untranslatedProbed),
        untranslatedCount: Number(prevBase.uiTopology.untranslatedCount || 0),
        untranslatedStrings: Array.isArray(prevBase.uiTopology.untranslatedStrings)
          ? prevBase.uiTopology.untranslatedStrings
          : [],
      },
    };
  }
  return merged;
}
