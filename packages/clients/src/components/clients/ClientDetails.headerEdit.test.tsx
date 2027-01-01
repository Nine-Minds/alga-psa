/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { updateClient } from '@alga-psa/clients/actions';
import { toast } from 'react-hot-toast';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IClient } from '@alga-psa/types';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';

const pushMock = vi.fn();
const replaceMock = vi.fn();
const checkCurrentUserPermissionMock = vi.fn();
const entityImageUploadPropsSpy = vi.fn();
const commandCenterPropsSpy = vi.fn();
const findTagsByEntityIdMock = vi.fn();
const getAllUsersBasicAsyncMock = vi.fn();
const getSlaPoliciesMock = vi.fn();
const listClientInboundEmailDomainsMock = vi.fn();
const listInboundTicketDestinationOptionsMock = vi.fn();
const listClientNameAliasesMock = vi.fn();
const getClientBillingSetupBundleMock = vi.fn();
const getClientBillingWritePermissionsMock = vi.fn();
const setClientTemplateAsyncMock = vi.fn();
let currentSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock, refresh: vi.fn() }),
  usePathname: () => '/msp/clients/client-1',
  useSearchParams: () => currentSearchParams,
}));

vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: (...args: unknown[]) => checkCurrentUserPermissionMock(...args),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityId: (...args: unknown[]) => findTagsByEntityIdMock(...args),
  isTagActionError: () => false,
}));

vi.mock('@alga-psa/tags/context', () => ({
  useTags: () => ({ tags: [] }),
}));

vi.mock('../../lib/usersHelpers', () => ({
  getAllUsersBasicAsync: (...args: unknown[]) => getAllUsersBasicAsyncMock(...args),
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
    getSlaPolicies: (...args: unknown[]) => getSlaPoliciesMock(...args),
    openTicketDetails: null,
    renderClientCoManagedIntegration: null,
  }),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: vi.fn().mockResolvedValue(null),
  getClientBillingSetupBundle: (...args: unknown[]) => getClientBillingSetupBundleMock(...args),
  getInvoiceCopyRecipients: vi.fn(),
  saveInvoiceCopyRecipients: vi.fn(),
  getClientTaxRates: vi.fn(),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
  updateClient: vi.fn().mockResolvedValue({}),
  uploadClientLogo: vi.fn(),
  deleteClientLogo: vi.fn(),
  recropClientLogo: vi.fn(),
  deleteClient: vi.fn(),
  validateClientDeletion: vi.fn(),
  reactivateClientContacts: vi.fn(),
  deactivateClientContacts: vi.fn(),
  markClientInactiveWithContacts: vi.fn(),
  markClientActiveWithContacts: vi.fn(),
  listClientInboundEmailDomains: (...args: unknown[]) => listClientInboundEmailDomainsMock(...args),
  addClientInboundEmailDomain: vi.fn(),
  removeClientInboundEmailDomain: vi.fn(),
  setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
  listClientNameAliases: (...args: unknown[]) => listClientNameAliasesMock(...args),
  addClientNameAlias: vi.fn(),
  removeClientNameAlias: vi.fn(),
  listInboundTicketDestinationOptions: (...args: unknown[]) => listInboundTicketDestinationOptionsMock(...args),
  startClientEntraSync: vi.fn(),
}));

vi.mock('../../actions/clientPickerActions', () => ({
  searchClientsForPicker: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    entityImageUploadPropsSpy(props);
    return (
      <div
        data-testid="entity-image-upload"
        data-can-modify={String(props.canModify)}
      />
    );
  },
}));

vi.mock('./command-center/ClientCommandCenter', () => {
  function MockClientCommandCenter(props: {
    tabs: TabContent[];
    openTabRequest?: { tabId: string; nonce: number } | null;
    onTabUrlChange: (tabId: string | null) => void;
    canUpdateClient?: boolean;
  }) {
    commandCenterPropsSpy(props);
    const [activeTabId, setActiveTabId] = React.useState<string | null>(null);
    const lastNonceRef = React.useRef<number | null>(null);

    React.useEffect(() => {
      if (!props.openTabRequest || lastNonceRef.current === props.openTabRequest.nonce) return;
      lastNonceRef.current = props.openTabRequest.nonce;
      setActiveTabId(props.openTabRequest.tabId);
      props.onTabUrlChange(props.openTabRequest.tabId);
    }, [props.openTabRequest, props.onTabUrlChange]);

    return (
      <div
        data-testid="client-command-center"
        data-active-tab={activeTabId ?? ''}
        data-can-update-client={String(Boolean(props.canUpdateClient))}
      >
        <button type="button" onClick={() => setActiveTabId('billing')}>Open Billing</button>
        <button type="button" onClick={() => setActiveTabId(null)}>Return to overview</button>
        {props.tabs.find((tab) => tab.id === activeTabId)?.content}
      </div>
    );
  }
  return {
    __esModule: true,
    default: MockClientCommandCenter,
  };
});

vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  __esModule: true,
  default: ({ tabs, value, defaultTab, onTabChange }: {
    tabs: TabContent[];
    value?: string;
    defaultTab?: string;
    onTabChange?: (tabId: string) => void;
  }) => {
    const active = value ?? defaultTab ?? tabs[0]?.id ?? '';
    return (
      <div data-testid="custom-tabs" data-active-tab={active}>
        {tabs.map((tab) => (
          <button key={tab.id} type="button" onClick={() => onTabChange?.(tab.id)}>
            {tab.label}
          </button>
        ))}
      </div>
    );
  },
}));

vi.mock('./ClientDetailsTabContent', () => ({
  ClientDetailsTabContent: () => <div data-testid="details-tab-content" />,
}));

vi.mock('./useEntraSyncPermission', () => ({
  useEntraSyncPermission: () => ({ canManage: false, loading: false }),
}));

vi.mock('./useHuduClientTab', () => ({
  useHuduClientTab: () => ({ visible: false, mapped: false, loading: false }),
}));

vi.mock('./useCredentialsVaultTab', () => ({
  useCredentialsVaultTab: () => ({ visible: false, loading: false }),
}));

vi.mock('./useClientEquipmentTab', () => ({
  useClientEquipmentTab: () => ({ visible: false, loading: false }),
}));

vi.mock('./useClientAuditsTab', () => ({
  useClientAuditsTab: () => ({ visible: false, loading: false }),
}));

vi.mock('./ClientChecklistsTab', () => ({ __esModule: true, default: () => null }));
vi.mock('../../lib/billingHelpers', () => ({
  getTaxRatesAsync: vi.fn(),
  getInvoiceTemplatesAsync: vi.fn(),
  getDefaultTemplateAsync: vi.fn(),
  getActiveTaxRegionsAsync: vi.fn(),
  getClientBillingWritePermissions: (...args: unknown[]) => getClientBillingWritePermissionsMock(...args),
  setClientTemplateAsync: (...args: unknown[]) => setClientTemplateAsyncMock(...args),
}));
vi.mock('../../actions/clientBillingProfileActions', () => ({
  getClientPaymentTerms: vi.fn().mockResolvedValue([]),
  getTenantDefaultPaymentTerms: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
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


vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({
    id,
    children,
    onClick,
    variant,
    size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button id={id} onClick={onClick} data-variant={variant} data-size={size} {...rest}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({
    id,
    variant,
    size,
    className,
  }: {
    id: string;
    variant?: string;
    size?: string;
    className?: string;
  }) => (
    <button id={id} type="button" data-variant={variant} data-size={size} className={className}>Print</button>
  ),
}));

vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({
  PrintableDetailHeader: () => null,
}));

vi.mock('@alga-psa/ui/components/BackNav', () => ({
  __esModule: true,
  default: ({ href, backTo }: { href?: string; backTo: string }) => <a href={href}>{backTo}</a>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: () => null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/TimezonePicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ label, value, placeholder, disabled, options, onValueChange }: {
    label?: string;
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    options: { value: string; label: React.ReactNode }[];
    onValueChange: (value: string) => void;
  }) => (
    <select aria-label={label} value={value ?? ''} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {!options.some((option) => option.value === '') && <option value="">{placeholder}</option>}
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {typeof option.label === 'string' ? option.label : option.value}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: () => null }));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: (Comp: React.ComponentType) => Comp,
}));

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace('{{name}}', String(options?.name ?? ''));
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageSaveShortcut: () => {},
}));

vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
  useDrawer: () => ({ closeDrawer: vi.fn() }),
  handleError: vi.fn(),
}));

import ClientDetails from './ClientDetails';

const baseClient: IClient = {
  client_id: 'client-1',
  client_name: 'Acme Corp',
  client_type: 'company',
  is_inactive: false,
  properties: {},
} as IClient;

describe('ClientDetails header edit button and client:update gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams();
    findTagsByEntityIdMock.mockResolvedValue([]);
    getAllUsersBasicAsyncMock.mockResolvedValue([]);
    getSlaPoliciesMock.mockResolvedValue([]);
    listClientInboundEmailDomainsMock.mockResolvedValue([]);
    listInboundTicketDestinationOptionsMock.mockResolvedValue([]);
    listClientNameAliasesMock.mockResolvedValue([]);
  });

  it('shows Edit details button when client:update is granted and opens details focus view with ?tab=details', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    render(<ClientDetails id="client-details" client={baseClient} />);

    const editButton = await screen.findByRole('button', { name: 'Edit details' });
    expect(editButton).toHaveAttribute('id', 'client-details-edit-details-button');
    expect(screen.getByTestId('entity-image-upload')).toHaveAttribute('data-can-modify', 'true');
    expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-can-update-client', 'true');

    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(editButton);

    await waitFor(() => {
      expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-active-tab', 'details');
    });
    expect(replaceStateSpy).toHaveBeenCalledWith(window.history.state, '', '/msp/clients/client-1?tab=details');
    expect(replaceMock).not.toHaveBeenCalled();
    replaceStateSpy.mockRestore();
  });

  it('hides Edit details button and disables logo and RecordCard editing when client:update is denied', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(false);

    render(<ClientDetails id="client-details" client={baseClient} />);

    await waitFor(() => expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('client', 'update'));
    expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
    expect(screen.getByTestId('entity-image-upload')).toHaveAttribute('data-can-modify', 'false');
    expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-can-update-client', 'false');
  });

  it('fails closed when client:update probe rejects', async () => {
    checkCurrentUserPermissionMock.mockRejectedValue(new Error('rbac failed'));

    render(<ClientDetails id="client-details" client={baseClient} />);

    await waitFor(() => expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('client', 'update'));
    expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
    expect(screen.getByTestId('entity-image-upload')).toHaveAttribute('data-can-modify', 'false');
    expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-can-update-client', 'false');
  });

  it('does not render Edit details button in quickView mode', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    render(<ClientDetails id="client-details" client={baseClient} quickView />);

    await waitFor(() => expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('client', 'update'));
    expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  });

  it('switches to the details tab in drawer mode when Edit details is clicked', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);
    currentSearchParams = new URLSearchParams('tab=contacts');

    render(<ClientDetails id="client-details" client={baseClient} isInDrawer />);

    const editButton = await screen.findByRole('button', { name: 'Edit details' });
    expect(screen.getByTestId('custom-tabs')).toHaveAttribute('data-active-tab', 'contacts');

    fireEvent.click(editButton);

    await waitFor(() => {
      expect(screen.getByTestId('custom-tabs')).toHaveAttribute('data-active-tab', 'details');
    });
    expect(pushMock).toHaveBeenCalledWith('/msp/clients/client-1?tab=details');
  });

  it('renders one header row with BackNav before the logo, primary Edit details paired with heading, and clean ghost secondary toolbar actions', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    const { container } = render(
      <ClientDetails
        id="client-details"
        client={baseClient}
        submitServiceRequestHref="/msp/service-requests/new?clientId=client-1"
      />
    );

    const backLink = screen.getByRole('link', { name: 'clients' });
    expect(backLink).toHaveAttribute('href', '/msp/clients');
    expect(backLink.closest('[data-print-hide]')).not.toBeNull();

    const heading = screen.getByRole('heading', { name: 'Acme Corp' });
    const titleRow = backLink.closest('[data-print-hide]')!.parentElement!;
    expect(titleRow.firstElementChild).toContainElement(backLink);
    expect(titleRow).toContainElement(heading);
    const editButton = await screen.findByRole('button', { name: 'Edit details' });
    expect(editButton).toHaveAttribute('data-variant', 'default');
    expect(editButton).toHaveAttribute('data-size', 'sm');
    expect(editButton).toHaveAttribute('data-print-hide');
    expect(editButton.parentElement).toBe(heading.parentElement);

    const toolbar = container.querySelector('[data-client-header-actions]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.closest('[data-print-hide]')).not.toBeNull();

    const submitButton = screen.getByRole('button', { name: 'Submit service request' });
    expect(submitButton).toHaveAttribute('id', 'client-details-submit-service-request-button');
    expect(submitButton).toHaveAttribute('data-variant', 'ghost');
    expect(submitButton).toHaveAttribute('data-size', 'sm');
    expect(submitButton.className).toContain('gap-1.5 whitespace-nowrap');
    expect(submitButton.className).not.toContain('border-[rgb(var(--color-primary-500)/0.30)]');
    expect(submitButton.querySelector('svg')).not.toBeNull();
    expect(toolbar).toContainElement(submitButton);

    const printButton = screen.getByRole('button', { name: 'Print' });
    expect(printButton).toHaveAttribute('id', 'client-details-print-button');
    expect(printButton).toHaveAttribute('data-variant', 'ghost');
    expect(printButton).toHaveAttribute('data-size', 'sm');
    expect(printButton.className).toContain('whitespace-nowrap');
    expect(printButton.className).not.toContain('bg-[rgb(var(--color-card))]');
    expect(toolbar).toContainElement(printButton);

    const mergeButton = screen.getByRole('button', { name: 'Merge' });
    expect(mergeButton).toHaveAttribute('id', 'client-details-merge-client-button');
    expect(mergeButton).toHaveAttribute('data-variant', 'ghost');
    expect(mergeButton).toHaveAttribute('data-size', 'sm');
    expect(mergeButton.className).toContain('gap-1.5 whitespace-nowrap');
    expect(mergeButton.className).not.toContain('--badge-warning-bg');
    expect(mergeButton.className).not.toContain('--badge-warning-text');
    expect(mergeButton.className).not.toContain('--badge-warning-border');
    expect(toolbar).toContainElement(mergeButton);

    const deleteButton = screen.getByRole('button', { name: 'Delete' });
    expect(deleteButton).toHaveAttribute('id', 'client-details-delete-client-button');
    expect(deleteButton).toHaveAttribute('data-variant', 'destructive');
    expect(deleteButton).toHaveAttribute('data-size', 'sm');
    expect(toolbar).toContainElement(deleteButton);
  });

  it('keeps Open in new tab in the top strip and BackNav in the title row in drawer mode', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    const { container } = render(
      <ClientDetails id="client-details" client={baseClient} isInDrawer />
    );

    const backLink = screen.getByRole('link', { name: 'previous' });
    expect(backLink).toHaveAttribute('href', '/msp/clients');

    const openInNewTabButton = await screen.findByRole('button', { name: 'Open in new tab' });
    expect(openInNewTabButton).toHaveAttribute('id', 'client-details-open-in-new-tab-button');
    expect(openInNewTabButton).toHaveAttribute('data-variant', 'soft');
    expect(openInNewTabButton).toHaveAttribute('data-size', 'sm');

    const topStrip = openInNewTabButton.closest('[data-print-hide]');
    expect(topStrip).not.toBeNull();
    expect(topStrip).not.toContainElement(backLink);
    expect(backLink.closest('[data-print-hide]')!.parentElement).toContainElement(
      screen.getByRole('heading', { name: 'Acme Corp' }),
    );
    expect(topStrip?.className).toContain('mr-8');

    const toolbar = container.querySelector('[data-client-header-actions]');
    expect(toolbar).not.toContainElement(openInNewTabButton);
  });

  it('ignores stale same-client prop snapshots from in-flight ?tab= RSC refreshes while applying fresher or different clients', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    const newerClient = {
      ...baseClient,
      client_name: 'Acme Holdings',
      updated_at: '2026-12-10T15:05:00.000Z',
    } as unknown as IClient;
    const staleClient = {
      ...baseClient,
      client_name: 'Acme Corp',
      updated_at: '2026-12-10T15:00:00.000Z',
    } as unknown as IClient;
    const freshestClient = {
      ...baseClient,
      client_name: 'Acme International',
      updated_at: '2026-12-10T15:10:00.000Z',
    } as unknown as IClient;
    const otherClient = {
      ...baseClient,
      client_id: 'client-2',
      client_name: 'Beta LLC',
      updated_at: '2026-12-10T14:00:00.000Z',
    } as unknown as IClient;

    const { rerender } = render(<ClientDetails id="client-details" client={newerClient} />);
    expect(screen.getByRole('heading', { name: 'Acme Holdings' })).toBeInTheDocument();

    // Older timestamp for same client must not clobber the newer heading.
    rerender(<ClientDetails id="client-details" client={staleClient} />);
    expect(screen.getByRole('heading', { name: 'Acme Holdings' })).toBeInTheDocument();

    // Newer timestamp for same client syncs normally.
    rerender(<ClientDetails id="client-details" client={freshestClient} />);
    expect(screen.getByRole('heading', { name: 'Acme International' })).toBeInTheDocument();

    // Different client_id always syncs regardless of timestamp.
    rerender(<ClientDetails id="client-details" client={otherClient} />);
    expect(screen.getByRole('heading', { name: 'Beta LLC' })).toBeInTheDocument();
  });

  it('loads Details-tab lookups in quickView mode even with isInDrawer=false and ?tab=tickets', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);
    currentSearchParams = new URLSearchParams('tab=tickets');

    render(<ClientDetails id="client-details" client={baseClient} quickView isInDrawer={false} />);

    await waitFor(() => {
      expect(getAllUsersBasicAsyncMock).toHaveBeenCalledTimes(1);
      expect(findTagsByEntityIdMock).toHaveBeenCalledWith('client-1', 'client');
      expect(getSlaPoliciesMock).toHaveBeenCalledTimes(1);
      expect(listClientInboundEmailDomainsMock).toHaveBeenCalledWith('client-1');
      expect(listInboundTicketDestinationOptionsMock).toHaveBeenCalledTimes(1);
      expect(listClientNameAliasesMock).toHaveBeenCalledWith('client-1');
    });
  });

  it('defers Details-tab lookups on full overview until the Details tab is active', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);
    currentSearchParams = new URLSearchParams();

    render(<ClientDetails id="client-details" client={baseClient} />);

    await waitFor(() => expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('client', 'update'));
    expect(getAllUsersBasicAsyncMock).not.toHaveBeenCalled();
    expect(findTagsByEntityIdMock).not.toHaveBeenCalled();
    expect(getSlaPoliciesMock).not.toHaveBeenCalled();
    expect(listClientInboundEmailDomainsMock).not.toHaveBeenCalled();
    expect(listInboundTicketDestinationOptionsMock).not.toHaveBeenCalled();
    expect(listClientNameAliasesMock).not.toHaveBeenCalled();
  });
});

describe('ClientDetails invoice template across Billing remounts', () => {
  const detailed = { template_id: 'detailed', name: 'Detailed' };
  const grouped = { template_id: 'grouped', name: 'Grouped' };
  const standard = { template_id: 'standard', name: 'Standard' };

  beforeEach(() => {
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams();
    checkCurrentUserPermissionMock.mockResolvedValue(false);
    getClientBillingWritePermissionsMock.mockResolvedValue({
      canUpdateBilling: true, canCreateCycle: false, canUpdateClient: false, canCreateTaxRate: false,
    });
    getClientBillingSetupBundleMock.mockResolvedValue({
      taxRates: { ok: true, data: [] },
      clientTaxRates: { ok: true, data: [] },
      invoiceTemplates: { ok: true, data: [detailed, grouped, standard] },
      defaultInvoiceTemplate: { ok: true, data: standard },
      tenantDefaultPaymentTerms: { ok: true, data: 'net_30' },
      taxRegions: { ok: true, data: [] },
      invoiceCopyRecipients: { ok: true, data: { recipients: [], candidates: [] } },
    });
  });

  function templateFixture() {
    let persistedTemplate: string | null = detailed.template_id;
    setClientTemplateAsyncMock.mockImplementation(async (clientId: string, templateId: string | null) => {
      expect(clientId).toBe(baseClient.client_id);
      persistedTemplate = templateId;
    });
    return {
      savedTemplate: () => persistedTemplate,
      renderClient: () => render(
        <ClientDetails id="client-details" client={{ ...baseClient, invoice_template_id: persistedTemplate ?? undefined }} contacts={[]} />,
      ),
    };
  }

  const templateSelect = () => screen.getByRole('combobox', { name: 'Invoice template' });
  const openBilling = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Open Billing' }));
    await waitFor(() => expect(templateSelect()).toBeEnabled());
  };
  const remountBilling = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Return to overview' }));
    expect(screen.queryByRole('combobox', { name: 'Invoice template' })).toBeNull();
    await openBilling();
  };
  const saveTemplate = async (templateId: string, successCount: number) => {
    await userEvent.selectOptions(templateSelect(), templateId);
    await userEvent.click(screen.getByRole('button', { name: 'Save billing configuration' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(successCount));
  };
  const expectInheritedDefault = () => {
    expect(templateSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Using default template: Standard' })).toHaveProperty('selected', true);
  };

  it('persists Detailed → Grouped → Detailed while the client view stays mounted', async () => {
    const fixture = templateFixture();
    const view = fixture.renderClient();
    await openBilling();
    expect(templateSelect()).toHaveValue(detailed.template_id);
    expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-can-update-client', 'false');

    await saveTemplate(grouped.template_id, 1);
    expect(setClientTemplateAsyncMock).toHaveBeenCalledExactlyOnceWith(baseClient.client_id, grouped.template_id);
    expect(fixture.savedTemplate()).toBe(grouped.template_id);
    await remountBilling();
    expect(templateSelect()).toHaveValue(grouped.template_id);

    await saveTemplate(detailed.template_id, 2);
    expect(setClientTemplateAsyncMock).toHaveBeenCalledTimes(2);
    expect(setClientTemplateAsyncMock).toHaveBeenLastCalledWith(baseClient.client_id, detailed.template_id);
    expect(fixture.savedTemplate()).toBe(detailed.template_id);

    view.unmount();
    fixture.renderClient();
    await openBilling();
    expect(templateSelect()).toHaveValue(detailed.template_id);
    expect(updateClient).not.toHaveBeenCalled();
  });

  it('keeps the Standard default after clearing and permits reassignment after switching views', async () => {
    const fixture = templateFixture();
    let view = fixture.renderClient();
    await openBilling();
    expect(templateSelect()).toHaveValue(detailed.template_id);

    await saveTemplate('', 1);
    expect(setClientTemplateAsyncMock).toHaveBeenCalledExactlyOnceWith(baseClient.client_id, null);
    expect(fixture.savedTemplate()).toBeNull();
    await remountBilling();
    expectInheritedDefault();

    await saveTemplate(detailed.template_id, 2);
    expect(setClientTemplateAsyncMock).toHaveBeenCalledTimes(2);
    expect(setClientTemplateAsyncMock).toHaveBeenLastCalledWith(baseClient.client_id, detailed.template_id);
    expect(fixture.savedTemplate()).toBe(detailed.template_id);

    view.unmount();
    view = fixture.renderClient();
    await openBilling();
    expect(templateSelect()).toHaveValue(detailed.template_id);

    await saveTemplate('', 3);
    expect(setClientTemplateAsyncMock).toHaveBeenCalledTimes(3);
    expect(setClientTemplateAsyncMock).toHaveBeenLastCalledWith(baseClient.client_id, null);
    expect(fixture.savedTemplate()).toBeNull();

    view.unmount();
    fixture.renderClient();
    await openBilling();
    expectInheritedDefault();
    expect(updateClient).not.toHaveBeenCalled();
  });
});
