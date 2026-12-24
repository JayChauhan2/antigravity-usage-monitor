/**
 * @fileoverview Formatting, visual distribution modeling, and Markdown/JSON report builders
 * for Developer Hot-Update Radar (`developerRadarReport.js`).
 */

import { t } from '../../i18n/index.js';

export function formatRadarTimestamp(ms) {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '—';
  try {
    const d = new Date(num);
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '—';
  }
}

export function formatRadarShortTime(ms) {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '—';
  try {
    const d = new Date(num);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '—';
  }
}

export function formatBundleBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num >= 1024 * 1024) {
    return `${(num / (1024 * 1024)).toFixed(num >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
  }
  if (num >= 1024) {
    return `${(num / 1024).toFixed(num >= 100 * 1024 ? 0 : 1)} KB`;
  }
  return `${Math.round(num)} B`;
}

export function formatCompactTokenCap(tokens) {
  const num = Number(tokens || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) {
    const m = num >= 1048576 && num % 1048576 === 0 ? num / 1048576 : num / 1_000_000;
    return `${Number(m.toFixed(1))}M`;
  }
  if (num >= 1000) {
    const k = num % 1024 === 0 ? num / 1024 : Math.round(num / 1000);
    return `${Math.round(k)}K`;
  }
  return String(Math.round(num));
}

export function formatExperimentPrettyValue(valueType, rawValue) {
  const text = String(rawValue ?? '');
  if (
    valueType === 'json' ||
    (text.startsWith('{') && text.endsWith('}')) ||
    (text.startsWith('[') && text.endsWith(']'))
  ) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }
  return text;
}

export function summarizeExperimentCompactValue(valueType, rawValue) {
  const text = String(rawValue ?? '').trim();
  if (!text) {
    return { preview: '""', isStructured: false, needsDrawer: false };
  }
  if (valueType === 'bool') {
    return {
      preview: text === 'true' ? 'true' : 'false',
      isStructured: false,
      needsDrawer: false,
    };
  }
  if (valueType === 'int' || valueType === 'double') {
    return { preview: text, isStructured: false, needsDrawer: false };
  }
  if (
    valueType === 'json' ||
    (text.startsWith('{') && text.endsWith('}')) ||
    (text.startsWith('[') && text.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const sample = parsed
          .slice(0, 3)
          .map((it) => (typeof it === 'object' && it ? '{…}' : JSON.stringify(it)))
          .join(', ');
        return {
          preview: `[${sample}${parsed.length > 3 ? ', …' : ''}] (${parsed.length})`,
          isStructured: true,
          needsDrawer: text.length > 48 || parsed.length > 2,
        };
      }
      if (parsed && typeof parsed === 'object') {
        const entries = Object.entries(parsed);
        const parts = entries.slice(0, 2).map(([k, v]) => {
          const vStr =
            v && typeof v === 'object'
              ? Array.isArray(v)
                ? `[${v.length}]`
                : '{…}'
              : JSON.stringify(v);
          return `${k}: ${String(vStr).slice(0, 28)}`;
        });
        return {
          preview: `{ ${parts.join(', ')}${entries.length > 2 ? `, +${entries.length - 2}` : ''} }`,
          isStructured: true,
          needsDrawer: true,
        };
      }
    } catch {
      // fall through
    }
  }
  const singleLine = text.replace(/\s+/g, ' ');
  return {
    preview: singleLine.length > 72 ? `${singleLine.slice(0, 72)}…` : singleLine,
    isStructured: false,
    needsDrawer: text.length > 72 || text.includes('\n'),
  };
}

export function parseEmbeddedFlagDescriptor(flagKey, rawDescriptor) {
  const raw = String(rawDescriptor ?? '').trim();
  if (!raw) {
    return {
      key: flagKey,
      kind: 'text',
      badgeText: 'HASH',
      displayValue: '—',
      hash: '',
      isBoolTrue: false,
    };
  }
  if (raw.startsWith('bool:')) {
    const isTrue = raw.slice(5) === 'true';
    return {
      key: flagKey,
      kind: 'bool',
      badgeText: 'BOOL',
      displayValue: isTrue ? 'true' : 'false',
      hash: '',
      isBoolTrue: isTrue,
    };
  }
  if (raw.startsWith('num:')) {
    return {
      key: flagKey,
      kind: 'num',
      badgeText: 'NUM',
      displayValue: raw.slice(4),
      hash: '',
      isBoolTrue: false,
    };
  }
  if (raw === 'null') {
    return {
      key: flagKey,
      kind: 'text',
      badgeText: 'NULL',
      displayValue: 'null',
      hash: '',
      isBoolTrue: false,
    };
  }
  const arrMatch = /^arr\[(\d+)\]#([0-9a-f]{6,16})$/i.exec(raw);
  if (arrMatch) {
    return {
      key: flagKey,
      kind: 'json',
      badgeText: `ARRAY(${arrMatch[1]})`,
      displayValue: `#${arrMatch[2].slice(0, 8)}`,
      hash: arrMatch[2],
      isBoolTrue: false,
    };
  }
  const objMatch = /^obj\{(\d+)\}#([0-9a-f]{6,16})(?::(.*))?$/i.exec(raw);
  if (objMatch) {
    return {
      key: flagKey,
      kind: 'json',
      badgeText: `OBJECT(${objMatch[1]})`,
      displayValue: objMatch[3] ? `{ ${objMatch[3]} }` : `#${objMatch[2].slice(0, 8)}`,
      hash: objMatch[2],
      isBoolTrue: false,
    };
  }
  const longStrMatch = /^str\((\d+)\)#([0-9a-f]{6,16}):(.*)$/i.exec(raw);
  if (longStrMatch) {
    const preview = longStrMatch[3].trim();
    const looksJson = preview.startsWith('{') || preview.startsWith('[');
    return {
      key: flagKey,
      kind: looksJson ? 'json' : 'text',
      badgeText: looksJson ? `JSON(${longStrMatch[1]}B)` : `STR(${longStrMatch[1]}B)`,
      displayValue: preview ? `${preview}…` : `#${longStrMatch[2].slice(0, 8)}`,
      hash: longStrMatch[2],
      isBoolTrue: false,
    };
  }
  if (raw.startsWith('str:')) {
    const val = raw.slice(4);
    const trimmed = val.trim();
    const looksJson =
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'));
    return {
      key: flagKey,
      kind: looksJson ? 'json' : 'text',
      badgeText: looksJson ? 'JSON' : 'STR',
      displayValue: val || '""',
      hash: '',
      isBoolTrue: false,
    };
  }
  return {
    key: flagKey,
    kind: 'text',
    badgeText: 'DIGEST',
    displayValue: `#${raw.slice(0, 12)}`,
    hash: raw,
    isBoolTrue: false,
  };
}

export function computeBundleVisualLayers(snapshot) {
  const bundles = snapshot?.bundles || {};
  const defs = [
    { key: 'ls:main.js', shortLabel: 'Desktop main.js', tone: 'primary' },
    { key: 'ide:jetskiAgent/main.js', shortLabel: 'IDE main.js', tone: 'info' },
    { key: 'ls:page_agent_bundle.js', shortLabel: 'Agent Bundle', tone: 'violet' },
    { key: 'ls:page_facade_bundle.js', shortLabel: 'Facade Bundle', tone: 'ok' },
    { key: 'ls:index.html', shortLabel: 'Workbench HTML', tone: 'warn' },
  ];

  const items = [];
  let totalBytes = 0;
  for (const def of defs) {
    const entry = bundles[def.key];
    if (!entry) continue;
    const rawBytes = Number(entry.uncompSize || entry.size || 0);
    const compBytes = Number(entry.compSize || 0);
    const checksum = String(entry.crc32 || entry.sha256 || '').slice(0, 8);
    const checksumKind = entry.crc32 ? 'CRC32' : 'SHA256';
    if (rawBytes <= 0) continue;
    totalBytes += rawBytes;
    items.push({
      key: def.key,
      shortLabel: def.shortLabel,
      tone: def.tone,
      rawBytes,
      compBytes,
      checksum,
      checksumKind,
      compressionRatioPct:
        compBytes > 0 && rawBytes > compBytes
          ? Math.round((1 - compBytes / rawBytes) * 100)
          : 0,
      pct: 0,
    });
  }

  for (const it of items) {
    it.pct = totalBytes > 0 ? Math.max(2.5, (it.rawBytes / totalBytes) * 100) : 0;
  }
  const pctSum = items.reduce((acc, it) => acc + it.pct, 0);
  if (pctSum > 0) {
    for (const it of items) {
      it.pct = Number(((it.pct / pctSum) * 100).toFixed(2));
    }
  }

  const lsBinBytes = Number(bundles['desktop:language_server']?.size || 0);
  const primaryChecksum =
    items[0]?.checksum || String(bundles['ls:main.js']?.crc32 || '').slice(0, 8) || '';

  return {
    items,
    totalBytes,
    lsBinBytes,
    primaryChecksum,
  };
}

export function computeModelLineupDistribution(snapshot, explorer) {
  const models = Array.isArray(explorer?.models) ? explorer.models : [];
  const total = models.length || Number(snapshot?.modelStats?.total || 0);
  const placeholders = models.length
    ? models.filter((m) => m.isPlaceholder || /^MODEL_PLACEHOLDER_/i.test(m.modelEnum || m.modelKey)).length
    : Number(snapshot?.modelStats?.placeholders || 0);
  const badged = models.length
    ? models.filter((m) => !m.isPlaceholder && Boolean(m.tagTitle)).length
    : Array.isArray(snapshot?.modelStats?.badgedModels)
      ? snapshot.modelStats.badgedModels.length
      : 0;
  const formal = Math.max(0, total - placeholders);
  const standardFormal = Math.max(0, formal - badged);

  const toPct = (n) => (total > 0 ? Number(((n / total) * 100).toFixed(2)) : 0);

  return {
    total,
    formal,
    standardFormal,
    badged,
    placeholders,
    standardPct: toPct(standardFormal),
    badgedPct: toPct(badged),
    placeholderPct: toPct(placeholders),
  };
}

export function getRadarCategoryLabel(category) {
  if (category === 'model') return t('settings.dev.catModel');
  if (category === 'experiment') return t('settings.dev.catExperiment');
  if (category === 'ignore') return t('settings.dev.catIgnore');
  if (category === 'bundle') return t('settings.dev.catBundle');
  if (category === 'flag') return t('settings.dev.catFlag');
  if (category === 'mendel') return t('settings.dev.catMendel');
  if (category === 'updater') return t('settings.dev.catUpdater');
  if (category === 'builtin') return t('settings.dev.catBuiltin');
  if (category === 'marketplace') return t('settings.dev.catMarketplace');
  if (category === 'ui') return t('settings.dev.catUi');
  return String(category || '');
}

export function getRadarChangeTypeLabel(changeType) {
  if (changeType === 'added') return t('settings.dev.changeAdded');
  if (changeType === 'removed') return t('settings.dev.changeRemoved');
  return t('settings.dev.changeChanged');
}

export function summarizeBundleTileText(snapshot) {
  const bundles = snapshot?.bundles || {};
  const lsMain = bundles['ls:main.js'];
  const ideMain = bundles['ide:jetskiAgent/main.js'];
  const parts = [];
  if (lsMain) {
    const mb = (Number(lsMain.uncompSize || 0) / (1024 * 1024)).toFixed(2);
    parts.push(`Desktop ${lsMain.crc32 || ''} (${mb} MB)`);
  }
  if (ideMain) {
    const mb = (Number(ideMain.size || 0) / (1024 * 1024)).toFixed(2);
    parts.push(`IDE ${String(ideMain.sha256 || '').slice(0, 8)} (${mb} MB)`);
  }
  return parts.length > 0 ? parts.join(' · ') : t('settings.dev.bundleMissing');
}

export function buildDeveloperRadarJsonReport(radarData) {
  const payload = {
    schema: 'antigravity-usage-monitor.developer-radar-report',
    exportedAt: new Date().toISOString(),
    baselineCapturedAt: radarData?.baselineCapturedAtMs
      ? new Date(radarData.baselineCapturedAtMs).toISOString()
      : null,
    lastCheckedAt: radarData?.lastCheckedAtMs
      ? new Date(radarData.lastCheckedAtMs).toISOString()
      : null,
    snapshot: radarData?.snapshot || null,
    reports: Array.isArray(radarData?.reports) ? radarData.reports : [],
    explorer: {
      overrideCount: Number(radarData?.explorer?.overrideCount || 0),
      totals: radarData?.explorer?.totals || null,
      savedOverrides: radarData?.explorer?.savedOverrides || {},
      models: Array.isArray(radarData?.explorer?.models) ? radarData.explorer.models : [],
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function buildDeveloperRadarMarkdownReport(radarData) {
  const lines = [];
  lines.push(`# ${t('settings.dev.reportDocTitle')}`);
  lines.push('');
  lines.push(`- Exported: \`${formatRadarTimestamp(Date.now())}\``);
  lines.push(`- ${t('settings.dev.lastChecked', { time: formatRadarTimestamp(radarData?.lastCheckedAtMs) })}`);
  lines.push(`- ${t('settings.dev.baselineAt', { time: formatRadarTimestamp(radarData?.baselineCapturedAtMs) })}`);
  lines.push('');

  const snap = radarData?.snapshot;
  if (snap) {
    lines.push(`## ${t('settings.dev.statBundle')}`);
    lines.push(`- Bundle: \`${summarizeBundleTileText(snap)}\``);
    const flagKeys = Array.isArray(snap.embeddedFlagKeys) ? snap.embeddedFlagKeys : [];
    const hiddenKeys = Array.isArray(snap.hiddenMendelKeys) ? snap.hiddenMendelKeys : [];
    lines.push(
      `- ${t('settings.dev.flagsCount', { count: flagKeys.length })}${flagKeys.length > 0 ? `: ${flagKeys.map((k) => `\`${k}\``).join(', ')}` : ''}`
    );
    if (hiddenKeys.length > 0) {
      lines.push(
        `- ${t('settings.dev.hiddenFlagsTitle')} (${hiddenKeys.length}): ${hiddenKeys.map((k) => `\`${k}\``).join(', ')}`
      );
    }
    if (snap.silentDrops?.pendingUpdate?.fileName) {
      lines.push(
        `- ${t('settings.dev.rowPendingUpdate')}: \`${snap.silentDrops.pendingUpdate.fileName}\` (${formatBundleBytes(snap.silentDrops.pendingUpdate.size)})`
      );
    }
    if (snap.silentDrops?.builtin) {
      lines.push(
        `- ${t('settings.dev.rowBuiltinDrops')}: ${t('settings.dev.builtinSummaryShort', {
          items: snap.silentDrops.builtin.itemCount || 0,
          files: snap.silentDrops.builtin.fileCount || 0,
        })}`
      );
    }
    if (snap.silentDrops?.marketplace) {
      lines.push(
        `- ${t('settings.dev.rowMarketplaceCache')}: ${t('settings.dev.marketplaceSummaryShort', {
          official: snap.silentDrops.marketplace.officialCount || 0,
          partners: snap.silentDrops.marketplace.partnersCount || 0,
        })}`
      );
    }
    lines.push(
      `- ${t('settings.dev.modelsMeta', { total: snap?.modelStats?.total || 0, placeholders: snap?.modelStats?.placeholders || 0 })}`
    );
    lines.push('');
  }

  const explorer = radarData?.explorer;
  if (explorer) {
    lines.push(`## ${t('settings.dev.expTitle')}`);
    lines.push(
      `- ${t('settings.dev.experimentsMeta', {
        total: explorer?.totals?.experimentCount || 0,
        ignored: explorer?.totals?.ignoredCount || 0,
        overrides: explorer?.overrideCount || 0,
      })}`
    );
    const saved = explorer.savedOverrides || {};
    const savedTargets = Object.keys(saved);
    if (savedTargets.length > 0) {
      lines.push('');
      lines.push('```json');
      lines.push(JSON.stringify(saved, null, 2));
      lines.push('```');
    }
    lines.push('');
  }

  const reports = Array.isArray(radarData?.reports) ? radarData.reports : [];
  lines.push(`## ${t('settings.dev.radarTitle')} (${reports.length})`);
  if (reports.length === 0) {
    lines.push('');
    lines.push(t('settings.dev.emptyReports'));
  } else {
    for (const rep of reports) {
      const trig =
        rep.trigger === 'auto' ? t('settings.dev.triggerAuto') : t('settings.dev.triggerManual');
      lines.push('');
      lines.push(`### ${formatRadarTimestamp(rep.detectedAtMs)} (${trig} · ${rep.totalCount})`);
      for (const ch of Array.isArray(rep.changes) ? rep.changes : []) {
        const cat = getRadarCategoryLabel(ch.category);
        const kind = getRadarChangeTypeLabel(ch.changeType);
        const head = `[${cat} · ${kind}] **${ch.label || ch.target}** (\`${ch.key}\`)`;
        if (ch.changeType === 'added') {
          lines.push(`- ${head}: \`${ch.after}\``);
        } else if (ch.changeType === 'removed') {
          lines.push(`- ${head}: ~~\`${ch.before}\`~~`);
        } else {
          lines.push(`- ${head}: \`${ch.before}\` -> \`${ch.after}\``);
        }
      }
      if (Number(rep.truncatedCount || 0) > 0) {
        lines.push(`- _${t('settings.dev.truncatedHint', { count: rep.truncatedCount })}_`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}
