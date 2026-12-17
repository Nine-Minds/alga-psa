/* @vitest-environment jsdom */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import TicketProperties from '../TicketProperties';

const getScheduledHoursForTicketMock = vi.fn();
const getTicketAppointmentRequestsMock = vi.fn();
const getTicketingDisplaySettingsMock = vi.fn();
const getTeamAvatarUrlsBatchActionMock = vi.fn();
const getUserAvatarUrlActionMock = vi.fn();
const getContactAvatarUrlActionMock = vi.fn();
const getUserAvatarUrlsBatchActionMock = vi.fn();
const getUserContactIdMock = vi.fn();

vi.mock('../TicketStopwatchControls', () => ({ TicketStopwatchControls: () => null }));

// The real useContactCreatePermission hook runs; only the server permission check is stubbed, so the
// tests below exercise the gate end to end from the permission result to the picker's Add new.
const checkCurrentUserPermissionsMock = vi.fn();
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: (...args: unknown[]) => checkCurrentUserPermissionsMock(...args),
}));

vi.mock('next/server', () => ({
  NextRequest: class NextRequest {},
  NextResponse: {
    next: vi.fn(),
    json: vi.fn(),
  },
}));

vi.mock('next-auth', () => ({
  __esModule: true,
  default: vi.fn(() => ({
    handlers: {},
    auth: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
  })),
}));

vi.mock('next-auth/lib/env', () => ({
  setEnvDefaults: vi.fn(),
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'unauthenticated' }),
  signOut: vi.fn(),
  SessionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../../actions/ticketActions', () => ({
  getScheduledHoursForTicket: (...args: unknown[]) => getScheduledHoursForTicketMock(...args),
  getTicketAppointmentRequests: (...args: unknown[]) => getTicketAppointmentRequestsMock(...args),
}));

vi.mock('../../../actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: (...args: unknown[]) => getTicketingDisplaySettingsMock(...args),
}));

vi.mock('@alga-psa/tags/components', () => ({
  TagManager: () => <div data-testid="tag-manager" />,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ options = [], value = '', onValueChange }: any) => (
    <select data-testid="custom-select" value={value} onChange={(event) => onValueChange?.(event.target.value)}>
      <option value="" />
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components', () => ({
  ContentCard: ({ children }: any) => <div>{children}</div>,
  useContentCardVariant: () => 'default',
}));

vi.mock('@alga-psa/core', () => ({
  formatMinutesAsHoursAndMinutes: () => '0m',
  utcToLocal: (value: string) => value,
  formatDateTime: (value: string) => value,
  getUserTimeZone: () => 'UTC',
}));

vi.mock('@alga-psa/ui/components/MultiUserPicker', () => ({
  __esModule: true,
  default: () => <div data-testid="multi-user-picker" />,
}));

vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({
  __esModule: true,
  default: () => <div data-testid="multi-user-team-picker" />,
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  __esModule: true,
  default: () => <div data-testid="user-avatar" />,
}));

vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({
  __esModule: true,
  default: () => <div data-testid="team-avatar" />,
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeamAvatarUrlsBatchAction: (...args: unknown[]) => getTeamAvatarUrlsBatchActionMock(...args),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ onAddNew, value, contacts, onValueChange }: any) => (
    <div data-testid="contact-picker">
      <div data-testid="contact-picker-value">{value}</div>
      <div data-testid="contact-picker-count">{contacts.length}</div>
      <button type="button" onClick={() => onValueChange('')}>Deselect contact</button>
      {onAddNew ? (
        <button type="button" onClick={onAddNew}>
          + Add new contact
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-automation-id': id }),
  withUIReflectionId: (Component: React.ComponentType<any>) => Component,
}));

vi.mock('@alga-psa/ui/components/ClientAvatar', () => ({
  __esModule: true,
  default: () => <div data-testid="client-avatar" />,
}));

vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({
  __esModule: true,
  default: () => <div data-testid="contact-avatar" />,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlAction: (...args: unknown[]) => getUserAvatarUrlActionMock(...args),
  getContactAvatarUrlAction: (...args: unknown[]) => getContactAvatarUrlActionMock(...args),
  getUserAvatarUrlsBatchAction: (...args: unknown[]) => getUserAvatarUrlsBatchActionMock(...args),
  getUserContactId: (...args: unknown[]) => getUserContactIdMock(...args),
}));

vi.mock('../TicketMaterialsCard', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-materials-card" />,
}));

vi.mock('../TicketFixedFeeServicesCard', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-fixed-fee-services-card" />,
}));

vi.mock('../TicketWatchListCard', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-watch-list-card" />,
}));

vi.mock('@alga-psa/ui/context', () => ({
  useRegisterUnsavedChanges: vi.fn(),
  useSchedulingCallbacks: () => ({
    fetchTimeEntriesForTicket: vi.fn().mockResolvedValue({ entries: [], totalMinutes: 0 }),
  }),
  useQuickAddClient: () => ({
    renderQuickAddContact: ({
      isOpen,
      selectedClientId,
    }: {
      isOpen: boolean;
      selectedClientId: string;
    }) => {
      if (!isOpen) {
        return null;
      }

      return (
        <div data-testid="quick-add-contact-dialog">
          <div data-testid="quick-add-contact-client">{selectedClientId}</div>
        </div>
      );
    },
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  // Components under test format dates through useFormatters; the real hook
  // reads the locale off the provider this test does not mount.
  useFormatters: () => ({
    locale: 'en',
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', options).format(typeof date === 'string' ? new Date(date) : date),
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', options).format(value),
    formatCurrency: (value: number, currency: string, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', { style: 'currency', currency, ...options }).format(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({
    t: (_key: string, fallback?: string, options?: Record<string, string | number>) => {
      if (!fallback) {
        return _key;
      }

      return Object.entries(options ?? {}).reduce(
        (message, [name, value]) => message.replaceAll(`{{${name}}}`, String(value)),
        fallback,
      );
    },
  }),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: (props: any) => <input type="checkbox" {...props} />,
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
}));

vi.mock('@alga-psa/clients/components', () => ({
  __esModule: true,
  QuickAddContact: ({ isOpen, selectedClientId }: any) => {
    if (!isOpen) {
      return null;
    }

    return (
      <div data-testid="quick-add-contact-dialog">
        <div data-testid="quick-add-contact-client">{selectedClientId}</div>
      </div>
    );
  },
}));

const defaultProps = () => ({
  ticket: {
    ticket_id: 'ticket-1',
    ticket_number: '1001',
    client_id: 'ticket-client-1',
    location_id: null,
    assigned_to: null,
    assigned_team_id: null,
    attributes: {},
    entered_at: '2026-03-08T10:00:00.000Z',
  } as any,
  client: {
    client_id: 'fallback-client-1',
    client_name: 'Fallback Client',
  },
  contactInfo: {
    contact_name_id: 'contact-1',
    full_name: 'Ada Lovelace',
  },
  createdByUser: {
    first_name: 'Grace',
    last_name: 'Hopper',
  },
  board: {
    board_name: 'Support',
  },
  timeDescription: '',
  team: null,
  teams: [],
  additionalAgents: [],
  availableAgents: [],
  currentTimeSheet: null,
  currentTimePeriod: null,
  userId: 'user-1',
  tenant: 'tenant-1',
  contacts: [
    {
      contact_name_id: 'contact-1',
      full_name: 'Ada Lovelace',
      client_id: 'ticket-client-1',
      is_inactive: false,
    },
  ],
  clients: [
    {
      client_id: 'ticket-client-1',
      client_name: 'Ticket Client',
      client_type: 'company' as const,
      url: '',
      is_inactive: false,
      credit_balance: 0,
      billing_cycle: 'monthly' as const,
      is_tax_exempt: false,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ],
  locations: [],
  clientFilterState: 'active' as const,
  clientTypeFilter: 'company' as const,
  onStart: vi.fn(),
  onPause: vi.fn(),
  onStop: vi.fn(),
  onTimeDescriptionChange: vi.fn(),
  onAddTimeEntry: vi.fn(),
  onClientClick: vi.fn(),
  onContactClick: vi.fn(),
  onAgentClick: vi.fn(),
  onAddAgent: vi.fn().mockResolvedValue(undefined),
  onRemoveAgent: vi.fn().mockResolvedValue(undefined),
  onChangeContact: vi.fn(),
  onChangeClient: vi.fn(),
  onChangeLocation: vi.fn(),
  onClientFilterStateChange: vi.fn(),
  onClientTypeFilterChange: vi.fn(),
});

describe('TicketProperties quick add contact', () => {
  beforeEach(() => {
    getScheduledHoursForTicketMock.mockReset();
    getTicketAppointmentRequestsMock.mockReset();
    getTicketingDisplaySettingsMock.mockReset();
    getTeamAvatarUrlsBatchActionMock.mockReset();
    getUserAvatarUrlActionMock.mockReset();
    getContactAvatarUrlActionMock.mockReset();
    getUserAvatarUrlsBatchActionMock.mockReset();
    getUserContactIdMock.mockReset();
    checkCurrentUserPermissionsMock.mockReset();

    checkCurrentUserPermissionsMock.mockResolvedValue([{ resource: 'contact', action: 'create', granted: true }]);
    getScheduledHoursForTicketMock.mockResolvedValue({ scheduledHours: 0 });
    getTicketAppointmentRequestsMock.mockResolvedValue([]);
    getTicketingDisplaySettingsMock.mockResolvedValue({ date_time_format: 'MMM d, yyyy h:mm a' });
    getTeamAvatarUrlsBatchActionMock.mockResolvedValue({});
    getUserAvatarUrlActionMock.mockResolvedValue(null);
    getContactAvatarUrlActionMock.mockResolvedValue(null);
    getUserAvatarUrlsBatchActionMock.mockResolvedValue({});
    getUserContactIdMock.mockResolvedValue(null);
  });

  it('saves a manually deselected contact as null without changing the group', () => {
    const props = defaultProps();
    const onChangeContactGroup = vi.fn();
    const view = render(
      <TicketProperties {...props} ticket={{ ...props.ticket, contact_group_id: 'group-1' }} onChangeContactGroup={onChangeContactGroup} />,
    );
    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Deselect contact' }));
    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-save-contact-picker-btn"]')!);
    expect(props.onChangeContact).toHaveBeenCalledWith(null);
    expect(onChangeContactGroup).not.toHaveBeenCalled();
  });

  it('clears only the group using its separate editing button', () => {
    const props = defaultProps();
    const onChangeContactGroup = vi.fn();
    const view = render(
      <TicketProperties {...props} ticket={{ ...props.ticket, contact_group_id: 'group-1' }} onChangeContactGroup={onChangeContactGroup} />,
    );
    expect(screen.queryByRole('button', { name: 'Clear contact group' })).toBeNull();
    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Clear contact group' }));
    expect(onChangeContactGroup).toHaveBeenCalledWith(null);
    expect(props.onChangeContact).not.toHaveBeenCalled();
    expect(screen.queryByTestId('contact-picker')).toBeNull();
  });

  it('does not offer group clearing when the group field is frozen', () => {
    const props = defaultProps();
    const view = render(
      <TicketProperties {...props} ticket={{ ...props.ticket, contact_group_id: 'group-1' }} onChangeContactGroup={vi.fn()} liveFrozenFields={['contact_group_id']} />,
    );
    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    expect(screen.queryByRole('button', { name: 'Clear contact group' })).toBeNull();
  });

  it("T009: clicking '+ Add new contact' opens QuickAddContact with the ticket client id", async () => {
    const view = render(<TicketProperties {...defaultProps()} />);

    const toggleButton = view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]');
    expect(toggleButton).not.toBeNull();

    fireEvent.click(toggleButton!);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add new contact' }));

    await waitFor(() => {
      expect(screen.getByTestId('quick-add-contact-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('quick-add-contact-client')).toHaveTextContent('ticket-client-1');
    });
  });

  it('T009: the contact picker offers no Add new to a user without contact:create', async () => {
    checkCurrentUserPermissionsMock.mockResolvedValue([{ resource: 'contact', action: 'create', granted: false }]);
    const view = render(<TicketProperties {...defaultProps()} />);

    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    expect(await screen.findByTestId('contact-picker')).toBeInTheDocument();
    await waitFor(() =>
      expect(checkCurrentUserPermissionsMock).toHaveBeenCalledWith([{ resource: 'contact', action: 'create' }]),
    );
    // Let the resolved permission settle into state before asserting the absence.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByRole('button', { name: '+ Add new contact' })).toBeNull();
    expect(screen.queryByTestId('quick-add-contact-dialog')).toBeNull();
  });

  it('T009: the contact picker offers Add new to a user granted contact:create', async () => {
    const view = render(<TicketProperties {...defaultProps()} />);

    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);

    expect(await screen.findByRole('button', { name: '+ Add new contact' })).toBeInTheDocument();
    expect(checkCurrentUserPermissionsMock).toHaveBeenCalledWith([{ resource: 'contact', action: 'create' }]);
  });

  it('T009: the contact picker offers no Add new when the permission check fails', async () => {
    checkCurrentUserPermissionsMock.mockRejectedValue(new Error('permission service unavailable'));
    const view = render(<TicketProperties {...defaultProps()} />);

    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    expect(await screen.findByTestId('contact-picker')).toBeInTheDocument();
    await waitFor(() => expect(checkCurrentUserPermissionsMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByRole('button', { name: '+ Add new contact' })).toBeNull();
  });

  it('T009: a bootstrap canCreateContact=true offers Add new on first render with no client check', async () => {
    checkCurrentUserPermissionsMock.mockReturnValue(new Promise(() => {}));
    const view = render(<TicketProperties {...defaultProps()} canCreateContact />);

    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);

    expect(screen.getByRole('button', { name: '+ Add new contact' })).toBeInTheDocument();
    expect(checkCurrentUserPermissionsMock).not.toHaveBeenCalled();
  });

  it('T009: a bootstrap canCreateContact=false offers no Add new and makes no client check', async () => {
    const view = render(<TicketProperties {...defaultProps()} canCreateContact={false} />);

    fireEvent.click(view.container.querySelector('[data-automation-id="ticket-properties-toggle-contact-picker-btn"]')!);
    expect(await screen.findByTestId('contact-picker')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByRole('button', { name: '+ Add new contact' })).toBeNull();
    expect(checkCurrentUserPermissionsMock).not.toHaveBeenCalled();
  });
});
