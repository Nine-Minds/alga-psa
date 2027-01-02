/**
 * Runs inside the page (`page.evaluate(measurePage)`), so it uses nothing from outside.
 * Returns the defects, the number of things measured, and the measures of the side menu.
 */
export function measurePage() {
  const CONTROL = 34;
  const PAGE_EDGE = 12;
  const TOP_BAR = 55;
  const GAP = 8;
  /** Further apart than this, two controls are not neighbours. */
  const NEAR = 24;
  /** On a narrower window the open side menu leaves no room for the page. */
  const WIDE = 1024;
  // Drawings with measures of their own, editors, and groups that are one control.
  const OWN_MEASURES = '.rbc-calendar, .bn-editor, .bn-container, .react-flow, [data-calendar], [role="tablist"], [role="menu"], [role="listbox"], [role="group"], [role="radiogroup"], nav, aside';

  const defects = [];
  const near = (a, b) => Math.abs(a - b) <= 1;
  const px = (value) => `${Math.round(value * 10) / 10}`;
  const box = (element) => element.getBoundingClientRect();
  const nameOf = (element) => {
    const id = element.id || element.getAttribute('data-automation-id');
    const text = (element.getAttribute('aria-label') || element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30);
    return `${element.tagName.toLowerCase()}${id ? `#${id}` : ''}${text ? ` "${text}"` : ''}`;
  };
  const isVisible = (element) => {
    const { width, height } = box(element);
    return width > 0 && height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(isVisible);
  const report = (measure, value, element) => defects.push({ measure, value, element: nameOf(element) });

  // An open dialog covers the page, so only the dialog is measured then.
  const overlay = all('[role="dialog"]').at(-1);
  const root = overlay ?? document;

  const textLines = (element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set([...range.getClientRects()].filter(({ width }) => width > 1).map(({ top }) => Math.round(top / 8))).size;
  };
  const CONTROL_BOX = '[class~="h-control"], [class~="min-h-control"], .dtf-field';
  const IS_CONTROL = 'button, a, input, select, textarea, [role="combobox"]';
  const sized = all(CONTROL_BOX, root).filter((element) => element.matches(IS_CONTROL) || element.querySelector(':scope > input, :scope > button'));
  for (const element of sized) {
    const { height } = box(element);
    const mayWrap = element.matches('[class~="min-h-control"]');
    if (!near(height, CONTROL) && !(mayWrap && height > CONTROL && textLines(element) > 1)) report('control height', px(height), element);
  }

  /** In a board or a table that was scrolled sideways. */
  const isScrolledAside = (element) => {
    for (let box = element; box; box = box.parentElement) if (box.scrollLeft > 0) return true;
    return false;
  };
  if (!overlay) {
    const main = document.querySelector('main');
    const first = main && all('h1, h2, h3, p, table, button, a, input, [class~="border"]', main)
      .filter((element) => !element.closest('aside, nav') && !isScrolledAside(element))
      .reduce((left, element) => (!left || box(element).left < box(left).left ? element : left), null);
    // A page of the main menu. An area with a menu of its own brings its edge inside `main`.
    if (first && parseFloat(getComputedStyle(main).paddingLeft) > 0) {
      const edge = box(first).left - box(main).left;
      if (!near(edge, PAGE_EDGE) && edge < PAGE_EDGE) report('page edge', px(edge), first);
      if (!near(parseFloat(getComputedStyle(main).paddingLeft), PAGE_EDGE)) report('page edge', getComputedStyle(main).paddingLeft, main);
    }
    // The bar of the shell. A page has headings inside `main`, not above it. On a phone it may wrap.
    const topBar = main && all('header').find((element) => !main.contains(element) && /--ui-topbar-height|min-h-topbar/.test(element.outerHTML));
    if (topBar && !near(box(topBar).height, TOP_BAR) && !(window.innerWidth < 768 && box(topBar).height > TOP_BAR)) report('top bar height', px(box(topBar).height), topBar);
    // `main` itself never scrolls in the MSP app: the box inside it does, and an area with a menu of its own has
    // one more. All of them hold the heading. A table or a board scrolls in a box without it, and may.
    const pageBoxes = new Set(main ? [main, ...main.children] : [document.scrollingElement]);
    for (let box = main && all('h1, h2', main)[0]; box && box !== main; box = box.parentElement) {
      if (getComputedStyle(box).overflowX !== 'visible') pageBoxes.add(box);
    }
    const extra = Math.max(...[...pageBoxes].map(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth));
    if (window.innerWidth >= WIDE && extra > 1) report('page wider than the window', `${px(extra)} more`, main ?? document.body);
  }

  // What lies over the page (a popover, a pinned footer, the toggle on the edge of a panel) is a layer of its own.
  const layerOf = (element) => {
    for (let box = element; box && box !== document.body; box = box.parentElement) {
      const { position, zIndex } = getComputedStyle(box);
      if (['fixed', 'sticky'].includes(position) || (position === 'absolute' && (zIndex !== 'auto' || box === element))) return box;
    }
    return null;
  };
  /** Under a popover or a pinned footer. Outside the window nobody can tell, so it counts as open. */
  const isCovered = (element) => {
    const { left, right, top, bottom } = box(element);
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return Boolean(hit) && !element.contains(hit) && !hit.contains(element) && getComputedStyle(element).pointerEvents !== 'none';
  };
  // Underlined tabs touch on purpose, whatever they are made of.
  const isTab = (element) => element.matches('[role="tab"]') || parseFloat(getComputedStyle(element).borderBottomWidth) >= 2;

  const controls = all('button:not([role="switch"]), input:not([type="checkbox"]):not([type="radio"]), select, textarea, [role="combobox"], a[class*="min-h-control"]', root)
    .filter((element) => !element.closest(OWN_MEASURES) || element.closest(OWN_MEASURES).contains(overlay ?? null))
    // A field that holds its own buttons, such as a date, is one control: its frame. So is a bordered box of buttons.
    .map((element) => {
      const frame = element.parentElement.closest(CONTROL_BOX);
      return frame?.matches(':has(input), [class~="border"]') ? frame : element;
    })
    .filter((element, index, list) => list.indexOf(element) === index && !list.some((other) => other !== element && other.contains(element)))
    .filter((element) => !isTab(element) && !isCovered(element))
    .map((element) => ({ element, rect: box(element), layer: layerOf(element) }));
  const contains = (a, b) => a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom;
  controls.forEach(({ element, rect, layer }) => {
    const right = controls
      .filter((other) => other.element !== element && other.layer === layer && other.rect.left >= rect.left + 1 && !contains(rect, other.rect) && !contains(other.rect, rect))
      .filter((other) => Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top) > Math.min(rect.height, other.rect.height) / 2)
      .sort((a, b) => a.rect.left - b.rect.left)[0];
    if (!right) return;
    const gap = right.rect.left - rect.right;
    if (gap > NEAR) return;
    const pair = `${nameOf(element)} | ${nameOf(right.element)}`;
    if (gap < GAP - 0.5) defects.push({ measure: 'gap between controls', value: px(gap), element: pair });
    // A bare icon stands in the middle of its row, and a label that wraps, a text area or a row of a list is as tall as its text.
    const inRow = [rect, right.rect].every(({ height }) => height >= 20 && height <= 48) && [element, right.element].every((control) => textLines(control) < 2);
    if (inRow && !near(rect.height, right.rect.height)) {
      defects.push({ measure: 'heights of neighbours', value: `${px(rect.height)} and ${px(right.rect.height)}`, element: pair });
    } else if (inRow && !near(rect.top, right.rect.top)) {
      defects.push({ measure: 'tops of neighbours', value: `${px(rect.top)} and ${px(right.rect.top)}`, element: pair });
    }
  });

  const menu = all('aside')[0];
  const entry = menu && all('[class~="h-nav-item"]', menu).find((element) => !element.querySelector('input'));
  const sideMenu = entry && {
    width: px(box(menu).width),
    brandRow: px(box(menu.querySelector('[class*="--ui-topbar-height"]') ?? menu).height),
    entryHeight: px(box(entry).height),
    entryLeft: px(box(entry).left - box(menu).left),
    entryPadding: getComputedStyle(entry).paddingLeft,
    iconLeft: entry.querySelector('svg') ? px(box(entry.querySelector('svg')).left - box(entry).left) : null,
  };
  return { defects, measured: { controls: sized.length, neighbours: controls.length }, sideMenu: sideMenu || null };
}
