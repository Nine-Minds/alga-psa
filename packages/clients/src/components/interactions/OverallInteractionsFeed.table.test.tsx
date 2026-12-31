// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getInteractionsPage: vi.fn(),
  getAllInteractionTypes: vi.fn(),
  getInteractionStatuses: vi.fn(),
  getUserAvatarUrlsBatchAction: vi.fn(),
  openDrawer: vi.fn(),
  openClientDrawer: vi.fn(),
  openContactDrawer: vi.fn(),
  tableProps: null as Record<string, any> | null,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/clients/actions', () => ({
  getInteractionsPage: mocks.getInteractionsPage,
  getAllInteractionTypes: mocks.getAllInteractionTypes,
  getInteractionStatuses: mocks.getInteractionStatuses,
  getClientById: vi.fn(),
}));

// The page's logos come from a by-id lookup through the picker search, never a tenant client list.
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: async () => ({ clients: [{ client_id: 'client-1', client_name: 'Emerald City', logoUrl: '/client-logo.png' }], total: 1 }),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: mocks.openDrawer }),
  useClientDrawer: () => ({ openClientDrawer: mocks.openClientDrawer }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: mocks.getUserAvatarUrlsBatchAction,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown> & { defaultValue?: string }) => {
    let value = options?.defaultValue ?? key;
    for (const [name, replacement] of Object.entries(options ?? {})) {
      value = value.replace(`{{${name}}}`, String(replacement));
    }
    return value;
  };
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: (date: Date) => date.toISOString() }) };
});
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { containerClassName?: string }) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: (props: Record<string, any>) => {
    mocks.tableProps = props;
    return (
      <div data-testid="interaction-data-table">
        {props.data.map((row: { title?: string }) => <span key={row.title}>{row.title}</span>)}
        {props.hasMorePages && <button onClick={() => props.onPageChange(props.currentPage + 1)}>Next</button>}
        {props.currentPage > 1 && <button onClick={() => props.onPageChange(props.currentPage - 1)}>Previous</button>}
        <button onClick={() => props.onPageChange(2)}>Page 2</button>
      </div>
    );
  },
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id }: { id?: string }) => <div id={id} />,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => <div /> }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => <div /> }));
vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({ DateTimePicker: ({ id }: { id?: string }) => <div id={id} /> }));
vi.mock('@alga-psa/ui/components/InteractionIcon', () => ({ default: () => <span /> }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => <div /> }));
vi.mock('@alga-psa/ui/components/ClientAvatar', () => ({ default: () => <span data-testid="client-avatar" /> }));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ default: () => <span data-testid="contact-avatar" /> }));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ default: () => <span data-testid="user-avatar" /> }));
vi.mock('./InteractionDetails', () => ({ default: () => <div /> }));
vi.mock('./QuickAddInteraction', () => ({
  QuickAddInteraction: ({ isOpen }: { isOpen: boolean }) => isOpen
    ? <div data-testid="quick-add-interaction" />
    : null,
}));
vi.mock('../clients/ClientQuickView', () => ({ default: () => <div /> }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('../contacts/bento/useContactQuickViewDrawer', () => ({
  useContactQuickViewDrawer: () => mocks.openContactDrawer,
}));

import OverallInteractionsFeed from './OverallInteractionsFeed';

const interaction = {
  interaction_id: 'interaction-1',
  type_id: 'type-1',
  type_name: 'note',
  contact_name_id: 'contact-1',
  contact_name: 'Dorothy Gale',
  client_id: 'client-1',
  client_name: 'Emerald City',
  user_id: 'user-1',
  user_name: 'Agent',
  ticket_id: null,
  title: 'Follow up',
  interaction_date: new Date('2026-08-25T12:00:00.000Z'),
  duration: null,
  tenant: 'tenant-1',
  status_id: 'status-1',
  status_name: 'In Progress',
  is_status_closed: false,
};

const users = [{
  user_id: 'user-1',
  username: 'agent',
  first_name: 'Dorothy',
  last_name: 'Agent',
  email: 'dorothy@example.com',
  is_inactive: false,
  tenant: 'tenant-1',
  user_type: 'internal' as const,
}];

const contacts = [{
  contact_name_id: 'contact-1',
  full_name: 'Dorothy Gale',
  client_id: 'client-1',
  phone_numbers: [],
  email: 'dorothy@example.com',
  role: null,
  notes: null,
  is_inactive: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  tenant: 'tenant-1',
  avatarUrl: '/contact-avatar.png',
}];

const clients = [{
  client_id: 'client-1',
  client_name: 'Emerald City',
  url: '',
  is_inactive: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  billing_cycle: 'monthly' as const,
  is_tax_exempt: false,
  tenant: 'tenant-1',
  logoUrl: '/client-logo.png',
}];

describe('OverallInteractionsFeed table', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mocks.tableProps = null;
    mocks.getInteractionsPage.mockReset().mockResolvedValue({
      interactions: [interaction],
      total: 42,
      totalExact: true,
      page: 1,
      pageSize: 10,
    });
    mocks.getAllInteractionTypes.mockReset().mockResolvedValue([]);
    mocks.getInteractionStatuses.mockReset().mockResolvedValue([]);
    mocks.getUserAvatarUrlsBatchAction.mockReset().mockResolvedValue(new Map([
      ['user-1', '/user-avatar.png'],
    ]));
    mocks.openDrawer.mockReset();
    mocks.openClientDrawer.mockReset();
    mocks.openContactDrawer.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it('uses DataTable pagination and resets to page one for debounced search', async () => {
    render(<OverallInteractionsFeed users={[]} contacts={[]} />);

    expect(await screen.findByTestId('interaction-data-table')).toBeTruthy();
    expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      page: 1,
      pageSize: 10,
    }));
    expect(mocks.tableProps).toMatchObject({
      pagination: true,
      currentPage: 1,
      pageSize: 10,
      totalItems: 42,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2, pageSize: 10 }),
    ));

    fireEvent.change(screen.getByPlaceholderText('Search interactions'), {
      target: { value: 'urgent' },
    });
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'urgent', page: 1, pageSize: 10 }),
    ));
  });

  it('marks a bounded total as inexact for DataTable pagination', async () => {
    mocks.getInteractionsPage.mockResolvedValue({
      interactions: [interaction],
      total: 100,
      totalExact: false,
      page: 1,
      pageSize: 10,
      nextCursor: 'sealed-cursor-1',
      hasMore: true,
    });

    render(<OverallInteractionsFeed users={[]} contacts={[]} />);
    await screen.findByTestId('interaction-data-table');

    expect(mocks.tableProps).toMatchObject({ totalItems: 100, totalItemsExact: false, hasMorePages: true });
  });

  it('continues an empty bounded search window and returns from a terminal empty page', async () => {
    const continuation = 'sealed-cursor-1';
    const nextContinuation = 'sealed-cursor-2';
    mocks.getInteractionsPage.mockImplementation(({ search, page }: { search?: string; page: number }) => {
      if (search !== 'needle') {
        return Promise.resolve({ interactions: [], total: 0, totalExact: true, page, pageSize: 10 });
      }
      if (page === 1) {
        return Promise.resolve({
          interactions: [], total: 100, totalExact: false, page, pageSize: 10,
          nextCursor: continuation, hasMore: true,
        });
      }
      if (page === 2) {
        return Promise.resolve({
          interactions: [interaction], total: 100, totalExact: false, page, pageSize: 10,
          nextCursor: nextContinuation, hasMore: true,
        });
      }
      return Promise.resolve({
        interactions: [], total: 100, totalExact: false, page, pageSize: 10,
        nextCursor: null, hasMore: false,
      });
    });

    render(<OverallInteractionsFeed users={[]} contacts={[]} />);
    fireEvent.change(screen.getByPlaceholderText('Search interactions'), { target: { value: 'needle' } });
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      search: 'needle', page: 1,
    })));
    expect(screen.getByTestId('interaction-data-table')).toBeTruthy();
    expect(screen.getByText('More interactions remain to search.')).toBeTruthy();
    expect(mocks.tableProps).toMatchObject({
      totalItemsExact: false,
      hasMorePages: true,
      currentPage: 1,
    });
    expect(screen.getByRole('button', { name: 'Next' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      search: 'needle', page: 2, cursor: continuation,
    })));
    expect(await screen.findByText('Follow up')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      search: 'needle', page: 3, cursor: nextContinuation,
    })));
    expect(screen.getByText('No interactions match these filters.')).toBeTruthy();
    expect(screen.queryByText('More interactions remain to search.')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Previous' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      search: 'needle', page: 2, cursor: continuation,
    })));
    expect(await screen.findByText('Follow up')).toBeTruthy();
  });

  it('puts every filter in the row and offers Reset only while one is active', async () => {
    render(<OverallInteractionsFeed users={[]} contacts={[]} />);
    await screen.findByTestId('interaction-data-table');

    const filters = Array.from(document.querySelectorAll('[data-list-filter]'), (cell) => cell.getAttribute('data-list-filter'));
    expect(filters).toEqual(['typeId', 'userId', 'clientId', 'contactId', 'statusId', 'date']);
    expect(document.getElementById('overall-interactions-reset')).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Search interactions'), { target: { value: 'urgent' } });
    await waitFor(() => expect(document.getElementById('overall-interactions-reset')).toBeEnabled());
    fireEvent.click(document.getElementById('overall-interactions-reset')!);
    expect(screen.getByPlaceholderText('Search interactions')).toHaveValue('');
  });

  it('loads what the address asks for, times included', async () => {
    window.history.replaceState(null, '', '/?clientId=client-1&statusId=status-1&date=2026-08-01T10%3A00%3A00.000Z&date=');
    render(<OverallInteractionsFeed users={[]} contacts={[]} />);
    await waitFor(() => expect(mocks.getInteractionsPage).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1',
      statusId: 'status-1',
      dateFrom: new Date('2026-08-01T10:00:00.000Z'),
      dateTo: undefined,
    })));
  });

  it('restores the New interaction action and opens the standalone quick-add dialog', async () => {
    render(<OverallInteractionsFeed users={[]} contacts={[]} />);
    await screen.findByTestId('interaction-data-table');

    fireEvent.click(screen.getByRole('button', { name: 'New interaction' }));

    expect(screen.getByTestId('quick-add-interaction')).toBeTruthy();
  });

  it('renders avatar links for related entities and opens each details drawer', async () => {
    const openUser = vi.fn();
    render(
      <OverallInteractionsFeed
        users={users}
        contacts={contacts}
        onOpenUser={openUser}
      />,
    );
    await screen.findByTestId('interaction-data-table');
    await waitFor(() => expect(mocks.getUserAvatarUrlsBatchAction).toHaveBeenCalledWith(['user-1'], 'tenant-1'));

    const columns = mocks.tableProps?.columns as Array<Record<string, any>>;
    const renderCell = (dataIndex: string) => {
      const column = columns.find((candidate) => candidate.dataIndex === dataIndex);
      return column?.render(interaction[dataIndex as keyof typeof interaction], interaction);
    };

    render(
      <div>
        {renderCell('client_name')}
        {renderCell('contact_name')}
        {renderCell('user_name')}
        {renderCell('status_name')}
      </div>,
    );

    expect(screen.getByTestId('client-avatar')).toBeTruthy();
    expect(screen.getByTestId('contact-avatar')).toBeTruthy();
    expect(screen.getByTestId('user-avatar')).toBeTruthy();
    expect(screen.getByText('In Progress').parentElement?.className).toContain('rounded-full');

    fireEvent.click(document.getElementById('overall-interaction-client-interaction-1')!);
    fireEvent.click(document.getElementById('overall-interaction-contact-interaction-1')!);
    fireEvent.click(document.getElementById('overall-interaction-user-interaction-1')!);

    expect(mocks.openClientDrawer).toHaveBeenCalledWith('client-1');
    expect(mocks.openContactDrawer).toHaveBeenCalledWith('contact-1', expect.objectContaining({
      onChangesSaved: expect.any(Function),
    }));
    expect(openUser).toHaveBeenCalledWith('user-1', expect.any(Function));
    expect(mocks.openDrawer).not.toHaveBeenCalled();
  });

  it('keeps the status palette theme-driven', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './OverallInteractionsFeed.tsx'), 'utf8');

    expect(source).toContain("'var(--color-primary-500)'");
    expect(source).toContain("'var(--color-secondary-700)'");
    expect(source).toContain("'var(--color-text-500)'");
    expect(source).not.toContain("'99 102 241'");
    expect(source).not.toContain("'59 130 246'");
    expect(source).not.toContain("'20 184 166'");
    expect(source).not.toContain("'100 116 139'");
  });
});
