// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listFiltersFit } from './listFilterFit';
import { ListFilterToolbar } from './ListFilterToolbar';
import { dateFilter, isListFilterActive, selectFilter, tagsFilter, textFilter, type BoundListFilter, type ListFilter } from './ListFilters';

let rowWidth = 0;
let startWidth = 0;
let remeasure: () => void = () => undefined;

beforeEach(() => {
  rowWidth = 0;
  startWidth = 0;
  // jsdom has no layout: the row is as wide as the test says, the filters together 400 px, Reset 80 px.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => rowWidth);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.className.includes('w-max')) return 400;
    if (this.querySelector('#list-reset')) return 80;
    return this.querySelector('#start') ? startWidth : 0;
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { remeasure = callback; }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const status = selectFilter({
  key: 'status',
  name: 'Status',
  options: [{ value: 'all', label: 'All statuses' }, { value: 'open', label: 'Open' }],
  all: 'all',
});
const since = dateFilter({ key: 'since', name: 'From date' });

function bind(filter: ListFilter, value: unknown, clear = vi.fn()): BoundListFilter {
  return { filter, id: `list-filter-${filter.key}`, value, active: isListFilterActive(filter, value), onChange: vi.fn(), clear };
}

function renderToolbar(filters: BoundListFilter[], props: { search?: string; reset?: () => void } = {}) {
  const search = props.search ?? '';
  return render(
    <ListFilterToolbar
      controller={{
        id: 'list',
        search: { placeholder: 'Search items', draft: search, setDraft: vi.fn(), flush: vi.fn() },
        filters,
        isFiltered: search !== '' || filters.some((filter) => filter.active),
        reset: props.reset ?? vi.fn(),
      }}
      start={<span id="start">3 selected</span>}
      end={<button>Columns</button>}
    />,
  );
}

const cells = () => document.querySelectorAll('[data-list-filter]');
const toggle = () => screen.queryByRole('button', { name: /^Filters/ });

describe('listFiltersFit', () => {
  it('counts a gap for every part that is there', () => {
    const room = { searchWidth: 260, gap: 10, parts: [0, 400, 80] };
    expect(listFiltersFit({ ...room, rowWidth: 760 })).toBe(true);
    expect(listFiltersFit({ ...room, rowWidth: 759 })).toBe(false);
  });
});

describe('ListFilterToolbar', () => {
  it('shows every filter in the row while all of them fit, without a button or chips', () => {
    rowWidth = 900;
    renderToolbar([bind(status, 'open'), bind(since, '')]);
    expect(cells()).toHaveLength(2);
    expect(toggle()).toBeNull();
    expect(screen.queryByText('Status: Open')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled();
  });

  it('puts all of them behind the button as soon as one does not fit', () => {
    rowWidth = 700;
    const clear = vi.fn();
    renderToolbar([bind(status, 'open', clear), bind(since, '')]);
    expect(cells()).toHaveLength(0);
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(toggle()).toHaveTextContent('Filters1');

    expect(screen.getByText('Status: Open')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status: Open' }));
    expect(clear).toHaveBeenCalledTimes(1);

    fireEvent.click(toggle()!);
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(cells()).toHaveLength(2);
  });

  it('follows the width of the row', () => {
    rowWidth = 900;
    renderToolbar([bind(status, 'all'), bind(since, '')]);
    rowWidth = 600;
    act(() => remeasure());
    expect(cells()).toHaveLength(0);
    rowWidth = 900;
    act(() => remeasure());
    expect(cells()).toHaveLength(2);
  });

  it('narrows the search field first when something beside the filters grows', () => {
    rowWidth = 760;
    renderToolbar([bind(status, 'all')]);
    startWidth = 70;
    act(() => remeasure());
    expect(cells()).toHaveLength(1);
    startWidth = 120;
    act(() => remeasure());
    expect(cells()).toHaveLength(0);
  });

  it('gives a search text no chip, and keeps the place of Reset while nothing is active', () => {
    rowWidth = 600;
    const { unmount } = renderToolbar([bind(status, 'all')], { search: 'router' });
    expect(screen.queryByRole('button', { name: /Remove filter/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled();
    unmount();
    renderToolbar([bind(status, 'all')]);
    expect(document.getElementById('list-reset')).toHaveClass('invisible');
  });

  it('has no Filters button on a list without filters', () => {
    rowWidth = 200;
    renderToolbar([]);
    expect(toggle()).toBeNull();
  });
});

describe('filter controls', () => {
  it('show the name until a value takes its place, and stay named', () => {
    const { rerender } = render(<>{status.render({ id: 's', name: status.name, value: 'all', onChange: vi.fn() })}</>);
    expect(screen.getByRole('combobox')).toHaveTextContent('Status');
    rerender(<>{status.render({ id: 's', name: status.name, value: 'open', onChange: vi.fn() })}</>);
    expect(screen.getByRole('combobox')).toHaveTextContent('Open');
    cleanup();

    renderToolbar([bind(status, 'open'), bind(textFilter({ key: 'number', name: 'Ticket number' }), '1002')]);
    expect(within(screen.getByRole('group', { name: 'Status' })).getByRole('combobox')).toHaveTextContent('Open');
    expect(screen.getByRole('textbox', { name: 'Ticket number' })).toHaveValue('1002');
  });

  it('always show the value of a list that starts filtered', () => {
    const state = selectFilter({
      key: 'state',
      name: 'State',
      options: [{ value: 'active', label: 'Active' }, { value: 'all', label: 'All states' }],
      defaultValue: 'active',
    });
    renderToolbar([bind(state, 'all')]);
    expect(screen.getByRole('combobox')).toHaveTextContent('All states');
    expect(isListFilterActive(state, 'all')).toBe(true);
    expect(isListFilterActive(state, 'active')).toBe(false);
  });

  it('counts chosen tags beside the name', () => {
    const tags = tagsFilter({ key: 'tags', name: 'Tags', tags: [] });
    renderToolbar([bind(tags, ['vip', 'new'])]);
    expect(screen.getByRole('button', { name: 'Tags (2)' })).toBeInTheDocument();
  });
});
