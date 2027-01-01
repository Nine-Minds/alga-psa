/** @vitest-environment jsdom */

import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ClientPicker } from './ClientPicker';
import { AsyncClientPicker, type PickerClientOption } from './AsyncClientPicker';
import { ClientTagsProvider } from '../context/ClientTagsContext';
import { ClientPickerSearchProvider } from '../context/ClientPickerSearchContext';

vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (info: any) => ({ automationIdProps: { id: info.id }, updateMetadata: vi.fn() }),
}));
vi.mock('./CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, customStyles }: any) => (
    <select
      data-testid={id}
      data-content-class={customStyles?.content ?? ''}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {options.map((o: any) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('./tags/TagFilter', () => ({
  TagFilter: ({ id, tags, onToggleTag }: any) => (
    <div data-testid={id}>
      {tags.map((t: any) => (
        <button key={t.tag_text} onClick={() => onToggleTag(t.tag_text)}>{`tag:${t.tag_text}`}</button>
      ))}
    </div>
  ),
}));
vi.mock('./ClientAvatar', () => ({
  default: ({ clientName, size }: any) => <span data-testid="avatar" data-size={size}>{clientName[0]}</span>,
}));

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const mk = (n: number, prefix = 'Client'): PickerClientOption[] =>
  Array.from({ length: n }, (_, i) => ({
    client_id: `${prefix}-${i}`,
    client_name: `${prefix} ${i}`,
    client_type: 'company',
    is_inactive: false,
    logoUrl: null,
  }));

const open = () => fireEvent.click(screen.getByRole('combobox'));

describe('AsyncClientPicker', () => {
  const fetchClientTags = vi.fn(async () => []);
  const fetchClientTagOptions = vi.fn(async () => [
    { tag_id: 't1', tag_text: 'vip', tagged_id: '', tagged_type: 'client' as const },
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderPicker = (props: Partial<React.ComponentProps<typeof AsyncClientPicker>> & { searchClients: any }) =>
    render(
      <ClientTagsProvider value={{ fetchClientTags, fetchClientTagOptions }}>
        <AsyncClientPicker id="cp" onSelect={vi.fn()} selectedClientId={null} debounceMs={0} {...(props as any)} />
      </ClientTagsProvider>
    );

  it('opens with one small page-0 query and no all-ids tag fetch', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(3), total: 3 }));
    renderPicker({ searchClients });
    open();
    await screen.findByText('Client 0');
    expect(searchClients).toHaveBeenCalledTimes(1);
    const args = searchClients.mock.calls[0][0] as any;
    expect(args.page).toBe(0);
    expect(args.pageSize).toBeGreaterThanOrEqual(25);
    expect(args.pageSize).toBeLessThanOrEqual(50);
    expect(args.ids).toBeUndefined();
    expect(fetchClientTags).not.toHaveBeenCalled();
  });

  it('debounces typing and searches on the server', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    renderPicker({ searchClients, debounceMs: 80 });
    open();
    await waitFor(() => expect(searchClients).toHaveBeenCalledTimes(1));
    const input = screen.getByPlaceholderText('Search clients...');
    fireEvent.change(input, { target: { value: 'a' } });
    fireEvent.change(input, { target: { value: 'ac' } });
    expect(searchClients).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(searchClients).toHaveBeenCalledTimes(2));
    expect(searchClients.mock.calls[1][0]).toMatchObject({ search: 'ac', page: 0 });
  });

  it('loads the next page and appends results', async () => {
    const searchClients = vi.fn(async (p: any) =>
      p.page === 0 ? { clients: mk(25), total: 30 } : { clients: mk(5, 'More'), total: 30 }
    );
    renderPicker({ searchClients });
    open();
    await screen.findByText('Client 24');
    const list = screen.getByRole('listbox');
    const scrollEl = list;
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(scrollEl, 'scrollTop', { value: 700, configurable: true });
    fireEvent.scroll(scrollEl);
    await screen.findByText('More 4');
    expect(searchClients.mock.calls[1][0]).toMatchObject({ page: 1 });
    expect(screen.getByText('Client 0')).toBeTruthy();
  });

  it('hydrates a selected value that is not on the loaded page, once', async () => {
    const searchClients = vi.fn(async (p: any) =>
      p.ids ? { clients: [{ client_id: 'far', client_name: 'Far Away Co', client_type: 'company' }], total: 1 } : { clients: mk(2), total: 2 }
    );
    const { rerender } = renderPicker({ searchClients, selectedClientId: 'far' });
    await screen.findByText('Far Away Co');
    expect(searchClients).toHaveBeenCalledTimes(1);
    expect(searchClients).toHaveBeenCalledWith({ ids: ['far'] });
    rerender(
      <ClientTagsProvider value={{ fetchClientTags, fetchClientTagOptions }}>
        <AsyncClientPicker id="cp" onSelect={vi.fn()} selectedClientId="far" searchClients={searchClients} debounceMs={0} className="x" />
      </ClientTagsProvider>
    );
    expect(searchClients).toHaveBeenCalledTimes(1);
  });

  it('renders disabled clients with the tooltip and blocks selection', async () => {
    const onSelect = vi.fn();
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(2), total: 2 }));
    renderPicker({ searchClients, onSelect, disabledClientIds: new Set(['Client-0']), disabledTooltip: 'Has contract' });
    open();
    const label = await screen.findByText('Client 0');
    const item = label.closest('[aria-disabled="true"]') as HTMLElement;
    expect(item).not.toBeNull();
    expect(item.getAttribute('title')).toBe('Has contract');
    expect(screen.getByText('Has contract')).toBeTruthy();
    fireEvent.click(label);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Client 1'));
    expect(onSelect).toHaveBeenCalledWith('Client-1');
  });

  it('passes status/type/tag filters to the action and resets to page 0', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(2), total: 2 }));
    renderPicker({ searchClients, excludeIds: ['skip'] });
    open();
    await screen.findByText('Client 0');
    expect(searchClients.mock.calls[0][0]).toMatchObject({ status: 'active', clientType: 'all', excludeIds: ['skip'] });

    fireEvent.change(screen.getByTestId('cp-state-filter'), { target: { value: 'inactive' } });
    await waitFor(() => expect(searchClients).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByTestId('cp-type-filter'), { target: { value: 'individual' } });
    await waitFor(() => expect(searchClients).toHaveBeenCalledTimes(3));
    fireEvent.click(await screen.findByText('tag:vip'));
    await waitFor(() => expect(searchClients).toHaveBeenCalledTimes(4));
    expect(searchClients.mock.calls[3][0]).toMatchObject({ status: 'inactive', clientType: 'individual', tags: ['vip'], page: 0 });
    expect(fetchClientTags).not.toHaveBeenCalled();
  });

  it('opens a panel wider than a narrow trigger, with filter lists stacked above it', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(2), total: 2 }));
    renderPicker({ searchClients });
    open();
    await screen.findByText('Client 0');

    // jsdom lays the trigger out at 0px wide, the narrowest possible filter-bar trigger.
    const panel = screen.getByPlaceholderText('Search clients...').closest('[class*="z-["]') as HTMLElement;
    const zIndexOf = (className: string) => Number(/z-\[(\d+)\]/.exec(className)?.[1]);
    expect(panel.style.width).toBe('360px');
    for (const filterId of ['cp-state-filter', 'cp-type-filter']) {
      const contentClass = screen.getByTestId(filterId).getAttribute('data-content-class') ?? '';
      expect(zIndexOf(contentClass)).toBeGreaterThan(zIndexOf(panel.className));
    }
  });

  it('lets the filter selects shrink so the tag filter is never clipped by the panel', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    renderPicker({ searchClients });
    open();
    const tagTrigger = await screen.findByText('tag:vip');
    const filterRow = tagTrigger.closest('div.flex.items-center') as HTMLElement;

    for (const filterId of ['cp-state-filter', 'cp-type-filter']) {
      const wrapper = screen.getByTestId(filterId).closest('div[class]') as HTMLElement;
      expect(wrapper.className).toContain('flex-1');
      expect(wrapper.className).toContain('min-w-0');
    }
    const tagWrapper = [...filterRow.children].at(-1) as HTMLElement;
    expect(tagWrapper.className).toContain('shrink-0');
  });

  it('does not refetch when a new but equal disabled Set / tooltip arrives while open', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(2), total: 2 }));
    const ui = (set: Set<string>, tip: string) => (
      <ClientTagsProvider value={{ fetchClientTags, fetchClientTagOptions }}>
        <AsyncClientPicker id="cp" onSelect={vi.fn()} selectedClientId={null} debounceMs={0}
          searchClients={searchClients} disabledClientIds={set} disabledTooltip={tip} />
      </ClientTagsProvider>
    );
    const { rerender } = render(ui(new Set(['Client-0']), 'A'));
    open();
    await screen.findByText('Client 0');
    expect(searchClients).toHaveBeenCalledTimes(1);
    rerender(ui(new Set(['Client-0']), 'B'));
    rerender(ui(new Set(['Client-0']), 'B'));
    await new Promise((r) => setTimeout(r, 50));
    expect(searchClients).toHaveBeenCalledTimes(1);
  });

  it('exposes the trigger as `${id}-trigger`', () => {
    renderPicker({ searchClients: vi.fn(async (_p?: any) => ({ clients: [], total: 0 })) });
    expect(screen.getByRole('combobox').getAttribute('id')).toBe('cp-trigger');
  });

  it('keeps `${id}-option-${clientId}` in the DOM and clickable', async () => {
    const onSelect = vi.fn();
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(2), total: 2 }));
    renderPicker({ id: 'client-picker', searchClients, onSelect });
    open();
    await screen.findByText('Client 1');
    const option = document.querySelector('#client-picker-option-Client-1') as HTMLElement;
    expect(option).not.toBeNull();
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith('Client-1');
  });

  it('does not fetch when filters change while closed', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    const ui = (state: 'active' | 'all') => (
      <AsyncClientPicker id="cp" onSelect={vi.fn()} selectedClientId={null} debounceMs={0}
        searchClients={searchClients} filterState={state} />
    );
    const { rerender } = render(ui('active'));
    rerender(ui('all'));
    await new Promise((r) => setTimeout(r, 50));
    expect(searchClients).not.toHaveBeenCalled();
    open();
    await screen.findByText('Client 0');
    expect(searchClients).toHaveBeenCalledTimes(1);
    expect(searchClients.mock.calls[0][0]).toMatchObject({ status: 'all' });
  });

  it('renders the add-new footer and fires onAddNew', async () => {
    const onAddNew = vi.fn();
    renderPicker({ searchClients: vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 })), onAddNew });
    open();
    fireEvent.click(await screen.findByText('New client'));
    expect(onAddNew).toHaveBeenCalledTimes(1);
  });
});

describe('ClientPicker', () => {
  it('delegates to async mode when searchClients is given', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    render(<ClientPicker id="cp2" searchClients={searchClients} onSelect={vi.fn()} selectedClientId={null} />);
    open();
    await screen.findByText('Client 0');
    expect(searchClients).toHaveBeenCalled();
  });

  it('keeps unavailable selections out of the UI and displays a newly selected visible client', async () => {
    const unavailable = 'private-client-id';
    const visible = mk(1);
    const searchClients = vi.fn(async ({ ids, search }: { ids?: string[]; search?: string }) =>
      ids?.includes(unavailable) || search ? { clients: [], total: 0 } : { clients: visible, total: 1 }
    );

    function Picker() {
      const [selected, setSelected] = React.useState<string | null>(unavailable);
      return <ClientPicker id="restricted-picker" searchClients={searchClients} onSelect={setSelected} selectedClientId={selected} />;
    }

    await act(async () => { render(<Picker />); });
    expect(searchClients).toHaveBeenCalledWith({ ids: [unavailable] });
    expect(screen.getByRole('combobox').textContent).toBe('Select client');
    open();
    const list = within(screen.getByRole('listbox'));
    const options = await list.findAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain(visible[0].client_name);
    fireEvent.change(screen.getByPlaceholderText('Search clients...'), { target: { value: 'restricted' } });
    await screen.findByText('No clients found.');
    expect(within(screen.getByRole('listbox')).queryAllByRole('option')).toHaveLength(0);
    expect(document.body.textContent).not.toContain(unavailable);
    fireEvent.change(screen.getByPlaceholderText('Search clients...'), { target: { value: '' } });
    fireEvent.click(await within(screen.getByRole('listbox')).findByRole('option'));
    await waitFor(() => expect(screen.getByRole('combobox').textContent).toContain(visible[0].client_name));
  });

  it('keeps the deprecated in-memory clients prop working, with tags only for the given ids', async () => {
    const fetchClientTags = vi.fn(async () => []);
    const onSelect = vi.fn();
    const clients = [
      { client_id: 'a', client_name: 'Alpha', client_type: 'company', is_inactive: false },
      { client_id: 'b', client_name: 'Beta', client_type: 'company', is_inactive: false },
    ] as any;
    render(
      <ClientTagsProvider value={{ fetchClientTags }}>
        <ClientPicker id="cp3" clients={clients} onSelect={onSelect} selectedClientId="a" />
      </ClientTagsProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }));
    fireEvent.change(screen.getByPlaceholderText('Search clients...'), { target: { value: 'bet' } });
    expect(screen.queryByText('Alpha', { selector: 'div' })).toBeNull();
    fireEvent.click(screen.getByText('Beta'));
    expect(onSelect).toHaveBeenCalledWith('b');
    await waitFor(() => expect(fetchClientTags).toHaveBeenCalledWith(['a', 'b']));
  });

  it('preserves company and individual type filters for projected in-memory client options', async () => {
    const clients: NonNullable<React.ComponentProps<typeof ClientPicker>['clients']> = [
      { client_id: 'company-1', client_name: 'Acme', client_type: 'company', is_inactive: false },
      { client_id: 'individual-1', client_name: 'Ada Lovelace', client_type: 'individual', is_inactive: false },
    ];
    render(<ClientPicker id="typed" clients={clients} onSelect={vi.fn()} selectedClientId={null} />);
    fireEvent.click(screen.getByRole('button', { name: /Select client/ }));
    // Labels, not the stored codes.
    expect(screen.getByText('Company')).toBeTruthy();
    expect(screen.getByText('Individual')).toBeTruthy();

    fireEvent.change(screen.getByTestId('typed-type-filter'), { target: { value: 'company' } });
    expect(screen.getByText('Acme')).toBeTruthy();
    expect(screen.queryByText('Ada Lovelace')).toBeNull();

    fireEvent.change(screen.getByTestId('typed-type-filter'), { target: { value: 'individual' } });
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.queryByText('Acme')).toBeNull();
  });

  it('is async by default (no clients prop) and uses the context searcher', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    render(
      <ClientPickerSearchProvider value={{ searchClients }}>
        <ClientPicker id="cp4" onSelect={vi.fn()} selectedClientId={null} />
      </ClientPickerSearchProvider>
    );
    open();
    await screen.findByText('Client 0');
    expect(searchClients).toHaveBeenCalled();
  });

  it('prefers an explicit searchClients prop over the context searcher', async () => {
    const fromContext = vi.fn(async (_p?: any) => ({ clients: mk(1, 'Ctx'), total: 1 }));
    const fromProp = vi.fn(async (_p?: any) => ({ clients: mk(1, 'Prop'), total: 1 }));
    render(
      <ClientPickerSearchProvider value={{ searchClients: fromContext }}>
        <ClientPicker id="cp5" searchClients={fromProp} onSelect={vi.fn()} selectedClientId={null} />
      </ClientPickerSearchProvider>
    );
    open();
    await screen.findByText('Prop 0');
    expect(fromContext).not.toHaveBeenCalled();
  });

  it('forwards fitContent and the trigger props into async mode', async () => {
    const searchClients = vi.fn(async (_p?: any) => ({ clients: mk(1), total: 1 }));
    render(
      <ClientPicker
        id="cp7"
        searchClients={searchClients}
        onSelect={vi.fn()}
        selectedClientId={null}
        fitContent
        triggerVariant="ghost"
        triggerSize="sm"
        triggerButtonClassName="pl-0 text-left"
      />
    );
    const trigger = screen.getByRole('combobox');
    expect(trigger.className).toContain('w-auto');
    expect(trigger.className).not.toContain('w-full');
    expect(trigger.className).toContain('pl-0');
    expect(trigger.className).toContain('text-left');
    // size="sm", and variant="ghost" instead of the outline default.
    expect(trigger.className).toContain('h-control-sm');
    expect(trigger.className).not.toContain('border-[rgb(var(--color-border-400))]');
    expect(trigger.getAttribute('data-automation-type')).toBe('picker');
    // fitContent shrinks the wrapper too, otherwise the row still reserves full width.
    expect(document.getElementById('cp7')?.className).toContain('inline-block');
  });

  it.each([
    ['async', { searchClients: vi.fn(async () => ({ clients: mk(1), total: 1 })) }],
    ['in-memory', { clients: mk(1) as any }],
  ])('keeps the %s trigger as tall as a field once a client is selected', async (_mode, source) => {
    render(<ClientPicker id="cp8" {...source} onSelect={vi.fn()} selectedClientId="Client-0" />);
    const trigger = document.getElementById('cp8-trigger')!;
    // 24px picture + 4px padding + 2px border. The height is a minimum, so a larger picture would stretch it.
    expect((await within(trigger).findByTestId('avatar')).dataset.size).toBe('xs');
    expect(trigger.className.split(/\s+/)).toContain('py-0.5');
    expect(trigger.className.split(/\s+/)).not.toContain('py-1');
    // On the text baseline the picture makes the box 1.8px taller, and a button in the same row drops by that much.
    expect(trigger.className.split(/\s+/)).toContain('align-middle');
  });

  it('logs an error and renders an empty in-memory picker when no searcher is available', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ClientPicker id="cp6" onSelect={vi.fn()} selectedClientId={null} />);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('No client searcher'));
    error.mockRestore();
  });
});
