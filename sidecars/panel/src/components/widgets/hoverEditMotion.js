/**
 * @fileoverview Lightweight, compositor-only medium-short edit motion primitives
 * (`hoverEditMotion.js`) for the composable hover editor: local enter/edit pulse
 * classes and pure GPU `translate3d` FLIP reflow — never mutating card `height`,
 * `width`, or `overflow`, and never spawning overlapping floating clones.
 *
 * Strictly honors `prefers-reduced-motion: reduce`, performs zero work when geometry is
 * unavailable (e.g. detached/mock DOM), and cleans up every timer and RAF cleanly via `clear()`.
 */

import { patchClasses } from '../../core/domPatch.js';

export function prefersReducedHoverMotion() {
  if (typeof window === 'undefined') return true;
  if (typeof window.requestAnimationFrame !== 'function') return true;
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-reduced-motion: reduce)')?.matches) return true;
  }
  return false;
}

function readValidRect(el) {
  const r = el?.getBoundingClientRect?.();
  if (
    !r ||
    !Number.isFinite(r.left) ||
    !Number.isFinite(r.top) ||
    !Number.isFinite(r.width) ||
    !Number.isFinite(r.height) ||
    r.width < 2 ||
    r.height < 2
  ) {
    return null;
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

export function createHoverEditMotionController() {
  /** @type {Map<HTMLElement, { className: string, timer: any }>} */
  const activePulses = new Map();
  /** @type {Set<{ els: HTMLElement[], flipClass: string, rafId: number, timer: any }>} */
  const activeFlips = new Set();

  function cancelRaf(id) {
    if (id && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(id);
    }
  }

  function pulseClass(el, className, durationMs = 200) {
    if (!el || !className || prefersReducedHoverMotion()) return false;
    const prev = activePulses.get(el);
    if (prev) {
      clearTimeout(prev.timer);
      patchClasses(el, { [prev.className]: false });
      activePulses.delete(el);
    }
    patchClasses(el, { [className]: false });
    void el.offsetWidth;
    patchClasses(el, { [className]: true });
    const timer = setTimeout(() => {
      const cur = activePulses.get(el);
      if (cur && cur.timer === timer) {
        activePulses.delete(el);
        patchClasses(el, { [className]: false });
      }
    }, durationMs + 35);
    activePulses.set(el, { className, timer });
    return true;
  }

  function captureRects(entries) {
    const map = new Map();
    if (!Array.isArray(entries) || prefersReducedHoverMotion()) return map;
    for (let i = 0; i < entries.length; i += 1) {
      const { key, el } = entries[i] || {};
      if (!key || !el) continue;
      const box = readValidRect(el);
      if (box) map.set(key, box);
    }
    return map;
  }

  function finishFlipBatch(batch) {
    if (!activeFlips.has(batch)) return;
    activeFlips.delete(batch);
    cancelRaf(batch.rafId);
    clearTimeout(batch.timer);
    for (let i = 0; i < batch.els.length; i += 1) {
      const el = batch.els[i];
      if (!el) continue;
      patchClasses(el, { [batch.flipClass]: false });
      if (el.style) {
        el.style.transition = '';
        el.style.transform = '';
      }
    }
  }

  function playFlip(
    beforeMap,
    entries,
    {
      afterMap = null,
      durationMs = 190,
      flipClass = 'is-hover-flipping',
      getParentDelta = null,
      lockX = false,
      lockY = false,
      onlyPositiveY = false,
    } = {}
  ) {
    if (!beforeMap || beforeMap.size === 0 || !Array.isArray(entries) || prefersReducedHoverMotion()) {
      return false;
    }
    const animated = [];
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      if (!item || !item.key || !item.el) continue;
      const prev = beforeMap.get(item.key);
      if (!prev) continue;
      const next = afterMap ? afterMap.get(item.key) : readValidRect(item.el);
      if (!next) continue;
      const parentDelta = typeof getParentDelta === 'function' ? getParentDelta(item) : null;
      const dx = lockX ? 0 : prev.left - next.left - Number(parentDelta?.dx || 0);
      const dy = lockY ? 0 : prev.top - next.top - Number(parentDelta?.dy || 0);
      if (onlyPositiveY && dy <= 0.75) continue;
      if (Math.abs(dx) > 0.75 || Math.abs(dy) > 0.75) {
        animated.push({ el: item.el, dx, dy });
      }
    }
    if (animated.length === 0) return false;

    const animatedSet = new Set(animated.map((a) => a.el));
    for (const prevBatch of [...activeFlips]) {
      if (prevBatch.els.some((el) => animatedSet.has(el))) {
        finishFlipBatch(prevBatch);
      }
    }

    for (let i = 0; i < animated.length; i += 1) {
      const { el, dx, dy } = animated[i];
      if (!el.style) continue;
      el.style.transition = 'none';
      el.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`;
      patchClasses(el, { [flipClass]: true });
    }
    void animated[0].el.offsetWidth;

    const batch = {
      els: animated.map((a) => a.el),
      flipClass,
      rafId: 0,
      timer: null,
    };
    batch.rafId = requestAnimationFrame(() => {
      batch.rafId = 0;
      if (!activeFlips.has(batch)) return;
      for (let i = 0; i < animated.length; i += 1) {
        const el = animated[i].el;
        if (!el.style) continue;
        el.style.transition = '';
        el.style.transform = 'translate3d(0px, 0px, 0)';
      }
    });
    batch.timer = setTimeout(() => finishFlipBatch(batch), durationMs + 45);
    activeFlips.add(batch);
    return true;
  }

  function clear() {
    for (const [el, rec] of activePulses.entries()) {
      clearTimeout(rec.timer);
      patchClasses(el, { [rec.className]: false });
    }
    activePulses.clear();
    for (const batch of [...activeFlips]) {
      finishFlipBatch(batch);
    }
  }

  return {
    pulseClass,
    captureRects,
    playFlip,
    clear,
  };
}
