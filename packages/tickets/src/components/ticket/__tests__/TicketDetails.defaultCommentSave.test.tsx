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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const fetchBundleChildrenMock = vi.fn();
const refreshStopwatchMock = vi.fn(async () => undefined);
let renderCommentTimeLogMock: (() => null) | null = () => null;
const getCurrentUserPermissionsMock = vi.fn(async () => [] as string[]);
let conversationProps: any;
let ticketInfoProps: any;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/clients/client-1',
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

const warningToast = vi.hoisted(() => vi.fn());
const served = vi.hoisted(() => ({ enabled: false }));

vi.mock('@alga-psa/ui/hooks/useCapability', () => ({
  useCapability: () => ({ enabled: served.enabled, admitted: false, resolved: true }),
}));

vi.mock('../../../actions/ticketConversationActions', () => ({
  listTicketConversations: vi.fn().mockResolvedValue([]),
}));

vi.mock('react-hot-toast', () => ({
  toast: Object.assign(warningToast, { success: vi.fn(), error: vi.fn() }),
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
  useStopwatch: () => ({ session: null, refresh: refreshStopwatchMock }),
  useSchedulingCallbacks: () => ({
    launchTimeEntry: vi.fn(),
    launchScheduleEntry: vi.fn(),
    renderCommentTimeLog: renderCommentTimeLogMock,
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
vi.mock('../../BundleStatusPropagationDialog', () => ({
  BundleStatusPropagationDialog: ({ isOpen, onPropagate, onMasterOnly }: any) => isOpen ? (
    <div>
      <button onClick={onPropagate}>Reopen children</button>
      <button onClick={onMasterOnly}>Reopen master only</button>
    </div>
  ) : null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: { isOpen?: boolean; children?: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? <div>{children}{footer}</div> : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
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
      if (key === 'navigator.openEmailWarning' && typeof fallback === 'object') {
        const count = fallback.count;
        return count === 1 ? '1 email conversation is still open.' : `${count} email conversations are still open.`;
      }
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
  getCurrentUserPermissions: () => getCurrentUserPermissionsMock(),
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
  fetchBundleChildrenForMaster: (...args: unknown[]) => fetchBundleChildrenMock(...args),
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

vi.mock('../TicketInfo', () => ({
  __esModule: true,
  default: (props: any) => {
    ticketInfoProps = props;
    return <div data-testid="ticket-info" />;
  },
}));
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
function renderAsDrawerHost(initialTicket = baseTicket, initialBundle?: any) {
  return render(
    <TicketDetails
      isInDrawer
      bootstrap={entryLayoutBootstrap}
      initialTicket={initialTicket}
      initialBundle={initialBundle}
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
    served.enabled = false;
    vi.unstubAllGlobals();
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

  it('reports only a confirmed native publication ID to the prepared draft callback', async () => {
    const onPreparedDraftPublished = vi.fn();
    addTicketCommentForCurrentUserMock.mockRejectedValueOnce(new Error('rejected before publication'));
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    const submitPrepared = () => conversationProps.onAddNewComment(
      false, false, null, undefined, null, undefined, undefined, undefined, onPreparedDraftPublished,
    );
    await act(async () => { expect(await submitPrepared()).toBe(false); });
    expect(onPreparedDraftPublished).not.toHaveBeenCalled();
    await act(async () => { expect(await submitPrepared()).toBe(true); });
    expect(onPreparedDraftPublished).toHaveBeenCalledExactlyOnceWith('comment-1');
    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(2);
  });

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

  it.each([false, true])('carries public reply suppression through the one-step save (internal=%s)', async (suppressInternalNotifications) => {
    const suppression = { suppressContactNotifications: true, suppressInternalNotifications };
    expect(await submit(false, 'status-waiting', suppression)).toBe(true);
    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    const call = addTicketCommentForCurrentUserMock.mock.calls[0];
    expect(call[5]).toEqual(suppression);
    expect(call[9]).toEqual({ statusId: 'status-waiting', ...suppression });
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

  describe('time logged with the comment', () => {
    const time = { durationMinutes: 15, serviceId: 'service-1', stopwatchSessionId: 'session-1' };

    async function submitWithTime(isResolution: boolean, statusId: string | null, schedule: any = null) {
      getCurrentUserPermissionsMock.mockResolvedValue(['time_entry:create']);
      await act(async () => { renderAsDrawerHost(); });
      await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
      let result: boolean | undefined;
      await act(async () => {
        result = await conversationProps.onAddNewComment(false, isResolution, statusId, undefined, schedule, undefined, undefined, time);
      });
      return result;
    }

    it('offers it from the permission a drawer host has to fetch, and passes it in the one call', async () => {
      expect(await submitWithTime(false, 'status-waiting')).toBe(true);
      expect(conversationProps.canLogTimeWithComment).toBe(true);
      expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
      const call = addTicketCommentForCurrentUserMock.mock.calls[0];
      expect(call[9]).toMatchObject({ statusId: 'status-waiting' });
      expect(call[10]).toEqual(time);
      expect(refreshStopwatchMock).toHaveBeenCalled();
    });

    it('suggests the time on screen, and starts over only once it was logged', async () => {
      sessionStorage.clear();
      vi.useFakeTimers({ now: new Date(2026, 11, 10, 12, 0), toFake: ['Date'] });
      try {
        getCurrentUserPermissionsMock.mockResolvedValue(['time_entry:create']);
        await act(async () => { renderAsDrawerHost(); });
        await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
        vi.setSystemTime(new Date(2026, 11, 10, 12, 20));
        expect(conversationProps.getSuggestedMinutes()).toBe(20);

        const post = (timeEntry?: typeof time) => act(async () => {
          await conversationProps.onAddNewComment(false, false, null, undefined, null, undefined, undefined, timeEntry);
        });
        addTicketCommentForCurrentUserMock.mockRejectedValueOnce(new Error('No time period'));
        await post(time);
        expect(conversationProps.getSuggestedMinutes()).toBe(20);
        await post(time);
        expect(conversationProps.getSuggestedMinutes()).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is not offered without time_entry:create', async () => {
      getCurrentUserPermissionsMock.mockResolvedValue(['ticket:update']);
      await act(async () => { renderAsDrawerHost(); });
      expect(conversationProps.canLogTimeWithComment).toBe(false);
    });

    // Drawers get no seat capabilities, and a seat technician does hold time_entry:create: scheduling
    // withholding its fields is what keeps the control away from them.
    it('is neither offered nor sent when scheduling supplies no fields for this viewer', async () => {
      renderCommentTimeLogMock = null;
      try {
        expect(await submitWithTime(false, null)).toBe(true);
        expect(conversationProps.canLogTimeWithComment).toBe(false);
        expect(addTicketCommentForCurrentUserMock.mock.calls[0][10]).toBeUndefined();
      } finally {
        renderCommentTimeLogMock = () => null;
      }
    });

    it('is dropped from a scheduled comment', async () => {
      await submitWithTime(false, null, { publishAt: '2099-01-01T00:00:00.000Z', timeZone: 'UTC' });
      expect(addTicketCommentForCurrentUserMock.mock.calls[0][10]).toBeUndefined();
    });

    it('tells the close check the time is coming, and an override still logs it', async () => {
      checkTicketClosureMock.mockResolvedValue({
        wouldClose: true, allowed: false, canOverride: true,
        failures: [{ rule: 'checklist_incomplete', message: 'Checklist incomplete' }],
      });
      addTicketCommentWithCacheMock.mockResolvedValue({ comment_id: 'comment-1' });

      expect(await submitWithTime(true, 'status-closed')).toBe(false);
      expect(checkTicketClosureMock).toHaveBeenCalledWith('ticket-1', 'status-closed', null, { resolutionComment: true, timeEntry: true });
      expect(addTicketCommentForCurrentUserMock).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(screen.getByText('Close anyway')); });
      await waitFor(() => expect(addTicketCommentWithCacheMock).toHaveBeenCalledTimes(1));
      expect(addTicketCommentWithCacheMock.mock.calls[0][9]).toMatchObject({ statusId: 'status-closed', overrideCloseRules: true });
      expect(addTicketCommentWithCacheMock.mock.calls[0][10]).toEqual(time);
    });
  });

  it.each([0, 2, 'unresolved'] as const)('keeps status-after-posting independent of advisory count %s', async (count) => {
    served.enabled = true;
    const fetchCount = vi.fn(async () => count === 'unresolved'
      ? new Promise<Response>(() => {})
      : Response.json({ count }));
    vi.stubGlobal('fetch', fetchCount);
    await act(async () => { renderAsDrawerHost(); });
    expect(fetchCount).not.toHaveBeenCalled();
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    await act(async () => {
      expect(await conversationProps.onAddNewComment(false, true, 'status-closed')).toBe(true);
    });
    expect(fetchCount).toHaveBeenCalledExactlyOnceWith(
      '/api/tickets/ticket-1/open-email-conversations', expect.objectContaining({ cache: 'no-store' }),
    );
    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toMatchObject({ statusId: 'status-closed' });
    if (count === 2) expect(warningToast).toHaveBeenCalledExactlyOnceWith('2 email conversations are still open.', expect.any(Object));
    else expect(warningToast).not.toHaveBeenCalled();
  });

  it('posts a plain comment with no status rider or warning lookup when nothing was picked', async () => {
    served.enabled = true;
    const fetchCount = vi.fn();
    vi.stubGlobal('fetch', fetchCount);
    expect(await submit(false, null)).toBe(true);
    expect(fetchCount).not.toHaveBeenCalled();
    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toBeUndefined();
    expect(createCommentMock).not.toHaveBeenCalled();
  });

  // The composer's own resolve-and-close: one write, so the close event can name the resolution
  // it was written with and the Ticket Closed email carries that comment's files and copies.
  it.each([false, true])('preserves close pairing and suppression without custom save handlers (internal=%s)', async (isInternal) => {
    const suppression = { suppressContactNotifications: true, suppressInternalNotifications: true };
    checkTicketClosureMock.mockResolvedValue({ wouldClose: true, allowed: true, failures: [], canOverride: false });
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    await act(async () => {
      expect(await conversationProps.onAddNewComment(isInternal, true, 'status-closed', suppression)).toBe(true);
    });

    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    const call = addTicketCommentForCurrentUserMock.mock.calls[0];
    expect(call[2]).toBe(isInternal);
    expect(call[3]).toBe(true); // isResolution
    expect(call[4]).toBe(true); // closesTicket: the close email carries the resolution
    // The close rides on this same write, carrying the suppression the checkboxes chose: the
    // comment email is the suppressed one here, so the close email is what they govern.
    expect(call[9]).toEqual({
      statusId: 'status-closed',
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
      propagateToChildren: undefined,
    });
    // The gate is told the resolution rides along, or a board that requires one would block it.
    expect(checkTicketClosureMock).toHaveBeenCalledWith('ticket-1', 'status-closed', null, { resolutionComment: true });
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
    expect(createCommentMock).not.toHaveBeenCalled();
  });

  it('leaves the agent notification alone when only the customer is silenced', async () => {
    checkTicketClosureMock.mockResolvedValue({ wouldClose: true, allowed: true, failures: [], canOverride: false });
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    await act(async () => {
      await conversationProps.onAddNewComment(false, true, 'status-closed', {
        suppressContactNotifications: true,
        suppressInternalNotifications: false,
      });
    });

    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toMatchObject({
      suppressContactNotifications: true,
      suppressInternalNotifications: false,
    });
  });

  // Blocked close rules: nothing is written, so no resolution is left behind that nobody was
  // sent, and the draft stays in the composer for the override to publish.
  it('writes nothing and keeps the draft when close rules block the composer close', async () => {
    checkTicketClosureMock.mockResolvedValue({
      wouldClose: true,
      allowed: false,
      failures: [{ rule: 'checklist_incomplete', message: 'Checklist incomplete' }],
      canOverride: true,
    });
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    await act(async () => {
      expect(await conversationProps.onAddNewComment(false, true, 'status-closed')).toBe(false);
    });

    expect(addTicketCommentForCurrentUserMock).not.toHaveBeenCalled();
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
    // The override is offered instead (the mocked Dialog drops its id, so the button stands in).
    await waitFor(() => {
      expect(document.getElementById('ticket-details-close-blocked-close-anyway')).not.toBeNull();
    });
  });

  // "Close anyway" re-submits the resolution with the close, so the override still produces one
  // write whose event names the comment the close email carries.
  it('publishes the composer resolution with the close when the rules are overridden', async () => {
    checkTicketClosureMock.mockResolvedValue({
      wouldClose: true,
      allowed: false,
      failures: [{ rule: 'checklist_incomplete', message: 'Checklist incomplete' }],
      canOverride: true,
    });
    await act(async () => { renderAsDrawerHost(); });
    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    await act(async () => {
      await conversationProps.onAddNewComment(false, true, 'status-closed', {
        suppressContactNotifications: true,
        suppressInternalNotifications: true,
      });
    });

    const closeAnyway = await waitFor(() => {
      const button = document.getElementById('ticket-details-close-blocked-close-anyway');
      if (!button) throw new Error('close override not rendered');
      return button;
    });
    addTicketCommentWithCacheMock.mockResolvedValue({ comment_id: 'comment-2', note: '[]' });
    await act(async () => { fireEvent.click(closeAnyway); });

    expect(addTicketCommentWithCacheMock).toHaveBeenCalledTimes(1);
    const call = addTicketCommentWithCacheMock.mock.calls[0];
    expect(call[3]).toBe(true); // isResolution
    expect(call[4]).toBe(true); // closesTicket
    expect(call[9]).toMatchObject({
      statusId: 'status-closed',
      overrideCloseRules: true,
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes canonical closure and bundle state after a drawer reopen (propagate=%s)', async (propagate) => {
    const closedFields = { is_closed: true, closed_at: '2026-12-01T12:00:00Z', closed_by: 'user-1' };
    const openFields = { is_closed: false, closed_at: null, closed_by: null };
    const closedMaster = { ...baseTicket, ...closedFields, status_id: 'status-closed' };
    const closedChild = { ticket_id: 'child-1', ticket_number: 'C-001', title: 'Propagated child', ...closedFields };
    const existingOpenChild = { ticket_id: 'child-2', ticket_number: 'C-002', title: 'Already open', ...openFields };
    const independentlyClosedChild = { ticket_id: 'child-3', ticket_number: 'C-003', title: 'Independent close', ...closedFields };
    const refreshedMaster = {
      ...closedMaster, ...openFields, status_id: 'status-waiting',
      updated_at: '2026-12-03T12:00:00Z', updated_by: 'user-1', response_state: 'awaiting_client',
    };
    getTicketByIdMock.mockResolvedValue(refreshedMaster);
    fetchBundleChildrenMock.mockResolvedValue({
      tickets: [{ ...closedChild, ...(propagate ? openFields : closedFields) }, existingOpenChild, independentlyClosedChild],
      metadata: { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} },
    });
    previewBundlePropagationMock.mockResolvedValue({
      mode: 'sync_updates', masterTicketId: 'ticket-1', newStatusId: 'status-waiting', crossesBoundary: 'reopen',
      affectedChildren: [closedChild], unaffectedChildren: [existingOpenChild, independentlyClosedChild],
    });

    await act(async () => {
      renderAsDrawerHost(closedMaster, {
        isBundleMaster: true, mode: 'sync_updates', openChildrenCount: 1,
        children: [closedChild, existingOpenChild, independentlyClosedChild],
      });
    });
    const childRow = (number: string) => within(screen.getByRole('link', { name: number }).closest('li')!);
    expect(childRow('C-001').getByText('Closed')).toBeTruthy();
    expect(document.getElementById('ticket-bundle-master-open-children-badge')).not.toBeNull();

    await act(async () => { conversationProps.onNewCommentContentChange(commentBlocks); });
    let submission: Promise<boolean>;
    await act(async () => {
      submission = conversationProps.onAddNewComment(false, false, 'status-waiting');
    });
    expect(addTicketCommentForCurrentUserMock).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: propagate ? 'Reopen children' : 'Reopen master only' }));
      expect(await submission!).toBe(true);
    });

    expect(addTicketCommentForCurrentUserMock).toHaveBeenCalledTimes(1);
    expect(addTicketCommentForCurrentUserMock.mock.calls[0][9]).toMatchObject({ propagateToChildren: propagate });
    expect(getTicketByIdMock).toHaveBeenCalledWith('ticket-1');
    expect(fetchBundleChildrenMock).toHaveBeenCalledWith('ticket-1');
    expect(ticketInfoProps.ticket).toMatchObject(refreshedMaster);
    expect(childRow('C-001').getByText(propagate ? 'Open' : 'Closed')).toBeTruthy();
    expect(childRow('C-002').getByText('Open')).toBeTruthy();
    expect(childRow('C-003').getByText('Closed')).toBeTruthy();
    expect(document.getElementById('ticket-bundle-master-open-children-badge')).toBeNull();
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });

  it('keeps the draft and writes nothing else when the one call is refused', async () => {
    addTicketCommentForCurrentUserMock.mockRejectedValue(new Error('refused'));
    expect(await submit(false, 'status-waiting')).toBe(false);
    expect(updateTicketMock).not.toHaveBeenCalled();
    expect(updateTicketWithCacheMock).not.toHaveBeenCalled();
  });
});
