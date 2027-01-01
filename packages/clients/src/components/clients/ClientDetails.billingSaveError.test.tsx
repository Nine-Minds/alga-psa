/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { IClient } from '@alga-psa/types';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';

const saveClientBillingConfigurationMock = vi.hoisted(() => vi.fn());
const toastSuccessMock = vi.hoisted(() => vi.fn());
const toastErrorMock = vi.hoisted(() => vi.fn());
const toastCustomMock = vi.hoisted(() => vi.fn());

let currentSearchParams = new URLSearchParams('tab=billing');

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/msp/clients/client-1',
  useSearchParams: () => currentSearchParams,
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
    custom: (...args: unknown[]) => toastCustomMock(...args),
  },
}));

vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: vi.fn().mockResolvedValue(true),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
  isTagActionError: () => false,
}));

vi.mock('@alga-psa/tags/context', () => ({
  useTags: () => ({ tags: [] }),
}));

vi.mock('../../lib/usersHelpers', () => ({
  getAllUsersBasicAsync: vi.fn().mockResolvedValue([]),
  getCurrentUserAsync: vi.fn().mockResolvedValue(null),
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ renderDocuments: () => null }),
}));

vi.mock('../../context/ClientCrossFeatureContext', () => ({
  useClientCrossFeature: () => ({
    renderQuickAddTicket: () => null,
    getTicketFormOptions: vi.fn().mockResolvedValue(null),
    renderSurveySummaryCard: () => null,
    renderClientAssets: () => null,
    renderClientAudits: () => null,
    hasClientAuditsAccess: undefined,
    getClientSoftwareSummary: null,
    renderHourBlocksSection: () => null,
    renderClientOpportunities: () => null,
    renderClientTickets: () => null,
    renderClientRecurringTickets: () => null,
    getSlaPolicies: vi.fn().mockResolvedValue([]),
    openTicketDetails: null,
    renderClientCoManagedIntegration: null,
  }),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: vi.fn().mockResolvedValue(null),
  saveClientBillingConfiguration: (...args: unknown[]) => saveClientBillingConfigurationMock(...args),
  uploadClientLogo: vi.fn(),
  deleteClientLogo: vi.fn(),
  recropClientLogo: vi.fn(),
  deleteClient: vi.fn(),
  validateClientDeletion: vi.fn(),
  reactivateClientContacts: vi.fn(),
  deactivateClientContacts: vi.fn(),
  markClientInactiveWithContacts: vi.fn(),
  markClientActiveWithContacts: vi.fn(),
  listClientInboundEmailDomains: vi.fn().mockResolvedValue([]),
  addClientInboundEmailDomain: vi.fn(),
  removeClientInboundEmailDomain: vi.fn(),
  setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
  listClientNameAliases: vi.fn().mockResolvedValue([]),
  addClientNameAlias: vi.fn(),
  removeClientNameAlias: vi.fn(),
  listInboundTicketDestinationOptions: vi.fn().mockResolvedValue([]),
  startClientEntraSync: vi.fn(),
  getContactsByClient: vi.fn().mockResolvedValue([]),
  getClientBillingSetupBundle: vi.fn().mockResolvedValue({
    taxRates: { ok: true, data: [] },
    clientTaxRates: { ok: true, data: [] },
  }),
  getClientTaxRates: vi.fn().mockResolvedValue([]),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));

vi.mock('../../actions/clientPickerActions', () => ({
  searchClientsForPicker: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../lib/billingHelpers', () => ({
  getClientBillingWritePermissions: vi.fn().mockResolvedValue({ canUpdateBilling: true, canUpdateClient: true }),
  getTaxRatesAsync: vi.fn().mockResolvedValue([]),
  setClientTemplateAsync: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  __esModule: true,
  default: ({ tabs, value, defaultTab }: {
    tabs: TabContent[];
    value?: string;
    defaultTab?: string;
  }) => {
    const active = value ?? defaultTab ?? tabs[0]?.id ?? '';
    const activeTab = tabs.find((tab) => tab.id === active);
    return <div data-testid="custom-tabs">{activeTab?.content ?? null}</div>;
  },
}));

vi.mock('@alga-psa/ui/components/Tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <button type="button">{children}</button>,
}));

vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({ __esModule: true, default: () => null }));
vi.mock('./command-center/ClientCommandCenter', () => ({ __esModule: true, default: () => null }));
vi.mock('./ClientDetailsTabContent', () => ({ ClientDetailsTabContent: () => null }));
vi.mock('./useEntraSyncPermission', () => ({ useEntraSyncPermission: () => ({ canManage: false, loading: false }) }));
vi.mock('./useHuduClientTab', () => ({ useHuduClientTab: () => ({ visible: false, mapped: false, loading: false }) }));
vi.mock('./useCredentialsVaultTab', () => ({ useCredentialsVaultTab: () => ({ visible: false, loading: false }) }));
vi.mock('./useClientEquipmentTab', () => ({ useClientEquipmentTab: () => ({ visible: false, loading: false }) }));
vi.mock('./useClientAuditsTab', () => ({ useClientAuditsTab: () => ({ visible: false, loading: false }) }));
vi.mock('./useClientServiceSummaryTab', () => ({ useClientServiceSummaryTab: () => ({ visible: false, loading: false }) }));

vi.mock('./ClientChecklistsTab', () => ({ __esModule: true, default: () => null }));
vi.mock('./ClientLocations', () => ({ __esModule: true, default: () => null }));
vi.mock('./TaxSettingsForm', () => ({ __esModule: true, default: () => null }));
vi.mock('./ClientContractLineDashboard', () => ({ __esModule: true, default: () => null }));
vi.mock('./panels/ClientNotesPanel', () => ({ ClientNotesPanel: () => null }));
vi.mock('./HuduClientTab', () => ({ __esModule: true, default: () => null }));
vi.mock('./HuduClientPasswordsTab', () => ({ __esModule: true, default: () => null }));
vi.mock('./HuduClientDocumentsSection', () => ({ __esModule: true, default: () => null }));
vi.mock('./ClientCredentialsTab', () => ({ ClientCredentialsTab: () => null }));
vi.mock('./ClientEquipmentTab', () => ({ ClientEquipmentTab: () => null }));
vi.mock('./MergeClientsDialog', () => ({ __esModule: true, default: () => null }));
vi.mock('../contacts/ClientContactsList', () => ({ __esModule: true, default: () => null }));
vi.mock('../contacts/QuickAddContact', () => ({ __esModule: true, default: () => null }));
vi.mock('../interactions/InteractionsFeed', () => ({ __esModule: true, default: () => null }));
vi.mock('./command-center/ClientSoftwareView', () => ({ __esModule: true, default: () => null }));

// Unrelated BillingConfiguration sub-sections (keep real BillingConfiguration itself)
vi.mock('./BillingConfigForm', () => ({
  default: ({ handleSelectChange }: { handleSelectChange: (field: string) => (value: string) => void }) => (
    <button type="button" id="change-test-currency" onClick={() => handleSelectChange('default_currency_code')('AUD')}>
      Set currency to AUD
    </button>
  ),
}));
vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientContractAssignment', () => ({ default: () => null }));
vi.mock('./ClientBillingProfiles', () => ({ default: () => null }));
vi.mock('./ClientBillingSchedule', () => ({ ClientBillingSchedule: () => null }));

vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: () => null,
  usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }),
}));
vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({ PrintableDetailHeader: () => null }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/TimezonePicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: (Comp: React.ComponentType) => Comp,
}));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (config?: { id?: string }) => ({
    automationIdProps: config?.id ? { id: config.id } : {},
    updateMetadata: vi.fn(),
  }),
}));
vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageSaveShortcut: () => {},
  useRadixEscapeOwner: () => {},
}));
vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
  useDrawer: () => ({ closeDrawer: vi.fn() }),
  handleError: vi.fn(),
}));

import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import ClientDetails from './ClientDetails';

const CONFLICT_MESSAGE =
  'Cannot update the system-managed default contract currency from USD to AUD because non-voided invoices reference it.';
const PERMISSION_MESSAGE = 'Permission denied: You do not have permission to update clients';
const FALLBACK_MESSAGE = 'Failed to save billing configuration';

const baseClient: IClient = {
  client_id: 'client-1',
  client_name: 'Legacy USD Co',
  client_type: 'company',
  is_inactive: false,
  default_currency_code: 'USD',
  properties: {},
} as IClient;

describe('ClientDetails -> BillingConfiguration save error seam', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams('tab=billing');
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('preserves returned actionError from saveClientBillingConfiguration through handleBillingConfigSave into BillingConfiguration dialog and toast', async () => {
    saveClientBillingConfigurationMock.mockResolvedValue(actionError(CONFLICT_MESSAGE));

    render(<ClientDetails id="client-details" client={baseClient} contacts={[]} isInDrawer />);

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(document.getElementById('change-test-currency')!);
    await userEvent.click(saveButton);

    await waitFor(() => {
      expect(saveClientBillingConfigurationMock).toHaveBeenCalledTimes(1);
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(CONFLICT_MESSAGE)).toBeInTheDocument();
    });

    expect(document.getElementById('billing-config-error-dialog')?.textContent).not.toContain(FALLBACK_MESSAGE);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(CONFLICT_MESSAGE);
    expect(toastCustomMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('preserves returned permissionError from saveClientBillingConfiguration through handleBillingConfigSave into BillingConfiguration dialog and permission toast', async () => {
    saveClientBillingConfigurationMock.mockResolvedValue(permissionError(PERMISSION_MESSAGE));

    render(<ClientDetails id="client-details" client={baseClient} contacts={[]} isInDrawer />);

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(document.getElementById('change-test-currency')!);
    await userEvent.click(saveButton);

    await waitFor(() => {
      expect(saveClientBillingConfigurationMock).toHaveBeenCalledTimes(1);
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(PERMISSION_MESSAGE)).toBeInTheDocument();
    });

    expect(toastCustomMock).toHaveBeenCalledTimes(1);
    const customRenderer = toastCustomMock.mock.calls[0][0] as (t: { visible: boolean }) => React.ReactElement;
    const { container } = render(customRenderer({ visible: true }));
    expect(container.textContent).toContain(PERMISSION_MESSAGE);
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('masks unexpected thrown Error from saveClientBillingConfiguration behind fallback copy without leaking raw exception detail', async () => {
    saveClientBillingConfigurationMock.mockRejectedValue(new Error('relation "contracts" does not exist'));

    render(<ClientDetails id="client-details" client={baseClient} contacts={[]} isInDrawer />);

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(document.getElementById('change-test-currency')!);
    await userEvent.click(saveButton);

    await waitFor(() => {
      expect(saveClientBillingConfigurationMock).toHaveBeenCalledTimes(1);
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(FALLBACK_MESSAGE)).toBeInTheDocument();
    });

    expect(document.getElementById('billing-config-error-dialog')?.textContent).not.toContain('relation "contracts"');
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(FALLBACK_MESSAGE);
    expect(toastCustomMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });
});
