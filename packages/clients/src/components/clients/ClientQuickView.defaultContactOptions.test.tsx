/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IClient, IContact } from '@alga-psa/types';

const { getContactsByClientMock, toastErrorMock, checkPermissionsMock, loadClientMock, updateClientMock, loadContactOptionsMock } = vi.hoisted(() => ({
  getContactsByClientMock: vi.fn(),
  toastErrorMock: vi.fn(),
  checkPermissionsMock: vi.fn(),
  loadClientMock: vi.fn(),
  updateClientMock: vi.fn(),
  loadContactOptionsMock: vi.fn(),
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: checkPermissionsMock,
}));

vi.mock('@alga-psa/clients/actions/queryActions', () => ({
  getContactsByClient: getContactsByClientMock,
  getClientById: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({
  deleteClient: vi.fn(),
  deleteClientLogo: vi.fn(),
  markClientActiveWithContacts: vi.fn(),
  markClientInactiveWithContacts: vi.fn(),
  recropClientLogo: vi.fn(),
  updateClient: vi.fn(),
  uploadClientLogo: vi.fn(),
  validateClientDeletion: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/clientInboundEmailDomainActions', () => ({
  addClientInboundEmailDomain: vi.fn(),
  listClientInboundEmailDomains: vi.fn().mockResolvedValue([]),
  removeClientInboundEmailDomain: vi.fn(),
  setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/clientNameAliasActions', () => ({
  addClientNameAlias: vi.fn(),
  listClientNameAliases: vi.fn().mockResolvedValue([]),
  removeClientNameAlias: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/inboundTicketDestinationActions', () => ({
  listInboundTicketDestinationOptions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/clients/actions/entraClientSyncActions', () => ({
  startClientEntraSync: vi.fn(),
}));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({
  isTagActionError: () => false,
}));
vi.mock('../../lib/usersHelpers', () => ({
  getAllUsersBasicAsync: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../context/ClientCrossFeatureContext', () => ({
  useClientCrossFeature: () => ({
    renderQuickAddTicket: () => null,
    renderSurveySummaryCard: () => null,
    getSlaPolicies: vi.fn().mockResolvedValue([]),
    loadClientQuickView: loadClientMock,
    loadClientQuickViewContacts: loadContactOptionsMock,
    updateClientQuickView: updateClientMock,
  }),
}));
vi.mock('./useEntraSyncPermission', () => ({
  useEntraSyncPermission: () => ({ canManage: false }),
}));
vi.mock('./ClientLocations', () => ({ default: () => null }));
vi.mock('./ClientDetailsTabContent', () => ({
  ClientDetailsTabContent: ({ clientActiveContacts }: { clientActiveContacts: IContact[] }) => (
    <ul data-testid="default-contact-options">
      {clientActiveContacts.map((contact) => (
        <li key={contact.contact_name_id}>{contact.full_name}</li>
      ))}
    </ul>
  ),
}));
vi.mock('@alga-psa/ui', () => ({
  handleError: vi.fn(),
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
  DeleteEntityDialog: () => null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  default: ({ tabs }: { tabs: Array<{ id: string; content: React.ReactNode }> }) => <div>{tabs[0]?.content}</div>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: () => null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageSaveShortcut: vi.fn(),
  usePanelSubmitShortcut: vi.fn(),
}));
vi.mock('@alga-psa/ui/components/ModalityContext', () => ({ useInsideDrawer: () => true }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@radix-ui/themes', () => ({ Heading: ({ children }: any) => <h2>{children}</h2> }));
vi.mock('react-hot-toast', () => ({ default: { error: toastErrorMock, success: vi.fn() } }));

import { ClientQuickView } from './ClientQuickView';

const client = {
  client_id: 'client-1',
  client_name: 'Acme',
  client_type: 'company',
  is_inactive: false,
  properties: { primary_contact_id: 'contact-1', primary_contact_name: 'Dana Default' },
} as unknown as IClient;

describe('ClientQuickView default contact options', () => {
  beforeEach(() => {
    getContactsByClientMock.mockReset();
    toastErrorMock.mockReset();
    checkPermissionsMock.mockReset();
    loadClientMock.mockReset().mockImplementation(async () => client);
    updateClientMock.mockReset().mockImplementation(async () => client);
    loadContactOptionsMock.mockReset().mockResolvedValue([]);
    checkPermissionsMock.mockResolvedValue([{ resource: 'contact', action: 'read', granted: true }]);
  });

  afterEach(() => {
    cleanup();
  });

  it('loads the client active contacts so the saved default contact can be shown', async () => {
    loadContactOptionsMock.mockResolvedValue([
      { contact_name_id: 'contact-1', full_name: 'Dana Default', is_inactive: false },
      { contact_name_id: 'contact-2', full_name: 'Sam Second', is_inactive: false },
    ]);

    render(<ClientQuickView client={client} />);

    await waitFor(() => expect(screen.getByText('Dana Default')).toBeTruthy());
    expect(screen.getByText('Sam Second')).toBeTruthy();
    expect(loadContactOptionsMock).toHaveBeenCalledWith('client-1', undefined);
  });

  it('surfaces a toast when the contacts cannot be loaded', async () => {
    loadContactOptionsMock.mockRejectedValue(new Error('boom'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<ClientQuickView client={client} />);

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Failed to load client contacts'));
    expect(screen.getByTestId('default-contact-options').children).toHaveLength(0);
    consoleError.mockRestore();
  });

  it('skips the contacts load without a toast when the viewer cannot read contacts', async () => {
    checkPermissionsMock.mockResolvedValue([{ resource: 'contact', action: 'read', granted: false }]);

    render(<ClientQuickView client={client} />);

    await waitFor(() => expect(checkPermissionsMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getContactsByClientMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });
});
