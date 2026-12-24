/** @fileoverview 显示列表的单代差量。连续未改行引用旧数组区间，其余行发送完整 JSON。 */

import { randomUUID } from 'node:crypto';

const DISPLAY_PATCH_MAX_ROWS = 8192;
const DISPLAY_PATCH_MAX_OPS = 128;
const DISPLAY_PATCH_MAX_EDITS = 64;
const DISPLAY_PATCH_MAX_BYTES = 96 * 1024;

// 以序列化后的行作精确比较，不持有轨迹或上一代列表。相同转换可供多个窗口读取。
export function buildDisplayListPatch(previous, next, kind) {
  const before = previous.rowsRef?.deref() ?? JSON.parse(previous.json);
  const after = next.rowsRef?.deref() ?? JSON.parse(next.json);
  const base = kind === 'trend' ? before.trendSeries : before;
  const rows = kind === 'trend' ? after.trendSeries : after;
  if (!Array.isArray(base) || !Array.isArray(rows) || !base.length || !rows.length ||
      Math.max(base.length, rows.length) > DISPLAY_PATCH_MAX_ROWS ||
      Math.abs(rows.length - base.length) > DISPLAY_PATCH_MAX_EDITS) return null;
  const keyOf = kind === 'trend' ? row => Number.isFinite(row?.startMs) ? row.startMs : null
    : kind === 'agents' ? row => row?.agentId : row => row?.cascadeId;
  const positions = new Map();
  for (let i = 0; i < base.length; i++) {
    const key = keyOf(base[i]);
    if ((kind === 'trend' ? key == null : typeof key !== 'string' || !key) || positions.has(key)) return null;
    positions.set(key, i);
  }
  const ops = [];
  const seen = new Set();
  let reused = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const key = keyOf(row);
    if ((kind === 'trend' ? key == null : typeof key !== 'string' || !key) || seen.has(key)) return null;
    seen.add(key);
    const idx = positions.get(key);
    if (idx !== undefined && (base[idx] === row || JSON.stringify(base[idx]) === JSON.stringify(row))) {
      const last = ops.at(-1);
      if (Array.isArray(last) && last[0] + last[1] === idx) last[1]++;
      else ops.push([idx, 1]);
      reused++;
    } else {
      ops.push(next.rowsRef ? JSON.parse(JSON.stringify(row)) : row);
    }
    if (ops.length > DISPLAY_PATCH_MAX_OPS || i + 1 - reused > DISPLAY_PATCH_MAX_EDITS) return null;
  }
  if (!reused || base.length - reused > DISPLAY_PATCH_MAX_EDITS) return null;
  const patch = {
    baseRevision: previous.revision, revision: next.revision,
    oldLength: base.length, newLength: rows.length, ops,
  };
  const bytes = Buffer.byteLength(JSON.stringify(patch));
  const fullBytes = kind === 'trend' ? Buffer.byteLength(JSON.stringify(rows)) : next.byteLen;
  return bytes <= DISPLAY_PATCH_MAX_BYTES && bytes + 32 < fullBytes ? patch : null;
}

export function resolveDisplayListEntry(previous, scope, rows, patches) {
  if (previous?.scope !== scope) previous = null;
  if (previous?.rowsRef.deref() === rows) return previous;
  const json = JSON.stringify(rows);
  const rowsRef = new WeakRef(rows);
  if (previous?.json === json) return { ...previous, rowsRef };
  const next = { scope, rowsRef, json, byteLen: Buffer.byteLength(json), revision: randomUUID() };
  if (patches && previous && next.byteLen <= 2 * 1024 * 1024) {
    next.patch = buildDisplayListPatch(previous, next, 'conversations');
    if (next.patch) next.byteLen += Buffer.byteLength(JSON.stringify(next.patch));
  }
  return next;
}

export function requestedDisplayPatch(entry, requestedRevision, patches) {
  return patches && entry?.patch && entry.patch.baseRevision === requestedRevision
    ? entry.patch : null;
}
