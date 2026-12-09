/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IClient } from '@alga-psa/types';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';

const pushMock = vi.fn();
const replaceMock = vi.fn();
const checkCurrentUserPermissionMock = vi.fn();
const entityImageUploadPropsSpy = vi.fn();
const commandCenterPropsSpy = vi.fn();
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
  listClientInboundEmailDomains: vi.fn().mockResolvedValue([]),
  addClientInboundEmailDomain: vi.fn(),
  removeClientInboundEmailDomain: vi.fn(),
  setClientInboundEmailDomainAutoCreateContacts: vi.fn(),
  listClientNameAliases: vi.fn().mockResolvedValue([]),
  addClientNameAlias: vi.fn(),
  removeClientNameAlias: vi.fn(),
  listInboundTicketDestinationOptions: vi.fn().mockResolvedValue([]),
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
      />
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
vi.mock('./BillingConfiguration', () => ({ __esModule: true, default: () => null }));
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

vi.mock('@radix-ui/themes', () => ({
  Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  Heading: ({ children }: { children: React.ReactNode }) => <h1>{children}</h1>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, onClick, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button id={id} onClick={onClick} {...rest}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({ id }: { id: string }) => <button id={id} type="button">Print</button>,
}));

vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({
  PrintableDetailHeader: () => null,
}));

vi.mock('@alga-psa/ui/components/BackNav', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <a href="/msp/clients">{children}</a>,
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
  useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }),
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
  });

  it('shows Edit details button when client:update is granted and opens details focus view with ?tab=details', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(true);

    render(<ClientDetails id="client-details" client={baseClient} />);

    const editButton = await screen.findByRole('button', { name: 'Edit details' });
    expect(editButton).toHaveAttribute('id', 'client-details-edit-details-button');
    expect(screen.getByTestId('entity-image-upload')).toHaveAttribute('data-can-modify', 'true');
    expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-can-update-client', 'true');

    fireEvent.click(editButton);

    await waitFor(() => {
      expect(screen.getByTestId('client-command-center')).toHaveAttribute('data-active-tab', 'details');
    });
    expect(replaceMock).toHaveBeenCalledWith('/msp/clients/client-1?tab=details');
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
});
