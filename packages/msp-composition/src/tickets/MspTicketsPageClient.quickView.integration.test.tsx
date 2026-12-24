// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  loadClient: vi.fn(),
  checkContactPermission: vi.fn(),
  fetchContacts: vi.fn(),
  updateClient: vi.fn(),
  loadLocations: vi.fn(),
  updateLocation: vi.fn(),
  mutateLocation: vi.fn(),
  routerPush: vi.fn(),
  translate: (_key: string, options: any) => typeof options === 'string' ? options : options?.defaultValue ?? _key,
}));

vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  getProjectClientQuickView: (...args: any[]) => actions.loadClient(...args),
  getProjectClientLocationsQuickView: (...args: any[]) => actions.loadLocations(...args),
  updateProjectClientQuickView: (...args: any[]) => actions.updateClient(...args),
  updateProjectClientLocationQuickView: (...args: any[]) => actions.updateLocation(...args),
  mutateProjectClientLocationQuickView: (...args: any[]) => actions.mutateLocation(...args),
}));
vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn(async () => []) }));
vi.mock('@alga-psa/tickets/components/TicketingDashboardContainer', () => ({
  default: function TicketDashboardHarness(props: any) {
    const [drawer, setDrawer] = React.useState<React.ReactNode>(null);
    return <><button onClick={() => setDrawer(props.renderClientDetails({ id: 'reflection-client-details', clientId: 'client-selected-by-ticket' }))}>Open ticket client</button><button onClick={() => setDrawer(null)}>Close ticket client</button>{drawer}</>;
  },
}));

// Keep ClientQuickView real; stub only its large details form and locations UI.
vi.mock('../../../clients/src/components/clients/ClientDetailsTabContent', () => ({
  ClientDetailsTabContent: (props: any) => <section>
    <output data-testid="hydrated-client">{JSON.stringify(props.editedClient)}</output>
    <button onClick={() => props.onFieldChange('client_name', 'Authorized edit')}>Edit client</button>
    <button onClick={() => props.onFieldChange('properties.industry', 'Updated industry')}>Edit industry</button>
    <button onClick={props.onSave}>Save client</button>
    <button onClick={props.onManageLocations}>Manage locations</button>
    <button onClick={props.onAddTicket}>Add ticket</button>
  </section>,
}));
vi.mock('../../../clients/src/components/clients/ClientLocations', () => ({
  default: function ClientLocationsProbe({ loadLocations, mutateLocation }: any) {
    React.useEffect(() => { void loadLocations(); }, [loadLocations]);
    return <button onClick={() => mutateLocation({ kind: 'create', data: { location_name: 'Branch' } })}>Create location</button>;
  },
}));
vi.mock('@alga-psa/clients/components/contacts/ContactDetailsView', () => ({ default: () => null }));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityId: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('../../../clients/src/lib/usersHelpers', () => ({ getAllUsersBasicAsync: vi.fn(async () => []) }));
vi.mock('@shared/interfaces/user.interfaces', () => ({}));
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: actions.checkContactPermission,
}));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({
  deleteClient: vi.fn(), deleteClientLogo: vi.fn(), markClientActiveWithContacts: vi.fn(),
  markClientInactiveWithContacts: vi.fn(), recropClientLogo: vi.fn(), uploadClientLogo: vi.fn(), validateClientDeletion: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getContactsByClient: vi.fn(async () => []), getClientById: vi.fn(async () => null) }));
vi.mock('@alga-psa/clients/actions/clientInboundEmailDomainActions', () => ({
  addClientInboundEmailDomain: vi.fn(), listClientInboundEmailDomains: vi.fn(async () => []),
  removeClientInboundEmailDomain: vi.fn(), setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/clientNameAliasActions', () => ({
  addClientNameAlias: vi.fn(), listClientNameAliases: vi.fn(async () => []), removeClientNameAlias: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/inboundTicketDestinationActions', () => ({ listInboundTicketDestinationOptions: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/actions/entraClientSyncActions', () => ({ startClientEntraSync: vi.fn() }));
vi.mock('@alga-psa/ui', () => ({ handleError: vi.fn(), useDrawer: () => ({}), DeleteEntityDialog: () => null }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (error: any) => String(error), isActionMessageError: () => false, isActionPermissionError: () => false,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ default: ({ tabs }: any) => <>{tabs.map((tab: any) => <div key={tab.id}>{tab.content}</div>)}</> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title }: any) => isOpen ? <section aria-label={title}>{children}</section> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <div role="status">Loading</div> }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ usePageSaveShortcut: vi.fn(), usePanelSubmitShortcut: vi.fn() }));
vi.mock('@alga-psa/ui/components/ModalityContext', () => ({ useInsideDrawer: () => true, ForceModalContext: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: actions.translate }) }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@radix-ui/themes', () => ({ Heading: ({ children }: any) => <h1>{children}</h1> }));
vi.mock('../../../clients/src/components/clients/useEntraSyncPermission', () => ({ useEntraSyncPermission: () => ({ canManage: false }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: actions.routerPush }) }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() }, toast: { success: vi.fn(), error: vi.fn() } }));

import MspTicketsPageClient from './MspTicketsPageClient';

describe('MSP tickets client drawer integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.checkContactPermission.mockReturnValue(new Promise(() => {}));
    actions.fetchContacts.mockResolvedValue({ ok: true, json: async () => [] });
    vi.stubGlobal('fetch', actions.fetchContacts);
    actions.loadClient.mockResolvedValue({
      client_id: 'client-selected-by-ticket', client_name: 'Authorized client', client_type: 'company', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true },
    });
    actions.updateClient.mockResolvedValue({ client_id: 'client-selected-by-ticket', client_name: 'Authorized edit', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } });
    actions.loadLocations.mockResolvedValue([]);
    actions.updateLocation.mockResolvedValue(undefined);
    actions.mutateLocation.mockResolvedValue(undefined);
    actions.routerPush.mockReset();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('keeps secure edit, location and ticket actions available while the contact HTTP request is pending', async () => {
    const pendingContacts = new Promise<Response>(() => {});
    actions.fetchContacts.mockReturnValue(pendingContacts);
    render(<MspTicketsPageClient {...({} as any)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open ticket client' }));

    const client = await screen.findByTestId('hydrated-client');
    expect(client.textContent).toContain('Authorized client');
    expect(document.getElementById('reflection-client-details-open-in-new-tab-button')).not.toBeNull();
    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-selected-by-ticket', undefined));
    await waitFor(() => expect(actions.fetchContacts).toHaveBeenCalledWith(
      '/api/clients/quick-view/contacts?roster=default&clientId=client-selected-by-ticket', { cache: 'no-store' },
    ));
    expect(actions.checkContactPermission).not.toHaveBeenCalled();

    await screen.findByRole('button', { name: 'Save client' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith('client-selected-by-ticket', { client_name: 'Authorized edit' }, undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Manage locations' }));
    expect(await screen.findByRole('button', { name: 'Create location' })).toBeTruthy();
    await waitFor(() => expect(actions.loadLocations).toHaveBeenCalledWith('client-selected-by-ticket', undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Create location' }));
    await waitFor(() => expect(actions.mutateLocation).toHaveBeenCalledWith('client-selected-by-ticket', { kind: 'create', data: { location_name: 'Branch' } }, undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Add ticket' }));
    await waitFor(() => expect(actions.routerPush).toHaveBeenCalledWith(expect.stringContaining('/msp/create-ticket?clientId=client-selected-by-ticket')));
  });

  it('honors server-derived readonly capabilities in the real quick view', async () => {
    actions.loadClient.mockResolvedValue({
      client_id: 'client-selected-by-ticket', client_name: 'Readonly client', client_type: 'company', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: false, canDelete: false, canManageLocations: false, canCreateTicket: false },
    });
    render(<MspTicketsPageClient {...({} as any)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open ticket client' }));

    expect((await screen.findByTestId('hydrated-client')).textContent).toContain('Readonly client');
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage locations' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add ticket' }));
    expect(actions.updateClient).not.toHaveBeenCalled();
    expect(actions.loadLocations).not.toHaveBeenCalled();
    expect(actions.mutateLocation).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Create location' })).toBeNull();
    expect(screen.queryByText('Ticket form')).toBeNull();
  });

  it('saves a permitted field through the Tickets host when client_name is redacted, then reopens masked', async () => {
    actions.loadClient.mockResolvedValue({
      client_id: 'client-selected-by-ticket', client_name: null, client_type: 'company', properties: { industry: 'Old industry' },
      quickViewAccess: { redactedFields: ['client_name'], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true },
    });
    actions.updateClient.mockResolvedValue({
      client_id: 'client-selected-by-ticket', client_name: null, client_type: 'company', properties: { industry: 'Updated industry' },
      quickViewAccess: { redactedFields: ['client_name'], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true },
    });
    render(<MspTicketsPageClient {...({} as any)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open ticket client' }));

    const hydratedClient = await screen.findByTestId('hydrated-client');
    expect(hydratedClient.textContent).toContain('"client_name":null');
    expect(document.getElementById('reflection-client-details-open-in-new-tab-button')).not.toBeNull();
    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-selected-by-ticket', undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Edit industry' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));

    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith(
      'client-selected-by-ticket', { properties: { industry: 'Updated industry' } }, undefined,
    ));
    expect(actions.updateClient.mock.calls[0][1]).not.toHaveProperty('client_name');
    expect((await screen.findByTestId('hydrated-client')).textContent).toContain('"client_name":null');

    fireEvent.click(screen.getByRole('button', { name: 'Close ticket client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open ticket client' }));
    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledTimes(2));
    expect((await screen.findByTestId('hydrated-client')).textContent).toContain('"client_name":null');
    expect(screen.getByTestId('hydrated-client').textContent).not.toContain('Stored client name');
  });
});
