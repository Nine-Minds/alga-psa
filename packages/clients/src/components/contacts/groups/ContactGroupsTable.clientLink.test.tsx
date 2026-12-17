/**
 * @vitest-environment jsdom
 *
 * The client on a contact-group row is a real link: a plain click opens the
 * client drawer, modified and middle clicks open the client page in the browser.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  openClientDrawer: vi.fn(),
  clientDrawerAvailable: true,
}));

vi.mock('@alga-psa/ui', () => ({
  useClientDrawer: () =>
    hoisted.clientDrawerAvailable ? { openClientDrawer: hoisted.openClientDrawer } : undefined,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: (value: string) => value }),
  };
});

vi.mock('@alga-psa/clients/actions', () => ({
  deleteContactGroup: vi.fn(),
  getContactGroupById: vi.fn(),
}));
vi.mock('./useContactGroupDrawers', () => ({
  useContactGroupDrawers: () => ({ openQuickView: vi.fn(), openEdit: vi.fn() }),
}));
vi.mock('./ContactGroupMembersTable', () => ({
  ContactGroupInactiveBadge: () => null,
  ContactGroupMembersTable: () => null,
}));
vi.mock('@alga-psa/ui/components/ContactGroupAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({
  ClientNameCell: ({ children, clientName }: any) => <div>{children ?? clientName}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <div>
      {data.map((row: any) => (
        <div key={row.group_id} data-testid={`row-${row.group_id}`}>
          {columns.map((column: any, index: number) => (
            <div key={index}>{column.render ? column.render(row[column.dataIndex], row, 0) : null}</div>
          ))}
        </div>
      ))}
    </div>
  ),
}));
vi.mock('next/link', () => ({
  default: ({ href, prefetch: _prefetch, children, ...rest }: any) =>
    React.createElement('a', { href, ...rest }, children),
}));

import { ContactGroupsTable } from './ContactGroupsTable';

const group: any = {
  group_id: 'group-1',
  name: 'Front Desk',
  client_id: 'emerald-id',
  client_name: 'Emerald City',
  member_count: 2,
};

const renderTable = () =>
  render(
    <ContactGroupsTable
      idPrefix="contact-groups"
      groups={[group]}
      showClientColumn
      onGroupChanged={vi.fn()}
      onGroupDeleted={vi.fn()}
      onError={vi.fn()}
    />,
  );

describe('ContactGroupsTable client link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.clientDrawerAvailable = true;
  });

  it('links the client name to the client page', () => {
    renderTable();

    expect(screen.getByRole('link', { name: 'Emerald City' })).toHaveAttribute('href', '/msp/clients/emerald-id');
  });

  it('opens the client drawer on a plain click', () => {
    renderTable();
    const link = screen.getByRole('link', { name: 'Emerald City' });

    const event = createEvent.click(link, { button: 0 });
    fireEvent(link, event);

    expect(event.defaultPrevented).toBe(true);
    expect(hoisted.openClientDrawer).toHaveBeenCalledWith('emerald-id');
  });

  it('leaves Ctrl+Click to the browser', () => {
    renderTable();
    const link = screen.getByRole('link', { name: 'Emerald City' });

    const event = createEvent.click(link, { button: 0, ctrlKey: true });
    fireEvent(link, event);

    expect(event.defaultPrevented).toBe(false);
    expect(hoisted.openClientDrawer).not.toHaveBeenCalled();
  });

  it('navigates normally when no client drawer is mounted', () => {
    hoisted.clientDrawerAvailable = false;
    renderTable();
    const link = screen.getByRole('link', { name: 'Emerald City' });

    const event = createEvent.click(link, { button: 0 });
    fireEvent(link, event);

    expect(event.defaultPrevented).toBe(false);
  });
});
