'use client';

import { useLayoutEffect, useState } from 'react';
import type { RefObject } from 'react';

const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);

const findScrollContainer = (element: HTMLElement): HTMLElement => {
  let current = element.parentElement;
  while (current && current !== document.documentElement) {
    if (SCROLLABLE_OVERFLOW.has(window.getComputedStyle(current).overflowY)) {
      return current;
    }
    current = current.parentElement;
  }
  return document.documentElement;
};

const pixels = (value: string): number => Number.parseFloat(value) || 0;

/**
 * Where the page content ends: the element, whatever stands under it, and the bottom padding of every
 * box around it. An ancestor's own bottom edge does not count, because a page frame is at least as
 * tall as the window and would hide the room that is still free.
 */
const occupiedBottomOf = (element: HTMLElement, container: HTMLElement): number => {
  let bottom = element.getBoundingClientRect().bottom;
  for (let node = element; node.parentElement; node = node.parentElement) {
    for (let next = node.nextElementSibling; next; next = next.nextElementSibling) {
      const { position, display } = window.getComputedStyle(next);
      if (display === 'none' || position === 'absolute' || position === 'fixed') continue;
      bottom = Math.max(bottom, next.getBoundingClientRect().bottom);
    }
    if (node.parentElement === container) break;
    const style = window.getComputedStyle(node.parentElement);
    bottom += pixels(style.paddingBottom) + pixels(style.borderBottomWidth);
  }
  return bottom;
};

/** Lowest point the element and the chrome under it may reach before the container scrolls. */
const visibleBottomOf = (container: HTMLElement): number => {
  if (container === document.documentElement) {
    return container.clientHeight;
  }

  const paddingBottom = pixels(window.getComputedStyle(container).paddingBottom);
  return container.getBoundingClientRect().top + container.clientTop + container.clientHeight - paddingBottom;
};

interface FitToAvailableHeightOptions {
  /** Only measure while the host actually wants a fitted box. */
  enabled: boolean;
  /** Floor for very short windows: below this the page scrolls instead of squashing the element. */
  minHeight: number;
}

/**
 * Height in pixels that lets the referenced element, and the page chrome under it, end where
 * its scroll container ends, so the page does not scroll. Everything around the element is
 * measured rather than guessed, so it fits on every route and however the rows above it wrap.
 */
export const useFitToAvailableHeight = (
  ref: RefObject<HTMLElement | null>,
  { enabled, minHeight }: FitToAvailableHeightOptions,
): number | null => {
  const [height, setHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setHeight(null);
      return;
    }

    const element = ref.current;
    if (!element) {
      return;
    }

    const container = findScrollContainer(element);
    let frame = 0;

    const measure = () => {
      const target = ref.current;
      if (!target) {
        return;
      }

      const rect = target.getBoundingClientRect();
      // As if the page stood at its top: a scrolled page has moved the element up, not freed any room.
      const slack = visibleBottomOf(container) - container.scrollTop - occupiedBottomOf(target, container);
      setHeight(Math.max(Math.round(rect.height + slack), minHeight));
    };

    const scheduleMeasure = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(measure);
    };

    measure();
    window.addEventListener('resize', scheduleMeasure);

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasure);
    if (observer) {
      // Watching every box between the element and its container catches whatever grows above
      // us without a window resize: an error alert, a banner, a header row taking another line.
      observer.observe(container);
      for (let node = element.parentElement; node && node !== container; node = node.parentElement) {
        observer.observe(node);
      }
    }

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', scheduleMeasure);
      observer?.disconnect();
    };
  }, [enabled, minHeight, ref]);

  return enabled ? height : null;
};
