import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

// A single surface above scroll containers and modal dialogs. An empty data-oa-tip
// reuses the accessible name. Supply text only for extra context such as a shortcut.
export function IconTooltip() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = ref.current!;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let anchor: HTMLElement | null = null;
    let timer: number | undefined;
    const target = (node: EventTarget | null) =>
      node instanceof Element ? node.closest<HTMLElement>('[data-oa-tip]') : null;
    const observer = new MutationObserver(position);
    const resize = new ResizeObserver(position);
    const nativePopover = typeof tip.showPopover === 'function';
    function hide() {
      window.clearTimeout(timer);
      observer.disconnect();
      resize.disconnect();
      anchor = null;
      tip.classList.remove('is-open');
      if (nativePopover && tip.matches(':popover-open')) tip.hidePopover();
    }
    function position() {
      if (!anchor?.isConnected || !anchor.hasAttribute('data-oa-tip')) return hide();
      const text = anchor.dataset.oaTip || anchor.getAttribute('aria-label');
      const box = anchor.getBoundingClientRect();
      if (!text || !box.width || !box.height) return hide();
      tip.textContent = text;
      if (nativePopover && !tip.matches(':popover-open')) tip.showPopover();
      const gap = 6;
      const margin = 8;
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const x = Math.max(margin, Math.min(box.left + (box.width - tip.offsetWidth) / 2, width - margin - tip.offsetWidth));
      const above = box.top - gap - tip.offsetHeight;
      const y = above >= margin ? above : box.bottom + gap;
      tip.style.transform = `translate3d(${Math.round(x)}px,${Math.round(Math.max(margin, Math.min(y, height - margin - tip.offsetHeight)))}px,0)`;
      tip.classList.add('is-open');
    }
    function show(next: HTMLElement, keyboard: boolean) {
      window.clearTimeout(timer);
      if (next === anchor && tip.classList.contains('is-open')) return;
      observer.disconnect();
      resize.disconnect();
      anchor = next;
      function reveal() {
        observer.observe(next, { attributes: true, attributeFilter: ['data-oa-tip', 'aria-label'] });
        resize.observe(next);
        position();
      }
      // Delay the first hover only. A short exit grace bridges gaps between icons.
      if (keyboard || tip.classList.contains('is-open')) reveal();
      else timer = window.setTimeout(reveal, 240);
    }
    document.addEventListener('pointerover', e => {
      const next = target(e.target);
      if (next && e.pointerType !== 'touch' && next !== target(e.relatedTarget)) show(next, false);
    }, options);
    document.addEventListener('pointerout', e => {
      if (!anchor || target(e.target) !== anchor || target(e.relatedTarget) === anchor) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(hide, 85);
    }, options);
    document.addEventListener('focusin', e => {
      const next = target(e.target);
      if (next?.matches(':focus-visible')) show(next, true);
    }, options);
    document.addEventListener('focusout', e => { if (anchor && target(e.target) === anchor) hide(); }, options);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); }, options);
    document.addEventListener('pointerdown', hide, options);
    document.addEventListener('scroll', hide, options);
    window.addEventListener('resize', hide, options);
    window.addEventListener('blur', hide, options);
    return () => { controller.abort(); hide(); };
  }, []);
  return createPortal(<div ref={ref} popover="manual" role="tooltip" className="oa-icon-tip" />, document.body);
}
