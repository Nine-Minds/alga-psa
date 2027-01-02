// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue ?? _key }) }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: (props: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/FieldWarnings', () => ({ FieldWarnings: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('./ClientLanguagePreference', () => ({ ClientLanguagePreference: () => null }));
vi.mock('./ClientLocations', () => ({ default: () => null }));
vi.mock('@radix-ui/themes', () => ({ Heading: ({ children }: any) => <h1>{children}</h1>, Flex: ({ children }: any) => <div>{children}</div>, Text: ({ children, as: Tag = 'div', ...props }: any) => <Tag {...props}>{children}</Tag> }));

const actions = vi.hoisted(() => ({
  updateClient: vi.fn(),
  toastSuccess: vi.fn(),
  router: { refresh: vi.fn(), push: vi.fn(), replace: vi.fn() },
  getSlaPolicies: vi.fn(async () => []),
}));
vi.mock('@alga-psa/clients/actions', () => ({
  updateClient: actions.updateClient, uploadClientLogo: vi.fn(), deleteClientLogo: vi.fn(), recropClientLogo: vi.fn(), getClientLogoChangeAccess: vi.fn(async () => true),
  addClientInboundEmailDomain: vi.fn(), removeClientInboundEmailDomain: vi.fn(),
  setClientInboundEmailDomainAutoCreateContacts: vi.fn(), addClientNameAlias: vi.fn(), removeClientNameAlias: vi.fn(),
  listClientInboundEmailDomains: vi.fn(async () => []),
  listClientNameAliases: vi.fn(async () => []),
  listInboundTicketDestinationOptions: vi.fn(async () => []),
}));
vi.mock('../../actions/queryActions', () => ({ getAllClients: vi.fn(async () => []) }));
vi.mock('../../lib/usersHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => null), getAllUsersBasicAsync: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: vi.fn(async () => []), isTagActionError: () => false }));
vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({ useDocumentsCrossFeature: () => ({ renderDocuments: () => null }) }));
vi.mock('../../context/ClientCrossFeatureContext', () => ({ useClientCrossFeature: () => ({ getSlaPolicies: actions.getSlaPolicies, renderSurveySummaryCard: () => null, renderClientAssets: () => null, renderHourBlocksSection: () => null, renderClientOpportunities: () => null, renderClientTickets: () => null, renderClientRecurringTickets: () => null, renderQuickAddTicket: () => null }) }));
vi.mock('next/navigation', () => ({ useRouter: () => actions.router, usePathname: () => '/msp/clients/client-1', useSearchParams: () => new URLSearchParams('tab=details') }));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({}), DeleteEntityDialog: () => null, handleError: vi.fn() }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ isActionMessageError: () => false, isActionPermissionError: () => false, getErrorMessage: String }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ usePageSaveShortcut: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: { success: actions.toastSuccess, error: vi.fn() } }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({ withDataAutomationId: (component: any) => component }));
vi.mock('./useEntraSyncPermission', () => ({ useEntraSyncPermission: () => ({ canManage: false }) }));
vi.mock('./useHuduClientTab', () => ({ useHuduClientTab: () => ({ visible: false }) }));
vi.mock('./useCredentialsVaultTab', () => ({ useCredentialsVaultTab: () => ({ visible: false }) }));
vi.mock('./useClientEquipmentTab', () => ({ useClientEquipmentTab: () => ({ visible: false }) }));
// Render the page's registered Details focus view without unrelated command-center requests.
vi.mock('./command-center/ClientCommandCenter', () => ({ default: ({ tabs }: any) => <>{tabs.find((tab: any) => tab.id === 'details')?.content}</> }));
vi.mock('../contacts/ClientContactsList', () => ({ default: () => null }));
vi.mock('./BillingConfiguration', () => ({ default: () => null }));
vi.mock('./ClientChecklistsTab', () => ({ default: () => null }));
vi.mock('../interactions/InteractionsFeed', () => ({ default: () => null }));
vi.mock('./MergeClientsDialog', () => ({ default: () => null }));
vi.mock('./TaxSettingsForm', () => ({ default: () => null }));
vi.mock('./ClientContractLineDashboard', () => ({ default: () => null }));
vi.mock('./command-center/ClientSoftwareView', () => ({ default: () => null }));
vi.mock('./HuduClientTab', () => ({ default: () => null }));
vi.mock('./HuduClientPasswordsTab', () => ({ default: () => null }));
vi.mock('./HuduClientDocumentsSection', () => ({ default: () => null }));
vi.mock('./panels/ClientNotesPanel', () => ({ ClientNotesPanel: () => null }));
vi.mock('./ClientCredentialsTab', () => ({ ClientCredentialsTab: () => null }));
vi.mock('./ClientEquipmentTab', () => ({ ClientEquipmentTab: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null, usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }) }));
vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({ PrintableDetailHeader: () => null }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/TimezonePicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null, DialogContent: () => null }));
import ClientDetails from './ClientDetails';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('regular ClientDetails page save', () => {
  it('edits and saves ordinary client data without quick-view capabilities', async () => {
    const client = { client_id: 'client-1', client_name: 'Acme', client_type: 'company', properties: {}, is_inactive: false } as any;
    actions.updateClient.mockImplementation(async (_id: string, patch: any) => ({ ...client, ...patch }));
    render(<ClientDetails client={client} />);
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    expect(name).toBeEnabled();
    const save = document.getElementById('save-client-changes-btn')!;
    expect(save).toBeEnabled();
    fireEvent.change(name, { target: { value: 'Acme Updated' } });
    fireEvent.blur(name);
    fireEvent.click(save);
    await waitFor(() => expect(actions.updateClient).toHaveBeenCalledWith('client-1', expect.objectContaining({ client_name: 'Acme Updated' })));
    await waitFor(() => expect(actions.toastSuccess).toHaveBeenCalledWith('Client details saved successfully.'));
    expect(actions.updateClient).toHaveBeenCalledOnce();
    expect(name.value).toBe('Acme Updated');
    expect(client.client_name).toBe('Acme');
  });
});
