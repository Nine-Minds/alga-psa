/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import TicketDetails from '../TicketDetails';
import { entryLayoutBootstrap } from './entryLayoutBootstrap';
import { createComment, updateComment, findCommentById } from '../../../actions/comment-actions/commentActions';

const {
  checkTicketClosureMock,
  previewBundleMock,
  routerPushMock,
  findBoardByIdMock,
  getTicketByIdMock,
  toastSuccessMock,
  toastErrorMock,
  getDocumentsMock,
  getTicketLayoutPreferenceMock,
  setTicketLayoutPreferenceMock,
} = vi.hoisted(() => ({
  getTicketLayoutPreferenceMock: vi.fn(),
  setTicketLayoutPreferenceMock: vi.fn().mockResolvedValue(undefined),
  checkTicketClosureMock: vi.fn().mockResolvedValue({ wouldClose: false, allowed: true, failures: [], canOverride: false }),
  previewBundleMock: vi.fn().mockResolvedValue({
    mode: 'sync_updates',
    masterTicketId: 'ticket-1',
    newStatusId: 'status-2',
    crossesBoundary: null,
    affectedChildren: [],
    unaffectedChildren: [],
  }),
  routerPushMock: vi.fn(),
  findBoardByIdMock: vi.fn(),
  getTicketByIdMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  toastErrorMock: vi.fn(),
  getDocumentsMock: vi.fn().mockResolvedValue([]),
}));
let conversationProps: any;

let ticketInfoDirtyFields: string[] = [];
let ticketPropertiesDirtyFields: string[] = [];
let ticketInfoLocalFieldValues: Record<string, string> = {};
let ticketInfoSaveChanges: ((changes: Record<string, unknown>) => Promise<boolean>) | undefined;
let liveTicketContext = {
  enabled: true,
  presence: [] as Array<{ userId: string; displayName: string; avatarUrl?: string | null; color: string }>,
  connectionStatus: 'connected' as 'connecting' | 'connected' | 'reconnecting' | 'unavailable',
  setEditingField: vi.fn(),
  lastRemoteUpdate: null as null | {
    updatedFields: string[];
    updatedBy: { userId: string; displayName: string };
    updatedAt: string;
  },
  reconnectVersion: 0,
};

vi.mock('next/navigation', () => {
  // A fresh router on each render would reset the remote-update debounce.
  const router = { push: routerPushMock, refresh: vi.fn() };
  return {
    useRouter: () => router,
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => '/msp/tickets/ticket-1',
  };
});

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
  },
}));

vi.mock('@alga-psa/core', () => ({
  utcToLocal: (value: string) => new Date(value),
  formatDateTime: () => 'formatted',
  getUserTimeZone: () => 'UTC',
  generateUUID: () => 'holder-id',
}));

vi.mock(
  '@alga-psa/core/context/DocumentsCrossFeatureContext',
  () => ({
    useDocumentsCrossFeature: () => ({
      getDocumentByTicketId: getDocumentsMock,
      deleteDocument: vi.fn().mockResolvedValue(undefined),
    }),
  })
);

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: vi.fn(),
  isActionPermissionError: (value: unknown) => {
    const candidate = value as Record<string, unknown> | null;
    return Boolean(candidate && typeof candidate.permissionError === 'string');
  },
  isActionMessageError: () => false,
  getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({
    openDrawer: vi.fn(),
    closeDrawer: vi.fn(),
    replaceDrawer: vi.fn(),
  }),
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
  ContentCard: ({ children, title }: { children?: React.ReactNode; title?: string }) => (
    <div data-testid="content-card">
      {title ? <div>{title}</div> : null}
      {children}
    </div>
  ),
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

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
    (props, ref) => <input ref={ref} {...props} />
  ),
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Keep t stable like the provider; replacing it on every render requeues the
  // remote-update debounce while asynchronous mount effects are settling.
  const translate = (_key: string, fallback?: string | Record<string, unknown>) => {
    // Mirror i18next's t(key, options) form where options carries defaultValue.
    if (fallback && typeof fallback === 'object') {
      fallback = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : undefined;
    }
    return typeof fallback === 'string' ? fallback : _key;
  };
  return {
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
      t: translate,
    }),
  };
});

vi.mock('@alga-psa/tags/context', () => ({
  useTags: () => ({ tags: [] }),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
  // fetchTags() guards its result with this; omitting it made every tag load
  // throw and get swallowed, so the component's tag path was never exercised.
  isTagActionError: () => false,
}));

vi.mock('@alga-psa/tickets/actions', () => ({
  findBoardById: (...args: unknown[]) => findBoardByIdMock(...args),
  findCommentsByTicketId: vi.fn().mockResolvedValue([]),
  deleteComment: vi.fn(),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  findCommentById: vi.fn(),
  addTicketResource: vi.fn(),
  getTicketResources: vi.fn().mockResolvedValue([]),
  removeTicketResource: vi.fn(),
  assignTeamToTicket: vi.fn().mockResolvedValue(undefined),
  removeTeamFromTicket: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../actions/comment-actions/commentActions', () => ({
  findCommentsByTicketId: vi.fn().mockResolvedValue([]),
  deleteComment: vi.fn(),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  findCommentById: vi.fn(),
}));

vi.mock('../../../actions/ticketResourceActions', () => ({
  getTicketResources: vi.fn().mockResolvedValue([]),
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

// The Grid body is a separate composition; these specs only need to know it mounted.
vi.mock('../bento/TicketBentoLayout', () => ({
  __esModule: true,
  default: () => <div data-testid="grid-layout" />,
}));

vi.mock('../../../actions/ticketLayoutPreference', () => ({
  getTicketLayoutPreference: (...args: unknown[]) => getTicketLayoutPreferenceMock(...args),
  setTicketLayoutPreference: (...args: unknown[]) => setTicketLayoutPreferenceMock(...args),
}));

vi.mock('../../../actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: vi
    .fn()
    .mockResolvedValue({ showWeekday: false, responseStateTrackingEnabled: true }),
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
  updateTicketWithCache: vi.fn(),
  // A host that supplies no onAddComment publishes through this one call
  // (TicketDetails' own default), so the 'create' case below exercises it.
  addTicketCommentWithCacheForCurrentUser: vi.fn().mockResolvedValue({ comment_id: 'comment-1', note: '[]' }),
}));

vi.mock('../../../actions/ticketActions', () => ({
  getTicketById: (...args: unknown[]) => getTicketByIdMock(...args),
  updateTicket: vi.fn().mockResolvedValue('success'),
}));

vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermissions: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../actions/board-actions/boardActions', () => ({
  findBoardById: findBoardByIdMock,
}));

vi.mock('../../../actions/checklists/ticketChecklistActions', () => ({
  getTicketChecklistItems: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../actions/close-rules/closeRuleActions', () => ({
  checkTicketClosure: checkTicketClosureMock,
  getTicketAutoCloseState: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../../actions/ticketBundleActions', () => ({
  previewBundleStatusPropagationAction: previewBundleMock,
  addChildrenToBundleAction: vi.fn(),
  findTicketByNumberAction: vi.fn(),
  promoteBundleMasterAction: vi.fn(),
  removeChildFromBundleAction: vi.fn(),
  unbundleMasterTicketAction: vi.fn(),
  updateBundleSettingsAction: vi.fn(),
  searchEligibleChildTicketsAction: vi.fn(),
}));

vi.mock('../../../actions/comment-actions/clipboardImageDraftActions', () => ({
  deleteDraftClipboardImages: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../TicketInfo', () => ({
  __esModule: true,
  default: function TicketInfoMock({
    ticket,
    onLiveDirtyFieldsChange,
    liveHighlightedFields = [],
    liveFieldConflicts = {},
    onKeepLiveConflict,
    onTakeLiveConflict,
    onSaveChanges,
  }: {
    ticket: { status_id?: string; priority_id?: string; assigned_to?: string | null; board_id?: string };
    onSaveChanges?: (changes: Record<string, unknown>) => Promise<boolean>;
    onLiveDirtyFieldsChange?: (fields: string[]) => void;
    liveHighlightedFields?: string[];
    liveFieldConflicts?: Record<string, unknown>;
    onKeepLiveConflict?: (field: string) => void;
    onTakeLiveConflict?: (field: string) => void;
  }) {
    ticketInfoSaveChanges = onSaveChanges;
    React.useEffect(() => {
      onLiveDirtyFieldsChange?.(ticketInfoDirtyFields);
      return () => onLiveDirtyFieldsChange?.([]);
    }, [onLiveDirtyFieldsChange]);

    const displayedStatus = ticketInfoDirtyFields.includes('status_id')
      ? (ticketInfoLocalFieldValues.status_id ?? ticket.status_id ?? '')
      : (ticket.status_id ?? '');
    const displayedPriority = ticketInfoDirtyFields.includes('priority_id')
      ? (ticketInfoLocalFieldValues.priority_id ?? ticket.priority_id ?? '')
      : (ticket.priority_id ?? '');

    return (
      <div>
        <div data-testid="ticket-info-placement" data-board={ticket.board_id ?? ''} data-assigned={ticket.assigned_to ?? ''} />
        <div
          data-testid="ticket-info-status"
          data-status={displayedStatus}
          data-live-highlighted={liveHighlightedFields.includes('status_id') ? 'true' : undefined}
          data-live-conflict={liveFieldConflicts.status_id ? 'true' : undefined}
        />
        {liveFieldConflicts.status_id ? (
          <>
            <button type="button" data-testid="ticket-info-status-keep" onClick={() => onKeepLiveConflict?.('status_id')}>
              Keep yours
            </button>
            <button
              type="button"
              data-testid="ticket-info-status-take"
              onClick={() => {
                ticketInfoDirtyFields = ticketInfoDirtyFields.filter((field) => field !== 'status_id');
                delete ticketInfoLocalFieldValues.status_id;
                onTakeLiveConflict?.('status_id');
                onLiveDirtyFieldsChange?.(ticketInfoDirtyFields);
              }}
            >
              Take theirs
            </button>
          </>
        ) : null}
        <div
          data-testid="ticket-info-priority"
          data-priority={displayedPriority}
          data-live-highlighted={liveHighlightedFields.includes('priority_id') ? 'true' : undefined}
          data-live-conflict={liveFieldConflicts.priority_id ? 'true' : undefined}
        />
      </div>
    );
  },
}));

vi.mock('../TicketProperties', () => ({
  __esModule: true,
  default: function TicketPropertiesMock({
    onLiveDirtyFieldsChange,
  }: {
    onLiveDirtyFieldsChange?: (fields: string[]) => void;
  }) {
    React.useEffect(() => {
      onLiveDirtyFieldsChange?.(ticketPropertiesDirtyFields);
      return () => onLiveDirtyFieldsChange?.([]);
    }, [onLiveDirtyFieldsChange]);

    return <div data-testid="ticket-properties" />;
  },
}));

vi.mock('../TicketDocumentsSection', () => ({
  __esModule: true,
  default: ({ initialDocuments }: any) => <div data-testid="ticket-documents">{JSON.stringify(initialDocuments)}</div>,
}));

vi.mock('../TicketEmailNotifications', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-email-notifications" />,
}));

vi.mock('../TicketConversation', () => ({
  __esModule: true,
  default: (props: any) => {
    conversationProps = props;
    return <div data-testid="ticket-conversation" />;
  },
}));

vi.mock('../AgentScheduleDrawer', () => ({
  __esModule: true,
  default: () => <div data-testid="agent-schedule-drawer" />,
}));

vi.mock('../TicketNavigation', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-navigation" />,
}));

vi.mock('../TicketLiveProvider', () => ({
  useTicketLiveContext: () => liveTicketContext,
}));

vi.mock('../../TicketOriginBadge', () => ({
  __esModule: true,
  default: () => <div data-testid="ticket-origin-badge" />,
}));

vi.mock('@alga-psa/ui/components/BackNav', () => ({
  __esModule: true,
  default: () => <div data-testid="back-nav" />,
}));

const baseTicket = {
  ticket_id: 'ticket-1',
  ticket_number: 'T-001',
  title: 'Test Ticket',
  tenant: 'tenant-1',
  board_id: 'board-1',
  client_id: 'client-1',
  contact_name_id: null,
  status_id: 'status-1',
  priority_id: 'priority-1',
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

const enabledBoard = {
  board_id: 'board-1',
  board_name: 'Enabled Board',
  enable_live_ticket_timer: true,
};

function renderTicketDetails(extraProps: Partial<React.ComponentProps<typeof TicketDetails>> = {}) {
  return render(
    <TicketDetails
      bootstrap={entryLayoutBootstrap}
      initialTicket={baseTicket}
      initialBoard={enabledBoard}
      statusOptions={[
        { value: 'status-1', label: 'New' },
        { value: 'status-2', label: 'Resolved' },
      ]}
      priorityOptions={[
        { value: 'priority-1', label: 'Low' },
        { value: 'priority-2', label: 'High' },
      ]}
      boardOptions={[{ value: 'board-1', label: 'Support' }]}
      {...extraProps}
    />
  );
}

describe('TicketDetails remote live updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    getDocumentsMock.mockResolvedValue([]);
    ticketInfoDirtyFields = [];
    ticketPropertiesDirtyFields = [];
    ticketInfoLocalFieldValues = {};
    liveTicketContext = {
      enabled: true,
      presence: [],
      connectionStatus: 'connected',
      setEditingField: vi.fn(),
      lastRemoteUpdate: null,
      reconnectVersion: 0,
    };
    findBoardByIdMock.mockResolvedValue(enabledBoard);
    getTicketByIdMock.mockResolvedValue(baseTicket);
  });

  afterEach(() => {
    cleanup();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('accepts refreshed document props with unchanged IDs and removed membership', async () => {
    const internal = { document_id: 'same-id', document_name: 'original.pdf', comment_attachment_is_public: false };
    const publicDocument = { ...internal, document_name: 'renamed.pdf', comment_attachment_is_public: true };
    const props = { bootstrap: entryLayoutBootstrap, initialTicket: baseTicket, initialBoard: enabledBoard };
    const view = render(<TicketDetails {...props} initialDocuments={[internal]} />);
    await act(async () => {});
    expect(screen.getByTestId('ticket-documents')).toHaveTextContent(JSON.stringify([internal]));
    await act(async () => { view.rerender(<TicketDetails {...props} initialDocuments={[publicDocument]} />); });
    expect(screen.getByTestId('ticket-documents')).toHaveTextContent(JSON.stringify([publicDocument]));
    await act(async () => { view.rerender(<TicketDetails {...props} initialDocuments={[]} />); });
    expect(screen.getByTestId('ticket-documents')).toHaveTextContent('[]');
  });

  // 'optimized create' is a host that supplies onAddComment (the ticket page's
  // container); 'create' is a host that supplies none and publishes through
  // TicketDetails' own single-call default.
  it.each(['optimized create', 'create', 'reply', 'edit'])('refreshes same-ID document metadata after successful %s', async (operation) => {
    const draft = { document_id: 'same-id', comment_attachment_is_public: false };
    const claimed = { ...draft, comment_attachment_is_public: true };
    const comment = { comment_id: 'comment-1', user_id: 'user-1', note: '[]' };
    vi.mocked(createComment).mockResolvedValue(comment as any);
    vi.mocked(updateComment).mockResolvedValue(comment as any);
    vi.mocked(findCommentById).mockResolvedValue(comment as any);
    const onAddComment = operation === 'optimized create' ? vi.fn().mockResolvedValue(true) : undefined;
    await act(async () => { renderTicketDetails({ initialDocuments: [draft], onAddComment }); });
    expect(screen.getByTestId('ticket-documents')).toHaveTextContent(JSON.stringify([draft]));
    getDocumentsMock.mockResolvedValue([claimed]);
    const content = [{ type: 'paragraph', content: [{ type: 'text', text: 'Attachment claim', styles: {} }] }];
    if (operation === 'edit') {
      await act(async () => { conversationProps.onEdit(comment); });
      await act(async () => { await conversationProps.onSave({ note: JSON.stringify(content) }); });
    } else if (operation === 'reply') {
      await act(async () => { await conversationProps.onAddReplyComment(content, 'parent-1', false); });
    } else {
      await act(async () => { conversationProps.onNewCommentContentChange(content); });
      await act(async () => { await conversationProps.onAddNewComment(false, false); });
    }
    expect(getDocumentsMock).toHaveBeenCalledWith('ticket-1');
    expect(screen.getByTestId('ticket-documents')).toHaveTextContent(JSON.stringify([claimed]));
  });

  it('T034: no-overlap remote updates refetch silently and highlight the changed field', async () => {
    getTicketByIdMock.mockResolvedValue({
      ...baseTicket,
      status_id: 'status-2',
      updated_at: '2026-05-08T12:00:00.000Z',
    });

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    expect(getTicketByIdMock).toHaveBeenCalledWith('ticket-1');
    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-status', 'status-2');
    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-live-highlighted', 'true');
    expect(toastSuccessMock).not.toHaveBeenCalled();

  });

  it('T035: bursts of remote messages collapse into a single refetch', async () => {
    const view = renderTicketDetails();

    for (let index = 0; index < 5; index += 1) {
      liveTicketContext = {
        ...liveTicketContext,
        lastRemoteUpdate: {
          updatedFields: ['status_id'],
          updatedBy: { userId: `user-${index + 2}`, displayName: `User ${index + 2}` },
          updatedAt: `2026-05-08T12:00:0${index}.000Z`,
        },
      };

      act(() => {
        view.rerender(
          <TicketDetails
            bootstrap={entryLayoutBootstrap}
            initialTicket={baseTicket}
            initialBoard={enabledBoard}
            statusOptions={[
              { value: 'status-1', label: 'New' },
              { value: 'status-2', label: 'Resolved' },
            ]}
            priorityOptions={[
              { value: 'priority-1', label: 'Low' },
              { value: 'priority-2', label: 'High' },
            ]}
            boardOptions={[{ value: 'board-1', label: 'Support' }]}
          />
        );
      });
    }
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(199);
    });
    expect(getTicketByIdMock).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
    });

    expect(getTicketByIdMock).toHaveBeenCalledTimes(1);
  });

  it('T036: non-overlapping unsaved local changes preserve the local field and show a toast', async () => {
    ticketInfoDirtyFields = ['priority_id'];
    ticketInfoLocalFieldValues = { priority_id: 'priority-local' };
    getTicketByIdMock.mockResolvedValue({
      ...baseTicket,
      status_id: 'status-2',
      updated_at: '2026-05-08T12:00:00.000Z',
    });

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-status', 'status-2');
    expect(screen.getByTestId('ticket-info-priority')).toHaveAttribute('data-priority', 'priority-local');
    expect(toastSuccessMock).toHaveBeenCalledWith('Bob updated status');
    expect(screen.getByTestId('ticket-info-status')).not.toHaveAttribute('data-live-conflict');
  });

  it('T037: same-field overlap freezes the field and shows the conflict banner state', async () => {
    ticketInfoDirtyFields = ['status_id'];
    ticketInfoLocalFieldValues = { status_id: 'status-local' };
    getTicketByIdMock.mockResolvedValue({
      ...baseTicket,
      status_id: 'status-2',
      updated_at: '2026-05-08T12:00:00.000Z',
    });

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-status', 'status-local');
    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-live-conflict', 'true');
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('T038: Keep yours clears the banner and retains the local pending value without another save', async () => {
    ticketInfoDirtyFields = ['status_id'];
    ticketInfoLocalFieldValues = { status_id: 'status-local' };
    getTicketByIdMock.mockResolvedValue({
      ...baseTicket,
      status_id: 'status-2',
      updated_at: '2026-05-08T12:00:00.000Z',
    });

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    act(() => {
      screen.getByTestId('ticket-info-status-keep').click();
    });

    expect(screen.getByTestId('ticket-info-status')).not.toHaveAttribute('data-live-conflict');
    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-status', 'status-local');
    expect(getTicketByIdMock).toHaveBeenCalledTimes(1);
  });

  it('T039: Take theirs clears the banner, drops the local pending value, and shows the refetched field', async () => {
    ticketInfoDirtyFields = ['status_id'];
    ticketInfoLocalFieldValues = { status_id: 'status-local' };
    getTicketByIdMock.mockResolvedValue({
      ...baseTicket,
      status_id: 'status-2',
      updated_at: '2026-05-08T12:00:00.000Z',
    });

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    act(() => {
      screen.getByTestId('ticket-info-status-take').click();
    });

    expect(screen.getByTestId('ticket-info-status')).not.toHaveAttribute('data-live-conflict');
    expect(screen.getByTestId('ticket-info-status')).toHaveAttribute('data-status', 'status-2');
  });

  it('T044: refetch failures that look like access loss redirect away from the ticket', async () => {
    getTicketByIdMock.mockRejectedValue(new Error('403'));

    const view = renderTicketDetails();

    liveTicketContext = {
      ...liveTicketContext,
      lastRemoteUpdate: {
        updatedFields: ['status_id'],
        updatedBy: { userId: 'user-2', displayName: 'Bob' },
        updatedAt: '2026-05-08T12:00:00.000Z',
      },
    };

    act(() => {
      view.rerender(
        <TicketDetails
          bootstrap={entryLayoutBootstrap}
          initialTicket={baseTicket}
          initialBoard={enabledBoard}
          statusOptions={[
            { value: 'status-1', label: 'New' },
            { value: 'status-2', label: 'Resolved' },
          ]}
          priorityOptions={[
            { value: 'priority-1', label: 'Low' },
            { value: 'priority-2', label: 'High' },
          ]}
          boardOptions={[{ value: 'board-1', label: 'Support' }]}
        />
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();
    });

    expect(routerPushMock).toHaveBeenCalledWith('/msp/tickets');
  });

  describe('a local save that moves the ticket', () => {
    const seatTicket = { ...baseTicket, assigned_to: 'seat-tech-1' };

    it('re-reads the ticket so an assignee the server cleared on the move is shown', async () => {
      const onBatchTicketUpdate = vi.fn().mockResolvedValue(true);
      getTicketByIdMock.mockResolvedValue({ ...seatTicket, board_id: 'board-2', status_id: 'status-2', assigned_to: null });
      await act(async () => { renderTicketDetails({ initialTicket: seatTicket, onBatchTicketUpdate }); });
      expect(screen.getByTestId('ticket-info-placement')).toHaveAttribute('data-assigned', 'seat-tech-1');

      let saved: boolean | undefined;
      await act(async () => { saved = await ticketInfoSaveChanges!({ board_id: 'board-2', status_id: 'status-2' }); });

      expect(saved).toBe(true);
      expect(checkTicketClosureMock).toHaveBeenCalledWith('ticket-1', 'status-2', {});
      expect(previewBundleMock).toHaveBeenCalledWith({ masterTicketId: 'ticket-1', newStatusId: 'status-2' });
      expect(onBatchTicketUpdate).toHaveBeenCalledWith({ board_id: 'board-2', status_id: 'status-2' }, undefined);
      expect(getTicketByIdMock).toHaveBeenCalledWith('ticket-1');
      expect(screen.getByTestId('ticket-info-placement')).toHaveAttribute('data-board', 'board-2');
      expect(screen.getByTestId('ticket-info-placement')).toHaveAttribute('data-assigned', '');
    });

    it('keeps its own merge, without a re-read, for a save that does not move the ticket', async () => {
      const onBatchTicketUpdate = vi.fn().mockResolvedValue(true);
      await act(async () => { renderTicketDetails({ initialTicket: seatTicket, onBatchTicketUpdate }); });
      getTicketByIdMock.mockClear();

      await act(async () => { await ticketInfoSaveChanges!({ priority_id: 'priority-2' }); });

      expect(onBatchTicketUpdate).toHaveBeenCalledWith({ priority_id: 'priority-2' }, undefined);
      expect(getTicketByIdMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('ticket-info-priority')).toHaveAttribute('data-priority', 'priority-2');
      expect(screen.getByTestId('ticket-info-placement')).toHaveAttribute('data-assigned', 'seat-tech-1');
    });
  });

  describe('stored layout preference', () => {
    const unbootstrapped = { ...entryLayoutBootstrap, layoutPreference: null };

    it('applies the stored layout when the user has not chosen one', async () => {
      getTicketLayoutPreferenceMock.mockResolvedValueOnce({ layout: 'entry', timelineOrder: 'asc' });
      renderTicketDetails({ bootstrap: unbootstrapped });
      // Grid is the default until the stored preference arrives.
      expect(screen.getByTestId('grid-layout')).toBeInTheDocument();
      await act(async () => {});
      expect(screen.getByRole('button', { name: 'Entry' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByTestId('grid-layout')).toBeNull();
    });

    it('keeps an explicit layout choice made before the stored preference loads', async () => {
      let resolveStored: (value: { layout: 'grid' | 'entry'; timelineOrder: 'asc' | 'desc' }) => void = () => {};
      getTicketLayoutPreferenceMock.mockReturnValueOnce(new Promise((resolve) => { resolveStored = resolve; }));
      renderTicketDetails({ bootstrap: unbootstrapped });
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'Entry' }));
      expect(screen.getByRole('button', { name: 'Entry' })).toHaveAttribute('aria-pressed', 'true');
      await act(async () => { resolveStored({ layout: 'grid', timelineOrder: 'desc' }); });
      // The late stored value ("grid") must not unmount the Entry screen the user chose.
      expect(screen.getByRole('button', { name: 'Entry' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'Grid' })).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByTestId('grid-layout')).toBeNull();
      expect(setTicketLayoutPreferenceMock).toHaveBeenCalledWith({ layout: 'entry' });
    });
  });
});
