/**
 * @fileoverview Top Long-Pill Navigation Bar (顶部唯一长药丸功能分割栏).
 * Splits the application into focused single-viewport views and animates
 * the active glider using GPU-accelerated translate3d.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

export const TopLongPillNav = defineComponent({
  name: 'TopLongPillNav',
  setup({ getProps, emit, onCleanup }) {
    const glider = h('div', { className: 'pill-glider', 'aria-hidden': 'true' });
    const navEl = h(
      'nav',
      {
        className: 'long-pill-nav',
        role: 'tablist',
        'aria-label': t('nav.ariaMain'),
      },
      [glider]
    );

    const tabButtons = new Map();

    function syncBadgeFit() {
      for (const entry of tabButtons.values()) {
        const { btn, labelEl, badgeEl } = entry;
        if (!entry.hasBadge) {
          entry.minBadgeBtnWidth = 0;
          entry.fitSig = '';
          patchClasses(btn, { 'is-badge-compact': false });
          continue;
        }
        const btnW = Number(btn.clientWidth || 0);
        if (!(btnW > 0)) continue;

        const btnH = Math.round(Number(btn.offsetHeight || 0));
        const fitSig = `${entry.labelText}\0${entry.badgeText}\0${btnH}`;
        if (entry.fitSig !== fitSig) {
          entry.fitSig = fitSig;
          entry.minBadgeBtnWidth = 0;
          patchClasses(btn, { 'is-badge-compact': false });
        }

        if (btn.classList?.contains?.('is-badge-compact')) {
          if (entry.minBadgeBtnWidth > 0 && btnW < entry.minBadgeBtnWidth) {
            continue;
          }
          patchClasses(btn, { 'is-badge-compact': false });
        }

        const badgeScrollW = Number(badgeEl.scrollWidth || 0);
        const badgeClientW = Number(badgeEl.clientWidth || 0);
        if (!(badgeScrollW > 0 || badgeClientW > 0)) {
          entry.minBadgeBtnWidth = 0;
          continue;
        }

        const labelScrollW = Number(labelEl.scrollWidth || 0);
        const labelClientW = Number(labelEl.clientWidth || 0);
        const labelDeficit = Math.max(0, labelScrollW - labelClientW);
        const badgeDeficit = Math.max(0, badgeScrollW - badgeClientW);
        const btnDeficit = Math.max(0, Number(btn.scrollWidth || 0) - btnW);
        const deficit = Math.max(labelDeficit + badgeDeficit, btnDeficit);

        if (deficit > 0.5) {
          entry.minBadgeBtnWidth = btnW + deficit + 2;
          patchClasses(btn, { 'is-badge-compact': true });
        } else {
          entry.minBadgeBtnWidth = 0;
        }
      }
    }

    function selectValue(nextVal) {
      const current = getProps().modelValue;
      if (nextVal !== current) {
        emit('update:modelValue', nextVal);
      }
    }

    function syncTabs() {
      const { items = [], modelValue } = getProps();
      patchAttr(navEl, 'aria-label', t('nav.ariaMain'));
      patchStyleVar(navEl, '--pill-count', Math.max(1, items.length));

      const validValues = new Set(items.map((it) => it.value));
      for (const [val, entry] of tabButtons.entries()) {
        if (!validValues.has(val)) {
          if (entry.btn?.parentNode === navEl) {
            navEl.removeChild(entry.btn);
          }
          tabButtons.delete(val);
        }
      }

      let activeIdx = 0;
      items.forEach((item, index) => {
        if (item.value === modelValue) {
          activeIdx = index;
        }
        let entry = tabButtons.get(item.value);
        if (!entry) {
          const iconEl = item.icon ? createSvgIcon(item.icon, { size: 14 }) : null;
          const labelEl = h('span', { className: 'pill-tab-label', text: item.label });
          const badgeEl = h('span', { className: 'pill-tab-badge', hidden: true });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'pill-tab',
              dataset: { pillValue: item.value },
              onClick: () => selectValue(item.value),
              onKeydown: (e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const curItems = getProps().items || [];
                  if (!curItems.length) return;
                  const curIndex = Math.max(
                    0,
                    curItems.findIndex((it) => it.value === item.value)
                  );
                  const delta = e.key === 'ArrowRight' ? 1 : -1;
                  const nextIndex = (curIndex + delta + curItems.length) % curItems.length;
                  const target = curItems[nextIndex];
                  if (target) {
                    selectValue(target.value);
                    tabButtons.get(target.value)?.btn?.focus();
                  }
                }
              },
            },
            [iconEl, labelEl, badgeEl]
          );
          entry = {
            btn,
            labelEl,
            badgeEl,
            hasBadge: false,
            labelText: '',
            badgeText: '',
            fitSig: '',
            minBadgeBtnWidth: 0,
          };
          tabButtons.set(item.value, entry);
          navEl.appendChild(btn);
        }

        patchText(entry.labelEl, item.label);
        const hasBadge = item.badge !== undefined && item.badge !== null && item.badge !== '';
        const badgeText = hasBadge ? `(${item.badge})` : '';
        entry.hasBadge = hasBadge;
        entry.labelText = String(item.label ?? '');
        entry.badgeText = badgeText;
        if (hasBadge) {
          patchAttr(entry.badgeEl, 'hidden', false);
          patchText(entry.badgeEl, badgeText);
        } else {
          patchAttr(entry.badgeEl, 'hidden', true);
        }
        patchAttr(entry.btn, 'title', hasBadge ? `${item.label} (${item.badge})` : item.label);

        const isActive = item.value === modelValue;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
        patchAttr(entry.btn, 'tabindex', isActive ? '0' : '-1');
      });

      items.forEach((item, index) => {
        const target = tabButtons.get(item.value).btn;
        const current = navEl.children[index + 1] || null;
        if (current !== target) navEl.insertBefore(target, current);
      });
      patchStyleVar(navEl, '--active-index', activeIdx);
      syncBadgeFit();
    }

    let resizeObs = null;
    if (typeof ResizeObserver === 'function') {
      resizeObs = new ResizeObserver(() => {
        syncBadgeFit();
      });
      resizeObs.observe(navEl);
    }

    onCleanup(() => {
      if (resizeObs) {
        resizeObs.disconnect();
        resizeObs = null;
      }
    });

    syncTabs();

    return {
      el: navEl,
      refs: { glider, tabButtons, syncBadgeFit },
      onPropsChange: syncTabs,
    };
  },
});
