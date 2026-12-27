/**
 * @vitest-environment jsdom
 *
 * A CSV import runs in the background, so the dialog cannot hand over what it
 * changed. When it ends, the list is loaded again and shows every change once.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IContact } from '@alga-psa/types';

const hoisted = vi.hoisted(() => ({
  getAllContacts: vi.fn(),
  getCurrentUserAsync: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getAllContacts: hoisted.getAllContacts,
  getContactsByClient: vi.fn(async () => []),
  searchContactListIds: vi.fn(async () => []),
  exportContactsToCSV: vi.fn(),
  deleteContact: vi.fn(),
  updateContact: vi.fn(),
  getContactLastUsagePhoneTypes: vi.fn(),
  deleteOrphanedPhoneTypes: vi.fn(),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  checkTagPermissions: vi.fn(async () => undefined),
  findTagsByEntityIds: vi.fn(async () => []),
  findAllTagsByType: vi.fn(async () => []),
  isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => undefined }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: String }) };
});

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), replaceDrawer: vi.fn(), closeDrawer: vi.fn() }),
  useClientDrawer: () => ({ openClientDrawer: vi.fn() }),
  getUniqueTagTexts: () => [],
  DeleteEntityDialog: () => null,
}));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: any) => <button type="button" onClick={onSelect}>{children}</button>,
  DropdownMenuSeparator: () => null,
}));
vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ children }: any) => <div>{children}</div>,
  Trigger: ({ children }: any) => <>{children}</>,
  Content: ({ children }: any) => <div>{children}</div>,
  Item: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }),
}));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({
    selectedColumns: [],
    selectedColumnKeys: [],
    setSelectedColumnKeys: vi.fn(),
    resetSelectedColumnKeys: vi.fn(),
  }),
}));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({ PrintableTable: () => null }));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({
  SearchInput: ({ id, value, onChange }: any) => (
    <input data-testid={id} value={value} onChange={onChange} />
  ),
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/PhoneText', () => ({ PhoneText: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: any) => <div>{children}</div>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => (
    <div>
      {data.map((row: any) => (
        <div
          key={row.id}
          data-testid={`row-${row.contact_name_id}`}
          data-avatar={row.avatarUrl ?? ''}
          data-client-name={row.client_name ?? ''}
          data-client-logo={row.client_logo_url ?? ''}
        >
          {row.full_name}
        </div>
      ))}
    </div>
  ),
}));
vi.mock('@alga-psa/list-views/hooks', () => ({ useListViews: () => ({ isLoading: false, views: [] }) }));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewPicker: () => null }));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: 10, setValue: vi.fn() }),
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ getDocumentsByEntity: vi.fn() }),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

vi.mock('../../lib/usersHelpers', () => ({ getCurrentUserAsync: hoisted.getCurrentUserAsync }));
vi.mock('./QuickAddContact', () => ({ default: () => null }));
vi.mock('./bento/ContactQuickView', () => ({ default: () => null }));
vi.mock('../clients/ClientQuickView', () => ({ default: () => null }));
vi.mock('./EntraContactBadge', () => ({ EntraContactBadge: () => null }));
vi.mock('./ContactsSkeleton', () => ({ default: () => <div data-testid="contacts-skeleton" /> }));
// The import dialog only says that the import ended.
vi.mock('./ContactsImportDialog', () => ({
  default: ({ onImportComplete }: any) => (
    <button type="button" onClick={() => onImportComplete()}>
      finish-import
    </button>
  ),
}));

import Contacts from './Contacts';

function contact(id: string, fullName: string, extra: Partial<IContact> = {}): IContact {
  return {
    contact_name_id: id,
    full_name: fullName,
    email: `${id}@example.com`,
    client_id: null,
    is_inactive: false,
    phone_numbers: [],
    additional_email_addresses: [],
    ...extra,
  } as unknown as IContact;
}

describe('Contacts — CSV import reconciliation', () => {
  const ada = contact('ada', 'Ada Lovelace');
  const grace = contact('grace', 'Grace Hopper');

  beforeEach(() => {
    hoisted.getAllContacts.mockResolvedValue([ada, grace]);
    hoisted.getCurrentUserAsync.mockResolvedValue({ user_id: 'user-1' });
  });

  it('loads the list again when an import ends, and leaves the dialog open for its results', async () => {
    render(<Contacts initialContacts={[ada, grace]} />);
    await waitFor(() => expect(screen.getByTestId('row-grace')).toBeInTheDocument());

    hoisted.getAllContacts.mockResolvedValue([
      contact('ada', 'Ada King', { client_id: 'client-globex', client_name: 'Globex' }), grace, contact('linus', 'Linus Torvalds'),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Upload CSV' }));
    fireEvent.click(await screen.findByText('finish-import'));

    await waitFor(() => expect(
      screen.getAllByTestId(/^row-/).map((row) => row.getAttribute('data-testid')),
    ).toEqual(['row-ada', 'row-grace', 'row-linus']));
    expect(screen.getByTestId('row-ada')).toHaveTextContent('Ada King');
    expect(screen.getByTestId('row-ada')).toHaveAttribute('data-client-name', 'Globex');
    expect(screen.getByText('finish-import')).toBeInTheDocument();
  });
});
