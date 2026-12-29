'use client';

import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** On the button while its row has no room for the text; the styles of `CreateButton` read it. */
const COLLAPSED = 'data-create-collapsed';

/** The children that take part in the layout, looking through `display: contents`. */
function boxes(container: Element): Element[] {
  return Array.from(container.children).flatMap((child) => {
    const { display, position } = getComputedStyle(child);
    if (display === 'contents') return boxes(child);
    if (display === 'none' || position === 'absolute' || position === 'fixed') return [];
    return child.getBoundingClientRect().height > 0 ? [child] : [];
  });
}

function layoutParent(element: Element): Element | null {
  const parent = element.parentElement;
  return parent && getComputedStyle(parent).display === 'contents' ? layoutParent(parent) : parent;
}

function isFlexRow(element: Element): boolean {
  const { display, flexDirection } = getComputedStyle(element);
  return /flex$/.test(display) && !flexDirection.startsWith('column');
}

/**
 * The row a button stands in: the marked one (`data-action-row`), or else the outermost flex row
 * around it, so a button in a group of actions sees the title beside that group too.
 */
function rowOf(button: Element): Element | null {
  const marked = button.closest('[data-action-row]');
  if (marked) return marked;
  let row = layoutParent(button);
  for (let parent = row; parent; parent = layoutParent(parent)) {
    if (isFlexRow(parent)) row = parent;
    else if (boxes(parent).length !== 1) break;
  }
  return row;
}

/** Whether the button stands in its row without overflow, a cut heading or a drop to a next line. */
function fits(button: Element, row: Element): boolean {
  if ([...row.querySelectorAll('h1, h2, h3, h4')].some((heading) => (
    [heading, ...heading.querySelectorAll('.truncate')].some((part) => (
      part.classList.contains('truncate') && part.scrollWidth > part.clientWidth + 1
    ))
  ))) return false;

  for (let element: Element = button; element !== row;) {
    const parent = layoutParent(element);
    if (!parent) break;
    if (parent.scrollWidth > parent.clientWidth + 1 && parent.clientWidth > 0) return false;
    if (isFlexRow(parent) && getComputedStyle(parent).flexWrap !== 'nowrap') {
      const first = boxes(parent)[0];
      if (first && element.getBoundingClientRect().top >= first.getBoundingClientRect().bottom - 1) return false;
    }
    element = parent;
  }
  return true;
}

/**
 * The element and the containers around it, up to where content may be wider than its container:
 * a sideways scroller, or a layer that is out of the flow (a dialog, a popover).
 */
function containersFrom(element: Element | null): Element[] {
  const containers: Element[] = [];
  for (let current = element; current && current !== document.body; current = current.parentElement) {
    const { overflowX, position } = getComputedStyle(current);
    if (overflowX === 'auto' || overflowX === 'scroll') break;
    containers.push(current);
    if (position === 'absolute' || position === 'fixed') break;
  }
  return containers;
}

/**
 * Whether the button stays inside the containers around it. A row that is as wide as its content
 * grows with the button, so the row alone does not show that the text has no room.
 */
function isInside(button: Element): boolean {
  const { left, right } = button.getBoundingClientRect();
  return containersFrom(button.parentElement).every((container) => {
    const box = container.getBoundingClientRect();
    return box.width === 0 || (left >= box.left - 1 && right <= box.right + 1);
  });
}

/**
 * One row and the create buttons in it. They collapse together. The state is written straight to
 * the buttons, so the row can be laid out both ways and settled before the browser paints.
 */
class ActionRow {
  private static readonly rows = new Map<Element, ActionRow>();

  private readonly buttons = new Map<Element, (collapsed: boolean) => void>();
  private readonly observer = new ResizeObserver(() => this.measure());
  private pending = false;

  static join(button: Element, onChange: (collapsed: boolean) => void): () => void {
    const element = rowOf(button);
    if (!element) return () => {};
    const row = ActionRow.rows.get(element) ?? new ActionRow(element);
    row.buttons.set(button, onChange);
    row.schedule();
    return () => row.leave(button);
  }

  private constructor(private readonly element: Element) {
    ActionRow.rows.set(element, this);
    this.observer.observe(element);
    // A row as wide as its content does not grow with the space around it.
    if (element.parentElement) this.observer.observe(element.parentElement);
    for (const container of containersFrom(element.parentElement)) this.observer.observe(container);
    void document.fonts?.ready.then(() => this.schedule());
  }

  private leave(button: Element) {
    button.removeAttribute(COLLAPSED);
    this.buttons.delete(button);
    if (this.buttons.size > 0) {
      this.schedule();
      return;
    }
    this.observer.disconnect();
    ActionRow.rows.delete(this.element);
  }

  /** After React has finished the commit, still before paint; once for all buttons of the row. */
  private schedule() {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      this.measure();
    });
  }

  private layOut(collapsed: boolean): { fits: boolean; inside: boolean } {
    const buttons = [...this.buttons.keys()];
    for (const button of buttons) button.toggleAttribute(COLLAPSED, collapsed);
    return {
      fits: buttons.every((button) => fits(button, this.element)),
      inside: buttons.every(isInside),
    };
  }

  private measure() {
    // A hidden row (a closed tab) keeps its state; the observer reports when it shows.
    if (this.buttons.size === 0 || this.element.getBoundingClientRect().width === 0) return;
    const text = this.layOut(false);
    let collapsed = !text.fits || !text.inside;
    if (collapsed) {
      const icon = this.layOut(true);
      // In a row nobody marked, the text goes only where that makes room: for the row, or for the
      // button itself beside a neighbour that is too wide on its own.
      const helps = (!text.fits && icon.fits) || (!text.inside && icon.inside);
      if (!helps && !this.element.hasAttribute('data-action-row')) {
        this.layOut(false);
        collapsed = false;
      }
    }
    for (const onChange of this.buttons.values()) onChange(collapsed);
  }
}

/**
 * Collapses a button to its icon while the row it stands in has no room for the text. Put `ref` on
 * the button; `collapsed` says whether the text is gone.
 */
export function useCollapseToIcon(label: string, enabled: boolean): { ref: RefObject<HTMLElement | null>; collapsed: boolean } {
  const ref = useRef<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useLayoutEffect(() => {
    if (!enabled || !ref.current || typeof ResizeObserver === 'undefined') return;
    const leave = ActionRow.join(ref.current, setCollapsed);
    return () => {
      leave();
      setCollapsed(false);
    };
  }, [enabled, label]);

  return { ref, collapsed };
}
