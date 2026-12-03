/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

/**
 * The ticket view has exactly ONE way to publish a comment: a single server call
 * that writes the comment and any "status after posting" it carries on the same
 * transaction. Hosts that render `TicketDetails` directly (the client/contact
 * Tickets tabs, the ticket drawer hook, scheduling, activity, assets, projects)
 * supply no `onAddComment`, so they get that same write from the component's own
 * default. These specs are what fails if the two-write fallback ever comes back:
 * one host could then post a comment and move the status in two round trips, and
 * the customer's one email would show the status the ticket held before the reply.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import TicketDetails from '../TicketDetails';
import { entryLayoutBootstrap } from './entryLayoutBootstrap';

const addTicketCommentForCurrentUserMock = vi.fn();
const addTicketCommentWithCacheMock = vi.fn();
const createCommentMock = vi.fn();
const findCommentsByTicketIdMock = vi.fn();
const updateTicketMock = vi.fn();
const updateTicketWithCacheMock = vi.fn();
const checkTicketClosureMock = vi.fn();
const previewBundlePropagationMock = vi.fn();
const findBoardByIdMock = vi.fn();
const getTicketByIdMock = vi.fn();
let conversationProps: any;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/clients/client-1',
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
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
  getErrorMessage: (error: unknown) => String(error),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn(), replaceDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useSchedulingCallbacks: () => ({
    launchTimeEntry: vi.fn(),
    launchScheduleEntry: vi.fn(),
    fetchTimeEntriesForTicket: vi.fn(),
    deleteTimeEntry: vi.fn(),
  }),
}));

vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: false }) }));

vi.mock('@alga-psa/ui/components', () => ({
  ResponseStateBadge: () => <div data-testid="response-state" />,
  ContentCard: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/presence/PresenceBar', () => ({ PresenceBar: () => <div /> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: { isOpen?: boolean; children?: React.ReactNode }) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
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
    formatDate: () => 'formatted',
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) => {
      if (fallback && typeof fallback === 'object') {
        const value = (fallback as Record<string, unknown>).defaultValue;
        return typeof value === 'string' ? value : key;
      }
      return typeof fallback === 'string' ? fallback : key;
    },
  }),
}));

vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: vi.fn().mockResolvedValue([]) }));

vi.mock('../../../actions/comment-actions/commentActions', () => ({
  findCommentsByTicketId: (...args: unknown[]) => findCommentsByTicketIdMock(...args),
  deleteComment: vi.fn(),
  createComment: (...args: unknown[]) => createCommentMock(...args),
  updateComment: vi.fn(),
  findCommentById: vi.fn(),
}));

vi.mock('../../../actions/board-actions/boardActions', () => ({
  findBoardById: (...args: unknown[]) => findBoardByIdMock(...args),
}));

vi.mock('../../../actions/ticketResourceActions', () => ({
  addTicketResource: vi.fn(),
  getTicketResources: vi.fn().mockResolvedValue([]),
  removeTicketResource: vi.fn(),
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
  addTicketCommentWithCacheForCurrentUser: (...args: unknown[]) => addTicketCommentForCurrentUserMock(...args),
}));

vi.mock('../../../actions/ticketActions', () => ({
  getTicketById: (...args: unknown[]) => getTicketByIdMock(...args),
  updateTicket: (...args: unknown[]) => updateTicketMock(...args),
  deleteTicket: vi.fn(),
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
vi.mock('../TicketProperties', () => ({ __esModule: true, default: () => <div data-testid="ticket-properties" /> }));
vi.mock('../TicketDocumentsSection', () => ({ __esModule: true, default: () => <div data-testid="ticket-documents" /> }));
vi.mock('../TicketEmailNotifications', () => ({ __esModule: true, default: () => <div data-testid="ticket-email" /> }));
vi.mock('../AgentScheduleDrawer', () => ({ __esModule: true, default: () => <div data-testid="agent-schedule" /> }));
vi.mock('../TicketNavigation', () => ({ __esModule: true, default: () => <div data-testid="ticket-navigation" /> }));
vi.mock('../TicketResolutionDialog', () => ({ __esModule: true, default: () => null }));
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

vi.mock('../TicketConversation', () => ({
  __esModule: true,
  default: (props: any) => {
    conversationProps = props;
    return <div data-testid="ticket-conversation" />;
  },
}));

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
  { value: 'status-waiting', label: 'Waiting on Client', is_closed: false, board_id: 'board-1' },
  { value: 'status-closed', label: 'Closed', is_closed: true, board_id: 'board-1' },
];

const board = { board_id: 'board-1', board_name: 'Board', enable_live_ticket_timer: false };

const commentBlocks = [
  {
    type: 'paragraph',
    props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
    content: [{ type: 'text', text: 'Could you confirm the serial number?', styles: {} }],
  },
];

/** A drawer host: the consolidated ticket data and a current user, no handlers. */
function renderAsDrawerHost() {
  return render(
    <TicketDetails
      isInDrawer
      bootstrap={entryLayoutBootstrap}
      initialTicket={baseTicket}
      initialBoard={board}
      initialComments={[]}
      statusOptions={statusOptions}
      currentUser={{ user_id: 'user-1', user_type: 'internal' } as any}
    />,
  );
}

describe('TicketDetails default comment save (hosts that supply no handler)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    conversationProps = undefined;
    findBoardByIdMock.mockResolvedValue(board);
    getTicketByIdMock.mockResolvedValue(baseTicket);
    findCommentsByTicketIdMock.mockResolvedValue([]);
    addTicketCommentForCurrentUserMock.mockResolvedValue({ comment_id: 'comment-1', note: '[]' });
    updateTicketMock.mockResolvedValue('success');
    updateTicketWithCacheMock.mockResolvedValue('success');
    checkTicketClosureMock.mockResolvedValue({ wouldClose: false, allowed: true, failures: [], canOverride: false });
    previewBundlePropagationMock.mockResolvedValue({
      mode: 'none',
      masterTicketId: 'ticket-1',
      newStatusId: 'status-waiting',
      crossesBoundary: null,
      affectedChildren: [],
      unaffectedChildren: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  async function submit(
    isInternal: boolean,
    statusAfterPostingId: string | null,
    options?: { suppressContactNotifications: boolean; suppressInternalNotifications: boolean },
  ) {
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    let result: boolean | undefined;
    await act(async () => {
      result = await conversationProps.onAddNewComment(isInternal, false, statusAfterPostingId, options);
    });
    return result;
  }

  it('offers the status-after-posting picker on a host that supplies no handler', async () => {
    await act(async () => { renderAsDrawerHost(); });
    expect(conversationProps.statusAfterPostingOptions).toEqual([
      { value: 'status-waiting', label: 'Waiting on Client', is_closed: false },
      { value: 'status-closed', label: 'Closed', is_closed: true },
    ]);
  });

  it('writes a customer reply and its status in one call, with the contact copy carried by the comment', async () => {
    expect(await submit(false, 'status-waiting')).toBe(true);

    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    const call = addTicketCommentForCurrentUserMock.mock.calls[0];
    expect(call[0]).toBe('ticket-1');
    expect(call[2]).toBe(false); // isInternal
    expect(call[9]).toEqual({
      statusId: 'status-waiting',
      suppressContactNotifications: true,
      suppressInternalNotifications: false,
      propagateToChildren: undefined,
    });

    // The two-write fallback is gone: no separate comment insert, and no second
    // round trip to move the status.
    expect(createCommentMock).not.toHaveBeenCalled();
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores public reply suppression for an open status (internal=%s)', async (suppressInternalNotifications) => {
    const suppression = { suppressContactNotifications: true, suppressInternalNotifications };
    expect(await submit(false, 'status-waiting', suppression)).toBe(true);
    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    const call = addTicketCommentForCurrentUserMock.mock.calls[0];
    expect(call[5]).toBeUndefined();
    expect(call[9]).toEqual({
      statusId: 'status-waiting',
      suppressContactNotifications: true,
      suppressInternalNotifications: false,
    });
    expect(createCommentMock).not.toHaveBeenCalled();
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });

  it('lets the checkbox govern the status change on an internal note', async () => {
    expect(await submit(true, 'status-waiting', {
      suppressContactNotifications: false,
      suppressInternalNotifications: false,
    })).toBe(true);

    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toEqual({
      statusId: 'status-waiting',
      suppressContactNotifications: false,
      suppressInternalNotifications: false,
      propagateToChildren: undefined,
    });
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });

  it('posts a plain comment with no status rider when nothing was picked', async () => {
    expect(await submit(false, null)).toBe(true);
    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toBeUndefined();
    expect(createCommentMock).not.toHaveBeenCalled();
  });

  it('keeps the draft and writes nothing else when the one call is refused', async () => {
    addTicketCommentForCurrentUserMock.mockRejectedValue(new Error('refused'));
    expect(await submit(false, 'status-waiting')).toBe(false);
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });
});
