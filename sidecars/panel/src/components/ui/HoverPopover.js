/**
 * @fileoverview Shared Shadow DOM-safe floating hover popover primitive (`HoverPopover.js`).
 * Supports both lightweight pointer-tracking bar tooltips (`interactive: false`)
 * and hover-persistent scrollable detail popovers (`interactive: true`),
 * with smooth enter/retract CSS transitions and deterministic cleanup.
 */

import { h, isEventInside, patchAttr, patchClasses } from '../../core/domPatch.js';
import { positionFloatingPopup } from '../../core/geometry.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

const RETRACT_FALLBACK_MS = 200;

/**
 * 创建归属于某个 `position: relative` 面板容器的自定义悬浮提示浮层控制器。
 *
 * @param {{
 *   getHostEl: () => HTMLElement|null,
 *   className?: string,
 *   onCleanup?: (fn: () => void) => void,
 *   onHide?: () => void,
 * }} options
 */
export function createHoverPopover({
  getHostEl,
  className = '',
  onCleanup = null,
  onHide = null,
} = {}) {
  const baseClass = className ? `ui-hover-popover ${className}` : 'ui-hover-popover';
  const el = h('div', {
    className: baseClass,
    role: 'tooltip',
    hidden: true,
  });
  el.hidden = true;

  let open = false;
  let interactiveMode = false;
  let closeTimer = null;
  let retractTimer = null;
  let openRaf = 0;
  let trackRaf = 0;
  let activeAnchorEl = null;
  let activeOpts = null;
  let disposed = false;

  const canAnimateTransitions = () =>
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.getComputedStyle === 'function' &&
    typeof el.getBoundingClientRect === 'function';

  const cancelFrameTimers = () => {
    if (
      openRaf &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(openRaf);
    }
    openRaf = 0;
    if (
      trackRaf &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(trackRaf);
    }
    trackRaf = 0;
  };

  const cancelClose = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const cancelRetract = () => {
    if (retractTimer) {
      clearTimeout(retractTimer);
      retractTimer = null;
    }
  };

  const finalizeHidden = () => {
    cancelRetract();
    if (open) return;
    el.hidden = true;
    patchAttr(el, 'hidden', true);
    patchClasses(el, { 'is-above': false });
  };

  function hide({ immediate = false } = {}) {
    cancelClose();
    cancelFrameTimers();
    const wasHidden = el.hasAttribute?.('hidden');
    if (!open && wasHidden) return;
    const shouldNotify = open;
    open = false;
    interactiveMode = false;
    activeAnchorEl = null;
    activeOpts = null;
    patchClasses(el, {
      'is-open': false,
      'is-interactive': false,
      'is-tracking': false,
    });
    if (shouldNotify) {
      onHide?.();
    }
    if (immediate || !canAnimateTransitions() || wasHidden) {
      finalizeHidden();
      return;
    }
    cancelRetract();
    retractTimer = setTimeout(finalizeHidden, RETRACT_FALLBACK_MS);
  }

  function scheduleHide(delayMs = 120) {
    if (disposed) return;
    cancelClose();
    if (!interactiveMode || delayMs <= 0) {
      hide();
      return;
    }
    closeTimer = setTimeout(() => {
      closeTimer = null;
      hide();
    }, delayMs);
  }

  function reposition(pointerX = null) {
    if (disposed || !open || !activeAnchorEl) return;
    const hostEl = typeof getHostEl === 'function' ? getHostEl() : null;
    if (!hostEl) return;
    const opts = activeOpts || {};
    positionFloatingPopup(hostEl, activeAnchorEl, el, {
      margin: opts.margin ?? 6,
      gap: opts.gap ?? 6,
      maxWidth: opts.maxWidth ?? 0,
      maxHeight: opts.maxHeight ?? 0,
      minFlipSpace: opts.minFlipSpace ?? 90,
      align: opts.align ?? 'center',
      pointerX: pointerX !== null ? pointerX : opts.pointerX ?? null,
      preferAbove: opts.preferAbove !== false,
    });
  }

  function show({
    anchorEl,
    contentNodes = [],
    interactive = false,
    pointerX = null,
    preferAbove = true,
    align = 'center',
    gap = 6,
    margin = 6,
    maxWidth = 0,
    maxHeight = 0,
    minFlipSpace = 90,
    extraClasses = null,
  } = {}) {
    if (disposed || !anchorEl) {
      hide();
      return;
    }
    cancelClose();
    cancelRetract();
    cancelFrameTimers();

    const wasAlreadyOpen = open && !el.hasAttribute?.('hidden');
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
    for (const node of contentNodes) {
      if (node) el.appendChild(node);
    }
    interactiveMode = Boolean(interactive);
    activeAnchorEl = anchorEl;
    activeOpts = {
      pointerX,
      preferAbove,
      align,
      gap,
      margin,
      maxWidth,
      maxHeight,
      minFlipSpace,
    };
    const extraPatch = extraClasses && typeof extraClasses === 'object' ? extraClasses : {};

    open = true;
    el.hidden = false;
    patchAttr(el, 'hidden', false);

    if (wasAlreadyOpen) {
      patchClasses(el, {
        ...extraPatch,
        'is-open': true,
        'is-interactive': interactiveMode,
      });
      reposition(pointerX);
      return;
    }

    if (!canAnimateTransitions()) {
      patchClasses(el, {
        ...extraPatch,
        'is-open': true,
        'is-interactive': interactiveMode,
        'is-tracking': false,
      });
      reposition(pointerX);
      return;
    }

    // 首次出现或从回缩态重新展开：先提交静止起态再在下一帧切入 `.is-open`，确保淡入与微幅位移动画稳定播放
    patchClasses(el, {
      ...extraPatch,
      'is-open': false,
      'is-interactive': interactiveMode,
      'is-tracking': false,
    });
    reposition(pointerX);
    void el.offsetWidth;
    openRaf = window.requestAnimationFrame(() => {
      openRaf = 0;
      if (disposed || !open) return;
      patchClasses(el, { 'is-open': true, 'is-interactive': interactiveMode });
      trackRaf = window.requestAnimationFrame(() => {
        trackRaf = 0;
        if (disposed || !open) return;
        patchClasses(el, { 'is-tracking': true });
      });
    });
  }

  const onPopoverEnter = () => {
    if (interactiveMode) cancelClose();
  };
  const onPopoverLeave = () => {
    if (interactiveMode) scheduleHide(110);
  };
  const onTransitionEnd = (ev) => {
    if (ev?.target !== el || open) return;
    if (ev.propertyName === 'opacity' || ev.propertyName === 'transform') {
      finalizeHidden();
    }
  };
  el.addEventListener?.('mouseenter', onPopoverEnter);
  el.addEventListener?.('mouseleave', onPopoverLeave);
  el.addEventListener?.('transitionend', onTransitionEnd);

  function destroy() {
    if (disposed) return;
    disposed = true;
    cancelClose();
    cancelRetract();
    cancelFrameTimers();
    el.removeEventListener?.('mouseenter', onPopoverEnter);
    el.removeEventListener?.('mouseleave', onPopoverLeave);
    el.removeEventListener?.('transitionend', onTransitionEnd);
    hide({ immediate: true });
  }

  if (typeof onCleanup === 'function') {
    onCleanup(destroy);
  }

  return {
    el,
    show,
    reposition,
    scheduleHide,
    cancelClose,
    hide,
    isOpen: () => open,
    getAnchorEl: () => activeAnchorEl,
    destroy,
  };
}

/**
 * 创建标题旁统一的圆形 `?` 帮助按钮与悬浮说明浮层（复用 `createHoverPopover`、
 * Shadow DOM 安全定位与外部点击判别，支持悬停/点击/键盘焦点与 Esc 关闭）。
 *
 * @param {{
 *   getHostEl: () => HTMLElement|null,
 *   getAriaLabel?: () => string,
 *   getContentNodes?: () => Array<Node|null|undefined>,
 *   getLines?: () => Array<string | { text: string, lead?: boolean, meta?: boolean, mono?: boolean }>,
 *   getText?: () => string,
 *   iconSize?: number,
 *   buttonClassName?: string,
 *   popoverClassName?: string,
 *   align?: 'left'|'right'|'center'|'host-left',
 *   preferAbove?: boolean,
 *   gap?: number,
 *   margin?: number,
 *   maxWidth?: number,
 *   maxHeight?: number,
 *   minFlipSpace?: number,
 *   closeDelayMs?: number,
 *   onCleanup?: (fn: () => void) => void,
 * }} options
 */
export function createHelpTip({
  getHostEl,
  getAriaLabel = null,
  getContentNodes = null,
  getLines = null,
  getText = null,
  iconSize = 14,
  buttonClassName = '',
  popoverClassName = '',
  align = 'left',
  preferAbove = false,
  gap = 6,
  margin = 8,
  maxWidth = 340,
  maxHeight = 0,
  minFlipSpace = 96,
  closeDelayMs = 130,
  onCleanup = null,
} = {}) {
  let disposed = false;

  const resolveAriaLabel = () => {
    if (typeof getAriaLabel === 'function') return String(getAriaLabel() || '').trim();
    if (typeof getText === 'function') return String(getText() || '').trim();
    return '';
  };

  const buildContentNodes = () => {
    if (typeof getContentNodes === 'function') {
      return (getContentNodes() || []).filter(Boolean);
    }
    const rawLines =
      typeof getLines === 'function'
        ? getLines() || []
        : typeof getText === 'function'
          ? String(getText() || '')
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
          : [];
    const nodes = [];
    for (const item of rawLines) {
      if (item == null) continue;
      if (typeof item === 'string') {
        const clean = item.trim();
        if (!clean) continue;
        nodes.push(h('p', { className: 'ui-help-popover-line', text: clean }));
        continue;
      }
      const clean = String(item.text || '').trim();
      if (!clean) continue;
      const cls = [
        'ui-help-popover-line',
        item.lead ? 'is-lead' : '',
        item.meta ? 'is-meta' : '',
        item.mono ? 'text-mono' : '',
      ]
        .filter(Boolean)
        .join(' ');
      nodes.push(h('p', { className: cls, text: clean }));
    }
    return nodes;
  };

  let btnEl = null;
  const syncButtonState = (open) => {
    if (!btnEl) return;
    patchAttr(btnEl, 'aria-expanded', open ? 'true' : 'false');
    patchClasses(btnEl, { 'is-open': Boolean(open) });
  };

  const popover = createHoverPopover({
    getHostEl,
    className: popoverClassName ? `ui-help-popover ${popoverClassName}` : 'ui-help-popover',
    onHide: () => syncButtonState(false),
  });

  const open = ({ forceRefresh = false } = {}) => {
    if (disposed || !btnEl) return;
    popover.cancelClose();
    if (popover.isOpen() && !forceRefresh) {
      syncButtonState(true);
      return;
    }
    const nodes = buildContentNodes();
    if (!nodes.length) {
      close();
      return;
    }
    syncButtonState(true);
    popover.show({
      anchorEl: btnEl,
      contentNodes: nodes,
      interactive: true,
      align,
      preferAbove,
      gap,
      margin,
      maxWidth,
      maxHeight,
      minFlipSpace,
    });
  };

  const close = ({ immediate = false } = {}) => {
    popover.hide({ immediate });
    syncButtonState(false);
  };

  const toggle = () => {
    if (popover.isOpen()) close();
    else open();
  };

  const initialAria = resolveAriaLabel();
  btnEl = h(
    'button',
    {
      type: 'button',
      className: buttonClassName ? `ui-help-btn ${buttonClassName}` : 'ui-help-btn',
      ...(initialAria ? { 'aria-label': initialAria } : {}),
      'aria-haspopup': 'true',
      'aria-expanded': 'false',
      onMouseenter: () => open(),
      onMouseleave: () => popover.scheduleHide(closeDelayMs),
      onFocus: () => open(),
      onBlur: () => popover.scheduleHide(closeDelayMs),
      onClick: (ev) => {
        ev?.stopPropagation?.();
        toggle();
      },
      onKeydown: (ev) => {
        if (ev?.key === 'Escape' && popover.isOpen()) {
          ev.stopPropagation?.();
          close();
        }
      },
    },
    [createSvgIcon('help-circle', { size: iconSize })]
  );

  const handleDocPointerDown = (ev) => {
    if (!popover.isOpen()) return;
    if (isEventInside(ev, btnEl) || isEventInside(ev, popover.el)) return;
    close();
  };

  const handleDocKeydown = (ev) => {
    if (ev?.key === 'Escape' && popover.isOpen()) {
      close();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener?.('pointerdown', handleDocPointerDown, true);
    document.addEventListener?.('keydown', handleDocKeydown);
  }

  const refreshLabels = () => {
    if (disposed) return;
    const aria = resolveAriaLabel();
    patchAttr(btnEl, 'aria-label', aria || null);
    if (popover.isOpen()) {
      open({ forceRefresh: true });
    }
  };

  const destroy = () => {
    if (disposed) return;
    disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener?.('pointerdown', handleDocPointerDown, true);
      document.removeEventListener?.('keydown', handleDocKeydown);
    }
    popover.destroy();
    syncButtonState(false);
  };

  if (typeof onCleanup === 'function') {
    onCleanup(destroy);
  }

  return {
    btnEl,
    popoverEl: popover.el,
    popover,
    open,
    close,
    toggle,
    refreshLabels,
    isOpen: () => popover.isOpen(),
    destroy,
  };
}
