import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

interface CardSize {
  /** Width the table can have at most: that of its frame while its card takes all the room it has. */
  room: number;
  /** Width of the frame as it stands now. */
  width: number;
  /** What the toolbar row and the paging row need on one line, as a width of the frame. */
  floor: number;
  /** What the card is wider than the room inside its table's frame: paddings, borders. */
  surplus: number;
}

const HOLDER = '[data-list-card], [data-card], .datatable-container';

/**
 * The card a table ends: the nearest `ListCard` or `Card`, or its own frame when it stands in none. A
 * table in the detail row of another table has none.
 */
const findCard = (frame: HTMLElement): HTMLElement => {
  const holder = frame.parentElement?.closest<HTMLElement>(HOLDER);
  return holder && !holder.classList.contains('datatable-container') ? holder : frame;
};

const TOOLBARS = '[data-list-toolbar]';
const TOOLBAR_ROWS = `${TOOLBARS} [data-action-row], [data-list-card] > [data-action-row], [data-card] [data-action-row]`;

/** The rows a card may not break, and the toolbars that have no such row. */
const findToolbars = (card: HTMLElement, frame: HTMLElement) => {
  const own = (selector: string) => (card === frame ? [] : Array.from(card.querySelectorAll<HTMLElement>(selector)))
    .filter(element => element.closest(HOLDER) === card);
  return {
    rows: own(TOOLBAR_ROWS),
    toolbars: own(TOOLBARS).filter(toolbar => !toolbar.querySelector('[data-action-row]')),
  };
};

/** Read by styles/data-table.css. */
const CARD_WIDTH = '--table-card-width';

/** What every table asks its card for. The widest table in a card says how wide the card is. */
const asked = new WeakMap<HTMLElement, Map<HTMLElement, number>>();

const setCardWidth = (card: HTMLElement) => {
  const widths = Array.from(asked.get(card)?.values() ?? []);
  // While something else stands in for the table (a spinner, "no results") the card keeps its width.
  if (widths.length === 0) return;
  const width = Math.max(...widths);
  if (width === Infinity) card.style.removeProperty(CARD_WIDTH);
  else card.style.setProperty(CARD_WIDTH, `${width}px`);
};

/**
 * Another tab is another view: a card that holds the tabs drops the width it kept for a table of the tab
 * before. For the components that draw tabs.
 */
export function useCardOfTab(tabsRef: RefObject<HTMLElement | null>, tab: string | undefined) {
  useLayoutEffect(() => {
    if (!tabsRef.current) return;
    const card = findCard(tabsRef.current);
    // After the table of the tab before is gone and one in this tab has asked, still before paint.
    queueMicrotask(() => {
      if (!asked.get(card)?.size) card.style.removeProperty(CARD_WIDTH);
    });
  }, [tabsRef, tab]);
}

/** The width in the layout, also in a dialog that is still scaling in. */
const layoutWidth = (element: HTMLElement) => Number.parseFloat(getComputedStyle(element).width) || element.offsetWidth;

const maxContentWidth = (element: HTMLElement) => {
  element.style.width = 'max-content';
  const { width } = element.getBoundingClientRect();
  element.style.width = '';
  return Math.ceil(width);
};

/** What a `ListFilterToolbar` row says it needs with its filters in the row, and where they stand now. */
const FILTER_ROW_ATTRIBUTES = ['data-row-width', 'data-filters-in-row'];

/** What a wrapping row needs to stand on one line: a field that fills the row counts at its content. */
const oneLineWidth = (row: HTMLElement): number => {
  // Filters go behind their button when the row is short, so what stands in it now says too little.
  const wanted = Number(row.dataset.rowWidth);
  if (wanted && wanted <= row.clientWidth) return wanted;
  row.setAttribute('data-measuring', '');
  const widths = (Array.from(row.children) as HTMLElement[]).map((child) => {
    // Out of the flow, so it takes no room on the line: the hidden copy of the filters.
    if (getComputedStyle(child).position === 'absolute') return 0;
    const { width } = child.getBoundingClientRect();
    if (width < row.clientWidth) return width;
    child.style.width = 'max-content';
    const content = child.getBoundingClientRect().width;
    child.style.width = '';
    return content;
  }).filter(width => width > 0);
  row.removeAttribute('data-measuring');
  const { columnGap, paddingLeft, paddingRight } = getComputedStyle(row);
  const [gap, left, right] = [columnGap, paddingLeft, paddingRight].map(value => Number.parseFloat(value) || 0);
  return Math.ceil(widths.reduce((sum, width) => sum + Math.ceil(width), 0) + gap * Math.max(widths.length - 1, 0) + left + right);
};

// A digit of the paging text, rounded up.
const DIGIT_WIDTH = 9;
const MAX_PAGE_SLOTS = 9;

/** What the paging row needs on one line on its widest page, so that turning the page moves nothing. */
const pagingWidth = (row: HTMLElement, pages: number, missingDigits: number): number => {
  let width = maxContentWidth(row);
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
 * (`endCard`, styles/data-table.css), so the room is read with the card opened to its full width for a
 * moment, inside one layout effect or resize callback: it is never painted that way.
 */
export function useTableCard({ frameRef, pagingRef, pages, missingDigits, hold }: Input) {
  const [size, setSize] = useState<CardSize>({ room: 0, width: 0, floor: 0, surplus: 0 });
  const input = useRef({ pages, missingDigits, hold });
  input.current = { pages, missingDigits, hold };
  const pagingFloor = useRef(0);

  const read = useCallback(() => {
    const frame = frameRef.current;
    if (!frame || input.current.hold) return;
    const card = findCard(frame);
    const width = frame.clientWidth;
    const cardWidth = card.style.getPropertyValue(CARD_WIDTH);
    card.style.removeProperty(CARD_WIDTH);
    const room = frame.clientWidth;
    let floor = 0;
    let surplus = 0;
    if (room > 0) {
      surplus = layoutWidth(card) - layoutWidth(frame) + frame.offsetWidth - room;
      const { rows, toolbars } = findToolbars(card, frame);
      rows.forEach((row) => { floor = Math.max(floor, room + oneLineWidth(row) - row.clientWidth); });
      toolbars.forEach((toolbar) => { floor = Math.max(floor, room + maxContentWidth(toolbar) - toolbar.clientWidth); });
      if (pagingRef.current) {
        pagingFloor.current = Math.max(
          pagingFloor.current,
          pagingWidth(pagingRef.current, input.current.pages, input.current.missingDigits)
        );
        floor = Math.max(floor, pagingFloor.current);
      }
    }
    if (cardWidth) card.style.setProperty(CARD_WIDTH, cardWidth);
    const next: CardSize = { room, width, floor, surplus };
    setSize(previous => (
      (Object.keys(next) as (keyof CardSize)[]).every(key => previous[key] === next[key]) ? previous : next
    ));
  }, [frameRef, pagingRef]);

  /** Says how wide the card needs to be for this table; `Infinity` lets it take all the room. */
  const endCard = useCallback((width: number) => {
    const frame = frameRef.current;
    if (!frame) return;
    const card = findCard(frame);
    const widths = asked.get(card) ?? new Map<HTMLElement, number>();
    asked.set(card, widths.set(frame, width));
    setCardWidth(card);
  }, [frameRef]);

  // Observed with ResizeObserver, so layout changes that don't fire a window resize (sidebar
  // collapse, a tab becoming visible, drawers) count too. A card that ends with its table does not
  // grow with the page, so the element around it is observed as well, and the toolbar rows, which
  // wrap when something in them gets wider.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    read();
    const card = findCard(frame);
    let stop: () => void;
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      stop = () => window.removeEventListener('resize', read);
    } else {
      const { rows, toolbars } = findToolbars(card, frame);
      const observer = new ResizeObserver(read);
      [frame, card.parentElement, ...rows, ...toolbars].forEach(element => element && observer.observe(element));
      const filterRows = new MutationObserver(read);
      rows.forEach(row => filterRows.observe(row, { attributeFilter: FILTER_ROW_ATTRIBUTES }));
      stop = () => {
        observer.disconnect();
        filterRows.disconnect();
      };
    }
    return () => {
      stop();
      asked.get(card)?.delete(frame);
      // When all tables of the card went in this render, the widest of them still counts.
      queueMicrotask(() => setCardWidth(card));
    };
  }, [frameRef, read]);

  return { ...size, read, endCard };
}
