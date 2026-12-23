/**
 * @fileoverview Table prompt and diagnostic tips with reusable cell hover handlers.
 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { buildStepAnomalyDiagnostic, buildStepCompactionDiagnostic, buildStepRevertedDiagnostic, buildStepSafetyReviewDiagnostic, buildStepSafetyReviewInlineRow } from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';

export function createStepTableInteractions({ getBoundsEl }) {
  const turnTipEl = h('div', {
    className: 'turn-prompt-tip',
    role: 'tooltip',
    hidden: true,
  });
  let activeTurnTipAnchor = null;
  let activeTurnTipKey = '';
  const hideTurnTip = () => {
    activeTurnTipAnchor = null;
    activeTurnTipKey = '';
    patchAttr(turnTipEl, 'hidden', true);
  };

  const anomalyTipTitleEl = h('div', { className: 'step-anomaly-tip-title' });
  const anomalyTipSubEl = h('div', { className: 'step-anomaly-tip-sub text-mono', hidden: true });
  const anomalyTipHeadEl = h('div', { className: 'step-anomaly-tip-head' }, [
    anomalyTipTitleEl,
    anomalyTipSubEl,
  ]);
  const anomalyTipListEl = h('div', { className: 'step-anomaly-tip-list' });
  const anomalyTipHintEl = h('div', { className: 'step-anomaly-tip-hint', hidden: true });
  const anomalyTipEl = h(
    'div',
    {
      className: 'step-anomaly-tip',
      role: 'tooltip',
      hidden: true,
    },
    [anomalyTipHeadEl, anomalyTipListEl, anomalyTipHintEl]
  );
  const hideAnomalyTip = () => patchAttr(anomalyTipEl, 'hidden', true);

  let boundsContainerGetter = getBoundsEl;

  function setBoundsElGetter(fn) {
    if (typeof fn === 'function') {
      boundsContainerGetter = fn;
    }
  }

  function positionFloatingTip(tipEl, anchorEl) {
    const boundsEl = boundsContainerGetter?.();
    if (
      !boundsEl ||
      typeof boundsEl.getBoundingClientRect !== 'function' ||
      typeof anchorEl?.getBoundingClientRect !== 'function'
    ) {
      return;
    }
    const panelRect = boundsEl.getBoundingClientRect();
    const anchorRect = anchorEl.getBoundingClientRect();
    if (!(panelRect.width > 0 && panelRect.height > 0)) return;
    const tipH = tipEl.offsetHeight || 56;
    const tipW = tipEl.offsetWidth || 220;
    const spaceBelow = panelRect.bottom - anchorRect.bottom;
    const spaceAbove = anchorRect.top - panelRect.top;
    const placeAbove = spaceBelow < tipH + 10 && spaceAbove > spaceBelow;
    const rawTopPx = placeAbove
      ? Math.round(anchorRect.top - panelRect.top - tipH - 5)
      : Math.round(anchorRect.bottom - panelRect.top + 5);
    const maxTop = Math.max(4, Math.round(panelRect.height - tipH - 6));
    const topPx = Math.min(maxTop, Math.max(4, rawTopPx));
    const offsetParentEl = tipEl.offsetParent || boundsEl;
    const offsetRect =
      offsetParentEl && typeof offsetParentEl.getBoundingClientRect === 'function'
        ? offsetParentEl.getBoundingClientRect()
        : panelRect;
    const maxLeft = Math.max(6, Math.round(panelRect.width - tipW - 8));
    const leftPx = Math.min(
      maxLeft,
      Math.max(6, Math.round(anchorRect.left - panelRect.left))
    );
    tipEl.style.top = `${Math.round(panelRect.top + topPx - offsetRect.top)}px`;
    tipEl.style.left = `${Math.round(panelRect.left + leftPx - offsetRect.left)}px`;
  }

  function renderBranchCardTip(card) {
    while (turnTipEl.firstChild) {
      turnTipEl.removeChild(turnTipEl.firstChild);
    }
    const laneCls = `rail-lane-${Number(card.colorSlot || 0)}`;
    const headLeftParts = [
      h('span', { className: `rail-tip-dot ${laneCls}`, 'aria-hidden': 'true' }),
      h('span', { className: 'rail-tip-name', text: card.agentLabel || '' }),
    ];
    if (card.inlineOrigin) {
      headLeftParts.push(h('span', { className: 'rail-tip-origin', text: card.inlineOrigin }));
    }
    const headRightParts = [];
    if (card.metaTag) {
      headRightParts.push(h('span', { className: 'rail-tip-meta text-mono', text: card.metaTag }));
    }
    if (card.stepLabel) {
      headRightParts.push(h('span', { className: 'rail-tip-step text-mono', text: card.stepLabel }));
    }
    turnTipEl.appendChild(
      h('div', { className: 'rail-tip-head' }, [
        h('span', { className: 'rail-tip-agent' }, headLeftParts),
        ...(headRightParts.length > 0
          ? [h('span', { className: 'rail-tip-head-right' }, headRightParts)]
          : []),
      ])
    );

    if (card.relationText) {
      turnTipEl.appendChild(h('div', { className: 'rail-tip-rel', text: card.relationText }));
    }

    if (card.contentText) {
      turnTipEl.appendChild(h('div', { className: 'rail-tip-content', text: card.contentText }));
    }

    if (card.secondaryText) {
      turnTipEl.appendChild(h('div', { className: 'rail-tip-context-text', text: card.secondaryText }));
    }

    if (Array.isArray(card.activeLanes) && card.activeLanes.length >= 2) {
      turnTipEl.appendChild(
        h(
          'div',
          { className: 'rail-tip-lanes' },
          card.activeLanes.map((item) =>
            h('span', { className: `rail-tip-lane-item${item.isSelf ? ' is-self' : ''}` }, [
              h('span', {
                className: `rail-tip-dot rail-lane-${Number(item.colorSlot || 0)}`,
                'aria-hidden': 'true',
              }),
              h('span', { text: item.badge || item.label || '' }),
            ])
          )
        )
      );
    }
  }

  function showTurnTip(anchorCell, tipInput) {
    if (!anchorCell || !tipInput) {
      hideTurnTip();
      return;
    }
    const resolved = typeof tipInput === 'function' ? tipInput() : tipInput;
    if (!resolved) {
      hideTurnTip();
      return;
    }
    if (typeof resolved === 'object' && resolved.isBranchCard) {
      const nextKey = String(resolved.key || '');
      if (
        activeTurnTipAnchor === anchorCell &&
        activeTurnTipKey === nextKey &&
        !turnTipEl.hasAttribute('hidden')
      ) {
        return;
      }
      hideAnomalyTip();
      patchClasses(turnTipEl, { 'is-branch-card': true });
      renderBranchCardTip(resolved);
      patchAttr(turnTipEl, 'hidden', false);
      activeTurnTipAnchor = anchorCell;
      activeTurnTipKey = nextKey;
      positionFloatingTip(turnTipEl, anchorCell);
      return;
    }

    const text = String(resolved || '').trim();
    if (!text) {
      hideTurnTip();
      return;
    }
    const textKey = `text:${text}`;
    if (
      activeTurnTipAnchor === anchorCell &&
      activeTurnTipKey === textKey &&
      !turnTipEl.hasAttribute('hidden')
    ) {
      return;
    }
    hideAnomalyTip();
    if (turnTipEl.classList?.contains?.('is-branch-card')) {
      while (turnTipEl.firstChild) {
        turnTipEl.removeChild(turnTipEl.firstChild);
      }
      patchClasses(turnTipEl, { 'is-branch-card': false });
    }
    patchText(turnTipEl, text);
    patchAttr(turnTipEl, 'hidden', false);
    activeTurnTipAnchor = anchorCell;
    activeTurnTipKey = textKey;
    positionFloatingTip(turnTipEl, anchorCell);
  }

  function showAnomalyTip(anchorEl, diag) {
    if (!anchorEl || !diag || !diag.title) {
      hideAnomalyTip();
      return;
    }
    hideTurnTip();
    const rows = Array.isArray(diag.rows) ? diag.rows : [];
    patchClasses(anomalyTipEl, {
      'is-danger': diag.severity === 'danger',
      'is-compaction': diag.severity === 'compaction',
      'is-timing': diag.severity === 'timing',
      'is-reverted': diag.severity === 'reverted',
      'is-cache-miss': diag.severity === 'cache-miss',
      'is-rich': Boolean(diag.rich || rows.some((r) => r?.expanded)),
    });
    patchText(anomalyTipTitleEl, diag.title);
    patchAttr(anomalyTipSubEl, 'hidden', !diag.sub);
    if (diag.sub) patchText(anomalyTipSubEl, diag.sub);

    while (anomalyTipListEl.firstChild) {
      anomalyTipListEl.removeChild(anomalyTipListEl.firstChild);
    }
    for (const row of rows) {
      const hasKvValue = row.value !== undefined && row.value !== null && row.value !== '';
      const lineEl = hasKvValue
        ? h(
            'div',
            { className: `step-anomaly-tip-row is-kv${row.danger ? ' is-danger' : ''}` },
            [
              h('span', { className: 'step-anomaly-tip-k', text: row.text }),
              h('span', {
                className: `step-anomaly-tip-v text-mono${row.toneClass ? ` ${row.toneClass}` : ''}`,
                text: row.value,
              }),
            ]
          )
        : h('div', {
            className: `step-anomaly-tip-row${row.danger ? ' is-danger' : ''}`,
            text: row.text,
          });
      const itemChildren = [lineEl];
      if (row.detail) {
        const detailCls = [
          'step-anomaly-tip-detail',
          row.mono === false ? '' : 'text-mono',
          row.expanded ? 'is-expanded' : '',
        ]
          .filter(Boolean)
          .join(' ');
        itemChildren.push(
          h('div', {
            className: detailCls,
            text: row.detail,
          })
        );
      }
      anomalyTipListEl.appendChild(h('div', { className: 'step-anomaly-tip-item' }, itemChildren));
    }
    patchAttr(anomalyTipListEl, 'hidden', rows.length === 0);

    patchAttr(anomalyTipHintEl, 'hidden', !diag.hint);
    if (diag.hint) patchText(anomalyTipHintEl, diag.hint);

    patchAttr(anomalyTipEl, 'hidden', false);
    positionFloatingTip(anomalyTipEl, anchorEl);
  }

  const hoverRows = new WeakMap();
  const timingHoverRows = new WeakMap();

  function isEventOverTurnRail(cell, entry, event) {
    if (!cell || !entry) return false;
    const target = event?.target;
    if (entry.railEl && target && (target === entry.railEl || entry.railEl.contains?.(target))) {
      return true;
    }
    if (target && target !== cell) {
      return false;
    }
    const rect = cell.getBoundingClientRect?.();
    const hitW = Number(entry.railHitWidth) > 0 ? Number(entry.railHitWidth) : 16;
    if (rect && Number.isFinite(rect.left) && typeof event?.clientX === 'number') {
      const relX = event.clientX - rect.left;
      return relX >= 0 && relX <= hitW;
    }
    return false;
  }

  function buildStepRowDiagnostic(
    st,
    displaySettings,
    hasStepAnomaly,
    isCompactionRow,
    isRevertedRow,
    hasSafetyReview
  ) {
    const appendSafetyRow = (diag) => {
      if (!diag || !hasSafetyReview) return diag;
      const safetyRow = buildStepSafetyReviewInlineRow(st);
      if (!safetyRow) return diag;
      return {
        ...diag,
        rows: [...(Array.isArray(diag.rows) ? diag.rows : []), safetyRow],
      };
    };

    if (hasStepAnomaly) {
      const diag = buildStepAnomalyDiagnostic(st);
      if (diag) {
        const extraHints = [];
        if (diag.hint) extraHints.push(diag.hint);
        if (isCompactionRow) extraHints.push(t('steps.compactionAnomalyHint'));
        if (isRevertedRow) extraHints.push(t('steps.revertedAlsoHint'));
        const merged =
          extraHints.length > 0
            ? {
                ...diag,
                hint: extraHints.join(' · '),
              }
            : diag;
        return appendSafetyRow(merged);
      }
      return diag;
    }
    if (isCompactionRow) {
      const diag = buildStepCompactionDiagnostic(st, displaySettings);
      if (diag && isRevertedRow) {
        return appendSafetyRow({
          ...diag,
          hint: diag.hint
            ? `${diag.hint} · ${t('steps.revertedAlsoHint')}`
            : t('steps.revertedAlsoHint'),
        });
      }
      return appendSafetyRow(diag);
    }
    if (isRevertedRow) {
      return appendSafetyRow(buildStepRevertedDiagnostic(st, displaySettings));
    }
    if (hasSafetyReview) {
      return buildStepSafetyReviewDiagnostic(st);
    }
    return null;
  }

  function moveAlongTurnRail(event) {
    const entry = hoverRows.get(this);
    if (!entry) return;
    const { tipGetter, prompt, rowDiagGetter, timingDiagGetter } = entry;
    if (isEventOverTurnRail(this, entry, event)) {
      showTurnTip(this, tipGetter || prompt);
    } else {
      hideTurnTip();
      const diag = timingDiagGetter?.() || rowDiagGetter?.();
      if (diag) {
        showAnomalyTip(this, diag);
      } else {
        hideAnomalyTip();
      }
    }
  }

  function leaveStepCell(event) {
    const entry = hoverRows.get(this);
    hideTurnTip();
    if (entry?.rowDiagGetter && entry.tr && event?.relatedTarget && entry.tr.contains?.(event.relatedTarget)) {
      showAnomalyTip(entry.rowAnchorEl || this, entry.rowDiagGetter());
    } else if (entry?.timingDiagGetter) {
      hideAnomalyTip();
    }
  }

  function clearCellHover(cell) {
    if (!cell || !hoverRows.delete(cell)) return;
    cell.onmouseenter = null;
    cell.onmousemove = null;
    cell.onmouseleave = null;
  }

  function enterTimingCell() {
    const entry = timingHoverRows.get(this);
    if (!entry) return;
    const diag = entry.timingDiagGetter?.();
    if (diag) {
      showAnomalyTip(this, diag);
    }
  }

  function leaveTimingCell(event) {
    const entry = timingHoverRows.get(this);
    if (
      entry?.rowDiagGetter &&
      entry.tr &&
      event?.relatedTarget &&
      entry.tr.contains?.(event.relatedTarget)
    ) {
      showAnomalyTip(entry.rowAnchorEl || entry.tr, entry.rowDiagGetter());
      return;
    }
    hideAnomalyTip();
  }

  function clearTimingCellHover(cell) {
    if (!cell || !timingHoverRows.delete(cell)) return;
    cell.onmouseenter = null;
    cell.onmouseleave = null;
  }

  function clearRowTimingHovers(refs) {
    if (!refs?.timingHoverTds) return;
    for (const td of refs.timingHoverTds) {
      clearTimingCellHover(td);
    }
    refs.timingHoverTds.clear();
  }


  function bindTurnHover(cell, entry) {
    hoverRows.set(cell, entry);
    cell.onmouseenter = moveAlongTurnRail;
    cell.onmousemove = moveAlongTurnRail;
    cell.onmouseleave = leaveStepCell;
  }
  function bindTimingHover(cell, entry) {
    timingHoverRows.set(cell, entry);
    cell.onmouseenter = enterTimingCell;
    cell.onmouseleave = leaveTimingCell;
  }
  function destroy() { hideTurnTip(); hideAnomalyTip(); }

  return { turnTipEl, anomalyTipEl, hideTurnTip, hideAnomalyTip, showAnomalyTip, setBoundsElGetter, buildStepRowDiagnostic, clearCellHover, clearTimingCellHover, clearRowTimingHovers, bindTurnHover, bindTimingHover, destroy };
}
