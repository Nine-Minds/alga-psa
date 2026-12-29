import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

interface CardSize {
  /** Width the table can have at most: that of its frame while its card takes all the room it has. */
  room: number;
  /** Width of the frame as it stands now. */
  width: number;
  /** What the toolbar row and the paging row need on one line, as a width of the frame. */
  floor: number;
  /** Whether a ListCard holds the frame. If not, the frame is the card. */
  inListCard: boolean;
}

/** The ListCard around a frame. A table in the detail row of another table has none. */
const findListCard = (frame: HTMLElement): HTMLElement | null => {
  const holder = frame.parentElement?.closest<HTMLElement>('[data-list-card], .datatable-container');
  return holder?.matches('[data-list-card]') ? holder : null;
};

const TOOLBAR_ROWS = '[data-list-toolbar] [data-action-row], [data-list-card] > [data-action-row]';

/** What a wrapping row needs to stand on one line: a field that fills the row counts at its content. */
const oneLineWidth = (row: HTMLElement): number => {
  row.setAttribute('data-measuring', '');
  const widths = (Array.from(row.children) as HTMLElement[]).map((child) => {
    const { width } = child.getBoundingClientRect();
    if (width < row.clientWidth) return width;
    child.style.width = 'max-content';
    const content = child.getBoundingClientRect().width;
    child.style.width = '';
    return content;
  }).filter(width => width > 0);
  row.removeAttribute('data-measuring');
  const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
  return Math.ceil(widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(widths.length - 1, 0));
};

// A digit of the paging text, rounded up.
const DIGIT_WIDTH = 9;
const MAX_PAGE_SLOTS = 9;

/** What the paging row needs on one line on its widest page, so that turning the page moves nothing. */
const pagingWidth = (row: HTMLElement, pages: number, missingDigits: number): number => {
  row.style.width = 'max-content';
  let width = Math.ceil(row.getBoundingClientRect().width);
  row.style.width = '';
  if (width === 0) return 0;
  const slots = Array.from(row.querySelector('[data-page-buttons]')?.children ?? []) as HTMLElement[];
  if (slots.length > 1) {
    const missingSlots = Math.max(0, Math.min(pages, MAX_PAGE_SLOTS) - (slots.length - 2));
    width += missingSlots * (slots[1].offsetLeft - slots[0].offsetLeft);
  }
  return width + missingDigits * DIGIT_WIDTH;
};

interface Input {
  frameRef: RefObject<HTMLDivElement | null>;
  pagingRef: RefObject<HTMLDivElement | null>;
  pages: number;
  /** Digits the paging text can still gain on a later page. */
  missingDigits: number;
  /** Keeps the last size, while a column edge is dragged. */
  hold: boolean;
}

/**
 * How much room a table has and how narrow its card may get. The card ends with the table
 * (styles/data-table.css), so the room is read with the card opened to its full width for a moment,
 * inside one layout effect or resize callback: it is never painted that way.
 */
export function useTableCard({ frameRef, pagingRef, pages, missingDigits, hold }: Input) {
  const [size, setSize] = useState<CardSize>({ room: 0, width: 0, floor: 0, inListCard: false });
  const input = useRef({ pages, missingDigits, hold });
  input.current = { pages, missingDigits, hold };
  const pagingFloor = useRef(0);

  const read = useCallback(() => {
    const frame = frameRef.current;
    if (!frame || input.current.hold) return;
    const card = findListCard(frame);
    const ending = card ?? frame;
    const width = frame.clientWidth;
    ending.style.width = 'auto';
    const room = frame.clientWidth;
    let floor = 0;
    if (room > 0) {
      card?.querySelectorAll<HTMLElement>(TOOLBAR_ROWS).forEach((row) => { floor = Math.max(floor, room + oneLineWidth(row) - row.clientWidth); });
      if (pagingRef.current) {
        pagingFloor.current = Math.max(
          pagingFloor.current,
          pagingWidth(pagingRef.current, input.current.pages, input.current.missingDigits)
        );
        floor = Math.max(floor, pagingFloor.current);
      }
    }
    ending.style.width = '';
    const next: CardSize = { room, width, floor, inListCard: card !== null };
    setSize(previous => (
      (Object.keys(next) as (keyof CardSize)[]).every(key => previous[key] === next[key]) ? previous : next
    ));
  }, [frameRef, pagingRef]);

  // Observed with ResizeObserver, so layout changes that don't fire a window resize (sidebar
  // collapse, a tab becoming visible, drawers) count too. A card that ends with its table does not
  // grow with the page, so the element around it is observed as well, and the toolbar rows, which
  // wrap when something in them gets wider.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    read();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const card = findListCard(frame);
    const observer = new ResizeObserver(read);
    [frame, (card ?? frame).parentElement, ...(card?.querySelectorAll(TOOLBAR_ROWS) ?? [])]
      .forEach(element => element && observer.observe(element));
    return () => {
      observer.disconnect();
      // While something else stands in for the table (a spinner, "no results") the card keeps its width.
      // A table that goes before it was fitted says nothing about it.
      if (frame.dataset.tableCard === 'list') card?.style.setProperty('--list-card-width', `${card.offsetWidth}px`);
      else if (frame.dataset.tableCard === 'full') card?.style.removeProperty('--list-card-width');
    };
  }, [frameRef, read]);

  return { ...size, read };
}
