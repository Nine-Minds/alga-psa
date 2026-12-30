// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useListController } from '../hooks/useListController';
import { listFiltersFit } from './listFilterFit';
import { ClientPickerSearchProvider } from '../context/ClientPickerSearchContext';
import { ListFilterToolbar } from './ListFilterToolbar';
import {
  clientFilter,
  clientsFilter,
  dateFilter,
  dateRangeFilter,
  isListFilterActive,
  linkFilter,
  ListFilterCell,
  multiSelectFilter,
  selectFilter,
  tagsFilter,
  textFilter,
  toggleFilter,
  type BoundListFilter,
  type ListFilter,
} from './ListFilters';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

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
    unobserve() {}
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

function renderToolbar(filters: BoundListFilter[], props: { search?: string | null; reset?: () => void } = {}) {
  const search = props.search === undefined ? '' : props.search;
  return render(
    <ListFilterToolbar
      controller={{
        id: 'list',
        search: search === null ? undefined : { placeholder: 'Search items', draft: search, setDraft: vi.fn(), flush: vi.fn() },
        filters,
        isFiltered: Boolean(search) || filters.some((filter) => filter.active),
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
  it('gives the search field a second use and counts the button beside it', () => {
    const search = { placeholder: 'Search items', draft: 'vpn', setDraft: vi.fn(), flush: vi.fn(), onEnter: vi.fn(), onEscape: vi.fn() };
    render(
      <ListFilterToolbar
        controller={{ id: 'list', search, filters: [], isFiltered: true, reset: vi.fn() }}
        afterSearch={<button>Smart search</button>}
      />,
    );
    const field = screen.getByPlaceholderText('Search items');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(search.flush).toHaveBeenCalled();
    expect(search.onEnter).toHaveBeenCalledWith('vpn');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(search.onEscape).toHaveBeenCalled();
    expect(field.compareDocumentPosition(screen.getByText('Smart search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('leaves the text alone on Enter where the list uses it for something else', () => {
    const search = { placeholder: 'Search items', draft: 'vpn', setDraft: vi.fn(), flush: vi.fn(), onEnter: vi.fn(), enterApplies: false };
    render(<ListFilterToolbar controller={{ id: 'list', search, filters: [], isFiltered: true, reset: vi.fn() }} />);
    fireEvent.keyDown(screen.getByPlaceholderText('Search items'), { key: 'Enter' });
    expect(search.onEnter).toHaveBeenCalledWith('vpn');
    expect(search.flush).not.toHaveBeenCalled();
  });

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

  it('gives the place of a hidden Reset away while the filters are behind the button', () => {
    const place = () => document.getElementById('list-reset')!.parentElement!;
    rowWidth = 600;
    const { unmount } = renderToolbar([bind(status, 'all')]);
    expect(place()).toHaveClass('absolute');
    unmount();
    const filtered = renderToolbar([bind(status, 'all')], { search: 'router' });
    expect(place()).not.toHaveClass('absolute');
    filtered.unmount();
    rowWidth = 1200;
    renderToolbar([bind(status, 'all')]);
    expect(place()).not.toHaveClass('absolute');
  });

  it('gives the filters the room of a search field that is not there', () => {
    rowWidth = 600;
    renderToolbar([bind(status, 'all')], { search: null });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(cells()).toHaveLength(1);
  });

  it('shows a filter that only a link sets as a chip, also beside filters in the row', () => {
    const ticket = linkFilter({ key: 'ticketId', text: 'Emails of one ticket' });
    const clear = vi.fn();
    rowWidth = 900;
    const { unmount } = renderToolbar([bind(status, 'open'), bind(ticket, 't1', clear)]);
    expect(cells()).toHaveLength(1);
    expect(screen.queryByText('Status: Open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Emails of one ticket' }));
    expect(clear).toHaveBeenCalledTimes(1);
    unmount();

    rowWidth = 600;
    renderToolbar([bind(status, 'open'), bind(ticket, 't1')]);
    expect(toggle()).toHaveTextContent('Filters1');
    expect(screen.getByText('Emails of one ticket')).toBeInTheDocument();
  });

  it('shows only the chips on a list that has nothing for the row', () => {
    render(<ListFilterToolbar controller={{ id: 'list', filters: [bind(linkFilter({ key: 'kit', text: 'Kit: Desk' }), 'k1')], isFiltered: true, reset: vi.fn() }} />);
    expect(screen.getByText('Kit: Desk')).toBeInTheDocument();
    expect(document.querySelector('#list-reset')).toBeNull();
  });

  it('names a chosen client in its chip', async () => {
    const searchClients = vi.fn(async () => ({ clients: [{ client_id: 'c1', client_name: 'Contoso' }], total: 1 }));
    const client = bind(clientFilter({ key: 'client', name: 'Client' }), 'c1');
    rowWidth = 300;
    render(
      <ClientPickerSearchProvider value={{ searchClients }}>
        <ListFilterToolbar controller={{ id: 'list', filters: [client], isFiltered: true, reset: vi.fn() }} />
      </ClientPickerSearchProvider>,
    );
    expect(await screen.findByText('Client: Contoso')).toBeInTheDocument();
  });

  it('names every client of a choice of several', async () => {
    const names: Record<string, string> = { c1: 'Contoso', c2: 'Fabrikam' };
    const searchClients = vi.fn(async ({ ids = [] }: { ids?: string[] }) => ({
      clients: ids.map((id) => ({ client_id: id, client_name: names[id] })), total: ids.length,
    }));
    rowWidth = 300;
    render(
      <ClientPickerSearchProvider value={{ searchClients }}>
        <ListFilterToolbar controller={{ id: 'list', filters: [bind(clientsFilter({ key: 'clients', name: 'Client' }), ['c1', 'c2'])], isFiltered: true, reset: vi.fn() }} />
      </ClientPickerSearchProvider>,
    );
    expect(await screen.findByText('Client: Contoso, Fabrikam')).toBeInTheDocument();
  });

  it.each([
    ['active clients, unless the list says otherwise', undefined, 'active'],
    ['every client, where the records outlive one', 'all' as const, 'all'],
  ])('offers %s', async (_name, offers, status) => {
    const searchClients = vi.fn(async () => ({ clients: [], total: 0 }));
    rowWidth = 1200;
    render(
      <ClientPickerSearchProvider value={{ searchClients }}>
        <ListFilterToolbar controller={{ id: 'list', filters: [bind(clientFilter({ key: 'client', name: 'Client', offers }), '')], isFiltered: false, reset: vi.fn() }} />
      </ClientPickerSearchProvider>,
    );
    fireEvent.click(screen.getByRole('combobox'));
    await vi.waitFor(() => expect(searchClients).toHaveBeenCalledWith(expect.objectContaining({ status })));
  });

  it('has no Filters button on a list without filters', () => {
    rowWidth = 200;
    renderToolbar([]);
    expect(toggle()).toBeNull();
  });

  it('lets Reset and the controls at the end wrap on a list without filters that does not fit', () => {
    rowWidth = 900;
    renderToolbar([]);
    const row = screen.getByRole('textbox').closest('.flex-wrap, .flex-nowrap');
    expect(row).toHaveClass('flex-nowrap');
    rowWidth = 200;
    act(() => remeasure());
    expect(row).not.toHaveClass('flex-nowrap');
  });
});

describe('one definition per filter', () => {
  const colours = {
    ...tagsFilter({ key: 'colours', name: 'Colours', tags: [] }),
    chips: (value: string[]) => value.map((colour) => ({ key: colour, label: `#${colour}`, without: value.filter((other) => other !== colour) })),
  };
  const definitions = [status, colours, toggleFilter({ key: 'archived', name: 'Show archived' }), linkFilter({ key: 'kit', text: 'Kit: Desk' })] as const;
  let list: { query: { values: { status: string; colours: string[]; archived: boolean; kit: string } } };

  function List() {
    const controller = useListController({
      id: 'list',
      filters: definitions,
      address: false,
      preset: { values: { status: 'open', colours: ['red', 'blue'], archived: true, kit: 'k1' } },
    });
    list = controller;
    return <ListFilterToolbar controller={controller} />;
  }
  const chips = () => screen.queryAllByRole('button', { name: /^Remove filter/ }).map((chip) => chip.getAttribute('aria-label')!.replace('Remove filter: ', ''));
  const remove = (label: string) => fireEvent.click(screen.getByRole('button', { name: `Remove filter: ${label}` }));
  const start = { status: 'all', colours: [], archived: false, kit: '' };

  it('drives the row: every control, and a chip only for what has no control', () => {
    rowWidth = 900;
    render(<List />);
    expect(cells()).toHaveLength(3);
    expect(toggle()).toBeNull();
    expect(chips()).toEqual(['Kit: Desk']);
  });

  it('drives the panel, the count, the chips and what each of them clears', () => {
    rowWidth = 300;
    render(<List />);
    expect(toggle()).toHaveTextContent(/^Filters3$/);
    expect(chips()).toEqual(['Status: Open', '#red', '#blue', 'Show archived', 'Kit: Desk']);
    fireEvent.click(toggle()!);
    expect(cells()).toHaveLength(3);

    remove('#red');
    expect(list.query.values.colours).toEqual(['blue']);
    expect(toggle()).toHaveTextContent(/^Filters3$/);
    remove('#blue');
    expect(list.query.values.colours).toEqual([]);
    expect(toggle()).toHaveTextContent(/^Filters2$/);
    remove('Status: Open');
    remove('Show archived');
    expect(toggle()).toHaveTextContent(/^Filters$/);
    remove('Kit: Desk');
    expect(list.query.values).toEqual(start);
    expect(chips()).toEqual([]);
  });

  it('drives Reset', () => {
    rowWidth = 300;
    render(<List />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(list.query.values).toEqual(start);
    expect(toggle()).toHaveTextContent(/^Filters$/);
    expect(chips()).toEqual([]);
    expect(document.getElementById('list-reset')).toHaveClass('invisible');
  });

  it('mounts no control before the row is measured, so that none loads its options in vain', () => {
    const mounted = vi.fn();
    const Control = () => {
      React.useEffect(mounted, []);
      return null;
    };
    rowWidth = 300;
    renderToolbar([bind({ ...status, render: () => <Control /> }, 'all')]);
    expect(mounted).not.toHaveBeenCalled();
    fireEvent.click(toggle()!);
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it('takes the size and the gap of a list with a density setting', () => {
    rowWidth = 300;
    render(
      <ListFilterToolbar
        controller={{ id: 'list', filters: [bind(status, 'all')], isFiltered: false, reset: vi.fn() }}
        density={{ filterGap: 'gap-dense', filterControlClass: 'size-dense' }}
      />,
    );
    expect(document.querySelector('.w-max')).toHaveClass('gap-dense');
    fireEvent.click(toggle()!);
    expect(cells()[0].parentElement).toHaveClass('gap-dense', 'size-dense');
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

  describe('a text filter', () => {
    const number = textFilter({ key: 'number', name: 'Ticket number' });
    const field = () => screen.getByRole('textbox', { name: 'Ticket number' });
    const type = (value: string) => fireEvent.change(field(), { target: { value } });
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('applies text that is still waiting when the user leaves it or it goes away', () => {
      const filter = bind(number, '');
      const { unmount } = render(<ListFilterCell {...filter} />);
      type('100');
      expect(filter.onChange).not.toHaveBeenCalled();
      fireEvent.blur(field());
      expect(filter.onChange).toHaveBeenLastCalledWith('100');
      type('1002');
      unmount();
      expect(filter.onChange).toHaveBeenLastCalledWith('1002');
      expect(filter.onChange).toHaveBeenCalledTimes(2);
    });

    it('applies nothing when nothing was typed', () => {
      const filter = bind(number, '1002');
      const { unmount } = render(<ListFilterCell {...filter} />);
      fireEvent.blur(field());
      unmount();
      expect(filter.onChange).not.toHaveBeenCalled();
    });

    it('drops text that is still waiting on Reset', () => {
      const filter = bind(number, '');
      const { rerender, unmount } = render(<ListFilterCell {...filter} resetCount={0} />);
      type('1002');
      rerender(<ListFilterCell {...filter} resetCount={1} />);
      expect(field()).toHaveValue('');
      act(() => { vi.advanceTimersByTime(1000); });
      unmount();
      expect(filter.onChange).not.toHaveBeenCalled();
    });

    it('keeps its text when the filters move behind the button', () => {
      const List = () => {
        const [value, setValue] = React.useState('');
        return (
          <ListFilterToolbar
            controller={{
              id: 'list',
              search: { placeholder: 'Search items', draft: '', setDraft: vi.fn(), flush: vi.fn() },
              filters: [{ ...bind(number, value), onChange: setValue }],
              isFiltered: value !== '',
              reset: vi.fn(),
            }}
          />
        );
      };
      rowWidth = 900;
      render(<List />);
      type('1002');
      rowWidth = 500;
      act(() => remeasure());
      expect(screen.getByText('Ticket number: 1002')).toBeInTheDocument();
      expect(toggle()).toHaveTextContent('Filters1');
      fireEvent.click(toggle()!);
      expect(field()).toHaveValue('1002');
    });
  });

  it('take a period in one control', () => {
    const period = dateRangeFilter({ key: 'period', name: 'Period' });
    expect(period.parse(['2026-01-05', '2026-02-10'])).toEqual({ from: '2026-01-05', to: '2026-02-10' });
    expect(period.parse(['', '2026-02-10'])).toEqual({ from: '', to: '2026-02-10' });
    expect(period.parse(['2026-02-31', ''])).toBeUndefined();
    expect(isListFilterActive(period, { from: '', to: '' })).toBe(false);
    const filter = bind(period, { from: '2026-01-05', to: '' });
    renderToolbar([filter]);
    const control = screen.getByRole('button', { name: /2026/ });
    expect(control).toHaveTextContent(/2026 –$/);
    fireEvent.click(control);
    fireEvent.change(screen.getByPlaceholderText('To date'), { target: { value: '02/10/2026' } });
    fireEvent.blur(screen.getByPlaceholderText('To date'));
    expect(filter.onChange).toHaveBeenLastCalledWith({ from: '2026-01-05', to: '2026-02-10' });
  });

  it('take a usual period with one click', () => {
    const lastWeek = { from: '2026-02-03', to: '2026-02-10' };
    const filter = bind(dateRangeFilter({
      key: 'period', name: 'Period', presets: [{ key: 'last-week', label: 'Last week', range: () => lastWeek }],
    }), { from: '', to: '' });
    renderToolbar([filter]);
    fireEvent.click(screen.getByRole('button', { name: 'Period' }));
    fireEvent.click(screen.getByRole('button', { name: 'Last week' }));
    expect(filter.onChange).toHaveBeenCalledWith(lastWeek);
    expect(screen.queryByRole('button', { name: 'Last week' })).not.toBeInTheDocument();
  });

  it('take a number, and say what an empty field means', () => {
    renderToolbar([bind(textFilter({ key: 'retries', name: 'Minimum retries', number: true, placeholder: 'Minimum retries: 3' }), '')]);
    const field = screen.getByRole('textbox', { name: 'Minimum retries' });
    expect(field).toHaveAttribute('placeholder', 'Minimum retries: 3');
  });

  it('take a period between two points in time', () => {
    const period = dateRangeFilter({ key: 'period', name: 'Period', time: true });
    expect(period.parse(['2026-01-05T08:30:00.000Z', ''])).toEqual({ from: '2026-01-05T08:30:00.000Z', to: '' });
    expect(period.parse(['soon', ''])).toBeUndefined();
    const filter = bind(period, { from: '2026-01-05T08:30:00.000Z', to: '' });
    renderToolbar([filter]);
    fireEvent.click(screen.getByRole('button', { name: /2026.*:30/ }));
    expect(screen.getByText('From date')).toBeInTheDocument();
    expect(screen.getByText('To date')).toBeInTheDocument();
  });

  it('turn on and off with a switch that stands beside its name', () => {
    const archived = toggleFilter({ key: 'archived', name: 'Show archived' });
    const filter = bind(archived, false);
    rowWidth = 900;
    const { unmount } = renderToolbar([filter]);
    fireEvent.click(screen.getByRole('switch', { name: 'Show archived' }));
    expect(filter.onChange).toHaveBeenCalledWith(true);
    unmount();
    rowWidth = 500;
    renderToolbar([bind(archived, true)]);
    expect(screen.getByRole('button', { name: 'Remove filter: Show archived' })).toBeInTheDocument();
  });

  it('say in the chip that a switch which starts on is off', () => {
    const previews = toggleFilter({ key: 'previews', name: 'Include previews', offText: 'Without previews' });
    rowWidth = 500;
    renderToolbar([bind(previews, false)]);
    expect(screen.getByRole('button', { name: 'Remove filter: Without previews' })).toBeInTheDocument();
  });

  it('choose several values from a menu that stays open', () => {
    const languages = multiSelectFilter({
      key: 'languages',
      name: 'Languages',
      options: [{ value: 'de', label: 'German' }, { value: 'fr', label: 'French' }],
    });
    const filter = bind(languages, ['de']);
    renderToolbar([filter]);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Languages (1)' }), { key: 'Enter' });
    expect(screen.getByRole('menuitemcheckbox', { name: 'German' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'French' }));
    expect(filter.onChange).toHaveBeenLastCalledWith(['de', 'fr']);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'German' }));
    expect(filter.onChange).toHaveBeenLastCalledWith([]);
  });

  it('counts chosen tags beside the name', () => {
    const tags = tagsFilter({ key: 'tags', name: 'Tags', tags: [] });
    renderToolbar([bind(tags, ['vip', 'new'])]);
    expect(screen.getByRole('button', { name: 'Tags (2)' })).toBeInTheDocument();
  });
});
