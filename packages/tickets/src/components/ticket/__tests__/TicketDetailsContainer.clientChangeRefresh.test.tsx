/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

/**
 * A ticket's Client changes on the open screen (by this user, by another user's live update, or unseen until the
 * screen next re-reads the ticket): the co-managed staff lists, the responsibility chip and the effort card are server
 * projections for the ticket's current client, so the screen soft-refreshes once and follows the new props.
 * Drives the real container, ticket screen, seat capability hook, responsibility control and effort card.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { formatMinutesAsHoursAndMinutes } from '@alga-psa/core';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import TicketDetailsContainer from '../TicketDetailsContainer';
import { entryLayoutBootstrap } from './entryLayoutBootstrap';

const h = vi.hoisted(() => ({
  setEditingField: () => {},
  toastMock: { success: vi.fn(), error: vi.fn() },
  handleErrorMock: vi.fn(),
  addCommentMock: vi.fn(),
  findCommentsMock: vi.fn(async () => []),
  launchTimeEntryMock: vi.fn(),
  refresh: vi.fn(),
  updateTicket: vi.fn(),
  updateTicketWithCache: vi.fn(),
  getTicketById: vi.fn(),
  getClientById: vi.fn(),
  handToClientIt: vi.fn(),
  live: { enabled: true, reconnectVersion: 0, lastRemoteUpdate: null as any },
}));
const { toastMock, handleErrorMock, addCommentMock, findCommentsMock, launchTimeEntryMock } = vi.hoisted(() => h);
const checkTicketClosureMock = vi.fn(async (..._args: unknown[]) => ({ wouldClose: false, allowed: true, failures: [], canOverride: false }));
const updateCommentMock = vi.fn();
const findCommentByIdMock = vi.fn();
const findBoardByIdMock = vi.fn(async (..._args: unknown[]) => ({ board_id: 'board-1', board_name: 'Board' }));
const previewBundlePropagationMock = vi.fn();
vi.spyOn(console, 'error').mockImplementation(() => {});
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});

// One router for the whole file, as the app router is: a new one per render would hide call counts.
vi.mock('next/navigation', () => {
  const router = { push: vi.fn(), back: vi.fn(), refresh: h.refresh };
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
  toast: toastMock,
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  generateUUID: () => 'holder-id',
  getUserTimeZone: () => 'UTC',
}));


vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    getDocumentByTicketId: vi.fn().mockResolvedValue([]),
    deleteDocument: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/ui/lib/errorHandling')>('@alga-psa/ui/lib/errorHandling');
  return { ...actual, handleError: handleErrorMock };
});

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn(), replaceDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  UnsavedChangesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useStopwatch: () => ({ session: null, refresh: async () => undefined }),
  useStopwatchElapsedMs: () => 90_000,
  formatStopwatchClock: () => '00:01:30',
  formatStopwatchDuration: () => '1m',
  useSchedulingCallbacks: () => ({
    launchTimeEntry: launchTimeEntryMock,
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

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id }),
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

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string | Record<string, unknown>) =>
    typeof fallback === 'string' ? fallback : typeof fallback?.defaultValue === 'string' ? fallback.defaultValue : key;
  const translation = { t };
  const formatters = {
    locale: 'en', formatDate: () => '', formatNumber: String, formatCurrency: String, formatRelativeTime: String,
  };
  return { useTranslation: () => translation, useFormatters: () => formatters };
});

vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: vi.fn().mockResolvedValue([]) }));

vi.mock('../../../actions/board-actions/boardActions', () => ({
  findBoardById: (...args: unknown[]) => findBoardByIdMock(...args),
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


vi.mock('../../../actions/comment-actions/commentActions', () => ({
  findCommentsByTicketId: h.findCommentsMock,
  deleteComment: vi.fn(),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  findCommentById: vi.fn(),
}));
vi.mock('../../../actions/ticketResourceActions', () => ({ getTicketResources: vi.fn(async () => []) }));
vi.mock('../../../actions/clientLookupActions', () => ({
  getAllActiveContacts: vi.fn(async () => []),
  getClientLocations: vi.fn(async () => []),
  getContactByContactNameId: vi.fn(async () => null),
  getContactsByClient: vi.fn(async () => []),
  getClientById: h.getClientById,
  getAllClients: vi.fn(async () => []),
}));
vi.mock('../../../actions/optimizedTicketActions', () => ({
  updateTicketWithCache: h.updateTicketWithCache,
  addTicketCommentWithCache: vi.fn(),
  addTicketCommentWithCacheForCurrentUser: h.addCommentMock,
}));
vi.mock('../../../actions/ticketActions', () => ({
  getTicketById: h.getTicketById,
  updateTicket: h.updateTicket,
  deleteTicket: vi.fn(),
}));
vi.mock('../../../actions/ticketResponsibilityActions', () => ({ handTicketToClientIt: h.handToClientIt }));
vi.mock('../../../actions/checklists/ticketChecklistActions', () => ({ getTicketChecklistItems: vi.fn(async () => []) }));
vi.mock('../../../actions/ticketLayoutPreference', () => ({
  getTicketLayoutPreference: vi.fn(async () => ({ layout: 'entry', timelineOrder: 'asc' })),
  setTicketLayoutPreference: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ label, ...props }: any) => <textarea aria-label={label} {...props} />,
}));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ id, value, onValueChange, users }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="">none</option>
      {users.map((user: any) => <option key={user.user_id} value={user.user_id}>{user.first_name}</option>)}
    </select>
  ),
}));

const ids = (agents: any[] | undefined) => (agents ?? []).map((agent) => agent.user_id).join(',');
let saveBatch: (changes: Record<string, unknown>) => Promise<boolean>;
let saveField: (field: string, value: string | null) => Promise<void>;
vi.mock('../TicketInfo', () => ({
  __esModule: true,
  default: (props: any) => {
    saveBatch = props.onSaveChanges;
    saveField = props.onSelectChange;
    return (
      <div data-testid="assignee" data-assigned={props.ticket.assigned_to ?? ''}>
        <div data-testid="staff-info" data-agents={ids(props.users)} data-client-it={(props.clientItUserIds ?? []).join(',')} />
      </div>
    );
  },
}));
vi.mock('../TicketProperties', () => ({
  __esModule: true,
  default: (props: any) => (
    <div>
      {['client-plain', 'client-plain-2', 'client-a', 'client-b'].map((clientId) => (
        <button key={clientId} type="button" onClick={() => props.onChangeClient(clientId)}>{`move to ${clientId}`}</button>
      ))}
      <div data-testid="staff-properties" data-agents={ids(props.availableAgents)} />
      {props.seatEffortCard}
    </div>
  ),
}));
vi.mock('../TicketDocumentsSection', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketEmailNotifications', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketExternalLinksSection', () => ({ __esModule: true, TicketExternalLinksSection: () => null, default: () => null }));
vi.mock('../AgentScheduleDrawer', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketNavigation', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketResolutionDialog', () => ({ __esModule: true, default: () => null }));
vi.mock('../../TicketOriginBadge', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ __esModule: true, default: () => null }));
vi.mock('../TicketLiveProvider', () => ({
  TicketLiveProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useTicketLiveContext: () => ({ ...h.live, presence: [], connectionStatus: 'connected', setEditingField: h.setEditingField }),
}));
// Uncontrolled, like the real editor: its text is lost if the screen remounts.
vi.mock('../TicketConversation', () => ({
  __esModule: true,
  default: (props: any) => (
    <textarea
      aria-label="Comment draft"
      onChange={(event) =>
        props.onNewCommentContentChange([{ type: 'paragraph', content: [{ type: 'text', text: event.target.value, styles: {} }] }])}
    />
  ),
}));

const agent = (user_id: string) => ({ user_id, first_name: user_id, last_name: '', user_type: 'internal' });
const responsibility = (technician: string) => ({
  responsibility: 'msp' as const, revision: 1, technicians: [{ user_id: technician, display_name: technician }],
});

const ordinary = { availableAgents: [agent('staff')], seatTicket: null, seatResponsibility: undefined, seatEffort: null };

/** What the server's ticket-detail load returns for each kind of client. */
const CLIENTS = {
  'client-plain': ordinary,
  'client-plain-2': ordinary,
  'client-a': {
    availableAgents: [agent('staff'), agent('tech-a')],
    seatTicket: { viewer: 'msp' as const, arrangement: true, clientTechnicians: ['tech-a'] },
    seatResponsibility: responsibility('tech-a'),
    seatEffort: { viewer: 'msp' as const, clientItMinutes: 60, mspMinutes: 0, combinedMinutes: 60 },
  },
  'client-b': {
    availableAgents: [agent('staff'), agent('tech-b')],
    seatTicket: { viewer: 'msp' as const, arrangement: true, clientTechnicians: ['tech-b'] },
    seatResponsibility: responsibility('tech-b'),
    seatEffort: { viewer: 'msp' as const, clientItMinutes: 120, mspMinutes: 0, combinedMinutes: 120 },
  },
};
type ClientId = keyof typeof CLIENTS;

const ticketFor = (clientId: ClientId, extra: Record<string, unknown> = {}) => ({
  ticket_id: 'ticket-1', ticket_number: 'T-001', title: 'Test Ticket', tenant: 'tenant-1', board_id: 'board-1',
  client_id: clientId, contact_name_id: null, status_id: 'status-open', priority_id: null, category_id: null,
  subcategory_id: null, entered_by: 'user-1', updated_by: null, closed_by: null, assigned_to: null,
  entered_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', closed_at: null, url: null,
  attributes: {}, ...extra,
});

const ticketDataFor = (clientId: ClientId, extra: Record<string, unknown> = {}) => ({
  ticket: ticketFor(clientId, extra),
  comments: [], documents: [], client: null, contacts: [], contactInfo: null, createdByUser: null,
  board: { board_id: 'board-1', board_name: 'Board' }, additionalAgents: [], userMap: {},
  options: { status: [{ value: 'status-open', label: 'Open', is_closed: false, board_id: 'board-1' }], agent: [], board: [], priority: [] },
  categories: [], locations: [], agentSchedules: [],
  ...CLIENTS[clientId],
});

const screenFor = (ticketData: any) => (
  <FeatureFlagBootstrapProvider initialFeatureFlags={{ 'capability:co-managed-seat': true, 'capability:co-managed-seat:admit': true }}>
    <TicketDetailsContainer bootstrap={entryLayoutBootstrap} ticketData={ticketData} />
  </FeatureFlagBootstrapProvider>
);

/** The server row now names `clientId`; every later read returns it. */
const serverMoves = (clientId: ClientId, extra: Record<string, unknown> = {}) =>
  h.getTicketById.mockResolvedValue(ticketFor(clientId, extra));

async function open(clientId: ClientId, extra: Record<string, unknown> = {}) {
  const ticketData = ticketDataFor(clientId, extra);
  serverMoves(clientId, extra);
  const view = render(screenFor(ticketData));
  await screen.findByLabelText('Comment draft');
  return {
    ...view,
    ticketData,
    /** The live provider publishes something; the container's props are unchanged. */
    publish: (next: Partial<typeof h.live>) => {
      Object.assign(h.live, next);
      view.rerender(screenFor(ticketData));
    },
    /** What router.refresh() brings back. */
    refreshed: async (next: ClientId, nextExtra: Record<string, unknown> = {}) => {
      await act(async () => { view.rerender(screenFor(ticketDataFor(next, nextExtra))); });
    },
  };
}

const remoteUpdate = (updatedFields: string[]) => ({
  lastRemoteUpdate: { updatedFields, updatedBy: { userId: 'user-2', displayName: 'Bob' }, updatedAt: '2026-01-02T00:00:00.000Z' },
});
// Past the 200ms live-update debounce, including the re-queue a changed snapshot callback causes.
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });

const moveTo = async (clientId: ClientId) => {
  serverMoves(clientId);
  fireEvent.click(screen.getByRole('button', { name: `move to ${clientId}` }));
  await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
};

function expectSurfaces(clientId: ClientId) {
  const expected = CLIENTS[clientId];
  const agents = expected.availableAgents.map((a) => a.user_id).join(',');
  // The assignee picker (with its Client IT group) and the additional-agent picker.
  const info = screen.getByTestId('staff-info');
  expect(info.dataset.agents).toBe(agents);
  expect(info.dataset.clientIt).toBe(expected.seatTicket?.clientTechnicians.join(',') ?? '');
  expect(screen.getByTestId('staff-properties').dataset.agents).toBe(agents);
}
const offeredTechnicians = () =>
  [...document.querySelectorAll<HTMLOptionElement>('#ticket-hand-to-client-it-technician option')]
    .map((option) => option.value).filter(Boolean);
/** The chip, and the technicians its handoff dialog offers: two co-managed clients differ only in the latter. */
function expectBadge(clientId: ClientId) {
  const state = CLIENTS[clientId].seatResponsibility;
  const handoff = document.getElementById('ticket-hand-to-client-it');
  if (!state) {
    expect(document.getElementById('ticket-responsibility-chip')).toBeNull();
    expect(handoff).toBeNull();
    return;
  }
  expect(document.getElementById('ticket-responsibility-chip')).toBeInTheDocument();
  fireEvent.click(handoff!);
  expect(offeredTechnicians()).toEqual(state.technicians.map((technician) => technician.user_id));
  fireEvent.click(document.getElementById('ticket-hand-to-client-it-cancel')!);
}
function expectEffort(clientId: ClientId) {
  const effort = CLIENTS[clientId].seatEffort;
  const row = document.getElementById('seat-effort-client-it');
  if (!effort) expect(row).toBeNull();
  else expect(row).toHaveTextContent(formatMinutesAsHoursAndMinutes(effort.clientItMinutes));
}

const DIRECTIONS: Array<[string, ClientId, ClientId]> = [
  ['ordinary to co-managed', 'client-plain', 'client-a'],
  ['co-managed to ordinary', 'client-a', 'client-plain'],
  ['co-managed A to co-managed B', 'client-a', 'client-b'],
  ['ordinary to ordinary', 'client-plain', 'client-plain-2'],
];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h.live, { enabled: true, reconnectVersion: 0, lastRemoteUpdate: null });
  h.updateTicket.mockResolvedValue('success');
  h.updateTicketWithCache.mockResolvedValue('success');
  h.getClientById.mockResolvedValue(null);
});
afterEach(() => cleanup());

describe.each(DIRECTIONS)('client change: %s', (_name, from, to) => {
  describe.each(['local', 'remote'] as const)('%s change', (origin) => {
    async function change() {
      const view = await open(from);
      expectSurfaces(from);
      expectBadge(from);
      expectEffort(from);
      if (origin === 'local') {
        await moveTo(to);
      } else {
        serverMoves(to);
        view.publish(remoteUpdate(['client_id']));
      }
      await waitFor(() => expect(h.refresh).toHaveBeenCalled());
      await settle();
      expect(h.refresh).toHaveBeenCalledTimes(1);
      await view.refreshed(to);
      expect(h.refresh).toHaveBeenCalledTimes(1);
    }

    it('refreshes once and updates the staff lists', async () => { await change(); expectSurfaces(to); });
    it('refreshes once and updates the responsibility badge', async () => { await change(); expectBadge(to); });
    it('refreshes once and updates the effort card', async () => { await change(); expectEffort(to); });
  });
});

// Live updates off: the first this screen hears of another user's move is the re-read after its own save.
describe.each(DIRECTIONS)("another user's client change found by saving another field: %s", (_name, from, to) => {
  it.each([
    ['a single field', () => saveField('assigned_to', 'staff')],
    ['a batch', () => saveBatch({ assigned_to: 'staff' })],
  ])('refreshes once and updates every surface after saving %s', async (_save, save) => {
    h.live.enabled = false;
    const view = await open(from);
    expectSurfaces(from);
    expectBadge(from);
    expectEffort(from);
    serverMoves(to, { assigned_to: 'staff' });
    await act(async () => { await save(); });
    await settle();
    expect(h.updateTicketWithCache).toHaveBeenCalledTimes(1);
    expect(h.updateTicketWithCache.mock.calls[0][1]).not.toHaveProperty('client_id');
    expect(h.refresh).toHaveBeenCalledTimes(1);

    await view.refreshed(to, { assigned_to: 'staff' });
    expectSurfaces(to);
    expectBadge(to);
    expectEffort(to);

    // The screen has caught up: the next save of a field is not another client change.
    h.refresh.mockClear();
    await act(async () => { await saveField('assigned_to', 'staff'); });
    await settle();
    expect(h.refresh).not.toHaveBeenCalled();
  });
});

describe('client change refresh', () => {
  it("refreshes once when a handoff to client IT finds another user's client change", async () => {
    h.live.enabled = false;
    const view = await open('client-a');
    serverMoves('client-b');
    h.handToClientIt.mockResolvedValue({ state: { ...responsibility('tech-b'), responsibility: 'client_it', revision: 2 } });
    fireEvent.click(document.getElementById('ticket-hand-to-client-it')!);
    fireEvent.change(screen.getByLabelText('Shared note for client IT'), { target: { value: 'Over to you' } });
    fireEvent.click(document.getElementById('ticket-hand-to-client-it-confirm')!);
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
    await settle();
    expect(h.handToClientIt).toHaveBeenCalledTimes(1);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    await view.refreshed('client-b');
    expectSurfaces('client-b');
    expectEffort('client-b');
  });

  it('refreshes once for a change found on reconnect', async () => {
    const view = await open('client-plain');
    serverMoves('client-a');
    view.publish({ reconnectVersion: 1 });
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
    await settle();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    await view.refreshed('client-a');
    expectSurfaces('client-a');
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the client', { client_id: 'client-a' }],
    ['the client and the assignee', { client_id: 'client-a', assigned_to: 'staff' }],
  ])('refreshes once for a batch save that includes %s', async (_name, changes) => {
    await open('client-plain');
    serverMoves('client-a', changes);
    await act(async () => { await saveBatch(changes); });
    await settle();
    expect(h.updateTicketWithCache).toHaveBeenCalledTimes(1);
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not refresh for a rejected save', async () => {
    await open('client-plain');
    h.updateTicket.mockResolvedValue({ actionError: 'Not allowed' });
    fireEvent.click(screen.getByRole('button', { name: 'move to client-a' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Not allowed'));
    await settle();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('does not refresh for a remote update that leaves the client alone', async () => {
    const view = await open('client-a');
    serverMoves('client-a', { status_id: 'status-other' });
    view.publish(remoteUpdate(['status_id']));
    await settle();
    expect(h.getTicketById).toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('refreshes once when a lookup fails after the save succeeded', async () => {
    await open('client-plain');
    h.getClientById.mockRejectedValue(new Error('lookup failed'));
    fireEvent.click(screen.getByRole('button', { name: 'move to client-a' }));
    await waitFor(() => expect(handleErrorMock).toHaveBeenCalled());
    await settle();
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes once when a lookup fails while applying a remote change', async () => {
    const view = await open('client-plain');
    h.getClientById.mockRejectedValue(new Error('lookup failed'));
    serverMoves('client-a');
    view.publish(remoteUpdate(['client_id']));
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
    await settle();
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('shows an assignee the server cleared on the move as cleared', async () => {
    await open('client-a', { assigned_to: 'tech-a' });
    expect(screen.getByTestId('assignee').dataset.assigned).toBe('tech-a');
    await moveTo('client-b'); // the saved row comes back with assigned_to: null
    await waitFor(() => expect(screen.getByTestId('assignee').dataset.assigned).toBe(''));
  });

  it('closes and clears an open handoff dialog when the client changes', async () => {
    const view = await open('client-a');
    fireEvent.click(document.getElementById('ticket-hand-to-client-it')!);
    fireEvent.change(screen.getByLabelText('Shared note for client IT'), { target: { value: 'Note for client A' } });
    fireEvent.change(document.getElementById('ticket-hand-to-client-it-technician')!, { target: { value: 'tech-a' } });

    serverMoves('client-b');
    view.publish(remoteUpdate(['client_id']));
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
    await view.refreshed('client-b');

    expect(screen.queryByLabelText('Shared note for client IT')).toBeNull();
    fireEvent.click(document.getElementById('ticket-hand-to-client-it')!);
    expect(screen.getByLabelText('Shared note for client IT')).toHaveValue('');
    expect(document.getElementById('ticket-hand-to-client-it-technician')).toHaveValue('');
    expect(offeredTechnicians()).toEqual(['tech-b']);
  });

  it('renders without looping when no available agents are supplied', async () => {
    const ticketData = { ...ticketDataFor('client-plain'), availableAgents: undefined };
    serverMoves('client-plain');
    render(screenFor(ticketData));
    await screen.findByLabelText('Comment draft');
    await settle();
    expect(screen.getByTestId('staff-info').dataset.agents).toBe('');
    expect(handleErrorMock).not.toHaveBeenCalled();
  });

  it.each([
    ['ordinary to co-managed', 'client-plain', 'client-a'],
    ['co-managed to ordinary', 'client-a', 'client-plain'],
  ] as Array<[string, ClientId, ClientId]>)('keeps an unsent comment when another user moves the ticket %s', async (_name, from, to) => {
    const view = await open(from);
    const draft = screen.getByLabelText('Comment draft');
    fireEvent.change(draft, { target: { value: 'Half-written reply' } });
    serverMoves(to);
    view.publish(remoteUpdate(['client_id']));
    await waitFor(() => expect(h.getClientById).toHaveBeenCalledWith(to));
    await settle();
    await view.refreshed(to);
    expect(screen.getByLabelText('Comment draft')).toBe(draft);
    expect(draft).toHaveValue('Half-written reply');
  });
});
