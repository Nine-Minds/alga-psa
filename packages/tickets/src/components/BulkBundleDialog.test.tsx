// @vitest-environment jsdom
import React, { useEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BulkBundleDialog from './BulkBundleDialog';
import { TICKET_STATUS_FILTER_ALL, shouldApplyOpenOnlyStatusFilter } from '../lib/ticketStatusFilter';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  loadByIds: vi.fn(),
  status: vi.fn(),
  closedContext: vi.fn(),
  bundle: vi.fn(),
  translate: (key: string, fallback?: string | Record<string, unknown>, options?: Record<string, unknown>) => {
    const template = typeof fallback === 'string' ? fallback
      : fallback?.[fallback.count === 1 ? 'defaultValue_one' : 'defaultValue_other'] ?? fallback?.defaultValue;
    if (typeof template !== 'string') return key;
    const values = typeof fallback === 'string' ? options : fallback;
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(values?.[name] ?? `{{${name}}}`));
  },
}));

vi.mock('../actions/optimizedTicketActions', () => ({
  fetchTicketsWithPagination: mocks.fetch,
  loadTicketListItemsByIds: mocks.loadByIds,
}));
vi.mock('../actions/ticketBundleActions', () => ({
  bundleTicketsAction: mocks.bundle,
  getBundleMasterStatusAction: mocks.status,
  getBundleMasterClosedContextAction: mocks.closedContext,
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: mocks.translate }),
}));
vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', async () => {
  const React = await import('react');
  function AsyncSearchableSelectMock({ id, onChange, loadOptions, placeholder }: {
    id: string;
    onChange: (value: string, option: { disabled?: boolean }) => void;
    loadOptions: (args: { search: string; page: number; limit: number }) => Promise<{ options: Array<{ value: string; label: string; disabled?: boolean; badge?: { text: string } }>; total: number }>;
    placeholder: string;
  }) {
    const [search, setSearch] = React.useState('');
    const [options, setOptions] = React.useState<Array<{ value: string; label: string; disabled?: boolean; badge?: { text: string } }>>([]);
    React.useEffect(() => {
      if (!search) return;
      void loadOptions({ search, page: 1, limit: 10 }).then(result => setOptions(result.options));
    }, [loadOptions, search]);
    return React.createElement('div', { id },
      React.createElement('input', { role: 'combobox', placeholder, value: search, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setSearch(event.target.value) }),
      React.createElement('ul', { role: 'listbox' }, options.map(option => React.createElement('button', {
        key: option.value,
        role: 'option',
        type: 'button',
        'aria-disabled': option.disabled,
        onClick: () => {
          if (!option.disabled) {
            onChange(option.value, option);
            setSearch('');
          }
        },
      }, option.badge?.text, ' ', option.label))),
    );
  }
  return {
    default: AsyncSearchableSelectMock,
  };
});

vi.mock('@alga-psa/ui/components/CustomSelect', async () => {
  const React = await import('react');
  function CustomSelectMock({ id, value, options, onValueChange, disabled }: {
    id: string;
    value: string;
    options: Array<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) {
    return React.createElement('select', {
      id,
      value,
      disabled,
      onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange(event.target.value),
    }, options.map(option => React.createElement('option', { key: option.value, value: option.value, label: option.label })));
  }
  return { default: CustomSelectMock };
});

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
function ticket(id: string, clientId = 'client-a', extra: Record<string, unknown> = {}) {
  return {
    ticket_id: id,
    ticket_number: id.toUpperCase(),
    title: `Ticket ${id}`,
    client_id: clientId,
    client_name: clientId,
    master_ticket_id: null,
    bundle_master_ticket_number: null,
    bundle_child_count: 0,
    ...extra,
  } as never;
}

function getElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Expected element #${id} to exist`);
  return element;
}

function renderDialog({
  initialTicketIds = ['one'],
  knownRows = [[ticket('one')]],
  onClose = vi.fn(),
  onBundled = vi.fn(),
}: {
  initialTicketIds?: string[];
  knownRows?: ReturnType<typeof ticket>[][];
  onClose?: () => void;
  onBundled?: () => void;
} = {}) {
  render(<BulkBundleDialog
    id="bundle-test"
    isOpen
    onClose={onClose}
    initialTicketIds={initialTicketIds}
    knownRows={knownRows}
    onBundled={onBundled}
  />);
  return { onClose, onBundled };
}

async function openSearch(search = 'TWO') {
  const user = userEvent.setup();
  const picker = document.getElementById('bundle-test-bundle-add-ticket-search');
  if (!picker) throw new Error('Ticket search picker was not rendered');
  const input = await screen.findByPlaceholderText('Search tickets by number or title');
  await user.clear(input);
  await user.type(input, search);
  expect(input).toHaveValue(search);
  await new Promise(resolve => setTimeout(resolve, 350));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  return input;
}

async function chooseSearchResult(name: RegExp | string) {
  const result = await screen.findByText(name);
  fireEvent.click(result);
  return result;
}

describe('BulkBundleDialog', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.loadByIds.mockReset();
    mocks.status.mockReset();
    mocks.closedContext.mockReset();
    mocks.bundle.mockReset();
    mocks.fetch.mockResolvedValue({ tickets: [], totalCount: 0 });
    mocks.loadByIds.mockImplementation(async (_filters, ids: string[]) => ({ tickets: ids.map(id => ticket(id)) }));
    mocks.status.mockResolvedValue({ masterTicketIds: [] });
    mocks.closedContext.mockResolvedValue({ isClosed: false, allowedChoices: [], hasResolutionComment: false, masterStatusName: 'Open' });
    mocks.bundle.mockResolvedValue({ success: true });
  });

  it('ignores submissions while loading the master or bundling tickets', async () => {
    let finish!: (result: { masterTicketIds: string[] }) => void;
    mocks.status.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    mocks.bundle.mockReturnValue(new Promise(() => {}));
    renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Bundle tickets' });
    await waitFor(() => expect(mocks.status).toHaveBeenCalled());
    fireEvent.submit(button.form!);
    expect(mocks.bundle).not.toHaveBeenCalled();
    finish({ masterTicketIds: [] });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.submit(button.form!);
    expect(mocks.bundle).toHaveBeenCalledTimes(1);
  });

  it('seeds initial members and resolves off-page ids', async () => {
    renderDialog({ initialTicketIds: ['one', 'off-page'], knownRows: [[ticket('one')]] });
    expect(await within(getElement('bundle-test-bundle-members')).findByText('OFF-PAGE')).toBeTruthy();
    expect(mocks.loadByIds).toHaveBeenCalledWith(expect.objectContaining({ boardFilterState: 'all' }), ['off-page']);
    expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('hydrates a closed off-page selected member with all statuses', async () => {
    const closed = ticket('closed-member', 'client-a', { is_closed: true });
    mocks.loadByIds.mockResolvedValue({ tickets: [closed] });
    renderDialog({ initialTicketIds: ['one', 'closed-member'], knownRows: [[ticket('one')]] });
    await waitFor(() => expect(mocks.loadByIds).toHaveBeenCalled());
    const filters = mocks.loadByIds.mock.calls[0][0];
    expect(filters.statusId).toBe(TICKET_STATUS_FILTER_ALL);
    expect(shouldApplyOpenOnlyStatusFilter(filters.statusId, filters.showOpenOnly)).toBe(false);
    expect(await within(getElement('bundle-test-bundle-members')).findByText('CLOSED-MEMBER')).toBeTruthy();
    expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('reports the count of selected tickets that could not be resolved', async () => {
    mocks.loadByIds.mockResolvedValue({ tickets: [] });
    renderDialog({ initialTicketIds: ['one', 'missing'], knownRows: [[ticket('one')]] });
    expect(await screen.findByText('Could not load 1 selected ticket.')).toBeTruthy();
  });

  it('adds a search result and submits the selected master and children', async () => {
    const { onBundled } = renderDialog();
    mocks.fetch.mockResolvedValue({ tickets: [ticket('two')], totalCount: 1 });
    const submit = screen.getByRole('button', { name: 'Bundle tickets' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(mocks.bundle).not.toHaveBeenCalled();
    await openSearch();
    expect(mocks.fetch).toHaveBeenCalledWith(expect.objectContaining({
      searchQuery: 'TWO',
      bundleView: 'individual',
      boardFilterState: 'all',
      showOpenOnly: false,
    }), 1, 10);
    await chooseSearchResult(/TWO – Ticket two/);
    await waitFor(() => expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Bundle tickets' }));
    await waitFor(() => expect(mocks.bundle).toHaveBeenCalledWith(expect.objectContaining({
      masterTicketId: 'one',
      childTicketIds: ['two'],
    })));
    expect(onBundled).toHaveBeenCalledOnce();
  });

  it('shows Added and in-bundle badges without allowing either result to be selected', async () => {
    renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
    mocks.fetch.mockResolvedValue({
      tickets: [
        ticket('one'),
        ticket('child', 'client-a', { master_ticket_id: 'outside-master', bundle_master_ticket_number: 'M-1' }),
      ],
      totalCount: 2,
    });
    await openSearch();
    const list = screen.getByRole('listbox');
    const addedOption = await within(list).findByRole('option', { name: /Added.*ONE – Ticket one/ });
    const bundledOption = await within(list).findByRole('option', { name: /In bundle #M-1.*CHILD – Ticket child/ });
    expect(addedOption).toHaveAttribute('aria-disabled', 'true');
    expect(bundledOption).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(addedOption);
    fireEvent.click(bundledOption);
    expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('adds a bundle master result and defaults the enabled master dropdown to it', async () => {
    mocks.fetch.mockResolvedValue({ tickets: [ticket('two', 'client-a', { bundle_child_count: 2 })], totalCount: 1 });
    mocks.status.mockImplementation(async ({ ticketIds }: { ticketIds: string[] }) => ({
      masterTicketIds: ticketIds.includes('two') ? ['two'] : [],
    }));
    renderDialog();
    await openSearch();
    const masterOption = await screen.findByRole('option', { name: /Bundle master.*TWO – Ticket two/ });
    expect(masterOption).toHaveAttribute('aria-disabled', 'false');
    await chooseSearchResult(/TWO – Ticket two/);
    await waitFor(() => expect(mocks.status).toHaveBeenLastCalledWith({ ticketIds: ['one', 'two'] }));
    const select = getElement('bundle-test-bundle-master-select') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('two'));
    expect(select).not.toBeDisabled();
    expect(Array.from(select.options).map(option => option.label)).toContain('TWO (existing master)');
    expect(screen.getByText('Master')).toBeTruthy();
  });

  describe('changing the master of an existing bundle', () => {
    const existingMaster = (ids: string[]) => mocks.status.mockImplementation(async ({ ticketIds }: { ticketIds: string[] }) => ({
      masterTicketIds: ticketIds.filter(ticketId => ids.includes(ticketId)),
    }));

    it('T004: enables the dropdown on the existing master, shows the change notice, and submits the chosen master', async () => {
      existingMaster(['one']);
      renderDialog({ initialTicketIds: ['one', 'two', 'three'], knownRows: [[ticket('one'), ticket('two'), ticket('three')]] });
      const select = getElement('bundle-test-bundle-master-select') as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('one'));
      await waitFor(() => expect(select).not.toBeDisabled());
      expect(await screen.findByText(/Choosing another ticket as the master makes that ticket the master, moves the bundle's settings \(mode, reopen on child reply\) to it, and makes the current master a child/)).toBeTruthy();
      expect(screen.queryByText(/will become the master of the bundle/)).toBeNull();

      fireEvent.change(select, { target: { value: 'three' } });
      expect(await screen.findByText('THREE will become the master of the bundle and ONE will become a child. The bundle\'s settings move to THREE.')).toBeTruthy();
      expect(getElement('bundle-test-bundle-sync-updates')).toBeDisabled();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Bundle tickets' }));
      await waitFor(() => expect(mocks.bundle).toHaveBeenCalledTimes(1));
      const submitted = mocks.bundle.mock.calls[0][0];
      expect(submitted.masterTicketId).toBe('three');
      expect([...submitted.childTicketIds].sort()).toEqual(['one', 'two']);
    });

    it('leaving the dropdown on the existing master submits it as the master', async () => {
      existingMaster(['one']);
      renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Bundle tickets' }));
      await waitFor(() => expect(mocks.bundle).toHaveBeenCalledWith(expect.objectContaining({ masterTicketId: 'one', childTicketIds: ['two'] })));
    });

    it('asks the closed-master question about the chosen master and blocks a closed/open mismatch', async () => {
      existingMaster(['one']);
      mocks.closedContext.mockImplementation(async ({ masterTicketId }: { masterTicketId: string }) => ({
        isClosed: masterTicketId === 'two',
        allowedChoices: masterTicketId === 'two' ? ['keep_closed'] : [],
        hasResolutionComment: false,
        masterStatusName: masterTicketId === 'two' ? 'Closed' : 'Open',
      }));
      renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
      const select = getElement('bundle-test-bundle-master-select') as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('one'));
      expect(screen.queryByText("This bundle's master is closed")).toBeNull();
      fireEvent.change(select, { target: { value: 'two' } });
      expect(await screen.findByText(/must both be open or both be closed/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeDisabled();
    });

    it('offers the chosen master\'s closed-master choices, not the existing master\'s', async () => {
      // Existing master 'one' is on a board that forbids open children under a closed master. The
      // server applies the chosen master's policy, so keep_closed (allowed for 'two') is offered.
      existingMaster(['one']);
      mocks.closedContext.mockImplementation(async ({ masterTicketId }: { masterTicketId: string }) => ({
        isClosed: true,
        allowedChoices: masterTicketId === 'one'
          ? ['apply_resolution', 'reopen_master']
          : ['keep_closed', 'apply_resolution', 'reopen_master'],
        hasResolutionComment: false,
        masterStatusName: 'Closed',
      }));
      mocks.bundle.mockResolvedValue({ masterTicketId: 'two', childTicketIds: ['one'] });
      renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
      const select = getElement('bundle-test-bundle-master-select') as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('one'));
      fireEvent.change(select, { target: { value: 'two' } });

      // keep_closed is offered for the chosen master although the existing master's board forbids it.
      await waitFor(() => expect(getElement('bundle-test-bundle-closed-master-keep_closed')).toBeTruthy());
      fireEvent.click(getElement('bundle-test-bundle-closed-master-keep_closed'));
      expect(getElement('bundle-test-bundle-closed-master-keep_closed')).toBeChecked();

      fireEvent.click(screen.getByRole('button', { name: 'Bundle tickets' }));
      await waitFor(() => expect(mocks.bundle).toHaveBeenCalledWith(expect.objectContaining({
        masterTicketId: 'two',
        onClosedMaster: 'keep_closed',
      })));
    });

    it('names the chosen master\'s closed status for apply_resolution, not the existing master\'s', async () => {
      existingMaster(['one']);
      mocks.closedContext.mockImplementation(async ({ masterTicketId }: { masterTicketId: string }) => ({
        isClosed: true,
        allowedChoices: ['apply_resolution', 'reopen_master'],
        hasResolutionComment: false,
        masterStatusName: masterTicketId === 'one' ? 'Existing Closed' : 'Chosen Closed',
      }));
      mocks.bundle.mockResolvedValue({ masterTicketId: 'two', childTicketIds: ['one'] });
      renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
      const select = getElement('bundle-test-bundle-master-select') as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('one'));
      fireEvent.change(select, { target: { value: 'two' } });

      await waitFor(() => expect(getElement('bundle-test-bundle-closed-master-apply_resolution')).toBeChecked());
      expect(screen.getAllByText(/Chosen Closed/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/Existing Closed/)).toBeNull();
    });

    it('keeps the dropdown disabled with two existing masters', async () => {
      existingMaster(['one', 'two']);
      renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
      expect(await screen.findByText(/Multiple selected tickets are already bundle masters/)).toBeTruthy();
      expect(getElement('bundle-test-bundle-master-select')).toBeDisabled();
    });
  });

  it('shows closed status for a selectable closed result', async () => {
    const closed = ticket('closed', 'client-a', { is_closed: true });
    mocks.fetch.mockResolvedValue({ tickets: [closed], totalCount: 1 });
    mocks.closedContext.mockImplementation(async ({ masterTicketId }: { masterTicketId: string }) => ({
      isClosed: masterTicketId === 'closed',
      allowedChoices: masterTicketId === 'closed' ? ['keep_closed'] : [],
      hasResolutionComment: false,
      masterStatusName: masterTicketId === 'closed' ? 'Closed' : 'Open',
    }));
    renderDialog();
    await openSearch();
    const filters = mocks.fetch.mock.calls.at(-1)?.[0];
    expect(filters.statusId).toBe(TICKET_STATUS_FILTER_ALL);
    expect(shouldApplyOpenOnlyStatusFilter(filters.statusId, filters.showOpenOnly)).toBe(false);
    const closedOption = await screen.findByRole('option', { name: /Closed.*CLOSED – Ticket closed/ });
    expect(closedOption).toHaveAttribute('aria-disabled', 'false');
    await chooseSearchResult(/CLOSED – Ticket closed/);
    await waitFor(() => expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(2));
    fireEvent.click(getElement('bundle-test-bundle-member-remove-one'));
    expect(await screen.findByText("This bundle's master is closed")).toBeTruthy();
    expect(screen.getByText('Add and keep master closed')).toBeTruthy();
  });

  it('blocks confirm when two existing masters are present', async () => {
    mocks.status.mockResolvedValue({ masterTicketIds: ['one', 'two'] });
    renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
    expect(await screen.findByText(/Multiple selected tickets are already bundle masters/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: 'Bundle tickets' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(mocks.bundle).not.toHaveBeenCalled();
  });

  it('clears the multiple-masters error once only one existing master remains', async () => {
    mocks.status.mockImplementation(async ({ ticketIds }: { ticketIds: string[] }) => ({
      masterTicketIds: ticketIds.filter(ticketId => ticketId === 'one' || ticketId === 'two'),
    }));
    renderDialog({ initialTicketIds: ['one', 'two', 'three'], knownRows: [[ticket('one'), ticket('two'), ticket('three')]] });
    expect(await screen.findByText(/Multiple selected tickets are already bundle masters/)).toBeTruthy();
    fireEvent.click(getElement('bundle-test-bundle-member-remove-two'));
    expect(await screen.findByText(/Choosing another ticket as the master/)).toBeTruthy();
    expect(screen.queryByText(/Multiple selected tickets are already bundle masters/)).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled());
  });

  it('removes a member and reassigns master to the first remaining member', async () => {
    renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
    await waitFor(() => expect(mocks.status).toHaveBeenCalled());
    fireEvent.click(getElement('bundle-test-bundle-member-remove-one'));
    const members = getElement('bundle-test-bundle-members');
    expect(within(members).getAllByRole('listitem')).toHaveLength(1);
    expect(within(members).getByText('TWO').closest('li')).toHaveTextContent('Master');
  });

  it('clears the existing-master notice when that member is removed', async () => {
    mocks.status.mockImplementation(async ({ ticketIds }: { ticketIds: string[] }) => ({
      masterTicketIds: ticketIds.includes('one') ? ['one'] : [],
    }));
    renderDialog({ initialTicketIds: ['one', 'two'], knownRows: [[ticket('one'), ticket('two')]] });
    expect(await screen.findByText(/Choosing another ticket as the master/)).toBeTruthy();
    fireEvent.click(getElement('bundle-test-bundle-member-remove-one'));
    await waitFor(() => expect(screen.queryByText(/Choosing another ticket as the master/)).toBeNull());
    expect(within(getElement('bundle-test-bundle-members')).getAllByRole('listitem')).toHaveLength(1);
  });

  it('requires two members before submitting', async () => {
    renderDialog();
    await waitFor(() => expect(mocks.status).toHaveBeenCalled());
    const submit = screen.getByRole('button', { name: 'Bundle tickets' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(mocks.bundle).not.toHaveBeenCalled();
    expect(screen.getByText('Add at least one more ticket to bundle.')).toBeTruthy();
  });

  it('asks before bundling when a searched ticket adds a second client', async () => {
    mocks.fetch.mockResolvedValue({ tickets: [ticket('two', 'client-b')], totalCount: 1 });
    renderDialog();
    await openSearch();
    await chooseSearchResult(/TWO – Ticket two/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bundle tickets' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Bundle tickets' }));
    expect((await screen.findAllByText('This bundle includes tickets from multiple clients. Confirm that you want to proceed.')).length).toBeGreaterThan(0);
    expect(mocks.bundle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Proceed' }));
    await waitFor(() => expect(mocks.bundle).toHaveBeenCalledOnce());
  });

  it('includes off-page resolved clients in the multi-client confirmation', async () => {
    mocks.loadByIds.mockResolvedValue({ tickets: [ticket('off-page', 'client-b')] });
    renderDialog({ initialTicketIds: ['one', 'off-page'], knownRows: [[ticket('one')]] });
    await within(getElement('bundle-test-bundle-members')).findByText('OFF-PAGE');
    const confirmButton = screen.getByRole('button', { name: 'Bundle tickets' });
    await waitFor(() => expect(confirmButton).toBeEnabled());
    fireEvent.click(confirmButton);
    expect((await screen.findAllByText('This bundle includes tickets from multiple clients. Confirm that you want to proceed.')).length).toBeGreaterThan(0);
    expect(mocks.bundle).not.toHaveBeenCalled();
  });

  it('shows a newly added result as Added on a subsequent search', async () => {
    mocks.fetch.mockResolvedValue({ tickets: [ticket('two')], totalCount: 1 });
    renderDialog();
    await openSearch();
    await chooseSearchResult(/TWO – Ticket two/);
    await openSearch();
    const addedOption = await screen.findByRole('option', { name: /Added.*TWO – Ticket two/ });
    expect(addedOption).toHaveAttribute('aria-disabled', 'true');
  });

  it('cancel closes without bundling or changing list-selection callbacks', async () => {
    const { onClose, onBundled } = renderDialog();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onBundled).not.toHaveBeenCalled();
    expect(mocks.bundle).not.toHaveBeenCalled();
  });
});
