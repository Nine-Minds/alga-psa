// @vitest-environment jsdom
import React from 'react';
import type { ClientLocationView } from '@alga-psa/types';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../actions/contactGroupActions', () => ({
    listClientContactGroupOptions: vi.fn(async () => ({ groups: [], canManage: false })),
    listClientContactGroups: vi.fn(async () => []),
    getClientContactGroupOptions: vi.fn(async () => ({ boards: [], contacts: [] })),
}));
const actions = vi.hoisted(() => ({
  loadClient: vi.fn(async (_id?: string, _projectId?: string) => null),
  updateClient: vi.fn(async (_id: string, patch: any, _projectId?: string) => ({ client_id: _id, ...patch })),
  loadClientQuickView: vi.fn(),
  loadClientQuickViewContacts: vi.fn(async () => actions.contacts),
  updateClientQuickView: vi.fn(),
  loadClientQuickViewLocations: vi.fn(async (): Promise<ClientLocationView[]> => []),
  loadClientQuickViewLocationContacts: vi.fn(),
  updateClientQuickViewLocation: vi.fn(async () => undefined),
  mutateClientQuickViewLocation: vi.fn(async () => undefined),
  getUnrestrictedLocations: vi.fn(async (..._args: unknown[]) => { throw new Error('quick-view must not use the unrestricted location action'); }),
  getSlaPolicies: vi.fn(async () => []),
  startEntraSync: vi.fn(),
  entraFeatureEnabled: false,
  entraCanManage: false,
  toast: vi.fn(),
  translate: (_key: string, options: any) => typeof options === 'string' ? options : options?.defaultValue ?? _key,
  contacts: [] as any[],
}));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityId: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('../../lib/usersHelpers', () => ({ getAllUsersBasicAsync: vi.fn(async () => []) }));
vi.mock('@shared/interfaces/user.interfaces', () => ({}));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({
  deleteClient: vi.fn(), deleteClientLogo: vi.fn(), markClientActiveWithContacts: vi.fn(),
  markClientInactiveWithContacts: vi.fn(), recropClientLogo: vi.fn(),
  uploadClientLogo: vi.fn(), validateClientDeletion: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getContactsByClient: vi.fn(async () => actions.contacts), getClientById: vi.fn(async () => null) }));
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({ checkCurrentUserPermissions: vi.fn(async () => [{ resource: 'contact', action: 'read', granted: true }]) }));
vi.mock('@alga-psa/clients/actions/clientInboundEmailDomainActions', () => ({
  addClientInboundEmailDomain: vi.fn(), listClientInboundEmailDomains: vi.fn(async () => []),
  removeClientInboundEmailDomain: vi.fn(), setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/clientNameAliasActions', () => ({
  addClientNameAlias: vi.fn(), listClientNameAliases: vi.fn(async () => []), removeClientNameAlias: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/inboundTicketDestinationActions', () => ({ listInboundTicketDestinationOptions: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/actions', () => ({
  updateClient: actions.updateClient,
  getClientLocaleAction: vi.fn(async () => null),
  getClientLocations: (...args: any[]) => actions.getUnrestrictedLocations(...args),
  createClientLocation: vi.fn(), updateClientLocation: vi.fn(), deleteClientLocation: vi.fn(), setDefaultClientLocation: vi.fn(),
  getAllCountries: vi.fn(async () => [{ code: 'US', name: 'United States' }]),
  getTenantDefaultCountry: vi.fn(async () => ({ code: 'US', name: 'United States' })),
}));
vi.mock('../../lib/billingHelpers', () => ({ getActiveTaxRegionsAsync: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/actions/clientBillingProfileActions', () => ({ getClientBillingProfiles: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/actions/entraClientSyncActions', () => ({ startClientEntraSync: (...args: any[]) => actions.startEntraSync(...args) }));
vi.mock('../../context/ClientCrossFeatureContext', () => ({
  useOptionalClientCrossFeature: () => ({ loadClientQuickViewLocationContacts: actions.loadClientQuickViewLocationContacts }),
  useClientCrossFeature: () => ({
    loadClientQuickView: actions.loadClientQuickView,
    loadClientQuickViewContacts: actions.loadClientQuickViewContacts,
    updateClientQuickView: actions.updateClientQuickView,
    loadClientQuickViewLocations: actions.loadClientQuickViewLocations,
    updateClientQuickViewLocation: actions.updateClientQuickViewLocation,
    mutateClientQuickViewLocation: actions.mutateClientQuickViewLocation,
    renderQuickAddTicket: ({ open, onOpenChange }: any) => open ? <button onClick={() => onOpenChange(false)}>Ticket form</button> : null,
    renderSurveySummaryCard: () => null,
    getSlaPolicies: actions.getSlaPolicies,
    renderClientCoManagedIntegration: null,
  }),
}));
vi.mock('@alga-psa/ui', () => ({
  handleError: vi.fn(), useDrawer: () => ({}), DeleteEntityDialog: () => null, useToast: () => ({ toast: actions.toast }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (e: any) => e?.actionError ?? e?.permissionError ?? String(e),
  isActionMessageError: (e: any) => typeof e?.actionError === 'string',
  isActionPermissionError: (e: any) => typeof e?.permissionError === 'string',
  actionError: (message: string) => ({ actionError: message }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: actions.translate }) }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: actions.entraFeatureEnabled }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@radix-ui/themes', () => ({ Heading: ({ children }: any) => <h1>{children}</h1>, Flex: ({ children }: any) => <div>{children}</div>, Text: ({ children, as: Tag = 'div', ...props }: any) => <Tag {...props}>{children}</Tag> }));
vi.mock('./useEntraSyncPermission', () => ({ useEntraSyncPermission: () => ({ canManage: actions.entraCanManage }) }));
vi.mock('./ClientDetailsTabContent', async () => {
  const actual = await vi.importActual<typeof import('./ClientDetailsTabContent')>('./ClientDetailsTabContent');
  return {
    ClientDetailsTabContent: (props: any) => <section>
      <actual.ClientDetailsTabContent {...props} />
      <output data-testid="client-data">{JSON.stringify(props.editedClient)}</output>
      <button onClick={() => props.onFieldChange('client_name', 'Changed name')}>Edit client</button>
      <button onClick={props.onSave}>Save client</button>
      <button onClick={props.onManageLocations}>Manage locations</button>
      <button onClick={props.onAddTicket}>Add ticket</button>
    </section>,
  };
});
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ default: ({ tabs }: any) => <>{tabs.map((tab: any) => <div key={tab.id}>{tab.content}</div>)}</> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title, footer }: any) => isOpen ? <section aria-label={title}>{children}{footer}</section> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({
  default: ({ canModify }: { canModify?: boolean }) => (
    <div data-testid="entity-image-upload" data-can-modify={String(canModify)} />
  ),
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <div role="status">Loading</div> }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ usePageSaveShortcut: vi.fn(), usePanelSubmitShortcut: vi.fn() }));
vi.mock('@alga-psa/ui/components/ModalityContext', () => ({ useInsideDrawer: () => true, ForceModalContext: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: ({ id, contacts, value, onValueChange }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>{contacts.map((contact: any) => <option key={contact.contact_name_id} value={contact.contact_name_id}>{contact.full_name}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/FieldWarnings', () => ({ FieldWarnings: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() }, toast: { success: vi.fn(), error: vi.fn() } }));

import ClientQuickView from './ClientQuickView';
import toast from 'react-hot-toast';

function renderQuickView(client: any) {
  return render(<ClientQuickView client={client} isInDrawer quickView sourceProjectId="project-1" />);
}

describe('ClientQuickView project drawer workflows', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    cleanup();
    actions.loadClient.mockReset();
    actions.loadClient.mockResolvedValue({ client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: {}, tax_id_number: null,
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    actions.updateClient.mockReset().mockImplementation(async (_id: string, patch: any, _projectId?: string) => ({ client_id: _id, ...patch,
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } }));
    actions.loadClientQuickView.mockReset().mockImplementation((clientId: string, sourceProjectId?: string) => actions.loadClient(clientId, sourceProjectId));
    actions.loadClientQuickViewContacts.mockReset().mockImplementation(async () => actions.contacts);
    actions.updateClientQuickView.mockReset().mockImplementation((clientId: string, patch: any, sourceProjectId?: string) => actions.updateClient(clientId, patch, sourceProjectId));
    actions.loadClientQuickViewLocations.mockReset().mockResolvedValue([{
      location_id: 'location-1', client_id: 'client-1', tenant: 'tenant-1', location_name: 'HQ', email: null, phone: null,
      address_line1: null, city: null, country_code: null, country_name: null, is_active: true, is_default: true,
      redactedFields: ['email', 'phone', 'address_line1', 'city', 'country_code', 'country_name'],
    }]);
    actions.loadClientQuickViewLocationContacts.mockReset().mockResolvedValue({});
    actions.updateClientQuickViewLocation.mockReset().mockResolvedValue(undefined);
    actions.mutateClientQuickViewLocation.mockReset().mockResolvedValue(undefined);
    actions.startEntraSync.mockReset();
    actions.entraFeatureEnabled = false;
    actions.entraCanManage = false;
    actions.contacts = [
      { contact_name_id: 'contact-1', full_name: 'Dana Default', is_inactive: false, isDefault: true },
      { contact_name_id: 'contact-2', full_name: 'Sam Second', is_inactive: false },
    ];
  });

  it.each(['active', 'inactive', 'denied'])('handles replacement of a %s default contact through the secure action', async (mode) => {
    if (mode !== 'active') actions.contacts = actions.contacts.slice(1);
    if (mode === 'denied') actions.updateClient.mockResolvedValueOnce({ actionError: 'Select an active contact you can access for this client.' } as any);
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company',
      properties: { primary_contact_id: null, primary_contact_name: null },
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    const firstView = render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);

    await screen.findByRole('option', { name: 'Sam Second' });
    const picker = document.getElementById('client-default-contact-select') as HTMLSelectElement;
    if (mode === 'active') expect(picker.value).toBe('contact-1');
    else expect(screen.queryByRole('option', { name: 'Dana Default' })).toBeNull();
    if (mode === 'inactive') {
      fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
      await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith(
        'client-1', { client_name: 'Changed name' }, 'project-1',
      ));
    }
    await screen.findByRole('option', { name: 'Sam Second' });
    const currentPicker = document.getElementById('client-default-contact-select') as HTMLSelectElement;
    fireEvent.change(currentPicker, { target: { value: 'contact-2' } });
    fireEvent.click(document.getElementById('save-client-changes-btn')!);

    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith('client-1', expect.objectContaining({
      properties: { primary_contact_id: 'contact-2' },
    }), 'project-1'));

    if (mode === 'denied') {
      expect(await screen.findByText('Select an active contact you can access for this client.')).toBeTruthy();
      expect(picker.value).toBe('contact-2');
    }
    firstView.unmount();
    if (mode !== 'denied') actions.contacts = actions.contacts.map((contact) => ({
      ...contact, isDefault: contact.contact_name_id === 'contact-2',
    }));
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company',
      properties: { primary_contact_id: null, primary_contact_name: null },
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);
    await screen.findByRole('option', { name: 'Sam Second' });
    const result = JSON.parse(screen.getByTestId('client-data').textContent ?? '{}');
    expect(result.properties.primary_contact_id).toBeNull();
    if (mode !== 'denied') expect(document.getElementById('client-default-contact-select')).toHaveValue('contact-2');
  });

  it('keeps write-restricted Industry visible, retains a rejected edit, and refreshes a permitted save', async () => {
    vi.mocked(toast.success).mockClear();
    const hydrated = {
      client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: { industry: 'Manufacturing', website: null },
      quickViewAccess: {
        redactedFields: ['properties.website'], writeRestrictedFields: ['properties.industry'],
        canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true,
      },
    };
    actions.loadClient.mockResolvedValue(hydrated as any);
    actions.updateClient.mockResolvedValueOnce({ actionError: 'You do not have permission to change client_name.' } as any)
      .mockResolvedValueOnce({ ...hydrated, client_name: 'Changed name' });
    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);

    const industry = await screen.findByDisplayValue('Manufacturing');
    expect(industry).toBeDisabled();
    expect(document.getElementById('website-field-input')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    expect(await screen.findByText('You do not have permission to change client_name.')).toBeTruthy();
    expect(document.getElementById('client-name-field-input')).toHaveValue('Changed name');
    expect(toast.success).not.toHaveBeenCalled();
    expect(actions.updateClient).toHaveBeenCalledExactlyOnceWith('client-1', { client_name: 'Changed name' }, 'project-1');

    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(screen.queryByText('You do not have permission to change client_name.')).toBeNull();
    expect(industry).toHaveValue('Manufacturing');
    expect(industry).toBeDisabled();
  });

  it('retains both client drafts when Industry becomes hidden and saves a permitted edit after reload', async () => {
    vi.mocked(toast.success).mockClear();
    const stored = { client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: { industry: 'Manufacturing' } };
    let hideIndustry = false;
    const load = () => ({
      ...stored,
      properties: { industry: hideIndustry ? null : stored.properties.industry },
      quickViewAccess: {
        redactedFields: hideIndustry ? ['properties.industry'] : [], writeRestrictedFields: [],
        canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true,
      },
    });
    const message = 'You do not have permission to change properties.industry. Reload to refresh your editing permissions.';
    actions.loadClient.mockImplementation(async () => load() as any);
    actions.updateClientQuickView.mockImplementation(async (_id, patch) => {
      if (hideIndustry && Object.hasOwn(patch.properties ?? {}, 'industry')) return { actionError: message };
      Object.assign(stored, patch);
      return load();
    });

    const drawer = <ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />;
    const view = render(drawer);
    const industry = await screen.findByDisplayValue('Manufacturing');
    expect(industry).toBeEnabled();
    hideIndustry = true;
    fireEvent.change(industry, { target: { value: 'Retail' } });
    fireEvent.blur(industry);
    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(actions.updateClientQuickView).toHaveBeenCalledExactlyOnceWith('client-1', {
      client_name: 'Changed name', properties: { industry: 'Retail' },
    }, 'project-1');
    expect(industry).toHaveValue('Retail');
    expect(document.getElementById('client-name-field-input')).toHaveValue('Changed name');
    expect(actions.loadClient).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ client_name: 'Acme', properties: { industry: 'Manufacturing' } });

    view.unmount();
    render(drawer);
    await screen.findByDisplayValue('Acme');
    const hiddenIndustry = document.getElementById('industry-field-input');
    expect(hiddenIndustry).toBeDisabled();
    expect(hiddenIndustry).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(actions.updateClientQuickView).toHaveBeenLastCalledWith('client-1', { client_name: 'Changed name' }, 'project-1');
    expect(stored).toMatchObject({ client_name: 'Changed name', properties: { industry: 'Manufacturing' } });
    expect(hiddenIndustry).toHaveValue('');
  });

  it.each([0, 1])('creates a location with a restricted optional name and %i existing rows', async (existingCount) => {
    actions.toast.mockClear();
    actions.loadClient.mockResolvedValue({
      client_id: 'client-1', client_name: 'Acme', properties: {},
      quickViewAccess: {
        redactedFields: [], writeRestrictedFields: ['fields.client_locations.location_name'],
        canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true,
      },
    } as any);
    const [existing] = await actions.loadClientQuickViewLocations();
    const rows = existingCount ? [existing] : [];
    actions.loadClientQuickViewLocations.mockClear().mockResolvedValue(rows);
    actions.mutateClientQuickViewLocation.mockImplementation(async (...args: unknown[]) => {
      const { data } = args[1] as { data: ClientLocationView };
      if (Object.hasOwn(data, 'location_name')) {
        return { actionError: 'You do not have permission to change location_name.' } as any;
      }
      actions.loadClientQuickViewLocations.mockResolvedValue([
        ...rows, { ...data, location_id: 'new-location', is_active: true },
      ]);
    });

    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" initialPanel="locations" />);
    const manager = within(await screen.findByRole('region', { name: 'Manage locations' }));
    await manager.findByText(existingCount ? 'HQ' : 'No locations added yet');
    fireEvent.click(manager.getByRole('button', { name: 'Add location' }));
    const name = manager.getByLabelText('Location name');
    expect(name).toBeDisabled();
    expect(name).toHaveValue('');
    fireEvent.change(manager.getByLabelText(/Address line 1/), { target: { value: '99 New St' } });
    fireEvent.change(manager.getByLabelText(/City/), { target: { value: 'Tacoma' } });
    fireEvent.click(manager.getByRole('button', { name: 'Save location' }));

    expect(await manager.findByText('Unnamed location')).toBeTruthy();
    expect(actions.mutateClientQuickViewLocation).toHaveBeenCalledExactlyOnceWith('client-1', {
      kind: 'create', data: expect.objectContaining({
        address_line1: '99 New St', city: 'Tacoma', country_code: 'US', is_default: existingCount === 0,
      }),
    }, 'project-1');
    const [, mutation] = actions.mutateClientQuickViewLocation.mock.lastCall as unknown as [string, { data: object }];
    expect(mutation.data).not.toHaveProperty('location_name');
    expect(actions.toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Location created successfully' }));
    expect(manager.queryByRole('button', { name: 'Save location' })).toBeNull();
  });

  it.each(['pending', 'rejected'])('retains a rejected location edit with a %s roster and refreshes a permitted retry', async (mode) => {
    actions.toast.mockClear();
    if (mode === 'pending') actions.loadClientQuickViewLocationContacts.mockReturnValue(new Promise(() => {}));
    else actions.loadClientQuickViewLocationContacts.mockRejectedValue(new Error('Roster unavailable'));

    const [location] = await actions.loadClientQuickViewLocations();
    const stored: ClientLocationView = { ...location, notes: 'Old notes', writeRestrictedFields: ['location_name'] };
    actions.loadClientQuickViewLocations.mockResolvedValue([stored]);
    actions.updateClientQuickViewLocation.mockResolvedValueOnce({ actionError: 'You do not have permission to change notes.' } as any)
      .mockImplementationOnce(async (...args: unknown[]) => {
        Object.assign(stored, args[2]);
      });

    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" initialPanel="locations" />);
    const manager = within(await screen.findByRole('region', { name: 'Manage locations' }));
    fireEvent.click(await manager.findByRole('button', { name: 'Edit location' }));
    const name = manager.getByLabelText('Location name');
    expect(name).toHaveValue('HQ');
    expect(name).toBeDisabled();
    const notes = manager.getByDisplayValue('Old notes');
    expect(notes).toBeEnabled();
    fireEvent.change(notes, { target: { value: 'New notes' } });
    fireEvent.click(manager.getByRole('button', { name: 'Save location' }));
    expect(await manager.findByText('You do not have permission to change notes.')).toBeTruthy();
    expect(notes).toHaveValue('New notes');
    expect(stored.notes).toBe('Old notes');
    expect(actions.toast).not.toHaveBeenCalledWith(expect.objectContaining({ description: 'Location updated successfully' }));

    fireEvent.click(manager.getByRole('button', { name: 'Save location' }));
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Location updated successfully' })));
    expect(actions.updateClientQuickViewLocation).toHaveBeenLastCalledWith('client-1', 'location-1', { notes: 'New notes' }, 'project-1');
    expect(stored.notes).toBe('New notes');
    expect(manager.queryByRole('button', { name: /contact/i })).toBeNull();
    fireEvent.click(await manager.findByRole('button', { name: 'Edit location' }));
    expect(manager.getByDisplayValue('New notes')).toBeEnabled();
  });

  it('retains both location drafts when Location name becomes hidden and saves a city edit after reload', async () => {
    actions.toast.mockClear();
    const [location] = await actions.loadClientQuickViewLocations();
    const stored = { ...location, city: 'Seattle', address_line1: '1 Main St', country_code: 'US', country_name: 'United States' };
    const message = 'You do not have permission to change location_name. Reload to refresh your editing permissions.';
    let hideName = false;
    actions.loadClientQuickViewLocations.mockClear().mockImplementation(async () => [{
      ...stored, location_name: hideName ? null : stored.location_name, redactedFields: hideName ? ['location_name'] : [],
    }]);
    actions.updateClientQuickViewLocation.mockImplementation(async (...args: unknown[]) => {
      const patch = args[2] as Partial<ClientLocationView>;
      if (hideName && Object.hasOwn(patch, 'location_name')) return { actionError: message } as any;
      Object.assign(stored, patch);
    });

    const drawer = <ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" initialPanel="locations" />;
    const view = render(drawer);
    const manager = within(await screen.findByRole('region', { name: 'Manage locations' }));
    fireEvent.click(await manager.findByRole('button', { name: 'Edit location' }));
    const name = manager.getByLabelText('Location name');
    const city = manager.getByLabelText(/City/);
    expect(name).toBeEnabled();
    expect(name).toHaveValue('HQ');
    const loadsBeforeSave = actions.loadClientQuickViewLocations.mock.calls.length;
    hideName = true;
    fireEvent.change(name, { target: { value: 'West Office' } });
    fireEvent.change(city, { target: { value: 'Tacoma' } });
    fireEvent.click(manager.getByRole('button', { name: 'Save location' }));

    expect(await manager.findByText(message)).toBeTruthy();
    expect(actions.updateClientQuickViewLocation).toHaveBeenCalledExactlyOnceWith('client-1', 'location-1', {
      location_name: 'West Office', city: 'Tacoma',
    }, 'project-1');
    expect(name).toHaveValue('West Office');
    expect(city).toHaveValue('Tacoma');
    expect(actions.loadClientQuickViewLocations).toHaveBeenCalledTimes(loadsBeforeSave);
    const success = expect.objectContaining({ description: 'Location updated successfully' });
    expect(actions.toast).not.toHaveBeenCalledWith(success);
    expect(stored).toMatchObject({ location_name: 'HQ', city: 'Seattle' });

    view.unmount();
    render(drawer);
    const reloaded = within(await screen.findByRole('region', { name: 'Manage locations' }));
    fireEvent.click(await reloaded.findByRole('button', { name: 'Edit location' }));
    expect(reloaded.getByLabelText('Location name')).toBeDisabled();
    fireEvent.change(reloaded.getByLabelText(/City/), { target: { value: 'Tacoma' } });
    fireEvent.click(reloaded.getByRole('button', { name: 'Save location' }));
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith(success));
    expect(actions.updateClientQuickViewLocation).toHaveBeenLastCalledWith('client-1', 'location-1', { city: 'Tacoma' }, 'project-1');
    expect(stored).toMatchObject({ location_name: 'HQ', city: 'Tacoma' });
    expect(await reloaded.findByText(/Tacoma/)).toBeTruthy();
  });

  it('hydrates picker IDs securely and keeps authorized editing, location management, and ticket creation wired', async () => {
    const client = { client_id: 'client-1', client_name: 'Untrusted picker value', properties: { notes: 'picker secret' } } as any;
    renderQuickView(client);

    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-1', 'project-1'));
    expect(screen.getByTestId('client-data').textContent).toContain('Acme');
    expect(screen.getByTestId('client-data').textContent).not.toContain('picker secret');

    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith('client-1', { client_name: 'Changed name' }, 'project-1'));

    expect(await screen.findByText('HQ')).toBeTruthy();
    expect(actions.loadClientQuickViewLocations).toHaveBeenCalledWith('client-1', 'project-1');
    expect(actions.getUnrestrictedLocations).not.toHaveBeenCalled();
    fireEvent.click(document.getElementById('locations-button')!);
    expect(await screen.findByRole('button', { name: 'Add location' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('SECRET-EMAIL');
    expect(document.body.textContent).not.toContain('SECRET-PHONE');
    expect(document.body.textContent).not.toContain('SECRET-ADDRESS');
    expect(actions.loadClientQuickViewLocations.mock.calls.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(document.getElementById('add-ticket-btn')!);
    expect(screen.getByRole('button', { name: 'Ticket form' })).toBeTruthy();
  });

  it.each(['rejected', 'pending', 'denied', 'authorized'])('edits secure drawer locations with a %s contact roster', async (mode) => {
    let finishRoster!: (value: object) => void;
    if (mode === 'pending') {
      const pendingRoster = new Promise<object>((resolve) => { finishRoster = resolve; });
      actions.loadClientQuickViewLocationContacts.mockReturnValue(pendingRoster);
    } else if (mode === 'rejected') {
      actions.loadClientQuickViewLocationContacts.mockRejectedValue(new Error('Roster unavailable'));
    } else if (mode === 'authorized') {
      actions.loadClientQuickViewLocationContacts.mockResolvedValue({
        'location-1': [{ contact_name_id: 'contact-1', full_name: 'Location contact', is_primary: true }],
      });
    }
    actions.updateClientQuickViewLocation.mockImplementation(async () => {
      const [location] = await actions.loadClientQuickViewLocations();
      actions.loadClientQuickViewLocations.mockResolvedValue([{ ...location, location_name: 'Updated HQ' }]);
    });
    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" initialPanel="locations" />);

    const manager = within(await screen.findByRole('region', { name: 'Manage locations' }));
    await vi.waitFor(() => expect(actions.loadClientQuickViewLocationContacts).toHaveBeenCalledWith('client-1', 'project-1'));
    expect(await manager.findByText('HQ')).toBeTruthy();
    if (mode === 'authorized') {
      fireEvent.click(await manager.findByRole('button', { name: /contact/i }));
      expect(manager.getByRole('link', { name: 'Location contact' })).toHaveAttribute('href', '/msp/contacts/contact-1');
    } else {
      expect(manager.queryByRole('button', { name: /contact/i })).toBeNull();
    }
    fireEvent.click(manager.getByRole('button', { name: 'Edit location' }));
    expect(manager.getByLabelText(/Address line 1/)).toBeDisabled();
    fireEvent.change(manager.getByLabelText('Location name'), { target: { value: 'Updated HQ' } });
    fireEvent.click(manager.getByRole('button', { name: 'Save location' }));
    await waitFor(() => expect(actions.updateClientQuickViewLocation).toHaveBeenCalledExactlyOnceWith(
      'client-1', 'location-1', { location_name: 'Updated HQ' }, 'project-1',
    ));
    expect(await manager.findByText('Updated HQ')).toBeTruthy();
    if (finishRoster) await act(async () => finishRoster({}));
    if (mode !== 'authorized') expect(manager.queryByRole('button', { name: /contact/i })).toBeNull();
    expect(actions.getUnrestrictedLocations).not.toHaveBeenCalled();
  });

  it('discards a late location roster after switching clients', async () => {
    let finishFirstRoster!: (value: object) => void;
    const pendingRoster = new Promise<object>((resolve) => { finishFirstRoster = resolve; });
    actions.loadClientQuickViewLocationContacts.mockImplementation((id) =>
      id === 'client-1' ? pendingRoster : Promise.resolve({}));
    actions.loadClient.mockImplementation(async (id) => ({
      client_id: id, client_name: id, properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: true, canManageLocations: true },
    } as any));
    const view = render(<ClientQuickView clientId="client-1" sourceProjectId="project-1" initialPanel="locations" />);
    await vi.waitFor(() => expect(actions.loadClientQuickViewLocationContacts).toHaveBeenCalledWith('client-1', 'project-1'));

    view.rerender(<ClientQuickView clientId="client-2" sourceProjectId="project-2" initialPanel="locations" />);
    await vi.waitFor(() => expect(actions.loadClientQuickViewLocationContacts).toHaveBeenCalledWith('client-2', 'project-2'));
    await act(async () => finishFirstRoster({
      'location-1': [{ contact_name_id: 'contact-1', full_name: 'First client contact', is_primary: true }],
    }));
    const manager = within(screen.getByRole('region', { name: 'Manage locations' }));
    expect(manager.getByText('HQ')).toBeTruthy();
    expect(manager.queryByRole('button', { name: /contact/i })).toBeNull();
  });

  it('keeps locations and their controls out of the drawer when location access is denied', async () => {
    actions.loadClient.mockResolvedValueOnce({
      client_id: 'client-1', client_name: 'Acme', properties: {},
      quickViewAccess: { redactedFields: ['client_locations'], canUpdate: true, canManageLocations: false },
    } as any);
    actions.loadClientQuickViewLocations.mockResolvedValue([]);
    render(<ClientQuickView clientId="client-1" sourceProjectId="project-1" initialPanel="locations" />);

    await waitFor(() => expect(actions.loadClientQuickViewLocations).toHaveBeenCalledWith('client-1', 'project-1'));
    expect(document.getElementById('locations-button')).toBeDisabled();
    expect(screen.queryByRole('region', { name: 'Manage locations' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit location' })).toBeNull();
    expect(screen.queryByText('HQ')).toBeNull();
    expect(actions.updateClientQuickViewLocation).not.toHaveBeenCalled();
  });

  it('keeps controls readonly when server-derived quick view capabilities deny writes', async () => {
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: false, canDelete: false, canManageLocations: false, canCreateTicket: false } } as any);
    render(<ClientQuickView clientId="client-1" isInDrawer quickView />);
    await screen.findByText('Acme');
    expect(document.getElementById('client-name-field-input')).toBeDisabled();
    expect(document.getElementById('save-client-changes-btn')).toBeDisabled();
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    expect(actions.updateClient).not.toHaveBeenCalled();
  });

  it('fails closed in the real quick-view caller when update capability is missing', async () => {
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: {} } as any);
    render(<ClientQuickView clientId="client-1" isInDrawer quickView />);
    await screen.findByTestId('client-data');
    expect(document.getElementById('client-name-field-input')).toBeDisabled();
    expect(document.getElementById('save-client-changes-btn')).toBeDisabled();
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    expect(actions.updateClient).not.toHaveBeenCalled();
  });

  it('edits and saves authorized secure drawer fields through real content', async () => {
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);
    await screen.findByTestId('client-data');
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    expect(name).toBeEnabled();
    expect(document.getElementById('save-client-changes-btn')).toBeEnabled();
    fireEvent.change(name, { target: { value: 'Authorized change' } });
    fireEvent.blur(name);
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith('client-1', expect.objectContaining({ client_name: 'Authorized change' }), 'project-1'));
  });

  it('still requires a visible client name before saving', async () => {
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: {},
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    render(<ClientQuickView clientId="client-1" isInDrawer quickView />);
    await screen.findByTestId('client-data');
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    fireEvent.change(name, { target: { value: '   ' } });
    fireEvent.blur(name);
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    expect(await screen.findByText('Client name is required')).toBeTruthy();
    expect(actions.updateClientQuickView).not.toHaveBeenCalled();
  });


  it('keeps a redacted field out of the patch and uses the masked mutation response', async () => {
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: { website: 'https://secret.example' }, tax_id_number: null,
      quickViewAccess: { redactedFields: ['properties.website'], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    actions.updateClient.mockResolvedValueOnce({
      client_id: 'client-1', client_name: 'Changed name', properties: {}, tax_id_number: null,
      quickViewAccess: { redactedFields: ['properties.website'], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true },
    });
    renderQuickView({ client_id: 'client-1', client_name: 'Acme', properties: {}, tax_id_number: null } as any);

    await screen.findByTestId('client-data');
    expect(document.getElementById('website-field-input')).toBeDisabled();
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Changed name' } });
    fireEvent.blur(name);
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    await waitFor(() => expect(actions.updateClient).toHaveBeenCalled());
    expect(actions.updateClient.mock.calls[0][1]).toEqual({ client_name: 'Changed name' });
    expect(actions.updateClient.mock.calls[0][1]).not.toHaveProperty('properties.website');
    expect(screen.getByTestId('client-data').textContent).not.toContain('SECRET-TAX');
  });

  it('keeps a restricted edit after a temporary error and retries with the same permitted patch', async () => {
    const masked = {
      client_id: 'client-1', client_name: null, client_type: 'company', properties: {},
      quickViewAccess: { redactedFields: ['fields.clients.client_name'], canUpdate: true, canManageLocations: false },
    };
    actions.loadClient.mockResolvedValue(masked as any);
    actions.updateClientQuickView.mockRejectedValueOnce(new Error('Temporary failure'))
      .mockResolvedValueOnce({ ...masked, url: 'https://example.test', properties: { website: 'https://example.test' } });
    renderQuickView({ client_id: 'client-1' });

    await screen.findByTestId('client-data');
    const website = document.getElementById('website-field-input') as HTMLInputElement;
    fireEvent.change(website, { target: { value: 'https://example.test' } });
    fireEvent.blur(website);
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    expect(await screen.findByText('Could not save client details. Try saving again.')).toBeTruthy();
    expect(website.value).toBe('https://example.test');

    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() => expect(actions.updateClientQuickView).toHaveBeenCalledTimes(2));
    expect(actions.updateClientQuickView.mock.calls).toEqual([
      ['client-1', { url: 'https://example.test', properties: { website: 'https://example.test' } }, 'project-1'],
      ['client-1', { url: 'https://example.test', properties: { website: 'https://example.test' } }, 'project-1'],
    ]);
    await waitFor(() => expect(screen.queryByText('Could not save client details. Try saving again.')).toBeNull());
    expect(screen.getByTestId('client-data').textContent).toContain('"client_name":null');
  });

  it('loads details through the authorization boundary when mounted by ID', async () => {
    actions.loadClient.mockImplementation(async () => ({
      client_id: 'client-1', client_name: 'Acme', properties: {}, tax_id_number: null,
    } as any));
    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);

    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-1', 'project-1'));
    expect(screen.getByTestId('client-data').textContent).toContain('Acme');
    expect(screen.getByTestId('client-data').textContent).not.toContain('SECRET-TAX');
  });

  it('clears cached details when save reauthorization denies the source project', async () => {
    actions.updateClient.mockResolvedValueOnce({ permissionError: 'Permission denied: Cannot read project client' } as any);
    renderQuickView({ client_id: 'client-1', client_name: 'Acme', properties: {} } as any);

    await screen.findByTestId('client-data');
    fireEvent.click(screen.getByRole('button', { name: 'Edit client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Failed to load client details');
    expect(screen.queryByTestId('client-data')).toBeNull();
  });

  it('uses the authorized loader on refresh and clears cached details when access is revoked', async () => {
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    actions.entraFeatureEnabled = true;
    actions.entraCanManage = true;
    actions.startEntraSync.mockResolvedValue({ success: true, data: { workflowId: 'run-1' } });
    actions.loadClient.mockResolvedValueOnce({ client_id: 'client-1', client_name: 'Acme', properties: {}, entra_tenant_id: 'entra-tenant-1',
      quickViewAccess: { redactedFields: [], canUpdate: true, canDelete: false, canManageLocations: true, canCreateTicket: true } } as any);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'completed' }) })));
    renderQuickView({
      client_id: 'client-1', client_name: 'Acme', properties: {}, entra_tenant_id: 'entra-tenant-1', tax_id_number: null,
    } as any);

    await screen.findByRole('button', { name: 'Sync Entra now' });
    actions.loadClient.mockRejectedValueOnce(new Error('Permission denied: Cannot read project client'));
    fireEvent.click(screen.getByRole('button', { name: 'Sync Entra now' }));
    await waitFor(() => expect(actions.startEntraSync).toHaveBeenCalled());
    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-1', 'project-1'), { timeout: 6000 });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('client-data')).toBeNull();
  }, 8000);

  it.each([
    {
      label: 'allowed when logo fields are unrestricted',
      access: { redactedFields: [], writeRestrictedFields: [], canUpdate: true },
      expectedCanModify: 'true',
    },
    {
      label: 'allowed when only client_name is write-restricted',
      access: { redactedFields: [], writeRestrictedFields: ['client_name'], canUpdate: true },
      expectedCanModify: 'true',
    },
    {
      label: 'disabled when square logo is read-hidden',
      access: { redactedFields: ['logoUrl'], writeRestrictedFields: [], canUpdate: true },
      expectedCanModify: 'false',
    },
    {
      label: 'disabled when wide logo is read-hidden',
      access: { redactedFields: ['logoWideUrl'], writeRestrictedFields: [], canUpdate: true },
      expectedCanModify: 'false',
    },
    {
      label: 'disabled when client_name is read-hidden',
      access: { redactedFields: ['client_name'], writeRestrictedFields: [], canUpdate: true },
      expectedCanModify: 'false',
    },
    {
      label: 'disabled when square logo is write-restricted',
      access: { redactedFields: [], writeRestrictedFields: ['logoUrl'], canUpdate: true },
      expectedCanModify: 'false',
    },
    {
      label: 'disabled when wide logo is write-restricted',
      access: { redactedFields: [], writeRestrictedFields: ['logoWideUrl'], canUpdate: true },
      expectedCanModify: 'false',
    },
    {
      label: 'disabled when client update access is false',
      access: { redactedFields: [], writeRestrictedFields: [], canUpdate: false },
      expectedCanModify: 'false',
    },
  ])('sets logo control canModify as $label', async ({ access, expectedCanModify }) => {
    actions.loadClient.mockResolvedValueOnce({
      client_id: 'client-1',
      client_name: 'Acme',
      client_type: 'company',
      properties: {},
      quickViewAccess: {
        canDelete: false,
        canManageLocations: true,
        canCreateTicket: true,
        ...access,
      },
    } as any);

    render(<ClientQuickView clientId="client-1" isInDrawer quickView sourceProjectId="project-1" />);

    const logoUpload = await screen.findByTestId('entity-image-upload');
    expect(logoUpload).toHaveAttribute('data-can-modify', expectedCanModify);
  });

});
