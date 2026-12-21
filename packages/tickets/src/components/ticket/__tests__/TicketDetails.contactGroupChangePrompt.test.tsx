/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketDetails from '../TicketDetails';
import { entryLayoutBootstrap } from './entryLayoutBootstrap';
import { TicketNotificationDefaultsProvider } from '../../../lib/notificationSuppressionDefaults';

const checkTicketClosureMock = vi.fn();
const deleteTicketMock = vi.fn();
const addTicketResourceMock = vi.fn();
const addTicketCommentWithCacheMock = vi.fn();
const closeDrawerMock = vi.fn();
const callOrder: string[] = [];
let resolutionConfirm: ((...args: any[]) => Promise<boolean>) | null = null;
const updateCommentMock = vi.fn();
const findCommentByIdMock = vi.fn();
const updateTicketMock = vi.fn();
const updateTicketWithCacheMock = vi.fn();
const findBoardByIdMock = vi.fn();
const getTicketByIdMock = vi.fn();
const previewBundlePropagationMock = vi.fn();
const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

const existingComment = {
  comment_id: 'comment-1',
  ticket_id: 'ticket-1',
  user_id: 'user-1',
  note: '[]',
  is_internal: false,
  is_resolution: false,
  created_at: new Date().toISOString(),
} as any;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/tickets/ticket-1',
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

vi.mock('../../templates/useTicketTemplatePermissions', () => ({
  useTicketTemplatePermissions: () => ({ read: false, create: false, update: false, delete: false, loaded: true }),
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@alga-psa/core', () => ({
  utcToLocal: (value: string) => new Date(value),
  formatDateTime: () => 'formatted',
  getUserTimeZone: () => 'UTC',
  generateUUID: () => 'holder-id',
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    getDocumentByTicketId: vi.fn().mockResolvedValue([]),
    deleteDocument: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: vi.fn(),
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: closeDrawerMock, replaceDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useStopwatch: () => ({ session: null, refresh: async () => undefined }),
  useSchedulingCallbacks: () => ({
    launchTimeEntry: vi.fn(),
    launchScheduleEntry: vi.fn(),
    fetchTimeEntriesForTicket: vi.fn(),
    deleteTimeEntry: vi.fn(),
  }),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
}));

vi.mock('@alga-psa/ui/components', () => ({
  ResponseStateBadge: () => <div data-testid="response-state" />,
  ContentCard: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

// The real dialog and select pull in Radix measurement APIs jsdom lacks; these
// stand-ins keep the spec on the prompt's wiring.
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ id, isOpen, title, children, footer }: { id?: string; isOpen?: boolean; title?: string; children?: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? (
      <div id={id}>
        <div>{title}</div>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({
    id,
    label,
    value,
    options,
    onValueChange,
  }: {
    id: string;
    label?: string;
    value: string | null;
    options: { value: string; label: string }[];
    onValueChange: (value: string) => void;
  }) => (
    <label>
      {label}
      <select id={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
        <option value="">none</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
    (props, ref) => <input ref={ref} {...props} />,
  ),
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({
    locale: 'en',
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', options).format(typeof date === 'string' ? new Date(date) : date),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) => {
      if (fallback && typeof fallback === 'object') {
        fallback = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : undefined;
      }
      return typeof fallback === 'string' ? fallback : _key;
    },
  }),
}));

vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: vi.fn().mockResolvedValue([]) }));

vi.mock('@alga-psa/tickets/actions', () => ({
  findBoardById: (...args: unknown[]) => findBoardByIdMock(...args),
  findCommentsByTicketId: vi.fn().mockResolvedValue([]),
  deleteComment: vi.fn(),
  createComment: vi.fn(),
  updateComment: (...args: unknown[]) => updateCommentMock(...args),
  findCommentById: (...args: unknown[]) => findCommentByIdMock(...args),
  addTicketResource: (...args: unknown[]) => addTicketResourceMock(...args),
  getTicketResources: vi.fn().mockResolvedValue([]),
  removeTicketResource: vi.fn(),
  assignTeamToTicket: vi.fn().mockResolvedValue(undefined),
  removeTeamFromTicket: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../actions/ticketResourceActions', () => ({
  addTicketResource: (...args: unknown[]) => addTicketResourceMock(...args),
  getTicketResources: vi.fn().mockResolvedValue([]),
  removeTicketResource: vi.fn(),
}));

vi.mock('../../../actions/board-actions/boardActions', () => ({
  findBoardById: (...args: unknown[]) => findBoardByIdMock(...args),
}));

vi.mock('../../../actions/comment-actions/commentActions', () => ({
  findCommentsByTicketId: vi.fn().mockResolvedValue([]),
  deleteComment: vi.fn(),
  createComment: vi.fn(),
  updateComment: (...args: unknown[]) => updateCommentMock(...args),
  findCommentById: (...args: unknown[]) => findCommentByIdMock(...args),
}));

vi.mock('../../../actions/close-rules/closeRuleActions', () => ({
  checkTicketClosure: (...args: unknown[]) => checkTicketClosureMock(...args),
  getTicketAutoCloseState: vi.fn().mockResolvedValue(null),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  findUserById: vi.fn().mockResolvedValue(null),
  getCurrentUser: vi.fn().mockResolvedValue(null),
  getCurrentUserPermissions: vi.fn().mockResolvedValue([]),
  searchUsersForMentions: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getTicketStatuses: vi.fn().mockResolvedValue([]),
  getAllPriorities: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeamById: vi.fn().mockResolvedValue(null),
  getTeams: vi.fn().mockResolvedValue([]),
  isTeamActionError: () => false,
}));

vi.mock('../../../actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: vi
    .fn()
    .mockResolvedValue({ dateTimeFormat: 'MMM d, yyyy h:mm a', responseStateTrackingEnabled: true }),
}));

vi.mock('../../../actions/clientLookupActions', () => ({
  getAllActiveContacts: vi.fn().mockResolvedValue([]),
  getClientLocations: vi.fn().mockResolvedValue([]),
  getContactByContactNameId: vi.fn().mockResolvedValue(null),
  getContactsByClient: vi.fn().mockResolvedValue([]),
  getClientById: vi.fn().mockResolvedValue(null),
  getAllClients: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../actions/optimizedTicketActions', () => ({
  updateTicketWithCache: (...args: unknown[]) => updateTicketWithCacheMock(...args),
  addTicketCommentWithCache: (...args: unknown[]) => addTicketCommentWithCacheMock(...args),
}));

vi.mock('../../../actions/ticketActions', () => ({
  getTicketById: (...args: unknown[]) => getTicketByIdMock(...args),
  updateTicket: (...args: unknown[]) => updateTicketMock(...args),
  deleteTicket: (...args: unknown[]) => deleteTicketMock(...args),
}));

vi.mock('../../../actions/ticketBundleActions', () => ({
  addChildrenToBundleAction: vi.fn(),
  findTicketByNumberAction: vi.fn(),
  promoteBundleMasterAction: vi.fn(),
  removeChildFromBundleAction: vi.fn(),
  unbundleMasterTicketAction: vi.fn(),
  updateBundleSettingsAction: vi.fn(),
  searchEligibleChildTicketsAction: vi.fn(),
  previewBundleStatusPropagationAction: (...args: unknown[]) => previewBundlePropagationMock(...args),
}));

vi.mock('../../../actions/comment-actions/clipboardImageDraftActions', () => ({
  deleteDraftClipboardImages: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../TicketInfo', () => ({ __esModule: true, default: () => <div data-testid="ticket-info" /> }));
vi.mock('../bento/TicketBentoLayout', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketProperties', () => ({
  __esModule: true,
  default: ({
    onChangeContact,
    onChangeContactGroup,
  }: {
    onChangeContact: (contactId: string | null) => void;
    onChangeContactGroup?: (groupId: string | null) => void;
  }) => (
    <>
      <button type="button" onClick={() => onChangeContactGroup?.('group-1')}>
        set-group
      </button>
      <button type="button" onClick={() => onChangeContactGroup?.(null)}>
        clear-group
      </button>
      <button type="button" onClick={() => onChangeContact(null)}>
        clear-contact
      </button>
      <button
        type="button"
        onClick={() => {
          onChangeContact('contact-2');
          onChangeContactGroup?.('group-1');
        }}
      >
        set-contact-and-group
      </button>
    </>
  ),
}));
vi.mock('../TicketDocumentsSection', () => ({ __esModule: true, default: () => <div data-testid="ticket-documents" /> }));
vi.mock('../TicketEmailNotifications', () => ({ __esModule: true, default: () => <div data-testid="ticket-email" /> }));
vi.mock('../AgentScheduleDrawer', () => ({ __esModule: true, default: () => <div data-testid="agent-schedule" /> }));
vi.mock('../TicketNavigation', () => ({ __esModule: true, default: () => <div data-testid="ticket-navigation" /> }));
vi.mock('../TicketResolutionDialog', () => ({
  __esModule: true,
  default: ({ onConfirm }: { onConfirm: (...args: any[]) => Promise<boolean> }) => {
    resolutionConfirm = onConfirm;
    return null;
  },
}));
vi.mock('@alga-psa/ui/components/DeleteEntityDialog', () => ({
  DeleteEntityDialog: ({ isOpen, onConfirmDelete }: { isOpen: boolean; onConfirmDelete: () => void }) =>
    isOpen ? (
      <button type="button" onClick={() => void onConfirmDelete()}>
        confirm-delete
      </button>
    ) : null,
}));
vi.mock('../TicketLiveProvider', () => ({
  useTicketLiveContext: () => ({
    enabled: false,
    presence: [],
    connectionStatus: 'unavailable' as const,
    setEditingField: vi.fn(),
    lastRemoteUpdate: null,
    reconnectVersion: 0,
  }),
}));
vi.mock('../../TicketOriginBadge', () => ({ __esModule: true, default: () => <div data-testid="origin-badge" /> }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ __esModule: true, default: () => <div data-testid="back-nav" /> }));

vi.mock('../TicketConversation', () => ({ __esModule: true, default: () => <div data-testid="ticket-conversation" /> }));

const baseTicket = {
  ticket_id: 'ticket-1',
  ticket_number: 'T-001',
  title: 'Test Ticket',
  tenant: 'tenant-1',
  board_id: 'board-1',
  client_id: 'client-1',
  contact_name_id: null,
  status_id: 'status-open',
  category_id: null,
  subcategory_id: null,
  entered_by: 'user-1',
  updated_by: null,
  closed_by: null,
  assigned_to: null,
  entered_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  closed_at: null,
  url: null,
  attributes: {},
} as any;

const statusOptions = [
  { value: 'status-open', label: 'Open', is_closed: false, board_id: 'board-1' },
  { value: 'status-closed', label: 'Closed', is_closed: true, board_id: 'board-1' },
];

const board = { board_id: 'board-1', board_name: 'Board', enable_live_ticket_timer: false };
const noSuppression = { suppressContactNotifications: false, suppressInternalNotifications: false };

function renderDetails(dontNotifyCustomer = false, initialTicket = baseTicket) {
  render(
    <TicketNotificationDefaultsProvider dontNotifyCustomer={dontNotifyCustomer}>
      <TicketDetails
        bootstrap={entryLayoutBootstrap}
        initialTicket={initialTicket}
        initialBoard={board}
        initialComments={[]}
        statusOptions={statusOptions}
      />
    </TicketNotificationDefaultsProvider>,
  );
}

function promptElement(suffix: string) {
  return document.querySelector(`[id$="-contact-change-prompt${suffix}"]`) as HTMLElement | null;
}

describe('TicketDetails contact group change notification prompt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findBoardByIdMock.mockResolvedValue(board);
    getTicketByIdMock.mockResolvedValue(baseTicket);
    updateTicketMock.mockResolvedValue('success');
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockClear();
    consoleLogSpy.mockClear();
  });

  it('asks before writing a group change and sends no suppression when left unticked', async () => {
    renderDetails();
    fireEvent.click(await screen.findByRole('button', { name: 'set-group' }));

    const confirm = await waitFor(() => {
      const el = promptElement('-confirm');
      if (!el) throw new Error('prompt not open');
      return el;
    });
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(promptElement('-notification-suppression-suppress-contact-notifications')).not.toBeChecked();

    fireEvent.click(confirm);
    await waitFor(() =>
      expect(updateTicketMock).toHaveBeenCalledWith('ticket-1', { contact_group_id: 'group-1' }, undefined),
    );
  });

  it('starts ticked from the tenant "don\'t notify the customer" default and sends it', async () => {
    renderDetails(true);
    fireEvent.click(await screen.findByRole('button', { name: 'set-group' }));

    const checkbox = await waitFor(() => {
      const el = promptElement('-notification-suppression-suppress-contact-notifications');
      if (!el) throw new Error('prompt not open');
      return el;
    });
    expect(checkbox).toBeChecked();

    fireEvent.click(promptElement('-confirm')!);
    await waitFor(() =>
      expect(updateTicketMock).toHaveBeenCalledWith(
        'ticket-1',
        { contact_group_id: 'group-1' },
        { suppressContactNotifications: true, suppressInternalNotifications: false },
      ),
    );
  });

  it('cancelling the prompt leaves the group unchanged', async () => {
    renderDetails();
    fireEvent.click(await screen.findByRole('button', { name: 'set-group' }));
    const cancel = await waitFor(() => {
      const el = promptElement('-cancel');
      if (!el) throw new Error('prompt not open');
      return el;
    });
    fireEvent.click(cancel);
    await waitFor(() => expect(promptElement('-confirm')).toBeNull());
    expect(updateTicketMock).not.toHaveBeenCalled();
  });

  it('one picker save that changes contact and group asks once and writes both together', async () => {
    renderDetails();
    fireEvent.click(await screen.findByRole('button', { name: 'set-contact-and-group' }));
    const confirm = await waitFor(() => {
      const el = promptElement('-confirm');
      if (!el) throw new Error('prompt not open');
      return el;
    });
    expect(document.querySelectorAll('[id$="-contact-change-prompt-confirm"]')).toHaveLength(1);

    fireEvent.click(confirm);
    await waitFor(() =>
      expect(updateTicketMock).toHaveBeenCalledWith(
        'ticket-1',
        { contact_name_id: 'contact-2', contact_group_id: 'group-1' },
        undefined,
      ),
    );
    expect(updateTicketMock).toHaveBeenCalledTimes(1);
  });

  it('group clearing asks before writing null and leaves the contact untouched', async () => {
    renderDetails(false, { ...baseTicket, contact_name_id: 'contact-1', contact_group_id: 'group-1' });
    fireEvent.click(await screen.findByRole('button', { name: 'clear-group' }));
    await waitFor(() => expect(promptElement('-confirm')).not.toBeNull());
    expect(updateTicketMock).not.toHaveBeenCalled();
    fireEvent.click(promptElement('-confirm')!);
    await waitFor(() =>
      expect(updateTicketMock).toHaveBeenCalledWith('ticket-1', { contact_group_id: null }, undefined),
    );
  });

  it('updates local contact state after clearing so clearing again is a no-op', async () => {
    renderDetails(false, { ...baseTicket, contact_name_id: 'contact-1', contact_group_id: 'group-1' });
    fireEvent.click(await screen.findByRole('button', { name: 'clear-contact' }));
    await waitFor(() => expect(promptElement('-confirm')).not.toBeNull());
    fireEvent.click(promptElement('-confirm')!);
    await waitFor(() => expect(promptElement('-confirm')).toBeNull());
    expect(updateTicketMock).toHaveBeenCalledWith('ticket-1', { contact_name_id: null }, undefined);
    fireEvent.click(screen.getByRole('button', { name: 'clear-contact' }));
    expect(promptElement('-confirm')).toBeNull();
    expect(updateTicketMock).toHaveBeenCalledTimes(1);
  });
});
