/**
 * The quick call screen's save, step by step (#alga-2026-0003510).
 *
 * This module does not write anything itself: it sequences the ticket, the
 * call, the time entry and the close onto the paths that own them. What can go
 * wrong is therefore the *handover* — a payload that does not satisfy the
 * contract of the action it is handed to, or a sheet resolved by a different
 * rule than the one the write core enforces. Both are asserted against the
 * real schema and the real period helper rather than a copy of them, because a
 * copy is exactly what would drift.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  saveOperationalTimeEntryParamsSchema,
  saveTimeEntryParamsSchema,
} from '@alga-psa/scheduling/actions/timeEntrySchemas';

const TENANT = 'tenant-1';
const USER_ID = 'user-1';

const state = vi.hoisted(() => ({
  /** Rows the fake `time_periods` table answers with. */
  periods: [] as Array<{ period_id: string; start_date: string | Date; end_date: string | Date }>,
  /** The technician's timezone, as `resolveUserTimeZone` would report it. */
  timeZone: 'UTC',
  /** The billing mode the principal resolves to. */
  mode: 'commercial' as 'commercial' | 'operational',
  /** Selects passed to `time_periods`, so the query's own bounds can be read. */
  periodQueries: [] as Array<[string, unknown[]]>,
  savedTimeEntries: [] as any[],
  timeEntryThrows: null as Error | null,
  closedWith: [] as Array<[string, any]>,
  createdTickets: 0,
  sheet: { id: 'sheet-1', approval_status: 'DRAFT' } as any,
  /** The claim the save finds, when the call has one. */
  claim: null as any,
  /** Whether the party the browser sent is one this technician may name. */
  partyAllowed: true,
  /** Whether this technician holds time_entry:create. */
  timePermission: true,
}));

function builderFor(table: string) {
  const rows = table === 'time_periods' ? state.periods : [];
  const builder: any = {};
  for (const method of ['where', 'andWhere', 'whereIn', 'orderBy', 'limit', 'select']) {
    builder[method] = (...args: unknown[]) => {
      if (table === 'time_periods') state.periodQueries.push([method, args]);
      return builder;
    };
  }
  builder.first = async () => rows[0] ?? null;
  builder.then = (resolve: (value: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} as any, tenant: TENANT })),
  tenantDb: () => ({ table: (name: string) => builderFor(name) }),
  resolveUserTimeZone: vi.fn(async () => state.timeZone),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: USER_ID, user_type: 'internal' }, { tenant: TENANT }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string) =>
    (resource === 'time_entry' ? state.timePermission : true)),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@alga-psa/authorization/kernel', () => ({
  RequestLocalAuthorizationCache: class {},
}));

vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async () => ({ ticket_number: 'T-existing' })),
}));

vi.mock('@alga-psa/telephony/lib/phoneNumbers', () => ({
  normalizeToE164: (value: string) => value,
}));

vi.mock('@/lib/telephony/callPartyScope', () => ({
  // The real narrowing has its own tests; what matters here is that the save
  // asks before it lets a claim carry a party.
  authorizeCallParty: vi.fn(async (input: any) =>
    state.partyAllowed ? { contactId: input.contactId ?? null, clientId: input.clientId ?? null } : null),
  resolveAgentCallScope: vi.fn(async () => ({ clientIds: null, boardIds: null })),
}));

vi.mock('@alga-psa/telephony', () => ({
  resolveTenantPhoneCountryCode: vi.fn(async () => 'US'),
  getCallTicketClaim: vi.fn(async () => state.claim),
  settleCallTicketClaim: vi.fn(async () => undefined),
  attachClaimTicketToCall: vi.fn(async () => ({ wonRace: true, ticketId: null })),
  claimClientConflictsWithNumber: vi.fn(async () => false),
  findCallRecordForClaim: vi.fn(async () => null),
  findCallTicketForClaim: vi.fn(async () => null),
  openCallTicketClaim: vi.fn(async () => ({ claim_id: 'claim-1', ticket_id: null })),
  cancelCallTicketClaim: vi.fn(async () => null),
  setCallTicketClaimParty: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({
  addTicket: vi.fn(async () => {
    state.createdTickets += 1;
    return { ticket_id: `ticket-${state.createdTickets}`, ticket_number: `T-${state.createdTickets}` };
  }),
}));

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  addTicketCommentWithCache: vi.fn(async () => ({ comment_id: 'comment-1' })),
  updateTicketWithCache: vi.fn(async (ticketId: string, patch: any) => {
    state.closedWith.push([ticketId, patch]);
    return { ticket_id: ticketId };
  }),
}));

vi.mock('@alga-psa/scheduling/actions/timeEntryActions', () => ({
  saveTimeEntry: vi.fn(async (entry: any) => {
    if (state.timeEntryThrows) throw state.timeEntryThrows;
    state.savedTimeEntries.push(entry);
    return { entry_id: 'entry-1', ...entry };
  }),
  fetchOrCreateTimeSheet: vi.fn(async () => state.sheet),
  resolveDefaultTicketTimeEntryService: vi.fn(async () => ({ serviceId: 'service-default' })),
}));

vi.mock('@alga-psa/scheduling/lib/timeEntryMode', async () => {
  const { serviceRequiredForTimeEntry } = await import('@alga-psa/types');
  return {
    resolveTimeEntryMode: vi.fn(async () => state.mode),
    serviceRequiredForTimeEntry,
  };
});

import { saveQuickCallTicket } from '@/lib/actions/quickCallTicketActions';

/** Two consecutive half-open periods, so a boundary day has two candidates. */
const PERIODS = [
  { period_id: 'period-dec-1', start_date: '2026-12-01', end_date: '2026-12-16' },
  { period_id: 'period-dec-2', start_date: '2026-12-16', end_date: '2027-01-01' },
];

function input(overrides: Record<string, unknown> = {}) {
  return {
    clientId: 'client-1',
    contactId: 'contact-1',
    title: 'Call with a caller',
    description: 'They asked about the printer.',
    boardId: 'board-1',
    statusId: 'status-open',
    priorityId: 'priority-normal',
    timeMinutes: 2,
    timeServiceId: 'service-1',
    timeStartedAt: '2026-12-10T09:00:00.000Z',
    ...overrides,
  } as any;
}

beforeEach(() => {
  state.periods = PERIODS.map((period) => ({ ...period }));
  state.timeZone = 'UTC';
  state.mode = 'commercial';
  state.periodQueries = [];
  state.savedTimeEntries = [];
  state.timeEntryThrows = null;
  state.closedWith = [];
  state.createdTickets = 0;
  state.sheet = { id: 'sheet-1', approval_status: 'DRAFT' };
  state.claim = null;
  state.partyAllowed = true;
  state.timePermission = true;
  vi.clearAllMocks();
});

/** A claim whose call already carries the automatic path's ticket. */
const ticketedClaim = {
  claim_id: 'claim-1',
  user_id: USER_ID,
  provider: '3cx',
  provider_call_id: null,
  phone_number_e164: '+15551234567',
  ring_at: '2026-12-10T09:00:00.000Z',
  created_at: '2026-12-10T09:00:00.000Z',
  ticket_id: 'ticket-auto',
  status: 'linked' as const,
};

describe('saveQuickCallTicket: retrying after a failed step', () => {
  it('files the notes once, not again on the retry', async () => {
    const { addTicketCommentWithCache } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    state.claim = { ...ticketedClaim };
    state.timeEntryThrows = new Error('the write core refused this entry');

    const first = await saveQuickCallTicket(input({ claimId: 'claim-1' }));

    expect(first).toMatchObject({ success: false, ticketId: 'ticket-auto', failedStep: 'time' });
    expect(first.completed).toEqual(['ticket', 'call']);
    expect(addTicketCommentWithCache).toHaveBeenCalledTimes(1);

    // The retry re-uses the same ticket, which is indistinguishable from
    // adopting somebody else's — so what the first attempt reported finishing
    // is what says the notes are already on the ticket.
    state.timeEntryThrows = null;
    const second = await saveQuickCallTicket(input({ claimId: 'claim-1', completed: first.completed }));

    expect(second).toMatchObject({ success: true, ticketId: 'ticket-auto' });
    expect(second.completed).toContain('time');
    expect(addTicketCommentWithCache).toHaveBeenCalledTimes(1);
  });
});

describe('saveQuickCallTicket: the party the claim may carry', () => {
  it('refuses a contact or client the technician may not name, before writing anything', async () => {
    // Ingestion files the call and its interaction on the claim's party with
    // no acting user left to check, so this is the only place it can be
    // checked at all.
    state.claim = { ...ticketedClaim, ticket_id: null };
    state.partyAllowed = false;

    const result = await saveQuickCallTicket(input({ claimId: 'claim-1' }));

    expect(result).toMatchObject({
      success: false,
      failedStep: 'ticket',
      messageKey: 'msp/core:telephony.quickCall.errors.partyUnavailable',
    });
    expect(state.createdTickets).toBe(0);
    expect(state.savedTimeEntries).toHaveLength(0);
  });
});

describe('saveQuickCallTicket: the time entry it hands to saveTimeEntry', () => {
  it('satisfies the save contract, so a prefilled call can actually log its minutes', async () => {
    const result = await saveQuickCallTicket(input());

    expect(result).toMatchObject({ success: true, ticketId: 'ticket-1', ticketNumber: 'T-1' });
    expect(result.completed).toContain('time');
    expect(state.savedTimeEntries).toHaveLength(1);

    // The real schema, not a restatement of it: `created_at`/`updated_at` are
    // required and their absence used to throw out of the action entirely,
    // after the ticket had already been created.
    const parsed = saveTimeEntryParamsSchema.safeParse(state.savedTimeEntries[0]);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);

    // The save schema strips unknown keys, but saveTimeEntry itself rejects a payload that carries
    // `approval_status`: lifecycle state is the time sheet's to move, never the caller's.
    expect(state.savedTimeEntries[0]).not.toHaveProperty('approval_status');
  });

  it('books the minutes the technician kept, on the ticket it just made', async () => {
    await saveQuickCallTicket(input({ timeMinutes: 7 }));

    expect(state.savedTimeEntries[0]).toMatchObject({
      work_item_id: 'ticket-1',
      work_item_type: 'ticket',
      billable_duration: 7,
      user_id: USER_ID,
      service_id: 'service-1',
      time_sheet_id: 'sheet-1',
      start_time: '2026-12-10T09:00:00.000Z',
      end_time: '2026-12-10T09:07:00.000Z',
    });
  });

  it('logs nothing at all for a call with no talk time', async () => {
    const result = await saveQuickCallTicket(input({ timeMinutes: 0 }));

    expect(result.success).toBe(true);
    expect(result.completed).not.toContain('time');
    expect(state.savedTimeEntries).toHaveLength(0);
  });

  it('carries no service for a seat technician, whose time is operational', async () => {
    state.mode = 'operational';

    await saveQuickCallTicket(input({ timeServiceId: null }));

    expect(state.savedTimeEntries[0].service_id).toBeUndefined();
    const parsed = saveOperationalTimeEntryParamsSchema.safeParse(state.savedTimeEntries[0]);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });
});

describe('saveQuickCallTicket: which time sheet the call lands on', () => {
  it('files the first day of a period on that period, not on the one that just ended', async () => {
    const { fetchOrCreateTimeSheet } = await import('@alga-psa/scheduling/actions/timeEntryActions');

    // 16 December is the exclusive end of the first period and the inclusive
    // start of the second; both rows come back from the query on purpose.
    await saveQuickCallTicket(input({ timeStartedAt: '2026-12-16T10:00:00.000Z' }));

    expect(fetchOrCreateTimeSheet).toHaveBeenCalledWith(USER_ID, 'period-dec-2');
  });

  it('uses the technician\'s own calendar day, not the server\'s', async () => {
    const { fetchOrCreateTimeSheet } = await import('@alga-psa/scheduling/actions/timeEntryActions');
    state.timeZone = 'Pacific/Auckland';

    // 15 December 22:00 UTC is already the 16th in Auckland, which is a
    // different period; deriving the day in UTC would pick the wrong sheet.
    await saveQuickCallTicket(input({ timeStartedAt: '2026-12-15T22:00:00.000Z' }));

    expect(fetchOrCreateTimeSheet).toHaveBeenCalledWith(USER_ID, 'period-dec-2');
  });

  it('accepts period dates as the Date objects pg hands back', async () => {
    const { fetchOrCreateTimeSheet } = await import('@alga-psa/scheduling/actions/timeEntryActions');
    state.periods = PERIODS.map((period) => ({
      period_id: period.period_id,
      start_date: new Date(`${period.start_date}T00:00:00`),
      end_date: new Date(`${period.end_date}T00:00:00`),
    }));

    await saveQuickCallTicket(input({ timeStartedAt: '2026-12-16T10:00:00.000Z' }));

    expect(fetchOrCreateTimeSheet).toHaveBeenCalledWith(USER_ID, 'period-dec-2');
  });

  it('keeps the ticket and says so when no period covers the call', async () => {
    state.periods = [];

    const result = await saveQuickCallTicket(input());

    expect(result).toMatchObject({
      success: false,
      ticketId: 'ticket-1',
      ticketNumber: 'T-1',
      failedStep: 'time',
      messageKey: 'msp/core:telephony.quickCall.errors.noTimePeriod',
    });
    expect(result.completed).toContain('ticket');
    expect(state.savedTimeEntries).toHaveLength(0);
  });
});

describe('saveQuickCallTicket: a step that fails after the ticket exists', () => {
  it('reports the ticket it made rather than throwing the save away', async () => {
    state.timeEntryThrows = new Error('the write core refused this entry');

    const result = await saveQuickCallTicket(input());

    expect(result).toMatchObject({
      success: false,
      ticketId: 'ticket-1',
      ticketNumber: 'T-1',
      failedStep: 'time',
      messageKey: 'msp/core:telephony.quickCall.errors.timeNotLogged',
    });
  });

  it('closes through the ticket update path when asked to save and close', async () => {
    const result = await saveQuickCallTicket(input({ closeStatusId: 'status-closed' }));

    expect(result.success).toBe(true);
    expect(result.completed).toEqual(['ticket', 'time', 'close']);
    expect(state.closedWith).toEqual([['ticket-1', { status_id: 'status-closed' }]]);
  });
});

/**
 * The screen has to work without the time part at all. The form sends no
 * minutes for a technician who may not log any (quickCallMinutesToLog), and
 * this is the other half of that contract: with none sent, the save walks
 * straight past the time step to the close.
 */
describe('saveQuickCallTicket: a technician who may not log time', () => {
  it('saves and closes the call’s ticket, with no time entry and no refusal', async () => {
    state.timePermission = false;

    const result = await saveQuickCallTicket(input({ timeMinutes: 0, closeStatusId: 'status-closed' }));

    expect(result.success).toBe(true);
    expect(result.completed).toEqual(['ticket', 'close']);
    expect(state.savedTimeEntries).toHaveLength(0);
    expect(state.closedWith).toEqual([['ticket-1', { status_id: 'status-closed' }]]);
  });

  it('still refuses minutes sent without the permission, rather than logging them', async () => {
    // Why the form must not send any: the ticket exists by the time this is
    // asked, so the technician would be stuck one step short of the close.
    state.timePermission = false;

    const result = await saveQuickCallTicket(input({ closeStatusId: 'status-closed' }));

    expect(result).toMatchObject({
      success: false,
      failedStep: 'time',
      messageKey: 'msp/core:telephony.quickCall.errors.noTimePermission',
    });
    expect(state.savedTimeEntries).toHaveLength(0);
    expect(state.closedWith).toHaveLength(0);
  });
});
